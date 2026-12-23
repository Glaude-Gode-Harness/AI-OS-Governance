-- Superseded forward by 0042_usage_event_immutable_reconcile.sql; the SQL below is unchanged.
-- 0041_usage_event_immutable.sql
-- Owner directive 2026-12-21 (T-724): the governance Worker is the middleware
-- and usage_event is its append-only usage ledger in D1 (immutable D1).
--
-- The Worker API exposes only POST /api/pm/usage/record (INSERT ... ON
-- CONFLICT(id) DO NOTHING) and GET /api/pm/usage. This migration enforces
-- append-only at the DB level: a row can be inserted, never updated or deleted.
--
-- Target: race-team-findings (fdfa0143-9dff-4868-b8aa-b65d7da51023)
-- Additive: creates two triggers only; no table, column or row is dropped or
-- rewritten. Existing rows are untouched. (If the owner approves purging the
-- historical source='projection-cache' rows, that purge is a SEPARATE prior
-- migration/step applied BEFORE this one, because the DELETE trigger below
-- forbids deletion afterwards.)
--
-- Owner approved the PURGE (2026-12-21): the 359 rows created by the dropped U4
-- projection-cache backfill are deleted BEFORE the append-only triggers are
-- installed (the DELETE trigger would forbid it afterwards). Live capture rows
-- (source <> 'projection-cache') are untouched.
--
-- Replay-safe: INSERT ... ON CONFLICT(id) DO NOTHING never updates, so the
-- record path keeps working under the triggers.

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
