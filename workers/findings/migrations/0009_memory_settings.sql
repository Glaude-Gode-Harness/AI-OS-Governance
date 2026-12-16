PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS memory_settings (
  scope TEXT NOT NULL,
  project_id TEXT NOT NULL,
  values_json TEXT NOT NULL,
  revision INTEGER NOT NULL DEFAULT 1,
  updated_at TEXT NOT NULL,
  updated_by TEXT NOT NULL,
  PRIMARY KEY (scope, project_id)
);

CREATE TABLE IF NOT EXISTS memory_health (
  scope TEXT NOT NULL,
  project_id TEXT NOT NULL,
  check_name TEXT NOT NULL,
  status TEXT NOT NULL,
  detail TEXT NOT NULL,
  path TEXT,
  checked_at TEXT NOT NULL,
  PRIMARY KEY (scope, project_id, check_name)
);

CREATE TABLE IF NOT EXISTS memory_events (
  id TEXT PRIMARY KEY,
  scope TEXT NOT NULL,
  project_id TEXT NOT NULL,
  action TEXT NOT NULL,
  detail TEXT NOT NULL,
  actor TEXT NOT NULL,
  at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_memory_events_scope ON memory_events(scope, project_id, at);
CREATE INDEX IF NOT EXISTS idx_memory_health_scope ON memory_health(scope, project_id, checked_at);
