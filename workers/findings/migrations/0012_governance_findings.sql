-- 0012_governance_findings.sql
-- Watchdog ledger: one row per distinct governance finding, keyed by fingerprint so
-- repeat scans update instead of duplicating. Repair state is data, not prose.
CREATE TABLE IF NOT EXISTS governance_findings (
  fingerprint   TEXT PRIMARY KEY,
  engine        TEXT NOT NULL,            -- docs | conflicts | plugins
  class         TEXT NOT NULL,            -- DOC | CONTRADICTION | UNENFORCEABLE | WRONG-PLACE | INCOMPLETE | SCHEMA
  code          TEXT NOT NULL,
  severity      TEXT NOT NULL CHECK (severity IN ('blocking','major','minor','advisory')),
  subject       TEXT NOT NULL,
  why           TEXT,
  fix           TEXT,
  repair_action TEXT,
  repair_owner_only INTEGER NOT NULL DEFAULT 1,
  repair_after_hours INTEGER,
  status        TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open','triaged','repaired','dismissed')),
  first_seen    TEXT NOT NULL,
  last_seen     TEXT NOT NULL,
  occurrences   INTEGER NOT NULL DEFAULT 1,
  repaired_at   TEXT,
  repair_evidence TEXT                   -- before/after digests, or the decision record id
);
CREATE INDEX IF NOT EXISTS idx_gov_status ON governance_findings(status, severity);
CREATE INDEX IF NOT EXISTS idx_gov_engine ON governance_findings(engine, class);
