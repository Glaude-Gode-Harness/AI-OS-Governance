-- 0042_usage_event_immutable_reconcile.sql
-- Target: race-team-findings (fdfa0143-9dff-4868-b8aa-b65d7da51023)
-- Ledger: 41 -> 42
--
-- Forward reconciliation of the usage_event append-only ledger. The duplicate
-- 0041_usage_event_immutable.sql was deleted once this file landed; its SQL is
-- preserved in git history (PR #26), and this file carries its effect. Live
-- d1_migrations 41 is 0041_pm_stage_governance_lifecycle.sql, so the
-- usage_event migration was never applied live (triggers absent, rows present).
--
-- Replay-safe: the DELETE matches nothing once purged, and the triggers are
-- IF NOT EXISTS.

DELETE FROM usage_event WHERE source = 'projection-cache';

CREATE TRIGGER IF NOT EXISTS trg_usage_event_no_update
BEFORE UPDATE ON usage_event
BEGIN
  SELECT RAISE(ABORT, 'usage_event_append_only');
END;

CREATE TRIGGER IF NOT EXISTS trg_usage_event_no_delete
BEFORE DELETE ON usage_event
BEGIN
  SELECT RAISE(ABORT, 'usage_event_append_only');
END;
