import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'

const ROOT = new URL('..', import.meta.url).pathname
const P1 = readFileSync(`${ROOT}db/0025_work_record.sql`, 'utf8')
const P0 = readFileSync(`${ROOT}db/0026_board_archive.sql`, 'utf8')
const P3 = readFileSync(`${ROOT}db/0028_repo_authority.sql`, 'utf8')
const P4 = readFileSync(`${ROOT}workers/findings/migrations/0043_repo_authority_classification_widen.sql`, 'utf8')
const FIXTURE = readFileSync(`${ROOT}db/selftests/9003_test_deployment_identity_chain.sql`, 'utf8')
const UNSTAMPED = readFileSync(`${ROOT}db/selftests/9004_test_deployment_identity_chain_unstamped.sql`, 'utf8')

function makeDb() {
  const db = new DatabaseSync(':memory:')
  db.exec('PRAGMA foreign_keys = ON;')
  db.exec(P1)
  db.exec(P0)
  db.exec(P3)
  db.exec(P4)
  return db
}

test('0043 chain: bind an adoptable task and store an identity for a stamped deployment', () => {
  const db = makeDb()
  db.exec(FIXTURE)
  const task = db.prepare("SELECT * FROM v_repo_authority_task WHERE task_id = 'T-identity-selftest'").get()
  assert.equal(task.status, 'assigned')
  assert.equal(task.authority_class, 'bound')
  const binding = db.prepare("SELECT * FROM task_binding WHERE task_id = 'T-identity-selftest'").get()
  assert.ok(binding)
  assert.equal(binding.commit_sha, 'a'.repeat(40))
  const deployment = db.prepare("SELECT * FROM deployment_identity WHERE id = 'dep-selftest-production-selftest-v1'").get()
  assert.equal(deployment.worker_name, 'race-team-findings')
  assert.equal(deployment.worker_version, 'selftest-v1')
  const identity = db.prepare("SELECT * FROM evidence_identity WHERE evidence_id = 'EV-identity-selftest'").get()
  assert.equal(identity.worker_version, 'selftest-v1')
  const evidence = db.prepare("SELECT * FROM v_repo_authority_evidence WHERE evidence_id = 'EV-identity-selftest'").get()
  assert.equal(evidence.authority_class, 'identified')
})

test('0043 chain: the guard refuses an identity whose deployment was never stamped', () => {
  const db = makeDb()
  db.exec(FIXTURE)
  assert.throws(() => db.exec(UNSTAMPED), /never stamped/)
  const row = db.prepare("SELECT COUNT(*) AS n FROM evidence_identity WHERE evidence_id = 'EV-identity-selftest-unstamped'").get()
  assert.equal(Number(row.n), 0)
})
