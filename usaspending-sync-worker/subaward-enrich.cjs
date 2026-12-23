#!/usr/bin/env node
// Federal Grant Tracker — subaward enrichment job
//
// WHAT THIS DOES: for a batch of awards already in D1, asks USASpending's
// /api/v2/subawards/ endpoint who the money was actually passed down to —
// the closest honest analog to "contractors" for a grant (grants don't
// have contractors; they can have sub-recipients, which is a real,
// attributable USASpending concept, not a stretch).
//
// WHY A SEPARATE JOB: unlike the main USASpending sync, this needs one API
// call PER AWARD (there's no bulk "give me every subaward for every award"
// endpoint), so it has to run as its own slow, batched, resumable job —
// same shape as the existing funding-opportunity enrichment job, not the
// main sync.
//
// READ/WRITE SPLIT: same pattern as the rest of this project — `wrangler
// d1 execute` does not reliably return row data for SELECT, so reads go
// straight to Cloudflare's D1 HTTP API, and writes go through wrangler.
//
// RE-CHECKING: an award is eligible again 30 days after its last check,
// rather than only ever once, since a grant's subrecipient structure can
// genuinely change over its life. Most awards will have zero subawards —
// that's expected and is written as "checked, found none," not treated as
// a failure.
//
// PRIORITIZATION: candidates are pulled largest-amount-first, since those
// are the awards most visible on the site and most likely to actually
// have subrecipients worth showing.

const { execFileSync } = require('child_process');
const fs = require('fs');
const path = require('path');
const os = require('os');

const USASPENDING_SUBAWARDS_URL = 'https://api.usaspending.gov/api/v2/subawards/';
const D1_DATABASE_NAME = 'federalgranttracker';
const D1_DATABASE_ID = 'ab74e758-2416-47f4-8dbe-4d44b540444b';
const BATCH_SIZE = 100; // awards checked per run
const RECHECK_INTERVAL_DAYS = 30;
const REQUEST_DELAY_MS = 300; // throttle between awards, same WAF caution as the main sync

const CLOUDFLARE_ACCOUNT_ID = process.env.CLOUDFLARE_ACCOUNT_ID;
const CLOUDFLARE_API_TOKEN = process.env.CLOUDFLARE_API_TOKEN;

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function sqlEscape(value) {
  if (value === null || value === undefined) return 'NULL';
  return `'${String(value).replace(/'/g, "''")}'`;
}

// Reads via Cloudflare's D1 HTTP API directly — see header comment for why.
async function d1Query(sql) {
  const url = `https://api.cloudflare.com/client/v4/accounts/${CLOUDFLARE_ACCOUNT_ID}/d1/database/${D1_DATABASE_ID}/query`;
  const response = await fetch(url, {
    method: 'POST',
    headers: {
      'Authorization': `Bearer ${CLOUDFLARE_API_TOKEN}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ sql }),
  });

  if (!response.ok) {
    const bodyText = await response.text().catch(() => '');
    throw new Error(`D1 HTTP API query failed: ${response.status} ${response.statusText} — ${bodyText.slice(0, 300)}`);
  }

  const json = await response.json();
  if (!json.success || !Array.isArray(json.result) || !json.result[0]) {
    throw new Error(`D1 HTTP API returned an unexpected shape: ${JSON.stringify(json).slice(0, 300)}`);
  }

  return json.result[0].results || [];
}

function runD1File(sqlFilePath) {
  execFileSync(
    'wrangler',
    ['d1', 'execute', D1_DATABASE_NAME, '--remote', '--yes', `--file=${sqlFilePath}`],
    { stdio: 'inherit' }
  );
}

function runD1Sql(sql) {
  const tmpFile = path.join(os.tmpdir(), `subaward-enrich-${Date.now()}.sql`);
  fs.writeFileSync(tmpFile, sql);
  try {
    runD1File(tmpFile);
  } finally {
    fs.unlinkSync(tmpFile);
  }
}

function recordSyncRun(status, recordsProcessed, errorMessage) {
  const errSql = errorMessage ? sqlEscape(errorMessage) : 'NULL';
  runD1Sql(
    `INSERT INTO sync_runs (source, status, started_at, finished_at, records_processed, error_message) VALUES ('subaward-enrich', ${sqlEscape(status)}, datetime('now'), datetime('now'), ${recordsProcessed}, ${errSql});`
  );
}

// Largest-amount-first, and only awards never checked or not checked in
// the last RECHECK_INTERVAL_DAYS days.
async function fetchCandidateAwards() {
  const sql = `
    SELECT award_id FROM awards
    WHERE subaward_checked_at IS NULL
       OR subaward_checked_at < datetime('now', '-${RECHECK_INTERVAL_DAYS} days')
    ORDER BY amount DESC
    LIMIT ${BATCH_SIZE};
  `;
  const rows = await d1Query(sql);
  return rows.map((r) => r.award_id);
}

// Returns { subawards, truncated } — truncated=true means USASpending has
// more than 100 subawards for this one award (rare for grants) and we're
// only keeping the first page rather than paginating further.
async function fetchSubawardsForAward(awardId) {
  const requestBody = {
    award_id: awardId,
    page: 1,
    limit: 100,
    sort: 'amount',
    order: 'desc',
  };

  const response = await fetch(USASPENDING_SUBAWARDS_URL, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Accept': 'application/json',
      'User-Agent': 'FederalGrantTracker/1.0 (+https://federalgranttracker.com)',
    },
    body: JSON.stringify(requestBody),
  });

  if (!response.ok) {
    const bodyText = await response.text().catch(() => '');
    throw new Error(`subawards request failed: ${response.status} ${response.statusText} — ${bodyText.slice(0, 200)}`);
  }

  const json = await response.json();
  const results = Array.isArray(json?.results) ? json.results : [];

  return {
    subawards: results.map((r) => ({
      recipient_name: r.recipient_name || 'Unknown subrecipient',
      amount: typeof r.amount === 'number' ? Math.round(r.amount) : null,
      action_date: r.action_date || null,
    })),
    truncated: Boolean(json?.page_metadata?.hasNext),
  };
}

async function main() {
  let candidates;
  try {
    candidates = await fetchCandidateAwards();
  } catch (err) {
    console.error('Failed to read candidate awards from D1:', err.message);
    recordSyncRun('failed', 0, err.message);
    process.exit(1);
  }

  console.log(`Checking ${candidates.length} award(s) for subawards...`);

  if (candidates.length === 0) {
    console.log('Nothing due for a subaward check this run.');
    recordSyncRun('success', 0, null);
    return;
  }

  const statements = [];
  let checkedCount = 0;
  let foundCount = 0;
  let failedCount = 0;

  for (const awardId of candidates) {
    let result;
    try {
      result = await fetchSubawardsForAward(awardId);
    } catch (err) {
      console.log(`  ${awardId}: fetch failed (${err.message}) — leaving unchecked for next run.`);
      failedCount++;
      await sleep(REQUEST_DELAY_MS);
      continue; // deliberately NOT marking subaward_checked_at, so this gets retried
    }

    if (result.subawards.length > 0) {
      foundCount++;
      const truncatedNote = result.truncated ? ' (100+ found, keeping first 100)' : '';
      console.log(`  ${awardId}: ${result.subawards.length} subaward(s) found${truncatedNote}`);

      statements.push(`DELETE FROM award_subawards WHERE award_id = ${sqlEscape(awardId)};`);
      for (const sub of result.subawards) {
        statements.push(`
          INSERT INTO award_subawards (award_id, subrecipient_name, amount, action_date, last_synced_at)
          VALUES (${sqlEscape(awardId)}, ${sqlEscape(sub.recipient_name)}, ${sub.amount === null ? 'NULL' : sub.amount}, ${sqlEscape(sub.action_date)}, datetime('now'));
        `);
      }
    }

    statements.push(`UPDATE awards SET subaward_checked_at = datetime('now') WHERE award_id = ${sqlEscape(awardId)};`);
    checkedCount++;

    await sleep(REQUEST_DELAY_MS);
  }

  if (statements.length > 0) {
    try {
      runD1Sql(statements.join('\n'));
    } catch (err) {
      console.error('D1 write failed:', err.message);
      recordSyncRun('failed', checkedCount, err.message);
      process.exit(1);
    }
  }

  console.log(`Run summary: ${checkedCount} checked, ${foundCount} with subawards found, ${failedCount} failed (will retry next run).`);
  recordSyncRun('success', checkedCount, failedCount > 0 ? `${failedCount} award(s) failed to fetch` : null);
}

main();
