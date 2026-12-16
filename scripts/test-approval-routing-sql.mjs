import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'

const ROOT = new URL('..', import.meta.url).pathname
const SQL = [
  readFileSync(`${ROOT}workers/findings/migrations/0004_planning.sql`, 'utf8'),
  readFileSync(`${ROOT}workers/findings/migrations/0005_roles.sql`, 'utf8'),
  readFileSync(`${ROOT}workers/findings/migrations/0006_lead_model.sql`, 'utf8'),
  readFileSync(`${ROOT}db/0025_work_record.sql`, 'utf8'),
  readFileSync(`${ROOT}db/0027_board_automation.sql`, 'utf8'),
  readFileSync(`${ROOT}db/0028_repo_authority.sql`, 'utf8'),
  readFileSync(`${ROOT}db/0031_approval_routing.sql`, 'utf8'),
  readFileSync(`${ROOT}db/0032_approval_routing_plan_delegation.sql`, 'utf8'),
]
const HEX = 'a'.repeat(64)
const STEP_HEX = 'b'.repeat(64)
const at = 't'

function makeDb() {
  const db = new DatabaseSync(':memory:')
  db.exec('PRAGMA foreign_keys = ON;')
  for (const sql of SQL) db.exec(sql)
  db.prepare("INSERT INTO project (id, name, slug, owner, revision, created_at, updated_at) VALUES ('p1','Proj','proj','rt/owner',1,?,?)").run(at, at)
  db.prepare("INSERT INTO planning_assignments (id, role, title, brief, owner_session, status, created_at, updated_at, role_id, role_version) VALUES (?,?,?,?,?,?,?,?,?,?)")
    .run('asg-rev', 'reviewer', 'Review', 'Review', 'session-reviewer', 'in_progress', at, at, 'rt/reviewer', '2026-12')
  db.prepare("INSERT INTO planning_artifacts (id, assignment_id, kind, author_session, title, body_md, structured, status, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?,?)")
    .run('art-plan', 'asg-rev', 'plan', 'session-planner', 'Plan', '# Plan', '{}', 'submitted', at, at)
  db.prepare("INSERT INTO task (id, project_id, title, role, role_id, role_version, owner_session, status, revision, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,1,?,?)")
    .run('t1', 'p1', 'Task', 'lead', 'rt/lead', '2026-12', 'session-lead', 'assigned', at, at)
  return db
}

function ownerApprove(db, approvalRequestId, decisionId, digest, outcome = 'approve') {
  const status = { approve: 'approved', return: 'returned', escalate: 'escalated', block: 'blocked' }[outcome]
  db.prepare('INSERT INTO decision (id, task_id, gate_result_id, evidence_id, outcome, subject_digest, decided_by, decided_by_kind, approval_ref, rationale, decided_at, created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)')
    .run(decisionId, null, null, null, outcome, digest, 'rt/owner', 'human', approvalRequestId, 'owner decision', at, at)
  db.prepare('UPDATE approval_request SET status=?, decision_id=?, decided_at=? WHERE id=?').run(status, decisionId, at, approvalRequestId)
}

function addPlan(db, { approvalRequestId = 'apr-plan', requestId = 'plan-approval:ape-1', envelopeId = 'ape-1', stepId = 'aps-1', stepRequestId = 'war-step-1', policyId = 'arp-2026-12-2', planDigest = HEX, stepDigest = STEP_HEX, route = 'delegated_reviewer', roleId = 'rt/reviewer' } = {}) {
  db.prepare("INSERT INTO approval_request (id, request_id, task_id, gate_result_id, scope, subject_digest, requested_by, required_outcome, status, created_at, expires_at) VALUES (?,?,?,?,?,?,?,?, 'pending', ?, ?)")
    .run(approvalRequestId, requestId, 't1', null, 'task', planDigest, 'session-lead', 'approve', at, '2099-01-01T00:00:00.000Z')
  db.prepare('INSERT INTO approval_plan_envelope (id, project_id, task_id, plan_ref, plan_digest, requested_by, author_session, approval_request_id, expires_at, created_at) VALUES (?,?,?,?,?,?,?,?,?,?)')
    .run(envelopeId, 'p1', 't1', 'art-plan', planDigest, 'session-lead', 'session-planner', approvalRequestId, '2099-01-01T00:00:00.000Z', at)
  db.prepare('INSERT INTO approval_plan_step (id, envelope_id, step_key, task_id, operation, provider, request_id, subject_digest, payload_sha256, required_route, required_role_id, policy_id, author_session, created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)')
    .run(stepId, envelopeId, 'step-1', 't1', 'inventory', 'cloudflare', stepRequestId, stepDigest, null, route, roleId, policyId, 'session-lead', at)
}

test('0031 creates the routing records and seeds a draft policy with a pending owner E2 request', () => {
  const db = makeDb()
  const names = db.prepare("SELECT name FROM sqlite_master WHERE type IN ('table','view') AND name IN ('approval_routing_policy','approval_plan_envelope','approval_plan_step','independent_decision_reference','receipt_reference','v_approval_routing_readback') ORDER BY name").all().map(r => r.name)
  assert.deepEqual(names, ['approval_plan_envelope', 'approval_plan_step', 'approval_routing_policy', 'independent_decision_reference', 'receipt_reference', 'v_approval_routing_readback'])
  const oldPolicy = db.prepare("SELECT * FROM approval_routing_policy WHERE id='arp-2026-12-1'").get()
  assert.equal(oldPolicy.status, 'retired')
  const policy = db.prepare("SELECT * FROM approval_routing_policy WHERE id='arp-2026-12-2'").get()
  assert.equal(policy.version, '2026-12.2')
  assert.equal(policy.status, 'draft')
  assert.equal(policy.rules_digest, '4710a3739e5e11103ded2a151510bad6aa5302457d044074a6445c7137f8418b')
  const ar = db.prepare('SELECT status, scope, subject_digest FROM approval_request WHERE id=?').get('apr-policy-2026-12-2')
  assert.equal(ar.status, 'pending')
  assert.equal(ar.scope, 'E2')
  assert.equal(ar.subject_digest, policy.rules_digest)
})

test('policy: draft-only insert, immutable rules, owner-only activation, single active, auto-retire, no delete', () => {
  const db = makeDb()
  const policy = db.prepare("SELECT * FROM approval_routing_policy WHERE id='arp-2026-12-2'").get()
  assert.throws(() => db.prepare("INSERT INTO approval_routing_policy (id, version, status, rules_json, rules_digest, approval_request_id, requested_by, created_at) VALUES ('p2','v2','active','{}',?, 'apr-policy-2026-12-2','x',?)").run(HEX, at), /must start as draft/)
  assert.throws(() => db.prepare("UPDATE approval_routing_policy SET rules_json='{}' WHERE id='arp-2026-12-2'").run(), /immutable/)
  assert.throws(() => db.prepare("UPDATE approval_routing_policy SET status='active' WHERE id='arp-2026-12-2'").run(), /owner decision/)

  db.prepare("INSERT INTO approval_request (id, request_id, task_id, gate_result_id, scope, subject_digest, requested_by, required_outcome, status, created_at) VALUES ('apr-policy-2','policy-approval:arp-2',NULL,NULL,'E2',?,'host','approve','pending',?)").run(HEX, at)
  db.prepare("INSERT INTO approval_routing_policy (id, version, status, rules_json, rules_digest, approval_request_id, requested_by, created_at) VALUES ('arp-2','2026-12.3','draft','{}',?, 'apr-policy-2','host',?)").run(HEX, at)

  ownerApprove(db, 'apr-policy-2026-12-2', 'dec-policy-1', policy.rules_digest)
  assert.equal(db.prepare("SELECT status FROM approval_routing_policy WHERE id='arp-2026-12-2'").get().status, 'active')

  ownerApprove(db, 'apr-policy-2', 'dec-policy-2', HEX)
  assert.equal(db.prepare("SELECT status FROM approval_routing_policy WHERE id='arp-2026-12-2'").get().status, 'retired')
  assert.equal(db.prepare("SELECT status FROM approval_routing_policy WHERE id='arp-2'").get().status, 'active')
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM approval_routing_policy WHERE status='active'").get().n, 1)
  // Approving the superseded 0031 E2 request cannot activate the retired draft.
  ownerApprove(db, 'apr-policy-2026-12-1', 'dec-policy-old', '27699c570453f73055fcc00bc3833f3917c9e0d5c6e29e04ae798a9e7b872b7e')
  assert.equal(db.prepare("SELECT id FROM approval_routing_policy WHERE status='active'").get().id, 'arp-2')
  assert.throws(() => db.prepare("DELETE FROM approval_routing_policy WHERE id='arp-2'").run(), /retained|delete/)
})

test('plan envelope and step: immutable pins, pending-only step inserts, active policy binding, digest-pinned receipts', () => {
  const db = makeDb()
  const policy = db.prepare("SELECT * FROM approval_routing_policy WHERE id='arp-2026-12-2'").get()
  ownerApprove(db, 'apr-policy-2026-12-2', 'dec-policy', policy.rules_digest)
  addPlan(db, {})
  assert.throws(() => db.prepare("UPDATE approval_plan_step SET subject_digest=? WHERE id='aps-1'").run('c'.repeat(64)), /immutable/)
  assert.throws(() => db.prepare("DELETE FROM approval_plan_step WHERE id='aps-1'").run(), /retained|delete/)
  assert.throws(() => db.prepare("UPDATE approval_plan_envelope SET plan_digest=? WHERE id='ape-1'").run('c'.repeat(64)), /immutable/)

  ownerApprove(db, 'apr-plan', 'dec-plan', HEX)
  assert.throws(() => db.prepare('INSERT INTO approval_plan_step (id, envelope_id, step_key, task_id, operation, provider, request_id, subject_digest, payload_sha256, required_route, required_role_id, policy_id, author_session, created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)')
    .run('aps-2', 'ape-1', 'step-2', 't1', 'inventory', 'cloudflare', 'war-step-2', STEP_HEX, null, 'delegated_reviewer', 'rt/reviewer', policy.id, 'session-lead', at), /pending/)

  db.prepare('INSERT INTO receipt_reference (id, envelope_id, step_id, request_id, execution_id, receipt_digest, disposition, result_json, recorded_at) VALUES (?,?,?,?,?,?,?,?,?)')
    .run('rr-1', 'ape-1', 'aps-1', 'war-step-1', 'exe-1', STEP_HEX, 'completed', '{}', at)
  assert.throws(() => db.prepare('INSERT INTO receipt_reference (id, envelope_id, step_id, request_id, execution_id, receipt_digest, disposition, result_json, recorded_at) VALUES (?,?,?,?,?,?,?,?,?)')
    .run('rr-2', 'ape-1', 'aps-1', 'war-step-1', 'exe-2', 'c'.repeat(64), 'completed', '{}', at), /pinned step request and subject digest/)
  assert.throws(() => db.prepare("UPDATE receipt_reference SET disposition='blocked' WHERE id='rr-1'").run(), /append-only/)
  assert.throws(() => db.prepare("DELETE FROM receipt_reference WHERE id='rr-1'").run(), /append-only/)
})

test('independent decision reference: digest, signer identity and rt/reviewer position are enforced and append-only', () => {
  const db = makeDb()
  const policy = db.prepare("SELECT * FROM approval_routing_policy WHERE id='arp-2026-12-2'").get()
  ownerApprove(db, 'apr-policy-2026-12-2', 'dec-policy', policy.rules_digest)
  addPlan(db, {})
  ownerApprove(db, 'apr-plan', 'dec-plan', HEX)

  const decision = (id, signer, digest = STEP_HEX) => db.prepare('INSERT INTO decision (id, task_id, gate_result_id, evidence_id, outcome, subject_digest, decided_by, decided_by_kind, approval_ref, rationale, decided_at, created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)')
    .run(id, 't1', null, null, 'approve', digest, signer, 'agent', 'war-step-1', 'review', at, at)
  const ref = (decisionId, signer, digest = STEP_HEX) => db.prepare('INSERT INTO independent_decision_reference (decision_id, envelope_id, step_id, signer_session, signer_role_id, subject_digest, policy_id, evidence_refs_json, created_at) VALUES (?,?,?,?,?,?,?,?,?)')
    .run(decisionId, 'ape-1', 'aps-1', signer, 'rt/reviewer', digest, policy.id, JSON.stringify(['ev:1']), at)

  decision('dec-self', 'session-lead')
  assert.throws(() => ref('dec-self', 'session-lead'), /independent signer/)
  decision('dec-nopos', 'session-nobody')
  assert.throws(() => ref('dec-nopos', 'session-nobody'), /rt\/reviewer position/)
  decision('dec-wrong-digest', 'session-reviewer', 'c'.repeat(64))
  assert.throws(() => ref('dec-wrong-digest', 'session-reviewer', 'c'.repeat(64)), /subjectDigest|independent signer/)
  decision('dec-ok', 'session-reviewer')
  ref('dec-ok', 'session-reviewer')
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM independent_decision_reference WHERE step_id='aps-1'").get().n, 1)
  assert.throws(() => db.prepare("UPDATE independent_decision_reference SET signer_session='x' WHERE decision_id='dec-ok'").run(), /append-only/)
  assert.throws(() => db.prepare("DELETE FROM independent_decision_reference WHERE decision_id='dec-ok'").run(), /append-only/)

  const view = db.prepare('SELECT plan_approval_status, required_route, independent_decision_outcome, signer_session FROM v_approval_routing_readback').all()
  assert.equal(view.length, 1)
  assert.equal(view[0].plan_approval_status, 'approved')
  assert.equal(view[0].required_route, 'delegated_reviewer')
  assert.equal(view[0].independent_decision_outcome, 'approve')
  assert.equal(view[0].signer_session, 'session-reviewer')
})
