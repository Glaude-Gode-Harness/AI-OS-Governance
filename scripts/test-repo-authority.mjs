import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'

const ROOT = new URL('..', import.meta.url).pathname
const P1 = readFileSync(`${ROOT}db/0025_work_record.sql`, 'utf8')
const P0 = readFileSync(`${ROOT}db/0026_board_archive.sql`, 'utf8')
const P3 = readFileSync(`${ROOT}db/0028_repo_authority.sql`, 'utf8')
const P4 = readFileSync(`${ROOT}workers/findings/migrations/0043_repo_authority_classification_widen.sql`, 'utf8')
const P5 = readFileSync(`${ROOT}workers/findings/migrations/0044_repo_authority_released_view.sql`, 'utf8')
const SHA = 'a'.repeat(40)
const SHA64 = 'b'.repeat(64)

function makeDb({ p3 = true } = {}) {
  const db = new DatabaseSync(':memory:')
  db.exec('PRAGMA foreign_keys = ON;')
  db.exec(P1)
  db.exec(P0)
  if (p3) {
    db.exec(P3)
    db.exec(P4)
    db.exec(P5)
  }
  return db
}

function seedProject(db, { projectId = 'P-1', repoId = 'R-1', taskId = 'T-1', evidenceId = 'EV-1' } = {}) {
  db.prepare(`INSERT INTO project (id, name, slug, owner, status, created_at, updated_at)
    VALUES (?, ?, ?, 'owner', 'active', '2026-12-16T00:00:00.000Z', '2026-12-16T00:00:00.000Z')`)
    .run(projectId, `Project ${projectId}`, `project-${projectId.toLowerCase()}`)
  db.prepare(`INSERT INTO repo_binding (id, project_id, provider, repo, status, created_at, updated_at)
    VALUES (?, ?, 'local', ?, 'active', '2026-12-16T00:00:00.000Z', '2026-12-16T00:00:00.000Z')`)
    .run(repoId, projectId, `repo-${repoId}`)
  db.prepare(`INSERT INTO task (id, project_id, title, status, created_at, updated_at)
    VALUES (?, ?, ?, 'assigned', '2026-12-16T00:00:00.000Z', '2026-12-16T00:00:00.000Z')`)
    .run(taskId, projectId, `Task ${taskId}`)
  db.prepare(`INSERT INTO evidence (id, task_id, repo_binding_id, kind, path, digest, produced_by, produced_at, verification, created_at)
    VALUES (?, ?, ?, 'p3:test', '/repo/file', ?, 'test', '2026-12-16T00:00:00.000Z', 'unverified', '2026-12-16T00:00:00.000Z')`)
    .run(evidenceId, taskId, repoId, SHA64)
  return { projectId, repoId, taskId, evidenceId }
}

function addWorktree(db, { id = 'W-1', repoId = 'R-1', path = '/repo-main', commit = SHA } = {}) {
  db.prepare(`INSERT INTO worktree (id, repo_binding_id, path, branch, commit_sha, status, created_at, updated_at)
    VALUES (?, ?, ?, 'main', ?, 'active', '2026-12-16T00:00:00.000Z', '2026-12-16T00:00:00.000Z')`)
    .run(id, repoId, path, commit)
}

function addTaskBinding(db, { taskId = 'T-1', repoId = 'R-1', worktreeId = 'W-1', commit = SHA } = {}) {
  db.prepare(`INSERT INTO task_binding (task_id, repo_binding_id, worktree_id, branch, commit_sha, bound_by, bound_at, created_at, updated_at)
    VALUES (?, ?, ?, 'main', ?, 'test', '2026-12-16T00:00:00.000Z', '2026-12-16T00:00:00.000Z', '2026-12-16T00:00:00.000Z')`)
    .run(taskId, repoId, worktreeId, commit)
}

function addIdentity(db, { evidenceId = 'EV-1', repoId = 'R-1', commit = SHA } = {}) {
  db.prepare(`INSERT INTO evidence_identity
    (evidence_id, repo_binding_id, repo_path, repo_sha256, commit_sha, account_id, database_id, worker_name, worker_version, created_at)
    VALUES (?, ?, '/repo-main', ?, ?, '6ebd', 'fdfa0143', 'race-team-findings', 'v1', '2026-12-16T00:00:00.000Z')`)
    .run(evidenceId, repoId, SHA64, commit)
}

function addDeploymentIdentity(db, { id = 'DEP-1', workerVersion = 'v1' } = {}) {
  db.prepare(`INSERT INTO deployment_identity
    (id, environment, account_id, database_id, worker_name, worker_version, source, stamped_at, stamped_by)
    VALUES (?, 'test', '6ebd', 'fdfa0143', 'race-team-findings', ?, 'fixture', '2026-12-16T00:00:00.000Z', 'test')`)
    .run(id, workerVersion)
}

test('0028 plus 0043 exposes the repo-authority tables and the widened divergence view', () => {
  const db = makeDb()
  const names = db.prepare("SELECT name FROM sqlite_master WHERE type IN ('table','view') AND name IN ('worktree','task_binding','evidence_identity','repo_authority_classification','v_repo_authority_divergence') ORDER BY name").all().map((r) => r.name)
  assert.deepEqual(names, ['evidence_identity', 'repo_authority_classification', 'task_binding', 'v_repo_authority_divergence', 'worktree'])
  const row = db.prepare('SELECT * FROM v_repo_authority_divergence').get()
  assert.equal(Number(row.adoptable_tasks), 0)
  assert.equal(Number(row.classify_tasks), 0)
  assert.equal(Number(row.legacy_import_tasks), 0)
  assert.equal(Number(row.unbound_evidence), 0)
  assert.equal(Number(row.identified_evidence), 0)
  assert.equal(Number(row.legacy_import_evidence), 0)
  assert.equal(Number(row.pre_identity_capture_evidence), 0)
  assert.equal(Number(row.fixture_evidence), 0)
  assert.equal(Number(row.verified_evidence_unidentified), 0)
  assert.equal(Number(row.released_tasks), 0)
})

test('pre-P3 tasks and evidence are explicitly classified legacy-import, not fabricated bindings', () => {
  const db = makeDb({ p3: false })
  seedProject(db)
  db.exec(P3)
  const classes = db.prepare('SELECT entity_type, entity_id, classification FROM repo_authority_classification ORDER BY entity_type, entity_id').all().map((r) => ({ ...r }))
  assert.deepEqual(classes, [
    { entity_type: 'evidence', entity_id: 'EV-1', classification: 'legacy-import' },
    { entity_type: 'task', entity_id: 'T-1', classification: 'legacy-import' },
  ])
  const rows = db.prepare('SELECT * FROM v_repo_authority_task').all()
  assert.equal(rows[0].authority_class, 'legacy-import')
  const div = db.prepare('SELECT * FROM v_repo_authority_divergence').get()
  assert.equal(Number(div.active_unbound_tasks), 0)
  assert.equal(Number(div.legacy_import_tasks), 1)
  assert.equal(Number(div.active_unbound_evidence), 0)
  assert.equal(Number(div.legacy_import_evidence), 1)
})

test('new unbound tasks/evidence are active divergence; a registered binding/identity clears them', () => {
  const db = makeDb()
  seedProject(db)
  let div = db.prepare('SELECT * FROM v_repo_authority_divergence').get()
  assert.equal(Number(div.adoptable_tasks), 1)
  assert.equal(Number(div.unbound_evidence), 1)
  addWorktree(db)
  addTaskBinding(db)
  addDeploymentIdentity(db)
  addIdentity(db)
  div = db.prepare('SELECT * FROM v_repo_authority_divergence').get()
  assert.equal(Number(div.adoptable_tasks), 0)
  assert.equal(Number(div.unbound_evidence), 0)
  assert.equal(Number(div.active_worktrees), 1)
  assert.equal(Number(div.active_task_bindings), 1)
  assert.equal(Number(div.identified_evidence), 1)
  const task = db.prepare('SELECT * FROM v_repo_authority_task').get()
  assert.equal(task.authority_class, 'bound')
  assert.equal(task.commit_sha, SHA)
  const evidence = db.prepare('SELECT * FROM v_repo_authority_evidence').get()
  assert.equal(evidence.authority_class, 'identified')
  assert.equal(evidence.worker_version, 'v1')
})

test('CAS/append-only/transition guards protect worktrees, bindings and identities', () => {
  const db = makeDb()
  seedProject(db)
  addWorktree(db)
  addTaskBinding(db)
  addDeploymentIdentity(db)
  addIdentity(db)
  assert.throws(() => db.prepare("UPDATE worktree SET status='archived' WHERE id='W-1'").run(), /revision must increment/)
  db.prepare("UPDATE worktree SET status='archived', revision=2 WHERE id='W-1'").run()
  assert.throws(() => db.prepare("UPDATE task_binding SET branch='other' WHERE task_id='T-1'").run(), /revision must increment/)
  db.prepare("UPDATE task_binding SET branch='other', revision=2 WHERE task_id='T-1'").run()
  assert.throws(() => db.prepare("DELETE FROM worktree WHERE id='W-1'").run(), /archive instead of delete/)
  assert.throws(() => db.prepare("DELETE FROM task_binding WHERE task_id='T-1'").run(), /retained/)
  assert.throws(() => db.prepare("UPDATE evidence_identity SET worker_version='v2' WHERE evidence_id='EV-1'").run(), /append-only/)
  assert.throws(() => db.prepare("DELETE FROM evidence_identity WHERE evidence_id='EV-1'").run(), /append-only/)
  db.prepare("INSERT INTO repo_authority_classification (entity_type, entity_id, classification, reason, classified_at) VALUES ('task','T-class','legacy-import','test','2026-12-16T00:00:00.000Z')").run()
  assert.throws(() => db.prepare("UPDATE repo_authority_classification SET classification='legacy-import' WHERE entity_id='T-class'").run(), /append-only/)
})

test('binding and identity guards refuse project, repo and worktree mismatches', () => {
  const db = makeDb()
  seedProject(db)
  seedProject(db, { projectId: 'P-2', repoId: 'R-2', taskId: 'T-2', evidenceId: 'EV-2' })
  addWorktree(db)
  assert.throws(() => addTaskBinding(db, { taskId: 'T-2', repoId: 'R-1', worktreeId: 'W-1' }), /project does not match/)
  assert.throws(() => addTaskBinding(db, { taskId: 'T-1', repoId: 'R-2', worktreeId: null }), /project does not match/)
  addTaskBinding(db)
  addDeploymentIdentity(db)
  assert.throws(() => addIdentity(db, { repoId: 'R-2' }), /does not match task_binding/)
  assert.throws(() => addIdentity(db, { evidenceId: 'EV-2', repoId: 'R-1' }), /repo_binding does not match evidence/)
  db.prepare("UPDATE task_binding SET commit_sha=?, revision=2 WHERE task_id='T-1'").run('c'.repeat(40))
  assert.throws(() => addIdentity(db, { commit: SHA }), /does not match task_binding repo/)
})

test('task_binding UPDATE to another project repo is refused even with worktree_id NULL', () => {
  const db = makeDb()
  seedProject(db)
  seedProject(db, { projectId: 'P-2', repoId: 'R-2', taskId: 'T-2', evidenceId: 'EV-2' })
  addTaskBinding(db, { taskId: 'T-1', repoId: 'R-1', worktreeId: null })
  assert.throws(
    () => db.prepare("UPDATE task_binding SET repo_binding_id='R-2', revision=2 WHERE task_id='T-1'").run(),
    /project does not match/,
  )
  assert.equal(db.prepare("SELECT repo_binding_id FROM task_binding WHERE task_id='T-1'").get().repo_binding_id, 'R-1')
})

test('worktree UPDATE of repo_binding_id is refused after registration', () => {
  const db = makeDb()
  seedProject(db)
  seedProject(db, { projectId: 'P-2', repoId: 'R-2', taskId: 'T-2', evidenceId: 'EV-2' })
  addWorktree(db)
  addTaskBinding(db)
  assert.throws(
    () => db.prepare("UPDATE worktree SET repo_binding_id='R-2', revision=2 WHERE id='W-1'").run(),
    /repo_binding_id is immutable/,
  )
  assert.equal(db.prepare("SELECT repo_binding_id FROM worktree WHERE id='W-1'").get().repo_binding_id, 'R-1')
})

test('invalid worktree commit, worktree transition and classification values are refused', () => {
  const db = makeDb()
  seedProject(db)
  assert.throws(() => addWorktree(db, { commit: 'short' }), /CHECK constraint failed/)
  addWorktree(db)
  db.prepare("UPDATE worktree SET status='archived', revision=2 WHERE id='W-1'").run()
  assert.throws(() => db.prepare("UPDATE worktree SET status='active', revision=3 WHERE id='W-1'").run(), /invalid worktree transition/)
  assert.throws(() => db.prepare("INSERT INTO repo_authority_classification (entity_type, entity_id, classification, reason, classified_at) VALUES ('task','T-x','bound','bad','2026-12-16T00:00:00.000Z')").run(), /CHECK constraint failed/)
})

test('0043 classifies unidentified evidence as pre-identity-capture', () => {
  const db = makeDb()
  seedProject(db)
  db.exec(P4)
  db.exec(P5)
  const div = db.prepare('SELECT * FROM v_repo_authority_divergence').get()
  assert.equal(Number(div.unbound_evidence), 0)
  assert.equal(Number(div.pre_identity_capture_evidence), 1)
  assert.equal(Number(div.adoptable_tasks), 1)
  assert.equal(Number(div.classify_tasks), 0)
  const evidence = db.prepare('SELECT * FROM v_repo_authority_evidence').get()
  assert.equal(evidence.authority_class, 'pre-identity-capture')
})

test('0044: a released binding reads released, is not active, and never reads bound', () => {
  const db = makeDb()
  seedProject(db)
  addWorktree(db)
  addTaskBinding(db)
  addDeploymentIdentity(db)
  addIdentity(db)
  let task = db.prepare("SELECT * FROM v_repo_authority_task WHERE task_id = 'T-1'").get()
  assert.equal(task.authority_class, 'bound')
  assert.equal(task.released_at, null)
  db.prepare("UPDATE task_binding SET released_at = '2026-12-16T01:00:00.000Z', revision = 2 WHERE task_id = 'T-1'").run()
  task = db.prepare("SELECT * FROM v_repo_authority_task WHERE task_id = 'T-1'").get()
  assert.equal(task.authority_class, 'released')
  assert.equal(task.released_at, '2026-12-16T01:00:00.000Z')
  const div = db.prepare('SELECT * FROM v_repo_authority_divergence').get()
  assert.equal(Number(div.released_tasks), 1)
  assert.equal(Number(div.active_task_bindings), 0)
  assert.equal(Number(div.adoptable_tasks), 0)
  assert.equal(Number(db.prepare("SELECT COUNT(*) AS n FROM v_repo_authority_task WHERE authority_class = 'bound' AND released_at IS NOT NULL").get().n), 0)
})

test('evidence_identity refuses a deployment identity that was never stamped', () => {
  const db = makeDb()
  seedProject(db)
  addWorktree(db)
  addTaskBinding(db)
  assert.throws(() => addIdentity(db), /never stamped/)
  addDeploymentIdentity(db)
  addIdentity(db)
})
