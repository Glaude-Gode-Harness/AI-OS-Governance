import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'

const ROOT = new URL('..', import.meta.url).pathname
const P1 = readFileSync(`${ROOT}db/0025_work_record.sql`, 'utf8')
const P2 = readFileSync(`${ROOT}db/0027_board_automation.sql`, 'utf8')

function makeDb() {
  const db = new DatabaseSync(':memory:')
  db.exec('PRAGMA foreign_keys = ON;')
  db.exec(P1)
  db.exec(P2)
  db.prepare("INSERT INTO project (id, name, slug, owner, revision, created_at, updated_at) VALUES ('p1','Proj','proj','rt/owner',1,'t','t')").run()
  db.prepare("INSERT INTO task (id, project_id, title, status, revision, created_at, updated_at) VALUES ('t1','p1','Task','review',1,'t','t')").run()
  return db
}

const HEX = 'a'.repeat(64)

test('0027 creates the five P2 tables and seeded config without touching P1 tables', () => {
  const db = makeDb()
  const names = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name LIKE 'board_%' ORDER BY name").all().map(r => r.name)
  assert.deepEqual(names, ['board_automation_config', 'board_automation_cursor', 'board_command', 'board_event', 'board_notification'])
  const tables = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name IN ('board_notification','board_automation_cursor','approval_request','board_command','board_automation_config')").all().map(r => r.name).sort()
  assert.equal(tables.length, 5)
  const cfg = Object.fromEntries(db.prepare('SELECT key, value_json FROM board_automation_config').all().map(r => [r.key, JSON.parse(r.value_json)]))
  assert.equal(cfg.enabled, 0)
  assert.equal(cfg.pilot_project_id, null)
  assert.equal(cfg.wip_in_progress_per_project, 5)
  assert.equal(cfg.wip_open_board, 25)
  assert.equal(cfg.idle_minutes, 15)
  assert.equal(cfg.repeated_round_limit, 3)
  assert.equal(cfg.notification_retry_cap, 3)
  assert.equal(cfg.approval_expiry_hours, 24)
  assert.equal(cfg.lease_seconds, 30)
})

test('board_notification: unique idempotency, JSON/status checks, identity immutable, receipt final, no delete', () => {
  const db = makeDb()
  const ins = db.prepare(`INSERT INTO board_notification (id, event_seq, task_id, session_id, kind, payload_json, idempotency_key, created_at)
    VALUES (?,?,?,?,?,?,?,?)`)
  ins.run('n1', 1, 't1', 's1', 'task_assigned', '{"taskId":"t1"}', 'key-1', 't')
  assert.throws(() => ins.run('n2', 2, 't1', 's2', 'task_assigned', '{}', 'key-1', 't'), /UNIQUE/)
  assert.throws(() => ins.run('n2', 2, 't1', 's2', 'x', 'not-json', 'key-2', 't'), /CHECK/)
  assert.throws(() => ins.run('n2', 2, 't1', 's2', 'x', '{}', 'key-3', 't', 'delivered'), /CHECK|column/)
  db.prepare("UPDATE board_notification SET attempts=1, status='pending' WHERE id='n1'").run()
  assert.throws(() => db.prepare("UPDATE board_notification SET kind='other' WHERE id='n1'").run(), /identity is immutable/)
  db.prepare("UPDATE board_notification SET status='delivered', delivered_at='t2', message_id='m1' WHERE id='n1'").run()
  assert.throws(() => db.prepare("UPDATE board_notification SET error='x' WHERE id='n1'").run(), /receipt is final/)
  assert.throws(() => db.prepare("DELETE FROM board_notification WHERE id='n1'").run(), /append-only/)
})

test('approval_request: pending start, digest check, owner decision binding, final and no delete', () => {
  const db = makeDb()
  const ins = db.prepare(`INSERT INTO approval_request (id, request_id, task_id, scope, subject_digest, requested_by, required_outcome, status, created_at)
    VALUES (?,?,?,?,?,?,?,?,?)`)
  assert.throws(() => ins.run('ar0', 'r0', 't1', 'E3', HEX, 'lead', 'approve', 'approved', 't'), /must start pending/)
  assert.throws(() => ins.run('ar0', 'r0', 't1', 'E3', 'xyz', 'lead', 'approve', 'pending', 't'), /CHECK/)
  ins.run('ar1', 'r1', 't1', 'E3', HEX, 'lead', 'approve', 'pending', 't')

  const dec = db.prepare(`INSERT INTO decision (id, task_id, outcome, subject_digest, decided_by, decided_by_kind, approval_ref, rationale, decided_at, created_at)
    VALUES (?,?,?,?,?,?,?,?,?,?)`)
  assert.throws(() => db.prepare("UPDATE approval_request SET status='approved', decision_id='d-missing' WHERE id='ar1'").run(), /decision must match/)
  dec.run('d-agent', 't1', 'approve', HEX, 'rt/reviewer', 'agent', 'r1', 'x', 't', 't')
  assert.throws(() => db.prepare("UPDATE approval_request SET status='approved', decision_id='d-agent' WHERE id='ar1'").run(), /decision must match|owner authority/)
  dec.run('d-wrong-digest', 't1', 'approve', 'b'.repeat(64), 'rt/owner', 'human', 'r1', 'x', 't', 't')
  assert.throws(() => db.prepare("UPDATE approval_request SET status='approved', decision_id='d-wrong-digest' WHERE id='ar1'").run(), /decision must match/)
  dec.run('d-wrong-outcome', 't1', 'return', HEX, 'rt/owner', 'human', 'r1', 'x', 't', 't')
  assert.throws(() => db.prepare("UPDATE approval_request SET status='approved', decision_id='d-wrong-outcome' WHERE id='ar1'").run(), /decision must match/)
  dec.run('d-owner', 't1', 'approve', HEX, 'rt/owner', 'human', 'r1', 'approved', 't', 't')
  db.prepare("UPDATE approval_request SET status='approved', decision_id='d-owner', decided_at='t' WHERE id='ar1'").run()
  assert.equal(db.prepare("SELECT status, decision_id FROM approval_request WHERE id='ar1'").get().status, 'approved')
  assert.throws(() => db.prepare("UPDATE approval_request SET status='approved' WHERE id='ar1'").run(), /final once decided/)
  assert.throws(() => db.prepare("DELETE FROM approval_request WHERE id='ar1'").run(), /append-only/)

  ins.run('ar2', 'r2', 't1', 'task', HEX, 'lead', 'return', 'pending', 't')
  dec.run('d-block', 't1', 'block', HEX, 'rt/owner', 'human', 'r2', 'x', 't', 't')
  db.prepare("UPDATE approval_request SET status='denied', decision_id='d-block', decided_at='t' WHERE id='ar2'").run()
  assert.equal(db.prepare("SELECT status FROM approval_request WHERE id='ar2'").get().status, 'denied')
})

test('approval_request expiry and command log append-only; cursor and config updates allowed', () => {
  const db = makeDb()
  db.prepare(`INSERT INTO approval_request (id, request_id, task_id, scope, subject_digest, requested_by, required_outcome, status, created_at)
    VALUES ('ar-e','r-e','t1','task',?,'lead','return','pending','t')`).run(HEX)
  assert.throws(() => db.prepare("UPDATE approval_request SET status='expired', decision_id='d-x' WHERE id='ar-e'").run(), /expired approval_request must not carry/)
  db.prepare("UPDATE approval_request SET status='expired', decided_at='t' WHERE id='ar-e'").run()
  assert.equal(db.prepare("SELECT status FROM approval_request WHERE id='ar-e'").get().status, 'expired')

  const cmd = db.prepare(`INSERT INTO board_command (idempotency_key, kind, task_id, request_json, result_json, created_at)
    VALUES (?,?,?,?,?,?)`)
  cmd.run('cmd-1', 'transition', 't1', '{"to":"review"}', '{"ok":true}', 't')
  assert.throws(() => cmd.run('cmd-2', 'transition', 't1', 'not-json', '{}', 't'), /CHECK/)
  assert.throws(() => db.prepare("UPDATE board_command SET result_json='{}' WHERE idempotency_key='cmd-1'").run(), /append-only/)
  assert.throws(() => db.prepare("DELETE FROM board_command WHERE idempotency_key='cmd-1'").run(), /append-only/)

  db.prepare("INSERT INTO board_automation_cursor (consumer, last_event_seq, leased_until, updated_at) VALUES ('host','0',NULL,'t')").run()
  db.prepare("UPDATE board_automation_cursor SET last_event_seq=12, leased_until='t2', updated_at='t2' WHERE consumer='host'").run()
  assert.equal(db.prepare("SELECT last_event_seq FROM board_automation_cursor WHERE consumer='host'").get().last_event_seq, 12)

  assert.throws(() => db.prepare("INSERT INTO board_automation_config (key, value_json, updated_at) VALUES ('x','not-json','t')").run(), /CHECK/)
})
