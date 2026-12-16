import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import { buildLegacyImportPlan } from './board-import.mjs'
import { normalizeBoardState } from './board-archive.mjs'

const ROOT = new URL('..', import.meta.url).pathname
const P1_DDL = readFileSync(`${ROOT}db/0025_work_record.sql`, 'utf8')
const ARCHIVE_DDL = readFileSync(`${ROOT}db/0026_board_archive.sql`, 'utf8')
const SNAPSHOT_ID = 'bas_20261216T010000Z'
const AS_OF = '2026-12-16T00:12:16.097Z'

const STATE = {
  projects: [
    { id: 'P-1', key: 'P1', name: 'Alpha', description: 'A', status: 'active', createdAt: '2026-12-01T00:00:00.000Z', updatedAt: '2026-12-02T00:00:00.000Z' },
    { id: 'P-2', key: 'P2', name: 'Beta', description: 'B', status: 'archived', createdAt: '2026-12-01T00:00:00.000Z', updatedAt: '2026-12-03T00:00:00.000Z' },
  ],
  tasks: [
    { id: 'T-1', projectId: 'P-1', goalId: 'G-1', title: 'Backlog', detail: 'd1', status: 'backlog', owner: 'lead', createdAt: '2026-12-01T01:00:00.000Z', updatedAt: '2026-12-01T02:00:00.000Z' },
    { id: 'T-2', projectId: 'P-1', goalId: 'G-1', title: 'Ready', detail: 'd2', status: 'ready', owner: 'owner', createdAt: '2026-12-01T01:00:00.000Z', updatedAt: '2026-12-01T02:00:00.000Z' },
    { id: 'T-3', projectId: 'P-1', goalId: null, title: 'Review', detail: 'd3', status: 'review', owner: null, createdAt: '2026-12-01T01:00:00.000Z', updatedAt: '2026-12-01T02:00:00.000Z' },
    { id: 'T-4', projectId: 'P-2', goalId: 'G-3', title: 'In progress', detail: 'd4', status: 'in_progress', owner: 'agent', createdAt: '2026-12-01T01:00:00.000Z', updatedAt: '2026-12-01T02:00:00.000Z' },
    { id: 'T-5', projectId: 'P-2', goalId: 'G-2', title: 'Done', detail: 'd5', status: 'done', owner: 'lead', createdAt: '2026-12-01T01:00:00.000Z', updatedAt: '2026-12-01T02:00:00.000Z' },
  ],
  goals: [
    { id: 'G-1', projectId: 'P-1', title: 'Active', detail: 'g1', status: 'active', createdAt: '2026-12-01T00:00:00.000Z', updatedAt: '2026-12-01T00:00:00.000Z' },
    { id: 'G-2', projectId: 'P-2', title: 'Planned', detail: 'g2', status: 'planned', createdAt: '2026-12-01T00:00:00.000Z', updatedAt: '2026-12-01T00:00:00.000Z' },
    { id: 'G-3', projectId: 'P-2', title: 'Done', detail: 'g3', status: 'done', createdAt: '2026-12-01T00:00:00.000Z', updatedAt: '2026-12-01T00:00:00.000Z' },
    { id: 'G-4', projectId: 'P-1', title: 'At risk', detail: 'g4', status: 'at_risk', createdAt: '2026-12-01T00:00:00.000Z', updatedAt: '2026-12-01T00:00:00.000Z' },
  ],
}

function archiveRows(state = STATE) {
  const normalized = normalizeBoardState(state)
  return {
    projects: normalized.projects.map((row) => ({ snapshot_id: SNAPSHOT_ID, ...row })),
    tasks: normalized.tasks.map((row) => ({ snapshot_id: SNAPSHOT_ID, ...row })),
    goals: normalized.goals.map((row) => ({ snapshot_id: SNAPSHOT_ID, ...row })),
  }
}

function makeDb() {
  const db = new DatabaseSync(':memory:')
  db.exec('PRAGMA foreign_keys = ON;')
  db.exec(P1_DDL)
  db.exec(ARCHIVE_DDL)
  return db
}

function seedExistingProject(db) {
  db.prepare(`INSERT INTO project (id, name, slug, description, owner, status, revision, created_at, updated_at)
    VALUES (?,?,?,?,?,?,?,?,?)`).run('proj-race-team', 'Race Team', 'race-team', 'existing', 'rt/owner', 'active', 1, AS_OF, AS_OF)
}

function apply(db, statements) {
  for (const statement of statements) db.prepare(statement.sql).run(...statement.params)
}

test('legacy import maps statuses, inserts done tasks through evidence, and reruns idempotently', () => {
  const rows = archiveRows()
  const plan = buildLegacyImportPlan({
    snapshotId: SNAPSHOT_ID,
    asOf: AS_OF,
    ...rows,
    existing: { projects: [{ id: 'proj-race-team', slug: 'race-team' }], tasks: [], goals: [] },
  })
  assert.equal(plan.ok, true, plan.errors.join('; '))
  assert.equal(plan.projects.length, 2)
  assert.equal(plan.goals.length, 4)
  assert.equal(plan.tasks.length, 5)
  assert.equal(plan.evidence.length, 1)
  assert.equal(plan.doneTasks.length, 1)
  assert.deepEqual(plan.summary.expectedAdded, { projects: 2, tasks: 5, goals: 4, evidence: 1 })
  assert.deepEqual(plan.summary.mapped.tasks, { assigned: 2, review: 1, in_progress: 1, done: 1 })
  assert.deepEqual(plan.summary.mapped.goals, { active: 2, blocked: 1, done: 1 })
  assert.deepEqual(plan.summary.source.rawGoalStatus, { active: 1, planned: 1, done: 1, at_risk: 1 })

  const db = makeDb()
  seedExistingProject(db)
  apply(db, plan.statements)

  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM project').get().n, 3)
  assert.equal(db.prepare('SELECT status FROM project WHERE id = ?').get('P-1').status, 'active')
  assert.equal(db.prepare('SELECT status FROM project WHERE id = ?').get('P-2').status, 'archived')
  assert.equal(db.prepare('SELECT slug FROM project WHERE id = ?').get('P-2').slug, 'p-2')
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM goal').get().n, 4)
  assert.deepEqual(db.prepare('SELECT status,COUNT(*) AS n FROM goal GROUP BY status ORDER BY status').all().map((row) => ({ status: row.status, n: row.n })), [
    { status: 'active', n: 2 }, { status: 'blocked', n: 1 }, { status: 'done', n: 1 },
  ])
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM task').get().n, 5)
  assert.deepEqual(db.prepare('SELECT status,COUNT(*) AS n FROM task GROUP BY status ORDER BY status').all().map((row) => ({ status: row.status, n: row.n })), [
    { status: 'assigned', n: 2 }, { status: 'done', n: 1 }, { status: 'in_progress', n: 1 }, { status: 'review', n: 1 },
  ])
  assert.equal(db.prepare('SELECT status FROM task WHERE id = ?').get('T-1').status, 'assigned')
  assert.equal(db.prepare('SELECT status FROM task WHERE id = ?').get('T-2').status, 'assigned')
  assert.equal(db.prepare('SELECT status FROM task WHERE id = ?').get('T-3').status, 'review')
  assert.equal(db.prepare('SELECT status FROM task WHERE id = ?').get('T-4').status, 'in_progress')
  const done = db.prepare('SELECT status, revision, done_at FROM task WHERE id = ?').get('T-5')
  assert.equal(done.status, 'done')
  assert.equal(done.revision, 2)
  assert.equal(done.done_at, '2026-12-01T02:00:00.000Z')
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM evidence').get().n, 1)
  const evidence = db.prepare('SELECT * FROM evidence WHERE task_id = ?').get('T-5')
  assert.equal(evidence.id, 'ev_legacy_task_T-5')
  assert.equal(evidence.kind, 'legacy:old-board:task')
  assert.equal(evidence.path, `archive:${SNAPSHOT_ID}/task/T-5`)
  assert.equal(evidence.verification, 'unverified')
  assert.match(evidence.digest, /^[a-f0-9]{64}$/)
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM board_event').get().n, 1)
  assert.equal(db.prepare('SELECT owner_session FROM task WHERE id = ?').get('T-1').owner_session, 'lead')
  assert.equal(db.prepare('SELECT status FROM project WHERE id = ?').get('proj-race-team').status, 'active')

  const before = {
    project: db.prepare('SELECT COUNT(*) AS n FROM project').get().n,
    task: db.prepare('SELECT COUNT(*) AS n FROM task').get().n,
    goal: db.prepare('SELECT COUNT(*) AS n FROM goal').get().n,
    evidence: db.prepare('SELECT COUNT(*) AS n FROM evidence').get().n,
    boardEvent: db.prepare('SELECT COUNT(*) AS n FROM board_event').get().n,
  }
  apply(db, plan.statements)
  assert.deepEqual({
    project: db.prepare('SELECT COUNT(*) AS n FROM project').get().n,
    task: db.prepare('SELECT COUNT(*) AS n FROM task').get().n,
    goal: db.prepare('SELECT COUNT(*) AS n FROM goal').get().n,
    evidence: db.prepare('SELECT COUNT(*) AS n FROM evidence').get().n,
    boardEvent: db.prepare('SELECT COUNT(*) AS n FROM board_event').get().n,
  }, before)
})

test('legacy import refuses unknown statuses and project slug collisions', () => {
  const badState = { ...STATE, tasks: [{ ...STATE.tasks[0], status: 'mystery' }] }
  const badPlan = buildLegacyImportPlan({
    snapshotId: SNAPSHOT_ID,
    asOf: AS_OF,
    ...archiveRows(badState),
    existing: { projects: [], tasks: [], goals: [] },
  })
  assert.equal(badPlan.ok, false)
  assert.ok(badPlan.errors.some((error) => error.includes('unmapped legacy task status: mystery')))

  const collision = buildLegacyImportPlan({
    snapshotId: SNAPSHOT_ID,
    asOf: AS_OF,
    ...archiveRows(),
    existing: { projects: [{ id: 'other-project', slug: 'p-1' }], tasks: [], goals: [] },
  })
  assert.equal(collision.ok, false)
  assert.ok(collision.errors.some((error) => error.includes('project slug collision: p-1')))
})
