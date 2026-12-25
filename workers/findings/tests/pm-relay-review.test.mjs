import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import worker from '../src/index.mjs'

const ROOT = new URL('../../../db/', import.meta.url)
const MIG = new URL('../migrations/', import.meta.url)
const SQL = [
  readFileSync(new URL('0020_watchdog_relay.sql', MIG), 'utf8'),
  readFileSync(new URL('0021_watchdog_relay_source_unique.sql', MIG), 'utf8'),
  readFileSync(new URL('0030_watchdog_relay_poll_index.sql', ROOT), 'utf8'),
]
const FINDINGS = 'findings-test'
const HOST = 'host-test'
const AT = '2026-12-25T12:00:00.000Z'

/** Minimal Cloudflare D1 binding shim over node:sqlite (same pattern as pm-relay-send.test). */
function makeD1(db) {
  function statement(sql, params = []) {
    return {
      bind(...next) { return statement(sql, next) },
      async all() { return { results: db.prepare(sql).all(...params) } },
      async first() { return db.prepare(sql).get(...params) ?? null },
      async run() {
        const result = db.prepare(sql).run(...params)
        return { meta: { changes: Number(result.changes ?? 0) } }
      },
    }
  }
  return {
    prepare(sql) { return statement(sql) },
    async batch(statements) {
      db.exec('BEGIN')
      try {
        for (const item of statements) await item.run()
        db.exec('COMMIT')
      } catch (error) {
        db.exec('ROLLBACK')
        throw error
      }
      return []
    },
  }
}

function makeEnv() {
  const db = new DatabaseSync(':memory:')
  db.exec('PRAGMA foreign_keys = ON;')
  for (const sql of SQL) db.exec(sql)
  const env = { FINDINGS_TOKEN: FINDINGS, HOST_TOKEN: HOST, FINDINGS_DB: makeD1(db) }
  return { env, db }
}

/** An agent asking the watchdog something: the row the review verbs exist to answer. */
function seedAgentMessage(db, { id = 'relay_ask_1', threadId = 'thread-ask-1', agentId = 'session-a', body = 'I am blocked on approval for the deploy.' } = {}) {
  db.prepare(
    `INSERT INTO watchdog_relay_messages
       (id, thread_id, sender_kind, sender_agent_id, recipient_kind, recipient_agent_id,
        subject, body, source, status, review_status, created_at, metadata_json)
     VALUES (?, ?, 'agent', ?, 'watchdog', NULL, ?, ?, 'session', 'queued', 'pending', ?, '{}')`,
  ).run(id, threadId, agentId, 'Blocked on approval', body, AT)
  return id
}

async function call(env, path, { method = 'GET', body, bearer = FINDINGS, host = HOST, actor } = {}) {
  const headers = { 'content-type': 'application/json' }
  if (bearer) headers.authorization = `Bearer ${bearer}`
  if (host) headers['x-host-token'] = host
  if (actor) headers['x-actor'] = actor
  const res = await worker.fetch(new Request(`https://worker.test${path}`, {
    method,
    headers,
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  }), env)
  const text = await res.text()
  let data = null
  try { data = JSON.parse(text) } catch { /* non-JSON */ }
  return { status: res.status, data, text }
}

test('relay review routes are host-only', async () => {
  const { env, db } = makeEnv()
  seedAgentMessage(db)
  const inbox = await call(env, '/api/pm/relay/inbox', { host: null })
  assert.equal(inbox.status, 403)
  const review = await call(env, '/api/pm/relay/review', {
    method: 'POST', host: null, body: { id: 'relay_ask_1', decision: 'cleared' },
  })
  assert.equal(review.status, 403)
})

test('the inbox lists what agents asked and still waits', async () => {
  const { env, db } = makeEnv()
  seedAgentMessage(db)
  const res = await call(env, '/api/pm/relay/inbox')
  assert.equal(res.status, 200)
  assert.equal(res.data.ok, true)
  assert.equal(res.data.pending, 1)
  assert.equal(res.data.messages.length, 1)
  const [message] = res.data.messages
  assert.equal(message.id, 'relay_ask_1')
  assert.equal(message.senderKind, 'agent')
  assert.equal(message.recipientKind, 'watchdog')
  assert.equal(message.reviewStatus, 'pending')
  assert.equal(message.status, 'queued')
})

test('clearing a message answers the agent in the same thread', async () => {
  const { env, db } = makeEnv()
  seedAgentMessage(db)
  const reviewed = await call(env, '/api/pm/relay/review', {
    method: 'POST',
    actor: 'rt/owner',
    body: { id: 'relay_ask_1', decision: 'cleared', note: 'Approved for this lap.', reply: 'Approved — go ahead and deploy.' },
  })
  assert.equal(reviewed.status, 200)
  assert.equal(reviewed.data.message.reviewStatus, 'cleared')
  assert.equal(reviewed.data.message.status, 'read')
  assert.equal(reviewed.data.message.reviewedBy, 'rt/owner')
  assert.ok(reviewed.data.replyId)
  assert.equal(reviewed.data.threadId, 'thread-ask-1')

  // The reply is a watchdog-sourced row, queued for the agent that asked.
  const row = db.prepare('SELECT * FROM watchdog_relay_messages WHERE id = ?').get(reviewed.data.replyId)
  assert.equal(row.sender_kind, 'watchdog')
  assert.equal(row.recipient_kind, 'agent')
  assert.equal(row.recipient_agent_id, 'session-a')
  assert.equal(row.thread_id, 'thread-ask-1')
  assert.equal(row.status, 'queued')
  assert.equal(row.review_status, 'not_required')
  assert.equal(row.body, 'Approved — go ahead and deploy.')

  // The thread holds the question and the answer, and the triggers audited both.
  const thread = await call(env, '/api/pm/relay/thread?id=relay_ask_1')
  assert.equal(thread.status, 200)
  assert.equal(thread.data.messages.length, 2)
  const events = thread.data.events.map((event) => event.event)
  assert.ok(events.includes('created'))
  assert.ok(events.includes('updated'))
  const cleared = thread.data.events.find((event) => event.newReviewStatus === 'cleared')
  assert.equal(cleared.oldReviewStatus, 'pending')
  assert.equal(cleared.actor, 'rt/owner')
})

test('a message is reviewed once', async () => {
  const { env, db } = makeEnv()
  seedAgentMessage(db)
  const first = await call(env, '/api/pm/relay/review', {
    method: 'POST', body: { id: 'relay_ask_1', decision: 'cleared' },
  })
  assert.equal(first.status, 200)
  const second = await call(env, '/api/pm/relay/review', {
    method: 'POST', body: { id: 'relay_ask_1', decision: 'flagged' },
  })
  assert.equal(second.status, 409)
  assert.equal(second.data.error, 'relay_already_reviewed')
  assert.equal(second.data.reviewStatus, 'cleared')
})

test('blocking a message refuses it and answers nothing', async () => {
  const { env, db } = makeEnv()
  seedAgentMessage(db)
  const res = await call(env, '/api/pm/relay/review', {
    method: 'POST',
    body: { id: 'relay_ask_1', decision: 'blocked', note: 'Out of scope for this lap.', reply: 'ignored' },
  })
  assert.equal(res.status, 200)
  assert.equal(res.data.message.reviewStatus, 'blocked')
  assert.equal(res.data.message.status, 'blocked')
  assert.equal(res.data.replyId, null)
  const replies = db.prepare('SELECT COUNT(*) AS n FROM watchdog_relay_messages WHERE sender_kind = ?').get('watchdog')
  assert.equal(replies.n, 0)
})

test('only a message addressed to the watchdog is reviewable', async () => {
  const { env, db } = makeEnv()
  db.prepare(
    `INSERT INTO watchdog_relay_messages
       (id, thread_id, sender_kind, sender_agent_id, recipient_kind, recipient_agent_id,
        subject, body, source, status, review_status, created_at, metadata_json)
     VALUES ('relay_reply_1', 'thread-x', 'watchdog', NULL, 'agent', 'session-a',
             'Re: x', 'answer', 'owner', 'queued', 'not_required', ?, '{}')`,
  ).run(AT)
  const res = await call(env, '/api/pm/relay/review', {
    method: 'POST', body: { id: 'relay_reply_1', decision: 'cleared' },
  })
  assert.equal(res.status, 409)
  assert.equal(res.data.error, 'relay_not_reviewable')
})

test('review validates its body', async () => {
  const { env, db } = makeEnv()
  seedAgentMessage(db)
  const missing = await call(env, '/api/pm/relay/review', { method: 'POST', body: { id: 'relay_ask_1' } })
  assert.equal(missing.status, 400)
  assert.equal(missing.data.error, 'validation_failed')
  const badDecision = await call(env, '/api/pm/relay/review', {
    method: 'POST', body: { id: 'relay_ask_1', decision: 'approved' },
  })
  assert.equal(badDecision.status, 400)
  const unknown = await call(env, '/api/pm/relay/review', {
    method: 'POST', body: { id: 'relay_ask_1', decision: 'cleared', sender: 'agent' },
  })
  assert.equal(unknown.status, 400)
  const notFound = await call(env, '/api/pm/relay/review', {
    method: 'POST', body: { id: 'relay_missing', decision: 'cleared' },
  })
  assert.equal(notFound.status, 404)
})

test('an agent mailbox acknowledges delivery and read, forward only', async () => {
  const { env, db } = makeEnv()
  seedAgentMessage(db)
  const reviewed = await call(env, '/api/pm/relay/review', {
    method: 'POST', body: { id: 'relay_ask_1', decision: 'cleared', reply: 'Go ahead.' },
  })
  const replyId = reviewed.data.replyId

  const delivered = await call(env, '/api/pm/relay/ack', { method: 'POST', body: { ids: [replyId] } })
  assert.equal(delivered.status, 200)
  assert.deepEqual(delivered.data.acknowledged, [replyId])
  assert.equal(db.prepare('SELECT status FROM watchdog_relay_messages WHERE id = ?').get(replyId).status, 'delivered')

  const read = await call(env, '/api/pm/relay/ack', { method: 'POST', body: { ids: [replyId], status: 'read' } })
  assert.equal(read.status, 200)
  const row = db.prepare('SELECT status, read_at FROM watchdog_relay_messages WHERE id = ?').get(replyId)
  assert.equal(row.status, 'read')
  assert.ok(row.read_at)

  // A message addressed to the watchdog is not an agent mailbox row.
  const watchdogRow = await call(env, '/api/pm/relay/ack', { method: 'POST', body: { ids: ['relay_ask_1'] } })
  assert.equal(watchdogRow.status, 200)
  assert.deepEqual(watchdogRow.data.acknowledged, [])
  assert.equal(watchdogRow.data.skipped.length, 1)

  const missing = await call(env, '/api/pm/relay/ack', { method: 'POST', body: { ids: ['relay_nope'] } })
  assert.deepEqual(missing.data.missing, ['relay_nope'])
})
