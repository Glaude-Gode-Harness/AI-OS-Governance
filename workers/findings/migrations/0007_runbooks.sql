PRAGMA foreign_keys = ON;

-- DB-backed runbooks: the live, revisioned operating manual for a role.
-- The admin and the Lead edit these rows. Agents read them by id/version.
-- No runbook rule lives only in a markdown file.

CREATE TABLE IF NOT EXISTS runbooks (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  version TEXT NOT NULL,
  revision INTEGER NOT NULL DEFAULT 1,
  role_id TEXT NOT NULL,
  role_version TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'active',
  purpose TEXT NOT NULL,
  readme TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS runbook_parameters (
  id TEXT PRIMARY KEY,
  runbook_id TEXT NOT NULL REFERENCES runbooks(id) ON DELETE CASCADE,
  runbook_version TEXT NOT NULL,
  key TEXT NOT NULL,
  type TEXT NOT NULL,
  default_value TEXT,
  required INTEGER NOT NULL DEFAULT 0,
  editable INTEGER NOT NULL DEFAULT 1,
  description TEXT NOT NULL,
  ordinal INTEGER NOT NULL DEFAULT 0,
  active INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE(runbook_id, runbook_version, key)
);

CREATE TABLE IF NOT EXISTS runbook_steps (
  id TEXT PRIMARY KEY,
  runbook_id TEXT NOT NULL REFERENCES runbooks(id) ON DELETE CASCADE,
  runbook_version TEXT NOT NULL,
  key TEXT NOT NULL,
  ordinal INTEGER NOT NULL DEFAULT 0,
  name TEXT NOT NULL,
  plugin TEXT NOT NULL,
  action TEXT NOT NULL,
  gate_key TEXT NOT NULL,
  active INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE(runbook_id, runbook_version, key)
);

CREATE TABLE IF NOT EXISTS runbook_gates (
  id TEXT PRIMARY KEY,
  runbook_id TEXT NOT NULL REFERENCES runbooks(id) ON DELETE CASCADE,
  runbook_version TEXT NOT NULL,
  key TEXT NOT NULL,
  name TEXT NOT NULL,
  criteria TEXT NOT NULL,
  output_schema TEXT NOT NULL,
  on_fail TEXT NOT NULL,
  active INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE(runbook_id, runbook_version, key)
);

CREATE TABLE IF NOT EXISTS runbook_events (
  id TEXT PRIMARY KEY,
  runbook_id TEXT NOT NULL,
  revision INTEGER NOT NULL,
  action TEXT NOT NULL,
  actor TEXT NOT NULL,
  at TEXT NOT NULL,
  detail TEXT NOT NULL DEFAULT '{}'
);

CREATE INDEX IF NOT EXISTS idx_runbooks_role ON runbooks(role_id, status);
CREATE INDEX IF NOT EXISTS idx_runbook_params ON runbook_parameters(runbook_id, runbook_version, active, ordinal);
CREATE INDEX IF NOT EXISTS idx_runbook_steps ON runbook_steps(runbook_id, runbook_version, active, ordinal);
CREATE INDEX IF NOT EXISTS idx_runbook_gates ON runbook_gates(runbook_id, runbook_version, active, key);
CREATE INDEX IF NOT EXISTS idx_runbook_events ON runbook_events(runbook_id, revision);
