-- 0039_project_payload.sql
-- Project Payload — the structured Lap 0 record in the mandatory governance DB.
-- One row per assignment: the 7 phases every lap must carry (structured JSON), plus the
-- health state written by the payload health-check process.
--
-- payload_json keys (phase map):
--   "0" Workers: Resource Check                  -> resources
--   "1" Concern class selection (optional)       -> concern_class, concern_ids, level
--   "2" Workers: Boundaries                      -> time_budget_minutes, workspace, repo, db, critical_rules, fallback
--   "3" Reward System (Focus Targets)            -> quality, efficiency, accuracy, alignment
--   "4" Goal (Focus Re-Enforcement)              -> goal
--   "5" References                               -> research_brief, knowledge_targets, cartography_report
--   "6" Dependencies                             -> docs, definitions
--   "7" Runbook                                  -> start_here, steps, gates (optional runbook_id)
--
-- Health failures are reported to the Watchdog and to the owning agent via
-- watchdog_relay_messages (sender_kind='external'|'watchdog', no agent needed).

CREATE TABLE IF NOT EXISTS project_payload (
  id                 TEXT PRIMARY KEY,
  project_id         TEXT NOT NULL DEFAULT 'proj-race-team',
  goal_id            TEXT,
  task_id            TEXT,
  title              TEXT,
  department         TEXT NOT NULL DEFAULT 'governance'
                     CHECK (department IN ('governance','harness','ai-os','apps','memory')),
  level              TEXT NOT NULL DEFAULT 'feature'
                     CHECK (level IN ('line','small-fix','feature','build')),
  concern_class      TEXT,
  owner_session      TEXT,
  payload_json       TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(payload_json)),
  status             TEXT NOT NULL DEFAULT 'draft'
                     CHECK (status IN ('draft','posted','valid','invalid','blocked','superseded')),
  health             TEXT NOT NULL DEFAULT 'unknown'
                     CHECK (health IN ('unknown','healthy','failed')),
  health_checked_at  TEXT,
  health_checks_json TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(health_checks_json)),
  revision           INTEGER NOT NULL DEFAULT 1 CHECK (revision >= 1),
  created_by         TEXT,
  updated_by         TEXT,
  created_at         TEXT NOT NULL,
  updated_at         TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_project_payload_task ON project_payload(task_id, status);
CREATE INDEX IF NOT EXISTS idx_project_payload_goal ON project_payload(goal_id, status);
CREATE INDEX IF NOT EXISTS idx_project_payload_status ON project_payload(status, updated_at);
CREATE INDEX IF NOT EXISTS idx_project_payload_health ON project_payload(health, updated_at);

-- One live payload per task (superseded rows are kept as history).
CREATE UNIQUE INDEX IF NOT EXISTS ux_project_payload_task_active
  ON project_payload(task_id)
  WHERE task_id IS NOT NULL AND status IN ('draft','posted','valid','invalid','blocked');

CREATE TABLE IF NOT EXISTS project_payload_event (
  id          TEXT PRIMARY KEY,
  payload_id  TEXT NOT NULL REFERENCES project_payload(id) ON DELETE CASCADE,
  revision    INTEGER NOT NULL,
  action      TEXT NOT NULL CHECK (action IN ('created','updated','posted','healthcheck','status','superseded')),
  actor       TEXT,
  at          TEXT NOT NULL,
  detail      TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(detail))
);

CREATE INDEX IF NOT EXISTS idx_project_payload_event ON project_payload_event(payload_id, at);
