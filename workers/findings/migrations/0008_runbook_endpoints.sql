PRAGMA foreign_keys = ON;

-- Mandatory endpoints for a runbook. A runbook without its MCP/local endpoints
-- is invalid: the admin and the agent must always know where a step executes.
CREATE TABLE IF NOT EXISTS runbook_endpoints (
  id TEXT PRIMARY KEY,
  runbook_id TEXT NOT NULL REFERENCES runbooks(id) ON DELETE CASCADE,
  runbook_version TEXT NOT NULL,
  key TEXT NOT NULL,
  name TEXT NOT NULL,
  transport TEXT NOT NULL,
  url TEXT NOT NULL,
  auth_ref TEXT,
  tools TEXT NOT NULL DEFAULT '[]',
  required INTEGER NOT NULL DEFAULT 1,
  ordinal INTEGER NOT NULL DEFAULT 0,
  active INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE(runbook_id, runbook_version, key)
);

ALTER TABLE runbook_steps ADD COLUMN endpoint_key TEXT;

CREATE INDEX IF NOT EXISTS idx_runbook_endpoints ON runbook_endpoints(runbook_id, runbook_version, active, ordinal);
