import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import {
  ASSIGNMENT_STATUS_MAP, ARTIFACT_STATUS_MAP, buildBackfill, backfillStatements, orderDeliverables,
} from './board-work-record.mjs'

const ROOT = new URL('..', import.meta.url).pathname
const MIGRATION = readFileSync(`${ROOT}db/0025_work_record.sql`, 'utf8')

const LEGACY_DDL = [
  `CREATE TABLE planning_assignments (
    id TEXT PRIMARY KEY, role TEXT NOT NULL, title TEXT NOT NULL, brief TEXT NOT NULL,
    inputs TEXT NOT NULL DEFAULT '[]', owner_session TEXT, status TEXT NOT NULL DEFAULT 'assigned',
    depends_on TEXT NOT NULL DEFAULT '[]', created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
    submitted_at TEXT, role_id TEXT, role_version TEXT, goal TEXT, tasks TEXT NOT NULL DEFAULT '[]',
    acceptance TEXT, fallback TEXT)`,
  `CREATE TABLE planning_artifacts (
    id TEXT PRIMARY KEY, assignment_id TEXT NOT NULL REFERENCES planning_assignments(id) ON DELETE CASCADE,
    parent_id TEXT REFERENCES planning_artifacts(id) ON DELETE SET NULL, kind TEXT NOT NULL,
    author_session TEXT NOT NULL, title TEXT NOT NULL, body_md TEXT NOT NULL,
    structured TEXT NOT NULL DEFAULT '{}', status TEXT NOT NULL DEFAULT 'submitted',
    created_at TEXT NOT NULL, updated_at TEXT NOT NULL)`,
]

function makeDb() {
  const db = new DatabaseSync(':memory:')
  db.exec('PRAGMA foreign_keys = ON;')
  for (const ddl of LEGACY_DDL) db.exec(ddl)
  db.exec(MIGRATION)
  return db
}

function fixture() {
  const assignments = []
  const statuses = [
    ...Array(10).fill('assigned'), ...Array(3).fill('blocked'), ...Array(11).fill('completed'),
  ]
  statuses.forEach((status, i) => {
    const n = String(i + 1).padStart(2, '0')
    assignments.push({
      id: `asg-fix-${n}`, role: i % 2 ? 'planner' : 'lead', title: `Task ${n}`, brief: `Brief ${n}`,
      inputs: JSON.stringify([`input-${n}`]), owner_session: `session-${i % 4}`, status,
      depends_on: JSON.stringify(i === 0 ? [] : [`asg-fix-${String(i).padStart(2, '0')}`]),
      created_at: `2026-12-15T23:${n}:00.000Z`, updated_at: `2026-12-15T23:${n}:30.000Z`,
      submitted_at: status === 'completed' ? `2026-12-15T23:${n}:29.000Z` : null,
      role_id: 'rt/lead', role_version: '2026-12', goal: `goal ${n}`, tasks: JSON.stringify(['t1']),
      acceptance: `accept ${n}`, fallback: `fallback ${n}`,
    })
  })
  const artifacts = []
  for (let i = 0; i < 78; i += 1) {
    const n = String(i + 1).padStart(2, '0')
    const assignmentIndex = i < 71 ? 13 + (i % 11) : i % 10
    artifacts.push({
      id: `art-fix-${n}`, assignment_id: assignments[assignmentIndex].id, parent_id: null,
      kind: i % 2 ? 'plan' : 'lead_log', author_session: `session-${i % 4}`, title: `Artifact ${n}`,
      body_md: `Body ${n}`, structured: JSON.stringify({ n }), status: i === 0 ? 'rejected' : 'submitted',
      created_at: `2026-12-15T23:${n}:10.000Z`, updated_at: `2026-12-15T23:${n}:20.000Z`,
    })
  }
  return { assignments, artifacts }
}

function seedLegacy(db, { assignments, artifacts }) {
  const insertA = db.prepare(`INSERT INTO planning_assignments
    (id, role, title, brief, inputs, owner_session, status, depends_on, created_at, updated_at, submitted_at, role_id, role_version, goal, tasks, acceptance, fallback)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
  for (const a of assignments) {
    insertA.run(a.id, a.role, a.title, a.brief, a.inputs, a.owner_session, a.status, a.depends_on, a.created_at, a.updated_at, a.submitted_at, a.role_id, a.role_version, a.goal, a.tasks, a.acceptance, a.fallback)
  }
  const insertP = db.prepare(`INSERT INTO planning_artifacts
    (id, assignment_id, parent_id, kind, author_session, title, body_md, structured, status, created_at, updated_at)
    VALUES (?,?,?,?,?,?,?,?,?,?,?)`)
  for (const p of artifacts) {
    insertP.run(p.id, p.assignment_id, p.parent_id, p.kind, p.author_session, p.title, p.body_md, p.structured, p.status, p.created_at, p.updated_at)
  }
}

function readSnapshot(db) {
  return {
    assignments: db.prepare('SELECT * FROM planning_assignments ORDER BY id').all(),
    artifacts: db.prepare('SELECT * FROM planning_artifacts ORDER BY id').all(),
  }
}

function applyStatements(db, statements) {
  for (const { sql, params } of statements) db.prepare(sql).run(...params)
}

function backfilled() {
  const db = makeDb()
  const source = fixture()
  seedLegacy(db, source)
  const plan = buildBackfill(readSnapshot(db).assignments, readSnapshot(db).artifacts, { now: '2026-12-15T23:55:00.000Z' })
  assert.equal(plan.ok, true, plan.errors.join('; '))
  const statements = backfillStatements(plan)
  applyStatements(db, statements)
  return { db, source, plan, statements }
}

test('status maps match the accepted reuse contract', () => {
  assert.deepEqual(ASSIGNMENT_STATUS_MAP, { assigned: 'assigned', in_progress: 'in_progress', blocked: 'blocked', submitted: 'review', completed: 'done' })
  assert.deepEqual(ARTIFACT_STATUS_MAP, { draft: 'draft', submitted: 'submitted', approved: 'approved', rejected: 'rejected' })
})

test('mapping covers in_progress and submitted statuses', () => {
  const plan = buildBackfill([
    { id: 'a1', role: 'lead', title: 'one', brief: 'b', inputs: '[]', tasks: '[]', depends_on: '[]', status: 'in_progress', created_at: 'x', updated_at: 'x' },
    { id: 'a2', role: 'lead', title: 'two', brief: 'b', inputs: '[]', tasks: '[]', depends_on: '[]', status: 'submitted', created_at: 'x', updated_at: 'x' },
  ], [])
  assert.equal(plan.ok, true, plan.errors.join('; '))
  assert.equal(plan.tasks.find((t) => t.id === 'a1').status, 'in_progress')
  assert.equal(plan.tasks.find((t) => t.id === 'a2').status, 'review')
})

test('dry-run parity: 24 assignments -> 24 tasks (10/3/11), 78 artifacts -> 78 deliverables + 78 evidence; fields preserved', () => {
  const { db, source, plan } = backfilled()
  assert.equal(plan.summary.tasks, 24)
  assert.equal(plan.summary.deliverables, 78)
  assert.equal(plan.summary.evidence, 78)
  assert.deepEqual(plan.summary.taskByStatus, { assigned: 10, blocked: 3, done: 11 })
  assert.deepEqual(plan.summary.deliverableByStatus, { rejected: 1, submitted: 77 })

  assert.equal(db.prepare('SELECT COUNT(*) n FROM project').get().n, 1)
  assert.equal(db.prepare('SELECT COUNT(*) n FROM task').get().n, 24)
  assert.equal(db.prepare('SELECT COUNT(*) n FROM deliverable').get().n, 78)
  assert.equal(db.prepare('SELECT COUNT(*) n FROM evidence').get().n, 78)

  const a = source.assignments[23]
  const t = db.prepare('SELECT * FROM task WHERE id = ?').get(a.id)
  assert.equal(t.title, a.title)
  assert.equal(t.role_id, a.role_id)
  assert.equal(t.role_version, a.role_version)
  assert.equal(t.inputs_json, a.inputs)
  assert.equal(t.status, 'done')
  assert.equal(t.revision, 2)
  const p = source.artifacts[5]
  const d = db.prepare('SELECT * FROM deliverable WHERE id = ?').get(p.id)
  for (const field of ['kind', 'author_session', 'body_md', 'status']) assert.equal(d[field], p[field])
  assert.equal(d.structured_json, p.structured)
  assert.equal(d.task_id, p.assignment_id)
  const ev = db.prepare('SELECT * FROM evidence WHERE deliverable_id = ?').get(p.id)
  assert.equal(ev.id, `ev_${p.id}`)
  assert.match(ev.digest, /^[a-f0-9]{64}$/)
})

test('rerun adds 0 rows and 0 extra board events', () => {
  const { db, statements } = backfilled()
  const before = {
    task: db.prepare('SELECT COUNT(*) n FROM task').get().n,
    deliverable: db.prepare('SELECT COUNT(*) n FROM deliverable').get().n,
    evidence: db.prepare('SELECT COUNT(*) n FROM evidence').get().n,
    events: db.prepare('SELECT COUNT(*) n FROM board_event').get().n,
  }
  assert.equal(before.events, 11)
  applyStatements(db, statements)
  const after = {
    task: db.prepare('SELECT COUNT(*) n FROM task').get().n,
    deliverable: db.prepare('SELECT COUNT(*) n FROM deliverable').get().n,
    evidence: db.prepare('SELECT COUNT(*) n FROM evidence').get().n,
    events: db.prepare('SELECT COUNT(*) n FROM board_event').get().n,
  }
  assert.deepEqual(after, before)
})

test('regression: child-before-parent snapshot order is reordered parent-before-child and inserts pass the FK', () => {
  const assignment = {
    id: 'a1', role: 'lead', title: 't', brief: 'b', inputs: '[]', tasks: '[]', depends_on: '[]',
    status: 'assigned', created_at: '2026-12-15T23:00:00.000Z', updated_at: '2026-12-15T23:00:00.000Z',
  }
  const artifact = (id, parent_id) => ({
    id, assignment_id: 'a1', parent_id, kind: 'plan', author_session: 's1', title: id, body_md: `body ${id}`,
    structured: '{}', status: 'submitted', created_at: '2026-12-15T23:00:00.000Z', updated_at: '2026-12-15T23:00:00.000Z',
  })
  // Snapshot order: child (10) before its parent (52), plus a grandchild first.
  const artifacts = [artifact('child', 'parent'), artifact('grandchild', 'child'), artifact('parent', null)]
  const ordered = orderDeliverables(artifacts.map((p) => ({ id: p.id, parent_id: p.parent_id })))
  assert.equal(ordered.ok, true, ordered.errors.join('; '))
  assert.deepEqual(ordered.ordered.map((d) => d.id), ['parent', 'child', 'grandchild'])

  const plan = buildBackfill([assignment], artifacts, { now: '2026-12-15T23:55:00.000Z' })
  assert.equal(plan.ok, true, plan.errors.join('; '))
  assert.deepEqual(plan.deliverables.map((d) => d.id), ['parent', 'child', 'grandchild'])

  // Apply into an in-memory DB with FK enforcement: child first would abort.
  const db = makeDb()
  const source = fixture()
  seedLegacy(db, source)
  applyStatements(db, backfillStatements(plan))
  assert.equal(db.prepare('SELECT COUNT(*) n FROM deliverable').get().n, 3)
  const child = db.prepare("SELECT parent_id FROM deliverable WHERE id='child'").get()
  assert.equal(child.parent_id, 'parent')
})

test('unmapped deliverable parent and cyclic parent references are refused', () => {
  const assignment = {
    id: 'a1', role: 'lead', title: 't', brief: 'b', inputs: '[]', tasks: '[]', depends_on: '[]',
    status: 'assigned', created_at: '2026-12-15T23:00:00.000Z', updated_at: '2026-12-15T23:00:00.000Z',
  }
  const artifact = (id, parent_id) => ({
    id, assignment_id: 'a1', parent_id, kind: 'plan', author_session: 's1', title: id, body_md: 'b',
    structured: '{}', status: 'submitted', created_at: '2026-12-15T23:00:00.000Z', updated_at: '2026-12-15T23:00:00.000Z',
  })
  const missing = buildBackfill([assignment], [artifact('x', 'nope')])
  assert.equal(missing.ok, false)
  assert.ok(missing.errors.some((e) => e.includes('unmapped deliverable parent')))

  const cyclic = buildBackfill([assignment], [artifact('a', 'b'), artifact('b', 'a')])
  assert.equal(cyclic.ok, false)
  assert.ok(cyclic.errors.some((e) => e.includes('cyclic deliverable parent reference')))
})

test('duplicate id, invalid status, unmapped deliverable and done-without-artifact are refused', () => {
  const base = {
    id: 'a1', role: 'lead', title: 't', brief: 'b', inputs: '[]', tasks: '[]', depends_on: '[]',
    status: 'assigned', created_at: 'x', updated_at: 'x',
  }
  const dup = buildBackfill([base, { ...base }], [])
  assert.equal(dup.ok, false)
  assert.ok(dup.errors.some((e) => e.includes('duplicate assignment id')))

  const badStatus = buildBackfill([{ ...base, status: 'weird' }], [])
  assert.equal(badStatus.ok, false)
  assert.ok(badStatus.errors.some((e) => e.includes('invalid assignment status')))

  const badArtifact = buildBackfill([base], [{ id: 'p1', assignment_id: 'a1', kind: 'plan', author_session: 's', title: 't', body_md: 'b', structured: '{}', status: 'weird', created_at: 'x', updated_at: 'x' }])
  assert.equal(badArtifact.ok, false)
  assert.ok(badArtifact.errors.some((e) => e.includes('invalid artifact status')))

  const unmapped = buildBackfill([base], [{ id: 'p1', assignment_id: 'missing', kind: 'plan', author_session: 's', title: 't', body_md: 'b', structured: '{}', status: 'submitted', created_at: 'x', updated_at: 'x' }])
  assert.equal(unmapped.ok, false)
  assert.ok(unmapped.errors.some((e) => e.includes('unmapped deliverable')))

  const doneNoArtifact = buildBackfill([{ ...base, status: 'completed' }], [])
  assert.equal(doneNoArtifact.ok, false)
  assert.ok(doneNoArtifact.errors.some((e) => e.includes('done task without evidence')))
})

test('task state machine: valid transitions pass, invalid transition refused, done without evidence refused', () => {
  const { db } = backfilled()
  const now = '2026-12-16T00:00:00.000Z'
  db.prepare(`INSERT INTO task (id, project_id, title, status, revision, created_at, updated_at)
    VALUES ('t-sm', 'proj-race-team', 'state machine', 'assigned', 1, ?, ?)`).run(now, now)

  assert.throws(() => db.prepare("UPDATE task SET status='review', revision=revision+1, updated_at=? WHERE id='t-sm'").run(now), /invalid task transition/)
  db.prepare("UPDATE task SET status='in_progress', revision=revision+1, updated_at=? WHERE id='t-sm'").run(now)
  assert.equal(db.prepare("SELECT COUNT(*) n FROM board_event WHERE entity_id='t-sm' AND event_type='status'").get().n, 1)
  db.prepare("UPDATE task SET status='review', revision=revision+1, updated_at=? WHERE id='t-sm'").run(now)
  assert.equal(db.prepare("SELECT COUNT(*) n FROM board_event WHERE entity_id='t-sm' AND event_type='status'").get().n, 2)
  assert.throws(() => db.prepare("UPDATE task SET status='done', revision=revision+1, updated_at=? WHERE id='t-sm'").run(now), /task done requires evidence/)

  db.prepare(`INSERT INTO evidence (id, task_id, kind, digest, produced_by, produced_at, created_at)
    VALUES ('ev-sm', 't-sm', 'test', ?, 'session-x', ?, ?)`).run('a'.repeat(64), now, now)
  db.prepare("UPDATE task SET status='done', revision=revision+1, updated_at=? WHERE id='t-sm'").run(now)
  assert.equal(db.prepare("SELECT status FROM task WHERE id='t-sm'").get().status, 'done')
  assert.equal(db.prepare("SELECT COUNT(*) n FROM board_event WHERE entity_id='t-sm' AND event_type='status'").get().n, 3)
})

test('CAS: update must increment revision by exactly 1', () => {
  const { db } = backfilled()
  const now = '2026-12-16T00:00:00.000Z'
  db.prepare(`INSERT INTO task (id, project_id, title, status, revision, created_at, updated_at)
    VALUES ('t-cas', 'proj-race-team', 'cas', 'assigned', 1, ?, ?)`).run(now, now)
  assert.throws(() => db.prepare("UPDATE task SET title='x', updated_at=? WHERE id='t-cas'").run(now), /revision must increment by 1/)
  db.prepare("UPDATE task SET title='x', revision=revision+1, updated_at=? WHERE id='t-cas'").run(now)
  assert.equal(db.prepare("SELECT title, revision FROM task WHERE id='t-cas'").get().revision, 2)
})

test('gate outcomes: four only, open required approval is return, reviewer != author', () => {
  const { db } = backfilled()
  const now = '2026-12-16T00:00:00.000Z'
  const digest = 'b'.repeat(64)
  const task = db.prepare("SELECT id FROM task WHERE status='review' LIMIT 1").get()?.id ?? 't-sm'
  db.prepare(`INSERT INTO task (id, project_id, title, status, revision, created_at, updated_at)
    VALUES ('t-gate', 'proj-race-team', 'gate', 'review', 1, ?, ?)`).run(now, now)
  const insert = (over = {}) => {
    const row = { id: `g-${Math.random().toString(16).slice(2)}`, task_id: 't-gate', subject_digest: digest, attempt: 1, outcome: 'return', requires_approval: 0, approval_status: null, reviewer_session: 'sess-reviewer', reviewer_kind: 'agent', author_session: 'sess-author', decided_at: now, created_at: now, ...over }
    db.prepare(`INSERT INTO gate_result (id, task_id, subject_digest, attempt, outcome, requires_approval, approval_status, reviewer_session, reviewer_kind, author_session, decided_at, created_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`).run(row.id, row.task_id, row.subject_digest, row.attempt, row.outcome, row.requires_approval, row.approval_status, row.reviewer_session, row.reviewer_kind, row.author_session, row.decided_at, row.created_at)
    return row
  }
  assert.throws(() => insert({ outcome: 'pass' }), /CHECK|constraint/i)
  assert.throws(() => insert({ outcome: 'conditional_pass' }), /CHECK|constraint/i)
  insert({ outcome: 'return' })
  assert.throws(() => insert({ attempt: 2, outcome: 'approve', requires_approval: 1, approval_status: 'pending' }), /CHECK|constraint/i)
  insert({ attempt: 2, outcome: 'approve', requires_approval: 1, approval_status: 'approved' })
  assert.throws(() => insert({ attempt: 3, outcome: 'return', reviewer_session: 'sess-author' }), /CHECK|constraint/i)
  assert.equal(db.prepare("SELECT COUNT(*) n FROM board_event WHERE entity_type='gate_result'").get().n, 2)
})

test('append-only: gate_result, evidence, decision, board_event refuse UPDATE', () => {
  const { db } = backfilled()
  const now = '2026-12-16T00:00:00.000Z'
  const digest = 'c'.repeat(64)
  db.prepare(`INSERT INTO task (id, project_id, title, status, revision, created_at, updated_at)
    VALUES ('t-imm', 'proj-race-team', 'immutable', 'assigned', 1, ?, ?)`).run(now, now)
  db.prepare(`INSERT INTO gate_result (id, task_id, subject_digest, attempt, outcome, reviewer_session, decided_at, created_at)
    VALUES ('g-imm', 't-imm', ?, 1, 'return', 'sess-reviewer', ?, ?)`).run(digest, now, now)
  db.prepare(`INSERT INTO evidence (id, task_id, kind, digest, produced_by, produced_at, created_at)
    VALUES ('ev-imm', 't-imm', 'test', ?, 'session-x', ?, ?)`).run(digest, now, now)
  db.prepare(`INSERT INTO decision (id, task_id, gate_result_id, outcome, subject_digest, decided_by, decided_by_kind, rationale, decided_at, created_at)
    VALUES ('dec-imm', 't-imm', 'g-imm', 'return', ?, 'sess-reviewer', 'agent', 'reason', ?, ?)`).run(digest, now, now)

  assert.throws(() => db.prepare("UPDATE gate_result SET reason='x' WHERE id='g-imm'").run(), /gate_result is append-only/)
  assert.throws(() => db.prepare("UPDATE evidence SET path='x' WHERE id='ev-imm'").run(), /evidence is append-only/)
  assert.throws(() => db.prepare("UPDATE decision SET rationale='x' WHERE id='dec-imm'").run(), /decision is append-only/)
  assert.throws(() => db.prepare("UPDATE board_event SET actor='x' WHERE entity_type='gate_result'").run(), /board_event is append-only/)
})
