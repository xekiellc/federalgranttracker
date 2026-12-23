-- Federal Grant Tracker — subaward enrichment tracking
-- One column so the subaward-enrich job knows which awards it's already
-- checked (and when), instead of re-querying every award on every run.
-- Awards are re-checked every 30 days rather than only once, since a
-- grant's subrecipient structure can change over its life — but most
-- awards will have zero subawards, so this keeps the job cheap.

ALTER TABLE awards ADD COLUMN subaward_checked_at TEXT;

CREATE INDEX IF NOT EXISTS idx_awards_subaward_checked_at
  ON awards(subaward_checked_at);
