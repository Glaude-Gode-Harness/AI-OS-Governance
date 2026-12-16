-- 0021_watchdog_relay_source_unique.sql
-- One relay row per external source record (email ingestion idempotency).
CREATE UNIQUE INDEX IF NOT EXISTS uq_wrm_source_ref
  ON watchdog_relay_messages(source, source_ref)
  WHERE source_ref IS NOT NULL;
