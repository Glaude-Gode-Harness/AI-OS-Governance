import test from 'node:test'
import assert from 'node:assert/strict'
import { readdirSync, readFileSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'

const ROOT = new URL('..', import.meta.url).pathname
const BASE = [
  'workers/findings/migrations/0004_planning.sql',
  'workers/findings/migrations/0005_roles.sql',
  'workers/findings/migrations/0006_lead_model.sql',
  'workers/findings/migrations/0009_memory_settings.sql',
  'db/0025_work_record.sql',
  'db/0027_board_automation.sql',
  'db/0028_repo_authority.sql',
  'db/0029_board_automation_activation.sql',
  'db/0031_approval_routing.sql',
  'db/0032_approval_routing_plan_delegation.sql',
  'db/0033_pm_control_plane.sql',
]
const INDEXES = [
  'idx_memory_events_action_at',
  'idx_velocity_sample_project_id',
  'idx_task_project_id',
]
const MIGRATION = readFileSync(`${ROOT}db/0034_d1_read_indexes.sql`, 'utf8')

function makeDb() {
  const db = new DatabaseSync(':memory:')
  db.exec('PRAGMA foreign_keys = ON;')
  for (const file of BASE) db.exec(readFileSync(`${ROOT}${file}`, 'utf8'))
  return db
}

function plan(db, sql) {
  return db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all().map((row) => row.detail).join('\n')
}

test('0034 declares all three live-created D1 read indexes and is idempotent', () => {
  const db = makeDb()
  db.exec(MIGRATION)
  db.exec(MIGRATION)
  const rows = db.prepare(
    `SELECT name, sql FROM sqlite_master WHERE type = 'index' AND name IN (${INDEXES.map(() => '?').join(',')}) ORDER BY name`,
  ).all(...INDEXES)
  assert.deepEqual(rows.map((row) => row.name), [...INDEXES].sort())
  assert.match(rows.find((row) => row.name === 'idx_memory_events_action_at').sql, /memory_events\s*\(\s*action,\s*at DESC\s*\)/i)
  assert.match(rows.find((row) => row.name === 'idx_velocity_sample_project_id').sql, /velocity_sample\s*\(\s*project_id,\s*id DESC\s*\)/i)
  assert.match(rows.find((row) => row.name === 'idx_task_project_id').sql, /task\s*\(\s*project_id,\s*id\s*\)/i)
})

test('0034 makes memory_events and the ordered velocity/task reads use indexes', () => {
  const db = makeDb()
  db.exec(MIGRATION)

  const memory = plan(db, "SELECT * FROM memory_events WHERE action IN ('watchdog','health') ORDER BY at DESC LIMIT 20")
  assert.match(memory, /SEARCH memory_events USING INDEX idx_memory_events_action_at/)

  const velocity = plan(db, "SELECT * FROM velocity_sample WHERE project_id = 'proj-race-team' ORDER BY id DESC LIMIT 1")
  assert.match(velocity, /SEARCH velocity_sample USING INDEX idx_velocity_sample_project_id/)
  assert.doesNotMatch(velocity, /TEMP B-TREE/)

  const task = plan(db, "SELECT id FROM task WHERE project_id = 'proj-race-team' ORDER BY id LIMIT 500")
  assert.match(task, /SEARCH task USING (?:COVERING )?INDEX idx_task_project_id/)
  assert.doesNotMatch(task, /TEMP B-TREE/)

  const taskStatus = plan(db, "SELECT id FROM task WHERE project_id = 'proj-race-team' AND status = 'assigned' ORDER BY id LIMIT 500")
  assert.match(taskStatus, /USING INDEX idx_task_project_id|USING INDEX idx_task_project/)
  assert.doesNotMatch(taskStatus, /SCAN task/)
})


test('Worker migration directory includes the governance 0025-0034 migrations unchanged', () => {
  const names = [
    '0025_work_record.sql', '0026_board_archive.sql', '0027_board_automation.sql',
    '0028_repo_authority.sql', '0029_board_automation_activation.sql',
    '0030_watchdog_relay_poll_index.sql', '0031_approval_routing.sql',
    '0032_approval_routing_plan_delegation.sql', '0033_pm_control_plane.sql',
    '0034_d1_read_indexes.sql',
  ]
  for (const name of names) {
    assert.equal(
      readFileSync(`${ROOT}workers/findings/migrations/${name}`, 'utf8'),
      readFileSync(`${ROOT}db/${name}`, 'utf8'),
      `${name} copies are identical`,
    )
  }
})

test('Worker migrations apply from an empty database and retain the 0034 indexes', () => {
  const dir = `${ROOT}workers/findings/migrations`
  const files = readdirSync(dir).filter((name) => name.endsWith('.sql')).sort()
  const db = new DatabaseSync(':memory:')
  db.exec('PRAGMA foreign_keys = ON;')
  for (const file of files) db.exec(readFileSync(`${dir}/${file}`, 'utf8'))
  const found = db.prepare(
    `SELECT name FROM sqlite_master WHERE type = 'index' AND name IN (${INDEXES.map(() => '?').join(',')})`,
  ).all(...INDEXES).map((row) => row.name).sort()
  assert.deepEqual(found, [...INDEXES].sort())
  assert.ok(files.includes('0034_d1_read_indexes.sql'))
})
