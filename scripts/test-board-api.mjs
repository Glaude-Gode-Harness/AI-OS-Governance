import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import { createBoardApi, sqliteAdapter } from '../integrations/board-api/board-api.mjs'

const ROOT = new URL('..', import.meta.url).pathname
const P1 = readFileSync(`${ROOT}db/0025_work_record.sql`, 'utf8')
const P2 = readFileSync(`${ROOT}db/0027_board_automation.sql`, 'utf8')
const HOST = 'host-test'
const HEX = 'a'.repeat(64)

function makeDb() {
  const db = new DatabaseSync(':memory:')
  db.exec('PRAGMA foreign_keys = ON;')
  db.exec(P1)
  db.exec(P2)
  db.prepare("INSERT INTO project (id, name, slug, owner, revision, created_at, updated_at) VALUES ('p1','Pilot','pilot','rt/owner',1,'t','t')").run()
  db.prepare("INSERT INTO project (id, name, slug, owner, revision, created_at, updated_at) VALUES ('p2','Other','other','rt/owner',1,'t','t')").run()
  const insTask = db.prepare("INSERT INTO task (id, project_id, title, status, owner_session, revision, created_at, updated_at) VALUES (?,?,?,?,?,1,'t','t')")
  insTask.run('t1', 'p1', 'Task 1', 'assigned', 'session-1')
  insTask.run('t2', 'p1', 'Task 2', 'assigned', 'session-2')
  insTask.run('t-gate', 'p1', 'Gate task', 'review', 'session-3')
  insTask.run('t-other', 'p2', 'Other project task', 'assigned', 'session-4')
  return db
}

function harness(db, nowRef) {
  const adapter = sqliteAdapter(db)
  const api = createBoardApi({ now: () => nowRef.now })
  const env = { HOST_TOKEN: HOST, BOARD_DB_ADAPTER: adapter }
  async function call(method, path, body, headers = {}) {
    const request = new Request(`https://board.test${path}`, {
      method,
      headers: { 'content-type': 'application/json', 'x-host-token': HOST, ...headers },
      body: body === undefined ? undefined : JSON.stringify(body),
    })
    const response = await api(request, env)
    return { status: response.status, data: await response.json() }
  }
  return { adapter, env, call }
}

async function enable({ call }) {
  const enabled = await call('PUT', '/api/board/config', { key: 'enabled', value: 1 })
  assert.equal(enabled.status, 200)
  const pilot = await call('PUT', '/api/board/config', { key: 'pilot_project_id', value: 'p1' })
  assert.equal(pilot.status, 200)
}

function transition({ call }, over = {}) {
  const body = {
    idempotencyKey: `cmd-${Math.random().toString(16).slice(2)}`,
    taskId: 't1', toStatus: 'in_progress', expectedRevision: 1, actor: 'host', ...over,
  }
  return call('POST', '/api/board/command', body).then((r) => ({ ...r, body }))
}

test('auth: host token required for every board route; owner approval requires the owner header', async () => {
  const db = makeDb()
  const now = { now: '2026-12-16T01:00:00.000Z' }
  const { env, call } = harness(db, now)
  const request = new Request('https://board.test/api/board/config', { headers: {} })
  const api = createBoardApi({ now: () => now.now })
  const denied = await api(request, env)
  assert.equal(denied.status, 403)

  await enable({ call })
  const noOwner = await call('POST', '/api/board/approval-request', { id: 'ar1', requestId: 'r1', taskId: 't1', scope: 'E3', subjectDigest: HEX, requestedBy: 'lead', requiredOutcome: 'approve' })
  assert.equal(noOwner.status, 201)
  const attempt = await call('POST', '/api/board/approval-decision', { approvalRequestId: 'ar1', decisionId: 'd1', outcome: 'approve', rationale: 'ok' })
  assert.equal(attempt.status, 403)
  assert.equal(attempt.data.error, 'owner_approval_required')
})

test('transition: CAS + idempotency + invalid transition + pilot/disabled + evidence gate', async () => {
  const db = makeDb()
  const now = { now: '2026-12-16T01:00:00.000Z' }
  const { call } = harness(db, now)

  const disabled = await transition({ call })
  assert.equal(disabled.status, 409)
  assert.equal(disabled.data.error, 'automation_disabled')
  await enable({ call })

  const other = await transition({ call }, { taskId: 't-other' })
  assert.equal(other.status, 409)
  assert.equal(other.data.error, 'pilot_project_only')

  const invalid = await transition({ call }, { taskId: 't1', toStatus: 'done' })
  assert.equal(invalid.status, 409)
  assert.equal(invalid.data.error, 'invalid_transition')

  const badRevision = await transition({ call }, { expectedRevision: 99 })
  assert.equal(badRevision.status, 409)
  assert.equal(badRevision.data.error, 'cas_conflict')

  const ok = await transition({ call })
  assert.equal(ok.status, 200)
  assert.equal(ok.data.ok, true)
  assert.equal(ok.data.to, 'in_progress')
  assert.equal(ok.data.revision, 2)
  const task = { ...db.prepare("SELECT status, revision, updated_at FROM task WHERE id='t1'").get() }
  assert.deepEqual(task, { status: 'in_progress', revision: 2, updated_at: now.now })
  const events = db.prepare("SELECT COUNT(*) AS n FROM board_event WHERE entity_id='t1' AND event_type='status'").get()
  assert.equal(events.n, 1)

  // Replaying the same idempotency key returns the stored result and changes nothing.
  const replay = await call('POST', '/api/board/command', ok.body)
  assert.equal(replay.status, 200)
  assert.equal(replay.data.replayed, true)
  assert.equal(db.prepare("SELECT revision FROM task WHERE id='t1'").get().revision, 2)
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM board_event WHERE entity_id='t1' AND event_type='status'").get().n, 1)

  // done without evidence is refused; done with evidence ALSO requires a bound ownerDecision over the frozen evidence set.
  const doneNoEvidence = await transition({ call }, { taskId: 't-gate', toStatus: 'done', expectedRevision: 1 })
  assert.equal(doneNoEvidence.status, 409)
  assert.equal(doneNoEvidence.data.error, 'done_requires_evidence')
  db.prepare("INSERT INTO evidence (id, task_id, kind, digest, produced_by, produced_at, created_at) VALUES ('ev-gate','t-gate','test',?,'s','t','t')").run(HEX)
  // Boundary: done with evidence but no ownerDecision -> 403.
  const doneUnbound = await transition({ call }, { taskId: 't-gate', toStatus: 'done', expectedRevision: 1 })
  assert.equal(doneUnbound.status, 403)
  assert.equal(doneUnbound.data.error, 'owner_decision_required')
  assert.equal(db.prepare("SELECT status FROM task WHERE id='t-gate'").get().status, 'review')
  // Owner approves the task-scope acceptance subject over the frozen evidence set.
  const acceptanceDigest = createHash('sha256').update(JSON.stringify([
    'race-team-acceptance@1', 't-gate', [['ev-gate', 'test', null, HEX]],
  ]), 'utf8').digest('hex')
  db.prepare("INSERT INTO approval_request (id, request_id, task_id, scope, subject_digest, requested_by, required_outcome, status, created_at) VALUES ('ar-gate','req-gate','t-gate','task',?,'lead','approve','pending','t')").run(acceptanceDigest)
  db.prepare("INSERT INTO decision (id, task_id, outcome, subject_digest, decided_by, decided_by_kind, approval_ref, rationale, decided_at, created_at) VALUES ('dec-gate','t-gate','approve',?,'rt/owner','human','req-gate','owner accepts the frozen evidence set','t','t')").run(acceptanceDigest)
  db.prepare("UPDATE approval_request SET status='approved', decision_id='dec-gate', decided_at='t' WHERE id='ar-gate'").run()
  // Wrong supplied digest -> refused at the boundary.
  const doneWrongDigest = await transition({ call }, { taskId: 't-gate', toStatus: 'done', expectedRevision: 1, ownerDecision: { decisionId: 'dec-gate', subjectDigest: 'b'.repeat(64) } })
  assert.equal(doneWrongDigest.status, 403)
  assert.equal(doneWrongDigest.data.error, 'owner_decision_digest_mismatch')
  // Evidence added after the decision changes the frozen set -> refused (separate review task; evidence is append-only).
  db.prepare("INSERT INTO task (id, project_id, title, status, owner_session, revision, created_at, updated_at) VALUES ('t-stale','p1','Stale acceptance','review','session-3',1,'t','t')").run()
  db.prepare("INSERT INTO evidence (id, task_id, kind, digest, produced_by, produced_at, created_at) VALUES ('ev-stale','t-stale','test',?,'s','t','t')").run(HEX)
  const staleDigest = createHash('sha256').update(JSON.stringify([
    'race-team-acceptance@1', 't-stale', [['ev-stale', 'test', null, HEX]],
  ]), 'utf8').digest('hex')
  db.prepare("INSERT INTO approval_request (id, request_id, task_id, scope, subject_digest, requested_by, required_outcome, status, created_at) VALUES ('ar-stale','req-stale','t-stale','task',?,'lead','approve','pending','t')").run(staleDigest)
  db.prepare("INSERT INTO decision (id, task_id, outcome, subject_digest, decided_by, decided_by_kind, approval_ref, rationale, decided_at, created_at) VALUES ('dec-stale','t-stale','approve',?,'rt/owner','human','req-stale','owner accepts the frozen evidence set','t','t')").run(staleDigest)
  db.prepare("UPDATE approval_request SET status='approved', decision_id='dec-stale', decided_at='t' WHERE id='ar-stale'").run()
  db.prepare("INSERT INTO evidence (id, task_id, kind, digest, produced_by, produced_at, created_at) VALUES ('ev-stale-2','t-stale','test',?,'s','t','t')").run(HEX)
  const doneStaleSet = await transition({ call }, { taskId: 't-stale', toStatus: 'done', expectedRevision: 1, ownerDecision: { decisionId: 'dec-stale', subjectDigest: staleDigest } })
  assert.equal(doneStaleSet.status, 403)
  assert.equal(doneStaleSet.data.error, 'owner_decision_subject_mismatch')
  assert.equal(db.prepare("SELECT status FROM task WHERE id='t-stale'").get().status, 'review')
  // Bound ownerDecision over the frozen evidence set -> allowed (review -> done).
  const done = await transition({ call }, { taskId: 't-gate', toStatus: 'done', expectedRevision: 1, ownerDecision: { decisionId: 'dec-gate', subjectDigest: acceptanceDigest } })
  assert.equal(done.status, 200)
  assert.equal(done.data.to, 'done')
})

test('WIP: 5 in_progress per project and 25 open per pilot board enforced atomically', async () => {
  const db = makeDb()
  const now = { now: '2026-12-16T01:00:00.000Z' }
  const { call } = harness(db, now)
  await enable({ call })
  const ins = db.prepare("INSERT INTO task (id, project_id, title, status, revision, created_at, updated_at) VALUES (?, 'p1', ?, 'assigned', 1, 't', 't')")
  for (let i = 1; i <= 6; i += 1) ins.run(`w${i}`, `wip ${i}`)
  // t1 + t2 + t-gate + w1..w6 = 10 open in p1.
  for (let i = 1; i <= 5; i += 1) {
    const res = await transition({ call }, { taskId: `w${i}`, expectedRevision: 1 })
    assert.equal(res.status, 200, JSON.stringify(res.data))
  }
  const sixth = await transition({ call }, { taskId: 'w6', expectedRevision: 1 })
  assert.equal(sixth.status, 409)
  assert.equal(sixth.data.error, 'wip_denied')
  assert.equal(sixth.data.scope, 'in_progress')
  assert.equal(db.prepare("SELECT status FROM task WHERE id='w6'").get().status, 'assigned')

  // OPEN INVENTORY is reported only and never blocks already-admitted work: a fresh DB
  // with open inventory far above the inventory limit still advances an assignment.
  const db2 = makeDb()
  const now2 = { now: '2026-12-16T01:00:00.000Z' }
  const h2 = harness(db2, now2)
  await enable(h2)
  const ins2 = db2.prepare("INSERT INTO task (id, project_id, title, status, revision, created_at, updated_at) VALUES (?, 'p1', ?, 'assigned', 1, 't', 't')")
  for (let i = 1; i <= 30; i += 1) ins2.run(`o${i}`, `open ${i}`)
  db2.prepare("UPDATE board_automation_config SET value_json='5' WHERE key='wip_open_board'").run()
  const openCount = db2.prepare("SELECT COUNT(*) AS n FROM task WHERE project_id='p1' AND status IN ('assigned','in_progress','blocked','review')").get().n
  assert.ok(openCount > 5, 'open inventory exceeds the inventory limit')
  const allowed = await transition(h2, { taskId: 't1', toStatus: 'in_progress', expectedRevision: 1 })
  assert.equal(allowed.status, 200, JSON.stringify(allowed.data))
})

test('capacity model (rf_58500239f9924362bcf0be4b): velocity entitlement caps execution; review/blocked release capacity; blocked restore respects velocity; simultaneous starts are atomic', async () => {
  const db = makeDb()
  db.exec('CREATE TABLE velocity_setting (project_id TEXT PRIMARY KEY, max_agents INTEGER NOT NULL)')
  db.prepare("INSERT INTO velocity_setting (project_id, max_agents) VALUES ('p1', 2)").run()
  const now = { now: '2026-12-16T01:00:00.000Z' }
  const { call } = harness(db, now)
  await enable({ call })
  const ins = db.prepare("INSERT INTO task (id, project_id, title, status, revision, created_at, updated_at) VALUES (?, 'p1', ?, ?, 1, 't', 't')")
  for (let i = 1; i <= 28; i += 1) ins.run(`o${i}`, `open ${i}`, 'assigned')
  ins.run('b1', 'parked', 'blocked')
  db.prepare("UPDATE board_automation_config SET value_json='5' WHERE key='wip_open_board'").run()
  // (1) existing assignments advance although open inventory is far above the inventory limit.
  const t1 = await transition({ call }, { taskId: 't1', toStatus: 'in_progress', expectedRevision: 1 })
  assert.equal(t1.status, 200, JSON.stringify(t1.data))
  const t2 = await transition({ call }, { taskId: 't2', toStatus: 'in_progress', expectedRevision: 1 })
  assert.equal(t2.status, 200, JSON.stringify(t2.data))
  // velocity entitlement (max_agents 2) reached: a third start is refused with velocity details.
  const capped = await transition({ call }, { taskId: 'o1', toStatus: 'in_progress', expectedRevision: 1 })
  assert.equal(capped.status, 409)
  assert.equal(capped.data.error, 'wip_denied')
  assert.equal(capped.data.scope, 'in_progress')
  assert.equal(capped.data.control, 'velocity')
  assert.equal(capped.data.limit, 2)
  assert.equal(capped.data.source, 'velocity_setting.max_agents')
  // (2) awaiting-owner (review) releases execution capacity.
  const review = await transition({ call }, { taskId: 't1', toStatus: 'review', expectedRevision: 2 })
  assert.equal(review.status, 200, JSON.stringify(review.data))
  const o1 = await transition({ call }, { taskId: 'o1', toStatus: 'in_progress', expectedRevision: 1 })
  assert.equal(o1.status, 200, JSON.stringify(o1.data))
  // (2/3) blocked releases execution capacity; restoring a blocked task respects available velocity.
  const block = await transition({ call }, { taskId: 'o1', toStatus: 'blocked', expectedRevision: 2 })
  assert.equal(block.status, 200, JSON.stringify(block.data))
  const restore = await transition({ call }, { taskId: 'b1', toStatus: 'in_progress', expectedRevision: 1 })
  assert.equal(restore.status, 200, JSON.stringify(restore.data))
  const overAfterRestore = await transition({ call }, { taskId: 'o2', toStatus: 'in_progress', expectedRevision: 1 })
  assert.equal(overAfterRestore.status, 409)
  assert.equal(overAfterRestore.data.error, 'wip_denied')
  // (5) simultaneous starts cannot exceed capacity: free one slot, then two concurrent starts.
  const blockT2 = await transition({ call }, { taskId: 't2', toStatus: 'blocked', expectedRevision: 2 })
  assert.equal(blockT2.status, 200, JSON.stringify(blockT2.data))
  const [a, b] = await Promise.all([
    transition({ call }, { taskId: 'o3', toStatus: 'in_progress', expectedRevision: 1 }),
    transition({ call }, { taskId: 'o4', toStatus: 'in_progress', expectedRevision: 1 }),
  ])
  assert.deepEqual([a.status, b.status].sort((x, y) => x - y), [200, 409])
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM task WHERE project_id='p1' AND status='in_progress'").get().n, 2, 'never exceeds velocity capacity')
})

test('notifications: idempotent create, pending list, delivered receipt final, lease + cursor + events', async () => {
  const db = makeDb()
  const now = { now: '2026-12-16T01:00:00.000Z' }
  const { call } = harness(db, now)
  await enable({ call })

  const n = await call('POST', '/api/board/notification', { id: 'n1', eventSeq: 1, taskId: 't1', sessionId: 'session-1', kind: 'task_assigned', idempotencyKey: 'ev1:task_assigned:session-1', payload: { taskId: 't1' } })
  assert.equal(n.status, 201)
  const again = await call('POST', '/api/board/notification', { id: 'n1b', eventSeq: 1, taskId: 't1', sessionId: 'session-1', kind: 'task_assigned', idempotencyKey: 'ev1:task_assigned:session-1' })
  assert.equal(again.status, 201)
  assert.equal(again.data.notification.id, 'n1')
  const pending = await call('GET', '/api/board/notifications?status=pending')
  assert.equal(pending.data.notifications.length, 1)

  const receipt = await call('POST', '/api/board/notification/receipt', { id: 'n1', status: 'delivered', attempts: 1, messageId: 'm1' })
  assert.equal(receipt.status, 200)
  assert.equal(receipt.data.notification.status, 'delivered')
  assert.equal(receipt.data.notification.delivered_at, now.now)
  const final = await call('POST', '/api/board/notification/receipt', { id: 'n1', status: 'failed', error: 'late' })
  assert.equal(final.status, 409)
  assert.equal(final.data.error, 'receipt_final')

  const lease1 = await call('POST', '/api/board/lease', { consumer: 'host', ttlSeconds: 30 })
  assert.equal(lease1.status, 200)
  assert.equal(lease1.data.lease.consumer, 'host')
  const leaseHeld = await call('POST', '/api/board/lease', { consumer: 'host', ttlSeconds: 30 })
  assert.equal(leaseHeld.status, 409)
  assert.equal(leaseHeld.data.error, 'lease_held')
  const cursor = await call('POST', '/api/board/cursor', { consumer: 'host', lastEventSeq: 0 })
  assert.equal(cursor.status, 200)
  now.now = '2026-12-16T01:00:31.000Z'
  const lease2 = await call('POST', '/api/board/lease', { consumer: 'host', ttlSeconds: 30 })
  assert.equal(lease2.status, 200)

  await transition({ call })
  const events = await call('GET', '/api/board/events?after=0&limit=10')
  assert.equal(events.status, 200)
  assert.ok(events.data.events.some((e) => e.entity_id === 't1' && e.event_type === 'status'))
})

test('approval: owner decision is bound to request id + subject digest and recorded as human rt/owner', async () => {
  const db = makeDb()
  const now = { now: '2026-12-16T01:00:00.000Z' }
  const { call } = harness(db, now)
  await enable({ call })
  const own = { 'x-owner-approval': 'rt/owner' }
  const req = await call('POST', '/api/board/approval-request', { id: 'ar1', requestId: 'req-1', taskId: 't1', scope: 'E3', subjectDigest: HEX, requestedBy: 'lead', requiredOutcome: 'approve' })
  assert.equal(req.status, 201)
  const decided = await call('POST', '/api/board/approval-decision', {
    approvalRequestId: 'ar1', decisionId: 'd1', outcome: 'approve', rationale: 'approved migration',
    decidedBy: 'agent-evil', decidedByKind: 'agent',
  }, own)
  assert.equal(decided.status, 200, JSON.stringify(decided.data))
  assert.equal(decided.data.status, 'approved')
  assert.equal(decided.data.subjectDigest, HEX)
  const request = { ...db.prepare("SELECT status, decision_id, decided_at FROM approval_request WHERE id='ar1'").get() }
  assert.deepEqual(request, { status: 'approved', decision_id: 'd1', decided_at: now.now })
  const decision = { ...db.prepare("SELECT outcome, subject_digest, decided_by, decided_by_kind, approval_ref FROM decision WHERE id='d1'").get() }
  assert.deepEqual(decision, { outcome: 'approve', subject_digest: HEX, decided_by: 'rt/owner', decided_by_kind: 'human', approval_ref: 'req-1' })
  const second = await call('POST', '/api/board/approval-decision', { approvalRequestId: 'ar1', decisionId: 'd2', outcome: 'return', rationale: 'late' }, own)
  assert.equal(second.status, 409)
  assert.equal(second.data.error, 'approval_request_final')
})

test('config: GET returns seeded config and PUT updates a value', async () => {
  const db = makeDb()
  const now = { now: '2026-12-16T01:00:00.000Z' }
  const { call } = harness(db, now)
  const before = await call('GET', '/api/board/config')
  assert.equal(before.status, 200)
  assert.equal(before.data.config.wip_in_progress_per_project, 5)
  await call('PUT', '/api/board/config', { key: 'idle_minutes', value: 10 })
  const after = await call('GET', '/api/board/config')
  assert.equal(after.data.config.idle_minutes, 10)
})

test('projects endpoint: returns the DB board projection with per-status task and goal counts', async () => {
  const db = makeDb()
  db.prepare("INSERT INTO goal (id, project_id, title, status, revision, created_at, updated_at) VALUES ('g1','p1','Goal','active',1,'t','t')").run()
  const now = { now: '2026-12-16T01:00:00.000Z' }
  const { call } = harness(db, now)
  const res = await call('GET', '/api/board/projects')
  assert.equal(res.status, 200)
  assert.equal(res.data.ok, true)
  assert.deepEqual(res.data.projects.map((p) => p.id), ['p2', 'p1'])
  const p1 = res.data.projects.find((p) => p.id === 'p1')
  assert.equal(p1.slug, 'pilot')
  assert.equal(p1.owner, 'rt/owner')
  assert.equal(p1.status, 'active')
  assert.equal(p1.taskCounts.assigned, 2)
  assert.equal(p1.taskCounts.review, 1)
  assert.equal(p1.goalCounts.active, 1)
  assert.equal(p1.taskCounts.in_progress ?? 0, 0)
})

test('tasks and approval-requests keyset pagination past the default page (no truncation)', async () => {
  const db = makeDb()
  const insTask = db.prepare("INSERT INTO task (id, project_id, title, status, revision, created_at, updated_at) VALUES (?, 'p1', ?, 'assigned', 1, 't', 't')")
  for (let i = 1; i <= 205; i += 1) insTask.run(`x${String(i).padStart(3, '0')}`, `extra ${i}`)
  const insReq = db.prepare("INSERT INTO approval_request (id, request_id, task_id, scope, subject_digest, requested_by, required_outcome, status, created_at) VALUES (?,?,?, 'E3', ?, 'lead', 'approve', 'pending', 't')")
  for (let i = 0; i < 105; i += 1) insReq.run(`ar-${String(i).padStart(3, '0')}`, `req-${i}`, 't1', HEX)
  const now = { now: '2026-12-16T01:00:00.000Z' }
  const { call } = harness(db, now)

  const t1 = await call('GET', '/api/board/tasks?projectId=p1&limit=200')
  assert.equal(t1.status, 200)
  assert.equal(t1.data.tasks.length, 200)
  assert.ok(t1.data.nextAfterId)
  const t2 = await call('GET', `/api/board/tasks?projectId=p1&limit=200&afterId=${encodeURIComponent(t1.data.nextAfterId)}`)
  assert.equal(t2.status, 200)
  assert.equal(t2.data.tasks.length, 8)
  const allIds = [...t1.data.tasks, ...t2.data.tasks].map((t) => t.id)
  assert.equal(new Set(allIds).size, 208)

  const a1 = await call('GET', '/api/board/approval-requests?status=all&limit=100')
  assert.equal(a1.status, 200)
  assert.equal(a1.data.approvalRequests.length, 100)
  assert.ok(a1.data.nextAfterId)
  const a2 = await call('GET', `/api/board/approval-requests?status=all&limit=100&afterId=${encodeURIComponent(a1.data.nextAfterId)}`)
  assert.equal(a2.status, 200)
  assert.equal(a2.data.approvalRequests.length, 5)
  const allReq = [...a1.data.approvalRequests, ...a2.data.approvalRequests].map((r) => r.id)
  assert.equal(new Set(allReq).size, 105)
})

