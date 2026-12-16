-- Pit Stop environments: one role + one runbook + aligned resources.
CREATE TABLE IF NOT EXISTS pit_stops (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  role_id TEXT NOT NULL,
  role_version TEXT NOT NULL,
  runbook_id TEXT NOT NULL,
  resources_json TEXT NOT NULL DEFAULT '[]',
  status TEXT NOT NULL DEFAULT 'active',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_pit_stops_role ON pit_stops(role_id, status);
CREATE INDEX IF NOT EXISTS idx_pit_stops_runbook ON pit_stops(runbook_id, status);
