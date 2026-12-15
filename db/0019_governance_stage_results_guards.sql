-- 0019_governance_stage_results_guards.sql
-- Two structural guarantees for governance_stage_results:
--   1. A result can only exist for a registered onboarding project.
--   2. Corrections/deletes are append-only: the superseded row is archived by trigger.
--
-- D1/SQLite has one schema; FKs may be disabled at runtime, so the guards below are
-- triggers and do not depend on PRAGMA foreign_keys.

CREATE TABLE IF NOT EXISTS governance_stage_results_history (
  history_id         INTEGER PRIMARY KEY AUTOINCREMENT,
  id                 TEXT NOT NULL,
  project_id         TEXT NOT NULL,
  question_id        TEXT NOT NULL,
  concern_id         TEXT NOT NULL,
  domain_id          TEXT,
  stage              TEXT NOT NULL,
  status             TEXT NOT NULL,
  outcome            TEXT,
  reason_code        TEXT,
  reason_text        TEXT,
  answer_json        TEXT,
  local_sources      TEXT NOT NULL,
  external_sources   TEXT NOT NULL,
  unknowns           TEXT NOT NULL,
  actor              TEXT NOT NULL,
  timestamp_utc      TEXT NOT NULL,
  subject_digest     TEXT NOT NULL,
  operation          TEXT NOT NULL CHECK (operation IN ('update','delete')),
  superseded_at      TEXT NOT NULL,
  superseded_by      TEXT,
  new_subject_digest TEXT
);

CREATE INDEX IF NOT EXISTS idx_gsrh_record
  ON governance_stage_results_history(id, superseded_at);
CREATE INDEX IF NOT EXISTS idx_gsrh_project
  ON governance_stage_results_history(project_id, superseded_at);

-- 1) Orphan guard: the project row must exist before a result is written or re-parented.
CREATE TRIGGER IF NOT EXISTS trg_gsr_require_project_insert
BEFORE INSERT ON governance_stage_results
FOR EACH ROW
WHEN NOT EXISTS (SELECT 1 FROM governance_onboarding_projects WHERE id = NEW.project_id)
BEGIN
  SELECT RAISE(ABORT, 'governance_stage_results: project_id must exist in governance_onboarding_projects');
END;

CREATE TRIGGER IF NOT EXISTS trg_gsr_require_project_update
BEFORE UPDATE OF project_id ON governance_stage_results
FOR EACH ROW
WHEN NEW.project_id IS NOT OLD.project_id
 AND NOT EXISTS (SELECT 1 FROM governance_onboarding_projects WHERE id = NEW.project_id)
BEGIN
  SELECT RAISE(ABORT, 'governance_stage_results: project_id must exist in governance_onboarding_projects');
END;

-- Gate results also carry a nullable project_id; guard it the same way when present.
CREATE TRIGGER IF NOT EXISTS trg_ggr_require_project_insert
BEFORE INSERT ON governance_gate_results
FOR EACH ROW
WHEN NEW.project_id IS NOT NULL
 AND NOT EXISTS (SELECT 1 FROM governance_onboarding_projects WHERE id = NEW.project_id)
BEGIN
  SELECT RAISE(ABORT, 'governance_gate_results: project_id must exist in governance_onboarding_projects');
END;

CREATE TRIGGER IF NOT EXISTS trg_ggr_require_project_update
BEFORE UPDATE OF project_id ON governance_gate_results
FOR EACH ROW
WHEN NEW.project_id IS NOT NULL AND NEW.project_id IS NOT OLD.project_id
 AND NOT EXISTS (SELECT 1 FROM governance_onboarding_projects WHERE id = NEW.project_id)
BEGIN
  SELECT RAISE(ABORT, 'governance_gate_results: project_id must exist in governance_onboarding_projects');
END;

-- Do not silently delete a project that still owns results; archive it instead.
CREATE TRIGGER IF NOT EXISTS trg_gop_guard_delete
BEFORE DELETE ON governance_onboarding_projects
FOR EACH ROW
WHEN EXISTS (SELECT 1 FROM governance_stage_results WHERE project_id = OLD.id)
BEGIN
  SELECT RAISE(ABORT, 'governance_onboarding_projects: project has stage results; archive it instead of deleting');
END;

-- 2) Append-only history: the OLD row is archived on UPDATE and DELETE.
CREATE TRIGGER IF NOT EXISTS trg_gsr_history_update
AFTER UPDATE ON governance_stage_results
FOR EACH ROW
BEGIN
  INSERT INTO governance_stage_results_history (
    id, project_id, question_id, concern_id, domain_id, stage, status, outcome,
    reason_code, reason_text, answer_json, local_sources, external_sources, unknowns,
    actor, timestamp_utc, subject_digest, operation, superseded_at, superseded_by, new_subject_digest
  ) VALUES (
    OLD.id, OLD.project_id, OLD.question_id, OLD.concern_id, OLD.domain_id, OLD.stage, OLD.status, OLD.outcome,
    OLD.reason_code, OLD.reason_text, OLD.answer_json, OLD.local_sources, OLD.external_sources, OLD.unknowns,
    OLD.actor, OLD.timestamp_utc, OLD.subject_digest, 'update', strftime('%Y-%m-%dT%H:%M:%fZ','now'), NEW.actor, NEW.subject_digest
  );
END;

CREATE TRIGGER IF NOT EXISTS trg_gsr_history_delete
AFTER DELETE ON governance_stage_results
FOR EACH ROW
BEGIN
  INSERT INTO governance_stage_results_history (
    id, project_id, question_id, concern_id, domain_id, stage, status, outcome,
    reason_code, reason_text, answer_json, local_sources, external_sources, unknowns,
    actor, timestamp_utc, subject_digest, operation, superseded_at, superseded_by, new_subject_digest
  ) VALUES (
    OLD.id, OLD.project_id, OLD.question_id, OLD.concern_id, OLD.domain_id, OLD.stage, OLD.status, OLD.outcome,
    OLD.reason_code, OLD.reason_text, OLD.answer_json, OLD.local_sources, OLD.external_sources, OLD.unknowns,
    OLD.actor, OLD.timestamp_utc, OLD.subject_digest, 'delete', strftime('%Y-%m-%dT%H:%M:%fZ','now'), NULL, NULL
  );
END;

-- Orphan detection views (should always be empty after the triggers are installed).
CREATE VIEW IF NOT EXISTS governance_orphan_stage_results_v AS
SELECT r.id, r.project_id, r.question_id, r.stage, r.status, r.outcome, r.actor, r.timestamp_utc
FROM governance_stage_results r
LEFT JOIN governance_onboarding_projects p ON p.id = r.project_id
WHERE p.id IS NULL;

CREATE VIEW IF NOT EXISTS governance_orphan_gate_results_v AS
SELECT g.id, g.gate_id, g.project_id, g.stage, g.status, g.actor, g.timestamp_utc
FROM governance_gate_results g
LEFT JOIN governance_onboarding_projects p ON p.id = g.project_id
WHERE g.project_id IS NOT NULL AND p.id IS NULL;
