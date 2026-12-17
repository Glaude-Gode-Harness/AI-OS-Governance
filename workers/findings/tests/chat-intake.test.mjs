import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import worker from '../src/index.mjs'

const ROOT = new URL('../../../db/', import.meta.url)
const MIG = new URL('../migrations/', import.meta.url)
const SQL = [
  readFileSync(new URL('0004_planning.sql', MIG), 'utf8'),
  readFileSync(new URL('0005_roles.sql', MIG), 'utf8'),
  readFileSync(new URL('0006_lead_model.sql', MIG), 'utf8'),
  readFileSync(new URL('0007_runbooks.sql', MIG), 'utf8'),
  readFileSync(new URL('0008_runbook_endpoints.sql', MIG), 'utf8'),
  readFileSync(new URL('0009_memory_settings.sql', MIG), 'utf8'),
  readFileSync(new URL('0025_work_record.sql', ROOT), 'utf8'),
  readFileSync(new URL('0027_board_automation.sql', ROOT), 'utf8'),
  readFileSync(new URL('0028_repo_authority.sql', ROOT), 'utf8'),
  readFileSync(new URL('0029_board_automation_activation.sql', ROOT), 'utf8'),
  readFileSync(new URL('0031_approval_routing.sql', ROOT), 'utf8'),
  readFileSync(new URL('0032_approval_routing_plan_delegation.sql', ROOT), 'utf8'),
  readFileSync(new URL('0033_pm_control_plane.sql', ROOT), 'utf8'),
]
const FINDINGS = 'findings-test'
const HOST = 'host-test'
const OWNER = { 'x-owner-approval': 'rt/owner' }
const AT = '2026-12-17T00:00:00.000Z'
const HEX = 'a'.repeat(64)
const PILOT = 'proj-race-team'
const LEGACY = 'P-legacy-1'
const SELF = 'session-self-1'
const LEAD_ROLE = 'rt/lead'
const LEAD_ROLE_NAME = 'Lead — Orchestrator'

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

function seedBase(db) {
  db.prepare('INSERT INTO project (id, name, slug, owner, status, revision, created_at, updated_at) VALUES (?,?,?,?,?,1,?,?)').run(PILOT, 'Race Team', 'race-team', 'rt/owner', 'active', AT, AT)
  db.prepare('INSERT INTO project (id, name, slug, owner, status, revision, created_at, updated_at) VALUES (?,?,?,?,?,1,?,?)').run(LEGACY, 'Legacy Project', 'legacy-project', 'rt/owner', 'archived', AT, AT)
  const insRole = db.prepare('INSERT INTO roles (id, name, version, status, purpose, created_at, updated_at) VALUES (?,?,?,?,?,?,?)')
  insRole.run(LEAD_ROLE, LEAD_ROLE_NAME, '2026-12', 'active', 'Lead', AT, AT)
  insRole.run('rt/researcher', 'Researcher', '2026-12', 'active', 'Research', AT, AT)
  insRole.run('rt/design-layout', 'Design & Layout Agent', '2026-12', 'active', 'Design', AT, AT)
  const insComponent = db.prepare('INSERT INTO role_components (id, role_id, role_version, component_type, key, value, required, ordinal, active, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)')
  let n = 0
  for (const roleId of [LEAD_ROLE, 'rt/researcher']) {
    for (const key of ['focus', 'project-time', 'fail-hard-fast', 'fallback']) {
      insComponent.run(`rc-${roleId.replace('/', '-')}-${key}`, roleId, '2026-12', 'value', key, `value-${key}`, 1, n, 1, AT, AT)
      n += 1
    }
  }
  const insRunbook = db.prepare('INSERT INTO runbooks (id, name, version, revision, role_id, role_version, status, purpose, readme, created_at, updated_at) VALUES (?,?,?,1,?,?,?,?,?,?,?)')
  insRunbook.run('rb/delivery-lap', 'Delivery lap', '2026-12', LEAD_ROLE, '2026-12', 'active', 'Deliver a lap', '# Delivery lap', AT, AT)
  insRunbook.run('rb/research-lap', 'Research lap', '2026-12', 'rt/researcher', '2026-12', 'active', 'Research a question', '# Research lap', AT, AT)
  insRunbook.run('rb/design-review', 'Design review', '2026-12', 'rt/design-layout', '2026-12', 'active', 'Review a design', '# Design review', AT, AT)
  insRunbook.run('rb/probe', 'Probe', '2026-12', 'rt/researcher', '2026-12', 'retired', 'Retired probe', '# Probe', AT, AT)
  db.prepare("INSERT INTO memory_settings (scope, project_id, values_json, revision, updated_at, updated_by) VALUES ('global','race-team',?,16,?,'rt/owner')").run(JSON.stringify({ schema: 'memory_settings@1', watchdog: { enabled: true, mode: 'enforce', strictness: 'moderate' } }), AT)
}

function seedFocus(db) {
  db.prepare("INSERT INTO project_focus (project_id, objective, stage, active_goal_id, success_criteria_json, knowledge_refs_json, set_by, set_at, revision) VALUES (?, 'Ship the governed PM control plane', 'build', NULL, '[]', '[]', 'rt/owner', ?, 1)").run(PILOT, AT)
}

function makeEnv({ withFocus = true, seats = [] } = {}) {
  const db = new DatabaseSync(':memory:')
  db.exec('PRAGMA foreign_keys = ON;')
  for (const sql of SQL) db.exec(sql)
  seedBase(db)
  if (withFocus) seedFocus(db)
  for (const seat of seats) insertSeat(db, seat)
  const env = { FINDINGS_TOKEN: FINDINGS, HOST_TOKEN: HOST, FINDINGS_DB: makeD1(db) }
  return { env, db }
}

let seatCounter = 0
function insertSeat(db, { sessionId, roleId = LEAD_ROLE, projectId = PILOT, controlState = 'active', observedStatus = 'idle', lastSeenAt = AT } = {}) {
  seatCounter += 1
  const sid = sessionId ?? `session-seat-${seatCounter}`
  db.prepare('INSERT INTO agent_session (session_id, agent_id, role_id, project_id, task_id, control_state, observed_status, paused_at, pause_reason, paused_by, last_seen_at, current_task_id, updated_at, updated_by, revision, metadata_json) VALUES (?,?,?,?,NULL,?,?,?,?,?,?,NULL,?,?,1,?)')
    .run(sid, null, roleId, projectId, controlState, observedStatus, controlState === 'paused' ? AT : null, controlState === 'paused' ? 'test' : null, controlState === 'paused' ? 'test' : null, lastSeenAt, AT, 'test', '{}')
  return sid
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

const DEFAULT_REQUEST = 'Build a chat-to-board intake path so a work request creates a Project Board task and a Project Lab runbook assignment.'
const DEFAULT_ACCEPTANCE = ['Goal and task exist and are linked', 'Runbook assignment is created for the intake role', 'Updates are recorded with a runbook artifact']

function intakeBody(over = {}) {
  return {
    request: DEFAULT_REQUEST,
    title: 'Chat→board intake verification',
    acceptance: DEFAULT_ACCEPTANCE,
    assignTo: 'self',
    sessionId: SELF,
    source: 'chat',
    ...over,
  }
}

async function intake(env, over = {}, options = {}) {
  return post(env, '/api/pm/intake', intakeBody(over), options)
}

async function mcpTool(env, name, args, options = {}) {
  const res = await post(env, '/mcp', {
    jsonrpc: '2.0',
    id: 1,
    method: 'tools/call',
    params: { name, arguments: args },
  }, options)
  const body = res.data
  return { status: res.status, rpc: body, result: body?.result, structured: body?.result?.structuredContent, isError: body?.result?.isError }
}

function sha256(text) {
  return createHash('sha256').update(text, 'utf8').digest('hex')
}

/** Acceptance-subject digest recomputed from D1 rows (same rule as pm-api acceptanceSubjectDigest). */
function acceptanceDigestFor(db, taskId) {
  const rows = db.prepare('SELECT id, kind, path, digest FROM evidence WHERE task_id=? ORDER BY id').all(taskId)
  assert.ok(rows.length > 0, `evidence required for acceptance subject (${taskId})`)
  return sha256(JSON.stringify(['race-team-acceptance@1', taskId, rows.map((row) => [row.id, row.kind, row.path ?? null, row.digest])]))
}

/**
 * Record a task-scope approval request bound to the task's acceptance-subject digest,
 * then record the owner decision through the owner-only path. Returns the bound ref.
 */
async function ownerAcceptTask(env, db, taskId, { decisionId, requestId, approvalId, subjectDigest } = {}) {
  const digest = subjectDigest ?? acceptanceDigestFor(db, taskId)
  const reqId = requestId ?? `req-${taskId}`
  const apprId = approvalId ?? `ar-${taskId}`
  const decId = decisionId ?? `dec-${taskId}`
  expectOk(await post(env, '/api/board/approval-request', {
    id: apprId, requestId: reqId, taskId, scope: 'task', subjectDigest: digest, requestedBy: 'lead', requiredOutcome: 'approve',
  }), 201)
  expectOk(await post(env, '/api/board/approval-decision', {
    approvalRequestId: apprId, decisionId: decId, outcome: 'approve', rationale: 'Owner accepts the task result.',
  }, { headers: OWNER }), 200)
  return { decisionId: decId, subjectDigest: digest, approvalRequestId: apprId, requestId: reqId }
}

// ---------------------------------------------------------------------------
// Intake: create goal + task + assignment
// ---------------------------------------------------------------------------
test('intake: self owner (not a roster seat) creates active goal, structured task and runbook assignment with linkage', async () => {
  const { env, db } = makeEnv()
  const res = await intake(env)
  const data = expectOk(res, 201)

  assert.equal(data.created, true)
  assert.equal(data.projectId, PILOT)
  assert.equal(data.chatRef, 'chat:chat:T-1')
  assert.deepEqual(data.runbook, { id: 'rb/delivery-lap', name: 'Delivery lap', version: '2026-12' })

  // Goal: active, title from title (goalTitle absent), description=request, targetAt=dueAt, criteria derived from acceptance.
  assert.deepEqual({ id: data.goal.id, title: data.goal.title, status: data.goal.status }, { id: 'G-1', title: 'Chat→board intake verification', status: 'active' })
  const goalRow = db.prepare("SELECT * FROM goal WHERE id='G-1'").get()
  assert.equal(goalRow.project_id, PILOT)
  assert.equal(goalRow.status, 'active')
  assert.equal(goalRow.description, DEFAULT_REQUEST)
  assert.equal(goalRow.target_at, data.task.dueAt)
  assert.ok(goalRow.started_at)
  assert.deepEqual(JSON.parse(goalRow.success_criteria_json), [
    { criterion: DEFAULT_ACCEPTANCE[0], evidenceKind: 'chat-intake' },
    { criterion: DEFAULT_ACCEPTANCE[1], evidenceKind: 'chat-intake' },
    { criterion: DEFAULT_ACCEPTANCE[2], evidenceKind: 'chat-intake' },
  ])

  // Task: structured fields; owner = self session (no roster seat); role = roles.name; roleId = runbook role.
  assert.equal(data.task.id, 'T-1')
  assert.equal(data.task.title, 'Chat→board intake verification')
  assert.equal(data.task.status, 'assigned')
  assert.equal(data.task.revision, 1)
  assert.equal(data.task.ownerSession, SELF)
  assert.equal(data.task.role, LEAD_ROLE_NAME)
  assert.equal(data.task.roleId, LEAD_ROLE)
  assert.equal(data.task.goalId, 'G-1')
  // dueAt defaults to now+8h (allow a small window for request time).
  const dueDelta = Date.parse(data.task.dueAt) - Date.now()
  assert.ok(dueDelta > 8 * 3600 * 1000 - 15000 && dueDelta <= 8 * 3600 * 1000 + 2000, `dueAt ~ now+8h, delta=${dueDelta}`)

  const taskRow = db.prepare("SELECT * FROM task WHERE id='T-1'").get()
  assert.equal(taskRow.project_id, PILOT)
  assert.equal(taskRow.goal_id, 'G-1')
  assert.equal(taskRow.status, 'assigned')
  assert.equal(taskRow.owner_session, SELF)
  assert.equal(taskRow.role, LEAD_ROLE_NAME)
  assert.equal(taskRow.role_id, LEAD_ROLE)
  assert.equal(taskRow.role_version, '2026-12')
  assert.equal(taskRow.goal_text, DEFAULT_REQUEST)
  assert.equal(taskRow.due_at, data.task.dueAt)
  assert.equal(taskRow.acceptance, null, 'legacy acceptance TEXT is not used')
  assert.deepEqual(JSON.parse(taskRow.acceptance_json), [
    { criterion: DEFAULT_ACCEPTANCE[0], evidenceKind: 'chat-intake' },
    { criterion: DEFAULT_ACCEPTANCE[1], evidenceKind: 'chat-intake' },
    { criterion: DEFAULT_ACCEPTANCE[2], evidenceKind: 'chat-intake' },
  ])
  assert.deepEqual(JSON.parse(taskRow.knowledge_refs_json), [])
  assert.match(taskRow.brief, /runbook: rb\/delivery-lap@2026-12/)
  assert.match(taskRow.brief, /source: chat/)
  assert.match(taskRow.brief, /assignment: self/)
  assert.match(taskRow.brief, /chatRef: chat:chat:T-1/)
  const createdEvent = db.prepare("SELECT * FROM board_event WHERE entity_type='task' AND entity_id='T-1' AND event_type='created'").get()
  assert.ok(createdEvent, 'task created board event emitted by 0027 trigger')

  // Owner: self, not a roster seat.
  assert.equal(data.owner.kind, 'self')
  assert.equal(data.owner.sessionId, SELF)
  assert.equal(data.owner.seat, null)

  // Assignment: Project Lab planning row linked to the task, runbook, source and idempotency token.
  assert.equal(data.assignment.role, 'lead')
  assert.equal(data.assignment.roleId, LEAD_ROLE)
  assert.equal(data.assignment.runbookId, 'rb/delivery-lap')
  assert.equal(data.assignment.runbookVersion, '2026-12')
  assert.equal(data.assignment.runbookName, 'Delivery lap')
  assert.equal(data.assignment.ownerSession, SELF)
  assert.equal(data.assignment.status, 'assigned')
  assert.match(data.assignment.id, /^asg_/)
  const assignmentRow = db.prepare('SELECT * FROM planning_assignments WHERE id = ?').get(data.assignment.id)
  assert.equal(assignmentRow.role, 'lead')
  assert.equal(assignmentRow.role_id, LEAD_ROLE)
  assert.equal(assignmentRow.role_version, '2026-12')
  assert.equal(assignmentRow.title, 'Chat→board intake verification')
  assert.equal(assignmentRow.brief, DEFAULT_REQUEST)
  assert.equal(assignmentRow.goal, 'Chat→board intake verification')
  assert.deepEqual(JSON.parse(assignmentRow.tasks), ['T-1'])
  assert.deepEqual(JSON.parse(assignmentRow.inputs), ['pm-task:T-1', 'runbook:rb/delivery-lap@2026-12', 'chat-source:chat'])
  assert.equal(assignmentRow.owner_session, SELF)
  assert.equal(assignmentRow.status, 'assigned')
  assert.equal(assignmentRow.submitted_at, null)
  assert.deepEqual(JSON.parse(assignmentRow.acceptance), [
    { criterion: DEFAULT_ACCEPTANCE[0], evidenceKind: 'chat-intake' },
    { criterion: DEFAULT_ACCEPTANCE[1], evidenceKind: 'chat-intake' },
    { criterion: DEFAULT_ACCEPTANCE[2], evidenceKind: 'chat-intake' },
  ])
  assert.ok(Array.isArray(data.next) && data.next.length >= 3)

  // task-detail reads the same linkage back.
  const detail = expectOk(await get(env, '/api/pm/task-detail?taskId=T-1'))
  assert.equal(detail.task.id, 'T-1')
  assert.equal(detail.task.ownerSession, SELF)
  assert.equal(detail.task.ownerStatus, 'unknown', 'self owner is not a registered seat')
  assert.equal(detail.goal.id, 'G-1')
  assert.equal(detail.assignment.id, data.assignment.id)
  assert.equal(detail.assignments.length, 1)
  assert.equal(detail.assignments[0].runbookId, 'rb/delivery-lap')
  assert.equal(detail.assignments[0].runbookName, 'Delivery lap')
  assert.equal(detail.assignments[0].chatSource, 'chat')
  assert.equal(detail.assignments[0].chatRef, 'chat:chat:T-1')
  assert.deepEqual(detail.artifacts, [])
  assert.deepEqual(detail.evidence, [])
  assert.equal(detail.events[0].eventType, 'created')
  assert.equal(detail.events[0].revisionAfter, 1)
})

test('intake: idempotent replay (200 created:false, no duplicates) and attaching to an existing goal', async () => {
  const { env, db } = makeEnv()
  const first = expectOk(await intake(env, { idempotencyKey: 'idem-1' }), 201)
  assert.equal(first.created, true)

  // Replay with the same key and a different title/request returns the stored record, creates nothing.
  const replay = await intake(env, { idempotencyKey: 'idem-1', title: 'Different title', request: 'Different request text' })
  const replayData = expectOk(replay, 200)
  assert.equal(replayData.created, false)
  assert.equal(replayData.goal.id, first.goal.id)
  assert.equal(replayData.task.id, first.task.id)
  assert.equal(replayData.assignment.id, first.assignment.id)
  assert.equal(replayData.chatRef, first.chatRef)
  assert.equal(replayData.owner.kind, 'self')
  assert.equal(replayData.owner.sessionId, SELF)
  assert.equal(replayData.runbook.name, 'Delivery lap')
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM goal').get().n, 1)
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM task').get().n, 1)
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM planning_assignments').get().n, 1)
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM board_event WHERE entity_type='task' AND entity_id='T-1' AND event_type='created'").get().n, 1)

  // A different key creates a second goal/task/assignment.
  const second = expectOk(await intake(env, { idempotencyKey: 'idem-2', title: 'Second request' }), 201)
  assert.equal(second.created, true)
  assert.equal(second.goal.id, 'G-2')
  assert.equal(second.task.id, 'T-2')
  assert.notEqual(second.assignment.id, first.assignment.id)

  // Attaching to an existing goal (goalId) creates no new goal and keeps the goal's title.
  const attached = expectOk(await intake(env, { goalId: 'G-1', title: 'Follow-up task', idempotencyKey: 'idem-3' }), 201)
  assert.equal(attached.goal.id, 'G-1')
  assert.equal(attached.goal.title, 'Chat→board intake verification')
  assert.equal(attached.task.goalId, 'G-1')
  assert.equal(attached.task.id, 'T-3')
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM goal').get().n, 2)
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM task WHERE goal_id=?').get('G-1').n, 2)
  const attachedAssignment = db.prepare('SELECT * FROM planning_assignments WHERE id = ?').get(attached.assignment.id)
  assert.equal(attachedAssignment.goal, 'Chat→board intake verification')
  assert.deepEqual(JSON.parse(attachedAssignment.tasks), ['T-3'])
  // Replay of the attached intake also works.
  const attachedReplay = expectOk(await intake(env, { goalId: 'G-1', idempotencyKey: 'idem-3' }), 200)
  assert.equal(attachedReplay.created, false)
  assert.equal(attachedReplay.task.id, 'T-3')

  // Unknown / mismatched goal.
  expectError(await intake(env, { goalId: 'G-missing' }), 404, 'goal_not_found')
  db.prepare("INSERT INTO goal (id, project_id, title, status, revision, created_at, updated_at) VALUES ('G-legacy', ?, 'Legacy goal', 'active', 1, ?, ?)").run(LEGACY, AT, AT)
  expectError(await intake(env, { goalId: 'G-legacy' }), 409, 'goal_project_mismatch')
})

// ---------------------------------------------------------------------------
// Owner selection: role-seat vs self
// ---------------------------------------------------------------------------
test('intake role-seat: picks idle active seat for the runbook role, skips paused/offline; 409 no_seat_for_role without creating rows', async () => {
  const { env, db } = makeEnv({
    seats: [
      { sessionId: 's-lead-offline', roleId: LEAD_ROLE, observedStatus: 'offline', lastSeenAt: '2026-12-16T20:00:00.000Z' },
      { sessionId: 's-lead-paused', roleId: LEAD_ROLE, observedStatus: 'idle', controlState: 'paused' },
      { sessionId: 's-lead-idle', roleId: LEAD_ROLE, observedStatus: 'idle', lastSeenAt: '2026-12-16T21:00:00.000Z' },
      { sessionId: 's-researcher-idle', roleId: 'rt/researcher', observedStatus: 'idle' },
    ],
  })
  const lead = expectOk(await post(env, '/api/pm/intake', { request: DEFAULT_REQUEST, title: 'Role-seat lead task', assignTo: 'role-seat', source: 'chat' }), 201)
  assert.equal(lead.owner.kind, 'role-seat')
  assert.equal(lead.owner.sessionId, 's-lead-idle')
  assert.equal(lead.owner.seat.sessionId, 's-lead-idle')
  assert.equal(lead.owner.seat.effectiveStatus, 'idle')
  assert.equal(lead.task.ownerSession, 's-lead-idle')
  assert.equal(lead.assignment.ownerSession, 's-lead-idle')
  assert.equal(lead.assignment.role, 'lead')
  // role-seat does not require sessionId in the request.
  const researcher = expectOk(await post(env, '/api/pm/intake', { request: 'Research the intake policy', title: 'Research task', runbookId: 'rb/research-lap', assignTo: 'role-seat' }), 201)
  assert.equal(researcher.owner.sessionId, 's-researcher-idle')
  assert.equal(researcher.owner.seat.sessionId, 's-researcher-idle')
  assert.equal(researcher.task.role, 'Researcher')
  assert.equal(researcher.task.roleId, 'rt/researcher')
  assert.equal(researcher.assignment.role, 'researcher')
  assert.equal(researcher.runbook.id, 'rb/research-lap')
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM goal').get().n, 2)
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM task').get().n, 2)

  // No active seat for the role -> 409 and no orphan goal/task/assignment rows (paused seat is not active).
  const empty = makeEnv({ seats: [{ sessionId: 's-lead-paused', roleId: LEAD_ROLE, observedStatus: 'idle', controlState: 'paused' }] })
  const refused = expectError(await post(empty.env, '/api/pm/intake', { request: DEFAULT_REQUEST, title: 'No seat', assignTo: 'role-seat' }), 409, 'no_seat_for_role')
  assert.equal(refused.roleId, LEAD_ROLE)
  assert.equal(refused.projectId, PILOT)
  assert.equal(empty.db.prepare('SELECT COUNT(*) AS n FROM goal').get().n, 0)
  assert.equal(empty.db.prepare('SELECT COUNT(*) AS n FROM task').get().n, 0)
  assert.equal(empty.db.prepare('SELECT COUNT(*) AS n FROM planning_assignments').get().n, 0)
})

// ---------------------------------------------------------------------------
// Intake validation + runbook rules
// ---------------------------------------------------------------------------
test('intake validation: strict fields, runbook rules, pilot-only, focus required; failures create nothing', async () => {
  const { env, db } = makeEnv()
  const base = { request: DEFAULT_REQUEST, sessionId: SELF }

  let bad = expectError(await post(env, '/api/pm/intake', {}), 400, 'validation_failed')
  assert.ok(bad.errors.some((m) => m.includes('request')))
  bad = expectError(await post(env, '/api/pm/intake', { ...base, request: '' }), 400, 'validation_failed')
  bad = expectError(await post(env, '/api/pm/intake', { ...base, request: 'x'.repeat(4001) }), 400, 'validation_failed')
  bad = expectError(await post(env, '/api/pm/intake', { ...base, title: 't'.repeat(201) }), 400, 'validation_failed')
  bad = expectError(await post(env, '/api/pm/intake', { ...base, title: 'line one\nline two' }), 400, 'validation_failed')
  bad = expectError(await post(env, '/api/pm/intake', { ...base, goalTitle: 'g'.repeat(201) }), 400, 'validation_failed')
  bad = expectError(await post(env, '/api/pm/intake', { ...base, source: 'email' }), 400, 'validation_failed')
  bad = expectError(await post(env, '/api/pm/intake', { ...base, assignTo: 'someone' }), 400, 'validation_failed')
  bad = expectError(await post(env, '/api/pm/intake', { request: DEFAULT_REQUEST, assignTo: 'self' }), 400, 'validation_failed')
  bad = expectError(await post(env, '/api/pm/intake', { ...base, acceptance: [] }), 400, 'validation_failed')
  bad = expectError(await post(env, '/api/pm/intake', { ...base, acceptance: ['a'.repeat(301)] }), 400, 'validation_failed')
  bad = expectError(await post(env, '/api/pm/intake', { ...base, acceptance: Array.from({ length: 21 }, (_, i) => `criterion ${i}`) }), 400, 'validation_failed')
  bad = expectError(await post(env, '/api/pm/intake', { ...base, acceptance: [{ criterion: 'ok', evidenceKind: 'test', extra: 'x' }] }), 400, 'validation_failed')
  bad = expectError(await post(env, '/api/pm/intake', { ...base, acceptance: [42] }), 400, 'validation_failed')
  bad = expectError(await post(env, '/api/pm/intake', { ...base, body_md: 'prose' }), 400, 'validation_failed')
  assert.ok(bad.errors.some((m) => m.includes('unknown field: body_md')))
  bad = expectError(await post(env, '/api/pm/intake', { ...base, dueAt: 'tomorrow' }), 400, 'validation_failed')
  bad = expectError(await post(env, '/api/pm/intake', { ...base, dueAt: '2026-12-18' }), 400, 'validation_failed')
  bad = expectError(await post(env, '/api/pm/intake', { ...base, sessionId: 's'.repeat(121) }), 400, 'validation_failed')

  expectError(await post(env, '/api/pm/intake', { ...base, projectId: 'proj-missing' }), 404, 'project_not_found')
  expectError(await post(env, '/api/pm/intake', { ...base, projectId: LEGACY }), 409, 'pilot_project_only')
  expectError(await post(env, '/api/pm/intake', { ...base, runbookId: 'rb/missing' }), 404, 'runbook_not_found')
  const inactive = expectError(await post(env, '/api/pm/intake', { ...base, runbookId: 'rb/probe' }), 409, 'runbook_inactive')
  assert.equal(inactive.runbookId, 'rb/probe')
  const notAllowed = expectError(await post(env, '/api/pm/intake', { ...base, runbookId: 'rb/design-review' }), 409, 'runbook_not_allowed')
  assert.equal(notAllowed.roleId, 'rt/design-layout')
  assert.deepEqual(notAllowed.allowedRoles, ['lead', 'researcher'])
  expectError(await post(env, '/api/pm/intake', intakeBody(), { host: null }), 403, 'host_token_required')
  const noBearer = await post(env, '/api/pm/intake', intakeBody(), { bearer: null })
  assert.equal(noBearer.status, 401)
  assert.equal(noBearer.data.error, 'unauthorized')

  // Focus is required on the project before an intake can create a task.
  const noFocus = makeEnv({ withFocus: false })
  const focusErr = expectError(await post(noFocus.env, '/api/pm/intake', intakeBody()), 409, 'focus_required')
  assert.equal(focusErr.projectId, PILOT)
  assert.equal(noFocus.db.prepare('SELECT COUNT(*) AS n FROM goal').get().n, 0)
  assert.equal(noFocus.db.prepare('SELECT COUNT(*) AS n FROM task').get().n, 0)
  assert.equal(noFocus.db.prepare('SELECT COUNT(*) AS n FROM planning_assignments').get().n, 0)

  // None of the failed intakes created any row.
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM goal').get().n, 0)
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM task').get().n, 0)
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM planning_assignments').get().n, 0)
})

// ---------------------------------------------------------------------------
// Long request + structured acceptance + goalTitle/source/dueAt/defaults
// ---------------------------------------------------------------------------
test('intake: 4000-char request preserved in goal.description/task.goal_text, structured acceptance objects, goalTitle + dueAt + source', async () => {
  const { env, db } = makeEnv()
  const longRequest = 'R'.repeat(4000)
  const dueAt = '2026-12-18T12:00:00.000Z'
  const res = expectOk(await intake(env, {
    request: longRequest,
    title: undefined,
    goalTitle: 'Chat → Project Board intake and runbook assignment',
    acceptance: [{ criterion: 'Schema + API exist', evidenceKind: 'test', verifier: 'node --test' }, { criterion: 'Live roundtrip recorded', evidenceKind: 'artifact' }],
    dueAt,
    source: 'developer-lab',
    runbookId: 'rb/research-lap',
    sessionId: 'session-dev-1',
    idempotencyKey: 'dev-1',
  }), 201)

  assert.equal(res.goal.title, 'Chat → Project Board intake and runbook assignment')
  assert.equal(res.task.title, 'Chat → Project Board intake and runbook assignment')
  assert.equal(res.task.role, 'Researcher')
  assert.equal(res.task.roleId, 'rt/researcher')
  assert.equal(res.task.dueAt, dueAt)
  assert.equal(res.task.ownerSession, 'session-dev-1')
  assert.equal(res.assignment.role, 'researcher')
  assert.equal(res.assignment.runbookId, 'rb/research-lap')
  assert.equal(res.assignment.runbookName, 'Research lap')
  assert.equal(res.owner.kind, 'self')
  assert.equal(res.owner.seat, null)
  assert.equal(res.chatRef, `chat:developer-lab:${res.task.id}`)

  const goalRow = db.prepare('SELECT * FROM goal WHERE id=?').get(res.goal.id)
  assert.equal(goalRow.description, longRequest, 'full 4000-char request preserved in goal.description')
  assert.equal(goalRow.target_at, dueAt)
  assert.deepEqual(JSON.parse(goalRow.success_criteria_json), [
    { criterion: 'Schema + API exist', evidenceKind: 'test' },
    { criterion: 'Live roundtrip recorded', evidenceKind: 'artifact' },
  ])
  const taskRow = db.prepare('SELECT * FROM task WHERE id=?').get(res.task.id)
  assert.equal(taskRow.goal_text, longRequest, 'full 4000-char request preserved in task.goal_text')
  assert.equal(taskRow.role_id, 'rt/researcher')
  assert.equal(taskRow.role_version, '2026-12')
  assert.deepEqual(JSON.parse(taskRow.acceptance_json), [
    { criterion: 'Schema + API exist', evidenceKind: 'test', verifier: 'node --test' },
    { criterion: 'Live roundtrip recorded', evidenceKind: 'artifact' },
  ])
  assert.match(taskRow.brief, /runbook: rb\/research-lap@2026-12/)
  assert.match(taskRow.brief, /source: developer-lab/)
  assert.match(taskRow.brief, /assignment: self/)
  assert.match(taskRow.brief, new RegExp(`chatRef: chat:developer-lab:${res.task.id}`))

  const assignmentRow = db.prepare('SELECT * FROM planning_assignments WHERE id=?').get(res.assignment.id)
  assert.equal(assignmentRow.role, 'researcher')
  assert.equal(assignmentRow.role_id, 'rt/researcher')
  assert.equal(assignmentRow.goal, 'Chat → Project Board intake and runbook assignment')
  assert.equal(assignmentRow.brief, longRequest)
  assert.deepEqual(JSON.parse(assignmentRow.inputs), [
    `pm-task:${res.task.id}`, 'runbook:rb/research-lap@2026-12', 'chat-source:developer-lab', 'chat-idem:dev-1',
  ])
  assert.deepEqual(JSON.parse(assignmentRow.acceptance), [
    { criterion: 'Schema + API exist', evidenceKind: 'test', verifier: 'node --test' },
    { criterion: 'Live roundtrip recorded', evidenceKind: 'artifact' },
  ])

  // Default acceptance: one criterion derived from the request; default title derived from request.
  const shortReq = 'Short default acceptance request'
  const second = expectOk(await intake(env, { request: shortReq, title: undefined, acceptance: undefined, idempotencyKey: 'dev-2' }), 201)
  assert.equal(second.task.title, shortReq)
  assert.equal(second.goal.title, shortReq)
  const secondTask = db.prepare('SELECT * FROM task WHERE id=?').get(second.task.id)
  assert.deepEqual(JSON.parse(secondTask.acceptance_json), [{ criterion: shortReq, evidenceKind: 'chat-intake' }])
  const secondGoal = db.prepare('SELECT * FROM goal WHERE id=?').get(second.goal.id)
  assert.deepEqual(JSON.parse(secondGoal.success_criteria_json), [{ criterion: shortReq, evidenceKind: 'chat-intake' }])

  // Default runbook is rb/delivery-lap and default source is chat.
  const third = expectOk(await post(env, '/api/pm/intake', { request: 'Defaults check', assignTo: 'self', sessionId: SELF, idempotencyKey: 'dev-3' }), 201)
  assert.equal(third.runbook.id, 'rb/delivery-lap')
  assert.equal(third.chatRef, `chat:chat:${third.task.id}`)
  assert.equal(third.assignment.role, 'lead')
  const thirdTask = db.prepare('SELECT * FROM task WHERE id=?').get(third.task.id)
  assert.match(thirdTask.brief, /runbook: rb\/delivery-lap@2026-12/)
  assert.match(thirdTask.brief, /source: chat/)
})

// ---------------------------------------------------------------------------
// chat-update: statuses, notes, questions, ownership
// ---------------------------------------------------------------------------
test('chat-update: status transition and status/question notes on the intake assignment; ownership and assignment checks', async () => {
  const { env, db } = makeEnv()
  const created = expectOk(await intake(env), 201)
  const taskId = created.task.id
  const assignmentId = created.assignment.id

  // assigned -> in_progress (no note needed).
  const started = expectOk(await post(env, '/api/pm/chat-update', { taskId, toStatus: 'in_progress', expectedRevision: 1, idempotencyKey: 'start-1' }))
  assert.equal(started.fromStatus, 'assigned')
  assert.equal(started.toStatus, 'in_progress')
  assert.equal(started.transitioned, true)
  assert.equal(started.artifact, null)
  assert.equal(started.evidence, null)
  assert.equal(started.task.status, 'in_progress')
  assert.equal(started.task.revision, 2)
  const inProgressEvents = db.prepare("SELECT * FROM board_event WHERE entity_type='task' AND entity_id=? AND event_type='p2_status' ORDER BY seq").all(taskId)
  assert.equal(inProgressEvents.length, 1)
  assert.equal(JSON.parse(inProgressEvents[0].after_json).status, 'in_progress')

  // Status note (no transition): lead_log artifact on the assignment.
  const note = 'Implementation is under way; endpoints and MCP tools are in test.'
  const statusNote = expectOk(await post(env, '/api/pm/chat-update', { taskId, sessionId: SELF, kind: 'status', note, idempotencyKey: 'note-1' }))
  assert.equal(statusNote.transitioned, false)
  assert.equal(statusNote.fromStatus, 'in_progress')
  assert.equal(statusNote.toStatus, 'in_progress')
  assert.equal(statusNote.evidence, null)
  assert.ok(statusNote.artifact)
  assert.equal(statusNote.artifact.kind, 'lead_log')
  assert.equal(statusNote.artifact.assignmentId, assignmentId)
  assert.equal(statusNote.artifact.authorSession, SELF)
  assert.equal(statusNote.artifact.title, 'Chat status update: Chat→board intake verification')
  assert.equal(statusNote.artifact.bodyMd, note)
  assert.equal(statusNote.artifact.status, 'submitted')
  const expectedStructured = { chatUpdate: true, kind: 'status', taskId, fromStatus: 'in_progress', toStatus: null, sessionId: SELF }
  for (const [key, value] of Object.entries(expectedStructured)) assert.equal(statusNote.artifact.structured[key], value, `structured.${key}`)
  assert.ok(statusNote.artifact.structured.at)
  assert.equal(statusNote.artifact.structured.chatIdem, 'note-1')
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM planning_artifacts WHERE assignment_id=?').get(assignmentId).n, 1)

  // Question note (no toStatus -> kind defaults to question).
  const question = 'Should the intake default acceptance be one derived criterion or required input?'
  const asked = expectOk(await post(env, '/api/pm/chat-update', { taskId, sessionId: SELF, note: question, idempotencyKey: 'note-2' }))
  assert.equal(asked.artifact.title, 'Chat question update: Chat→board intake verification')
  assert.equal(asked.artifact.structured.kind, 'question')
  assert.equal(asked.artifact.structured.toStatus, null)
  assert.equal(asked.evidence, null)
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM planning_artifacts WHERE assignment_id=?').get(assignmentId).n, 2)
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM evidence WHERE task_id=?').get(taskId).n, 0)

  // Validation.
  let bad = expectError(await post(env, '/api/pm/chat-update', { taskId }), 400, 'validation_failed')
  assert.ok(bad.errors.some((m) => m.includes('note or toStatus')))
  bad = expectError(await post(env, '/api/pm/chat-update', { taskId, note: 'no session' }), 400, 'validation_failed')
  assert.ok(bad.errors.some((m) => m.includes('sessionId')))
  expectError(await post(env, '/api/pm/chat-update', { taskId, sessionId: SELF, kind: 'result' }), 400, 'validation_failed')
  expectError(await post(env, '/api/pm/chat-update', { taskId, sessionId: SELF, kind: 'question' }), 400, 'validation_failed')
  expectError(await post(env, '/api/pm/chat-update', { taskId, sessionId: SELF, toStatus: 'archived' }), 400, 'validation_failed')
  expectError(await post(env, '/api/pm/chat-update', { taskId, sessionId: SELF, ownerAccepted: 'yes', toStatus: 'review' }), 400, 'validation_failed')
  expectError(await post(env, '/api/pm/chat-update', { taskId: 'T-missing', toStatus: 'in_progress' }), 404, 'task_not_found')
  expectError(await post(env, '/api/pm/chat-update', { taskId, sessionId: SELF, note: 'x', body_md: 'y' }), 400, 'validation_failed')
  expectError(await post(env, '/api/pm/chat-update', { taskId, sessionId: 's'.repeat(121), note: 'x' }), 400, 'validation_failed')

  // Explicit actor: a session distinct from the assignment owner may record a note; the
  // acting session is recorded as the author and never substituted with the owner session
  // (owner-acceptance-attribution-20261217).
  const foreignNote = expectOk(await post(env, '/api/pm/chat-update', { taskId, sessionId: 'session-other', kind: 'status', note: 'Progress note recorded by the lead session.', idempotencyKey: 'note-other' }))
  assert.equal(foreignNote.artifact.authorSession, 'session-other')
  assert.equal(foreignNote.artifact.structured.actor, 'session-other')
  assert.equal(foreignNote.artifact.structured.sessionId, 'session-other')
  assert.notEqual(foreignNote.artifact.authorSession, SELF)
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM planning_artifacts WHERE assignment_id=?').get(assignmentId).n, 3)
  // Explicit unknown assignmentId -> 404; assignment of another task -> 409 mismatch.
  expectError(await post(env, '/api/pm/chat-update', { taskId, sessionId: SELF, note: 'x', assignmentId: 'asg-missing' }), 404, 'assignment_not_found')
  const other = expectOk(await intake(env, { idempotencyKey: 'other-1', title: 'Other task' }), 201)
  expectError(await post(env, '/api/pm/chat-update', { taskId, sessionId: SELF, note: 'x', assignmentId: other.assignment.id }), 409, 'assignment_task_mismatch')

  // An ownerless assignment allows any session to attach a note (authorSession = that session).
  db.prepare('UPDATE planning_assignments SET owner_session = NULL WHERE id = ?').run(assignmentId)
  const ownerless = expectOk(await post(env, '/api/pm/chat-update', { taskId, sessionId: 'session-any', note: 'Ownerless note', idempotencyKey: 'note-3' }))
  assert.equal(ownerless.artifact.authorSession, 'session-any')
  assert.equal(ownerless.artifact.title, 'Chat question update: Chat→board intake verification')
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM planning_artifacts WHERE assignment_id=?').get(assignmentId).n, 4)
})

// ---------------------------------------------------------------------------
// chat-update: result note -> artifact + chat-result evidence + review
// ---------------------------------------------------------------------------
test('chat-update result: lead_log artifact + chat-result evidence (sha256/path/producedBy/unverified) and review transition', async () => {
  const { env, db } = makeEnv()
  const created = expectOk(await intake(env), 201)
  const taskId = created.task.id
  const assignmentId = created.assignment.id
  expectOk(await post(env, '/api/pm/chat-update', { taskId, toStatus: 'in_progress', expectedRevision: 1, idempotencyKey: 'r-start' }))
  const note = 'Verification complete: intake created goal G-1, task T-1 and assignment; status and result recorded.'
  const result = expectOk(await post(env, '/api/pm/chat-update', {
    taskId, sessionId: SELF, kind: 'result', note, toStatus: 'review', expectedRevision: 2, idempotencyKey: 'r-result-1',
  }))
  assert.equal(result.transitioned, true)
  assert.equal(result.fromStatus, 'in_progress')
  assert.equal(result.toStatus, 'review')
  assert.equal(result.task.status, 'review')
  assert.equal(result.task.revision, 3)
  assert.equal(result.artifact.kind, 'lead_log')
  assert.equal(result.artifact.title, 'Chat result update: Chat→board intake verification')
  assert.equal(result.artifact.bodyMd, note)
  assert.equal(result.artifact.structured.kind, 'result')
  assert.equal(result.artifact.structured.fromStatus, 'in_progress')
  assert.equal(result.artifact.structured.toStatus, 'review')
  assert.equal(result.artifact.structured.chatIdem, 'r-result-1')

  assert.equal(result.evidence.kind, 'chat-result')
  assert.equal(result.evidence.taskId, taskId)
  assert.equal(result.evidence.goalId, 'G-1')
  assert.equal(result.evidence.path, `planning-artifact:${result.artifact.id}`)
  assert.equal(result.evidence.digest, sha256(note))
  assert.equal(result.evidence.producedBy, SELF)
  assert.equal(result.evidence.verification, 'unverified')
  assert.equal(result.evidence.reviewerRef, null)
  const evidenceRow = db.prepare('SELECT * FROM evidence WHERE id = ?').get(result.evidence.id)
  assert.equal(evidenceRow.digest, sha256(note))
  assert.equal(evidenceRow.task_id, taskId)
  assert.equal(evidenceRow.goal_id, 'G-1')
  assert.equal(evidenceRow.path, `planning-artifact:${result.artifact.id}`)
  assert.equal(evidenceRow.produced_by, SELF)
  assert.equal(evidenceRow.verification, 'unverified')
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM planning_artifacts WHERE assignment_id=?').get(assignmentId).n, 1)
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM evidence WHERE task_id=?').get(taskId).n, 1)
  const statusEvents = db.prepare("SELECT * FROM board_event WHERE entity_type='task' AND entity_id=? AND event_type='p2_status' ORDER BY seq").all(taskId)
  assert.deepEqual(statusEvents.map((e) => JSON.parse(e.after_json).status), ['in_progress', 'review'])

  // task-detail exposes task/evidence/artifacts/events.
  const detail = expectOk(await get(env, `/api/pm/task-detail?taskId=${taskId}`))
  assert.equal(detail.task.status, 'review')
  assert.equal(detail.task.evidenceCount, 1)
  assert.equal(detail.task.verifiedEvidenceCount, 0)
  assert.equal(detail.task.validated, false)
  assert.equal(detail.artifacts.length, 1)
  assert.equal(detail.artifacts[0].id, result.artifact.id)
  assert.equal(detail.evidence.length, 1)
  assert.equal(detail.evidence[0].id, result.evidence.id)
  assert.ok(detail.events.some((event) => event.eventType === 'p2_status' && event.after.status === 'review'))
  assert.ok(detail.events.some((event) => event.eventType === 'status' && event.after.status === 'review'))

  // Result note without a transition records artifact + evidence only.
  const second = expectOk(await intake(env, { idempotencyKey: 'r-second', title: 'Result-only task' }), 201)
  expectOk(await post(env, '/api/pm/chat-update', { taskId: second.task.id, toStatus: 'in_progress', expectedRevision: 1, idempotencyKey: 'r2-start' }))
  const resultOnly = expectOk(await post(env, '/api/pm/chat-update', { taskId: second.task.id, sessionId: SELF, kind: 'result', note: 'Result without status change', idempotencyKey: 'r2-result' }))
  assert.equal(resultOnly.transitioned, false)
  assert.equal(resultOnly.fromStatus, 'in_progress')
  assert.equal(resultOnly.toStatus, 'in_progress')
  assert.equal(resultOnly.task.status, 'in_progress')
  assert.equal(resultOnly.task.revision, 2)
  assert.ok(resultOnly.artifact)
  assert.equal(resultOnly.evidence.kind, 'chat-result')
  assert.equal(resultOnly.evidence.path, `planning-artifact:${resultOnly.artifact.id}`)
})

// ---------------------------------------------------------------------------
// chat-update: done gates (owner acceptance + evidence)
// ---------------------------------------------------------------------------
test('chat-update done: bound owner decision + evidence gates; result evidence added before transition; prior non-chat evidence also satisfies done', async () => {
  const { env, db } = makeEnv()
  const created = expectOk(await intake(env), 201)
  const taskId = created.task.id
  expectOk(await post(env, '/api/pm/chat-update', { taskId, toStatus: 'in_progress', expectedRevision: 1, idempotencyKey: 'd-start' }))
  // Review result: artifact + chat-result evidence the owner accepts.
  expectOk(await post(env, '/api/pm/chat-update', { taskId, sessionId: SELF, kind: 'result', note: 'Ready to close', toStatus: 'review', expectedRevision: 2, idempotencyKey: 'd-review' }))
  const artifactsReviewed = db.prepare('SELECT COUNT(*) AS n FROM planning_artifacts').get().n
  const evidenceReviewed = db.prepare('SELECT COUNT(*) AS n FROM evidence WHERE task_id=?').get(taskId).n
  assert.equal(evidenceReviewed, 1)

  // done without ownerAccepted -> 403 before anything is written.
  const noOwner = expectError(await post(env, '/api/pm/chat-update', { taskId, sessionId: SELF, kind: 'result', note: 'Ready to close', toStatus: 'done', expectedRevision: 3, idempotencyKey: 'd-done-1' }), 403, 'owner_acceptance_required')
  assert.equal(noOwner.taskId, taskId)
  assert.equal(db.prepare('SELECT status, revision FROM task WHERE id=?').get(taskId).status, 'review')
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM planning_artifacts').get().n, artifactsReviewed)
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM evidence WHERE task_id=?').get(taskId).n, evidenceReviewed)

  // ownerAccepted true WITHOUT a bound ownerDecision -> typed refusal, nothing written.
  expectError(await post(env, '/api/pm/chat-update', { taskId, sessionId: SELF, toStatus: 'done', ownerAccepted: true, expectedRevision: 3, idempotencyKey: 'd-done-unbound' }), 403, 'owner_decision_required')
  assert.equal(db.prepare('SELECT status, revision FROM task WHERE id=?').get(taskId).status, 'review')
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM planning_artifacts').get().n, artifactsReviewed)
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM evidence WHERE task_id=?').get(taskId).n, evidenceReviewed)

  // Unknown decision id -> typed refusal.
  expectError(await post(env, '/api/pm/chat-update', { taskId, sessionId: SELF, toStatus: 'done', ownerAccepted: true, ownerDecision: { decisionId: 'dec-missing', subjectDigest: HEX }, expectedRevision: 3, idempotencyKey: 'd-done-unknown' }), 403, 'owner_decision_not_found')

  // The owner decision must be bound to the acceptance subject recomputed from D1 rows.
  const accepted = await ownerAcceptTask(env, db, taskId, { decisionId: 'dec-accept-1' })
  // Supplied digest differs from the decision's subject digest -> refused.
  expectError(await post(env, '/api/pm/chat-update', { taskId, sessionId: SELF, toStatus: 'done', ownerAccepted: true, ownerDecision: { decisionId: 'dec-accept-1', subjectDigest: 'b'.repeat(64) }, expectedRevision: 3, idempotencyKey: 'd-done-baddigest' }), 403, 'owner_decision_digest_mismatch')
  // A decision approved for a subject other than this task's recomputed acceptance subject -> refused.
  const wrongSubject = await ownerAcceptTask(env, db, taskId, { decisionId: 'dec-wrong-subject', requestId: 'req-wrong-subject', approvalId: 'ar-wrong-subject', subjectDigest: 'c'.repeat(64) })
  expectError(await post(env, '/api/pm/chat-update', { taskId, sessionId: SELF, toStatus: 'done', ownerAccepted: true, ownerDecision: { decisionId: wrongSubject.decisionId, subjectDigest: wrongSubject.subjectDigest }, expectedRevision: 3, idempotencyKey: 'd-done-wrongsubject' }), 403, 'owner_decision_subject_mismatch')
  // A non-approve decision for the right subject -> refused.
  expectOk(await post(env, '/api/board/approval-request', { id: 'ar-return', requestId: 'req-return', taskId, scope: 'task', subjectDigest: accepted.subjectDigest, requestedBy: 'lead', requiredOutcome: 'return' }), 201)
  expectOk(await post(env, '/api/board/approval-decision', { approvalRequestId: 'ar-return', decisionId: 'dec-return', outcome: 'return', rationale: 'Returned for rework.' }, { headers: OWNER }), 200)
  expectError(await post(env, '/api/pm/chat-update', { taskId, sessionId: SELF, toStatus: 'done', ownerAccepted: true, ownerDecision: { decisionId: 'dec-return', subjectDigest: accepted.subjectDigest }, expectedRevision: 3, idempotencyKey: 'd-done-returned' }), 403, 'owner_decision_not_approved')
  // A non-owner / non-human decision row (direct insert) -> refused even with a bound digest.
  db.prepare(`INSERT INTO decision (id, task_id, outcome, subject_digest, decided_by, decided_by_kind, approval_ref, rationale, decided_at, created_at)
    VALUES (?,?,?,?,?,?,?,?,?,?)`).run('dec-agent', taskId, 'approve', accepted.subjectDigest, 'rt/owner', 'agent', accepted.requestId, 'agent decision', AT, AT)
  expectError(await post(env, '/api/pm/chat-update', { taskId, sessionId: SELF, toStatus: 'done', ownerAccepted: true, ownerDecision: { decisionId: 'dec-agent', subjectDigest: accepted.subjectDigest }, expectedRevision: 3, idempotencyKey: 'd-done-agent' }), 403, 'owner_decision_not_owner')
  // A decision belonging to another task -> refused.
  const otherTask = expectOk(await intake(env, { idempotencyKey: 'd-other', title: 'Other acceptance target' }), 201)
  expectOk(await post(env, '/api/pm/chat-update', { taskId: otherTask.task.id, toStatus: 'in_progress', expectedRevision: 1, idempotencyKey: 'd-other-start' }))
  expectOk(await post(env, '/api/pm/chat-update', { taskId: otherTask.task.id, sessionId: SELF, kind: 'result', note: 'Other result', toStatus: 'review', expectedRevision: 2, idempotencyKey: 'd-other-review' }))
  const otherAcceptance = await ownerAcceptTask(env, db, otherTask.task.id, { decisionId: 'dec-other', requestId: 'req-other', approvalId: 'ar-other' })
  expectError(await post(env, '/api/pm/chat-update', { taskId, sessionId: SELF, toStatus: 'done', ownerAccepted: true, ownerDecision: { decisionId: otherAcceptance.decisionId, subjectDigest: otherAcceptance.subjectDigest }, expectedRevision: 3, idempotencyKey: 'd-done-othertask' }), 403, 'owner_decision_task_mismatch')

  // A done request that would ADD result evidence after the owner decision is REFUSED:
  // the acceptance binds the frozen evidence set the owner approved (rf_348d3939e1c545eebabac3ed).
  const artifactsBeforeFrozen = db.prepare('SELECT COUNT(*) AS n FROM planning_artifacts').get().n
  const frozenRefusal = expectError(await post(env, '/api/pm/chat-update', {
    taskId, sessionId: SELF, kind: 'result', note: 'Closing evidence added after approval.', toStatus: 'done', ownerAccepted: true, ownerDecision: { decisionId: accepted.decisionId, subjectDigest: accepted.subjectDigest }, expectedRevision: 3, idempotencyKey: 'd-done-result-after-approval',
  }), 409, 'done_evidence_frozen')
  assert.equal(frozenRefusal.taskId, taskId)
  assert.equal(db.prepare('SELECT status, revision FROM task WHERE id=?').get(taskId).status, 'review')
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM evidence WHERE task_id=?').get(taskId).n, 1)
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM planning_artifacts').get().n, artifactsBeforeFrozen)

  // Closing with a status note (no new evidence) + the bound owner decision succeeds.
  const done = expectOk(await post(env, '/api/pm/chat-update', {
    taskId, sessionId: SELF, kind: 'status', note: 'Owner accepted; closing with the frozen evidence set.', toStatus: 'done', ownerAccepted: true, ownerDecision: { decisionId: accepted.decisionId, subjectDigest: accepted.subjectDigest }, expectedRevision: 3, idempotencyKey: 'd-done-3',
  }))
  assert.equal(done.transitioned, true)
  assert.equal(done.fromStatus, 'review')
  assert.equal(done.toStatus, 'done')
  assert.equal(done.task.status, 'done')
  assert.equal(done.task.revision, 4)
  assert.ok(done.artifact)
  assert.equal(done.artifact.structured.toStatus, 'done')
  assert.equal(done.artifact.structured.fromStatus, 'review')
  assert.equal(done.evidence, null, 'done adds no evidence: the accepted evidence set is frozen')
  const taskRow = db.prepare('SELECT status, done_at, revision FROM task WHERE id=?').get(taskId)
  assert.equal(taskRow.status, 'done')
  assert.ok(taskRow.done_at)
  const taskEvidence = db.prepare('SELECT * FROM evidence WHERE task_id=?').all(taskId)
  assert.equal(taskEvidence.length, 1, 'the accepted evidence set is unchanged by done')
  assert.ok(taskEvidence[0].created_at <= taskRow.done_at, 'chat-result evidence existed before the done transition')
  // Done still means evidence-any, not validated (no gate approve + verified evidence).
  const detail = expectOk(await get(env, `/api/pm/task-detail?taskId=${taskId}`))
  assert.equal(detail.task.status, 'done')
  assert.equal(detail.task.validated, false)
  assert.equal(detail.task.evidenceCount, 1)

  // A prior non-chat evidence row also satisfies done (no note required).
  const second = expectOk(await intake(env, { idempotencyKey: 'd2', title: 'Evidence-first task' }), 201)
  expectOk(await post(env, '/api/pm/chat-update', { taskId: second.task.id, toStatus: 'in_progress', expectedRevision: 1, idempotencyKey: 'd2-start' }))
  expectOk(await post(env, '/api/pm/chat-update', { taskId: second.task.id, toStatus: 'review', expectedRevision: 2, idempotencyKey: 'd2-review' }))
  expectOk(await post(env, '/api/pm/evidence', { taskId: second.task.id, kind: 'manual-evidence', digest: HEX, producedBy: 'session-checker' }), 201)
  const secondAcceptance = await ownerAcceptTask(env, db, second.task.id, { decisionId: 'dec-d2', requestId: 'req-d2', approvalId: 'ar-d2' })
  const doneWithPrior = expectOk(await post(env, '/api/pm/chat-update', { taskId: second.task.id, toStatus: 'done', ownerAccepted: true, ownerDecision: { decisionId: secondAcceptance.decisionId, subjectDigest: secondAcceptance.subjectDigest }, expectedRevision: 3, idempotencyKey: 'd2-done' }))
  assert.equal(doneWithPrior.task.status, 'done')
  assert.equal(doneWithPrior.artifact, null)
  assert.equal(doneWithPrior.evidence, null)
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM evidence WHERE task_id=?').get(second.task.id).n, 1)

  // Invalid done transition (in_progress -> done): a status artifact is created, then the board refuses; no evidence added.
  const third = expectOk(await intake(env, { idempotencyKey: 'd3', title: 'Wrong-state done' }), 201)
  expectOk(await post(env, '/api/pm/chat-update', { taskId: third.task.id, toStatus: 'in_progress', expectedRevision: 1, idempotencyKey: 'd3-start' }))
  expectOk(await post(env, '/api/pm/evidence', { taskId: third.task.id, kind: 'manual-evidence', digest: HEX, producedBy: 'session-checker' }), 201)
  const thirdAcceptance = await ownerAcceptTask(env, db, third.task.id, { decisionId: 'dec-d3', requestId: 'req-d3', approvalId: 'ar-d3' })
  const invalidDone = await post(env, '/api/pm/chat-update', {
    taskId: third.task.id, sessionId: SELF, kind: 'status', note: 'Trying done from in_progress', toStatus: 'done', ownerAccepted: true, ownerDecision: { decisionId: thirdAcceptance.decisionId, subjectDigest: thirdAcceptance.subjectDigest }, expectedRevision: 2, idempotencyKey: 'd3-done',
  })
  expectError(invalidDone, 409, 'invalid_transition')
  assert.equal(invalidDone.data.from, 'in_progress')
  assert.equal(invalidDone.data.to, 'done')
  assert.equal(db.prepare('SELECT status FROM task WHERE id=?').get(third.task.id).status, 'in_progress')
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM evidence WHERE task_id=?').get(third.task.id).n, 1, 'no evidence added by the refused done')
})

// ---------------------------------------------------------------------------
// authoritative board transition boundary: ownerDecision + frozen evidence set
// ---------------------------------------------------------------------------
test('board command boundary enforces ownerDecision + the frozen acceptance evidence set (not only pm-api)', async () => {
  const { env, db } = makeEnv()
  const created = expectOk(await intake(env), 201)
  const taskId = created.task.id
  expectOk(await post(env, '/api/pm/chat-update', { taskId, toStatus: 'in_progress', expectedRevision: 1, idempotencyKey: 'bo-start' }))
  expectOk(await post(env, '/api/pm/chat-update', { taskId, sessionId: SELF, kind: 'result', note: 'Review result', toStatus: 'review', expectedRevision: 2, idempotencyKey: 'bo-review' }))
  const command = (key, over = {}) => post(env, '/api/board/command', { idempotencyKey: key, taskId, toStatus: 'done', expectedRevision: 3, ...over })

  // Direct board transition without ownerDecision -> refused.
  expectError(await command('bo-done-nod'), 403, 'owner_decision_required')
  // Malformed ownerDecision -> 400.
  expectError(await command('bo-done-bad-shape', { ownerDecision: { decisionId: 'dec-x', subjectDigest: 'not-hex' } }), 400, 'invalid_owner_decision')
  // Unknown decision -> 403.
  expectError(await command('bo-done-missing', { ownerDecision: { decisionId: 'dec-missing', subjectDigest: HEX } }), 403, 'owner_decision_not_found')

  // Owner approves the evidence set as it stands (one chat-result row).
  const accepted = await ownerAcceptTask(env, db, taskId, { decisionId: 'dec-bo', requestId: 'req-bo', approvalId: 'ar-bo' })

  // Evidence added AFTER the owner decision changes the frozen set: the boundary refuses.
  expectOk(await post(env, '/api/pm/evidence', { taskId, kind: 'manual-evidence', digest: HEX, producedBy: 'session-checker' }), 201)
  expectError(await command('bo-done-stale', { ownerDecision: { decisionId: accepted.decisionId, subjectDigest: accepted.subjectDigest } }), 403, 'owner_decision_subject_mismatch')
  assert.equal(db.prepare('SELECT status FROM task WHERE id=?').get(taskId).status, 'review')

  // A fresh owner decision bound to the final frozen evidence set passes at the board boundary.
  const accepted2 = await ownerAcceptTask(env, db, taskId, { decisionId: 'dec-bo-2', requestId: 'req-bo-2', approvalId: 'ar-bo-2' })
  const ok = expectOk(await command('bo-done-ok', { ownerDecision: { decisionId: accepted2.decisionId, subjectDigest: accepted2.subjectDigest } }))
  assert.equal(ok.to, 'done')
  assert.equal(db.prepare('SELECT status FROM task WHERE id=?').get(taskId).status, 'done')
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM evidence WHERE task_id=?').get(taskId).n, 2)
})

// ---------------------------------------------------------------------------
// task-activity: latest real activity for the board idle rule
// ---------------------------------------------------------------------------
test('task-activity: latest real activity across task row, status notes (artifacts), evidence and board events', async () => {
  const { env, db } = makeEnv()
  const created = expectOk(await intake(env), 201)
  const taskId = created.task.id

  const base = expectOk(await get(env, `/api/pm/task-activity?taskId=${taskId}`))
  assert.equal(base.taskId, taskId)
  assert.equal(base.lastActivityAt, base.updatedAt)

  expectOk(await post(env, '/api/pm/chat-update', { taskId, toStatus: 'in_progress', expectedRevision: 1, idempotencyKey: 'ta-start' }))
  // A status note does not rewrite task.updated_at, but it IS activity and must reset the idle clock.
  expectOk(await post(env, '/api/pm/chat-update', { taskId, sessionId: SELF, kind: 'status', note: 'Working on it', idempotencyKey: 'ta-note' }))
  const updatedAt = db.prepare('SELECT updated_at FROM task WHERE id=?').get(taskId).updated_at
  const afterNote = expectOk(await get(env, `/api/pm/task-activity?taskId=${taskId}`))
  assert.equal(afterNote.updatedAt, updatedAt)
  assert.ok(afterNote.lastArtifactAt)
  assert.equal(afterNote.lastActivityAt, afterNote.lastArtifactAt)
  assert.ok(afterNote.lastActivityAt > afterNote.updatedAt, 'status note is newer than the stale task row')
  assert.equal(afterNote.lastActivitySource, 'artifact')

  // Evidence is activity too (result note -> chat-result evidence).
  expectOk(await post(env, '/api/pm/chat-update', { taskId, sessionId: SELF, kind: 'result', note: 'Result posted', idempotencyKey: 'ta-result' }))
  const afterResult = expectOk(await get(env, `/api/pm/task-activity?taskId=${taskId}`))
  assert.ok(afterResult.lastEvidenceAt)
  assert.ok(Date.parse(afterResult.lastActivityAt) >= Date.parse(afterResult.lastEvidenceAt))

  expectError(await get(env, '/api/pm/task-activity'), 400, 'validation_failed')
  expectError(await get(env, '/api/pm/task-activity?taskId=T-missing'), 404, 'task_not_found')
})

// ---------------------------------------------------------------------------
// capacity model: open inventory (reported), velocity (execution), admission control
// ---------------------------------------------------------------------------
test('capacity model: admission gates new work only; existing work advances above the inventory limit; velocity entitlement caps execution; capacity reported', async () => {
  const { env, db } = makeEnv()
  // Board automation is enabled + pilot by 0029. Set a small inventory admission limit and
  // a velocity entitlement of 1 concurrent executing agent.
  db.prepare("UPDATE board_automation_config SET value_json='2' WHERE key='wip_open_board'").run()
  db.prepare("UPDATE velocity_setting SET max_agents=1, target_average_agents=1, revision=revision+1 WHERE project_id='proj-race-team'").run()
  const a = expectOk(await intake(env, { idempotencyKey: 'cap-a', title: 'Cap A' }), 201)
  const b = expectOk(await intake(env, { idempotencyKey: 'cap-b', title: 'Cap B' }), 201)

  // Open inventory = 2 = admission limit -> NEW work is refused; existing work is untouched.
  const denied = expectError(await intake(env, { idempotencyKey: 'cap-c', title: 'Cap C' }), 409, 'wip_denied')
  assert.equal(denied.scope, 'admission')
  assert.equal(denied.control, 'inventory')
  assert.equal(denied.open, 2)
  assert.equal(denied.limit, 2)
  // Idempotent replay of an admitted request still returns the existing record (not gated as new work).
  const replay = expectOk(await intake(env, { idempotencyKey: 'cap-a', title: 'Cap A' }))
  assert.equal(replay.created, false)

  // (1) existing assignment advances above the inventory limit.
  expectOk(await post(env, '/api/pm/chat-update', { taskId: a.task.id, toStatus: 'in_progress', expectedRevision: 1, idempotencyKey: 'cap-a-start' }))
  // Velocity entitlement 1 -> second start refused (execution capacity, not inventory).
  const capped = expectError(await post(env, '/api/pm/chat-update', { taskId: b.task.id, toStatus: 'in_progress', expectedRevision: 1, idempotencyKey: 'cap-b-start' }), 409, 'wip_denied')
  assert.equal(capped.scope, 'in_progress')
  assert.equal(capped.control, 'velocity')
  assert.equal(capped.limit, 1)
  assert.equal(capped.source, 'velocity_setting.max_agents')

  // (2) awaiting-owner (review) releases execution capacity -> b can start.
  expectOk(await post(env, '/api/pm/chat-update', { taskId: a.task.id, toStatus: 'review', expectedRevision: 2, idempotencyKey: 'cap-a-review' }))
  expectOk(await post(env, '/api/pm/chat-update', { taskId: b.task.id, toStatus: 'in_progress', expectedRevision: 1, idempotencyKey: 'cap-b-start2' }))

  // Capacity reporting: inventory over its limit never blocks progress; execution is velocity-capped.
  const agents = expectOk(await get(env, '/api/pm/agents?projectId=proj-race-team'))
  assert.equal(agents.automation.capacity.inventory.open, 2)
  assert.equal(agents.automation.capacity.inventory.limit, 2)
  assert.equal(agents.automation.capacity.inventory.over, false)
  assert.equal(agents.automation.capacity.inventory.blocksProgress, false)
  assert.equal(agents.automation.capacity.execution.limit, 1)
  assert.equal(agents.automation.capacity.execution.active, 1)
  assert.equal(agents.automation.capacity.execution.available, 0)
  assert.equal(agents.automation.capacity.execution.source, 'velocity_setting.max_agents')
  assert.deepEqual(agents.automation.capacity.taskStates.blocked, { open: true, exec: false })
  assert.deepEqual(agents.automation.capacity.taskStates.in_progress, { open: true, exec: true })
})

// ---------------------------------------------------------------------------
// chat-update: idempotency, CAS, invalid transition
// ---------------------------------------------------------------------------
test('chat-update idempotency + CAS: replay does not duplicate transition/artifact/evidence; stale revision -> cas_conflict; invalid transition', async () => {
  const { env, db } = makeEnv()
  const created = expectOk(await intake(env), 201)
  const taskId = created.task.id
  const assignmentId = created.assignment.id

  const started = expectOk(await post(env, '/api/pm/chat-update', { taskId, toStatus: 'in_progress', expectedRevision: 1, idempotencyKey: 'i-start' }))
  assert.equal(started.transitioned, true)
  const replayStart = expectOk(await post(env, '/api/pm/chat-update', { taskId, toStatus: 'in_progress', expectedRevision: 1, idempotencyKey: 'i-start' }))
  assert.equal(replayStart.transitioned, true)
  assert.equal(replayStart.replayed, true)
  assert.equal(replayStart.fromStatus, 'assigned')
  assert.equal(replayStart.toStatus, 'in_progress')
  assert.equal(replayStart.task.revision, 2)
  assert.equal(db.prepare('SELECT revision FROM task WHERE id=?').get(taskId).revision, 2)
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM board_command WHERE task_id=? AND idempotency_key='chat-update:T-1:i-start'").get(taskId).n, 1)

  // Note/result replay: same artifact and evidence, no duplicates.
  const note = 'Result note for the review transition.'
  const result = expectOk(await post(env, '/api/pm/chat-update', { taskId, sessionId: SELF, kind: 'result', note, toStatus: 'review', expectedRevision: 2, idempotencyKey: 'i-result' }))
  assert.equal(result.transitioned, true)
  assert.equal(result.replayed, false)
  assert.equal(result.task.revision, 3)
  const replayResult = expectOk(await post(env, '/api/pm/chat-update', { taskId, sessionId: SELF, kind: 'result', note: 'A different note on replay', toStatus: 'review', expectedRevision: 2, idempotencyKey: 'i-result' }))
  assert.equal(replayResult.replayed, true)
  assert.equal(replayResult.fromStatus, 'in_progress')
  assert.equal(replayResult.toStatus, 'review')
  assert.equal(replayResult.task.revision, 3)
  assert.equal(replayResult.artifact.id, result.artifact.id)
  assert.equal(replayResult.artifact.bodyMd, note)
  assert.equal(replayResult.evidence.id, result.evidence.id)
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM planning_artifacts WHERE assignment_id=?').get(assignmentId).n, 1)
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM evidence WHERE task_id=?').get(taskId).n, 1)
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM board_command WHERE task_id=? AND idempotency_key='chat-update:T-1:i-result'").get(taskId).n, 1)

  // Stale expectedRevision -> 409 cas_conflict without any side effects.
  const stale = expectError(await post(env, '/api/pm/chat-update', { taskId, sessionId: SELF, kind: 'result', note: 'stale', toStatus: 'blocked', expectedRevision: 1, idempotencyKey: 'i-stale' }), 409, 'cas_conflict')
  assert.equal(stale.current.revision, 3)
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM planning_artifacts WHERE assignment_id=?').get(assignmentId).n, 1)
  assert.equal(db.prepare('SELECT status FROM task WHERE id=?').get(taskId).status, 'review')

  // Invalid transition (assigned -> review) on a fresh task: non-done transition first -> no artifact created.
  expectOk(await intake(env, { idempotencyKey: 'i-second', title: 'Bad transition task' }), 201)
  const bad = expectError(await post(env, '/api/pm/chat-update', { taskId: 'T-2', sessionId: SELF, kind: 'question', note: 'should not be written', toStatus: 'review', expectedRevision: 1, idempotencyKey: 'i-bad' }), 409, 'invalid_transition')
  assert.deepEqual({ from: bad.from, to: bad.to }, { from: 'assigned', to: 'review' })
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM planning_artifacts WHERE assignment_id IN (SELECT id FROM planning_assignments WHERE inputs LIKE ?)').get('%pm-task:T-2%').n, 0)

  // Note-only idempotent replay.
  const noteOnly = expectOk(await post(env, '/api/pm/chat-update', { taskId, sessionId: SELF, kind: 'status', note: 'Idempotent status note', idempotencyKey: 'i-note' }))
  assert.equal(noteOnly.replayed, false)
  const noteReplay = expectOk(await post(env, '/api/pm/chat-update', { taskId, sessionId: SELF, kind: 'status', note: 'Idempotent status note', idempotencyKey: 'i-note' }))
  assert.equal(noteReplay.replayed, true)
  assert.equal(noteReplay.artifact.id, noteOnly.artifact.id)
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM planning_artifacts WHERE assignment_id=?').get(assignmentId).n, 2)
})

// ---------------------------------------------------------------------------
// task-detail
// ---------------------------------------------------------------------------
test('task-detail: full linkage, other-task isolation, read-only legacy task detail, validation', async () => {
  const { env, db } = makeEnv()
  const created = expectOk(await intake(env, { idempotencyKey: 'detail-1' }), 201)
  const taskId = created.task.id
  expectOk(await post(env, '/api/pm/chat-update', { taskId, toStatus: 'in_progress', expectedRevision: 1, idempotencyKey: 'detail-start' }))
  expectOk(await post(env, '/api/pm/chat-update', { taskId, sessionId: SELF, kind: 'status', note: 'Detail status note', idempotencyKey: 'detail-note' }))
  const result = expectOk(await post(env, '/api/pm/chat-update', { taskId, sessionId: SELF, kind: 'result', note: 'Detail result note', toStatus: 'review', expectedRevision: 2, idempotencyKey: 'detail-result' }))

  // A second task's assignment must not leak into this task's detail.
  const other = expectOk(await intake(env, { idempotencyKey: 'detail-2', title: 'Unrelated task' }), 201)

  const detail = expectOk(await get(env, `/api/pm/task-detail?taskId=${taskId}`))
  assert.equal(detail.taskId, taskId)
  assert.equal(detail.projectId, PILOT)
  assert.equal(detail.task.id, taskId)
  assert.equal(detail.task.status, 'review')
  assert.equal(detail.task.revision, 3)
  assert.deepEqual(detail.task.acceptance.map((item) => item.evidenceKind), ['chat-intake', 'chat-intake', 'chat-intake'])
  assert.equal(detail.task.ownerSession, SELF)
  assert.equal(detail.task.ownerStatus, 'unknown')
  assert.equal(detail.task.evidenceCount, 1)
  assert.equal(detail.goal.id, 'G-1')
  assert.equal(detail.goal.title, 'Chat→board intake verification')
  assert.equal(detail.goal.taskCounts.total, 1)
  assert.equal(detail.assignment.id, created.assignment.id)
  assert.equal(detail.assignments.length, 1)
  const assignment = detail.assignments[0]
  assert.equal(assignment.id, created.assignment.id)
  assert.equal(assignment.role, 'lead')
  assert.equal(assignment.roleId, LEAD_ROLE)
  assert.equal(assignment.runbookId, 'rb/delivery-lap')
  assert.equal(assignment.runbookVersion, '2026-12')
  assert.equal(assignment.runbookName, 'Delivery lap')
  assert.equal(assignment.chatSource, 'chat')
  assert.equal(assignment.chatIdem, 'detail-1')
  assert.equal(assignment.chatRef, `chat:chat:${taskId}`)
  assert.deepEqual(assignment.tasks, [taskId])
  assert.equal(assignment.ownerSession, SELF)
  assert.equal(assignment.status, 'assigned')
  assert.equal(assignment.brief, DEFAULT_REQUEST)
  assert.equal(assignment.goal, 'Chat→board intake verification')
  assert.ok(Array.isArray(assignment.acceptance))
  assert.deepEqual(assignment.inputs, [`pm-task:${taskId}`, 'runbook:rb/delivery-lap@2026-12', 'chat-source:chat', 'chat-idem:detail-1'])
  assert.equal(detail.artifacts.length, 2)
  assert.deepEqual(detail.artifacts.map((a) => a.structured.kind), ['status', 'result'])
  assert.equal(detail.artifacts[1].id, result.artifact.id)
  assert.equal(detail.artifacts[1].bodyMd, 'Detail result note')
  assert.equal(detail.evidence.length, 1)
  assert.equal(detail.evidence[0].id, result.evidence.id)
  assert.equal(detail.evidence[0].path, `planning-artifact:${result.artifact.id}`)
  assert.ok(detail.events.length >= 5)
  const seqs = detail.events.map((event) => event.seq)
  assert.deepEqual(seqs, [...seqs].sort((a, b) => a - b), 'events are chronological')
  assert.equal(detail.events[0].eventType, 'created')
  assert.ok(detail.events.some((event) => event.eventType === 'p2_status' && event.after.status === 'in_progress'))
  assert.ok(detail.events.some((event) => event.eventType === 'p2_status' && event.after.status === 'review'))
  assert.ok(!detail.assignments.some((item) => item.id === other.assignment.id))
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM planning_assignments WHERE id=?').get(other.assignment.id).n, 1)

  // Legacy project task: read-only detail still works (no assignment/evidence/artifacts).
  db.prepare("INSERT INTO task (id, project_id, goal_id, title, role, status, owner_session, revision, created_at, updated_at) VALUES ('T-legacy', ?, NULL, 'Legacy task', 'lead', 'assigned', 'lead', 1, ?, ?)").run(LEGACY, AT, AT)
  const legacy = expectOk(await get(env, '/api/pm/task-detail?taskId=T-legacy'))
  assert.equal(legacy.projectId, LEGACY)
  assert.equal(legacy.task.id, 'T-legacy')
  assert.equal(legacy.goal, null)
  assert.equal(legacy.assignment, null)
  assert.deepEqual(legacy.assignments, [])
  assert.deepEqual(legacy.artifacts, [])
  assert.deepEqual(legacy.evidence, [])
  assert.equal(legacy.events.length, 1)
  assert.equal(legacy.events[0].eventType, 'created')

  expectError(await get(env, '/api/pm/task-detail'), 400, 'validation_failed')
  expectError(await get(env, '/api/pm/task-detail?taskId='), 400, 'validation_failed')
  expectError(await get(env, '/api/pm/task-detail?taskId=T-missing'), 404, 'task_not_found')
  expectError(await get(env, '/api/pm/task-detail?taskId=T-1', { host: null }), 403, 'host_token_required')
})

// ---------------------------------------------------------------------------
// MCP tools
// ---------------------------------------------------------------------------
test('MCP: project_* tools listed with intake-first guidance; full roundtrip works with bearer auth only (not host-only)', async () => {
  const { env, db } = makeEnv()
  const list = await post(env, '/mcp', { jsonrpc: '2.0', id: 1, method: 'tools/list' })
  assert.equal(list.status, 200, list.text)
  const tools = list.data.result.tools
  const byName = new Map(tools.map((tool) => [tool.name, tool]))
  for (const name of ['project_intake', 'project_task_get', 'project_task_list', 'project_task_update']) assert.ok(byName.has(name), name)
  assert.match(byName.get('project_intake').description, /BEFORE/i)
  assert.match(byName.get('project_intake').description, /owner/i)
  assert.match(byName.get('project_intake').description, /runbook/i)
  assert.match(byName.get('project_intake').description, /assignment/i)
  assert.match(byName.get('project_task_update').description, /ownerAccepted/i)
  assert.equal(byName.get('project_intake').inputSchema.required[0], 'request')
  for (const existing of ['planning_assignment_create', 'bi_search', 'memory_settings_get', 'planning_artifact_submit']) assert.ok(byName.has(existing), existing)

  // project_intake via MCP with bearer only (no x-host-token): tools are agent-callable, not host-only.
  const created = await mcpTool(env, 'project_intake', {
    request: DEFAULT_REQUEST, title: 'MCP intake task', acceptance: DEFAULT_ACCEPTANCE, assignTo: 'self', sessionId: 'session-mcp-1', source: 'developer-lab', idempotencyKey: 'mcp-intake-1',
  }, { host: null })
  assert.equal(created.status, 200, JSON.stringify(created.rpc))
  assert.equal(created.isError, false)
  assert.equal(created.structured.ok, true)
  assert.equal(created.structured.created, true)
  assert.equal(created.structured.task.id, 'T-1')
  assert.equal(created.structured.owner.sessionId, 'session-mcp-1')
  assert.equal(created.structured.runbook.id, 'rb/delivery-lap')
  assert.ok(created.structured.assignment.id)
  assert.match(created.rpc.result.content[0].text, /"assignment"/)
  const taskId = created.structured.task.id

  // Idempotent replay through MCP.
  const replay = await mcpTool(env, 'project_intake', { request: 'Different request', assignTo: 'self', sessionId: 'session-mcp-1', idempotencyKey: 'mcp-intake-1' }, { host: null })
  assert.equal(replay.isError, false)
  assert.equal(replay.structured.created, false)
  assert.equal(replay.structured.task.id, taskId)
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM task').get().n, 1)

  // project_task_get.
  let got = await mcpTool(env, 'project_task_get', { taskId }, { host: null })
  assert.equal(got.isError, false)
  assert.equal(got.structured.task.id, taskId)
  assert.equal(got.structured.assignment.id, created.structured.assignment.id)
  assert.equal(got.structured.task.status, 'assigned')

  // project_task_update: in_progress -> status note -> result note + review.
  const started = await mcpTool(env, 'project_task_update', { taskId, toStatus: 'in_progress', expectedRevision: 1, idempotencyKey: 'mcp-start' }, { host: null })
  assert.equal(started.isError, false, JSON.stringify(started.structured))
  assert.equal(started.structured.task.status, 'in_progress')
  assert.equal(started.structured.transitioned, true)
  const note = 'MCP status note: implementation and tests under way.'
  const statusNote = await mcpTool(env, 'project_task_update', { taskId, sessionId: 'session-mcp-1', kind: 'status', note, idempotencyKey: 'mcp-note' }, { host: null })
  assert.equal(statusNote.isError, false, JSON.stringify(statusNote.structured))
  assert.equal(statusNote.structured.artifact.title, 'Chat status update: MCP intake task')
  assert.equal(statusNote.structured.artifact.structured.kind, 'status')
  const resultNote = 'MCP result note: intake, status and result verified.'
  const result = await mcpTool(env, 'project_task_update', { taskId, sessionId: 'session-mcp-1', kind: 'result', note: resultNote, toStatus: 'review', expectedRevision: 2, idempotencyKey: 'mcp-result' }, { host: null })
  assert.equal(result.isError, false, JSON.stringify(result.structured))
  assert.equal(result.structured.task.status, 'review')
  assert.equal(result.structured.fromStatus, 'in_progress')
  assert.equal(result.structured.toStatus, 'review')
  assert.equal(result.structured.evidence.kind, 'chat-result')
  assert.equal(result.structured.evidence.digest, sha256(resultNote))
  assert.equal(result.structured.evidence.path, `planning-artifact:${result.structured.artifact.id}`)

  // Done requires ownerAccepted through MCP too.
  const doneNoOwner = await mcpTool(env, 'project_task_update', { taskId, sessionId: 'session-mcp-1', toStatus: 'done', expectedRevision: 3, idempotencyKey: 'mcp-done-1' }, { host: null })
  assert.equal(doneNoOwner.isError, true)
  assert.equal(doneNoOwner.structured.ok, false)
  assert.equal(doneNoOwner.structured.error, 'owner_acceptance_required')
  assert.ok(Array.isArray(doneNoOwner.structured.errors))
  // ownerAccepted:true without a bound ownerDecision is refused through MCP too.
  const doneUnbound = await mcpTool(env, 'project_task_update', { taskId, sessionId: 'session-mcp-1', toStatus: 'done', ownerAccepted: true, expectedRevision: 3, idempotencyKey: 'mcp-done-2' }, { host: null })
  assert.equal(doneUnbound.isError, true)
  assert.equal(doneUnbound.structured.error, 'owner_decision_required')
  assert.match(byName.get('project_task_update').description, /ownerDecision/i)

  // project_task_get reflects artifacts/evidence/events.
  got = await mcpTool(env, 'project_task_get', { taskId }, { host: null })
  assert.equal(got.structured.task.status, 'review')
  assert.equal(got.structured.artifacts.length, 2)
  assert.equal(got.structured.evidence.length, 1)
  assert.ok(got.structured.events.some((event) => event.eventType === 'p2_status' && event.after.status === 'review'))

  // project_task_list filters.
  const listed = await mcpTool(env, 'project_task_list', { status: 'review', ownerSession: 'session-mcp-1' }, { host: null })
  assert.equal(listed.isError, false)
  assert.equal(listed.structured.projectId, PILOT)
  assert.deepEqual(listed.structured.tasks.map((task) => task.id), [taskId])
  assert.equal(listed.structured.total, 1)
  const all = await mcpTool(env, 'project_task_list', {}, { host: null })
  assert.equal(all.isError, false)
  assert.equal(all.structured.total, 1)
  assert.equal(all.structured.tasks[0].status, 'review')
  const badList = await mcpTool(env, 'project_task_list', { status: 'bogus' }, { host: null })
  assert.equal(badList.isError, true)
  assert.equal(badList.structured.error, 'validation_failed')

  const badGet = await mcpTool(env, 'project_task_get', {}, { host: null })
  assert.equal(badGet.isError, true)
  assert.equal(badGet.structured.error, 'validation_failed')

  // Unknown tools keep the old behaviour.
  const unknown = await mcpTool(env, 'project_nope', {}, { host: null })
  assert.equal(unknown.isError, true)
  assert.equal(unknown.structured.ok, false)
})

test('MCP intake gates: pilot-only, runbook rules and validation surface as structured tool errors; no task created; role-seat works through MCP', async () => {
  const { env, db } = makeEnv()
  const legacy = await mcpTool(env, 'project_intake', { request: DEFAULT_REQUEST, assignTo: 'self', sessionId: SELF, projectId: LEGACY }, { host: null })
  assert.equal(legacy.isError, true)
  assert.equal(legacy.structured.error, 'pilot_project_only')
  const badRunbook = await mcpTool(env, 'project_intake', { request: DEFAULT_REQUEST, assignTo: 'self', sessionId: SELF, runbookId: 'rb/design-review' }, { host: null })
  assert.equal(badRunbook.isError, true)
  assert.equal(badRunbook.structured.error, 'runbook_not_allowed')
  assert.equal(badRunbook.structured.roleId, 'rt/design-layout')
  const retired = await mcpTool(env, 'project_intake', { request: DEFAULT_REQUEST, assignTo: 'self', sessionId: SELF, runbookId: 'rb/probe' }, { host: null })
  assert.equal(retired.isError, true)
  assert.equal(retired.structured.error, 'runbook_inactive')
  const noSession = await mcpTool(env, 'project_intake', { request: DEFAULT_REQUEST, assignTo: 'self' }, { host: null })
  assert.equal(noSession.isError, true)
  assert.equal(noSession.structured.error, 'validation_failed')
  const noSeat = await mcpTool(env, 'project_intake', { request: DEFAULT_REQUEST, assignTo: 'role-seat' }, { host: null })
  assert.equal(noSeat.isError, true)
  assert.equal(noSeat.structured.error, 'no_seat_for_role')
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM goal').get().n, 0)
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM task').get().n, 0)
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM planning_assignments').get().n, 0)

  // role-seat intake through MCP picks the idle seat.
  const withSeats = makeEnv({ seats: [{ sessionId: 's-mcp-idle', roleId: LEAD_ROLE, observedStatus: 'idle' }] })
  const seated = await mcpTool(withSeats.env, 'project_intake', { request: 'Role seat intake via MCP', assignTo: 'role-seat', idempotencyKey: 'mcp-seat' }, { host: null })
  assert.equal(seated.isError, false, JSON.stringify(seated.structured))
  assert.equal(seated.structured.owner.kind, 'role-seat')
  assert.equal(seated.structured.owner.sessionId, 's-mcp-idle')
  assert.equal(seated.structured.owner.seat.sessionId, 's-mcp-idle')
  assert.equal(seated.structured.task.ownerSession, 's-mcp-idle')

  // MCP still requires the Worker bearer token.
  const noBearer = await post(env, '/mcp', { jsonrpc: '2.0', id: 1, method: 'tools/list' }, { bearer: null, host: null })
  assert.equal(noBearer.status, 401)
})

// ---------------------------------------------------------------------------
// Hotfix 2026-12-17: D1 LIKE pattern cap on long idempotency keys; optional
// string sentinels ("", "null", "undefined") normalized to absent.
// ---------------------------------------------------------------------------
test('intake idempotency: long auditor key, %, _, backslash and quotes; exact-token replay; no LIKE on chat-idem', async () => {
  const { env, db } = makeEnv()
  const AUDITOR_KEY = 'chat:session-c1a63144-ff03-419b-9505-ed4ffc50e3f6:pm-sync-audit-20261217'
  assert.ok(AUDITOR_KEY.length >= 70)

  // D1 caps LIKE/GLOB patterns at ~50 chars; the old `%chat-idem:<key>%` pattern (85 chars for the
  // auditor key) raised "LIKE or GLOB pattern too complex". The lookup must not use LIKE.
  const source = readFileSync(new URL('../src/pm-api.mjs', import.meta.url), 'utf8')
  const fn = source.slice(source.indexOf('async function findIntakeByIdem'), source.indexOf('async function intakeResponse'))
  assert.ok(fn.length > 0, 'findIntakeByIdem not found in pm-api.mjs')
  // Ignore comment lines (they explain the D1 LIKE cap); the executable SQL must not use LIKE.
  const fnCode = fn.split('\n').filter((line) => !line.trim().startsWith('//')).join('\n')
  assert.ok(!/LIKE/i.test(fnCode), 'findIntakeByIdem must not use LIKE (D1 50-char pattern cap)')
  assert.ok(fn.includes('instr(inputs, ?)'), 'findIntakeByIdem must use the literal instr() prefilter')
  assert.ok(fn.includes('inputs.includes(token)'), 'findIntakeByIdem must compare parsed tokens exactly')

  // Auditor's exact key (72 chars). goalId:"" must behave like omitted -> new goal, not a validation error.
  const first = expectOk(await intake(env, { idempotencyKey: AUDITOR_KEY, goalId: '', title: 'Audit Windows-to-Ubuntu PM synchronization' }), 201)
  assert.equal(first.created, true)
  assert.equal(first.goal.id, 'G-1')
  const assignmentRow = db.prepare('SELECT * FROM planning_assignments WHERE id = ?').get(first.assignment.id)
  assert.deepEqual(JSON.parse(assignmentRow.inputs), [
    'pm-task:' + first.task.id, 'runbook:rb/delivery-lap@2026-12', 'chat-source:chat', 'chat-idem:' + AUDITOR_KEY,
  ])
  // Replay with the same long key and the literal "null" goalId returns the stored record, creates nothing.
  const replay = await intake(env, { idempotencyKey: AUDITOR_KEY, goalId: 'null', title: 'Different title', request: 'Different request' })
  const replayData = expectOk(replay, 200)
  assert.equal(replayData.created, false)
  assert.equal(replayData.goal.id, first.goal.id)
  assert.equal(replayData.task.id, first.task.id)
  assert.equal(replayData.assignment.id, first.assignment.id)
  assert.equal(replayData.chatRef, first.chatRef)
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM goal').get().n, 1)
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM task').get().n, 1)
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM planning_assignments').get().n, 1)

  // Keys with LIKE wildcards/escapes (%, _, backslash) plus JSON-escaped quotes and apostrophes stay literal.
  const SPECIAL_KEY = 'chat:session-x:50%_off\\"q\'edge'
  const special = expectOk(await intake(env, { idempotencyKey: SPECIAL_KEY, title: 'Special key task' }), 201)
  assert.equal(special.created, true)
  const specialRow = db.prepare('SELECT * FROM planning_assignments WHERE id = ?').get(special.assignment.id)
  assert.ok(JSON.parse(specialRow.inputs).includes('chat-idem:' + SPECIAL_KEY), 'stored inputs must carry the literal special key')
  const specialReplay = expectOk(await intake(env, { idempotencyKey: SPECIAL_KEY, request: 'ignored on replay' }), 200)
  assert.equal(specialReplay.created, false)
  assert.equal(specialReplay.task.id, special.task.id)
  // Wildcard-like and superstring near-misses must NOT replay the special-key record.
  const nearMiss = expectOk(await intake(env, { idempotencyKey: 'chat:session-x:50Xoff\\"q\'edge', title: 'Wildcard near miss' }), 201)
  assert.equal(nearMiss.created, true)
  assert.notEqual(nearMiss.task.id, special.task.id)
  const superKey = expectOk(await intake(env, { idempotencyKey: SPECIAL_KEY + '-extended', title: 'Superstring key' }), 201)
  assert.equal(superKey.created, true)
  assert.notEqual(superKey.task.id, special.task.id)
  const specialReplay2 = expectOk(await intake(env, { idempotencyKey: SPECIAL_KEY }), 200)
  assert.equal(specialReplay2.task.id, special.task.id)

  // Prefix keys 'abc' and 'abcdef' are distinct; replaying 'abc' returns the original, not the superstring.
  const k1 = expectOk(await intake(env, { idempotencyKey: 'abc', title: 'Prefix key 1' }), 201)
  const k2 = expectOk(await intake(env, { idempotencyKey: 'abcdef', title: 'Prefix key 2' }), 201)
  assert.notEqual(k1.task.id, k2.task.id)
  const k1replay = expectOk(await intake(env, { idempotencyKey: 'abc' }), 200)
  assert.equal(k1replay.task.id, k1.task.id)

  // 6 creations: auditor, special, near-miss, superstring, abc, abcdef; replays created nothing.
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM task').get().n, 6)
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM goal').get().n, 6)
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM planning_assignments').get().n, 6)
})

test('optional string normalization: "", whitespace, "null", "undefined" and JSON null act as absent (intake, chat-update, MCP list)', async () => {
  const { env, db } = makeEnv({ seats: [{ sessionId: 's-idle-lead', roleId: LEAD_ROLE, observedStatus: 'idle' }] })

  // Every optional string blank -> defaults: pilot, rb/delivery-lap, new goal, derived title, dueAt now+8h,
  // source chat, assignTo self, no idempotency token.
  const blank = expectOk(await post(env, '/api/pm/intake', {
    request: 'Normalize optional blank strings',
    title: '', goalTitle: '   ', projectId: '', runbookId: '', goalId: '', dueAt: '', assignTo: '', sessionId: SELF, source: '', idempotencyKey: '',
  }), 201)
  assert.equal(blank.created, true)
  assert.equal(blank.goal.id, 'G-1')
  assert.equal(blank.goal.title, 'Normalize optional blank strings')
  assert.equal(blank.task.title, 'Normalize optional blank strings')
  assert.equal(blank.task.roleId, LEAD_ROLE)
  assert.equal(blank.assignment.runbookId, 'rb/delivery-lap')
  assert.equal(blank.chatRef, 'chat:chat:T-1')
  const dueDelta = Date.parse(blank.task.dueAt) - Date.now()
  assert.ok(dueDelta > 8 * 3600 * 1000 - 15000 && dueDelta <= 8 * 3600 * 1000 + 2000, `dueAt ~ now+8h, delta=${dueDelta}`)
  const blankTask = db.prepare('SELECT * FROM task WHERE id = ?').get(blank.task.id)
  assert.match(blankTask.brief, /runbook: rb\/delivery-lap@2026-12/)
  assert.match(blankTask.brief, /source: chat/)
  assert.match(blankTask.brief, /assignment: self/)
  const blankAsg = db.prepare('SELECT * FROM planning_assignments WHERE id = ?').get(blank.assignment.id)
  assert.deepEqual(JSON.parse(blankAsg.inputs), ['pm-task:T-1', 'runbook:rb/delivery-lap@2026-12', 'chat-source:chat'])

  // goalId literal "null" (what an agent actually sent) and JSON null both mean "create a new goal".
  const literalNull = expectOk(await post(env, '/api/pm/intake', {
    request: 'Literal null goal id', title: 'Literal null goal', goalId: 'null', goalTitle: 'undefined', runbookId: ' null ', dueAt: 'undefined', idempotencyKey: 'null', sessionId: SELF, assignTo: 'self', source: 'chat', projectId: 'proj-race-team',
  }), 201)
  assert.equal(literalNull.created, true)
  assert.equal(literalNull.goal.id, 'G-2')
  assert.equal(literalNull.task.goalId, 'G-2')
  assert.equal(literalNull.task.title, 'Literal null goal')
  assert.equal(literalNull.assignment.runbookId, 'rb/delivery-lap')
  assert.equal(literalNull.chatRef, `chat:chat:${literalNull.task.id}`)
  assert.equal(literalNull.task.ownerSession, SELF)
  const literalAsg = db.prepare('SELECT * FROM planning_assignments WHERE id = ?').get(literalNull.assignment.id)
  assert.ok(!JSON.parse(literalAsg.inputs).some((item) => item.startsWith('chat-idem:')), 'idempotencyKey:"null" must be absent')
  const jsonNull = expectOk(await post(env, '/api/pm/intake', {
    request: 'JSON null goal id', title: 'JSON null goal', goalId: null, sessionId: SELF,
  }), 201)
  assert.equal(jsonNull.created, true)
  assert.equal(jsonNull.goal.id, 'G-3')
  assert.equal(jsonNull.task.goalId, 'G-3')

  // Empty/"null" sessionId is absent: self needs a session; role-seat still works.
  const noSession = expectError(await post(env, '/api/pm/intake', { request: 'Empty session', assignTo: 'self', sessionId: '' }), 400, 'validation_failed')
  assert.ok(noSession.errors.some((m) => m.includes('sessionId')))
  const literalNoSession = expectError(await post(env, '/api/pm/intake', { request: 'Literal null session', assignTo: 'self', sessionId: 'null' }), 400, 'validation_failed')
  assert.ok(literalNoSession.errors.some((m) => m.includes('sessionId')))
  const seated = expectOk(await post(env, '/api/pm/intake', { request: 'Role seat with blank session', title: 'Role seat blank session', assignTo: 'role-seat', sessionId: '', runbookId: '' }), 201)
  assert.equal(seated.owner.sessionId, 's-idle-lead')
  assert.equal(seated.assignment.runbookId, 'rb/delivery-lap')

  // chat-update: empty/"null" optionals are absent (blank idem/assignment/session on a pure transition; blank note -> 400).
  const taskId = blank.task.id
  const started = expectOk(await post(env, '/api/pm/chat-update', { taskId, toStatus: 'in_progress', expectedRevision: 1, idempotencyKey: '', assignmentId: '', sessionId: '' }))
  assert.equal(started.task.status, 'in_progress')
  assert.equal(started.artifact, null)
  const noNote = expectError(await post(env, '/api/pm/chat-update', { taskId, sessionId: SELF, note: '', toStatus: '', kind: '', assignmentId: '', idempotencyKey: '' }), 400, 'validation_failed')
  assert.ok(noNote.errors.some((m) => m.includes('note or toStatus')))
  const noteNoSession = expectError(await post(env, '/api/pm/chat-update', { taskId, sessionId: 'null', kind: 'status', note: 'x' }), 400, 'validation_failed')
  assert.ok(noteNoSession.errors.some((m) => m.includes('sessionId')))
  const noted = expectOk(await post(env, '/api/pm/chat-update', { taskId, sessionId: SELF, kind: 'status', note: 'Blank optional strings on chat-update', assignmentId: '', idempotencyKey: '' }))
  assert.equal(noted.artifact.title, 'Chat status update: Normalize optional blank strings')
  assert.equal(noted.artifact.assignmentId, blank.assignment.id)

  // MCP project_task_list: blank/"null" filters are absent, not validation errors.
  const listed = await mcpTool(env, 'project_task_list', { projectId: '', status: '', ownerSession: 'null' }, { host: null })
  assert.equal(listed.isError, false, JSON.stringify(listed.structured))
  assert.equal(listed.structured.projectId, PILOT)
  assert.ok(listed.structured.tasks.some((task) => task.id === taskId))
})

// ---------------------------------------------------------------------------
// Hotfix #2 2026-12-17: a status note that names the task's current status is a
// no-op transition (no board command/event), still records artifact (+ evidence
// for kind result); expectedRevision is still checked; true invalid transitions
// stay rejected.
// ---------------------------------------------------------------------------
test('chat-update same-status: in_progress/review/blocked/done notes are no-op transitions (no board command/event); expectedRevision CAS; true invalid transitions still rejected', async () => {
  const { env, db } = makeEnv()

  // --- in_progress -> in_progress status note ---
  const created = expectOk(await intake(env), 201)
  const taskId = created.task.id
  const assignmentId = created.assignment.id
  expectOk(await post(env, '/api/pm/chat-update', { taskId, toStatus: 'in_progress', expectedRevision: 1, idempotencyKey: 's-start' }))
  const countCommands = () => db.prepare('SELECT COUNT(*) AS n FROM board_command WHERE task_id = ?').get(taskId).n
  const countEvents = () => db.prepare("SELECT COUNT(*) AS n FROM board_event WHERE entity_type = 'task' AND entity_id = ?").get(taskId).n
  const cmdBefore = countCommands()
  const evBefore = countEvents()
  assert.equal(cmdBefore, 1)

  const statusNote = 'Same-status status note: still in progress; endpoints patched.'
  const noop = expectOk(await post(env, '/api/pm/chat-update', { taskId, sessionId: SELF, toStatus: 'in_progress', kind: 'status', note: statusNote, expectedRevision: 2, idempotencyKey: 's-noop-1' }))
  assert.equal(noop.transitioned, false)
  assert.equal(noop.fromStatus, 'in_progress')
  assert.equal(noop.toStatus, 'in_progress')
  assert.equal(noop.task.status, 'in_progress')
  assert.equal(noop.task.revision, 2)
  assert.equal(noop.replayed, false)
  assert.ok(noop.artifact)
  assert.equal(noop.artifact.kind, 'lead_log')
  assert.equal(noop.artifact.assignmentId, assignmentId)
  assert.equal(noop.artifact.authorSession, SELF)
  assert.equal(noop.artifact.title, 'Chat status update: Chat→board intake verification')
  assert.equal(noop.artifact.bodyMd, statusNote)
  assert.equal(noop.artifact.structured.toStatus, 'in_progress')
  assert.equal(noop.artifact.structured.fromStatus, 'in_progress')
  assert.equal(noop.artifact.structured.chatIdem, 's-noop-1')
  assert.equal(noop.evidence, null)
  assert.equal(countCommands(), cmdBefore, 'same-status note must not create a board command')
  assert.equal(countEvents(), evBefore, 'same-status note must not create a board event')
  // Replay with the same idempotency key: same artifact, no duplicate, still no board command.
  const noopReplay = expectOk(await post(env, '/api/pm/chat-update', { taskId, sessionId: SELF, toStatus: 'in_progress', kind: 'status', note: 'different text on replay', expectedRevision: 2, idempotencyKey: 's-noop-1' }))
  assert.equal(noopReplay.transitioned, false)
  assert.equal(noopReplay.replayed, true)
  assert.equal(noopReplay.artifact.id, noop.artifact.id)
  assert.equal(noopReplay.artifact.bodyMd, statusNote)
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM planning_artifacts WHERE assignment_id = ?').get(assignmentId).n, 1)
  assert.equal(countCommands(), cmdBefore)
  // expectedRevision mismatch on a same-status call -> 409 cas_conflict, no artifact written.
  const stale = expectError(await post(env, '/api/pm/chat-update', { taskId, sessionId: SELF, toStatus: 'in_progress', kind: 'status', note: 'stale revision note', expectedRevision: 1, idempotencyKey: 's-noop-stale' }), 409, 'cas_conflict')
  assert.equal(stale.current.revision, 2)
  assert.equal(stale.current.status, 'in_progress')
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM planning_artifacts WHERE assignment_id = ?').get(assignmentId).n, 1)
  // expectedRevision omitted: allowed no-op.
  const noRev = expectOk(await post(env, '/api/pm/chat-update', { taskId, sessionId: SELF, toStatus: 'in_progress', kind: 'status', note: 'no revision supplied', idempotencyKey: 's-noop-norev' }))
  assert.equal(noRev.transitioned, false)
  assert.ok(noRev.artifact)
  // Pure same-status (no note): 200 no-op with no artifact/evidence and no board command.
  const pure = expectOk(await post(env, '/api/pm/chat-update', { taskId, toStatus: 'in_progress', expectedRevision: 2 }))
  assert.equal(pure.transitioned, false)
  assert.equal(pure.fromStatus, 'in_progress')
  assert.equal(pure.toStatus, 'in_progress')
  assert.equal(pure.artifact, null)
  assert.equal(pure.evidence, null)
  assert.equal(countCommands(), cmdBefore)

  // --- review -> review result note: artifact + chat-result evidence, no board command/event ---
  const review = expectOk(await post(env, '/api/pm/chat-update', { taskId, toStatus: 'review', expectedRevision: 2, idempotencyKey: 's-review' }))
  assert.equal(review.transitioned, true)
  assert.equal(review.task.revision, 3)
  const cmdReview = countCommands()
  const evReview = countEvents()
  assert.equal(cmdReview, cmdBefore + 1)
  const reviewNote = 'Same-status review result note: verification complete while already in review.'
  const reviewNoop = expectOk(await post(env, '/api/pm/chat-update', { taskId, sessionId: SELF, toStatus: 'review', kind: 'result', note: reviewNote, expectedRevision: 3, idempotencyKey: 's-noop-review' }))
  assert.equal(reviewNoop.transitioned, false)
  assert.equal(reviewNoop.fromStatus, 'review')
  assert.equal(reviewNoop.toStatus, 'review')
  assert.equal(reviewNoop.task.status, 'review')
  assert.equal(reviewNoop.task.revision, 3)
  assert.equal(reviewNoop.artifact.structured.kind, 'result')
  assert.equal(reviewNoop.artifact.structured.toStatus, 'review')
  assert.equal(reviewNoop.evidence.kind, 'chat-result')
  assert.equal(reviewNoop.evidence.path, `planning-artifact:${reviewNoop.artifact.id}`)
  assert.equal(reviewNoop.evidence.digest, sha256(reviewNote))
  assert.equal(reviewNoop.evidence.verification, 'unverified')
  assert.equal(reviewNoop.evidence.producedBy, SELF)
  assert.equal(countCommands(), cmdReview, 'review->review result note must not create a board command')
  assert.equal(countEvents(), evReview, 'review->review result note must not create a board event')
  // Replay reuses both artifact and evidence.
  const reviewReplay = expectOk(await post(env, '/api/pm/chat-update', { taskId, sessionId: SELF, toStatus: 'review', kind: 'result', note: reviewNote, expectedRevision: 3, idempotencyKey: 's-noop-review' }))
  assert.equal(reviewReplay.transitioned, false)
  assert.equal(reviewReplay.replayed, true)
  assert.equal(reviewReplay.artifact.id, reviewNoop.artifact.id)
  assert.equal(reviewReplay.evidence.id, reviewNoop.evidence.id)
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM evidence WHERE task_id = ?').get(taskId).n, 1)

  // --- blocked -> blocked question note on a second task ---
  const second = expectOk(await intake(env, { idempotencyKey: 's-second', title: 'Blocked same-status task' }), 201)
  const task2 = second.task.id
  expectOk(await post(env, '/api/pm/chat-update', { taskId: task2, toStatus: 'in_progress', expectedRevision: 1, idempotencyKey: 's2-start' }))
  expectOk(await post(env, '/api/pm/chat-update', { taskId: task2, toStatus: 'blocked', expectedRevision: 2, idempotencyKey: 's2-blocked' }))
  const cmd2 = db.prepare('SELECT COUNT(*) AS n FROM board_command WHERE task_id = ?').get(task2).n
  const ev2 = db.prepare("SELECT COUNT(*) AS n FROM board_event WHERE entity_type = 'task' AND entity_id = ?").get(task2).n
  const blockedNoop = expectOk(await post(env, '/api/pm/chat-update', { taskId: task2, sessionId: SELF, toStatus: 'blocked', kind: 'question', note: 'Blocked question: still blocked, waiting on owner.', expectedRevision: 3, idempotencyKey: 's2-noop' }))
  assert.equal(blockedNoop.transitioned, false)
  assert.equal(blockedNoop.fromStatus, 'blocked')
  assert.equal(blockedNoop.toStatus, 'blocked')
  assert.equal(blockedNoop.artifact.structured.kind, 'question')
  assert.equal(blockedNoop.artifact.structured.toStatus, 'blocked')
  assert.equal(blockedNoop.evidence, null)
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM board_command WHERE task_id = ?').get(task2).n, cmd2)
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM board_event WHERE entity_type = 'task' AND entity_id = ?").get(task2).n, ev2)

  // --- done -> done: idempotent no-op without re-demanding ownerAccepted/evidence; a closing note is still recorded ---
  const third = expectOk(await intake(env, { idempotencyKey: 's-third', title: 'Done same-status task' }), 201)
  const task3 = third.task.id
  expectOk(await post(env, '/api/pm/chat-update', { taskId: task3, toStatus: 'in_progress', expectedRevision: 1, idempotencyKey: 's3-start' }))
  expectOk(await post(env, '/api/pm/chat-update', { taskId: task3, sessionId: SELF, kind: 'result', note: 'Review result for same-status test.', toStatus: 'review', expectedRevision: 2, idempotencyKey: 's3-review' }))
  const t3Acceptance = await ownerAcceptTask(env, db, task3, { decisionId: 'dec-s3', requestId: 'req-s3', approvalId: 'ar-s3' })
  const done = expectOk(await post(env, '/api/pm/chat-update', { taskId: task3, sessionId: SELF, kind: 'status', note: 'Closing with the frozen evidence set.', toStatus: 'done', ownerAccepted: true, ownerDecision: { decisionId: t3Acceptance.decisionId, subjectDigest: t3Acceptance.subjectDigest }, expectedRevision: 3, idempotencyKey: 's3-done' }))
  assert.equal(done.transitioned, true)
  assert.equal(done.task.status, 'done')
  assert.equal(done.task.revision, 4)
  const doneAt = db.prepare('SELECT done_at FROM task WHERE id = ?').get(task3).done_at
  const cmd3 = db.prepare('SELECT COUNT(*) AS n FROM board_command WHERE task_id = ?').get(task3).n
  const ev3 = db.prepare("SELECT COUNT(*) AS n FROM board_event WHERE entity_type = 'task' AND entity_id = ?").get(task3).n
  const art3 = db.prepare('SELECT COUNT(*) AS n FROM planning_artifacts WHERE assignment_id = ?').get(third.assignment.id).n
  // No ownerAccepted supplied: done->done is already terminal, so no 403 and no done evidence gate.
  const doneNoop = expectOk(await post(env, '/api/pm/chat-update', { taskId: task3, sessionId: SELF, toStatus: 'done', kind: 'status', note: 'Closing note after done', expectedRevision: 4, idempotencyKey: 's3-noop-done' }))
  assert.equal(doneNoop.transitioned, false)
  assert.equal(doneNoop.fromStatus, 'done')
  assert.equal(doneNoop.toStatus, 'done')
  assert.equal(doneNoop.task.status, 'done')
  assert.equal(doneNoop.task.revision, 4)
  assert.equal(doneNoop.artifact.title, 'Chat status update: Done same-status task')
  assert.equal(doneNoop.evidence, null)
  assert.equal(db.prepare('SELECT done_at FROM task WHERE id = ?').get(task3).done_at, doneAt, 'done_at must not change on done->done no-op')
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM board_command WHERE task_id = ?').get(task3).n, cmd3)
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM board_event WHERE entity_type = 'task' AND entity_id = ?").get(task3).n, ev3)
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM planning_artifacts WHERE assignment_id = ?').get(third.assignment.id).n, art3 + 1)
  const staleDone = expectError(await post(env, '/api/pm/chat-update', { taskId: task3, sessionId: SELF, toStatus: 'done', kind: 'status', note: 'stale done note', expectedRevision: 3, idempotencyKey: 's3-noop-stale' }), 409, 'cas_conflict')
  assert.equal(staleDone.current.revision, 4)
  // done -> review is still an invalid transition (done is terminal except archived).
  const reopen = expectError(await post(env, '/api/pm/chat-update', { taskId: task3, sessionId: SELF, toStatus: 'review', expectedRevision: 4, idempotencyKey: 's3-reopen' }), 409, 'invalid_transition')
  assert.equal(reopen.from, 'done')
  assert.equal(reopen.to, 'review')
  assert.equal(db.prepare('SELECT status FROM task WHERE id = ?').get(task3).status, 'done')

  // --- true invalid transitions on an assigned task remain rejected ---
  const fourth = expectOk(await intake(env, { idempotencyKey: 's-fourth', title: 'Invalid transition task' }), 201)
  const task4 = fourth.task.id
  // Non-done invalid transition: board refusal happens before the note is written -> no artifact/evidence/command.
  const badReview = expectError(await post(env, '/api/pm/chat-update', { taskId: task4, sessionId: SELF, toStatus: 'review', kind: 'status', note: 'must not be recorded', expectedRevision: 1, idempotencyKey: 's4-bad-review' }), 409, 'invalid_transition')
  assert.equal(badReview.from, 'assigned')
  assert.equal(badReview.to, 'review')
  assert.equal(db.prepare('SELECT status FROM task WHERE id = ?').get(task4).status, 'assigned')
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM planning_artifacts WHERE assignment_id = ?').get(fourth.assignment.id).n, 0)
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM evidence WHERE task_id = ?').get(task4).n, 0)
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM board_command WHERE task_id = ?').get(task4).n, 0)
  // assigned -> done with ownerAccepted + bound ownerDecision: a status artifact is created, the board refuses, and no evidence is added (frozen set).
  expectOk(await post(env, '/api/pm/evidence', { taskId: task4, kind: 'manual-evidence', digest: HEX, producedBy: 'session-checker' }), 201)
  const t4Acceptance = await ownerAcceptTask(env, db, task4, { decisionId: 'dec-s4', requestId: 'req-s4', approvalId: 'ar-s4' })
  const badDone = await post(env, '/api/pm/chat-update', { taskId: task4, sessionId: SELF, toStatus: 'done', kind: 'status', note: 'must not transition', ownerAccepted: true, ownerDecision: { decisionId: t4Acceptance.decisionId, subjectDigest: t4Acceptance.subjectDigest }, expectedRevision: 1, idempotencyKey: 's4-bad-done' })
  expectError(badDone, 409, 'invalid_transition')
  assert.equal(badDone.data.from, 'assigned')
  assert.equal(badDone.data.to, 'done')
  assert.ok(badDone.data.artifact)
  assert.equal(badDone.data.evidence ?? null, null, 'done must not add evidence after acceptance')
  assert.equal(db.prepare('SELECT status FROM task WHERE id = ?').get(task4).status, 'assigned')
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM evidence WHERE task_id = ?').get(task4).n, 1)
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM board_command WHERE task_id = ?').get(task4).n, 0)
})

test('chat-update replay safety: replaying a same-status no-op note after the task moved never re-opens it; a real transition key still replays', async () => {
  const { env, db } = makeEnv()
  const created = expectOk(await intake(env, { idempotencyKey: 'r-noop-intake' }), 201)
  const taskId = created.task.id
  expectOk(await post(env, '/api/pm/chat-update', { taskId, toStatus: 'in_progress', expectedRevision: 1, idempotencyKey: 'r-noop-start' }))

  const note = 'Still in progress (no-op note with idempotency key).'
  const noop = expectOk(await post(env, '/api/pm/chat-update', { taskId, sessionId: SELF, toStatus: 'in_progress', kind: 'status', note, expectedRevision: 2, idempotencyKey: 'r-noop-note' }))
  assert.equal(noop.transitioned, false)
  assert.equal(noop.artifact.structured.fromStatus, 'in_progress')
  assert.equal(noop.artifact.structured.toStatus, 'in_progress')
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM board_command WHERE task_id = ?').get(taskId).n, 1, 'no-op note adds no board command')

  // Task moves on: in_progress -> review (rev 3) under a different key.
  const moved = expectOk(await post(env, '/api/pm/chat-update', { taskId, toStatus: 'review', expectedRevision: 2, idempotencyKey: 'r-noop-review' }))
  assert.equal(moved.transitioned, true)
  assert.equal(moved.task.status, 'review')
  assert.equal(moved.task.revision, 3)

  // Replaying the old no-op key (no expectedRevision) stays a no-op and must NOT move review -> in_progress.
  const replayNoRev = expectOk(await post(env, '/api/pm/chat-update', { taskId, sessionId: SELF, toStatus: 'in_progress', kind: 'status', note, idempotencyKey: 'r-noop-note' }))
  assert.equal(replayNoRev.transitioned, false)
  assert.equal(replayNoRev.task.status, 'review')
  assert.equal(replayNoRev.task.revision, 3)
  assert.equal(replayNoRev.replayed, true)
  assert.equal(replayNoRev.artifact.id, noop.artifact.id)
  assert.equal(replayNoRev.fromStatus, 'review')
  assert.equal(replayNoRev.toStatus, 'review')
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM board_command WHERE task_id = ?').get(taskId).n, 2, 'replay of the no-op adds no board command')
  assert.equal(db.prepare('SELECT status FROM task WHERE id = ?').get(taskId).status, 'review')

  // Replaying it with the now-stale expectedRevision 2 -> 409 cas_conflict; still no reopen/artifact duplication.
  const replayStale = expectError(await post(env, '/api/pm/chat-update', { taskId, sessionId: SELF, toStatus: 'in_progress', kind: 'status', note, expectedRevision: 2, idempotencyKey: 'r-noop-note' }), 409, 'cas_conflict')
  assert.equal(replayStale.current.status, 'review')
  assert.equal(replayStale.current.revision, 3)
  assert.equal(db.prepare('SELECT status FROM task WHERE id = ?').get(taskId).status, 'review')
  assert.equal(db.prepare('SELECT revision FROM task WHERE id = ?').get(taskId).revision, 3)
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM planning_artifacts WHERE assignment_id = ?').get(created.assignment.id).n, 1)

  // Sanity: replaying the real review transition key (toStatus now equals the current status) still reports the stored replay.
  const replayReview = expectOk(await post(env, '/api/pm/chat-update', { taskId, toStatus: 'review', expectedRevision: 2, idempotencyKey: 'r-noop-review' }))
  assert.equal(replayReview.transitioned, true)
  assert.equal(replayReview.replayed, true)
  assert.equal(replayReview.fromStatus, 'in_progress')
  assert.equal(replayReview.toStatus, 'review')
  assert.equal(replayReview.task.revision, 3)
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM board_command WHERE task_id = ?').get(taskId).n, 2)
})
