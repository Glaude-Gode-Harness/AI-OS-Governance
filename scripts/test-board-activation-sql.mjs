import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'

const ROOT = new URL('..', import.meta.url).pathname
const P1 = readFileSync(`${ROOT}db/0025_work_record.sql`, 'utf8')
const P2 = readFileSync(`${ROOT}db/0027_board_automation.sql`, 'utf8')
const ACTIVATION = readFileSync(`${ROOT}db/0029_board_automation_activation.sql`, 'utf8')

function makeDb() {
  const db = new DatabaseSync(':memory:')
  db.exec(P1)
  db.exec(P2)
  return db
}

function config(db) {
  return Object.fromEntries(db.prepare('SELECT key, value_json FROM board_automation_config ORDER BY key').all().map((r) => [r.key, JSON.parse(r.value_json)]))
}

test('0029 enables automation for the pilot project only and leaves the D2/D3 config unchanged; idempotent', () => {
  const db = makeDb()
  const before = config(db)
  assert.equal(before.enabled, 0)
  assert.equal(before.pilot_project_id, null)

  db.exec(ACTIVATION)
  const after = config(db)
  assert.equal(after.enabled, 1)
  assert.equal(after.pilot_project_id, 'proj-race-team')
  for (const key of ['wip_in_progress_per_project', 'wip_open_board', 'idle_minutes', 'repeated_round_limit', 'notification_retry_cap', 'approval_expiry_hours', 'lease_seconds']) {
    assert.deepEqual(after[key], before[key], `${key} unchanged`)
  }
  assert.equal(after.wip_in_progress_per_project, 5)
  assert.equal(after.wip_open_board, 25)

  db.exec(ACTIVATION)
  assert.deepEqual(config(db), after)
})
