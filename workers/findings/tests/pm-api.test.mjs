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
  readFileSync(new URL('0029_board_automation_activation.sql', ROOT), 'utf8'),
  readFileSync(new URL('0031_approval_routing.sql', ROOT), 'utf8'),
  readFileSync(new URL('0032_approval_routing_plan_delegation.sql', ROOT), 'utf8'),
  readFileSync(new URL('0033_pm_control_plane.sql', ROOT), 'utf8'),
  readFileSync(new URL('0037_usage_events.sql', MIG), 'utf8'),
  readFileSync(new URL('0045_model_price.sql', MIG), 'utf8'),
  readFileSync(new URL('0041_pm_stage_governance_lifecycle.sql', MIG), 'utf8'),
  readFileSync(new URL('0043_repo_authority_classification_widen.sql', MIG), 'utf8'),
  readFileSync(new URL('0044_repo_authority_released_view.sql', MIG), 'utf8'),
]
const FINDINGS = 'findings-test'
const HOST = 'host-test'
const OWNER = { 'x-owner-approval': 'rt/owner' }
const AT = '2026-12-16T20:00:00.000Z'
const HEX = 'a'.repeat(64)
const PILOT = 'proj-race-team'
const LEGACY = 'P-legacy-1'

/** Minimal Cloudflare D1 binding shim over node:sqlite (same pattern as board-route.test). */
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

function makeBiDb() {
  const db = new DatabaseSync(':memory:')
  db.exec("CREATE TABLE nodes (id TEXT PRIMARY KEY, node_type TEXT NOT NULL, label TEXT NOT NULL, canonical_key TEXT, scope_type TEXT NOT NULL DEFAULT 'global', scope_id TEXT NOT NULL DEFAULT '*', status TEXT NOT NULL DEFAULT 'active', current_version INTEGER NOT NULL DEFAULT 1, created_at TEXT NOT NULL, updated_at TEXT NOT NULL, UNIQUE(node_type, canonical_key))")
  db.exec("CREATE TABLE claims (id TEXT PRIMARY KEY, claim_kind TEXT NOT NULL, title TEXT NOT NULL, statement TEXT NOT NULL, explanation TEXT, example_text TEXT, proof_text TEXT, proof_json TEXT, scope_type TEXT NOT NULL DEFAULT 'global', scope_id TEXT NOT NULL DEFAULT '*', status TEXT NOT NULL DEFAULT 'draft', node_id TEXT, revision INTEGER NOT NULL DEFAULT 1, created_at TEXT NOT NULL, updated_at TEXT NOT NULL, author_session TEXT)")
  const insNode = db.prepare('INSERT INTO nodes (id, node_type, label, scope_type, scope_id, status, current_version, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?)')
  insNode.run('node-kg-1', 'concept', 'Acceptance evidence rule', 'global', '*', 'active', 1, AT, AT)
  insNode.run('node-kg-2', 'metric', 'Reward quality signal', 'global', '*', 'active', 1, AT, AT)
  insNode.run('node-kg-3', 'concept', 'Retired node', 'global', '*', 'retired', 1, AT, AT)
  const insClaim = db.prepare('INSERT INTO claims (id, claim_kind, title, statement, scope_type, scope_id, status, node_id, revision, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)')
  insClaim.run('claim-bi-1', 'claim', 'Acceptance must be verified', 'Acceptance is only validated with verified evidence.', 'global', '*', 'active', 'node-kg-1', 1, AT, AT)
  return db
}

function seedBase(db) {
  const future = new Date(Date.now() + 3 * 86400000).toISOString()
  db.prepare('INSERT INTO project (id, name, slug, owner, status, revision, created_at, updated_at) VALUES (?,?,?,?,?,1,?,?)').run(PILOT, 'Race Team', 'race-team', 'rt/owner', 'active', AT, AT)
  db.prepare('INSERT INTO project (id, name, slug, owner, status, revision, created_at, updated_at) VALUES (?,?,?,?,?,1,?,?)').run(LEGACY, 'Legacy Project', 'legacy-project', 'rt/owner', 'archived', AT, AT)
  db.prepare('INSERT INTO project (id, name, slug, owner, status, revision, created_at, updated_at) VALUES (?,?,?,?,?,1,?,?)').run('proj-other', 'Other Project', 'other-project', 'rt/owner', 'active', AT, AT)
  db.prepare('INSERT INTO roles (id, name, version, status, purpose, created_at, updated_at) VALUES (?,?,?,?,?,?,?)').run('rt/coder', 'Coder', '2026-12', 'active', 'Build', AT, AT)
  db.prepare('INSERT INTO roles (id, name, version, status, purpose, created_at, updated_at) VALUES (?,?,?,?,?,?,?)').run('rt/reviewer', 'Reviewer', '2026-12', 'active', 'Review', AT, AT)
  db.prepare("INSERT INTO memory_settings (scope, project_id, values_json, revision, updated_at, updated_by) VALUES ('global','race-team',?,16,?,'rt/owner')").run(JSON.stringify({ schema: 'memory_settings@1', watchdog: { enabled: true, mode: 'enforce', strictness: 'moderate' } }), AT)
  db.prepare("INSERT INTO planning_assignments (id, role, title, brief, inputs, owner_session, status, depends_on, created_at, updated_at, role_id, role_version, goal, tasks, acceptance) VALUES ('asg-advisor','advisor','Advisor-plan','Plan the lap','[\"input:brief\"]','session-1e59','assigned','[]',?,?,'rt/advisor','2026-12','Advise on plan','[{\"id\":\"step-1\",\"title\":\"Review\"}]','[{\"criterion\":\"plan reviewed\",\"evidenceKind\":\"artifact\"}]')").run(AT, AT)
  return { future }
}

function seedWork(db) {
  const future = new Date(Date.now() + 3 * 86400000).toISOString()
  db.prepare("INSERT INTO goal (id, project_id, title, description, status, revision, created_at, updated_at, target_at, started_at, success_criteria_json) VALUES ('G-1', ?, 'Ship control plane', 'Structured PM control plane', 'active', 1, ?, ?, ?, ?, '[]')").run(PILOT, AT, AT, future, AT)
  db.prepare("INSERT INTO project_focus (project_id, objective, stage, active_goal_id, success_criteria_json, knowledge_refs_json, set_by, set_at, revision) VALUES (?, 'Ship the governed PM control plane', 'coding', 'G-1', ?, '[]', 'rt/owner', ?, 1)").run(PILOT, JSON.stringify([{ criterion: 'migration applies', evidenceKind: 'test' }]), AT)
}

function makeEnv({ withBi = true, seedWorkData = true } = {}) {
  const db = new DatabaseSync(':memory:')
  db.exec('PRAGMA foreign_keys = ON;')
  for (const sql of SQL) db.exec(sql)
  const biDb = makeBiDb()
  seedBase(db)
  if (seedWorkData) seedWork(db)
  const env = { FINDINGS_TOKEN: FINDINGS, HOST_TOKEN: HOST, FINDINGS_DB: makeD1(db) }
  if (withBi) env.BI_DB = makeD1(biDb)
  return { env, db, biDb }
}

function call(env, path, { method = 'GET', body, bearer = FINDINGS, host = HOST, headers = {} } = {}) {
  const h = { ...headers }
  if (bearer) h.authorization = `Bearer ${bearer}`
  if (host) h['x-host-token'] = host
  if (body !== undefined) h['content-type'] = 'application/json'
  return worker.fetch(new Request(`https://worker.test${path}`, {
    method,
    headers: h,
    body: body === undefined ? undefined : JSON.stringify(body),
  }), env)
}

async function request(env, path, options = {}) {
  const res = await call(env, path, options)
  const text = await res.text()
  let data = null
  try { data = JSON.parse(text) } catch { /* non-JSON */ }
  return { status: res.status, data, text }
}
const get = (env, path, options = {}) => request(env, path, { ...options, method: 'GET' })
const post = (env, path, body, options = {}) => request(env, path, { ...options, method: 'POST', body })

function expectOk(res, status = 200) {
  assert.equal(res.status, status, res.text)
  assert.equal(res.data.ok, true, res.text)
  return res.data
}
function expectError(res, status, error) {
  assert.equal(res.status, status, res.text)
  assert.equal(res.data.ok, false, res.text)
  if (error) assert.equal(res.data.error, error, res.text)
  return res.data
}

async function createGoal(env, over = {}) {
  const res = await post(env, '/api/pm/goal', {
    projectId: PILOT,
    title: 'Ship control plane',
    targetAt: new Date(Date.now() + 3 * 86400000).toISOString(),
    ...over,
  })
  return expectOk(res, 201)
}
async function createFocus(env, over = {}) {
  const res = await post(env, '/api/pm/focus', {
    projectId: PILOT,
    stage: 'build',
    objective: 'Ship the governed PM control plane',
    successCriteria: [{ criterion: 'migration applies', evidenceKind: 'test' }],
    knowledgeRefs: [],
    ...over,
  }, { headers: OWNER })
  return expectOk(res)
}
async function registerSeat(env, over = {}) {
  const res = await post(env, '/api/pm/agent/register', { sessionId: 's-1', roleId: 'rt/coder', projectId: PILOT, ...over })
  return expectOk(res, over.status ?? 201)
}
async function createTask(env, over = {}) {
  const res = await post(env, '/api/pm/task', {
    projectId: PILOT,
    goalId: 'G-1',
    title: 'Implement migration 0033',
    role: 'rt/coder',
    goalText: 'Add the PM control-plane schema and API.',
    acceptance: [{ criterion: 'SQL applies in memory', evidenceKind: 'test', verifier: 'node --test' }],
    dueAt: new Date(Date.now() + 2 * 86400000).toISOString(),
    ...over,
  })
  return expectOk(res, over.status ?? 201)
}

// ---------------------------------------------------------------------------
// Auth, routing, compatibility
// ---------------------------------------------------------------------------
test('PM routes: bearer gate, host token gate, method/route errors, existing routes intact', async () => {
  const { env } = makeEnv()
  const noBearer = await get(env, '/api/pm/bootstrap', { bearer: null })
  assert.equal(noBearer.status, 401)
  assert.equal(noBearer.data.error, 'unauthorized')
  const wrongBearer = await get(env, '/api/pm/bootstrap', { bearer: 'wrong' })
  assert.equal(wrongBearer.status, 401)
  assert.equal(wrongBearer.data.error, 'unauthorized')
  expectError(await get(env, '/api/pm/bootstrap', { host: null }), 403, 'host_token_required')
  expectError(await get(env, '/api/pm/bootstrap', { host: 'wrong' }), 403, 'host_token_required')
  expectError(await get(env, '/api/pm/nope'), 404, 'not_found')
  expectError(await get(env, '/api/pm/task'), 405, 'method_not_allowed')
  expectError(await post(env, '/api/pm/bootstrap', {}), 405, 'method_not_allowed')
  expectError(await post(env, '/api/pm/focus', {}, { headers: {} }), 403, 'owner_approval_required')
  expectError(await post(env, '/api/pm/velocity', {}, { headers: {} }), 403, 'owner_approval_required')

  // Existing public + board routes keep working with the PM wiring in place.
  const health = await get(env, '/health', { bearer: null, host: null })
  assert.equal(health.status, 200)
  assert.equal(health.data.ok, true)
  const board = await get(env, '/api/board/projects')
  expectOk(board)
  assert.ok(board.data.projects.some((project) => project.id === PILOT))
})

// ---------------------------------------------------------------------------
// Focus
// ---------------------------------------------------------------------------
test('focus: owner gate, strict validation, create/update, timeline shapes, board_event audit', async () => {
  const { env, db } = makeEnv({ seedWorkData: false })
  const goal = await createGoal(env)
  assert.equal(goal.goal.id, 'G-1')

  // No owner header -> 403 before touching the body.
  expectError(await post(env, '/api/pm/focus', { projectId: PILOT, stage: 'build', objective: 'x' }), 403, 'owner_approval_required')
  // Bad stage / missing objective / unknown field / prose blob.
  let bad = expectError(await post(env, '/api/pm/focus', { projectId: PILOT, stage: 'invalid', objective: 'ok' }, { headers: OWNER }), 400, 'validation_failed')
  assert.ok(bad.errors.some((message) => message.includes('stage')))
  bad = expectError(await post(env, '/api/pm/focus', { projectId: PILOT, stage: 'build' }, { headers: OWNER }), 400, 'validation_failed')
  bad = expectError(await post(env, '/api/pm/focus', { projectId: PILOT, stage: 'build', objective: 'ok', body_md: 'prose' }, { headers: OWNER }), 400, 'validation_failed')
  assert.ok(bad.errors.some((message) => message.includes('unknown field: body_md')))
  bad = expectError(await post(env, '/api/pm/focus', { projectId: PILOT, stage: 'build', objective: 'ok', successCriteria: ['plain string'] }, { headers: OWNER }), 400, 'validation_failed')
  bad = expectError(await post(env, '/api/pm/focus', { projectId: PILOT, stage: 'build', objective: 'ok', activeGoalId: 'G-missing' }, { headers: OWNER }), 404, 'goal_not_found')

  const created = await post(env, '/api/pm/focus', {
    projectId: PILOT, stage: 'build', objective: 'Ship the governed PM control plane',
    activeGoalId: 'G-1', successCriteria: [{ criterion: 'migration applies', evidenceKind: 'test' }], knowledgeRefs: ['node-kg-1'], setBy: 'rt/owner',
  }, { headers: OWNER })
  const first = expectOk(created)
  assert.equal(first.created, true)
  assert.equal(first.focus.projectId, PILOT)
  assert.equal(first.focus.stage, 'coding')
  assert.equal(first.focus.activeGoalId, 'G-1')
  assert.deepEqual(first.focus.successCriteria, [{ criterion: 'migration applies', evidenceKind: 'test' }])
  assert.deepEqual(first.focus.knowledgeRefs, ['node-kg-1'])
  assert.equal(first.focus.setBy, 'rt/owner')
  assert.equal(first.focus.revision, 1)

  // Update: omitted activeGoalId/successCriteria/knowledgeRefs are preserved; revision bumps.
  const updated = expectOk(await post(env, '/api/pm/focus', { projectId: PILOT, stage: 'review', objective: 'Ship and review' }, { headers: OWNER }))
  assert.equal(updated.created, false)
  assert.equal(updated.focus.stage, 'review')
  assert.equal(updated.focus.activeGoalId, 'G-1')
  assert.deepEqual(updated.focus.successCriteria, [{ criterion: 'migration applies', evidenceKind: 'test' }])
  assert.equal(updated.focus.revision, 2)

  // Stale expectedRevision -> 409.
  expectError(await post(env, '/api/pm/focus', { projectId: PILOT, stage: 'operate', objective: 'x', expectedRevision: 1 }, { headers: OWNER }), 409, 'cas_conflict')

  const events = db.prepare("SELECT entity_type, entity_id, event_type, actor, revision_before, revision_after, before_json, after_json FROM board_event WHERE entity_type='project' AND event_type='focus_set' ORDER BY seq").all()
  assert.equal(events.length, 2)
  assert.equal(events[0].entity_id, PILOT)
  assert.equal(events[0].revision_before, null)
  assert.equal(events[0].revision_after, 1)
  assert.equal(events[1].revision_before, 1)
  assert.equal(events[1].revision_after, 2)
  assert.equal(JSON.parse(events[1].before_json).stage, 'coding')
  assert.equal(JSON.parse(events[1].after_json).stage, 'review')
})

// ---------------------------------------------------------------------------
// Velocity setting + observed metric
// ---------------------------------------------------------------------------
test('velocity: owner gate, bounds validation, CAS, seeded defaults, observed time-weighted average + dedupe', async () => {
  const { env } = makeEnv()
  // Seeded pilot setting from 0033.
  let dashboard = expectOk(await get(env, `/api/pm/dashboard?projectId=${PILOT}&windowSeconds=3600`))
  assert.deepEqual(dashboard.velocity.setting, {
    projectId: PILOT, maxAgents: 8, targetAverageAgents: 6, targetUtilization: 0.75,
    measurementWindowSeconds: 3600, singleThreadReason: null, capacitySource: 'owner-2026-12-16',
    setBy: 'rt/owner', setAt: dashboard.velocity.setting.setAt, revision: 1,
  })
  assert.equal(dashboard.velocity.observed.averageAgents, null)
  assert.equal(dashboard.velocity.observed.sampleCount, 0)
  assert.equal(dashboard.velocity.observed.source, 'none')
  assert.equal(dashboard.velocity.observed.withinCap, null)
  assert.equal(dashboard.velocity.observed.withinTarget, null)

  expectError(await post(env, '/api/pm/velocity', { projectId: PILOT, maxAgents: 8, targetAverageAgents: 6, targetUtilization: 0.75, measurementWindowSeconds: 3600 }), 403, 'owner_approval_required')
  const bad = expectError(await post(env, '/api/pm/velocity', {
    projectId: PILOT, maxAgents: 17, targetAverageAgents: 20, targetUtilization: 1.5, measurementWindowSeconds: 30, extra: 'nope',
  }, { headers: OWNER }), 400, 'validation_failed')
  assert.ok(bad.errors.some((message) => message.includes('maxAgents')))
  assert.ok(bad.errors.some((message) => message.includes('targetAverageAgents')))
  assert.ok(bad.errors.some((message) => message.includes('targetUtilization')))
  assert.ok(bad.errors.some((message) => message.includes('measurementWindowSeconds')))
  assert.ok(bad.errors.some((message) => message.includes('unknown field: extra')))
  expectError(await post(env, '/api/pm/velocity', {
    projectId: PILOT, maxAgents: 8, targetAverageAgents: 6, targetUtilization: 0.75, measurementWindowSeconds: 3600, expectedRevision: 9,
  }, { headers: OWNER }), 409, 'cas_conflict')

  const updated = expectOk(await post(env, '/api/pm/velocity', {
    projectId: PILOT, maxAgents: 8, targetAverageAgents: 6, targetUtilization: 0.8, measurementWindowSeconds: 1800,
    setBy: 'rt/owner', expectedRevision: 1,
  }, { headers: OWNER }))
  assert.equal(updated.created, false)
  assert.equal(updated.velocity.targetUtilization, 0.8)
  assert.equal(updated.velocity.measurementWindowSeconds, 1800)
  // capacitySource preserved when omitted on update.
  assert.equal(updated.velocity.capacitySource, 'owner-2026-12-16')
  assert.equal(updated.velocity.revision, 2)

  // --- observed metric with a 5s sample interval ---
  expectOk(await call(env, '/api/board/config', {
    method: 'PUT', body: { key: 'velocity_sample_interval_seconds', value: 5 },
  }).then(async (res) => ({ status: res.status, data: await res.json() })))

  const now = Date.now()
  const iso = (offsetMs) => new Date(now + offsetMs).toISOString()
  const sOld = expectOk(await post(env, '/api/pm/velocity/sample', { projectId: PILOT, runningAgents: 2, sampledAt: iso(-120000), source: 'host' }), 201)
  assert.equal(sOld.inserted, true)
  assert.equal(sOld.sample.runningAgents, 2)
  const s0 = expectOk(await post(env, '/api/pm/velocity/sample', { projectId: PILOT, runningAgents: 2, sampledAt: iso(-30000), seats: [{ sessionId: 's-1', effectiveStatus: 'running' }] }), 201)
  assert.equal(s0.inserted, true)
  assert.deepEqual(s0.sample.seats, [{ sessionId: 's-1', effectiveStatus: 'running' }])
  // Within the 5s interval -> deduped, not inserted.
  const deduped = await post(env, '/api/pm/velocity/sample', { projectId: PILOT, runningAgents: 9, sampledAt: iso(-28000) })
  assert.equal(deduped.status, 200, deduped.text)
  assert.equal(deduped.data.inserted, false)
  assert.equal(deduped.data.deduped, true)
  assert.equal(deduped.data.reason, 'within_sample_interval')
  assert.equal(deduped.data.lastSampledAt, s0.sample.sampledAt)
  expectOk(await post(env, '/api/pm/velocity/sample', { projectId: PILOT, runningAgents: 4, sampledAt: iso(-20000) }), 201)
  expectOk(await post(env, '/api/pm/velocity/sample', { projectId: PILOT, runningAgents: 6, sampledAt: iso(-10000) }), 201)

  dashboard = expectOk(await get(env, `/api/pm/dashboard?projectId=${PILOT}&windowSeconds=60`))
  const observed = dashboard.velocity.observed
  assert.equal(observed.sampleCount, 3, 'the 120s-old sample is outside the 60s window')
  assert.equal(observed.source, 'velocity_sample')
  assert.equal(observed.maxRunningAgents, 6)
  assert.equal(observed.windowSeconds, 60)
  assert.equal(observed.maxAgents, 8)
  assert.equal(observed.targetAverageAgents, 6)
  assert.ok(observed.averageAgents >= 4 && observed.averageAgents <= 4.3, `average ~4, got ${observed.averageAgents}`)
  assert.equal(observed.withinCap, true)
  assert.equal(observed.withinTarget, true)
  assert.ok(observed.coverageSeconds >= 30)
  assert.equal(observed.lastSampleAt, iso(-10000))
  assert.equal(observed.asOf, dashboard.asOf)

  // Wider window includes the old sample; lower target flips withinTarget.
  const wide = expectOk(await get(env, `/api/pm/dashboard?projectId=${PILOT}&windowSeconds=3600`))
  assert.equal(wide.velocity.observed.sampleCount, 4)
  assert.ok(wide.velocity.observed.averageAgents >= 1.9 && wide.velocity.observed.averageAgents <= 2.5, `average ~2, got ${wide.velocity.observed.averageAgents}`)
  expectOk(await post(env, '/api/pm/velocity', {
    projectId: PILOT, maxAgents: 8, targetAverageAgents: 2, targetUtilization: 0.75, measurementWindowSeconds: 3600,
  }, { headers: OWNER }))
  const tighter = expectOk(await get(env, `/api/pm/dashboard?projectId=${PILOT}&windowSeconds=3600`))
  assert.equal(tighter.velocity.observed.withinTarget, false)
  assert.equal(tighter.velocity.observed.withinCap, true)

  // Window validation.
  expectError(await get(env, `/api/pm/dashboard?projectId=${PILOT}&windowSeconds=30`), 400, 'validation_failed')
  expectError(await get(env, `/api/pm/dashboard?projectId=${PILOT}&windowSeconds=abc`), 400, 'validation_failed')
  expectError(await get(env, '/api/pm/dashboard?projectId=P-missing'), 404, 'project_not_found')
})

// ---------------------------------------------------------------------------
// Goals
// ---------------------------------------------------------------------------
test('goal: strict structured create/update, G-<next> ids, successCriteria objects, overdue/counts', async () => {
  const { env } = makeEnv({ seedWorkData: false })
  const past = new Date(Date.now() - 86400000).toISOString()
  const future = new Date(Date.now() + 3 * 86400000).toISOString()

  // Legacy projects are read-only for PM writes.
  expectError(await post(env, '/api/pm/goal', { projectId: LEGACY, title: 'x', targetAt: future }), 409, 'pilot_project_only')
  expectError(await post(env, '/api/pm/goal', { projectId: 'missing', title: 'x', targetAt: future }), 404, 'project_not_found')
  // targetAt required + must be an ISO timestamp with zone; successCriteria must be objects.
  let bad = expectError(await post(env, '/api/pm/goal', { projectId: PILOT, title: 'No target' }), 400, 'validation_failed')
  assert.ok(bad.errors.some((message) => message.includes('targetAt')))
  bad = expectError(await post(env, '/api/pm/goal', { projectId: PILOT, title: 'Date only', targetAt: '2026-12-20' }), 400, 'validation_failed')
  bad = expectError(await post(env, '/api/pm/goal', { projectId: PILOT, title: 'String criteria', targetAt: future, successCriteria: ['plain'] }), 400, 'validation_failed')
  bad = expectError(await post(env, '/api/pm/goal', { projectId: PILOT, title: 'Bad status', targetAt: future, status: 'started' }), 400, 'validation_failed')
  bad = expectError(await post(env, '/api/pm/goal', { projectId: PILOT, title: 'Prose', targetAt: future, body_md: 'long prose' }), 400, 'validation_failed')
  assert.ok(bad.errors.some((message) => message.includes('unknown field: body_md')))

  const created = await createGoal(env, { targetAt: future, status: 'active', successCriteria: [{ criterion: 'control plane live', evidenceKind: 'live-check' }], description: 'First goal' })
  assert.equal(created.created, true)
  assert.equal(created.goal.id, 'G-1')
  assert.equal(created.goal.status, 'active')
  assert.equal(created.goal.targetAt, new Date(future).toISOString())
  assert.deepEqual(created.goal.successCriteria, [{ criterion: 'control plane live', evidenceKind: 'live-check' }])
  assert.ok(created.goal.startedAt, 'active goal records startedAt')
  assert.equal(created.goal.completedAt, null)
  assert.deepEqual(created.goal.taskCounts, { open: 0, assigned: 0, inProgress: 0, review: 0, blocked: 0, done: 0, cancelled: 0, archived: 0, total: 0 })

  // Auto ids are collision-safe / monotonic.
  const second = await createGoal(env, { title: 'Second goal', targetAt: past })
  assert.equal(second.goal.id, 'G-2')
  const third = await createGoal(env, { title: 'Explicit id', targetAt: future, id: 'G-10' })
  assert.equal(third.goal.id, 'G-10')

  // Updates require expectedRevision; done sets completedAt.
  expectError(await post(env, '/api/pm/goal', { projectId: PILOT, id: 'G-1', title: 'Updated', targetAt: future }), 400, 'validation_failed')
  expectError(await post(env, '/api/pm/goal', { projectId: PILOT, id: 'G-1', title: 'Updated', targetAt: future, expectedRevision: 5 }), 409, 'cas_conflict')
  const done = expectOk(await post(env, '/api/pm/goal', { projectId: PILOT, id: 'G-1', title: 'Updated', targetAt: future, status: 'done', expectedRevision: 1 }))
  assert.equal(done.created, false)
  assert.equal(done.goal.status, 'done')
  assert.equal(done.goal.title, 'Updated')
  assert.equal(done.goal.revision, 2)
  assert.ok(done.goal.completedAt, 'done goal records completedAt')
  assert.ok(done.goal.startedAt)
  // Reopening clears completedAt; revision bumps again.
  const reopened = expectOk(await post(env, '/api/pm/goal', { projectId: PILOT, id: 'G-1', title: 'Updated', targetAt: future, status: 'active', expectedRevision: 2 }))
  assert.equal(reopened.goal.completedAt, null)
  assert.equal(reopened.goal.revision, 3)
  // Existing id on another project is rejected; explicit new id on pilot is fine.
  expectError(await post(env, '/api/pm/goal', { projectId: LEGACY, id: 'G-1', title: 'x', targetAt: future, expectedRevision: 3 }), 409, 'pilot_project_only')

  // Overdue derived count: G-2 target is in the past and active.
  await createFocus(env)
  const dashboard = expectOk(await get(env, `/api/pm/dashboard?projectId=${PILOT}`))
  assert.equal(dashboard.goals.length, 3)
  assert.equal(dashboard.goalCounts.total, 3)
  assert.equal(dashboard.goalCounts.overdue, 1)
  assert.ok(dashboard.timeline.goals.some((goal) => goal.id === 'G-2' && goal.overdue === true))
  assert.equal(dashboard.timeline.overdue.goals, 1)
})

// ---------------------------------------------------------------------------
// Tasks + auto-assign
// ---------------------------------------------------------------------------
test('task: structured create, auto-assign from active non-paused seats, strict validation, focus required', async () => {
  const { env, db } = makeEnv()

  // Focus required on a project without focus.
  const noFocus = makeEnv({ seedWorkData: false })
  await createGoal(noFocus.env)
  const noFocusTask = await post(noFocus.env, '/api/pm/task', {
    projectId: PILOT, goalId: 'G-1', title: 'Blocked task', role: 'rt/coder', goalText: 'x',
    acceptance: [{ criterion: 'c', evidenceKind: 'test' }], dueAt: new Date(Date.now() + 86400000).toISOString(),
  })
  expectError(noFocusTask, 409, 'focus_required')

  // Seats: s-old (coder, last seen 20:00), s-new (coder, last seen 20:05, paused),
  // s-rev (reviewer), s-fresh (coder, never seen).
  expectOk(await post(env, '/api/pm/agent/register', { sessionId: 's-old', roleId: 'rt/coder', projectId: PILOT }), 201)
  expectOk(await post(env, '/api/pm/agent/register', { sessionId: 's-new', roleId: 'rt/coder', projectId: PILOT }), 201)
  expectOk(await post(env, '/api/pm/agent/register', { sessionId: 's-rev', roleId: 'rt/reviewer', projectId: PILOT }), 201)
  expectOk(await post(env, '/api/pm/agent/sync', { projectId: PILOT, observations: [
    { sessionId: 's-old', observedStatus: 'running', lastSeenAt: new Date(Date.now() - 60000).toISOString() },
    { sessionId: 's-new', observedStatus: 'idle', lastSeenAt: new Date(Date.now() - 1000).toISOString() },
  ] }))
  // Pause s-new (owner intent) so auto-assign must skip it even though it is newer.
  expectOk(await post(env, '/api/pm/agent/command', { sessionId: 's-new', command: 'pause', reason: 'capacity hold' }), 201)

  // First coder task: oldest active coder seat (s-old) is chosen; s-rev role does not match.
  const first = await createTask(env, { title: 'First coder task' })
  assert.equal(first.task.id, 'T-1')
  assert.equal(first.task.status, 'assigned')
  assert.equal(first.task.ownerSession, 's-old')
  assert.equal(first.task.ownerStatus, 'running')
  assert.equal(first.assignment.autoAssigned, true)
  assert.equal(first.assignment.reason, 'auto_assigned')
  assert.equal(first.assignment.seat.sessionId, 's-old')
  assert.deepEqual(first.task.acceptance, [{ criterion: 'SQL applies in memory', evidenceKind: 'test', verifier: 'node --test' }])
  assert.deepEqual(first.task.knowledgeRefs, [])
  assert.equal(first.task.validated, false)
  const row = db.prepare("SELECT * FROM task WHERE id='T-1'").get()
  assert.equal(row.status, 'assigned')
  assert.equal(row.owner_session, 's-old')
  assert.ok(row.due_at)
  assert.equal(row.acceptance, null, 'legacy acceptance TEXT is not used for structured tasks')
  assert.deepEqual(JSON.parse(row.acceptance_json), [{ criterion: 'SQL applies in memory', evidenceKind: 'test', verifier: 'node --test' }])
  assert.equal(JSON.parse(row.knowledge_refs_json).length, 0)
  // 0027 created trigger emitted the task-created board event.
  const createdEvent = db.prepare("SELECT * FROM board_event WHERE entity_type='task' AND entity_id='T-1' AND event_type='created'").get()
  assert.ok(createdEvent)
  assert.equal(createdEvent.revision_after, 1)

  // A never-seen active coder seat is picked before the previously-seen one ("oldest last-seen first").
  expectOk(await post(env, '/api/pm/agent/register', { sessionId: 's-fresh', roleId: 'rt/coder', projectId: PILOT }), 201)
  const second = await createTask(env, { title: 'Second coder task' })
  assert.equal(second.task.id, 'T-2')
  assert.equal(second.task.ownerSession, 's-fresh')

  // Role matching honours explicit roleId.
  const reviewerTask = await createTask(env, { title: 'Review task', role: 'reviewer', roleId: 'rt/reviewer' })
  assert.equal(reviewerTask.assignment.seat.sessionId, 's-rev')

  // No matching active seat -> unassigned, surfaced explicitly; autoAssign:false also leaves unassigned.
  const unassigned = await createTask(env, { title: 'Planner task', role: 'rt/planner' })
  assert.equal(unassigned.task.ownerSession, null)
  assert.equal(unassigned.task.ownerStatus, null)
  assert.equal(unassigned.assignment.autoAssigned, false)
  assert.equal(unassigned.assignment.reason, 'no_matching_seat')
  assert.equal(unassigned.assignment.seat, null)
  const manual = await createTask(env, { title: 'Manual unassigned', autoAssign: false })
  assert.equal(manual.task.ownerSession, null)
  assert.equal(manual.assignment.reason, 'auto_assign_disabled')

  // Explicit ownerSession is accepted as supplied.
  const supplied = await createTask(env, { title: 'Supplied owner', ownerSession: 'session-owner-x', roleId: 'rt/coder' })
  assert.equal(supplied.task.ownerSession, 'session-owner-x')
  assert.equal(supplied.task.ownerStatus, 'unknown')
  assert.equal(supplied.assignment.reason, 'owner_session_supplied')

  // Strict validation: required fields, acceptance shape, dueAt, unknown/prose fields, legacy project.
  const due = new Date(Date.now() + 86400000).toISOString()
  const base = { projectId: PILOT, goalId: 'G-1', title: 't', role: 'rt/coder', goalText: 'g', acceptance: [{ criterion: 'c', evidenceKind: 'e' }], dueAt: due }
  let bad = await post(env, '/api/pm/task', { ...base, acceptance: [] })
  expectError(bad, 400, 'validation_failed')
  bad = await post(env, '/api/pm/task', { ...base, acceptance: ['plain string criterion'] })
  expectError(bad, 400, 'validation_failed')
  bad = await post(env, '/api/pm/task', { ...base, acceptance: [{ criterion: 'no evidence kind' }] })
  expectError(bad, 400, 'validation_failed')
  bad = await post(env, '/api/pm/task', { ...base, dueAt: 'tomorrow' })
  expectError(bad, 400, 'validation_failed')
  bad = await post(env, '/api/pm/task', { ...base, priority: 'high' })
  const badPriority = expectError(bad, 400, 'validation_failed')
  assert.ok(badPriority.errors.some((message) => message.includes('unknown field: priority')))
  bad = await post(env, '/api/pm/task', { ...base, body_md: 'long prose body' })
  expectError(bad, 400, 'validation_failed')
  bad = await post(env, '/api/pm/task', { ...base, goalId: 'G-missing' })
  expectError(bad, 404, 'goal_not_found')
  bad = await post(env, '/api/pm/task', { ...base, projectId: LEGACY })
  expectError(bad, 409, 'pilot_project_only')
  bad = await post(env, '/api/pm/task', { ...base, id: 'T-1' })
  expectError(bad, 409, 'task_exists')
  bad = await post(env, '/api/pm/task', { ...base, projectId: 'missing' })
  expectError(bad, 404, 'project_not_found')
})

// ---------------------------------------------------------------------------
// Structured in_progress gate (board command + /api/pm/command)
// ---------------------------------------------------------------------------
test('structured in_progress gate: pilot requires goalId/dueAt/ownerSession/acceptance; /api/pm/command wrapper + idempotency', async () => {
  const { env, db } = makeEnv()
  const due = new Date(Date.now() + 2 * 86400000).toISOString()
  const created = await createTask(env, { title: 'Structured task' })
  const taskId = created.task.id
  assert.equal(created.task.ownerSession, null, 'no seats registered -> ownerSession is null')

  // Unassigned task cannot move to in_progress: ownerSession + generated fields present, owner missing.
  let refused = await post(env, '/api/pm/command', { idempotencyKey: `cmd-${taskId}-a`, taskId, toStatus: 'in_progress', expectedRevision: 1 })
  expectError(refused, 409, 'structured_fields_required')
  assert.deepEqual(refused.data.missing, ['ownerSession'])

  // Assign a seat through /api/pm/task/assign, then the structured move succeeds.
  expectOk(await post(env, '/api/pm/agent/register', { sessionId: 's-1', roleId: 'rt/coder', projectId: PILOT }), 201)
  const assigned = expectOk(await post(env, '/api/pm/task/assign', { taskId, ownerSession: 's-1', expectedRevision: 1 }))
  assert.equal(assigned.task.ownerSession, 's-1')
  assert.equal(assigned.task.revision, 2)
  assert.equal(assigned.assignment.previousOwnerSession, null)
  assert.ok(assigned.assignment.eventId)
  const assignEvent = db.prepare("SELECT * FROM board_event WHERE entity_type='task' AND entity_id=? AND event_type='assigned'").get(taskId)
  assert.ok(assignEvent)
  assert.equal(assignEvent.revision_before, 1)
  assert.equal(assignEvent.revision_after, 2)
  assert.equal(JSON.parse(assignEvent.after_json).owner_session, 's-1')

  // Stale revision / unknown task / bad wrapper body.
  expectError(await post(env, '/api/pm/task/assign', { taskId, ownerSession: 's-2', expectedRevision: 1 }), 409, 'cas_conflict')
  expectError(await post(env, '/api/pm/task/assign', { taskId: 'T-missing', ownerSession: 's-1', expectedRevision: 1 }), 404, 'task_not_found')
  expectError(await post(env, '/api/pm/task/assign', { taskId, ownerSession: 's-1', expectedRevision: 2, extra: 1 }), 400, 'validation_failed')
  expectError(await post(env, '/api/pm/command', { taskId, toStatus: 'in_progress', expectedRevision: 2 }), 400, 'validation_failed')
  expectError(await post(env, '/api/pm/command', { idempotencyKey: 'k', taskId, toStatus: 'in_progress', expectedRevision: 2, extra: 1 }), 400, 'validation_failed')

  const moved = expectOk(await post(env, '/api/pm/command', { idempotencyKey: `cmd-${taskId}-b`, taskId, toStatus: 'in_progress', expectedRevision: 2 }))
  assert.equal(moved.command, 'transition')
  assert.equal(moved.from, 'assigned')
  assert.equal(moved.to, 'in_progress')
  assert.equal(moved.revision, 3)
  assert.equal(moved.goalId, 'G-1')
  assert.equal(moved.dueAt, due)
  assert.equal(moved.ownerSession, 's-1')
  assert.equal(moved.acceptanceCount, 1)
  assert.ok(moved.startedAt)
  const row = db.prepare('SELECT status, revision, started_at FROM task WHERE id=?').get(taskId)
  assert.equal(row.status, 'in_progress')
  assert.equal(row.started_at, moved.startedAt)

  // Idempotent replay returns the stored result and does not bump the revision.
  const replay = await post(env, '/api/pm/command', { idempotencyKey: `cmd-${taskId}-b`, taskId, toStatus: 'in_progress', expectedRevision: 2 })
  assert.equal(replay.status, 200, replay.text)
  assert.equal(replay.data.replayed, true)
  assert.equal(db.prepare('SELECT revision FROM task WHERE id=?').get(taskId).revision, 3)

  // A task created directly in the DB without structured fields is refused with the full missing list.
  db.prepare("INSERT INTO task (id, project_id, goal_id, title, role, status, owner_session, revision, created_at, updated_at) VALUES ('T-raw', ?, NULL, 'Raw task', 'rt/coder', 'assigned', NULL, 1, ?, ?)").run(PILOT, AT, AT)
  refused = await post(env, '/api/pm/command', { idempotencyKey: 'cmd-raw-1', taskId: 'T-raw', toStatus: 'in_progress', expectedRevision: 1 })
  expectError(refused, 409, 'structured_fields_required')
  assert.deepEqual(refused.data.missing, ['goalId', 'dueAt', 'ownerSession', 'acceptance'])

  // Raw task with goal + due + owner but empty acceptance -> only acceptance missing.
  db.prepare("UPDATE task SET goal_id='G-1', due_at=?, owner_session='s-1', revision=revision+1, updated_at=? WHERE id='T-raw'").run(due, AT)
  refused = await post(env, '/api/pm/command', { idempotencyKey: 'cmd-raw-2', taskId: 'T-raw', toStatus: 'in_progress', expectedRevision: 2 })
  expectError(refused, 409, 'structured_fields_required')
  assert.deepEqual(refused.data.missing, ['acceptance'])

  // Legacy project tasks are rejected by the board pilot gate through the PM wrapper too.
  db.prepare("INSERT INTO task (id, project_id, goal_id, title, role, status, owner_session, revision, created_at, updated_at) VALUES ('T-legacy', ?, NULL, 'Legacy task', 'rt/coder', 'assigned', 'session-x', 1, ?, ?)").run(LEGACY, AT, AT)
  expectError(await post(env, '/api/pm/command', { idempotencyKey: 'cmd-legacy', taskId: 'T-legacy', toStatus: 'in_progress', expectedRevision: 1 }), 409, 'pilot_project_only')

  // direct /api/board/command enforces the same structured gate.
  const direct = await call(env, '/api/board/command', {
    method: 'POST', body: { idempotencyKey: 'cmd-direct-raw', taskId: 'T-raw', toStatus: 'in_progress', expectedRevision: 2 },
  })
  expectError({ status: direct.status, data: await direct.json(), text: '' }, 409, 'structured_fields_required')

  // task/assign on a terminal task is refused.
  db.prepare("INSERT INTO task (id, project_id, title, role, status, owner_session, revision, created_at, updated_at) VALUES ('T-cancel', ?, 'Cancelled', 'rt/coder', 'cancelled', 's-1', 1, ?, ?)").run(PILOT, AT, AT)
  expectError(await post(env, '/api/pm/task/assign', { taskId: 'T-cancel', ownerSession: 's-2', expectedRevision: 1 }), 409, 'task_terminal')
  // Legacy task assign is pilot-only.
  expectError(await post(env, '/api/pm/task/assign', { taskId: 'T-legacy', ownerSession: 's-2', expectedRevision: 1 }), 409, 'pilot_project_only')
})

// ---------------------------------------------------------------------------
// Evidence, done gate, reward ledger, validated derivation
// ---------------------------------------------------------------------------
test('evidence + reward-event: structured evidence insert, done gate, idempotent validated ledger only for approve+verified', async () => {
  const { env, db } = makeEnv()
  expectOk(await post(env, '/api/pm/agent/register', { sessionId: 's-1', roleId: 'rt/coder', projectId: PILOT }), 201)
  const created = await createTask(env, { title: 'Evidence task' })
  const taskId = created.task.id
  expectOk(await post(env, '/api/pm/command', { idempotencyKey: `e-${taskId}-1`, taskId, toStatus: 'in_progress', expectedRevision: 1 }))

  // Validation on evidence.
  let bad = expectError(await post(env, '/api/pm/evidence', { taskId, kind: 'test', digest: 'not-hex' }), 400, 'validation_failed')
  assert.ok(bad.errors.some((message) => message.includes('digest')))
  expectError(await post(env, '/api/pm/evidence', { kind: 'test', digest: HEX }), 400, 'validation_failed')
  expectError(await post(env, '/api/pm/evidence', { taskId: 'T-missing', kind: 'test', digest: HEX }), 404, 'task_not_found')
  expectError(await post(env, '/api/pm/evidence', { taskId, kind: 'test', digest: HEX, verification: 'maybe' }), 400, 'validation_failed')
  // Legacy evidence target is pilot-only.
  db.prepare("INSERT INTO task (id, project_id, title, role, status, owner_session, revision, created_at, updated_at) VALUES ('T-legacy', ?, 'Legacy', 'rt/coder', 'assigned', 's-1', 1, ?, ?)").run(LEGACY, AT, AT)
  expectError(await post(env, '/api/pm/evidence', { taskId: 'T-legacy', kind: 'test', digest: HEX }), 409, 'pilot_project_only')

  const ev1 = expectOk(await post(env, '/api/pm/evidence', { taskId, kind: 'test', path: 'workers/findings/tests/pm-api.test.mjs', digest: HEX, producedBy: 'control-plane' }), 201)
  assert.equal(ev1.evidence.taskId, taskId)
  assert.equal(ev1.evidence.verification, 'unverified')
  assert.equal(ev1.evidence.reviewerRef, null)
  assert.equal(ev1.evidence.producedBy, 'control-plane')
  expectError(await post(env, '/api/pm/evidence', { id: ev1.evidence.id, taskId, kind: 'test', digest: HEX }), 409, 'evidence_exists')

  // Move in_progress -> review (revision 3), then review -> done with evidence (revision 4).
  const review = expectOk(await post(env, '/api/pm/command', { idempotencyKey: `e-${taskId}-2`, taskId, toStatus: 'review', expectedRevision: 2 }))
  assert.equal(review.to, 'review')
  assert.equal(review.revision, 3)
  const done = expectOk(await post(env, '/api/pm/command', { idempotencyKey: `e-${taskId}-3`, taskId, toStatus: 'done', expectedRevision: 3 }))
  assert.equal(done.to, 'done')
  assert.equal(done.revision, 4)

  // Gate results: approve GR-1, return GR-2.
  const insGate = db.prepare("INSERT INTO gate_result (id, task_id, stage_id, subject_digest, attempt, outcome, requires_approval, approval_status, reviewer_session, reviewer_kind, author_session, reason, decided_at, created_at) VALUES (?,?,NULL,?,?,?,0,NULL,'session-reviewer','agent','s-1','test',?,?)")
  insGate.run('GR-1', taskId, HEX, 1, 'approve', AT, AT)
  insGate.run('GR-2', taskId, HEX, 2, 'return', AT, AT)

  // Reward requires cohort + gate; unknown gate -> 404; non-approve gate -> 409.
  expectError(await post(env, '/api/pm/reward-event', { gateResultId: 'GR-1' }), 400, 'validation_failed')
  expectError(await post(env, '/api/pm/reward-event', { gateResultId: 'GR-missing', cohort: 'pilot-2026-12' }), 404, 'gate_result_not_found')
  expectError(await post(env, '/api/pm/reward-event', { gateResultId: 'GR-2', cohort: 'pilot-2026-12' }), 409, 'gate_not_approved')
  // Task has only unverified evidence -> verified evidence required.
  const missingVerified = expectError(await post(env, '/api/pm/reward-event', { gateResultId: 'GR-1', cohort: 'pilot-2026-12' }), 409, 'verified_evidence_required')
  assert.equal(missingVerified.taskId, taskId)

  // Add verified evidence (with reviewerRef); reward event records once.
  const ev2 = expectOk(await post(env, '/api/pm/evidence', {
    taskId, kind: 'gate', path: 'workers/findings/tests/pm-api.test.mjs', digest: 'b'.repeat(64),
    producedBy: 'reviewer', verification: 'verified', reviewerRef: 'session-reviewer',
  }), 201)
  assert.equal(ev2.evidence.verification, 'verified')
  assert.equal(ev2.evidence.reviewerRef, 'session-reviewer')

  const reward = expectOk(await post(env, '/api/pm/reward-event', {
    gateResultId: 'GR-1', cohort: 'pilot-2026-12', basis: { gate: 'GR-1', evidence: ev2.evidence.id },
  }), 201)
  assert.equal(reward.created, true)
  assert.equal(reward.reused, false)
  assert.equal(reward.rewardEvent.outcome, 'validated')
  assert.equal(reward.rewardEvent.projectId, PILOT)
  assert.equal(reward.rewardEvent.taskId, taskId)
  assert.equal(reward.rewardEvent.gateResultId, 'GR-1')
  assert.equal(reward.rewardEvent.costUsd, null)
  assert.equal(reward.rewardEvent.qualityScore, null)
  assert.equal(reward.rewardEvent.fairnessClass, null)
  assert.equal(reward.rewardEvent.runClass, null)
  assert.equal(reward.rewardEvent.observationWindowSeconds, null)
  assert.equal(reward.rewardEvent.sessionId, 's-1')
  assert.deepEqual(reward.rewardEvent.basis, { gate: 'GR-1', evidence: ev2.evidence.id })
  assert.equal(reward.rewardEvent.cohort, 'pilot-2026-12')

  // Idempotent on gate_result_id (same body or different body returns the stored row).
  const replay = expectOk(await post(env, '/api/pm/reward-event', { gateResultId: 'GR-1', cohort: 'other-cohort' }), 200)
  assert.equal(replay.created, false)
  assert.equal(replay.reused, true)
  assert.equal(replay.rewardEvent.id, reward.rewardEvent.id)
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM reward_event WHERE gate_result_id=?').get('GR-1').n, 1)

  // Invalid outcome in body is rejected; legacy project gate is pilot-only.
  expectError(await post(env, '/api/pm/reward-event', { gateResultId: 'GR-1', cohort: 'c', outcome: 'returned' }), 400, 'validation_failed')
  db.prepare("INSERT INTO gate_result (id, task_id, stage_id, subject_digest, attempt, outcome, requires_approval, approval_status, reviewer_session, reviewer_kind, author_session, reason, decided_at, created_at) VALUES ('GR-L', 'T-legacy', NULL, ?, 1, 'approve', 0, NULL, 'session-reviewer', 'agent', 's-1', 'x', ?, ?)").run(HEX, AT, AT)
  expectError(await post(env, '/api/pm/reward-event', { gateResultId: 'GR-L', cohort: 'c' }), 409, 'pilot_project_only')

  // Derived validation flags + evidence counts.
  const dashboard = expectOk(await get(env, `/api/pm/dashboard?projectId=${PILOT}`))
  const task = dashboard.tasks.find((entry) => entry.id === taskId)
  assert.equal(task.status, 'done')
  assert.equal(task.evidenceCount, 2)
  assert.equal(task.verifiedEvidenceCount, 1)
  assert.equal(task.gateApproveCount, 1)
  assert.equal(task.validated, true)
  assert.equal(dashboard.taskCounts.validated, 1)
  assert.equal(dashboard.taskCounts.done, 1)
  assert.deepEqual(dashboard.evidenceCounts, { total: 2, verified: 1, unverified: 1, failed: 0 })
  assert.equal(dashboard.rewards.ledgerCount, 1)
  assert.equal(dashboard.rewards.validatedTaskCount, 1)
  assert.equal(dashboard.rewards.doneTaskCount, 1)
  assert.equal(dashboard.rewards.doneUnvalidatedTaskCount, 0)
  assert.equal(dashboard.rewards.design, null)
  assert.equal(dashboard.rewards.events.length, 1)

  const evidenceList = expectOk(await get(env, `/api/pm/evidence?projectId=${PILOT}&taskId=${taskId}`))
  assert.equal(evidenceList.count, 2)
  assert.deepEqual(evidenceList.evidenceCounts, { total: 2, verified: 1, unverified: 1, failed: 0 })
  assert.ok(evidenceList.items.some((item) => item.verification === 'verified' && item.reviewerRef === 'session-reviewer'))
})

// ---------------------------------------------------------------------------
// Claims
// ---------------------------------------------------------------------------
test('claim: atomic <=280/no-markdown statement, supported/verified evidence rule, inline refs, append evidence', async () => {
  const { env } = makeEnv()
  const base = { projectId: PILOT, claimType: 'requirement' }

  let bad = await post(env, '/api/pm/claim', { ...base, statement: 'a'.repeat(281) })
  expectError(bad, 400, 'validation_failed')
  bad = await post(env, '/api/pm/claim', { ...base, statement: '**bold claim**' })
  expectError(bad, 400, 'validation_failed')
  bad = await post(env, '/api/pm/claim', { ...base, statement: '# Heading claim' })
  expectError(bad, 400, 'validation_failed')
  bad = await post(env, '/api/pm/claim', { ...base, statement: '- bullet claim' })
  expectError(bad, 400, 'validation_failed')
  bad = await post(env, '/api/pm/claim', { ...base, statement: 'line one\nline two' })
  expectError(bad, 400, 'validation_failed')
  bad = await post(env, '/api/pm/claim', { ...base, statement: 'Valid statement', claimType: 'opinion' })
  expectError(bad, 400, 'validation_failed')
  bad = await post(env, '/api/pm/claim', { ...base, statement: 'Valid statement', body_md: 'prose blob' })
  const badProse = expectError(bad, 400, 'validation_failed')
  assert.ok(badProse.errors.some((message) => message.includes('unknown field: body_md')))
  expectError(await post(env, '/api/pm/claim', { ...base, statement: 'Valid statement', projectId: LEGACY }), 409, 'pilot_project_only')
  expectError(await post(env, '/api/pm/claim', { ...base, statement: 'Valid statement', goalId: 'G-missing' }), 404, 'goal_not_found')

  // supported/verified require at least one supporting evidence ref.
  bad = expectError(await post(env, '/api/pm/claim', { ...base, statement: 'Supported without evidence', status: 'supported' }), 400, 'validation_failed')
  assert.ok(bad.errors.some((message) => message.includes('supporting evidence')))
  bad = expectError(await post(env, '/api/pm/claim', {
    ...base, statement: 'Verified with contradicting evidence only', status: 'verified',
    evidence: [{ evidenceRef: 'ref:contra', relation: 'contradicts' }],
  }), 400, 'validation_failed')
  assert.ok(bad.errors.some((message) => message.includes('supporting evidence')))

  // Proposed claim with inline evidenceRefs[] (mapped to supports/governance) + explicit evidence objects.
  const created = expectOk(await post(env, '/api/pm/claim', {
    projectId: PILOT, goalId: 'G-1', statement: 'Pilot in_progress requires structured acceptance.', claimType: 'requirement',
    status: 'supported', confidence: 'high', createdBy: 'bi-rewards-researcher',
    evidenceRefs: ['docs/plans/PM-READINESS-2026-12-16.md', 'db/0033_pm_control_plane.sql'],
    evidence: [{ evidenceRef: 'ref:counter', source: 'bi', relation: 'contradicts' }],
  }), 201)
  assert.equal(created.claim.id, 'C-1')
  assert.equal(created.claim.goalId, 'G-1')
  assert.equal(created.claim.claimType, 'requirement')
  assert.equal(created.claim.status, 'supported')
  assert.equal(created.claim.confidence, 'high')
  assert.equal(created.claim.createdBy, 'bi-rewards-researcher')
  assert.equal(created.claim.evidenceCount, 3)
  assert.deepEqual(created.claim.evidence.map((item) => [item.evidenceRef, item.source, item.relation]).sort(), [
    ['db/0033_pm_control_plane.sql', 'governance', 'supports'],
    ['docs/plans/PM-READINESS-2026-12-16.md', 'governance', 'supports'],
    ['ref:counter', 'bi', 'contradicts'],
  ].sort())
  assert.deepEqual(created.claim.knowledgeRefs, [])

  // Append evidence; duplicate rejected; bad relation rejected; unknown claim 404.
  const appended = expectOk(await post(env, '/api/pm/claim/evidence', { claimId: 'C-1', evidenceRef: 'ref:extra', source: 'governance', relation: 'contradicts' }), 201)
  assert.equal(appended.evidenceCount, 4)
  assert.equal(appended.evidence.relation, 'contradicts')
  expectError(await post(env, '/api/pm/claim/evidence', { claimId: 'C-1', evidenceRef: 'ref:extra', source: 'governance' }), 409, 'claim_evidence_exists')
  expectError(await post(env, '/api/pm/claim/evidence', { claimId: 'C-1', evidenceRef: 'ref:x', relation: 'maybe' }), 400, 'validation_failed')
  expectError(await post(env, '/api/pm/claim/evidence', { claimId: 'C-missing', evidenceRef: 'ref:x' }), 404, 'claim_not_found')

  // Proposed claim without evidence is allowed (evidence can be added later).
  const proposed = expectOk(await post(env, '/api/pm/claim', { projectId: PILOT, statement: 'Reward formula is not yet approved.', claimType: 'finding' }), 201)
  assert.equal(proposed.claim.id, 'C-2')
  assert.equal(proposed.claim.status, 'proposed')
  assert.equal(proposed.claim.confidence, 'unknown')
  assert.equal(proposed.claim.evidenceCount, 0)

  // A legacy-project claim written directly is rejected on evidence append.
  const { db } = makeEnv()
  db.prepare("INSERT INTO claim (id, project_id, statement, claim_type, status, confidence, created_by, created_at, revision) VALUES ('C-legacy', ?, 'Legacy claim', 'finding', 'proposed', 'unknown', 'x', ?, 1)").run(LEGACY, AT)
  const legacyEnv = { ...env, FINDINGS_DB: makeD1(db) }
  expectError(await post(legacyEnv, '/api/pm/claim/evidence', { claimId: 'C-legacy', evidenceRef: 'ref:x' }), 409, 'pilot_project_only')

  const dashboard = expectOk(await get(env, `/api/pm/dashboard?projectId=${PILOT}`))
  assert.equal(dashboard.claimCounts.total, 2)
  assert.equal(dashboard.claimCounts.evidenceTotal, 4)
  assert.equal(dashboard.claimCounts.byStatus.supported, 1)
  assert.equal(dashboard.claimCounts.byStatus.proposed, 1)
  assert.equal(dashboard.claims.find((claim) => claim.id === 'C-1').evidenceCount, 4)
})

// ---------------------------------------------------------------------------
// Knowledge links + BI availability
// ---------------------------------------------------------------------------
test('knowledge: links validate entity+BI node, append-only duplicates rejected, dashboard/GET expose linked nodes and search', async () => {
  const { env, db } = makeEnv()
  expectOk(await post(env, '/api/pm/agent/register', { sessionId: 's-1', roleId: 'rt/coder', projectId: PILOT }), 201)
  const task = await createTask(env, { title: 'Linked task' })

  expectError(await post(env, '/api/pm/knowledge-link', { entityType: 'bogus', entityId: PILOT, nodeId: 'node-kg-1', relation: 'defines' }), 400, 'validation_failed')
  expectError(await post(env, '/api/pm/knowledge-link', { entityType: 'project', entityId: PILOT, nodeId: 'node-kg-1', relation: 'bogus' }), 400, 'validation_failed')
  expectError(await post(env, '/api/pm/knowledge-link', { entityType: 'project', entityId: 'P-missing', nodeId: 'node-kg-1', relation: 'defines' }), 404, 'project_not_found')
  expectError(await post(env, '/api/pm/knowledge-link', { entityType: 'project', entityId: PILOT, nodeId: 'node-missing', relation: 'defines' }), 404, 'bi_node_not_found')
  expectError(await post(env, '/api/pm/knowledge-link', { entityType: 'project', entityId: LEGACY, nodeId: 'node-kg-1', relation: 'defines' }), 409, 'pilot_project_only')

  const projectLink = expectOk(await post(env, '/api/pm/knowledge-link', {
    entityType: 'project', entityId: PILOT, nodeId: 'node-kg-1', relation: 'defines', createdBy: 'bi-rewards-researcher',
  }), 201)
  assert.equal(projectLink.link.id, 'KL-1')
  assert.equal(projectLink.link.graph, 'platform-economics-bi')
  assert.equal(projectLink.link.createdBy, 'bi-rewards-researcher')
  expectError(await post(env, '/api/pm/knowledge-link', { entityType: 'project', entityId: PILOT, nodeId: 'node-kg-1', relation: 'defines' }), 409, 'knowledge_link_exists')

  // A second relation to the same node is a distinct link; task + claim links too.
  expectOk(await post(env, '/api/pm/knowledge-link', { entityType: 'project', entityId: PILOT, nodeId: 'node-kg-1', relation: 'targets' }), 201)
  expectOk(await post(env, '/api/pm/knowledge-link', { entityType: 'task', entityId: task.task.id, nodeId: 'node-kg-2', relation: 'supports' }), 201)
  const claim = expectOk(await post(env, '/api/pm/claim', { projectId: PILOT, statement: 'Reward design needs verified evidence.', claimType: 'finding', evidenceRefs: ['ref:1'] }), 201)
  expectOk(await post(env, '/api/pm/knowledge-link', { entityType: 'claim', entityId: claim.claim.id, nodeId: 'node-kg-2', relation: 'derived-from' }), 201)

  const dashboard = expectOk(await get(env, `/api/pm/dashboard?projectId=${PILOT}`))
  assert.equal(dashboard.knowledge.available, true)
  assert.equal(dashboard.knowledge.error, null)
  assert.equal(dashboard.knowledge.graph, 'platform-economics-bi')
  assert.equal(dashboard.knowledge.links.length, 4)
  const node1 = dashboard.knowledge.nodes.find((node) => node.nodeId === 'node-kg-1' && node.relation === 'defines')
  assert.equal(node1.label, 'Acceptance evidence rule')
  assert.equal(node1.type, 'concept')
  assert.equal(node1.found, true)
  assert.equal(dashboard.claims.find((entry) => entry.id === claim.claim.id).knowledgeRefs[0], 'node-kg-2')

  // GET knowledge: linked nodes when q absent; BI search when q present.
  const linked = expectOk(await get(env, `/api/pm/knowledge?projectId=${PILOT}`))
  assert.equal(linked.available, true)
  assert.equal(linked.q, null)
  assert.equal(linked.search, null)
  assert.equal(linked.nodes.length, 4)
  assert.equal(linked.linkedNodes.length, 4)
  const found = expectOk(await get(env, `/api/pm/knowledge?projectId=${PILOT}&q=acceptance`))
  assert.equal(found.available, true)
  assert.equal(found.q, 'acceptance')
  assert.ok(found.search.nodes.some((node) => node.nodeId === 'node-kg-1'))
  assert.ok(found.search.claims.some((entry) => entry.id === 'claim-bi-1'))
  assert.deepEqual(found.nodes, found.search.nodes)
  const none = expectOk(await get(env, `/api/pm/knowledge?projectId=${PILOT}&q=zzzz-no-match`))
  assert.equal(none.search.nodes.length, 0)
  assert.equal(none.search.claims.length, 0)
  expectError(await get(env, `/api/pm/knowledge?projectId=${PILOT}&q=${'x'.repeat(201)}`), 400, 'validation_failed')
  expectError(await get(env, '/api/pm/knowledge?projectId=P-missing'), 404, 'project_not_found')
})

test('knowledge without BI_DB: explicit unavailable state on reads, 503 fail-closed on link write', async () => {
  const { env, db } = makeEnv({ withBi: false })
  expectError(await post(env, '/api/pm/knowledge-link', { entityType: 'project', entityId: PILOT, nodeId: 'node-kg-1', relation: 'defines' }), 503, 'bi_unavailable')

  const dashboard = expectOk(await get(env, `/api/pm/dashboard?projectId=${PILOT}`))
  assert.equal(dashboard.knowledge.available, false)
  assert.equal(dashboard.knowledge.error, 'BI_DB binding not configured')
  assert.deepEqual(dashboard.knowledge.nodes, [])
  assert.equal(dashboard.knowledge.graph, 'platform-economics-bi')

  const knowledge = expectOk(await get(env, `/api/pm/knowledge?projectId=${PILOT}&q=acceptance`))
  assert.equal(knowledge.available, false)
  assert.equal(knowledge.error, 'BI_DB binding not configured')
  assert.deepEqual(knowledge.nodes, [])

  // A broken BI binding (missing tables) is reported explicitly on search too.
  const broken = makeEnv()
  broken.env.BI_DB = makeD1(new DatabaseSync(':memory:'))
  const brokenKnowledge = expectOk(await get(broken.env, `/api/pm/knowledge?projectId=${PILOT}&q=acceptance`))
  assert.equal(brokenKnowledge.available, false)
  assert.match(brokenKnowledge.error, /BI_DB query failed/)
  expectError(await post(broken.env, '/api/pm/knowledge-link', { entityType: 'project', entityId: PILOT, nodeId: 'node-kg-1', relation: 'defines' }), 503, 'bi_unavailable')
  // Links stored in FINDINGS_DB survive even when BI is unavailable.
  db.prepare("INSERT INTO knowledge_link (id, entity_type, entity_id, graph, node_id, relation, created_by, created_at) VALUES ('KL-x','project',?,'platform-economics-bi','node-kg-1','defines','x',?)").run(PILOT, AT)
  const linksOnly = expectOk(await get(env, `/api/pm/knowledge?projectId=${PILOT}`))
  assert.equal(linksOnly.links.length, 1)
  assert.equal(linksOnly.available, false)
  assert.equal(linksOnly.nodes.length, 1)
  assert.equal(linksOnly.nodes[0].nodeId, 'node-kg-1')
  assert.equal(linksOnly.nodes[0].found, false)
  assert.equal(linksOnly.nodes[0].label, null)
})

// ---------------------------------------------------------------------------
// Agents: register, pause/wake commands, receipts
// ---------------------------------------------------------------------------
test('agents: register ids/state, pause/wake immediate control_state, dedupe, commands list + final receipts', async () => {
  const { env, db } = makeEnv()
  const task = await createTask(env, { title: 'Register task', autoAssign: false })

  const reg = await post(env, '/api/pm/agent/register', { sessionId: 's-1', roleId: 'rt/coder', projectId: PILOT, agentId: 'agent-1' })
  const seat = expectOk(reg, 201)
  assert.equal(seat.created, true)
  assert.equal(seat.seat.sessionId, 's-1')
  assert.equal(seat.seat.agentId, 'agent-1')
  assert.equal(seat.seat.roleId, 'rt/coder')
  assert.equal(seat.seat.projectId, PILOT)
  assert.equal(seat.seat.controlState, 'active')
  assert.equal(seat.seat.observedStatus, 'offline')
  assert.equal(seat.seat.effectiveStatus, 'offline')
  assert.equal(seat.seat.revision, 1)
  assert.equal(seat.seat.pausedAt, null)

  // Re-register on the same project updates role/task and bumps revision, preserving control/observed.
  const again = expectOk(await post(env, '/api/pm/agent/register', { sessionId: 's-1', roleId: 'rt/reviewer', projectId: PILOT, taskId: task.task.id }), 200)
  assert.equal(again.created, false)
  assert.equal(again.seat.roleId, 'rt/reviewer')
  assert.equal(again.seat.taskId, task.task.id)
  assert.equal(again.seat.currentTaskId, task.task.id)
  assert.equal(again.seat.revision, 2)

  expectError(await post(env, '/api/pm/agent/register', { sessionId: 's-1', roleId: 'rt/coder', projectId: LEGACY }), 409, 'pilot_project_only')
  expectError(await post(env, '/api/pm/agent/register', { sessionId: 's-2', roleId: 'rt/coder', projectId: 'missing' }), 404, 'project_not_found')
  expectError(await post(env, '/api/pm/agent/register', { sessionId: 's-2', roleId: 'rt/coder', projectId: PILOT, taskId: 'T-missing' }), 404, 'task_not_found')
  expectError(await post(env, '/api/pm/agent/register', { sessionId: 's-2', roleId: 'rt/coder', projectId: PILOT, extra: 'x' }), 400, 'validation_failed')

  // session already registered to another project -> 409 when that project becomes the pilot target.
  expectOk(await call(env, '/api/board/config', { method: 'PUT', body: { key: 'pilot_project_id', value: 'proj-other' } }).then(async (res) => ({ status: res.status, data: await res.json() })))
  expectError(await post(env, '/api/pm/agent/register', { sessionId: 's-1', roleId: 'rt/coder', projectId: 'proj-other' }), 409, 'session_registered_other_project')
  expectOk(await call(env, '/api/board/config', { method: 'PUT', body: { key: 'pilot_project_id', value: PILOT } }).then(async (res) => ({ status: res.status, data: await res.json() })))

  // Pause: control_state flips immediately; one pending command is enqueued.
  const paused = await post(env, '/api/pm/agent/command', { sessionId: 's-1', command: 'pause', reason: 'owner hold', requestedBy: 'rt/owner', payload: { note: 'pause for capacity' } })
  const pauseOut = expectOk(paused, 201)
  assert.equal(pauseOut.reused, false)
  assert.equal(pauseOut.targetState, 'paused')
  assert.equal(pauseOut.command.command, 'pause')
  assert.equal(pauseOut.command.status, 'pending')
  assert.equal(pauseOut.command.requestedBy, 'rt/owner')
  assert.deepEqual(pauseOut.command.payload, { note: 'pause for capacity' })
  assert.equal(pauseOut.seat.controlState, 'paused')
  assert.equal(pauseOut.seat.effectiveStatus, 'paused')
  assert.equal(pauseOut.seat.pausedBy, 'rt/owner')
  assert.equal(pauseOut.seat.pauseReason, 'owner hold')
  assert.ok(pauseOut.seat.pausedAt)
  const dbSeat = db.prepare("SELECT control_state, paused_by, pause_reason, paused_at, revision FROM agent_session WHERE session_id='s-1'").get()
  assert.equal(dbSeat.control_state, 'paused')
  assert.equal(dbSeat.paused_by, 'rt/owner')
  assert.equal(dbSeat.revision, 3)

  // Duplicate pending pause is reused, not duplicated.
  const pausedAgain = await post(env, '/api/pm/agent/command', { sessionId: 's-1', command: 'pause' })
  const reuse = expectOk(pausedAgain, 200)
  assert.equal(reuse.reused, true)
  assert.equal(reuse.command.id, pauseOut.command.id)
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM agent_command WHERE session_id='s-1' AND command='pause'").get().n, 1)

  // Wake: control_state active, pause fields cleared, new pending wake command.
  const woke = expectOk(await post(env, '/api/pm/agent/command', { sessionId: 's-1', command: 'wake', requestedBy: 'rt/owner' }), 201)
  assert.equal(woke.command.command, 'wake')
  assert.equal(woke.seat.controlState, 'active')
  assert.equal(woke.seat.pausedAt, null)
  assert.equal(woke.seat.pausedBy, null)
  assert.equal(woke.seat.pauseReason, null)
  assert.equal(woke.seat.effectiveStatus, 'offline')
  assert.notEqual(woke.command.id, pauseOut.command.id)

  // Pending list in request order; filter + projection validation.
  const pending = expectOk(await get(env, '/api/pm/agent/commands?status=pending&projectId=' + PILOT))
  assert.equal(pending.count, 2)
  assert.deepEqual(pending.commands.map((command) => command.command), ['pause', 'wake'])
  assert.equal(pending.commands[0].projectId, PILOT)
  assert.equal(pending.commands[0].roleId, 'rt/reviewer')
  assert.equal(pending.commands[0].result, null)
  assert.equal(pending.commands[0].completedAt, null)
  expectError(await get(env, '/api/pm/agent/commands?status=bogus'), 400, 'validation_failed')
  expectError(await get(env, '/api/pm/agent/commands?projectId=P-missing'), 404, 'project_not_found')

  // Receipt: completed with structured result; final afterwards.
  const receipt = expectOk(await post(env, '/api/pm/agent/command/receipt', { commandId: pauseOut.command.id, status: 'completed', result: { executed: true, sessionId: 's-1', resumed: false } }), 200)
  assert.equal(receipt.command.status, 'completed')
  assert.ok(receipt.command.completedAt)
  assert.deepEqual(receipt.command.result, { executed: true, sessionId: 's-1', resumed: false })
  assert.equal(receipt.command.error, null)
  expectError(await post(env, '/api/pm/agent/command/receipt', { commandId: pauseOut.command.id, status: 'failed', error: 'late' }), 409, 'receipt_final')
  expectError(await post(env, '/api/pm/agent/command/receipt', { commandId: 'cmd-missing', status: 'completed' }), 404, 'agent_command_not_found')
})

test('agent command receipts: failed requires error, status filters, id alias, legacy/unknown command guards', async () => {
  const { env, db } = makeEnv()
  expectOk(await post(env, '/api/pm/agent/register', { sessionId: 's-1', roleId: 'rt/coder', projectId: PILOT }), 201)

  // failed without error -> 400; invalid status -> 400; conflicting commandId/id -> 400.
  const wake = expectOk(await post(env, '/api/pm/agent/command', { sessionId: 's-1', command: 'wake' }), 201)
  expectError(await post(env, '/api/pm/agent/command/receipt', { commandId: wake.command.id, status: 'failed' }), 400, 'validation_failed')
  expectError(await post(env, '/api/pm/agent/command/receipt', { commandId: wake.command.id, status: 'pending' }), 400, 'validation_failed')
  expectError(await post(env, '/api/pm/agent/command/receipt', { commandId: wake.command.id, id: 'cmd-other', status: 'completed' }), 400, 'validation_failed')
  expectError(await post(env, '/api/pm/agent/command/receipt', { commandId: wake.command.id, status: 'completed', error: 'nope' }), 400, 'validation_failed')
  expectError(await post(env, '/api/pm/agent/command/receipt', { status: 'completed' }), 400, 'validation_failed')

  // `id` alias accepted; failed receipt requires error and stores it; result stays null.
  const failed = expectOk(await post(env, '/api/pm/agent/command/receipt', { id: wake.command.id, status: 'failed', error: 'session not live' }), 200)
  assert.equal(failed.command.status, 'failed')
  assert.equal(failed.command.error, 'session not live')
  assert.equal(failed.command.result, null)

  // List filters.
  const completedList = expectOk(await get(env, '/api/pm/agent/commands?status=completed'))
  assert.equal(completedList.count, 0)
  const failedList = expectOk(await get(env, '/api/pm/agent/commands?status=failed'))
  assert.equal(failedList.count, 1)
  assert.equal(failedList.commands[0].error, 'session not live')
  const all = expectOk(await get(env, '/api/pm/agent/commands?status=all'))
  assert.equal(all.count, 1)

  // Unknown session / bad command / legacy seat.
  expectError(await post(env, '/api/pm/agent/command', { sessionId: 's-missing', command: 'pause' }), 404, 'agent_session_not_found')
  expectError(await post(env, '/api/pm/agent/command', { sessionId: 's-1', command: 'restart' }), 400, 'validation_failed')
  expectError(await post(env, '/api/pm/agent/command', { sessionId: 's-1', command: 'pause', payload: 'prose' }), 400, 'validation_failed')
  db.prepare("INSERT INTO agent_session (session_id, role_id, project_id, control_state, observed_status, updated_at, updated_by, revision, metadata_json) VALUES ('s-legacy','rt/coder',?,'active','offline',?,'x',1,'{}')").run(LEGACY, AT)
  expectError(await post(env, '/api/pm/agent/command', { sessionId: 's-legacy', command: 'pause' }), 409, 'pilot_project_only')

  // Pause state is not changed by a receipt; wake after pause clears it.
  const paused = expectOk(await post(env, '/api/pm/agent/command', { sessionId: 's-1', command: 'pause' }), 201)
  expectOk(await post(env, '/api/pm/agent/command/receipt', { commandId: paused.command.id, status: 'completed' }), 200)
  assert.equal(db.prepare("SELECT control_state FROM agent_session WHERE session_id='s-1'").get().control_state, 'paused')
  const woke = expectOk(await post(env, '/api/pm/agent/command', { sessionId: 's-1', command: 'wake' }), 201)
  assert.equal(woke.seat.controlState, 'active')
})

// ---------------------------------------------------------------------------
// Agent sync + telemetry + GET /api/pm/agents
// ---------------------------------------------------------------------------
test('agents: GET /api/pm/agents + automation config; sync updates observed/lastSeen, samples dedupe + effective paused status', async () => {
  const { env, db } = makeEnv()
  expectOk(await post(env, '/api/pm/agent/register', { sessionId: 's-1', roleId: 'rt/coder', projectId: PILOT }), 201)
  expectOk(await post(env, '/api/pm/agent/register', { sessionId: 's-2', roleId: 'rt/coder', projectId: PILOT }), 201)

  // Configure auto_dispatch_since / planning / sample interval through the board config endpoint.
  for (const [key, value] of [
    ['auto_dispatch_since', '2026-12-16T21:00:00.000Z'],
    ['auto_dispatch_planning_since', '2026-12-16T21:05:00.000Z'],
    ['velocity_sample_interval_seconds', 30],
  ]) {
    expectOk(await call(env, '/api/board/config', { method: 'PUT', body: { key, value } }).then(async (res) => ({ status: res.status, data: await res.json() })))
  }

  const agents = expectOk(await get(env, '/api/pm/agents?projectId=' + PILOT))
  assert.equal(agents.projectId, PILOT)
  assert.equal(agents.count, 2)
  assert.deepEqual(agents.agents.map((seat) => seat.sessionId), ['s-1', 's-2'])
  assert.equal(agents.velocity.maxAgents, 8)
  assert.equal(agents.velocity.targetAverageAgents, 6)
  assert.equal(agents.velocity.targetUtilization, 0.75)
  assert.equal(agents.velocity.measurementWindowSeconds, 3600)
  assert.equal(agents.velocity.capacitySource, 'owner-2026-12-16')
  assert.equal(agents.automation.enabled, true)
  assert.equal(agents.automation.pilotProjectId, PILOT)
  assert.equal(agents.automation.autoDispatchSince, '2026-12-16T21:00:00.000Z')
  assert.equal(agents.automation.autoDispatchPlanningSince, '2026-12-16T21:05:00.000Z')
  assert.equal(agents.automation.sampleIntervalSeconds, 30)
  // Default projectId = pilot config; legacy project exists but returns empty seats.
  const defaulted = expectOk(await get(env, '/api/pm/agents'))
  assert.equal(defaulted.projectId, PILOT)

  // Pause s-1 so effective status remains 'paused' even while observed running.
  expectOk(await post(env, '/api/pm/agent/command', { sessionId: 's-1', command: 'pause', reason: 'owner hold' }), 201)

  const now = Date.now()
  const t0 = new Date(now - 30000).toISOString()
  const sync = expectOk(await post(env, '/api/pm/agent/sync', {
    projectId: PILOT,
    observations: [
      { sessionId: 's-1', observedStatus: 'running', lastSeenAt: new Date(now - 1000).toISOString(), currentTaskId: 'T-9' },
      { sessionId: 's-2', observedStatus: 'idle' },
    ],
    sample: { runningAgents: 2, sampledAt: t0, source: 'host' },
  }))
  assert.equal(sync.projectId, PILOT)
  assert.equal(sync.updated.length, 2)
  const u1 = sync.updated.find((item) => item.sessionId === 's-1')
  assert.equal(u1.observedStatus, 'running')
  assert.equal(u1.effectiveStatus, 'paused')
  assert.equal(u1.currentTaskId, 'T-9')
  assert.ok(u1.lastSeenAt)
  const u2 = sync.updated.find((item) => item.sessionId === 's-2')
  assert.equal(u2.observedStatus, 'idle')
  assert.equal(u2.effectiveStatus, 'idle')
  assert.equal(u2.lastSeenAt, null, 'omitted lastSeenAt preserves the prior null')
  assert.equal(sync.sample.inserted, true)
  assert.equal(sync.sample.sample.runningAgents, 2)
  assert.equal(sync.sample.sample.projectId, PILOT)
  assert.equal(sync.sample.sample.source, 'host')
  assert.deepEqual(sync.sample.sample.seats, [
    { sessionId: 's-1', observedStatus: 'running', effectiveStatus: 'paused' },
    { sessionId: 's-2', observedStatus: 'idle', effectiveStatus: 'idle' },
  ])

  const seat1 = db.prepare("SELECT observed_status, last_seen_at, current_task_id, revision, control_state FROM agent_session WHERE session_id='s-1'").get()
  assert.equal(seat1.observed_status, 'running')
  assert.equal(seat1.current_task_id, 'T-9')
  assert.equal(seat1.control_state, 'paused')
  assert.equal(seat1.revision, 3) // register 1, pause 2, sync 3
  const seat2 = db.prepare("SELECT observed_status, last_seen_at, revision FROM agent_session WHERE session_id='s-2'").get()
  assert.equal(seat2.observed_status, 'idle')
  assert.equal(seat2.last_seen_at, null)

  // Same sampledAt within the 30s interval -> deduped, no new row.
  const deduped = expectOk(await post(env, '/api/pm/agent/sync', {
    projectId: PILOT,
    observations: [{ sessionId: 's-2', observedStatus: 'running' }],
    sample: { runningAgents: 1, sampledAt: t0 },
  }))
  assert.equal(deduped.sample.inserted, false)
  assert.equal(deduped.sample.deduped, true)
  assert.equal(deduped.sample.reason, 'within_sample_interval')
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM velocity_sample WHERE project_id=?').get(PILOT).n, 1)

  // Sample-only sync with explicit projectId and seats; 31s after t0 inserts.
  const t1 = new Date(now + 1000).toISOString()
  const sampleOnly = expectOk(await post(env, '/api/pm/agent/sync', {
    projectId: PILOT,
    sample: { runningAgents: 1, seats: [{ sessionId: 's-2', effectiveStatus: 'running' }], sampledAt: t1 },
  }))
  assert.deepEqual(sampleOnly.updated, [])
  assert.equal(sampleOnly.sample.inserted, true)
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM velocity_sample WHERE project_id=?').get(PILOT).n, 2)

  // Unknown observation session / project mismatch / cross-project observations are rejected.
  expectError(await post(env, '/api/pm/agent/sync', { observations: [{ sessionId: 's-missing', observedStatus: 'running' }] }), 404, 'agent_session_not_found')
  expectError(await post(env, '/api/pm/agent/sync', { projectId: LEGACY, observations: [{ sessionId: 's-1', observedStatus: 'idle' }] }), 409, 'pilot_project_only')
  db.prepare("INSERT INTO agent_session (session_id, role_id, project_id, control_state, observed_status, updated_at, updated_by, revision, metadata_json) VALUES ('s-other','rt/coder','proj-other','active','offline',?,'x',1,'{}')").run(AT)
  expectError(await post(env, '/api/pm/agent/sync', { observations: [{ sessionId: 's-1', observedStatus: 'idle' }, { sessionId: 's-other', observedStatus: 'idle' }] }), 400, 'validation_failed')
  expectError(await post(env, '/api/pm/agent/sync', { observations: [] }), 400, 'validation_failed')
  expectError(await post(env, '/api/pm/agent/sync', { observations: [{ sessionId: 's-1', observedStatus: 'bogus' }] }), 400, 'validation_failed')
  expectError(await post(env, '/api/pm/agent/sync', { projectId: PILOT, sample: { runningAgents: -1 } }), 400, 'validation_failed')
})

// ---------------------------------------------------------------------------
// Bootstrap + dashboard shape
// ---------------------------------------------------------------------------
test('bootstrap + dashboard: structured aggregates (project, focus, goals, tasks, team, approvals, claims, knowledge, rewards, automation, watch, roles, planning, timeline)', async () => {
  const { env, db } = makeEnv()
  expectOk(await post(env, '/api/pm/agent/register', { sessionId: 's-1', roleId: 'rt/coder', projectId: PILOT }), 201)
  const task = await createTask(env, { title: 'Dashboard task', knowledgeRefs: ['node-kg-1'] })
  expectOk(await post(env, '/api/pm/knowledge-link', { entityType: 'task', entityId: task.task.id, nodeId: 'node-kg-1', relation: 'targets' }), 201)
  const claim = expectOk(await post(env, '/api/pm/claim', { projectId: PILOT, statement: 'Dashboard exposes structured aggregates.', claimType: 'objective', evidenceRefs: ['ref:1'] }), 201)
  expectOk(await post(env, '/api/pm/knowledge-link', { entityType: 'claim', entityId: claim.claim.id, nodeId: 'node-kg-2', relation: 'supports' }), 201)

  // Pending approvals: one task-scoped on the pilot, one global (task_id NULL), one on a legacy task.
  const insApproval = db.prepare("INSERT INTO approval_request (id, request_id, task_id, gate_result_id, scope, subject_digest, requested_by, required_outcome, status, created_at, expires_at) VALUES (?,?,?,NULL,?,?,?,?,'pending',?,NULL)")
  insApproval.run('ar-pilot', 'req-pilot', task.task.id, 'task', HEX, 'session-lead', 'approve', AT)
  insApproval.run('ar-global', 'req-global', null, 'E2', HEX, 'host-provisioning', 'approve', AT)
  db.prepare("INSERT INTO task (id, project_id, title, role, status, owner_session, revision, created_at, updated_at) VALUES ('T-legacy', ?, 'Legacy', 'rt/coder', 'assigned', 's-1', 1, ?, ?)").run(LEGACY, AT, AT)
  insApproval.run('ar-legacy', 'req-legacy', 'T-legacy', 'task', HEX, 'session-lead', 'return', AT)

  // Bootstrap.
  const bootstrap = expectOk(await get(env, `/api/pm/bootstrap?projectId=${PILOT}`))
  assert.equal(bootstrap.projectId, PILOT)
  assert.equal(bootstrap.activeProjectId, PILOT)
  assert.equal(bootstrap.activeProject.id, PILOT)
  assert.equal(bootstrap.activeProject.name, 'Race Team')
  assert.equal(bootstrap.pilotProjectId, PILOT)
  assert.equal(bootstrap.projects.length, 3)
  assert.equal(bootstrap.projects[0].id, PILOT, 'pilot project first')
  assert.equal(bootstrap.projects[0].isPilot, true)
  assert.equal(bootstrap.projects[0].isLegacy, false)
  const legacyRow = bootstrap.projects.find((project) => project.id === LEGACY)
  assert.equal(legacyRow.isLegacy, true)
  assert.equal(legacyRow.isPilot, false)
  assert.equal(legacyRow.counts.tasks, 1)
  assert.equal(legacyRow.taskCount, 1)
  assert.equal(legacyRow.openTaskCount, 1)
  assert.equal(bootstrap.legacyProjectCount, 2)
  assert.equal(bootstrap.focus.projectId, PILOT)
  assert.equal(bootstrap.focus.stage, 'coding')
  assert.deepEqual(bootstrap.watch, {
    available: true, enabled: true, mode: 'enforce', strictness: 'moderate', revision: 16,
    updatedAt: AT, updatedBy: 'rt/owner',
  })
  assert.equal(bootstrap.automation.enabled, true)
  assert.equal(bootstrap.automation.pilotProjectId, PILOT)
  assert.equal(bootstrap.automation.status, 'enabled')
  assert.equal(bootstrap.automation.sampleIntervalSeconds, 30)
  assert.equal(bootstrap.automation.autoDispatchSince, null)
  assert.equal(bootstrap.automation.autoDispatchPlanningSince, null)
  assert.deepEqual(bootstrap.roles.map((role) => role.id), ['rt/coder', 'rt/reviewer'])
  assert.deepEqual(bootstrap.definitions.stages, ['pre_research', 'research', 'pre_planning', 'planning', 'review', 'pre_coding', 'coding', 'publishing'])
  assert.equal(bootstrap.openAssignmentCount, 1)
  assert.equal(bootstrap.planningAssignments.length, 1)
  const assignment = bootstrap.planningAssignments[0]
  assert.equal(assignment.id, 'asg-advisor')
  assert.equal(assignment.roleId, 'rt/advisor')
  assert.equal(assignment.ownerSession, 'session-1e59')
  assert.equal(assignment.ownerStatus, 'unknown')
  assert.equal(assignment.status, 'assigned')
  assert.equal(assignment.goal, 'Advise on plan')
  assert.deepEqual(assignment.tasks, [{ id: 'step-1', title: 'Review' }])
  assert.deepEqual(assignment.acceptance, [{ criterion: 'plan reviewed', evidenceKind: 'artifact' }])
  assert.deepEqual(assignment.inputs, ['input:brief'])

  // Legacy project bootstrap is read-only (pilot flags still refer to the pilot project).
  const legacyBootstrap = expectOk(await get(env, `/api/pm/bootstrap?projectId=${LEGACY}`))
  assert.equal(legacyBootstrap.activeProjectId, LEGACY)
  assert.equal(legacyBootstrap.activeProject.id, LEGACY)
  assert.equal(legacyBootstrap.projects.find((project) => project.id === PILOT).isPilot, true)
  assert.equal(legacyBootstrap.projects.find((project) => project.id === LEGACY).isLegacy, true)
  expectError(await get(env, '/api/pm/bootstrap?projectId=missing'), 404, 'project_not_found')

  // Dashboard.
  const dashboard = expectOk(await get(env, `/api/pm/dashboard?projectId=${PILOT}&windowSeconds=3600`))
  assert.equal(dashboard.project.id, PILOT)
  assert.equal(dashboard.windowSeconds, 3600)
  assert.equal(dashboard.focus.activeGoalId, 'G-1')
  assert.equal(dashboard.goals.length, 1)
  assert.equal(dashboard.goals[0].id, 'G-1')
  assert.ok(dashboard.goals[0].targetAt)
  assert.equal(dashboard.goals[0].taskCounts.total, 1)
  assert.equal(dashboard.goals[0].taskCounts.assigned, 1)
  assert.equal(dashboard.goalCounts.total, 1)
  assert.equal(dashboard.tasks.length, 1)
  const dashTask = dashboard.tasks[0]
  assert.equal(dashTask.id, task.task.id)
  assert.equal(dashTask.ownerSession, 's-1')
  assert.equal(dashTask.ownerStatus, 'offline')
  assert.equal(dashTask.goalId, 'G-1')
  assert.equal(dashTask.role, 'rt/coder')
  assert.ok(dashTask.dueAt)
  assert.ok(dashTask.createdAt)
  assert.deepEqual(dashTask.acceptance, [{ criterion: 'SQL applies in memory', evidenceKind: 'test', verifier: 'node --test' }])
  assert.deepEqual(dashTask.knowledgeRefs, ['node-kg-1'])
  assert.equal(dashTask.createdAt, db.prepare('SELECT created_at FROM task WHERE id=?').get(task.task.id).created_at)
  assert.equal(dashboard.taskCounts.total, 1)
  assert.equal(dashboard.taskCounts.assigned, 1)
  assert.equal(dashboard.taskCounts.open, 1)
  assert.equal(dashboard.taskCounts.unassigned, 0)
  assert.equal(dashboard.taskCounts.validated, 0)
  assert.deepEqual(dashboard.evidenceCounts, { total: 0, verified: 0, unverified: 0, failed: 0 })
  assert.equal(dashboard.team.length, 1)
  assert.equal(dashboard.team[0].sessionId, 's-1')
  assert.equal(dashboard.team[0].effectiveStatus, 'offline')
  assert.equal(dashboard.teamCounts.total, 1)
  // 2 seeded policy approvals (task_id NULL, from 0031/0032) + ar-pilot + ar-global; ar-legacy is excluded.
  assert.equal(dashboard.approvals.pending, 4, 'pilot task-scoped + global; legacy task approval excluded')
  assert.deepEqual(dashboard.approvals.items.map((item) => item.id).sort(), ['apr-policy-2026-12-1', 'apr-policy-2026-12-2', 'ar-global', 'ar-pilot'])
  assert.equal(dashboard.approvals.items.find((item) => item.id === 'ar-global').taskId, null)
  assert.equal(dashboard.approvals.items.find((item) => item.id === 'ar-pilot').projectId, PILOT)
  assert.ok(dashboard.approvals.items.find((item) => item.id.startsWith('apr-policy-')).projectId === null)
  assert.equal(dashboard.claims.length, 1)
  assert.equal(dashboard.claimCounts.total, 1)
  assert.equal(dashboard.claimCounts.byType.objective, 1)
  assert.equal(dashboard.claims[0].evidenceCount, 1)
  assert.deepEqual(dashboard.claims[0].knowledgeRefs, ['node-kg-2'])
  assert.equal(dashboard.knowledge.available, true)
  assert.equal(dashboard.knowledge.links.length, 2)
  assert.equal(dashboard.knowledge.nodes.length, 2)
  assert.equal(dashboard.rewards.ledgerCount, 0)
  assert.equal(dashboard.rewards.design, null)
  assert.deepEqual(dashboard.rewards.byOutcome, { validated: 0, returned: 0, blocked: 0 })
  assert.equal(dashboard.automation.enabled, true)
  assert.equal(dashboard.automation.pendingNotifications, 0)
  assert.ok(dashboard.automation.lastEventSeq > 0)
  assert.equal(dashboard.watch.mode, 'enforce')
  assert.equal(dashboard.roles.length, 2)
  assert.equal(dashboard.planningAssignments.length, 1)
  assert.equal(dashboard.openAssignmentCount, 1)
  assert.equal(dashboard.velocity.setting.maxAgents, 8)
  assert.equal(dashboard.velocity.observed.averageAgents, null)
  assert.equal(dashboard.velocity.observed.sampleCount, 0)
  assert.equal(dashboard.timeline.overdue.goals, 0)
  assert.equal(dashboard.timeline.overdue.tasks, 0)
  assert.deepEqual(dashboard.timeline.tasks[0], { id: task.task.id, title: 'Dashboard task', dueAt: dashTask.dueAt, status: 'assigned', ownerSession: 's-1', overdue: false })

  // Overdue task: a dueAt in the past flips the derived overdue counters.
  const overdueTask = await createTask(env, { title: 'Overdue task', autoAssign: false, dueAt: new Date(Date.now() - 3600000).toISOString() })
  const overdueDash = expectOk(await get(env, `/api/pm/dashboard?projectId=${PILOT}`))
  assert.equal(overdueDash.taskCounts.overdue, 1)
  assert.equal(overdueDash.timeline.overdue.tasks, 1)
  assert.ok(overdueDash.timeline.tasks.some((entry) => entry.id === overdueTask.task.id && entry.overdue === true))
  assert.equal(overdueDash.taskCounts.unassigned, 1)
})

test('bootstrap/dashboard: watch posture unavailable is explicit; automation disabled state is read from board config', async () => {
  const { env, db } = makeEnv()
  db.prepare('DELETE FROM memory_settings').run()
  expectOk(await call(env, '/api/board/config', { method: 'PUT', body: { key: 'enabled', value: 0 } }).then(async (res) => ({ status: res.status, data: await res.json() })))
  const bootstrap = expectOk(await get(env, `/api/pm/bootstrap?projectId=${PILOT}`))
  assert.equal(bootstrap.watch.available, false)
  assert.equal(bootstrap.watch.enabled, null)
  assert.equal(bootstrap.watch.mode, null)
  assert.ok(bootstrap.watch.reason)
  assert.equal(bootstrap.automation.enabled, false)
  assert.equal(bootstrap.automation.status, 'disabled')
  const dashboard = expectOk(await get(env, `/api/pm/dashboard?projectId=${PILOT}`))
  assert.equal(dashboard.watch.available, false)
  assert.equal(dashboard.automation.status, 'disabled')
})

// Regression: Cloudflare D1's meta.changes counts rows changed by triggers. A task
// status UPDATE fires two board_event insert triggers, so D1 reports 3 changes for a
// successful transition (SQLite's local run() reports 1). The command handler must not
// treat that as a failed CAS; it must return 200 and write board_command.
test('board command accepts D1 trigger-inflated changes count and logs board_command', async () => {
  const { env, db } = makeEnv()
  db.prepare("UPDATE board_automation_config SET value_json='1' WHERE key='enabled'").run()
  db.prepare("UPDATE board_automation_config SET value_json='\"proj-race-team\"' WHERE key='pilot_project_id'").run()
  const d1 = env.FINDINGS_DB
  const origPrepare = d1.prepare.bind(d1)
  d1.prepare = (sql) => {
    const stmt = origPrepare(sql)
    return {
      bind: (...params) => {
        const bound = stmt.bind(...params)
        return {
          all: () => bound.all(),
          first: () => bound.first(),
          run: async () => {
            const result = await bound.run()
            if (/^\s*UPDATE\s+task\b/i.test(sql) && Number(result?.meta?.changes) === 1) {
              return { meta: { changes: 3 } }
            }
            return result
          },
        }
      },
    }
  }
  const created = await createTask(env, { ownerSession: 's-owner', autoAssign: false })
  const res = await post(env, '/api/board/command', {
    kind: 'transition', taskId: created.task.id, toStatus: 'in_progress', expectedRevision: 1,
    idempotencyKey: 'd1-trigger-changes-regression', actor: 'rt/lead', reason: 'regression test',
  })
  const data = expectOk(res, 200)
  assert.equal(data.to, 'in_progress')
  assert.equal(data.revision, 2)
  const command = db.prepare('SELECT idempotency_key, task_id FROM board_command WHERE idempotency_key = ?').get('d1-trigger-changes-regression')
  assert.ok(command, 'board_command row must be written when changes > 1')
  assert.equal(command.task_id, created.task.id)
})

// ---------------------------------------------------------------------------
// Task binding (repo authority): Host-only bind_task routes
// ---------------------------------------------------------------------------
test('task-binding: insert/rebind/release obey terminal, repo_binding, worktree, remote and identity invariants', async () => {
  const { env, db } = makeEnv()
  env.GITHUB_TOKEN = 'gh-test'
  db.prepare("INSERT INTO repo_binding (id, project_id, provider, repo, status, revision, created_at, updated_at) VALUES ('RB-1', ?, 'github', 'Glaude-Gode-Harness/AI-OS-Governance', 'active', 1, ?, ?)").run(PILOT, AT, AT)
  db.prepare("INSERT INTO task (id, project_id, title, status, revision, created_at, updated_at) VALUES ('T-BIND', ?, 'Bind me', 'assigned', 1, ?, ?)").run(PILOT, AT, AT)
  db.prepare("INSERT INTO worktree (id, repo_binding_id, path, branch, commit_sha, status, revision, created_at, updated_at) VALUES ('W-1', 'RB-1', '/repo-main', 'main', ?, 'active', 1, ?, ?)").run('a'.repeat(40), AT, AT)
  const originalFetch = globalThis.fetch
  const githubCalls = []
  globalThis.fetch = async (url) => {
    githubCalls.push(String(url))
    return new Response(JSON.stringify({ sha: 'a'.repeat(40) }), { status: 200, headers: { 'content-type': 'application/json' } })
  }
  try {
    const first = await post(env, '/api/pm/task-binding', { taskId: 'T-BIND', repo: 'Glaude-Gode-Harness/AI-OS-Governance', branch: 'main', commitSha: 'a'.repeat(40), sessionId: 's-1' })
    assert.equal(first.status, 201, first.text)
    assert.equal(first.data.inserted, true)
    assert.equal(first.data.binding.boundBy, 'host:s-1')
    assert.equal(first.data.binding.revision, 1)
    assert.equal(githubCalls.length, 1)
    assert.match(githubCalls[0], /^https:\/\/api\.github\.com\/repos\/Glaude-Gode-Harness\/AI-OS-Governance\/commits\/a{40}$/)

    const again = await post(env, '/api/pm/task-binding', { taskId: 'T-BIND', repo: 'Glaude-Gode-Harness/AI-OS-Governance', branch: 'main', commitSha: 'a'.repeat(40), sessionId: 's-1' })
    assert.equal(again.status, 200, again.text)
    assert.equal(again.data.inserted, false)
    assert.equal(githubCalls.length, 1)

    expectError(await post(env, '/api/pm/task-binding', { taskId: 'T-BIND', repo: 'Glaude-Gode-Harness/AI-OS-Governance', branch: 'main', commitSha: 'b'.repeat(40), sessionId: 's-1' }), 409, 'task_already_bound')

    const rebound = await post(env, '/api/pm/task-binding/rebind', { taskId: 'T-BIND', repo: 'Glaude-Gode-Harness/AI-OS-Governance', branch: 'main', commitSha: 'b'.repeat(40), sessionId: 's-2' })
    assert.equal(rebound.status, 200, rebound.text)
    assert.equal(rebound.data.rebound, true)
    assert.equal(rebound.data.binding.commitSha, 'b'.repeat(40))
    assert.equal(rebound.data.binding.revision, 2)
    assert.equal(githubCalls.length, 2)

    expectError(await post(env, '/api/pm/task-binding/rebind', { taskId: 'T-BIND', repo: 'Glaude-Gode-Harness/AI-OS-Governance', worktreeId: 'W-1', branch: 'other', commitSha: 'a'.repeat(40), sessionId: 's-3' }), 409, 'worktree_payload_mismatch')
    const viaWorktree = await post(env, '/api/pm/task-binding/rebind', { taskId: 'T-BIND', repo: 'Glaude-Gode-Harness/AI-OS-Governance', worktreeId: 'W-1', sessionId: 's-3' })
    assert.equal(viaWorktree.status, 200, viaWorktree.text)
    assert.equal(viaWorktree.data.binding.branch, 'main')
    assert.equal(viaWorktree.data.binding.commitSha, 'a'.repeat(40))
    assert.equal(viaWorktree.data.binding.worktreeId, 'W-1')
    assert.equal(viaWorktree.data.binding.revision, 3)
    assert.equal(githubCalls.length, 2)

    assert.equal(db.prepare("SELECT authority_class FROM v_repo_authority_task WHERE task_id = 'T-BIND'").get().authority_class, 'bound')
    const released = await post(env, '/api/pm/task-binding/release', { taskId: 'T-BIND', sessionId: 's-4' })
    assert.equal(released.status, 200, released.text)
    assert.equal(released.data.released, true)
    assert.equal(released.data.binding.revision, 4)
    const view = db.prepare("SELECT * FROM v_repo_authority_task WHERE task_id = 'T-BIND'").get()
    assert.equal(view.authority_class, 'released')
    assert.equal(view.released_at, released.data.binding.releasedAt)
    const div = db.prepare('SELECT * FROM v_repo_authority_divergence').get()
    assert.equal(Number(div.released_tasks), 1)
    assert.equal(Number(div.active_task_bindings), 0)
    assert.equal(Number(div.adoptable_tasks), 0)
    assert.equal(Number(db.prepare("SELECT COUNT(*) AS n FROM v_repo_authority_task WHERE authority_class = 'bound' AND released_at IS NOT NULL").get().n), 0)

    expectError(await post(env, '/api/pm/task-binding', { taskId: 'T-BIND', repo: 'Glaude-Gode-Harness/AI-OS-Governance', branch: 'main', commitSha: 'a'.repeat(40), sessionId: 's-1' }), 409, 'task_binding_released')
    expectError(await post(env, '/api/pm/task-binding/rebind', { taskId: 'T-BIND', repo: 'Glaude-Gode-Harness/AI-OS-Governance', branch: 'main', commitSha: 'b'.repeat(40), sessionId: 's-1' }), 409, 'task_binding_released')
  } finally {
    globalThis.fetch = originalFetch
  }
})

test('task-binding: refuses terminal tasks, missing active repo_binding, missing task and a missing GitHub token', async () => {
  const { env, db } = makeEnv()
  db.prepare("INSERT INTO task (id, project_id, title, status, revision, created_at, updated_at) VALUES ('T-DONE', ?, 'Done', 'cancelled', 1, ?, ?)").run(PILOT, AT, AT)
  db.prepare("INSERT INTO task (id, project_id, title, status, revision, created_at, updated_at) VALUES ('T-NOREPO', ?, 'No repo', 'assigned', 1, ?, ?)").run('proj-other', AT, AT)
  expectError(await post(env, '/api/pm/task-binding', { taskId: 'T-DONE', repo: 'Glaude-Gode-Harness/AI-OS-Governance', branch: 'main', commitSha: 'a'.repeat(40), sessionId: 's-1' }), 409, 'task_terminal')
  expectError(await post(env, '/api/pm/task-binding', { taskId: 'T-NOREPO', repo: 'Glaude-Gode-Harness/AI-OS-Governance', branch: 'main', commitSha: 'a'.repeat(40), sessionId: 's-1' }), 409, 'repo_binding_not_found')
  expectError(await post(env, '/api/pm/task-binding', { taskId: 'T-MISSING', repo: 'Glaude-Gode-Harness/AI-OS-Governance', branch: 'main', commitSha: 'a'.repeat(40), sessionId: 's-1' }), 404, 'task_not_found')
  db.prepare("INSERT INTO repo_binding (id, project_id, provider, repo, status, revision, created_at, updated_at) VALUES ('RB-2', ?, 'github', 'Glaude-Gode-Harness/AI-OS-Governance', 'active', 1, ?, ?)").run(PILOT, AT, AT)
  db.prepare("INSERT INTO task (id, project_id, title, status, revision, created_at, updated_at) VALUES ('T-NOTOKEN', ?, 'No token', 'assigned', 1, ?, ?)").run(PILOT, AT, AT)
  expectError(await post(env, '/api/pm/task-binding', { taskId: 'T-NOTOKEN', repo: 'Glaude-Gode-Harness/AI-OS-Governance', branch: 'main', commitSha: 'a'.repeat(40), sessionId: 's-1' }), 503, 'github_token_unavailable')
})
