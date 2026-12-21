import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import worker from '../src/index.mjs'

const MIG = new URL('../migrations/', import.meta.url)
const SQL = [readFileSync(new URL('0039_project_payload.sql', MIG), 'utf8')]
const FINDINGS = 'findings-test'
const HOST = 'host-test'

/** Minimal Cloudflare D1 binding shim over node:sqlite (same pattern as profile tests). */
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
      try { for (const item of statements) await item.run(); db.exec('COMMIT') } catch (error) { db.exec('ROLLBACK'); throw error }
      return []
    },
  }
}

function makeEnv() {
  const db = new DatabaseSync(':memory:')
  db.exec('PRAGMA foreign_keys = ON;')
  for (const sql of SQL) db.exec(sql)
  // Minimal tables the health-check reads (no full migrations needed for this unit).
  db.exec(`CREATE TABLE IF NOT EXISTS task (id TEXT PRIMARY KEY, owner_session TEXT)`)
  db.exec(`CREATE TABLE IF NOT EXISTS runbooks (id TEXT PRIMARY KEY)`)
  db.exec(`CREATE TABLE IF NOT EXISTS governance_concerns (id TEXT PRIMARY KEY, status TEXT)`)
  db.exec(`CREATE TABLE IF NOT EXISTS watchdog_relay_messages (
    id TEXT PRIMARY KEY, thread_id TEXT, sender_kind TEXT, sender_agent_id TEXT, sender_address TEXT,
    recipient_kind TEXT, recipient_agent_id TEXT, subject TEXT, body TEXT, source TEXT DEFAULT 'session',
    source_ref TEXT, status TEXT DEFAULT 'queued', review_status TEXT DEFAULT 'not_required',
    reviewed_at TEXT, reviewed_by TEXT, review_note TEXT, created_at TEXT, delivered_at TEXT, read_at TEXT,
    metadata_json TEXT DEFAULT '{}')`)
  return { FINDINGS_TOKEN: FINDINGS, HOST_TOKEN: HOST, FINDINGS_DB: makeD1(db), __db: db }
}

function call(env, path, { bearer = FINDINGS, host = HOST, method = 'GET', body } = {}) {
  const headers = {}
  if (bearer) headers.authorization = `Bearer ${bearer}`
  if (host) headers['x-host-token'] = host
  const init = { method, headers }
  if (body !== undefined) {
    headers['content-type'] = 'application/json'
    init.body = JSON.stringify(body)
  }
  return worker.fetch(new Request(`https://worker.test${path}`, init), env)
}

async function request(env, path, options = {}) {
  const res = await call(env, path, options)
  const text = await res.text()
  let data = null
  try { data = JSON.parse(text) } catch { /* non-JSON */ }
  return { status: res.status, data, text }
}
const get = (env, path, options = {}) => request(env, path, { ...options, method: 'GET' })
const post = (env, path, body, options = {}) => request(env, path, { ...options, method: 'POST', body })

const FULL = {
  '0': { resources: ['workspace:/home/x', 'repo:AI-OS-Governance'] },
  '1': { concern_class: 'global+governance', concern_ids: [] },
  '2': { time_budget_minutes: 5, workspace: '/home/x', repo: 'AI-OS-Governance', db: 'race-team-findings', critical_rules: ['rule.a'], fallback: 'stop and report' },
  '3': { quality: 'passes review', efficiency: 'one lap', accuracy: 'cited', alignment: 'focus' },
  '4': { goal: 'deliver payload' },
  '5': { research_brief: 'brief', knowledge_targets: ['k1'], cartography_report: 'report' },
  '6': { docs: ['doc'], definitions: ['def'] },
  '7': { start_here: 'step 1', steps: ['step 1'], gates: ['G1'] },
}

test('create payload without a task/goal link is refused', async () => {
  const env = makeEnv()
  const res = await post(env, '/api/payload', { title: 'no link' })
  assert.equal(res.status, 400)
  assert.equal(res.data.error, 'validation_failed')
})

test('create payload: draft with missing fields listed (missing/null view)', async () => {
  const env = makeEnv()
  const res = await post(env, '/api/payload', { task_id: 'T-752', title: 'Payload', payload: { '0': { resources: ['repo'] } } })
  assert.equal(res.status, 201)
  assert.equal(res.data.ok, true)
  assert.equal(res.data.payload.status, 'draft')
  assert.ok(res.data.payload.missing.includes('phase:2'))
  assert.ok(res.data.payload.missing.includes('2.time_budget_minutes'))
  assert.equal(res.data.payload.health, 'unknown')
})

test('post merges phases and clears missing when complete (revision CAS)', async () => {
  const env = makeEnv()
  const created = await post(env, '/api/payload', { task_id: 'T-752', payload: {} })
  const id = created.data.payload.id
  const upd = await post(env, '/api/payload', { id, expectedRevision: 1, payload: FULL })
  assert.equal(upd.status, 200)
  assert.deepEqual(upd.data.payload.missing, [])
  assert.equal(upd.data.payload.revision, 2)
  assert.equal(upd.data.payload.status, 'posted')
  // stale revision → cas_conflict
  const stale = await post(env, '/api/payload', { id, expectedRevision: 1, payload: { '4': { goal: 'again' } } })
  assert.equal(stale.status, 409)
  assert.equal(stale.data.error, 'cas_conflict')
})

test('payload_missing returns the null/missing fields and health', async () => {
  const env = makeEnv()
  const created = await post(env, '/api/payload', { task_id: 'T-752', payload: { '0': { resources: ['x'] }, '2': { time_budget_minutes: 5, workspace: '', repo: 'r', db: 'd', critical_rules: [], fallback: 'f' } } })
  const id = created.data.payload.id
  const res = await request(env, '/mcp', { method: 'POST', body: { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'payload_missing', arguments: { id } } } })
  assert.equal(res.status, 200)
  const sc = res.data.result.structuredContent
  assert.equal(sc.ok, true)
  assert.ok(sc.missing.includes('2.workspace'))
  assert.ok(sc.missing.includes('2.critical_rules'))
})

test('healthcheck fails on an incomplete payload and reports to Watchdog + owning agent', async () => {
  const env = makeEnv()
  env.__db.exec("INSERT INTO task (id, owner_session) VALUES ('T-752', 'session-owner')")
  const created = await post(env, '/api/payload', { task_id: 'T-752', payload: { '0': { resources: ['x'] } } })
  const id = created.data.payload.id
  const hc = await post(env, `/api/payload/${id}/healthcheck`)
  assert.equal(hc.status, 200)
  assert.equal(hc.data.health, 'failed')
  assert.ok(hc.data.failed.includes('required_fields'))
  const msgs = env.__db.prepare('SELECT sender_kind, recipient_kind, recipient_agent_id FROM watchdog_relay_messages ORDER BY created_at').all()
  assert.ok(msgs.some((m) => m.recipient_kind === 'watchdog' && m.sender_kind === 'external'))
  assert.ok(msgs.some((m) => m.recipient_kind === 'agent' && m.recipient_agent_id === 'session-owner'))
  const patched = await get(env, `/api/payload/${id}`)
  assert.equal(patched.data.payload.health, 'failed')
  assert.ok(patched.data.payload.healthCheckedAt)
})

test('healthcheck healthy with a full payload and no watchdog report', async () => {
  const env = makeEnv()
  env.__db.exec("INSERT INTO task (id, owner_session) VALUES ('T-752', 'session-owner')")
  const created = await post(env, '/api/payload', { task_id: 'T-752', payload: FULL })
  const id = created.data.payload.id
  const hc = await post(env, `/api/payload/${id}/healthcheck`)
  assert.equal(hc.data.health, 'healthy')
  assert.deepEqual(hc.data.failed, [])
  const n = env.__db.prepare('SELECT COUNT(*) AS n FROM watchdog_relay_messages').get()
  assert.equal(Number(n.n), 0)
})

test('healthcheck resolves the runbook and concern ids when supplied', async () => {
  const env = makeEnv()
  env.__db.exec("INSERT INTO task (id, owner_session) VALUES ('T-752', 'session-owner')")
  env.__db.exec("INSERT INTO runbooks (id) VALUES ('rb/delivery-lap')")
  env.__db.exec("INSERT INTO governance_concerns (id, status) VALUES ('concern.gates.required', 'active')")
  const created = await post(env, '/api/payload', {
    task_id: 'T-752',
    payload: { ...FULL, '1': { concern_class: 'global+governance', concern_ids: ['concern.gates.required'] }, '7': { ...FULL['7'], runbook_id: 'rb/delivery-lap' } },
  })
  const id = created.data.payload.id
  const hc = await post(env, `/api/payload/${id}/healthcheck`)
  assert.equal(hc.data.health, 'healthy')
})

test('MCP: tools/list includes the payload tools; payload_get resolves by task_id', async () => {
  const env = makeEnv()
  const created = await post(env, '/api/payload', { task_id: 'T-752', payload: FULL })
  const id = created.data.payload.id
  const list = await request(env, '/mcp', { method: 'POST', body: { jsonrpc: '2.0', id: 1, method: 'tools/list' } })
  const names = list.data.result.tools.map((t) => t.name)
  for (const n of ['payload_get', 'payload_list', 'payload_post', 'payload_missing', 'payload_healthcheck']) assert.ok(names.includes(n), n)
  const got = await request(env, '/mcp', { method: 'POST', body: { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'payload_get', arguments: { task_id: 'T-752' } } } })
  assert.equal(got.data.result.structuredContent.ok, true)
  assert.equal(got.data.result.structuredContent.payload.id, id)
})

test('MCP: payload_post via bearer creates a payload (agent-callable)', async () => {
  const env = makeEnv()
  const res = await request(env, '/mcp', { method: 'POST', body: { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'payload_post', arguments: { task_id: 'T-752', payload: { '4': { goal: 'g' } } } } } })
  const sc = res.data.result.structuredContent
  assert.equal(sc.ok, true)
  assert.ok(sc.payload.id.startsWith('ply_'))
  assert.ok(sc.payload.missing.includes('phase:2'))
})
