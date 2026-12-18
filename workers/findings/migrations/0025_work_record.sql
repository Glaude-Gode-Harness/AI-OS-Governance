-- P1 DB work record: projects, repo bindings, goals, stages, tasks, deliverables,
-- evidence, gate results, decisions, session bindings and the board audit log.
-- Additive only: planning_assignments / planning_artifacts are not altered.
-- Reuse contract: task.id = planning_assignments.id; deliverable.id = planning_artifacts.id.
PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS project (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  slug TEXT NOT NULL UNIQUE,
  description TEXT,
  owner TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','archived')),
  archived_at TEXT,
  archive_reason TEXT,
  revision INTEGER NOT NULL DEFAULT 1 CHECK (revision >= 1),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS repo_binding (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES project(id),
  provider TEXT NOT NULL DEFAULT 'github' CHECK (provider IN ('github','local','other')),
  repo TEXT NOT NULL,
  remote_url TEXT,
  default_branch TEXT,
  pinned_commit TEXT,
  environment TEXT,
  account_id TEXT,
  database_id TEXT,
  worker_name TEXT,
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','retired')),
  revision INTEGER NOT NULL DEFAULT 1 CHECK (revision >= 1),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (project_id, repo)
);

CREATE TABLE IF NOT EXISTS goal (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES project(id),
  parent_goal_id TEXT REFERENCES goal(id),
  title TEXT NOT NULL,
  description TEXT,
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','blocked','done','cancelled','archived')),
  revision INTEGER NOT NULL DEFAULT 1 CHECK (revision >= 1),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS stage (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  ordinal INTEGER NOT NULL UNIQUE CHECK (ordinal >= 0),
  gate_required INTEGER NOT NULL DEFAULT 1 CHECK (gate_required IN (0,1)),
  description TEXT,
  active INTEGER NOT NULL DEFAULT 1 CHECK (active IN (0,1)),
  revision INTEGER NOT NULL DEFAULT 1 CHECK (revision >= 1),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS task (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES project(id),
  goal_id TEXT REFERENCES goal(id),
  parent_task_id TEXT REFERENCES task(id),
  stage_id TEXT REFERENCES stage(id),
  title TEXT NOT NULL,
  brief TEXT NOT NULL DEFAULT '',
  role TEXT NOT NULL DEFAULT '',
  role_id TEXT,
  role_version TEXT,
  inputs_json TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(inputs_json)),
  goal_text TEXT,
  tasks_json TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(tasks_json)),
  acceptance TEXT,
  fallback TEXT,
  owner_session TEXT,
  status TEXT NOT NULL DEFAULT 'assigned' CHECK (status IN ('assigned','in_progress','blocked','review','done','cancelled','archived')),
  dependencies_json TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(dependencies_json)),
  revision INTEGER NOT NULL DEFAULT 1 CHECK (revision >= 1),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  submitted_at TEXT,
  done_at TEXT
);

CREATE INDEX IF NOT EXISTS idx_task_project ON task(project_id, status);
CREATE INDEX IF NOT EXISTS idx_task_goal ON task(goal_id);
CREATE INDEX IF NOT EXISTS idx_task_owner ON task(owner_session);
CREATE INDEX IF NOT EXISTS idx_task_stage ON task(stage_id);

CREATE TABLE IF NOT EXISTS deliverable (
  id TEXT PRIMARY KEY,
  task_id TEXT NOT NULL REFERENCES task(id),
  parent_id TEXT REFERENCES deliverable(id),
  kind TEXT NOT NULL,
  author_session TEXT NOT NULL,
  title TEXT NOT NULL,
  body_md TEXT NOT NULL,
  structured_json TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(structured_json)),
  status TEXT NOT NULL DEFAULT 'submitted' CHECK (status IN ('draft','submitted','approved','rejected')),
  revision INTEGER NOT NULL DEFAULT 1 CHECK (revision >= 1),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_deliverable_task ON deliverable(task_id);

CREATE TABLE IF NOT EXISTS evidence (
  id TEXT PRIMARY KEY,
  task_id TEXT REFERENCES task(id),
  goal_id TEXT REFERENCES goal(id),
  repo_binding_id TEXT REFERENCES repo_binding(id),
  deliverable_id TEXT REFERENCES deliverable(id),
  kind TEXT NOT NULL,
  path TEXT,
  digest TEXT NOT NULL CHECK (length(digest) = 64 AND digest NOT GLOB '*[^0-9a-f]*'),
  produced_by TEXT NOT NULL,
  produced_at TEXT NOT NULL,
  verification TEXT NOT NULL DEFAULT 'unverified' CHECK (verification IN ('unverified','verified','failed')),
  reviewer_ref TEXT,
  supersedes_id TEXT REFERENCES evidence(id),
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_evidence_task ON evidence(task_id);
CREATE INDEX IF NOT EXISTS idx_evidence_goal ON evidence(goal_id);

CREATE TABLE IF NOT EXISTS gate_result (
  id TEXT PRIMARY KEY,
  task_id TEXT NOT NULL REFERENCES task(id),
  stage_id TEXT REFERENCES stage(id),
  subject_digest TEXT NOT NULL CHECK (length(subject_digest) = 64 AND subject_digest NOT GLOB '*[^0-9a-f]*'),
  attempt INTEGER NOT NULL CHECK (attempt >= 1),
  outcome TEXT NOT NULL CHECK (outcome IN ('approve','return','escalate','block')),
  requires_approval INTEGER NOT NULL DEFAULT 0 CHECK (requires_approval IN (0,1)),
  approval_status TEXT CHECK (approval_status IS NULL OR approval_status IN ('pending','approved','denied')),
  reviewer_session TEXT NOT NULL,
  reviewer_kind TEXT NOT NULL DEFAULT 'agent' CHECK (reviewer_kind IN ('agent','human','policy')),
  author_session TEXT,
  reason TEXT,
  decided_at TEXT NOT NULL,
  supersedes_id TEXT REFERENCES gate_result(id),
  created_at TEXT NOT NULL,
  CHECK (requires_approval = 0 OR approval_status = 'approved' OR outcome = 'return'),
  CHECK (reviewer_session <> COALESCE(author_session, '')),
  UNIQUE (task_id, attempt)
);

CREATE INDEX IF NOT EXISTS idx_gate_task ON gate_result(task_id, decided_at);

CREATE TABLE IF NOT EXISTS decision (
  id TEXT PRIMARY KEY,
  task_id TEXT REFERENCES task(id),
  gate_result_id TEXT REFERENCES gate_result(id),
  evidence_id TEXT REFERENCES evidence(id),
  outcome TEXT NOT NULL CHECK (outcome IN ('approve','return','escalate','block')),
  subject_digest TEXT NOT NULL CHECK (length(subject_digest) = 64 AND subject_digest NOT GLOB '*[^0-9a-f]*'),
  decided_by TEXT NOT NULL,
  decided_by_kind TEXT NOT NULL CHECK (decided_by_kind IN ('agent','human','policy')),
  approval_ref TEXT,
  rationale TEXT NOT NULL,
  parent_decision_id TEXT REFERENCES decision(id),
  decided_at TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_decision_task ON decision(task_id);

CREATE TABLE IF NOT EXISTS session_binding (
  id TEXT PRIMARY KEY,
  task_id TEXT NOT NULL REFERENCES task(id),
  session_id TEXT NOT NULL,
  agent_id TEXT,
  role TEXT,
  repo_binding_id TEXT REFERENCES repo_binding(id),
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','released','expired')),
  bound_at TEXT NOT NULL,
  released_at TEXT,
  revision INTEGER NOT NULL DEFAULT 1 CHECK (revision >= 1),
  UNIQUE (task_id, session_id)
);

CREATE INDEX IF NOT EXISTS idx_session_binding_task ON session_binding(task_id);

CREATE TABLE IF NOT EXISTS board_event (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  id TEXT NOT NULL UNIQUE,
  entity_type TEXT NOT NULL CHECK (entity_type IN ('project','repo_binding','goal','stage','task','deliverable','evidence','gate_result','decision','session_binding')),
  entity_id TEXT NOT NULL,
  event_type TEXT NOT NULL,
  actor TEXT NOT NULL,
  actor_session TEXT,
  at TEXT NOT NULL,
  revision_before INTEGER,
  revision_after INTEGER,
  before_json TEXT CHECK (before_json IS NULL OR json_valid(before_json)),
  after_json TEXT CHECK (after_json IS NULL OR json_valid(after_json))
);

CREATE INDEX IF NOT EXISTS idx_board_event_entity ON board_event(entity_type, entity_id, seq);

-- State machine: only the transitions below are allowed. Insert seed records in
-- 'assigned' (or 'review' for legacy done) and move them through the machine.
CREATE TRIGGER IF NOT EXISTS trg_task_transition_guard
BEFORE UPDATE OF status ON task
WHEN NEW.status <> OLD.status AND NOT (
  (OLD.status = 'assigned'     AND NEW.status IN ('in_progress','blocked','cancelled')) OR
  (OLD.status = 'in_progress'  AND NEW.status IN ('blocked','review','cancelled')) OR
  (OLD.status = 'blocked'      AND NEW.status IN ('in_progress','cancelled')) OR
  (OLD.status = 'review'       AND NEW.status IN ('in_progress','blocked','cancelled','done')) OR
  (OLD.status = 'done'         AND NEW.status = 'archived') OR
  (OLD.status = 'cancelled'    AND NEW.status = 'archived')
)
BEGIN
  SELECT RAISE(ABORT, 'invalid task transition');
END;

-- Done requires at least one evidence row (checked on insert and on transition).
CREATE TRIGGER IF NOT EXISTS trg_task_done_requires_evidence_insert
BEFORE INSERT ON task
WHEN NEW.status = 'done' AND NOT EXISTS (SELECT 1 FROM evidence WHERE task_id = NEW.id)
BEGIN
  SELECT RAISE(ABORT, 'task done requires evidence');
END;

CREATE TRIGGER IF NOT EXISTS trg_task_done_requires_evidence_update
BEFORE UPDATE OF status ON task
WHEN NEW.status = 'done' AND OLD.status <> 'done' AND NOT EXISTS (SELECT 1 FROM evidence WHERE task_id = NEW.id)
BEGIN
  SELECT RAISE(ABORT, 'task done requires evidence');
END;

-- CAS: every update of a mutable record increments revision by exactly one.
CREATE TRIGGER IF NOT EXISTS trg_project_revision_bump BEFORE UPDATE ON project
WHEN NEW.revision <> OLD.revision + 1
BEGIN SELECT RAISE(ABORT, 'project revision must increment by 1'); END;

CREATE TRIGGER IF NOT EXISTS trg_repo_binding_revision_bump BEFORE UPDATE ON repo_binding
WHEN NEW.revision <> OLD.revision + 1
BEGIN SELECT RAISE(ABORT, 'repo_binding revision must increment by 1'); END;

CREATE TRIGGER IF NOT EXISTS trg_goal_revision_bump BEFORE UPDATE ON goal
WHEN NEW.revision <> OLD.revision + 1
BEGIN SELECT RAISE(ABORT, 'goal revision must increment by 1'); END;

CREATE TRIGGER IF NOT EXISTS trg_stage_revision_bump BEFORE UPDATE ON stage
WHEN NEW.revision <> OLD.revision + 1
BEGIN SELECT RAISE(ABORT, 'stage revision must increment by 1'); END;

CREATE TRIGGER IF NOT EXISTS trg_task_revision_bump BEFORE UPDATE ON task
WHEN NEW.revision <> OLD.revision + 1
BEGIN SELECT RAISE(ABORT, 'task revision must increment by 1'); END;

CREATE TRIGGER IF NOT EXISTS trg_deliverable_revision_bump BEFORE UPDATE ON deliverable
WHEN NEW.revision <> OLD.revision + 1
BEGIN SELECT RAISE(ABORT, 'deliverable revision must increment by 1'); END;

CREATE TRIGGER IF NOT EXISTS trg_session_binding_revision_bump BEFORE UPDATE ON session_binding
WHEN NEW.revision <> OLD.revision + 1
BEGIN SELECT RAISE(ABORT, 'session_binding revision must increment by 1'); END;

-- Append-only: gate results, decisions, evidence and the audit log are immutable.
CREATE TRIGGER IF NOT EXISTS trg_gate_result_no_update BEFORE UPDATE ON gate_result
BEGIN SELECT RAISE(ABORT, 'gate_result is append-only'); END;
CREATE TRIGGER IF NOT EXISTS trg_gate_result_no_delete BEFORE DELETE ON gate_result
BEGIN SELECT RAISE(ABORT, 'gate_result is append-only'); END;
CREATE TRIGGER IF NOT EXISTS trg_decision_no_update BEFORE UPDATE ON decision
BEGIN SELECT RAISE(ABORT, 'decision is append-only'); END;
CREATE TRIGGER IF NOT EXISTS trg_decision_no_delete BEFORE DELETE ON decision
BEGIN SELECT RAISE(ABORT, 'decision is append-only'); END;
CREATE TRIGGER IF NOT EXISTS trg_evidence_no_update BEFORE UPDATE ON evidence
BEGIN SELECT RAISE(ABORT, 'evidence is append-only'); END;
CREATE TRIGGER IF NOT EXISTS trg_evidence_no_delete BEFORE DELETE ON evidence
BEGIN SELECT RAISE(ABORT, 'evidence is append-only'); END;
CREATE TRIGGER IF NOT EXISTS trg_board_event_no_update BEFORE UPDATE ON board_event
BEGIN SELECT RAISE(ABORT, 'board_event is append-only'); END;
CREATE TRIGGER IF NOT EXISTS trg_board_event_no_delete BEFORE DELETE ON board_event
BEGIN SELECT RAISE(ABORT, 'board_event is append-only'); END;

-- One audit event per task status transition. Exactly one row is inserted by the
-- trigger; callers do not write their own status events.
CREATE TRIGGER IF NOT EXISTS trg_task_status_event
AFTER UPDATE OF status ON task
WHEN NEW.status <> OLD.status
BEGIN
  INSERT INTO board_event (id, entity_type, entity_id, event_type, actor, actor_session, at, revision_before, revision_after, before_json, after_json)
  VALUES ('be_' || lower(hex(randomblob(8))), 'task', NEW.id, 'status', 'db-trigger', NEW.owner_session, NEW.updated_at,
          OLD.revision, NEW.revision, json_object('status', OLD.status), json_object('status', NEW.status));
END;

CREATE TRIGGER IF NOT EXISTS trg_gate_result_event
AFTER INSERT ON gate_result
BEGIN
  INSERT INTO board_event (id, entity_type, entity_id, event_type, actor, actor_session, at, revision_before, revision_after, before_json, after_json)
  VALUES ('be_' || lower(hex(randomblob(8))), 'gate_result', NEW.id, 'gate', NEW.reviewer_session, NEW.reviewer_session, NEW.created_at,
          NULL, NEW.attempt, NULL, json_object('outcome', NEW.outcome, 'subjectDigest', NEW.subject_digest, 'attempt', NEW.attempt));
END;

CREATE TRIGGER IF NOT EXISTS trg_decision_event
AFTER INSERT ON decision
BEGIN
  INSERT INTO board_event (id, entity_type, entity_id, event_type, actor, actor_session, at, revision_before, revision_after, before_json, after_json)
  VALUES ('be_' || lower(hex(randomblob(8))), 'decision', NEW.id, 'decision', NEW.decided_by, NULL, NEW.created_at,
          NULL, NULL, NULL, json_object('outcome', NEW.outcome, 'subjectDigest', NEW.subject_digest, 'kind', NEW.decided_by_kind));
END;
