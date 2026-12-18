-- 0033_pm_control_plane.sql
-- PM control plane (additive): project focus, goal/task timeline columns, velocity
-- settings + observed seat samples, agent seats and pause/wake commands, structured
-- claims with evidence, knowledge-graph links and the reward ledger.
--
-- Additive only after 0025/0026/0027/0028/0029/0030/0031/0032: no existing table,
-- column, row or trigger is dropped or rewritten. All timestamps are UTC TEXT instants;
-- JSON columns carry a json_valid check; mutable records carry CAS `revision` with a
-- bump-by-one trigger; append-only records refuse UPDATE/DELETE.
--
-- Board-event triggers: board_event.entity_type in 0025 only permits
-- ('project','repo_binding','goal','stage','task','deliverable','evidence',
-- 'gate_result','decision','session_binding'). Focus therefore emits entity_type
-- 'project' / event_type 'focus_set'. Agent-session and claim board events are NOT
-- emitted here: adding new entity_type values would require rebuilding board_event
-- (not additive) and the current Host outbox intentionally ignores unknown events.
--
-- Seeds: only the owner-requested velocity setting for the pilot project
-- (max 8 / target 6 / utilisation 0.75 / window 3600, capacity_source owner-2026-12-16).
-- No session ids, claims, links, samples, commands or reward rows are seeded.
PRAGMA foreign_keys = ON;

-- ---------------------------------------------------------------------------
-- Project focus: objective, stage, active goal, success criteria, knowledge refs.
-- One row per project; updated through the PM API with an owner header.
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS project_focus (
  project_id TEXT PRIMARY KEY REFERENCES project(id),
  objective TEXT NOT NULL,
  stage TEXT NOT NULL CHECK (stage IN ('idea','research','plan','build','review','publish','operate')),
  active_goal_id TEXT REFERENCES goal(id),
  success_criteria_json TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(success_criteria_json)),
  knowledge_refs_json TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(knowledge_refs_json)),
  set_by TEXT NOT NULL,
  set_at TEXT NOT NULL,
  revision INTEGER NOT NULL DEFAULT 1 CHECK (revision >= 1)
);

-- Timeline columns on existing goal/task rows. Existing rows keep their data and get
-- the empty-array JSON defaults; no row is rewritten.
ALTER TABLE goal ADD COLUMN target_at TEXT;
ALTER TABLE goal ADD COLUMN started_at TEXT;
ALTER TABLE goal ADD COLUMN completed_at TEXT;
ALTER TABLE goal ADD COLUMN success_criteria_json TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(success_criteria_json));

ALTER TABLE task ADD COLUMN due_at TEXT;
ALTER TABLE task ADD COLUMN started_at TEXT;
ALTER TABLE task ADD COLUMN acceptance_json TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(acceptance_json));
ALTER TABLE task ADD COLUMN knowledge_refs_json TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(knowledge_refs_json));

-- ---------------------------------------------------------------------------
-- Velocity: owner-set capacity/utilisation targets plus append-only seat samples.
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS velocity_setting (
  project_id TEXT PRIMARY KEY,
  max_agents INTEGER NOT NULL CHECK (max_agents BETWEEN 1 AND 16),
  target_average_agents REAL NOT NULL CHECK (target_average_agents >= 0 AND target_average_agents <= max_agents),
  target_utilization REAL NOT NULL CHECK (target_utilization >= 0 AND target_utilization <= 1),
  measurement_window_seconds INTEGER NOT NULL CHECK (measurement_window_seconds >= 60),
  single_thread_reason TEXT,
  capacity_source TEXT NOT NULL DEFAULT 'owner',
  set_by TEXT NOT NULL,
  set_at TEXT NOT NULL,
  revision INTEGER NOT NULL DEFAULT 1 CHECK (revision >= 1)
);

-- Observed telemetry only: no invented target or estimate is stored here.
CREATE TABLE IF NOT EXISTS velocity_sample (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  project_id TEXT NOT NULL,
  sampled_at TEXT NOT NULL,
  running_agents INTEGER NOT NULL CHECK (running_agents >= 0),
  seats_json TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(seats_json)),
  source TEXT NOT NULL DEFAULT 'host',
  created_at TEXT NOT NULL
);

-- ---------------------------------------------------------------------------
-- Agent seats: control_state is the owner/Host intent (active/paused);
-- observed_status is what the Host last observed. Effective status = paused when
-- control_state = 'paused', otherwise observed_status.
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS agent_session (
  session_id TEXT PRIMARY KEY,
  agent_id TEXT,
  role_id TEXT NOT NULL,
  project_id TEXT NOT NULL,
  task_id TEXT,
  control_state TEXT NOT NULL DEFAULT 'active' CHECK (control_state IN ('active','paused')),
  observed_status TEXT NOT NULL DEFAULT 'offline' CHECK (observed_status IN ('running','idle','offline','unknown')),
  paused_at TEXT,
  pause_reason TEXT,
  paused_by TEXT,
  last_seen_at TEXT,
  current_task_id TEXT,
  updated_at TEXT NOT NULL,
  updated_by TEXT NOT NULL,
  revision INTEGER NOT NULL DEFAULT 1 CHECK (revision >= 1),
  metadata_json TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(metadata_json))
);

-- Pause/wake commands are enqueued by the API, processed by the Host, and finalised by
-- one receipt. Identity is immutable; a completed/failed receipt is final.
CREATE TABLE IF NOT EXISTS agent_command (
  id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL,
  command TEXT NOT NULL CHECK (command IN ('pause','wake')),
  payload_json TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(payload_json)),
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','completed','failed')),
  requested_by TEXT NOT NULL,
  requested_at TEXT NOT NULL,
  completed_at TEXT,
  result_json TEXT CHECK (result_json IS NULL OR json_valid(result_json)),
  error TEXT
);

-- ---------------------------------------------------------------------------
-- Claims: one atomic structured statement per row, with append-only evidence refs.
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS claim (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL,
  goal_id TEXT,
  task_id TEXT,
  statement TEXT NOT NULL,
  claim_type TEXT NOT NULL CHECK (claim_type IN ('objective','acceptance','finding','requirement','constraint','decision')),
  status TEXT NOT NULL DEFAULT 'proposed' CHECK (status IN ('proposed','supported','verified','contradicted','retired')),
  confidence TEXT NOT NULL DEFAULT 'unknown' CHECK (confidence IN ('low','medium','high','unknown')),
  created_by TEXT NOT NULL,
  created_at TEXT NOT NULL,
  revision INTEGER NOT NULL DEFAULT 1 CHECK (revision >= 1)
);

CREATE TABLE IF NOT EXISTS claim_evidence (
  claim_id TEXT NOT NULL REFERENCES claim(id),
  evidence_ref TEXT NOT NULL,
  source TEXT NOT NULL DEFAULT 'governance',
  relation TEXT NOT NULL DEFAULT 'supports' CHECK (relation IN ('supports','contradicts')),
  created_at TEXT NOT NULL,
  PRIMARY KEY (claim_id, evidence_ref, source)
);

-- ---------------------------------------------------------------------------
-- Knowledge-graph links from governance entities to BI nodes, and the reward ledger.
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS knowledge_link (
  id TEXT PRIMARY KEY,
  entity_type TEXT NOT NULL CHECK (entity_type IN ('project','goal','task','claim','deliverable')),
  entity_id TEXT NOT NULL,
  graph TEXT NOT NULL DEFAULT 'platform-economics-bi',
  node_id TEXT NOT NULL,
  relation TEXT NOT NULL CHECK (relation IN ('supports','defines','targets','publishes','derived-from')),
  created_by TEXT NOT NULL,
  created_at TEXT NOT NULL,
  UNIQUE (entity_type, entity_id, graph, node_id, relation)
);

-- Reward ledger: no points/weights/merit formula are invented by this migration; the
-- research design proposes the formula before any reward_event is recorded.
-- Outcome mapping from gate_result.outcome: approve -> validated, return -> returned,
-- block -> blocked, escalate -> escalated. The recorder API only records validated
-- outcomes (gate_result outcome='approve' plus verified evidence); returned/blocked/
-- escalated values remain representable for later approved flows.
-- fairness_class / run_class / observation_window_seconds are nullable research
-- dimensions: NULL/unknown means the event is not rank-eligible (no defaults invented).
CREATE TABLE IF NOT EXISTS reward_event (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL,
  agent_id TEXT,
  session_id TEXT,
  task_id TEXT,
  gate_result_id TEXT,
  outcome TEXT NOT NULL CHECK (outcome IN ('validated','returned','blocked','escalated')),
  cost_usd REAL,
  quality_score REAL,
  failure_class TEXT,
  fairness_class TEXT,
  run_class TEXT,
  observation_window_seconds INTEGER CHECK (observation_window_seconds IS NULL OR observation_window_seconds >= 0),
  cohort TEXT NOT NULL,
  basis_json TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(basis_json)),
  recorded_by TEXT NOT NULL,
  recorded_at TEXT NOT NULL
);

-- ---------------------------------------------------------------------------
-- Indexes for project/work/claims/links/commands/samples.
-- ---------------------------------------------------------------------------
CREATE INDEX IF NOT EXISTS idx_project_focus_stage ON project_focus(stage);
CREATE INDEX IF NOT EXISTS idx_goal_project_target ON goal(project_id, target_at);
CREATE INDEX IF NOT EXISTS idx_goal_target ON goal(target_at);
CREATE INDEX IF NOT EXISTS idx_task_project_due ON task(project_id, due_at);
CREATE INDEX IF NOT EXISTS idx_task_due ON task(due_at);
CREATE INDEX IF NOT EXISTS idx_velocity_sample_project_sampled ON velocity_sample(project_id, sampled_at);
CREATE INDEX IF NOT EXISTS idx_agent_session_project_role ON agent_session(project_id, role_id, control_state);
CREATE INDEX IF NOT EXISTS idx_agent_session_role ON agent_session(role_id, control_state);
CREATE INDEX IF NOT EXISTS idx_agent_session_control ON agent_session(control_state);
CREATE INDEX IF NOT EXISTS idx_agent_command_status ON agent_command(status, requested_at);
CREATE INDEX IF NOT EXISTS idx_agent_command_session ON agent_command(session_id, status);
CREATE INDEX IF NOT EXISTS idx_claim_project ON claim(project_id, status);
CREATE INDEX IF NOT EXISTS idx_claim_goal ON claim(goal_id);
CREATE INDEX IF NOT EXISTS idx_claim_task ON claim(task_id);
CREATE INDEX IF NOT EXISTS idx_claim_evidence_claim ON claim_evidence(claim_id, relation);
CREATE INDEX IF NOT EXISTS idx_knowledge_link_entity ON knowledge_link(entity_type, entity_id);
CREATE INDEX IF NOT EXISTS idx_knowledge_link_node ON knowledge_link(graph, node_id);
CREATE INDEX IF NOT EXISTS idx_reward_event_project ON reward_event(project_id, recorded_at);
CREATE INDEX IF NOT EXISTS idx_reward_event_agent ON reward_event(agent_id, recorded_at);
CREATE INDEX IF NOT EXISTS idx_reward_event_task ON reward_event(task_id);
-- One reward event per gate result (idempotent ledger recorder); NULL gate ids stay unconstrained.
CREATE UNIQUE INDEX IF NOT EXISTS idx_reward_event_gate_result ON reward_event(gate_result_id) WHERE gate_result_id IS NOT NULL;

-- ---------------------------------------------------------------------------
-- Owner-requested velocity seed for the pilot project. No sample is seeded.
-- ---------------------------------------------------------------------------
INSERT OR IGNORE INTO velocity_setting
  (project_id, max_agents, target_average_agents, target_utilization, measurement_window_seconds, single_thread_reason, capacity_source, set_by, set_at, revision)
VALUES
  ('proj-race-team', 8, 6, 0.75, 3600, NULL, 'owner-2026-12-16', 'rt/owner', strftime('%Y-%m-%dT%H:%M:%fZ','now'), 1);

-- ---------------------------------------------------------------------------
-- CAS revision triggers (same convention as 0025/0028: updates increment by exactly 1).
-- ---------------------------------------------------------------------------
CREATE TRIGGER IF NOT EXISTS trg_project_focus_revision_bump BEFORE UPDATE ON project_focus
WHEN NEW.revision <> OLD.revision + 1
BEGIN SELECT RAISE(ABORT, 'project_focus revision must increment by 1'); END;

CREATE TRIGGER IF NOT EXISTS trg_velocity_setting_revision_bump BEFORE UPDATE ON velocity_setting
WHEN NEW.revision <> OLD.revision + 1
BEGIN SELECT RAISE(ABORT, 'velocity_setting revision must increment by 1'); END;

CREATE TRIGGER IF NOT EXISTS trg_agent_session_revision_bump BEFORE UPDATE ON agent_session
WHEN NEW.revision <> OLD.revision + 1
BEGIN SELECT RAISE(ABORT, 'agent_session revision must increment by 1'); END;

CREATE TRIGGER IF NOT EXISTS trg_claim_revision_bump BEFORE UPDATE ON claim
WHEN NEW.revision <> OLD.revision + 1
BEGIN SELECT RAISE(ABORT, 'claim revision must increment by 1'); END;

-- ---------------------------------------------------------------------------
-- Focus audit event. board_event.entity_type 'project' is the only existing type that
-- can carry a project-scoped focus change without rebuilding board_event in 0025.
-- ---------------------------------------------------------------------------
CREATE TRIGGER IF NOT EXISTS trg_project_focus_event_insert AFTER INSERT ON project_focus
BEGIN
  INSERT INTO board_event (id, entity_type, entity_id, event_type, actor, actor_session, at, revision_before, revision_after, before_json, after_json)
  VALUES ('be_' || lower(hex(randomblob(8))), 'project', NEW.project_id, 'focus_set', NEW.set_by, NULL, NEW.set_at,
          NULL, NEW.revision, NULL,
          json_object('stage', NEW.stage, 'activeGoalId', NEW.active_goal_id, 'objective', NEW.objective, 'revision', NEW.revision));
END;

CREATE TRIGGER IF NOT EXISTS trg_project_focus_event_update AFTER UPDATE ON project_focus
BEGIN
  INSERT INTO board_event (id, entity_type, entity_id, event_type, actor, actor_session, at, revision_before, revision_after, before_json, after_json)
  VALUES ('be_' || lower(hex(randomblob(8))), 'project', NEW.project_id, 'focus_set', NEW.set_by, NULL, NEW.set_at,
          OLD.revision, NEW.revision,
          json_object('stage', OLD.stage, 'activeGoalId', OLD.active_goal_id, 'objective', OLD.objective, 'revision', OLD.revision),
          json_object('stage', NEW.stage, 'activeGoalId', NEW.active_goal_id, 'objective', NEW.objective, 'revision', NEW.revision));
END;

-- ---------------------------------------------------------------------------
-- Append-only records: samples, claim evidence, knowledge links, reward events.
-- ---------------------------------------------------------------------------
CREATE TRIGGER IF NOT EXISTS trg_velocity_sample_no_update BEFORE UPDATE ON velocity_sample
BEGIN SELECT RAISE(ABORT, 'velocity_sample is append-only'); END;
CREATE TRIGGER IF NOT EXISTS trg_velocity_sample_no_delete BEFORE DELETE ON velocity_sample
BEGIN SELECT RAISE(ABORT, 'velocity_sample is append-only'); END;

CREATE TRIGGER IF NOT EXISTS trg_claim_evidence_no_update BEFORE UPDATE ON claim_evidence
BEGIN SELECT RAISE(ABORT, 'claim_evidence is append-only'); END;
CREATE TRIGGER IF NOT EXISTS trg_claim_evidence_no_delete BEFORE DELETE ON claim_evidence
BEGIN SELECT RAISE(ABORT, 'claim_evidence is append-only'); END;

CREATE TRIGGER IF NOT EXISTS trg_knowledge_link_no_update BEFORE UPDATE ON knowledge_link
BEGIN SELECT RAISE(ABORT, 'knowledge_link is append-only'); END;
CREATE TRIGGER IF NOT EXISTS trg_knowledge_link_no_delete BEFORE DELETE ON knowledge_link
BEGIN SELECT RAISE(ABORT, 'knowledge_link is append-only'); END;

CREATE TRIGGER IF NOT EXISTS trg_reward_event_no_update BEFORE UPDATE ON reward_event
BEGIN SELECT RAISE(ABORT, 'reward_event is append-only'); END;
CREATE TRIGGER IF NOT EXISTS trg_reward_event_no_delete BEFORE DELETE ON reward_event
BEGIN SELECT RAISE(ABORT, 'reward_event is append-only'); END;

-- ---------------------------------------------------------------------------
-- Agent commands: must start pending; identity immutable; final receipt is final;
-- completed/failed require completed_at; no delete.
-- ---------------------------------------------------------------------------
CREATE TRIGGER IF NOT EXISTS trg_agent_command_insert_pending BEFORE INSERT ON agent_command
WHEN NEW.status <> 'pending'
BEGIN SELECT RAISE(ABORT, 'agent_command must start pending'); END;

CREATE TRIGGER IF NOT EXISTS trg_agent_command_identity_immutable BEFORE UPDATE ON agent_command
WHEN NEW.session_id <> OLD.session_id
  OR NEW.command <> OLD.command
  OR NEW.payload_json <> OLD.payload_json
  OR NEW.requested_by <> OLD.requested_by
  OR NEW.requested_at <> OLD.requested_at
BEGIN SELECT RAISE(ABORT, 'agent_command identity is immutable'); END;

CREATE TRIGGER IF NOT EXISTS trg_agent_command_receipt_final BEFORE UPDATE ON agent_command
WHEN OLD.status <> 'pending'
BEGIN SELECT RAISE(ABORT, 'agent_command receipt is final'); END;

CREATE TRIGGER IF NOT EXISTS trg_agent_command_receipt_fields BEFORE UPDATE ON agent_command
WHEN NEW.status IN ('completed','failed') AND NEW.completed_at IS NULL
BEGIN SELECT RAISE(ABORT, 'agent_command receipt requires completed_at'); END;

CREATE TRIGGER IF NOT EXISTS trg_agent_command_no_delete BEFORE DELETE ON agent_command
BEGIN SELECT RAISE(ABORT, 'agent_command rows are retained (no delete)'); END;
