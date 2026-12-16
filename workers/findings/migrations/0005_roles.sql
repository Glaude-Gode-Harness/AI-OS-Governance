PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS roles (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  version TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'active',
  purpose TEXT NOT NULL,
  prompt_class TEXT,
  reports_to TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS role_components (
  id TEXT PRIMARY KEY,
  role_id TEXT NOT NULL REFERENCES roles(id) ON DELETE CASCADE,
  role_version TEXT NOT NULL,
  component_type TEXT NOT NULL,
  key TEXT NOT NULL,
  value TEXT NOT NULL,
  required INTEGER NOT NULL DEFAULT 1,
  ordinal INTEGER NOT NULL DEFAULT 0,
  active INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE(role_id, role_version, component_type, key)
);

ALTER TABLE planning_assignments ADD COLUMN role_id TEXT;
ALTER TABLE planning_assignments ADD COLUMN role_version TEXT;

CREATE INDEX IF NOT EXISTS idx_roles_status ON roles(status);
CREATE INDEX IF NOT EXISTS idx_role_components_role ON role_components(role_id, role_version, active, ordinal);
CREATE INDEX IF NOT EXISTS idx_planning_assign_role_ref ON planning_assignments(role_id, role_version);
