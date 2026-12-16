PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS planning_assignments (
  id TEXT PRIMARY KEY,
  role TEXT NOT NULL,
  title TEXT NOT NULL,
  brief TEXT NOT NULL,
  inputs TEXT NOT NULL DEFAULT '[]',
  owner_session TEXT,
  status TEXT NOT NULL DEFAULT 'assigned',
  depends_on TEXT NOT NULL DEFAULT '[]',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  submitted_at TEXT
);

CREATE TABLE IF NOT EXISTS planning_artifacts (
  id TEXT PRIMARY KEY,
  assignment_id TEXT NOT NULL REFERENCES planning_assignments(id) ON DELETE CASCADE,
  parent_id TEXT REFERENCES planning_artifacts(id) ON DELETE SET NULL,
  kind TEXT NOT NULL,
  author_session TEXT NOT NULL,
  title TEXT NOT NULL,
  body_md TEXT NOT NULL,
  structured TEXT NOT NULL DEFAULT '{}',
  status TEXT NOT NULL DEFAULT 'submitted',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_planning_assign_owner ON planning_assignments(owner_session, status);
CREATE INDEX IF NOT EXISTS idx_planning_assign_role ON planning_assignments(role, status);
CREATE INDEX IF NOT EXISTS idx_planning_artifact_assignment ON planning_artifacts(assignment_id, kind, created_at);
CREATE INDEX IF NOT EXISTS idx_planning_artifact_parent ON planning_artifacts(parent_id);
