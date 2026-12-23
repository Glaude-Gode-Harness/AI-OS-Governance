import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'

const MIG = new URL('../migrations/', import.meta.url)
const USAGE = readFileSync(new URL('0037_usage_events.sql', MIG), 'utf8')
const IMMUTABLE = readFileSync(new URL('0042_usage_event_immutable_reconcile.sql', MIG), 'utf8')

function makeDb() {
  const db = new DatabaseSync(':memory:')
  db.exec('CREATE TABLE project (id TEXT PRIMARY KEY);')
  db.exec("INSERT INTO project (id) VALUES ('proj-race-team');")
  db.exec(USAGE)
  db.exec(IMMUTABLE)
  return db
}

const ROW = [
  'usage-1',
  'session-1',
  'proj-race-team',
  'deepseek-account',
  'deepseek-flash',
  '2026-12-21T19:20:16.335Z',
  10,
  20,
  30,
  0,
  0,
  60,
  0.5,
  'dsh-session-event',
  '2026-12-21T19:20:17.000Z',
]

function insertRow(db, id = 'usage-1') {
  db.prepare(
    `INSERT INTO usage_event
      (id, session_id, project_id, provider, model, occurred_at,
       input_tokens, output_tokens, cache_read_tokens, cache_write_tokens,
       reasoning_tokens, total_tokens, cost_usd, source, recorded_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(id, ...ROW.slice(1))
}

test('0042 creates both append-only triggers on usage_event', () => {
  const db = new DatabaseSync(':memory:')
  db.exec('CREATE TABLE project (id TEXT PRIMARY KEY);')
  db.exec(USAGE)
  const before = db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'trigger' AND tbl_name = 'usage_event' ORDER BY name")
    .all()
  assert.deepEqual(before, [])
  db.exec(IMMUTABLE)
  const after = db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'trigger' AND tbl_name = 'usage_event' ORDER BY name")
    .all()
    .map((r) => r.name)
  assert.deepEqual(after, ['trg_usage_event_no_delete', 'trg_usage_event_no_update'])
  // Idempotent replay.
  db.exec(IMMUTABLE)
})

test('usage_event accepts INSERT and replay ON CONFLICT DO NOTHING, but rejects UPDATE and DELETE', () => {
  const db = makeDb()
  insertRow(db, 'usage-1')
  // Replay of the same id is a no-op (INSERT ... ON CONFLICT(id) DO NOTHING).
  db.prepare(
    `INSERT INTO usage_event
      (id, session_id, project_id, provider, model, occurred_at,
       input_tokens, output_tokens, cache_read_tokens, cache_write_tokens,
       reasoning_tokens, total_tokens, cost_usd, source, recorded_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(id) DO NOTHING`
  ).run('usage-1', ...ROW.slice(1))
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM usage_event').get().n, 1)

  assert.throws(
    () => db.prepare('UPDATE usage_event SET total_tokens = 999 WHERE id = ?').run('usage-1'),
    /usage_event_append_only/
  )
  assert.throws(
    () => db.prepare('DELETE FROM usage_event WHERE id = ?').run('usage-1'),
    /usage_event_append_only/
  )
  // The row is unchanged and still present.
  const row = db.prepare('SELECT total_tokens FROM usage_event WHERE id = ?').get('usage-1')
  assert.equal(row.total_tokens, 60)

  // A new distinct event still inserts.
  insertRow(db, 'usage-2')
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM usage_event').get().n, 2)
})

test('owner-approved purge: 0042 deletes source projection-cache rows only, before the triggers', () => {
  const db = new DatabaseSync(':memory:')
  db.exec('CREATE TABLE project (id TEXT PRIMARY KEY);')
  db.exec("INSERT INTO project (id) VALUES ('proj-race-team');")
  db.exec(USAGE)
  insertRow(db, 'usage-live-1')
  const insertProjection = db.prepare(
    `INSERT INTO usage_event
      (id, session_id, project_id, provider, model, occurred_at,
       input_tokens, output_tokens, cache_read_tokens, cache_write_tokens,
       reasoning_tokens, total_tokens, cost_usd, source, recorded_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  )
  insertProjection.run('projection-cache:s1', ...ROW.slice(1, 13), 'projection-cache', ROW[14])
  insertProjection.run('projection-cache:s2', ...ROW.slice(1, 13), 'projection-cache', ROW[14])
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM usage_event').get().n, 3)
  db.exec(IMMUTABLE)
  assert.deepEqual(
    db.prepare('SELECT id FROM usage_event ORDER BY id').all().map((r) => r.id),
    ['usage-live-1']
  )
  const triggers = db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'trigger' AND tbl_name = 'usage_event' ORDER BY name")
    .all()
    .map((r) => r.name)
  assert.deepEqual(triggers, ['trg_usage_event_no_delete', 'trg_usage_event_no_update'])
})
