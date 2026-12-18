-- 0031_approval_routing.sql
-- DB-governed Watchdog approval routing: a versioned, owner-approved routing policy,
-- one owner-approved plan envelope per lap with immutable per-step digest pins, an
-- independent rt/reviewer decision reference, and a Host receipt reference.
--
-- Binding to authoritative records (S0 reading):
--   * owner approval request / decision: approval_request + decision (0025, 0027)
--   * plan subject digest: planning_artifacts kind=plan (Worker planSubjectDigest)
--   * reviewer identity: planning_assignments(role_id='rt/reviewer', owner_session) or
--     task(role_id='rt/reviewer', owner_session) + session_binding (0025)
--   * stage/gate rows: gate_result + decision + board_event (0025/0027)
--   * project scope: project + task (0025)
-- This migration is additive; 0025/0027 invariants (including owner-only approval_request
-- decisions) are unchanged. A delegated reviewer decision never transitions an
-- approval_request; it is bound to a plan step through independent_decision_reference.
PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS approval_routing_policy (
  id TEXT PRIMARY KEY,
  version TEXT NOT NULL UNIQUE CHECK (length(trim(version)) > 0),
  status TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft','active','retired')),
  rules_json TEXT NOT NULL CHECK (json_valid(rules_json)),
  rules_digest TEXT NOT NULL CHECK (length(rules_digest) = 64 AND rules_digest NOT GLOB '*[^0-9a-f]*'),
  approval_request_id TEXT NOT NULL UNIQUE REFERENCES approval_request(id),
  requested_by TEXT NOT NULL CHECK (length(trim(requested_by)) > 0),
  created_at TEXT NOT NULL,
  activated_at TEXT,
  retired_at TEXT
);

-- The policy record is immutable except for its lifecycle status/timestamps.
CREATE TRIGGER IF NOT EXISTS trg_approval_routing_policy_insert_draft
BEFORE INSERT ON approval_routing_policy
WHEN NEW.status <> 'draft'
BEGIN
  SELECT RAISE(ABORT, 'approval_routing_policy must start as draft');
END;

CREATE TRIGGER IF NOT EXISTS trg_approval_routing_policy_identity_immutable
BEFORE UPDATE ON approval_routing_policy
WHEN NEW.version <> OLD.version
  OR NEW.rules_json <> OLD.rules_json
  OR NEW.rules_digest <> OLD.rules_digest
  OR NEW.approval_request_id <> OLD.approval_request_id
  OR NEW.requested_by <> OLD.requested_by
  OR NEW.created_at <> OLD.created_at
BEGIN
  SELECT RAISE(ABORT, 'approval_routing_policy identity and rules are immutable; create a new version');
END;

CREATE TRIGGER IF NOT EXISTS trg_approval_routing_policy_status_transition
BEFORE UPDATE OF status ON approval_routing_policy
WHEN NOT (
  (OLD.status = 'draft' AND NEW.status IN ('active','retired')) OR
  (OLD.status = 'active' AND NEW.status = 'retired')
)
BEGIN
  SELECT RAISE(ABORT, 'invalid approval_routing_policy status transition');
END;

CREATE TRIGGER IF NOT EXISTS trg_approval_routing_policy_single_active
BEFORE UPDATE OF status ON approval_routing_policy
WHEN NEW.status = 'active' AND EXISTS (
  SELECT 1 FROM approval_routing_policy p WHERE p.status = 'active' AND p.id <> NEW.id
)
BEGIN
  SELECT RAISE(ABORT, 'only one approval_routing_policy may be active; retire the current policy first');
END;

-- Activation requires the owner decision bound to the exact rules digest (E2 policy change).
CREATE TRIGGER IF NOT EXISTS trg_approval_routing_policy_activation_owner
BEFORE UPDATE OF status ON approval_routing_policy
WHEN NEW.status = 'active'
BEGIN
  SELECT RAISE(ABORT, 'policy activation requires an approved owner decision bound to rules_digest')
  WHERE NOT EXISTS (
    SELECT 1
    FROM approval_request ar
    JOIN decision d ON d.id = ar.decision_id
    WHERE ar.id = NEW.approval_request_id
      AND ar.status = 'approved'
      AND ar.scope = 'E2'
      AND ar.subject_digest = NEW.rules_digest
      AND d.subject_digest = NEW.rules_digest
      AND d.outcome = 'approve'
      AND d.decided_by_kind = 'human'
      AND d.decided_by = 'rt/owner'
  );
END;

-- Owner approval of the linked E2 request activates the draft policy and retires the
-- previous active policy in the same statement. No manual activation step.
CREATE TRIGGER IF NOT EXISTS trg_approval_routing_policy_auto_activate_retire
AFTER UPDATE OF status ON approval_request
WHEN NEW.status = 'approved' AND EXISTS (
  SELECT 1 FROM approval_routing_policy WHERE approval_request_id = NEW.id AND status = 'draft'
)
BEGIN
  UPDATE approval_routing_policy
     SET status = 'retired',
         retired_at = COALESCE(NEW.decided_at, strftime('%Y-%m-%dT%H:%M:%fZ','now'))
   WHERE status = 'active';
  UPDATE approval_routing_policy
     SET status = 'active',
         activated_at = COALESCE(NEW.decided_at, strftime('%Y-%m-%dT%H:%M:%fZ','now'))
   WHERE approval_request_id = NEW.id AND status = 'draft';
END;

CREATE TRIGGER IF NOT EXISTS trg_approval_routing_policy_no_delete
BEFORE DELETE ON approval_routing_policy
BEGIN
  SELECT RAISE(ABORT, 'approval_routing_policy rows are retained; retire instead of delete');
END;

-- One owner-approved plan envelope per lap. plan_digest is the digest of the exact plan
-- artifact bytes (planning_artifacts kind=plan); the owner approval_request embeds it.
CREATE TABLE IF NOT EXISTS approval_plan_envelope (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES project(id),
  task_id TEXT REFERENCES task(id),
  plan_ref TEXT NOT NULL CHECK (length(trim(plan_ref)) > 0),
  plan_digest TEXT NOT NULL CHECK (length(plan_digest) = 64 AND plan_digest NOT GLOB '*[^0-9a-f]*'),
  requested_by TEXT NOT NULL CHECK (length(trim(requested_by)) > 0),
  author_session TEXT NOT NULL CHECK (length(trim(author_session)) > 0),
  approval_request_id TEXT NOT NULL UNIQUE REFERENCES approval_request(id),
  expires_at TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_approval_plan_envelope_project ON approval_plan_envelope(project_id, expires_at);
CREATE INDEX IF NOT EXISTS idx_approval_plan_envelope_task ON approval_plan_envelope(task_id);

CREATE TRIGGER IF NOT EXISTS trg_approval_plan_envelope_no_update
BEFORE UPDATE ON approval_plan_envelope
BEGIN
  SELECT RAISE(ABORT, 'approval_plan_envelope is immutable');
END;

CREATE TRIGGER IF NOT EXISTS trg_approval_plan_envelope_no_delete
BEFORE DELETE ON approval_plan_envelope
BEGIN
  SELECT RAISE(ABORT, 'approval_plan_envelope rows are retained');
END;

-- Per-step payload digest pinning. Steps are immutable and may only be added while the
-- plan owner approval is still pending; after approval the pinned child digests cannot
-- drift. required_route is resolved from the active DB policy, never from the request.
CREATE TABLE IF NOT EXISTS approval_plan_step (
  id TEXT PRIMARY KEY,
  envelope_id TEXT NOT NULL REFERENCES approval_plan_envelope(id),
  step_key TEXT NOT NULL CHECK (length(trim(step_key)) > 0),
  task_id TEXT REFERENCES task(id),
  operation TEXT NOT NULL CHECK (length(trim(operation)) > 0),
  provider TEXT NOT NULL CHECK (length(trim(provider)) > 0),
  request_id TEXT NOT NULL UNIQUE CHECK (length(trim(request_id)) > 0),
  subject_digest TEXT NOT NULL CHECK (length(subject_digest) = 64 AND subject_digest NOT GLOB '*[^0-9a-f]*'),
  payload_sha256 TEXT CHECK (payload_sha256 IS NULL OR (length(payload_sha256) = 64 AND payload_sha256 NOT GLOB '*[^0-9a-f]*')),
  required_route TEXT NOT NULL CHECK (required_route IN ('owner','delegated_reviewer')),
  required_role_id TEXT,
  policy_id TEXT NOT NULL REFERENCES approval_routing_policy(id),
  author_session TEXT NOT NULL CHECK (length(trim(author_session)) > 0),
  created_at TEXT NOT NULL,
  UNIQUE (envelope_id, step_key),
  CHECK (required_route <> 'delegated_reviewer' OR required_role_id = 'rt/reviewer')
);

CREATE INDEX IF NOT EXISTS idx_approval_plan_step_envelope ON approval_plan_step(envelope_id, step_key);
CREATE INDEX IF NOT EXISTS idx_approval_plan_step_policy ON approval_plan_step(policy_id);

CREATE TRIGGER IF NOT EXISTS trg_approval_plan_step_insert_pending
BEFORE INSERT ON approval_plan_step
WHEN (
  SELECT ar.status
  FROM approval_plan_envelope e
  JOIN approval_request ar ON ar.id = e.approval_request_id
  WHERE e.id = NEW.envelope_id
) <> 'pending'
BEGIN
  SELECT RAISE(ABORT, 'plan steps may only be added while the plan owner approval is pending');
END;

-- A step must pin the route resolved by the active policy for its operation class.
CREATE TRIGGER IF NOT EXISTS trg_approval_plan_step_route_guard
BEFORE INSERT ON approval_plan_step
WHEN EXISTS (
  SELECT 1 FROM approval_routing_policy p
  WHERE p.id = NEW.policy_id AND p.status <> 'active'
)
BEGIN
  SELECT RAISE(ABORT, 'plan step must bind the active approval_routing_policy');
END;

CREATE TRIGGER IF NOT EXISTS trg_approval_plan_step_no_update
BEFORE UPDATE ON approval_plan_step
BEGIN
  SELECT RAISE(ABORT, 'approval_plan_step is immutable; pinned payload digests cannot drift');
END;

CREATE TRIGGER IF NOT EXISTS trg_approval_plan_step_no_delete
BEFORE DELETE ON approval_plan_step
BEGIN
  SELECT RAISE(ABORT, 'approval_plan_step rows are retained');
END;

-- A delegated reviewer decision is bound to the exact step digest, signer identity,
-- policy version and evidence refs. It never transitions approval_request.
CREATE TABLE IF NOT EXISTS independent_decision_reference (
  decision_id TEXT PRIMARY KEY REFERENCES decision(id),
  envelope_id TEXT NOT NULL REFERENCES approval_plan_envelope(id),
  step_id TEXT NOT NULL REFERENCES approval_plan_step(id),
  signer_session TEXT NOT NULL CHECK (length(trim(signer_session)) > 0),
  signer_role_id TEXT NOT NULL CHECK (signer_role_id = 'rt/reviewer'),
  subject_digest TEXT NOT NULL CHECK (length(subject_digest) = 64 AND subject_digest NOT GLOB '*[^0-9a-f]*'),
  policy_id TEXT NOT NULL REFERENCES approval_routing_policy(id),
  evidence_refs_json TEXT NOT NULL CHECK (json_valid(evidence_refs_json) AND json_array_length(evidence_refs_json) > 0),
  created_at TEXT NOT NULL,
  UNIQUE (step_id, decision_id)
);

CREATE INDEX IF NOT EXISTS idx_independent_decision_step ON independent_decision_reference(step_id, created_at);
CREATE INDEX IF NOT EXISTS idx_independent_decision_signer ON independent_decision_reference(signer_session);

CREATE TRIGGER IF NOT EXISTS trg_independent_decision_reference_guard
BEFORE INSERT ON independent_decision_reference
WHEN NOT EXISTS (
  SELECT 1
  FROM decision d
  JOIN approval_plan_step s ON s.id = NEW.step_id
  JOIN approval_plan_envelope e ON e.id = NEW.envelope_id
  WHERE d.id = NEW.decision_id
    AND d.subject_digest = NEW.subject_digest
    AND s.subject_digest = NEW.subject_digest
    AND s.envelope_id = NEW.envelope_id
    AND s.policy_id = NEW.policy_id
    AND d.decided_by = NEW.signer_session
    AND d.decided_by_kind = 'agent'
    AND d.outcome IN ('approve','return','escalate','block')
    AND d.evidence_id IS NULL
    AND NEW.signer_session <> s.author_session
    AND NEW.signer_session <> e.requested_by
    AND NEW.signer_session <> e.author_session
    AND (
      EXISTS (
        SELECT 1 FROM planning_assignments pa
        WHERE pa.owner_session = NEW.signer_session
          AND pa.role_id = 'rt/reviewer'
          AND pa.status IN ('assigned','in_progress','submitted','completed')
      )
      OR EXISTS (
        SELECT 1 FROM task t
        WHERE t.owner_session = NEW.signer_session
          AND t.role_id = 'rt/reviewer'
          AND t.status IN ('assigned','in_progress','review')
      )
      OR EXISTS (
        SELECT 1
        FROM session_binding sb
        JOIN task t2 ON t2.id = sb.task_id
        WHERE sb.session_id = NEW.signer_session
          AND sb.status = 'active'
          AND t2.role_id = 'rt/reviewer'
      )
    )
)
BEGIN
  SELECT RAISE(ABORT, 'independent decision reference requires an agent decision bound to the step digest, an independent signer and an active rt/reviewer position');
END;

CREATE TRIGGER IF NOT EXISTS trg_independent_decision_reference_no_update
BEFORE UPDATE ON independent_decision_reference
BEGIN
  SELECT RAISE(ABORT, 'independent_decision_reference is append-only');
END;

CREATE TRIGGER IF NOT EXISTS trg_independent_decision_reference_no_delete
BEFORE DELETE ON independent_decision_reference
BEGIN
  SELECT RAISE(ABORT, 'independent_decision_reference is append-only');
END;

-- Host receipt reference for one plan step. The receipt digest is the pinned step digest;
-- the Host store remains the receipt of record, this row is the readback reference.
CREATE TABLE IF NOT EXISTS receipt_reference (
  id TEXT PRIMARY KEY,
  envelope_id TEXT NOT NULL REFERENCES approval_plan_envelope(id),
  step_id TEXT NOT NULL REFERENCES approval_plan_step(id),
  request_id TEXT NOT NULL,
  execution_id TEXT NOT NULL,
  receipt_digest TEXT NOT NULL CHECK (length(receipt_digest) = 64 AND receipt_digest NOT GLOB '*[^0-9a-f]*'),
  disposition TEXT NOT NULL CHECK (disposition IN ('completed','blocked')),
  result_json TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(result_json)),
  recorded_at TEXT NOT NULL,
  UNIQUE (request_id, execution_id)
);

CREATE INDEX IF NOT EXISTS idx_receipt_reference_step ON receipt_reference(step_id, recorded_at);

CREATE TRIGGER IF NOT EXISTS trg_receipt_reference_guard
BEFORE INSERT ON receipt_reference
WHEN NOT EXISTS (
  SELECT 1 FROM approval_plan_step s
  WHERE s.id = NEW.step_id
    AND s.envelope_id = NEW.envelope_id
    AND s.request_id = NEW.request_id
    AND s.subject_digest = NEW.receipt_digest
)
BEGIN
  SELECT RAISE(ABORT, 'receipt_reference must bind the pinned step request and subject digest');
END;

CREATE TRIGGER IF NOT EXISTS trg_receipt_reference_no_update
BEFORE UPDATE ON receipt_reference
BEGIN
  SELECT RAISE(ABORT, 'receipt_reference is append-only');
END;

CREATE TRIGGER IF NOT EXISTS trg_receipt_reference_no_delete
BEFORE DELETE ON receipt_reference
BEGIN
  SELECT RAISE(ABORT, 'receipt_reference is append-only');
END;

-- Project-management readback projection: policy -> envelope -> owner plan approval ->
-- step -> independent decision -> Host receipt. Derived only from DB rows.
CREATE VIEW IF NOT EXISTS v_approval_routing_readback AS
SELECT
  e.id AS envelope_id,
  e.project_id,
  e.task_id,
  e.plan_ref,
  e.plan_digest,
  e.requested_by,
  e.author_session AS plan_author_session,
  e.expires_at,
  e.created_at AS envelope_created_at,
  ar.id AS plan_approval_request_id,
  ar.request_id AS plan_approval_request_ref,
  ar.status AS plan_approval_status,
  ar.subject_digest AS plan_approval_subject_digest,
  ar.decision_id AS plan_approval_decision_id,
  ar.decided_at AS plan_approved_at,
  s.id AS step_id,
  s.step_key,
  s.operation,
  s.provider,
  s.request_id AS step_request_id,
  s.subject_digest AS step_subject_digest,
  s.payload_sha256 AS step_payload_sha256,
  s.required_route,
  s.required_role_id,
  s.policy_id,
  p.version AS policy_version,
  p.status AS policy_status,
  p.rules_digest,
  idr.decision_id AS independent_decision_id,
  d.outcome AS independent_decision_outcome,
  d.decided_by AS signer_session,
  d.decided_by_kind AS signer_kind,
  idr.signer_role_id,
  idr.evidence_refs_json,
  rr.execution_id AS receipt_execution_id,
  rr.disposition AS receipt_disposition,
  rr.receipt_digest,
  rr.recorded_at AS receipt_recorded_at
FROM approval_plan_envelope e
JOIN approval_request ar ON ar.id = e.approval_request_id
JOIN approval_plan_step s ON s.envelope_id = e.id
JOIN approval_routing_policy p ON p.id = s.policy_id
LEFT JOIN independent_decision_reference idr ON idr.step_id = s.id
LEFT JOIN decision d ON d.id = idr.decision_id
LEFT JOIN receipt_reference rr ON rr.step_id = s.id;

-- Seed the initial routing policy as an unactivated draft awaiting owner approval (E2).
-- The rules are intentionally conservative: only additive governance records and the
-- read-only inventory operation are delegated; every other operation, and any
-- irreversible/destructive/sensitive or E1-E6 scope, remains owner-approved.
INSERT OR IGNORE INTO approval_request
  (id, request_id, task_id, gate_result_id, scope, subject_digest, requested_by, required_outcome, status, created_at, expires_at)
VALUES
  ('apr-policy-2026-12-1', 'policy-approval:arp-2026-12-1', NULL, NULL, 'E2',
   '27699c570453f73055fcc00bc3833f3917c9e0d5c6e29e04ae798a9e7b872b7e',
   'host-provisioning', 'approve', 'pending', strftime('%Y-%m-%dT%H:%M:%fZ','now'), NULL);

INSERT OR IGNORE INTO approval_routing_policy
  (id, version, status, rules_json, rules_digest, approval_request_id, requested_by, created_at)
VALUES
  ('arp-2026-12-1', '2026-12.1', 'draft',
   '{"schema":"approval_routing_policy@1","defaultRoute":"owner","rules":[{"ruleId":"owner-reserved-operations","route":"owner","match":{"operations":["deploy_worker","apply_migration","create_resource","profile_repoint","board_seed_cutover","legacy_state_write_refusal","legacy_checkout_archive"]}},{"ruleId":"owner-risk-effects","route":"owner","match":{"anyRiskFlags":["irreversible","destructive","sensitive"]}},{"ruleId":"owner-scope-classes","route":"owner","match":{"scopeClasses":["E1","E2","E3","E4","E5","E6"]}},{"ruleId":"delegated-routine-governance-records","route":"delegated_reviewer","roleId":"rt/reviewer","requiresPlanEnvelope":true,"requiresIndependentDecision":true,"match":{"operations":["inventory","planning_assignment_create","create_governed_bi_lap"],"noRiskFlags":["irreversible","destructive","sensitive"]}}]}',
   '27699c570453f73055fcc00bc3833f3917c9e0d5c6e29e04ae798a9e7b872b7e',
   'apr-policy-2026-12-1', 'host-provisioning', strftime('%Y-%m-%dT%H:%M:%fZ','now'));
