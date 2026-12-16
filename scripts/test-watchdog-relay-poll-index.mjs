import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'

const ROOT = new URL('..', import.meta.url).pathname
const MIGRATION = readFileSync(`${ROOT}db/0030_watchdog_relay_poll_index.sql`, 'utf8')
const POLL = `SELECT m.*, a.label AS sender_label
  FROM watchdog_relay_messages m
  LEFT JOIN watchdog_relay_agents a ON a.agent_id = m.sender_agent_id
 WHERE m.status = 'queued' AND m.recipient_kind = 'agent'
 ORDER BY m.created_at ASC LIMIT 50`

function makeDb() {
  const db = new DatabaseSync(':memory:')
  db.exec(`
    CREATE TABLE watchdog_relay_agents (agent_id TEXT PRIMARY KEY, label TEXT);
    CREATE TABLE watchdog_relay_messages (
      id TEXT PRIMARY KEY, sender_agent_id TEXT, recipient_kind TEXT NOT NULL,
      recipient_agent_id TEXT, body TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'queued',
      created_at TEXT NOT NULL, metadata_json TEXT NOT NULL DEFAULT '{}'
    );
    CREATE INDEX idx_wrm_recipient ON watchdog_relay_messages(recipient_kind, recipient_agent_id, status, created_at);
  `)
  return db
}

test('0030 adds idx_wrm_poll and the relay poll uses it without a temp sort', () => {
  const db = makeDb()
  assert.ok(db.prepare("SELECT name FROM sqlite_master WHERE type='index' AND name='idx_wrm_recipient'").get(), 'old index present')
  db.exec(MIGRATION)
  assert.ok(db.prepare("SELECT name FROM sqlite_master WHERE type='index' AND name='idx_wrm_recipient'").get(), 'idx_wrm_recipient untouched')
  assert.ok(db.prepare("SELECT name FROM sqlite_master WHERE type='index' AND name='idx_wrm_poll'").get(), 'idx_wrm_poll created')
  const plan = db.prepare(`EXPLAIN QUERY PLAN ${POLL}`).all().map((r) => r.detail).join('\n')
  assert.match(plan, /idx_wrm_poll/, `poll plan uses idx_wrm_poll:\n${plan}`)
  assert.doesNotMatch(plan, /TEMP B-TREE/i, `poll plan avoids temp sort:\n${plan}`)
  db.prepare("INSERT INTO watchdog_relay_messages(id,sender_agent_id,recipient_kind,recipient_agent_id,body,status,created_at) VALUES (?,?,?,?,?,?,?)").run('q1', null, 'agent', 'a1', 'queued', 'queued', '2026-12-16T03:00:00Z')
  db.prepare("INSERT INTO watchdog_relay_messages(id,sender_agent_id,recipient_kind,recipient_agent_id,body,status,created_at) VALUES (?,?,?,?,?,?,?)").run('d1', null, 'agent', 'a1', 'delivered', 'delivered', '2026-12-16T03:00:01Z')
  const rows = db.prepare(POLL).all()
  assert.equal(rows.length, 1)
  assert.equal(rows[0].id, 'q1')
})
