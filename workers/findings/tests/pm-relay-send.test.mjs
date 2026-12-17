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

/** Minimal Cloudflare D1 binding shim over node:sqlite (same pattern as pm-api.test). */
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

async function send(env, body, { bearer = FINDINGS, host = HOST } = {}) {
  const headers = { 'content-type': 'application/json' }
  if (bearer) headers.authorization = `Bearer ${bearer}`
  if (host) headers['x-host-token'] = host
  const res = await worker.fetch(new Request('https://worker.test/api/pm/relay/send', {
    method: 'POST',
    headers,
    body: JSON.stringify(body),
  }), env)
  const text = await res.text()
  let data = null
  try { data = JSON.parse(text) } catch { /* non-JSON */ }
  return { status: res.status, data, text }
}

const VALID = {
  recipientAgentId: 'session-owner-1',
  correlationId: 'T-T694-ADVISOR-11111111-2222-3333-4444-555555555555',
  subject: 'Advisor plan T-T694-ADVISOR-11111111: Q4 plan',
  body: 'Plan summary\noriginSurface=desktop-pm-advisor\noriginSession=session-owner-1\ncorrelationId=T-T694-ADVISOR-11111111-2222-1111-4444-555555555555',
  originSession: 'session-owner-1',
  originSurface: 'desktop-pm-advisor',
  taskId: 'T-694',
  assignmentId: 'asg-t694-advisor-plan-delivery-code-20261217',
  metadata: { deckTitle: 'Q4 plan' },
}

test('relay send is host-only: rejects missing/invalid bearer and host token', async () => {
  const { env } = makeEnv()
  const noBearer = await send(env, VALID, { bearer: null, host: HOST })
  assert.equal(noBearer.status, 401)
  const wrongBearer = await send(env, VALID, { bearer: 'nope', host: HOST })
  assert.equal(wrongBearer.status, 401)
  const noHost = await send(env, VALID, { bearer: FINDINGS, host: null })
  assert.equal(noHost.status, 403)
  assert.equal(noHost.data.error, 'host_token_required')
  const wrongHost = await send(env, VALID, { bearer: FINDINGS, host: 'wrong' })
  assert.equal(wrongHost.status, 403)
  assert.equal(wrongHost.data.error, 'host_token_required')
})

test('relay send validation: required fields, limits, unknown fields and client sender identity rejected', async () => {
  const { env, db } = makeEnv()
  for (const field of ['recipientAgentId', 'correlationId', 'body']) {
    const body = { ...VALID }
    delete body[field]
    const res = await send(env, body)
    assert.equal(res.status, 400, `${field} missing: ${res.text}`)
    assert.equal(res.data.error, 'validation_failed')
    assert.ok(res.data.errors.some((e) => e.includes(`${field} is required`)))
  }
  const unknown = await send(env, { ...VALID, unexpected: 'x' })
  assert.equal(unknown.status, 400)
  assert.ok(unknown.data.errors.some((e) => e.includes('unknown field: unexpected')))
  for (const key of ['senderKind', 'senderAgentId', 'sender_agent_id', 'senderAddress', 'from']) {
    const res = await send(env, { ...VALID, [key]: 'spoofed' })
    assert.equal(res.status, 400, `${key}: ${res.text}`)
    assert.ok(res.data.errors.some((e) => e.includes('sender identity is assigned by the host')), res.text)
  }
  const long = await send(env, { ...VALID, body: 'x'.repeat(8001) })
  assert.equal(long.status, 400)
  assert.ok(long.data.errors.some((e) => e.includes('at most 8000')))
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM watchdog_relay_messages').get().n, 0)
})

test('relay send inserts a watchdog-sourced relay row and the trigger writes the audit event', async () => {
  const { env, db } = makeEnv()
  const res = await send(env, VALID)
  assert.equal(res.status, 201, res.text)
  assert.equal(res.data.ok, true)
  assert.equal(res.data.replayed, false)
  assert.equal(res.data.status, 'queued')
  assert.equal(res.data.reviewStatus, 'not_required')
  assert.equal(res.data.recipientAgentId, 'session-owner-1')
  assert.match(res.data.relayId, /^relay_/)
  assert.equal(res.data.audit.event, 'created')
  assert.equal(res.data.audit.actor, 'watchdog')
  const row = db.prepare('SELECT * FROM watchdog_relay_messages WHERE id = ?').get(res.data.relayId)
  assert.equal(row.sender_kind, 'watchdog')
  assert.equal(row.sender_agent_id, null)
  assert.equal(row.recipient_kind, 'agent')
  assert.equal(row.recipient_agent_id, 'session-owner-1')
  assert.equal(row.thread_id, VALID.correlationId)
  assert.equal(row.source, 'system')
  assert.equal(row.source_ref, VALID.correlationId)
  assert.equal(row.status, 'queued')
  assert.equal(row.review_status, 'not_required')
  assert.equal(row.subject, VALID.subject)
  assert.equal(row.body, VALID.body)
  const meta = JSON.parse(row.metadata_json)
  assert.equal(meta.originSession, 'session-owner-1')
  assert.equal(meta.originSurface, 'desktop-pm-advisor')
  assert.equal(meta.correlationId, VALID.correlationId)
  assert.equal(meta.taskId, 'T-694')
  assert.equal(meta.assignmentId, VALID.assignmentId)
  assert.equal(meta.deckTitle, 'Q4 plan')
  assert.equal(meta.deliveredBy, 'host:desktop-pm-advisor')
  const events = db.prepare('SELECT * FROM watchdog_relay_message_events WHERE message_id = ?').all(res.data.relayId)
  assert.equal(events.length, 1)
  assert.equal(events[0].event, 'created')
  assert.equal(events[0].actor, 'watchdog')
  assert.equal(events[0].new_status, 'queued')
  assert.equal(events[0].new_review_status, 'not_required')
  // Poller-shaped query finds the row (queued agent message ordered by created_at).
  const queued = db.prepare("SELECT id FROM watchdog_relay_messages WHERE status = 'queued' AND recipient_kind = 'agent' ORDER BY created_at LIMIT 50").all()
  assert.deepEqual(queued.map((r) => r.id), [res.data.relayId])
})

test('relay send is idempotent by correlationId: replay returns the same row, changed payload conflicts', async () => {
  const { env, db } = makeEnv()
  const first = await send(env, VALID)
  assert.equal(first.status, 201, first.text)
  const replay = await send(env, VALID)
  assert.equal(replay.status, 200, replay.text)
  assert.equal(replay.data.replayed, true)
  assert.equal(replay.data.relayId, first.data.relayId)
  assert.equal(replay.data.audit, 'existing')
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM watchdog_relay_messages').get().n, 1)
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM watchdog_relay_message_events').get().n, 1)
  const conflict = await send(env, { ...VALID, body: 'different body with same correlation' })
  assert.equal(conflict.status, 409, conflict.text)
  assert.equal(conflict.data.error, 'relay_correlation_conflict')
  const stillOne = db.prepare('SELECT COUNT(*) AS n FROM watchdog_relay_messages').get().n
  assert.equal(stillOne, 1)
  // A different correlationId creates a new row to the same recipient.
  const other = await send(env, { ...VALID, correlationId: 'T-T694-ADVISOR-aaaaaaaa-2222-3333-4444-555555555555' })
  assert.equal(other.status, 201, other.text)
  assert.notEqual(other.data.relayId, first.data.relayId)
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM watchdog_relay_messages').get().n, 2)
})
