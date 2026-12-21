-- 0035_planning_disposition.sql
-- Structured planning dispositions: one queryable row per review disposition instead
-- of prose buried in planning_artifacts.body_md. A review artifact may carry zero or
-- more dispositions in structured.disposition; each row records the capability being
-- disposed, the 5-value disposition, the requirement it references, and optional
-- source / evidence / acceptance-criteria references. Additive only: no existing
-- table, column, row or trigger is changed. Timestamps are UTC TEXT instants.
PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS planning_disposition (
  id TEXT PRIMARY KEY,
  review_artifact_id TEXT NOT NULL REFERENCES planning_artifacts(id) ON DELETE CASCADE,
  capability TEXT NOT NULL,
  disposition TEXT NOT NULL CHECK (disposition IN ('already_implemented','required_for_integration','requires_correction','superseded','blocked_by_dependency')),
  requirement TEXT NOT NULL,
  source_ref TEXT,
  evidence_ref TEXT,
  acceptance_criteria TEXT,
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_planning_disposition_review ON planning_disposition(review_artifact_id, created_at);
CREATE INDEX IF NOT EXISTS idx_planning_disposition_capability ON planning_disposition(capability, disposition);
