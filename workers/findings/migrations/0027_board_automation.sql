-- 0027_board_automation.sql
-- P2 board automations (P2-owned; P3 owns 0028 worktree/task_binding/evidence_identity).
-- Additive only: five P2 tables + triggers; no change to P1 0025 tables or invariants.
-- WIP limits and transition rules are enforced in the Worker board command transaction
-- (integrations/board-api) plus the existing 0025 task triggers; triggers here enforce
-- notification receipts, approval digest binding and append-only command logging.

CREATE TABLE IF NOT EXISTS board_notification (
  id TEXT PRIMARY KEY,
  event_seq INTEGER NOT NULL CHECK (event_seq >= 0),
  task_id TEXT REFERENCES task(id),
  session_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  payload_json TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(payload_json)),
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','delivered','failed','expired')),
  attempts INTEGER NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  idempotency_key TEXT NOT NULL UNIQUE,
  created_at TEXT NOT NULL,
  delivered_at TEXT,
  message_id TEXT,
  error TEXT
);

CREATE INDEX IF NOT EXISTS idx_board_notification_status ON board_notification(status, created_at);
CREATE INDEX IF NOT EXISTS idx_board_notification_session ON board_notification(session_id, status);
CREATE INDEX IF NOT EXISTS idx_board_notification_task ON board_notification(task_id);

-- Single-consumer lease + event cursor for the Host outbox drain.
CREATE TABLE IF NOT EXISTS board_automation_cursor (
  consumer TEXT PRIMARY KEY,
  last_event_seq INTEGER NOT NULL DEFAULT 0 CHECK (last_event_seq >= 0),
  leased_until TEXT,
  updated_at TEXT NOT NULL
);

-- Owner approval record bound to request id + subject digest; the verdict itself is a
-- decision row (decided_by_kind='human', decided_by='rt/owner') and is never chat-parsed.
CREATE TABLE IF NOT EXISTS approval_request (
  id TEXT PRIMARY KEY,
  request_id TEXT NOT NULL UNIQUE,
  task_id TEXT REFERENCES task(id),
  gate_result_id TEXT REFERENCES gate_result(id),
  scope TEXT NOT NULL CHECK (scope IN ('E1','E2','E3','E4','E5','E6','task')),
  subject_digest TEXT NOT NULL CHECK (length(subject_digest) = 64 AND subject_digest NOT GLOB '*[^0-9a-f]*'),
  requested_by TEXT NOT NULL,
  required_outcome TEXT NOT NULL CHECK (required_outcome IN ('approve','return','escalate','block')),
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','approved','returned','denied','escalated','blocked','expired')),
  created_at TEXT NOT NULL,
  expires_at TEXT,
  decided_at TEXT,
  decision_id TEXT REFERENCES decision(id)
);

CREATE INDEX IF NOT EXISTS idx_approval_request_status ON approval_request(status, created_at);
CREATE INDEX IF NOT EXISTS idx_approval_request_task ON approval_request(task_id);
CREATE INDEX IF NOT EXISTS idx_approval_request_digest ON approval_request(subject_digest);

-- Idempotent board command log. Rows are append-only; exactly one result per key.
CREATE TABLE IF NOT EXISTS board_command (
  idempotency_key TEXT PRIMARY KEY,
  kind TEXT NOT NULL,
  task_id TEXT REFERENCES task(id),
  request_json TEXT NOT NULL CHECK (json_valid(request_json)),
  result_json TEXT NOT NULL CHECK (json_valid(result_json)),
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_board_command_task ON board_command(task_id);

-- Config records: enabled, pilot_project_id, wip_in_progress_per_project, wip_open_board,
-- idle_minutes, repeated_round_limit, notification_retry_cap, approval_expiry_hours,
-- lease_seconds. Seeded disabled with the D2/D3 values; the host enables the pilot project.
CREATE TABLE IF NOT EXISTS board_automation_config (
  key TEXT PRIMARY KEY,
  value_json TEXT NOT NULL CHECK (json_valid(value_json)),
  updated_at TEXT NOT NULL
);

INSERT OR IGNORE INTO board_automation_config (key, value_json, updated_at) VALUES
  ('enabled', '0', strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  ('pilot_project_id', 'null', strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  ('wip_in_progress_per_project', '5', strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  ('wip_open_board', '25', strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  ('idle_minutes', '15', strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  ('repeated_round_limit', '3', strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  ('notification_retry_cap', '3', strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  ('approval_expiry_hours', '24', strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  ('lease_seconds', '30', strftime('%Y-%m-%dT%H:%M:%fZ','now'));

-- Notification identity is immutable; only receipt fields move.
CREATE TRIGGER IF NOT EXISTS trg_board_notification_identity_immutable
BEFORE UPDATE ON board_notification
WHEN NEW.idempotency_key <> OLD.idempotency_key
  OR NEW.event_seq <> OLD.event_seq
  OR NEW.session_id <> OLD.session_id
  OR NEW.kind <> OLD.kind
  OR NEW.task_id IS NOT OLD.task_id
  OR NEW.payload_json <> OLD.payload_json
  OR NEW.created_at <> OLD.created_at
BEGIN
  SELECT RAISE(ABORT, 'board_notification identity is immutable');
END;

-- A delivered/failed/expired receipt is final.
CREATE TRIGGER IF NOT EXISTS trg_board_notification_receipt_final
BEFORE UPDATE ON board_notification
WHEN OLD.status IN ('delivered','failed','expired')
BEGIN
  SELECT RAISE(ABORT, 'board_notification receipt is final');
END;

CREATE TRIGGER IF NOT EXISTS trg_board_notification_no_delete
BEFORE DELETE ON board_notification
BEGIN
  SELECT RAISE(ABORT, 'board_notification rows are append-only (no delete)');
END;

-- Approval requests start pending and are final once decided (or expired).
CREATE TRIGGER IF NOT EXISTS trg_approval_request_insert_pending
BEFORE INSERT ON approval_request
WHEN NEW.status <> 'pending'
BEGIN
  SELECT RAISE(ABORT, 'approval_request must start pending');
END;

CREATE TRIGGER IF NOT EXISTS trg_approval_request_final
BEFORE UPDATE ON approval_request
WHEN OLD.status <> 'pending'
BEGIN
  SELECT RAISE(ABORT, 'approval_request is final once decided');
END;

CREATE TRIGGER IF NOT EXISTS trg_approval_request_no_delete
BEFORE DELETE ON approval_request
BEGIN
  SELECT RAISE(ABORT, 'approval_request rows are append-only (no delete)');
END;

-- Leaving pending requires a decision row whose subject_digest matches the request,
-- whose outcome matches the new status, and which was recorded by the owner.
CREATE TRIGGER IF NOT EXISTS trg_approval_request_decision_binding
BEFORE UPDATE ON approval_request
WHEN NEW.status IN ('approved','returned','denied','escalated','blocked')
BEGIN
  SELECT RAISE(ABORT, 'approval_request decision must match subject_digest, outcome and owner authority')
  WHERE NOT EXISTS (
    SELECT 1 FROM decision d
    WHERE d.id = NEW.decision_id
      AND d.subject_digest = NEW.subject_digest
      AND d.outcome = CASE NEW.status
        WHEN 'approved' THEN 'approve'
        WHEN 'returned' THEN 'return'
        WHEN 'denied' THEN 'block'
        WHEN 'escalated' THEN 'escalate'
        WHEN 'blocked' THEN 'block'
      END
      AND d.decided_by_kind = 'human'
      AND d.decided_by = 'rt/owner'
  );
END;

CREATE TRIGGER IF NOT EXISTS trg_approval_request_expiry_no_decision
BEFORE UPDATE ON approval_request
WHEN NEW.status = 'expired' AND NEW.decision_id IS NOT NULL
BEGIN
  SELECT RAISE(ABORT, 'expired approval_request must not carry a decision_id');
END;

-- Board command log is append-only.
CREATE TRIGGER IF NOT EXISTS trg_board_command_no_update
BEFORE UPDATE ON board_command
BEGIN
  SELECT RAISE(ABORT, 'board_command is append-only');
END;

CREATE TRIGGER IF NOT EXISTS trg_board_command_no_delete
BEFORE DELETE ON board_command
BEGIN
  SELECT RAISE(ABORT, 'board_command is append-only');
END;

-- P2 event feed completion: P1 emits events on status/gate_result/decision updates;
-- P2 adds task-created and deliverable-submitted events plus task-scoped gate/decision
-- events (carrying task_id + gate/decision id) so the Host automations can react
-- without polling every table. All are additive INSERT triggers on existing tables.
CREATE TRIGGER IF NOT EXISTS trg_p2_task_created_event
AFTER INSERT ON task
BEGIN
  INSERT INTO board_event (id, entity_type, entity_id, event_type, actor, actor_session, at, revision_after, after_json)
  VALUES ('be_' || lower(hex(randomblob(8))), 'task', NEW.id, 'created', 'db-trigger', NEW.owner_session, NEW.created_at,
          NEW.revision, json_object('status', NEW.status, 'owner_session', NEW.owner_session, 'project_id', NEW.project_id));
END;

CREATE TRIGGER IF NOT EXISTS trg_p2_task_status_event
AFTER UPDATE OF status ON task
WHEN NEW.status <> OLD.status
BEGIN
  INSERT INTO board_event (id, entity_type, entity_id, event_type, actor, actor_session, at, revision_before, revision_after, before_json, after_json)
  VALUES ('be_' || lower(hex(randomblob(8))), 'task', NEW.id, 'p2_status', 'db-trigger', NEW.owner_session, NEW.updated_at,
          OLD.revision, NEW.revision, json_object('status', OLD.status),
          json_object('status', NEW.status, 'owner_session', NEW.owner_session, 'project_id', NEW.project_id, 'revision', NEW.revision));
END;

CREATE TRIGGER IF NOT EXISTS trg_p2_deliverable_submitted_event
AFTER INSERT ON deliverable
WHEN NEW.status = 'submitted'
BEGIN
  INSERT INTO board_event (id, entity_type, entity_id, event_type, actor, actor_session, at, revision_after, after_json)
  VALUES ('be_' || lower(hex(randomblob(8))), 'deliverable', NEW.id, 'submitted', 'db-trigger', NEW.author_session, NEW.created_at,
          NEW.revision, json_object('task_id', NEW.task_id, 'kind', NEW.kind, 'status', NEW.status, 'author_session', NEW.author_session));
END;

CREATE TRIGGER IF NOT EXISTS trg_p2_gate_result_task_event
AFTER INSERT ON gate_result
BEGIN
  INSERT INTO board_event (id, entity_type, entity_id, event_type, actor, actor_session, at, revision_after, after_json)
  VALUES ('be_' || lower(hex(randomblob(8))), 'task', NEW.task_id, 'gate', NEW.reviewer_session, NEW.reviewer_session, NEW.created_at,
          NEW.attempt, json_object('gateResultId', NEW.id, 'outcome', NEW.outcome, 'subjectDigest', NEW.subject_digest, 'attempt', NEW.attempt, 'requiresApproval', NEW.requires_approval));
END;

CREATE TRIGGER IF NOT EXISTS trg_p2_decision_task_event
AFTER INSERT ON decision
WHEN NEW.task_id IS NOT NULL
BEGIN
  INSERT INTO board_event (id, entity_type, entity_id, event_type, actor, actor_session, at, after_json)
  VALUES ('be_' || lower(hex(randomblob(8))), 'task', NEW.task_id, 'decision', NEW.decided_by, NULL, NEW.created_at,
          json_object('decisionId', NEW.id, 'outcome', NEW.outcome, 'subjectDigest', NEW.subject_digest, 'approvalRef', NEW.approval_ref, 'decidedByKind', NEW.decided_by_kind, 'decidedBy', NEW.decided_by));
END;
