import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import worker from '../src/index.mjs'

const ROOT = new URL('../../../db/', import.meta.url)
const MIG = new URL('../migrations/', import.meta.url)
const SQL = [
  readFileSync(new URL('0004_planning.sql', MIG), 'utf8'),
  readFileSync(new URL('0005_roles.sql', MIG), 'utf8'),
  readFileSync(new URL('0006_lead_model.sql', MIG), 'utf8'),
  readFileSync(new URL('0009_memory_settings.sql', MIG), 'utf8'),
  readFileSync(new URL('0025_work_record.sql', ROOT), 'utf8'),
  readFileSync(new URL('0027_board_automation.sql', ROOT), 'utf8'),
  readFileSync(new URL('0028_repo_authority.sql', ROOT), 'utf8'),
  readFileSync(new URL('0031_approval_routing.sql', ROOT), 'utf8'),
  readFileSync(new URL('0032_approval_routing_plan_delegation.sql', ROOT), 'utf8'),
]
const FINDINGS = 'findings-test'
const HOST = 'host-test'
const at = '2026-12-16T20:00:00.000Z'
const hex = (c) => c.repeat(64)

function makeD1(db) {
  function statement(sql, params = []) {
    return {
      bind(...next) { return statement(sql, next) },
      async all() { return { results: db.prepare(sql).all(...params) } },
      async first() { return db.prepare(sql).get(...params) ?? null },
      async run() {
        const result = db.prepare(sql).run(...params)
        return { meta: { changes: Number(result.changes ?? 0) } }
      },
    }
  }
  return {
    prepare(sql) { return statement(sql) },
    async batch(statements) {
      db.exec('BEGIN')
      try {
        for (const item of statements) await item.run()
        db.exec('COMMIT')
      } catch (error) {
        db.exec('ROLLBACK')
        throw error
      }
      return []
    },
  }
}

function makeEnv() {
  const db = new DatabaseSync(':memory:')
  db.exec('PRAGMA foreign_keys = ON;')
  for (const sql of SQL) db.exec(sql)
  db.prepare("INSERT INTO project (id, name, slug, owner, revision, created_at, updated_at) VALUES (?,?,?,?,1,?,?)")
    .run('proj-race-team', 'Race Team', 'race-team', 'rt/owner', at, at)
  db.prepare("INSERT INTO planning_assignments (id, role, title, brief, owner_session, status, created_at, updated_at, role_id, role_version) VALUES (?,?,?,?,?,?,?,?,?,?)")
    .run('asg-plan-1', 'planner', 'Plan', 'Plan the lap', 'session-planner', 'in_progress', at, at, 'rt/planner', '2026-12')
  db.prepare("INSERT INTO planning_assignments (id, role, title, brief, owner_session, status, created_at, updated_at, role_id, role_version) VALUES (?,?,?,?,?,?,?,?,?,?)")
    .run('asg-rev-1', 'reviewer', 'Review', 'Review the plan', 'session-reviewer', 'in_progress', at, at, 'rt/reviewer', '2026-12')
  db.prepare("INSERT INTO planning_artifacts (id, assignment_id, kind, author_session, title, body_md, structured, status, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?,?)")
    .run('art-plan-1', 'asg-plan-1', 'plan', 'session-planner', 'Plan v1', '# Plan', '{"steps":["inventory"]}', 'submitted', at, at)
  db.prepare("INSERT INTO task (id, project_id, stage_id, title, role, role_id, role_version, owner_session, status, revision, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?,1,?,?)")
    .run('t-plan-1', 'proj-race-team', null, 'Task for plan', 'lead', 'rt/lead', '2026-12', 'session-lead', 'assigned', at, at)
  return { FINDINGS_TOKEN: FINDINGS, HOST_TOKEN: HOST, FINDINGS_DB: makeD1(db), db }
}

function call(env, path, { method = 'GET', body, bearer = FINDINGS, host = HOST, headers = {} } = {}) {
  const h = { ...headers }
  if (bearer) h.authorization = `Bearer ${bearer}`
  if (host) h['x-host-token'] = host
  if (body !== undefined) h['content-type'] = 'application/json'
  return worker.fetch(new Request(`https://worker.test${path}`, { method, headers: h, body: body === undefined ? undefined : JSON.stringify(body) }), env)
}

async function ownerApprovePolicy(env) {
  const res = await call(env, '/api/board/approval-decision', {
    method: 'POST',
    headers: { 'x-owner-approval': 'rt/owner' },
    body: { approvalRequestId: 'apr-policy-2026-12-2', decisionId: 'dec-policy-owner-1', outcome: 'approve', rationale: 'owner approves routing policy 2026-12.2' },
  })
  const text = await res.text()
  assert.equal(res.status, 200, text)
  return JSON.parse(text)
}

async function createPlan(env, overrides = {}) {
  const body = {
    projectId: 'proj-race-team',
    planRef: 'art-plan-1',
    requestedBy: 'session-lead',
    expiresAt: new Date(Date.now() + 60 * 60 * 1000).toISOString(),
    steps: [
      { stepKey: 'step-1', requestId: 'war-step-1', operation: 'inventory', provider: 'cloudflare', subjectDigest: hex('b'), payloadSha256: null, authorSession: 'session-lead' },
    ],
    ...overrides,
  }
  const res = await call(env, '/api/approval-routing/plan-envelopes', { method: 'POST', body })
  return { res, body: await res.json() }
}

async function approvePlan(env, approvalRequestId, decisionId = 'dec-plan-owner-1') {
  const res = await call(env, '/api/board/approval-decision', {
    method: 'POST',
    headers: { 'x-owner-approval': 'rt/owner' },
    body: { approvalRequestId, decisionId, outcome: 'approve', rationale: 'owner approves the lap plan' },
  })
  const text = await res.text()
  assert.equal(res.status, 200, text)
  return JSON.parse(text)
}

test('approval routing keeps bearer + host token gates', async () => {
  const env = makeEnv()
  const missingBearer = await call(env, '/api/approval-routing/policy', { bearer: null })
  assert.equal(missingBearer.status, 401)
  const missingHost = await call(env, '/api/approval-routing/policy', { host: null })
  assert.equal(missingHost.status, 403)
  const wrongHost = await call(env, '/api/approval-routing/policy', { host: 'wrong' })
  assert.equal(wrongHost.status, 403)
})

test('seeded policy is an unactivated draft: no active policy resolves owner (fail closed)', async () => {
  const env = makeEnv()
  const policy = await (await call(env, '/api/approval-routing/policy')).json()
  assert.equal(policy.ok, true)
  assert.equal(policy.policy, null)
  const resolved = await (await call(env, '/api/approval-routing/resolve', { method: 'POST', body: { operation: 'inventory', provider: 'cloudflare' } })).json()
  assert.equal(resolved.route, 'owner')
  assert.equal(resolved.source, 'no-active-policy')
  assert.equal(resolved.policy, null)
})

test('owner approval auto-activates the policy and rules resolve owner-reserved vs delegated', async () => {
  const env = makeEnv()
  await ownerApprovePolicy(env)
  const active = await (await call(env, '/api/approval-routing/policy')).json()
  assert.equal(active.policy.id, 'arp-2026-12-2')
  assert.equal(active.policy.status, 'active')

  const route = async (body) => (await call(env, '/api/approval-routing/resolve', { method: 'POST', body })).json()
  const inventory = await route({ operation: 'inventory', provider: 'cloudflare', risk: { irreversible: false, destructive: false, sensitive: false } })
  assert.equal(inventory.route, 'delegated_reviewer')
  assert.equal(inventory.roleId, 'rt/reviewer')
  assert.equal(inventory.requiresPlanEnvelope, true)
  assert.equal(inventory.requiresIndependentDecision, true)
  assert.equal(inventory.policy.id, 'arp-2026-12-2')

  for (const operation of ['deploy_worker', 'apply_migration', 'create_resource']) {
    const r = await route({ operation, provider: 'cloudflare' })
    assert.equal(r.route, 'delegated_reviewer', operation)
    assert.equal(r.roleId, 'rt/reviewer', operation)
    assert.equal(r.requiresPlanEnvelope, true, operation)
    assert.equal(r.requiresIndependentDecision, true, operation)
    assert.equal(r.ruleId, 'plan-delegated-privileged-provider-mutations', operation)
  }
  const riskyPrivileged = await route({ operation: 'deploy_worker', provider: 'cloudflare', risk: { irreversible: true, destructive: true, sensitive: true } })
  assert.equal(riskyPrivileged.route, 'delegated_reviewer')
  const profileRepoint = await route({ operation: 'profile_repoint', provider: 'cloudflare' })
  assert.equal(profileRepoint.route, 'owner')
  const risky = await route({ operation: 'inventory', provider: 'cloudflare', risk: { irreversible: true } })
  assert.equal(risky.route, 'owner')
  const eclass = await route({ operation: 'inventory', provider: 'cloudflare', scopeClasses: ['E1'] })
  assert.equal(eclass.route, 'owner')
  const unknown = await route({ operation: 'some_new_mutation', provider: 'cloudflare' })
  assert.equal(unknown.route, 'owner')
  assert.equal(unknown.source, 'default')
})

test('a new policy version needs its own owner approval; approving it retires the prior active policy', async () => {
  const env = makeEnv()
  await ownerApprovePolicy(env)
  const rules = {
    schema: 'approval_routing_policy@1',
    defaultRoute: 'owner',
    rules: [
      { ruleId: 'owner-all', route: 'owner', match: { operations: ['deploy_worker'] } },
      { ruleId: 'delegated-inventory', route: 'delegated_reviewer', roleId: 'rt/reviewer', requiresPlanEnvelope: true, requiresIndependentDecision: true, match: { operations: ['inventory'], noRiskFlags: ['irreversible', 'destructive', 'sensitive'] } },
    ],
  }
  const created = await (await call(env, '/api/approval-routing/policy', { method: 'POST', body: { version: '2026-12.3', rules, requestedBy: 'session-lead' } })).json()
  assert.equal(created.ok, true)
  assert.equal(created.policy.status, 'draft')
  assert.equal(created.approvalRequest.scope, 'E2')
  const before = await (await call(env, '/api/approval-routing/resolve', { method: 'POST', body: { operation: 'inventory', provider: 'cloudflare' } })).json()
  assert.equal(before.policy.id, 'arp-2026-12-2')

  const approve = await call(env, '/api/board/approval-decision', {
    method: 'POST', headers: { 'x-owner-approval': 'rt/owner' },
    body: { approvalRequestId: created.approvalRequest.id, decisionId: 'dec-policy-owner-2', outcome: 'approve', rationale: 'owner approves policy 2026-12.3' },
  })
  assert.equal(approve.status, 200, await approve.text())
  const after = await (await call(env, '/api/approval-routing/resolve', { method: 'POST', body: { operation: 'inventory', provider: 'cloudflare' } })).json()
  assert.equal(after.policy.id, created.policy.id)
  const rows = env.db.prepare('SELECT id, status FROM approval_routing_policy ORDER BY created_at').all()
  assert.equal(rows.find((r) => r.id === 'arp-2026-12-1').status, 'retired')
  assert.equal(rows.find((r) => r.id === 'arp-2026-12-2').status, 'retired')
  assert.equal(rows.find((r) => r.id === created.policy.id).status, 'active')
})

test('approving the superseded 0031 draft request cannot activate the retired draft', async () => {
  const env = makeEnv()
  const res = await call(env, '/api/board/approval-decision', {
    method: 'POST', headers: { 'x-owner-approval': 'rt/owner' },
    body: { approvalRequestId: 'apr-policy-2026-12-1', decisionId: 'dec-policy-old', outcome: 'approve', rationale: 'superseded' },
  })
  assert.equal(res.status, 200, await res.text())
  const active = await (await call(env, '/api/approval-routing/policy')).json()
  assert.equal(active.policy, null)
  const rows = env.db.prepare('SELECT id, status FROM approval_routing_policy ORDER BY created_at').all()
  assert.equal(rows.find((r) => r.id === 'arp-2026-12-1').status, 'retired')
  assert.equal(rows.find((r) => r.id === 'arp-2026-12-2').status, 'draft')
})

test('plan envelope requires an active policy, binds plan digest, and pins immutable step routes', async () => {
  const env = makeEnv()
  const noPolicy = await createPlan(env)
  assert.equal(noPolicy.res.status, 409)
  assert.match(JSON.stringify(noPolicy.body), /no active approval_routing_policy/)

  await ownerApprovePolicy(env)
  const mismatch = await createPlan(env, { planDigest: hex('f') })
  assert.equal(mismatch.res.status, 409)
  assert.match(JSON.stringify(mismatch.body), /planDigest/)

  const plan = await createPlan(env)
  assert.equal(plan.res.status, 201, JSON.stringify(plan.body))
  assert.equal(plan.body.envelope.status, 'pending')
  assert.equal(plan.body.planApproval.status, 'pending')
  assert.equal(plan.body.planApproval.scope, 'task')
  assert.equal(plan.body.steps.length, 1)
  assert.equal(plan.body.steps[0].requiredRoute, 'delegated_reviewer')
  assert.equal(plan.body.steps[0].requiredRoleId, 'rt/reviewer')
  assert.equal(plan.body.steps[0].authorSession, 'session-lead')
  assert.equal(plan.body.envelope.planDigest.length, 64)

  const ownerStep = await createPlan(env, {
    id: 'ape-owner-1',
    steps: [{ stepKey: 'repoint-step', requestId: 'war-repoint-1', operation: 'profile_repoint', provider: 'dsh', subjectDigest: hex('c'), authorSession: 'session-lead' }],
  })
  assert.equal(ownerStep.res.status, 201, JSON.stringify(ownerStep.body))
  assert.equal(ownerStep.body.steps[0].requiredRoute, 'owner')
  assert.equal(ownerStep.body.steps[0].requiredRoleId, null)

  await approvePlan(env, plan.body.planApproval.approvalRequestId)
  const approved = await (await call(env, `/api/approval-routing/plan-envelopes/${plan.body.envelope.id}`)).json()
  assert.equal(approved.envelope.status, 'approved')
  assert.equal(approved.planApproval.decision.outcome, 'approve')
  assert.equal(approved.planApproval.decision.decidedBy, 'rt/owner')
  assert.equal(approved.planApproval.decision.decidedByKind, 'human')
  // Step immutability / no post-approval additions are enforced by migration triggers.
  assert.throws(() => env.db.prepare('UPDATE approval_plan_step SET subject_digest = ? WHERE request_id = ?').run(hex('d'), 'war-step-1'), /immutable/)
  assert.throws(() => env.db.prepare("INSERT INTO approval_plan_step (id, envelope_id, step_key, task_id, operation, provider, request_id, subject_digest, payload_sha256, required_route, required_role_id, policy_id, author_session, created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)").run('aps-post', plan.body.envelope.id, 'post', null, 'inventory', 'cloudflare', 'war-post', hex('d'), null, 'delegated_reviewer', 'rt/reviewer', 'arp-2026-12-2', 'session-lead', at), /pending/)
})

test('independent rt/reviewer decision: digest, self-review, role position and owner-reserved step are refused', async () => {
  const env = makeEnv()
  await ownerApprovePolicy(env)
  const plan = await createPlan(env)
  assert.equal(plan.res.status, 201, JSON.stringify(plan.body))
  await approvePlan(env, plan.body.planApproval.approvalRequestId)
  const requestId = 'war-step-1'
  const subjectDigest = hex('b')
  const decide = (body) => call(env, '/api/approval-routing/independent-decisions', { method: 'POST', body })

  const wrongDigest = await decide({ requestId, signerSession: 'session-reviewer', subjectDigest: hex('e'), outcome: 'approve', rationale: 'ok', evidenceRefs: ['ev:1'] })
  assert.equal(wrongDigest.status, 409)
  const selfReview = await decide({ requestId, signerSession: 'session-lead', subjectDigest, outcome: 'approve', rationale: 'self', evidenceRefs: ['ev:1'] })
  assert.equal(selfReview.status, 403)
  assert.match(await selfReview.text(), /self-review/)
  const noPosition = await decide({ requestId, signerSession: 'session-unknown', subjectDigest, outcome: 'approve', rationale: 'ok', evidenceRefs: ['ev:1'] })
  assert.equal(noPosition.status, 403)
  assert.match(await noPosition.text(), /rt\/reviewer position/)
  const noEvidence = await decide({ requestId, signerSession: 'session-reviewer', subjectDigest, outcome: 'approve', rationale: 'ok', evidenceRefs: [] })
  assert.equal(noEvidence.status, 400)

  const approved = await decide({ requestId, signerSession: 'session-reviewer', subjectDigest, outcome: 'approve', rationale: 'independent review passed', evidenceRefs: ['ev:review:1'] })
  assert.equal(approved.status, 201)
  const body = await approved.json()
  assert.equal(body.decision.decidedBy, 'session-reviewer')
  assert.equal(body.decision.decidedByKind, 'agent')
  assert.equal(body.reference.signerRoleId, 'rt/reviewer')
  assert.deepEqual(body.reference.evidenceRefs, ['ev:review:1'])
  const duplicate = await decide({ requestId, signerSession: 'session-reviewer', subjectDigest, outcome: 'approve', rationale: 'again', evidenceRefs: ['ev:2'] })
  assert.equal(duplicate.status, 409)

  const step = await (await call(env, `/api/approval-routing/steps/by-request?requestId=${requestId}`)).json()
  assert.equal(step.step.requestId, requestId)
  assert.equal(step.envelope.status, 'approved')
  assert.equal(step.authorization.outcome, 'approve')
  assert.equal(step.authorization.signerSession, 'session-reviewer')
  assert.equal(step.authorization.subjectDigest, subjectDigest)

  // Owner-reserved step in an approved plan cannot be delegated.
  const ownerStepPlan = await createPlan(env, {
    id: 'ape-owner-2', planRef: 'art-plan-1',
    steps: [{ stepKey: 'repoint', requestId: 'war-repoint-1', operation: 'profile_repoint', provider: 'dsh', subjectDigest: hex('c'), authorSession: 'session-lead' }],
  })
  assert.equal(ownerStepPlan.res.status, 201, JSON.stringify(ownerStepPlan.body))
  await approvePlan(env, ownerStepPlan.body.planApproval.approvalRequestId, 'dec-plan-owner-2')
  const ownerReserved = await decide({ requestId: 'war-repoint-1', signerSession: 'session-reviewer', subjectDigest: hex('c'), outcome: 'approve', rationale: 'try delegate', evidenceRefs: ['ev:1'] })
  assert.equal(ownerReserved.status, 403)
  assert.match(await ownerReserved.text(), /owner-reserved/)
})

test('Host receipt reference is digest-pinned, idempotent and gate results increment per task', async () => {
  const env = makeEnv()
  await ownerApprovePolicy(env)
  const plan = await createPlan(env, { taskId: 't-plan-1' })
  assert.equal(plan.res.status, 201, JSON.stringify(plan.body))
  await approvePlan(env, plan.body.planApproval.approvalRequestId)
  const receiptBody = { requestId: 'war-step-1', executionId: 'exe-1', receiptDigest: hex('b'), disposition: 'completed', result: { ok: true } }
  const badReceipt = await call(env, '/api/approval-routing/receipts', { method: 'POST', body: { ...receiptBody, receiptDigest: hex('d') } })
  assert.equal(badReceipt.status, 409)
  const receipt = await call(env, '/api/approval-routing/receipts', { method: 'POST', body: receiptBody })
  assert.equal(receipt.status, 201)
  const replay = await call(env, '/api/approval-routing/receipts', { method: 'POST', body: receiptBody })
  assert.equal(replay.status, 200)
  assert.equal((await replay.json()).replayed, true)

  const gate = await call(env, '/api/approval-routing/gate-results', {
    method: 'POST',
    body: { signerSession: 'session-reviewer', taskId: 't-plan-1', subjectDigest: hex('a'), subjectRef: 'art-plan-1', outcome: 'approve', reason: 'plan review passed' },
  })
  assert.equal(gate.status, 201)
  assert.equal((await gate.json()).gateResult.attempt, 1)
  const selfGate = await call(env, '/api/approval-routing/gate-results', {
    method: 'POST',
    body: { signerSession: 'session-planner', taskId: 't-plan-1', subjectDigest: hex('a'), subjectRef: 'art-plan-1', outcome: 'approve', reason: 'self' },
  })
  assert.equal(selfGate.status, 403)
  const gate2 = await call(env, '/api/approval-routing/gate-results', {
    method: 'POST',
    body: { signerSession: 'session-reviewer', taskId: 't-plan-1', subjectDigest: hex('a'), subjectRef: 'art-plan-1', outcome: 'return', reason: 'needs evidence' },
  })
  assert.equal(gate2.status, 201)
  assert.equal((await gate2.json()).gateResult.attempt, 2)

  const readback = await (await call(env, `/api/approval-routing/readback?envelopeId=${plan.body.envelope.id}`)).json()
  assert.equal(readback.ok, true)
  assert.equal(readback.policy.id, 'arp-2026-12-2')
  assert.equal(readback.readback.length, 1)
  assert.equal(readback.readback[0].plan_approval_status, 'approved')
  assert.equal(readback.readback[0].required_route, 'delegated_reviewer')
  assert.equal(readback.readback[0].receipt_disposition, 'completed')
  assert.equal(readback.readback[0].receipt_digest, hex('b'))
  assert.equal(readback.gates.length, 2)
  assert.equal(readback.tasks.length, 1)
})

test('owner-set watchdog mode and strictness control route resolution', async () => {
  const env = makeEnv()
  await ownerApprovePolicy(env)
  const route = async (body) => (await call(env, '/api/approval-routing/resolve', { method: 'POST', body })).json()
  // Settings change through the supported Host write path (updateMemorySettings),
  // which invalidates the per-isolate settings cache.
  const putWatchdog = async (watchdog) => {
    const res = await call(env, '/api/memory/settings', {
      method: 'PUT',
      body: { scope: 'global', projectId: 'race-team', values: { watchdog } },
    })
    const text = await res.text()
    assert.equal(res.status, 200, text)
  }
  await putWatchdog({ enabled: true, mode: 'enforce', strictness: 'strict' })
  const strict = await route({ operation: 'deploy_worker', provider: 'cloudflare' })
  assert.equal(strict.route, 'owner')
  assert.equal(strict.mode, 'enforce')
  assert.equal(strict.strictness, 'strict')
  const strictInventory = await route({ operation: 'inventory', provider: 'cloudflare' })
  assert.equal(strictInventory.route, 'delegated_reviewer')

  await putWatchdog({ enabled: true, mode: 'monitor', strictness: 'moderate' })
  const moderate = await route({ operation: 'deploy_worker', provider: 'cloudflare' })
  assert.equal(moderate.route, 'delegated_reviewer')
  assert.equal(moderate.mode, 'monitor')
  assert.equal(moderate.strictness, 'moderate')

  await putWatchdog({ enabled: false, mode: 'enforce', strictness: 'strict' })
  const off = await route({ operation: 'deploy_worker', provider: 'cloudflare' })
  assert.equal(off.mode, 'monitor')
  assert.equal(off.route, 'owner')
})

test('active policy and watchdog settings are cached per isolate and invalidated on write/activation', async () => {
  const env = makeEnv()
  await ownerApprovePolicy(env)

  const counts = { policy: 0, settings: 0 }
  const base = env.FINDINGS_DB
  env.FINDINGS_DB = {
    prepare(sql) {
      if (sql.includes("FROM approval_routing_policy WHERE status = 'active'")) counts.policy += 1
      if (sql.includes('FROM memory_settings')) counts.settings += 1
      return base.prepare(sql)
    },
    batch(statements) { return base.batch(statements) },
  }

  const route = async (body) => (await call(env, '/api/approval-routing/resolve', { method: 'POST', body })).json()

  const first = await route({ operation: 'inventory', provider: 'cloudflare' })
  assert.equal(first.ok, true)
  assert.equal(first.route, 'delegated_reviewer')
  assert.equal(counts.policy, 1)
  assert.equal(counts.settings, 1)

  // Second request within the TTL: both rows come from the per-isolate cache.
  const second = await route({ operation: 'inventory', provider: 'cloudflare' })
  assert.equal(second.ok, true)
  assert.equal(counts.policy, 1)
  assert.equal(counts.settings, 1)

  // A settings write invalidates only the settings cache; policy cache stays warm.
  const put = await call(env, '/api/memory/settings', {
    method: 'PUT',
    body: { scope: 'global', projectId: 'race-team', values: { watchdog: { enabled: true, mode: 'monitor', strictness: 'moderate' } } },
  })
  assert.equal(put.status, 200, await put.text())
  counts.settings = 0
  counts.policy = 0
  const third = await route({ operation: 'deploy_worker', provider: 'cloudflare' })
  assert.equal(third.mode, 'monitor')
  assert.equal(third.route, 'delegated_reviewer')
  assert.equal(counts.settings, 1)
  assert.equal(counts.policy, 0)

  // Owner approval of a new policy auto-activates it via SQL; the board decision
  // path invalidates the cached active policy in this isolate.
  const rules = {
    schema: 'approval_routing_policy@1',
    defaultRoute: 'owner',
    rules: [
      { ruleId: 'owner-all', route: 'owner', match: { operations: ['deploy_worker'] } },
      { ruleId: 'delegated-inventory', route: 'delegated_reviewer', roleId: 'rt/reviewer', requiresPlanEnvelope: true, requiresIndependentDecision: true, match: { operations: ['inventory'], noRiskFlags: ['irreversible', 'destructive', 'sensitive'] } },
    ],
  }
  const created = await (await call(env, '/api/approval-routing/policy', { method: 'POST', body: { version: '2026-12.9', rules, requestedBy: 'session-lead' } })).json()
  assert.equal(created.ok, true)
  const approve = await call(env, '/api/board/approval-decision', {
    method: 'POST', headers: { 'x-owner-approval': 'rt/owner' },
    body: { approvalRequestId: created.approvalRequest.id, decisionId: 'dec-policy-owner-cache', outcome: 'approve', rationale: 'owner approves cached-policy test version' },
  })
  assert.equal(approve.status, 200, await approve.text())
  counts.settings = 0
  counts.policy = 0
  const fourth = await route({ operation: 'inventory', provider: 'cloudflare' })
  assert.equal(fourth.policy.id, created.policy.id)
  assert.equal(counts.policy, 1)
  assert.equal(counts.settings, 0)
})

test('MCP tools/list exposes approval tools; write tools refuse an agent (no host token)', async () => {
  const env = makeEnv()
  const list = await worker.fetch(new Request('https://worker.test/mcp', {
    method: 'POST', headers: { authorization: `Bearer ${FINDINGS}`, 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
  }), env)
  const listBody = await list.json()
  const names = listBody.result.tools.map((tool) => tool.name)
  for (const name of ['approval_routing_get', 'approval_plan_get', 'artifact_decision', 'gate_result_record']) assert.ok(names.includes(name), name)
  const callTool = await worker.fetch(new Request('https://worker.test/mcp', {
    method: 'POST', headers: { authorization: `Bearer ${FINDINGS}`, 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'artifact_decision', arguments: { signerSession: 'session-reviewer', subjectDigest: hex('b'), outcome: 'approve', rationale: 'x', evidenceRefs: ['x'] } } }),
  }), env)
  const toolBody = await callTool.json()
  assert.equal(toolBody.result.isError, true)
  assert.match(toolBody.result.structuredContent.errors[0], /Host-only/)
})
