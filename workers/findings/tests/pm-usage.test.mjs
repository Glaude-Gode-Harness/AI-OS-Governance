import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import worker from '../src/index.mjs'
import { PM_TOOLS, handlePmTool } from '../src/pm-api.mjs'

const ROOT = new URL('../../../db/', import.meta.url)
const MIG = new URL('../migrations/', import.meta.url)
const SQL = [
  readFileSync(new URL('0004_planning.sql', MIG), 'utf8'),
  readFileSync(new URL('0005_roles.sql', MIG), 'utf8'),
  readFileSync(new URL('0006_lead_model.sql', MIG), 'utf8'),
  readFileSync(new URL('0009_memory_settings.sql', MIG), 'utf8'),
  readFileSync(new URL('0025_work_record.sql', ROOT), 'utf8'),
  readFileSync(new URL('0027_board_automation.sql', ROOT), 'utf8'),
  readFileSync(new URL('0028_repo_authority.sql', ROOT), 'utf8'),
  readFileSync(new URL('0029_board_automation_activation.sql', ROOT), 'utf8'),
  readFileSync(new URL('0031_approval_routing.sql', ROOT), 'utf8'),
  readFileSync(new URL('0032_approval_routing_plan_delegation.sql', ROOT), 'utf8'),
  readFileSync(new URL('0033_pm_control_plane.sql', ROOT), 'utf8'),
  readFileSync(new URL('0037_usage_events.sql', MIG), 'utf8'),
  readFileSync(new URL('0045_model_price.sql', MIG), 'utf8'),
]
const FINDINGS = 'findings-test'
const HOST = 'host-test'
const AT = '2026-12-16T20:00:00.000Z'
const PILOT = 'proj-race-team'
const LEGACY = 'P-legacy-1'
const OTHER = 'proj-other'
const DAY_MS = 86400000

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

function seedBase(db) {
  db.prepare('INSERT INTO project (id, name, slug, owner, status, revision, created_at, updated_at) VALUES (?,?,?,?,?,1,?,?)').run(PILOT, 'Race Team', 'race-team', 'rt/owner', 'active', AT, AT)
  db.prepare('INSERT INTO project (id, name, slug, owner, status, revision, created_at, updated_at) VALUES (?,?,?,?,?,1,?,?)').run(LEGACY, 'Legacy Project', 'legacy-project', 'rt/owner', 'archived', AT, AT)
  db.prepare('INSERT INTO project (id, name, slug, owner, status, revision, created_at, updated_at) VALUES (?,?,?,?,?,1,?,?)').run(OTHER, 'Other Project', 'other-project', 'rt/owner', 'active', AT, AT)
  return db
}

function makeEnv() {
  const db = new DatabaseSync(':memory:')
  db.exec('PRAGMA foreign_keys = ON;')
  for (const sql of SQL) db.exec(sql)
  seedBase(db)
  const env = { FINDINGS_TOKEN: FINDINGS, HOST_TOKEN: HOST, FINDINGS_DB: makeD1(db) }
  return { env, db }
}

function setModelPrices(db, rows) {
  const effectiveFrom = '2026-01-01T00:00:00.000Z'
  for (const row of rows) {
    db.prepare(
      `INSERT INTO model_price (provider, model, effective_from, input_usd_per_million, output_usd_per_million,
         cache_read_usd_per_million, cache_write_usd_per_million, source, note, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, 'test', 'test', ?, ?)
       ON CONFLICT(provider, model, effective_from) DO UPDATE SET
         input_usd_per_million = excluded.input_usd_per_million,
         output_usd_per_million = excluded.output_usd_per_million,
         cache_read_usd_per_million = excluded.cache_read_usd_per_million,
         cache_write_usd_per_million = excluded.cache_write_usd_per_million,
         updated_at = excluded.updated_at`,
    ).run(
      row.provider, row.model, row.effectiveFrom ?? effectiveFrom,
      row.inputUsdPerMillion, row.outputUsdPerMillion, row.cacheReadUsdPerMillion, row.cacheWriteUsdPerMillion,
      AT, AT,
    )
  }
}

function call(env, path, { method = 'GET', body, bearer = FINDINGS, host = HOST, headers = {} } = {}) {
  const h = { ...headers }
  if (bearer) h.authorization = `Bearer ${bearer}`
  if (host) h['x-host-token'] = host
  if (body !== undefined) h['content-type'] = 'application/json'
  return worker.fetch(new Request(`https://worker.test${path}`, {
    method,
    headers: h,
    body: body === undefined ? undefined : JSON.stringify(body),
  }), env)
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

function expectOk(res, status = 200) {
  assert.equal(res.status, status, res.text)
  assert.equal(res.data.ok, true, res.text)
  return res.data
}
function expectError(res, status, error) {
  assert.equal(res.status, status, res.text)
  assert.equal(res.data.ok, false, res.text)
  if (error) assert.equal(res.data.error, error, res.text)
  return res.data
}

function usageCount(db) {
  return Number(db.prepare('SELECT COUNT(*) AS n FROM usage_event').get().n)
}

const NOW_MS = Date.now()
const daysAgo = (days) => new Date(NOW_MS - days * DAY_MS).toISOString()

function baseEvent(over = {}) {
  return {
    id: 'evt-1',
    sessionId: 'session-1',
    projectId: PILOT,
    occurredAt: daysAgo(1),
    ...over,
  }
}

function insertEvent(db, row) {
  const full = {
    agent_id: null,
    role_id: null,
    provider: null,
    model: null,
    input_tokens: 0,
    output_tokens: 0,
    cache_read_tokens: 0,
    cache_write_tokens: 0,
    reasoning_tokens: 0,
    total_tokens: null,
    cost_usd: null,
    source: 'dsh-session-event',
    recorded_at: AT,
    ...row,
  }
  db.prepare(
    `INSERT INTO usage_event (id, session_id, agent_id, role_id, project_id, provider, model, occurred_at,
       input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, reasoning_tokens, total_tokens,
       cost_usd, source, recorded_at)
     VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
  ).run(
    full.id, full.session_id, full.agent_id, full.role_id, full.project_id, full.provider, full.model,
    full.occurred_at, full.input_tokens, full.output_tokens, full.cache_read_tokens, full.cache_write_tokens,
    full.reasoning_tokens, full.total_tokens, full.cost_usd, full.source, full.recorded_at,
  )
}

async function mcpTool(env, name, args) {
  const res = await post(env, '/mcp', {
    jsonrpc: '2.0',
    id: 1,
    method: 'tools/call',
    params: { name, arguments: args },
  })
  const body = res.data
  return { status: res.status, rpc: body, structured: body?.result?.structuredContent, isError: body?.result?.isError }
}

function spyPmApi() {
  const calls = []
  const pmApi = async (request) => {
    const url = new URL(request.url)
    calls.push({ method: request.method, path: url.pathname, search: url.search })
    return new Response(JSON.stringify({ ok: true, projectId: PILOT, usage: {} }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    })
  }
  return { pmApi, calls }
}

// ---------------------------------------------------------------------------
// POST /api/pm/usage/record validation
// ---------------------------------------------------------------------------
test('usage record: rejects malformed batches and fields with validation_failed naming fields', async () => {
  const { env, db } = makeEnv()
  const emptyProjectErrors = async (body) => {
    const data = expectError(await post(env, '/api/pm/usage/record', body), 400, 'validation_failed')
    assert.ok(Array.isArray(data.errors) && data.errors.length > 0, JSON.stringify(data))
    return data.errors.join(' | ')
  }

  assert.match(await emptyProjectErrors({}), /events/)
  assert.match(await emptyProjectErrors({ events: [] }), /events/)
  assert.match(await emptyProjectErrors({ events: 'nope' }), /events/)
  assert.match(await emptyProjectErrors({ events: [baseEvent()], extra: 1 }), /extra/)
  const tooMany = Array.from({ length: 65 }, (_, i) => baseEvent({ id: `evt-${i}` }))
  assert.match(await emptyProjectErrors({ events: tooMany }), /64/)
  assert.match(await emptyProjectErrors({ events: ['not-an-object'] }), /events\[0\]/)

  const cases = [
    [{ id: '' }, /events\[0\]\.id/],
    [{ id: 'line\nbreak' }, /events\[0\]\.id/],
    [{ id: 'x'.repeat(161) }, /events\[0\]\.id/],
    [{ id: undefined }, /events\[0\]\.id/],
    [{ sessionId: '' }, /events\[0\]\.sessionId/],
    [{ sessionId: 'x'.repeat(161) }, /events\[0\]\.sessionId/],
    [{ sessionId: 'a\nb' }, /events\[0\]\.sessionId/],
    [{ projectId: '' }, /events\[0\]\.projectId/],
    [{ projectId: 'a\nb' }, /events\[0\]\.projectId/],
    [{ projectId: 'x'.repeat(65) }, /events\[0\]\.projectId/],
    [{ occurredAt: 'not-a-date' }, /events\[0\]\.occurredAt/],
    [{ occurredAt: '2026-12-20' }, /events\[0\]\.occurredAt/],
    [{ occurredAt: undefined }, /events\[0\]\.occurredAt/],
    [{ inputTokens: -1 }, /events\[0\]\.inputTokens/],
    [{ inputTokens: 1.5 }, /events\[0\]\.inputTokens/],
    [{ inputTokens: '5' }, /events\[0\]\.inputTokens/],
    [{ inputTokens: 1_000_000_000_001 }, /events\[0\]\.inputTokens/],
    [{ cacheReadTokens: 1_000_000_000_001 }, /events\[0\]\.cacheReadTokens/],
    [{ totalTokens: 4_000_000_000_001 }, /events\[0\]\.totalTokens/],
    [{ outputTokens: -1 }, /events\[0\]\.outputTokens/],
    [{ cacheReadTokens: 1.5 }, /events\[0\]\.cacheReadTokens/],
    [{ cacheWriteTokens: '1' }, /events\[0\]\.cacheWriteTokens/],
    [{ reasoningTokens: -2 }, /events\[0\]\.reasoningTokens/],
    [{ totalTokens: -1 }, /events\[0\]\.totalTokens/],
    [{ costUsd: -0.01 }, /events\[0\]\.costUsd/],
    [{ costUsd: '1' }, /events\[0\]\.costUsd/],
    [{ provider: 'x'.repeat(101) }, /events\[0\]\.provider/],
    [{ provider: 'a\nb' }, /events\[0\]\.provider/],
    [{ model: 'x'.repeat(101) }, /events\[0\]\.model/],
    [{ source: 'x'.repeat(41) }, /events\[0\]\.source/],
    [{ unknownField: 1 }, /unknown field: events\[0\]\.unknownField/],
  ]
  for (const [over, pattern] of cases) {
    const message = await emptyProjectErrors({ events: [baseEvent(over)] })
    assert.match(message, pattern, JSON.stringify(over))
  }
  assert.equal(usageCount(db), 0, 'invalid batches must insert nothing')
})

// ---------------------------------------------------------------------------
// Token bounds: real DSH session totals (hundreds of millions per field) and a
// four-way sum above 1e9 are legitimate; only values past the raised bounds reject.
// ---------------------------------------------------------------------------
test('usage record: accepts and stores large-but-legit session totals and rejects values past the bounds', async () => {
  const { env, db } = makeEnv()
  const large = {
    inputTokens: 900_000_000,
    outputTokens: 900_000_000,
    cacheReadTokens: 900_000_000,
    cacheWriteTokens: 900_000_000,
    reasoningTokens: 900_000_000,
    totalTokens: 1_800_000_000,
  }
  const ok = expectOk(await post(env, '/api/pm/usage/record', {
    events: [
      baseEvent({ id: 'big-1', sessionId: 's-big', ...large }),
      // One large event must not poison its valid neighbours in the same batch.
      baseEvent({ id: 'big-2', sessionId: 's-big', occurredAt: '2026-12-20T10:01:00Z' }),
    ],
  }))
  assert.deepEqual(ok, { ok: true, accepted: 2, inserted: 2, duplicates: 0 })
  const stored = db.prepare("SELECT * FROM usage_event WHERE id = 'big-1'").get()
  assert.equal(stored.input_tokens, 900_000_000)
  assert.equal(stored.output_tokens, 900_000_000)
  assert.equal(stored.cache_read_tokens, 900_000_000)
  assert.equal(stored.cache_write_tokens, 900_000_000)
  assert.equal(stored.reasoning_tokens, 900_000_000)
  assert.equal(stored.total_tokens, 1_800_000_000)

  // A legitimate four-way sum at the total bound (4e12) is accepted.
  const maxFourWay = expectOk(await post(env, '/api/pm/usage/record', {
    events: [baseEvent({
      id: 'big-max', sessionId: 's-big',
      inputTokens: 1_000_000_000_000,
      outputTokens: 1_000_000_000_000,
      cacheReadTokens: 1_000_000_000_000,
      cacheWriteTokens: 1_000_000_000_000,
      totalTokens: 4_000_000_000_000,
    })],
  }))
  assert.deepEqual(maxFourWay, { ok: true, accepted: 1, inserted: 1, duplicates: 0 })

  // Past the field bound: rejected, names the field and the actual bound, inserts nothing.
  const overField = expectError(await post(env, '/api/pm/usage/record', {
    events: [baseEvent({ id: 'over-field', inputTokens: 1_000_000_000_001 })],
  }), 400, 'validation_failed')
  assert.match(overField.errors.join(' | '), /events\[0\]\.inputTokens must be an integer between 0 and 1000000000000/)

  // Past the total bound: rejected with the total bound in the message, inserts nothing.
  const overTotal = expectError(await post(env, '/api/pm/usage/record', {
    events: [baseEvent({
      id: 'over-total',
      inputTokens: 1_000_000_000_000,
      totalTokens: 4_000_000_000_001,
    })],
  }), 400, 'validation_failed')
  assert.match(overTotal.errors.join(' | '), /events\[0\]\.totalTokens must be an integer between 0 and 4000000000000 or null/)

  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM usage_event WHERE id IN ('over-field', 'over-total')").get().n, 0)
})

// ---------------------------------------------------------------------------
// POST /api/pm/usage/record insert + idempotency
// ---------------------------------------------------------------------------
test('usage record: inserts valid events, normalizes UTC, and is idempotent by id (duplicates counted)', async () => {
  const { env, db } = makeEnv()
  const events = [
    baseEvent({ id: 's-1:1', sessionId: 's-1', occurredAt: '2026-12-20T12:00:00+02:00', inputTokens: 100, outputTokens: 50, cacheReadTokens: 10, cacheWriteTokens: 5, reasoningTokens: 2, totalTokens: 167, costUsd: 0.25, provider: 'deepseek', model: 'deepseek-chat', agentId: 'agent-1', roleId: 'rt/coder' }),
    baseEvent({ id: 's-1:2', sessionId: 's-1', occurredAt: '2026-12-20T10:01:00Z' }),
  ]
  const first = expectOk(await post(env, '/api/pm/usage/record', { events }))
  assert.deepEqual(first, { ok: true, accepted: 2, inserted: 2, duplicates: 0 })
  assert.equal(usageCount(db), 2)

  const stored = db.prepare("SELECT * FROM usage_event WHERE id = 's-1:1'").get()
  assert.equal(stored.occurred_at, '2026-12-20T10:00:00.000Z', 'occurredAt normalized to UTC ISO')
  assert.equal(stored.session_id, 's-1')
  assert.equal(stored.agent_id, 'agent-1')
  assert.equal(stored.role_id, 'rt/coder')
  assert.equal(stored.provider, 'deepseek')
  assert.equal(stored.model, 'deepseek-chat')
  assert.equal(stored.input_tokens, 100)
  assert.equal(stored.output_tokens, 50)
  assert.equal(stored.cache_read_tokens, 10)
  assert.equal(stored.cache_write_tokens, 5)
  assert.equal(stored.reasoning_tokens, 2)
  assert.equal(stored.total_tokens, 167)
  assert.equal(stored.cost_usd, 0.25)
  assert.equal(stored.source, 'dsh-session-event')
  assert.ok(typeof stored.recorded_at === 'string' && stored.recorded_at.length > 0)

  const defaults = db.prepare("SELECT * FROM usage_event WHERE id = 's-1:2'").get()
  for (const field of ['input_tokens', 'output_tokens', 'cache_read_tokens', 'cache_write_tokens', 'reasoning_tokens']) {
    assert.equal(defaults[field], 0, field)
  }
  assert.equal(defaults.total_tokens, null)
  assert.equal(defaults.cost_usd, null)
  assert.equal(defaults.agent_id, null)
  assert.equal(defaults.role_id, null)
  assert.equal(defaults.provider, null)
  assert.equal(defaults.model, null)

  const replay = expectOk(await post(env, '/api/pm/usage/record', { events }))
  assert.deepEqual(replay, { ok: true, accepted: 2, inserted: 0, duplicates: 2 })
  assert.equal(usageCount(db), 2)

  const mixed = expectOk(await post(env, '/api/pm/usage/record', {
    events: [events[0], baseEvent({ id: 's-1:3', sessionId: 's-1', occurredAt: '2026-12-20T10:02:00Z' })],
  }))
  assert.deepEqual(mixed, { ok: true, accepted: 2, inserted: 1, duplicates: 1 })
  assert.equal(usageCount(db), 3)
})

// ---------------------------------------------------------------------------
// POST /api/pm/usage/record rejects unknown project ids (no orphaned rows)
// ---------------------------------------------------------------------------
test('usage record: unknown projectId is 404 project_not_found, inserts nothing, and a valid project still records', async () => {
  const { env, db } = makeEnv()

  // A batch mixing a valid project with an unknown one must insert nothing.
  const mixed = await post(env, '/api/pm/usage/record', {
    events: [
      baseEvent({ id: 'mix-1', projectId: PILOT }),
      baseEvent({ id: 'mix-2', projectId: 'proj-does-not-exist' }),
    ],
  })
  const missing = expectError(mixed, 404, 'project_not_found')
  assert.equal(missing.projectId, 'proj-does-not-exist')
  assert.equal(usageCount(db), 0, 'no row may be inserted for a batch with an unknown projectId')

  // The first unknown id in batch order is named.
  const twoUnknown = await post(env, '/api/pm/usage/record', {
    events: [
      baseEvent({ id: 'unk-1', projectId: 'proj-missing-a' }),
      baseEvent({ id: 'unk-2', projectId: 'proj-missing-b' }),
    ],
  })
  assert.equal(expectError(twoUnknown, 404, 'project_not_found').projectId, 'proj-missing-a')
  assert.equal(usageCount(db), 0)

  // An existing non-pilot project is accepted.
  const valid = expectOk(await post(env, '/api/pm/usage/record', {
    events: [baseEvent({ id: 'ok-1', projectId: OTHER })],
  }))
  assert.deepEqual(valid, { ok: true, accepted: 1, inserted: 1, duplicates: 0 })
  assert.equal(usageCount(db), 1)
})

// ---------------------------------------------------------------------------
// POST /api/pm/usage/record body cap: accepts a full 64-event batch, other
// routes keep the shared 32 KiB cap
// ---------------------------------------------------------------------------
test('usage record: a 64-event max-length batch exceeds the shared cap but is accepted; other routes keep 413', async () => {
  const { env, db } = makeEnv()
  const pad = (text, length, char) => text.padEnd(length, char)
  const events = Array.from({ length: 64 }, (_, i) => baseEvent({
    id: pad(`evt-${i}`, 160, 'x'),
    sessionId: pad(`sess-${i}`, 160, 's'),
    agentId: pad('agent', 160, 'a'),
    roleId: pad('rt/coder', 100, 'r'),
    provider: pad('deepseek', 100, 'p'),
    model: pad('model', 100, 'm'),
    source: pad('dsh-session-event', 40, 't'),
    inputTokens: 1,
    outputTokens: 2,
  }))
  const body = JSON.stringify({ events })
  assert.ok(body.length > 32 * 1024, `batch body must exceed the shared 32 KiB cap (got ${body.length})`)
  assert.ok(body.length <= 160 * 1024, `batch body must fit the per-route cap (got ${body.length})`)
  const recorded = expectOk(await post(env, '/api/pm/usage/record', { events }))
  assert.deepEqual(recorded, { ok: true, accepted: 64, inserted: 64, duplicates: 0 })
  assert.equal(usageCount(db), 64)

  // The usage route still enforces its own 160 KiB cap.
  const tooBigUsage = await post(env, '/api/pm/usage/record', {
    events: [baseEvent({ id: 'big-1' })],
    pad: 'x'.repeat(160 * 1024),
  })
  const tooBigUsageBody = expectError(tooBigUsage, 413, 'payload_too_large')
  assert.equal(tooBigUsageBody.maxBytes, 160 * 1024)

  // Other routes keep the shared 32 KiB cap (velocity/sample parses the body before any gate).
  const tooBigSample = await post(env, '/api/pm/velocity/sample', { runningAgents: 1, pad: 'x'.repeat(40 * 1024) })
  const tooBigSampleBody = expectError(tooBigSample, 413, 'payload_too_large')
  assert.equal(tooBigSampleBody.maxBytes, 32 * 1024)
})

// ---------------------------------------------------------------------------
// GET /api/pm/usage aggregates, cost resolution, breakdowns, window filtering
// ---------------------------------------------------------------------------
test('usage read: totals, cost resolution (stored + config + unpriced), byModel/byAgent/byDay/recent and window filtering', async () => {
  const { env, db } = makeEnv()
  setModelPrices(db, [
    { provider: 'deepseek', model: 'deepseek-chat', inputUsdPerMillion: 1, outputUsdPerMillion: 2, cacheReadUsdPerMillion: 0.5, cacheWriteUsdPerMillion: 0.25 },
    { provider: 'deepseek', model: 'deepseek-reasoner', inputUsdPerMillion: 2, outputUsdPerMillion: 4, cacheReadUsdPerMillion: 1, cacheWriteUsdPerMillion: 0.5 },
  ])
  const e1At = daysAgo(1)
  const e2At = daysAgo(2)
  const e3At = daysAgo(3)
  const e4At = daysAgo(4)
  const oldAt = daysAgo(45)
  insertEvent(db, { id: 'evt-1', session_id: 'session-1', agent_id: 'agent-1', role_id: 'rt/coder', project_id: PILOT, provider: 'deepseek', model: 'deepseek-chat', occurred_at: e1At, input_tokens: 1000, output_tokens: 500, cache_read_tokens: 200, cache_write_tokens: 100, reasoning_tokens: 50 })
  insertEvent(db, { id: 'evt-2', session_id: 'session-2', agent_id: 'agent-2', role_id: 'rt/reviewer', project_id: PILOT, provider: 'deepseek', model: 'deepseek-reasoner', occurred_at: e2At, input_tokens: 200, output_tokens: 100, cache_read_tokens: 40, cache_write_tokens: 20, reasoning_tokens: 10, total_tokens: 999 })
  insertEvent(db, { id: 'evt-3', session_id: 'session-3', project_id: PILOT, provider: 'other', model: 'unknown-model', occurred_at: e3At, input_tokens: 10, output_tokens: 5, cost_usd: 0.5 })
  insertEvent(db, { id: 'evt-4', session_id: 'session-4', project_id: PILOT, model: 'mystery-model', occurred_at: e4At, input_tokens: 7, output_tokens: 3 })
  insertEvent(db, { id: 'evt-old', session_id: 'session-old', project_id: PILOT, provider: 'deepseek', model: 'deepseek-chat', occurred_at: oldAt, input_tokens: 1000, output_tokens: 1000, cost_usd: 1 })

  const data = expectOk(await get(env, `/api/pm/usage?projectId=${PILOT}`))
  assert.equal(data.projectId, PILOT)
  assert.equal(data.windowSeconds, 2592000)
  assert.equal(data.tracked, true)
  assert.ok(typeof data.asOf === 'string' && !Number.isNaN(Date.parse(data.asOf)))
  const usage = data.usage

  // evt-old (45 days ago) is outside the default 30-day window.
  assert.deepEqual(usage.totals, {
    events: 4,
    inputTokens: 1217,
    outputTokens: 608,
    cacheReadTokens: 240,
    cacheWriteTokens: 120,
    reasoningTokens: 60,
    totalTokens: 2824,
    costUsd: 0.502975,
    unpricedEvents: 1,
    firstOccurredAt: e4At,
    lastOccurredAt: e1At,
  })

  assert.equal(usage.byModel.length, 4)
  assert.deepEqual(usage.byModel.map((group) => group.model), ['deepseek-chat', 'deepseek-reasoner', 'unknown-model', 'mystery-model'])
  const chat = usage.byModel.find((group) => group.model === 'deepseek-chat')
  assert.deepEqual(chat, {
    model: 'deepseek-chat', provider: 'deepseek', events: 1,
    inputTokens: 1000, outputTokens: 500, cacheReadTokens: 200, cacheWriteTokens: 100, reasoningTokens: 50, totalTokens: 1800,
    unpricedEvents: 0, costUsd: 0.002125,
  })
  const reasoner = usage.byModel.find((group) => group.model === 'deepseek-reasoner')
  assert.equal(reasoner.costUsd, 0.00085, 'the provider+model row prices the event')
  assert.equal(reasoner.totalTokens, 999, 'stored total_tokens wins over computed total')
  const mystery = usage.byModel.find((group) => group.model === 'mystery-model')
  assert.equal(mystery.costUsd, null)
  assert.equal(mystery.unpricedEvents, 1)
  assert.equal(mystery.provider, null)

  assert.equal(usage.byAgent.length, 3)
  assert.deepEqual(usage.byAgent.map((group) => group.agentId), ['agent-1', 'agent-2', null])
  const unnamed = usage.byAgent.find((group) => group.agentId === null)
  assert.deepEqual(unnamed, {
    agentId: null, roleId: null, events: 2,
    inputTokens: 17, outputTokens: 8, cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0, totalTokens: 25,
    unpricedEvents: 1, costUsd: 0.5,
  })
  assert.equal(usage.byAgent.find((group) => group.agentId === 'agent-1').roleId, 'rt/coder')

  // byDay: only present UTC days, ascending, no zero-fill.
  assert.deepEqual(usage.byDay.map((point) => point.day), [e4At, e3At, e2At, e1At].map((at) => at.slice(0, 10)))
  assert.deepEqual(usage.byDay, [
    { day: e4At.slice(0, 10), events: 1, totalTokens: 10, costUsd: null },
    { day: e3At.slice(0, 10), events: 1, totalTokens: 15, costUsd: 0.5 },
    { day: e2At.slice(0, 10), events: 1, totalTokens: 999, costUsd: 0.00085 },
    { day: e1At.slice(0, 10), events: 1, totalTokens: 1800, costUsd: 0.002125 },
  ])

  // recent: latest 50, newest first, excludes the out-of-window old event.
  assert.deepEqual(usage.recent.map((item) => item.id), ['evt-1', 'evt-2', 'evt-3', 'evt-4'])
  assert.deepEqual(usage.recent[0], {
    id: 'evt-1', sessionId: 'session-1', agentId: 'agent-1', roleId: 'rt/coder',
    provider: 'deepseek', model: 'deepseek-chat', occurredAt: e1At,
    inputTokens: 1000, outputTokens: 500, cacheReadTokens: 200, cacheWriteTokens: 100, reasoningTokens: 50, totalTokens: 1800,
    costUsd: 0.002125, status: 'priced',
  })
  assert.equal(usage.recent[1].totalTokens, 999)
  assert.equal(usage.recent[2].status, 'priced')
  assert.equal(usage.recent[2].costUsd, 0.5)
  assert.equal(usage.recent[3].status, 'unpriced')
  assert.equal(usage.recent[3].costUsd, null)
  assert.equal(usage.recent[3].totalTokens, 10)

  // A 90-day window includes the old event.
  const wide = expectOk(await get(env, `/api/pm/usage?projectId=${PILOT}&window=7776000`))
  assert.equal(wide.windowSeconds, 7776000)
  assert.equal(wide.usage.totals.events, 5)
  assert.equal(wide.usage.totals.totalTokens, 4824)
  assert.equal(wide.usage.totals.costUsd, 1.502975)
  assert.equal(wide.usage.totals.firstOccurredAt, oldAt)
  assert.equal(wide.usage.byDay.length, 5)
  assert.equal(wide.usage.recent.length, 5)

  // A 60-second window contains none of the seeded events: tracked, honest zeros.
  const narrow = expectOk(await get(env, `/api/pm/usage?projectId=${PILOT}&window=60`))
  assert.deepEqual(narrow.usage.totals, {
    events: 0, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0,
    totalTokens: 0, costUsd: null, unpricedEvents: 0, firstOccurredAt: null, lastOccurredAt: null,
  })
  assert.deepEqual(narrow.usage.byModel, [])
  assert.deepEqual(narrow.usage.byAgent, [])
  assert.deepEqual(narrow.usage.byDay, [])
  assert.deepEqual(narrow.usage.recent, [])

  // Default projectId falls back to the pilot project; unknown project is 404.
  const defaulted = expectOk(await get(env, '/api/pm/usage'))
  assert.equal(defaulted.projectId, PILOT)
  expectError(await get(env, '/api/pm/usage?projectId=proj-missing'), 404, 'project_not_found')

  // Invalid window values fail validation.
  for (const bad of ['59', '7776001', 'abc', '1.5', '-60']) {
    expectError(await get(env, `/api/pm/usage?projectId=${PILOT}&window=${bad}`), 400, 'validation_failed')
  }
})

// ---------------------------------------------------------------------------
// Window upper bound: future-dated events are excluded from every aggregate
// ---------------------------------------------------------------------------
test('usage read: future-dated events are excluded from the window (totals, byDay, byModel, byAgent, recent)', async () => {
  const { env, db } = makeEnv()
  const nowAt = new Date().toISOString()
  const futureAt = new Date(Date.now() + 10 * DAY_MS).toISOString()
  insertEvent(db, {
    id: 'win-1', session_id: 's-win', agent_id: 'agent-win', role_id: 'rt/coder', project_id: PILOT,
    provider: 'deepseek', model: 'win-model', occurred_at: nowAt, input_tokens: 10, output_tokens: 5,
  })
  insertEvent(db, {
    id: 'fut-1', session_id: 's-fut', agent_id: 'agent-fut', role_id: 'rt/coder', project_id: PILOT,
    provider: 'deepseek', model: 'fut-model', occurred_at: futureAt, input_tokens: 999, output_tokens: 999, cost_usd: 5,
  })

  // 60-second "now" window: the future event is above asOf and must not count.
  const narrow = expectOk(await get(env, `/api/pm/usage?projectId=${PILOT}&window=60`))
  assert.equal(narrow.usage.totals.events, 1)
  assert.equal(narrow.usage.totals.totalTokens, 15)
  assert.equal(narrow.usage.totals.costUsd, null)
  assert.equal(narrow.usage.totals.firstOccurredAt, nowAt)
  assert.equal(narrow.usage.totals.lastOccurredAt, nowAt)
  assert.deepEqual(narrow.usage.byModel.map((group) => group.model), ['win-model'])
  assert.deepEqual(narrow.usage.byAgent.map((group) => group.agentId), ['agent-win'])
  assert.deepEqual(narrow.usage.byDay.map((point) => point.day), [nowAt.slice(0, 10)])
  assert.deepEqual(narrow.usage.recent.map((item) => item.id), ['win-1'])

  // Default 30-day window: the future event is >= since but > asOf, so still excluded.
  const defaulted = expectOk(await get(env, `/api/pm/usage?projectId=${PILOT}`))
  assert.equal(defaulted.usage.totals.events, 1)
  assert.deepEqual(defaulted.usage.recent.map((item) => item.id), ['win-1'])
  // A wide 90-day window must not pull the future event in either.
  const wide = expectOk(await get(env, `/api/pm/usage?projectId=${PILOT}&window=7776000`))
  assert.equal(wide.usage.totals.events, 1)
  assert.deepEqual(wide.usage.byDay.map((point) => point.day), [nowAt.slice(0, 10)])
})

// ---------------------------------------------------------------------------
// Empty project + honest cost null/zero semantics + tolerant price config
// ---------------------------------------------------------------------------
test('usage read: empty project is honest (tracked true, zero totals, costUsd null) and cost 0 is distinguished from unpriced', async () => {
  const { env, db } = makeEnv()
  const empty = expectOk(await get(env, `/api/pm/usage?projectId=${OTHER}`))
  assert.equal(empty.tracked, true)
  assert.equal(empty.projectId, OTHER)
  assert.deepEqual(empty.usage.totals, {
    events: 0, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0,
    totalTokens: 0, costUsd: null, unpricedEvents: 0, firstOccurredAt: null, lastOccurredAt: null,
  })
  assert.deepEqual(empty.usage.byModel, [])
  assert.deepEqual(empty.usage.byAgent, [])
  assert.deepEqual(empty.usage.byDay, [])
  assert.deepEqual(empty.usage.recent, [])

  // Stored cost 0 and a zero-rate model_price row are both PRICED (costUsd 0, not null).
  setModelPrices(db, [{ provider: 'deepseek', model: 'zero-rate', inputUsdPerMillion: 0, outputUsdPerMillion: 0, cacheReadUsdPerMillion: 0, cacheWriteUsdPerMillion: 0 }])
  insertEvent(db, { id: 'z-1', session_id: 's-z', project_id: PILOT, model: 'stored-zero', occurred_at: daysAgo(1), input_tokens: 10, cost_usd: 0 })
  insertEvent(db, { id: 'z-2', session_id: 's-z', project_id: PILOT, provider: 'deepseek', model: 'zero-rate', occurred_at: daysAgo(2), input_tokens: 10, output_tokens: 5 })
  const zero = expectOk(await get(env, `/api/pm/usage?projectId=${PILOT}`))
  assert.equal(zero.usage.totals.events, 2)
  assert.equal(zero.usage.totals.costUsd, 0)
  assert.equal(zero.usage.totals.unpricedEvents, 0)
  assert.equal(zero.usage.byDay.every((point) => point.costUsd === 0), true)
  assert.equal(zero.usage.recent.every((item) => item.status === 'priced' && item.costUsd === 0), true)

  // A model with no model_price row (provider+model) is unpriced, never zero-filled;
  // the stored cost 0 event still counts as priced.
  insertEvent(db, { id: 'u-1', session_id: 's-u', project_id: PILOT, provider: 'deepseek', model: 'no-price-row', occurred_at: daysAgo(3), input_tokens: 10, output_tokens: 5 })
  const unpriced = expectOk(await get(env, `/api/pm/usage?projectId=${PILOT}`))
  assert.equal(unpriced.usage.totals.events, 3)
  assert.equal(unpriced.usage.totals.unpricedEvents, 1)
  assert.equal(unpriced.usage.totals.costUsd, 0)

  // Removing the price row makes its event unpriced: unpriced is a join miss, not zero-filled.
  db.prepare("DELETE FROM model_price WHERE provider = 'deepseek' AND model = 'zero-rate'").run()
  const afterDelete = expectOk(await get(env, `/api/pm/usage?projectId=${PILOT}`))
  assert.equal(afterDelete.usage.totals.events, 3)
  assert.equal(afterDelete.usage.totals.unpricedEvents, 2)
  assert.equal(afterDelete.usage.totals.costUsd, 0, 'the stored cost 0 event remains priced')

  // Provider is part of the key: a price for another provider does not price this event.
  setModelPrices(db, [{ provider: 'other-provider', model: 'provider-bound', inputUsdPerMillion: 5, outputUsdPerMillion: 0, cacheReadUsdPerMillion: 0, cacheWriteUsdPerMillion: 0 }])
  insertEvent(db, { id: 'p-1', session_id: 's-p', project_id: OTHER, provider: 'deepseek', model: 'provider-bound', occurred_at: daysAgo(1), input_tokens: 1000000 })
  const wrongProvider = expectOk(await get(env, `/api/pm/usage?projectId=${OTHER}`))
  assert.equal(wrongProvider.usage.totals.unpricedEvents, 1)
  assert.equal(wrongProvider.usage.totals.costUsd, null)
  // The matching provider+model row prices it.
  setModelPrices(db, [{ provider: 'deepseek', model: 'provider-bound', inputUsdPerMillion: 3, outputUsdPerMillion: 0, cacheReadUsdPerMillion: 0, cacheWriteUsdPerMillion: 0 }])
  const bare = expectOk(await get(env, `/api/pm/usage?projectId=${OTHER}`))
  assert.equal(bare.usage.totals.costUsd, 3)
})

// ---------------------------------------------------------------------------
// Partial price entries are unusable: unpriced, never silently zero-filled
// ---------------------------------------------------------------------------
test('usage prices: model_price is effective-dated; before the first effective date or with no row stays unpriced, never zero-filled', async () => {
  const { env, db } = makeEnv()
  const rates = { inputUsdPerMillion: 1, outputUsdPerMillion: 2, cacheReadUsdPerMillion: 0.5, cacheWriteUsdPerMillion: 0.25 }
  setModelPrices(db, [{ provider: 'deepseek', model: 'dated-model', effectiveFrom: '2026-12-18T00:00:00.000Z', ...rates }])
  insertEvent(db, { id: 'd-before', session_id: 's-d', project_id: PILOT, provider: 'deepseek', model: 'dated-model', occurred_at: '2026-12-17T00:00:00.000Z', input_tokens: 1000000 })
  insertEvent(db, { id: 'd-after', session_id: 's-d', project_id: PILOT, provider: 'deepseek', model: 'dated-model', occurred_at: '2026-12-19T00:00:00.000Z', input_tokens: 1000000 })
  const data = expectOk(await get(env, `/api/pm/usage?projectId=${PILOT}`))
  assert.equal(data.usage.totals.events, 2)
  assert.equal(data.usage.totals.unpricedEvents, 1)
  assert.equal(data.usage.totals.costUsd, 1)
  const recent = new Map(data.usage.recent.map((item) => [item.id, item]))
  assert.equal(recent.get('d-before').status, 'unpriced')
  assert.equal(recent.get('d-before').costUsd, null)
  assert.equal(recent.get('d-after').status, 'priced')
  assert.equal(recent.get('d-after').costUsd, 1)

  // A later effective row prices later events at the new rate; earlier events keep the old row.
  setModelPrices(db, [{ provider: 'deepseek', model: 'dated-model', effectiveFrom: '2026-12-20T00:00:00.000Z', ...rates, inputUsdPerMillion: 2 }])
  insertEvent(db, { id: 'd-new', session_id: 's-d', project_id: PILOT, provider: 'deepseek', model: 'dated-model', occurred_at: '2026-12-21T00:00:00.000Z', input_tokens: 1000000 })
  const later = expectOk(await get(env, `/api/pm/usage?projectId=${PILOT}`))
  const recent2 = new Map(later.usage.recent.map((item) => [item.id, item]))
  assert.equal(recent2.get('d-new').costUsd, 2)
  assert.equal(recent2.get('d-after').costUsd, 1)
  assert.equal(recent2.get('d-before').status, 'unpriced')
  assert.equal(later.usage.totals.costUsd, 3)

  // No row at all → unpriced.
  insertEvent(db, { id: 'd-none', session_id: 's-d', project_id: PILOT, provider: 'deepseek', model: 'no-price', occurred_at: '2026-12-22T00:00:00.000Z', input_tokens: 1000000 })
  const none = expectOk(await get(env, `/api/pm/usage?projectId=${PILOT}`))
  assert.equal(none.usage.totals.unpricedEvents, 2)

  // The table refuses a row missing a rate or with a negative rate: all four rates required, never zero-filled.
  assert.throws(() => db.prepare(
    "INSERT INTO model_price (provider, model, effective_from, input_usd_per_million, output_usd_per_million, cache_read_usd_per_million, source, created_at, updated_at) VALUES ('deepseek', 'partial', '2026-01-01T00:00:00.000Z', 1, 2, 3, 'x', ?, ?)",
  ).run(AT, AT))
  assert.throws(() => db.prepare(
    "INSERT INTO model_price (provider, model, effective_from, input_usd_per_million, output_usd_per_million, cache_read_usd_per_million, cache_write_usd_per_million, source, created_at, updated_at) VALUES ('deepseek', 'negative', '2026-01-01T00:00:00.000Z', 1, 2, 3, -1, 'x', ?, ?)",
  ).run(AT, AT))
})

// ---------------------------------------------------------------------------
// Bootstrap per-project usage summary (one grouped query, all-time)
// ---------------------------------------------------------------------------
test('bootstrap: each project item carries an all-time usage summary; projects without events stay honest zeros', async () => {
  const { env, db } = makeEnv()
  setModelPrices(db, [{ provider: 'deepseek', model: 'deepseek-chat', inputUsdPerMillion: 1, outputUsdPerMillion: 2, cacheReadUsdPerMillion: 0.5, cacheWriteUsdPerMillion: 0.25 }])
  insertEvent(db, { id: 'bst-1', session_id: 's-1', agent_id: 'agent-1', role_id: 'rt/coder', project_id: PILOT, provider: 'deepseek', model: 'deepseek-chat', occurred_at: daysAgo(100), input_tokens: 1000, output_tokens: 500, cache_read_tokens: 200, cache_write_tokens: 100 })
  insertEvent(db, { id: 'bst-2', session_id: 's-2', project_id: PILOT, provider: 'other', model: 'mystery', occurred_at: daysAgo(2), input_tokens: 100, output_tokens: 50, cost_usd: 0.25 })
  insertEvent(db, { id: 'bst-3', session_id: 's-3', project_id: OTHER, provider: 'other', model: 'mystery', occurred_at: daysAgo(1), input_tokens: 10, output_tokens: 5 })

  const bootstrap = expectOk(await get(env, `/api/pm/bootstrap?projectId=${PILOT}`))
  assert.equal(bootstrap.projects.length, 3)
  for (const item of bootstrap.projects) {
    assert.ok(item.usage && typeof item.usage === 'object', `usage summary missing on ${item.id}`)
    assert.deepEqual(Object.keys(item.usage).sort(), [
      'cacheReadTokens', 'cacheWriteTokens', 'costUsd', 'events', 'inputTokens', 'outputTokens', 'reasoningTokens', 'totalTokens', 'unpricedEvents',
    ].sort())
  }
  const pilot = bootstrap.projects.find((item) => item.id === PILOT)
  assert.deepEqual(pilot.usage, {
    events: 2,
    totalTokens: 1950,
    inputTokens: 1100,
    outputTokens: 550,
    cacheReadTokens: 200,
    cacheWriteTokens: 100,
    reasoningTokens: 0,
    costUsd: 0.252125,
    unpricedEvents: 0,
  })
  const other = bootstrap.projects.find((item) => item.id === OTHER)
  assert.deepEqual(other.usage, {
    events: 1,
    totalTokens: 15,
    inputTokens: 10,
    outputTokens: 5,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    reasoningTokens: 0,
    costUsd: null,
    unpricedEvents: 1,
  })
  const legacy = bootstrap.projects.find((item) => item.id === LEGACY)
  assert.deepEqual(legacy.usage, {
    events: 0,
    totalTokens: 0,
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    reasoningTokens: 0,
    costUsd: null,
    unpricedEvents: 0,
  })
})

// ---------------------------------------------------------------------------
// MCP project_usage_get
// ---------------------------------------------------------------------------
test('MCP project_usage_get: catalog entry, sanitized args, validation fail-closed and live payload', async () => {
  const { env, db } = makeEnv()

  const list = await post(env, '/mcp', { jsonrpc: '2.0', id: 1, method: 'tools/list' })
  assert.equal(list.status, 200, list.text)
  const byName = new Map(list.data.result.tools.map((tool) => [tool.name, tool]))
  const tool = byName.get('project_usage_get')
  assert.ok(tool, 'project_usage_get must be in tools/list')
  assert.equal(tool.inputSchema.type, 'object')
  assert.match(tool.description, /read-only/i)
  assert.match(tool.description, /live-D1/i)
  assert.match(tool.description, /Project Manager screen/i)
  assert.match(tool.description, /Project Advisor/i)
  assert.match(tool.description, /No writes/i)
  const byId = new Map(PM_TOOLS.map((entry) => [entry.name, entry]))
  assert.equal(byId.get('project_usage_get').inputSchema.properties.windowSeconds.minimum, 60)
  assert.equal(byId.get('project_usage_get').inputSchema.properties.windowSeconds.maximum, 7776000)

  // Routing + arg mapping against a spy PM API.
  const { pmApi, calls } = spyPmApi()
  const routed = await handlePmTool({ env: { HOST_TOKEN: HOST }, pmApi, name: 'project_usage_get', args: { projectId: PILOT, windowSeconds: 3600 } })
  assert.equal(routed.ok, true, JSON.stringify(routed))
  assert.deepEqual(calls, [{ method: 'GET', path: '/api/pm/usage', search: `?projectId=${PILOT}&window=3600` }])
  await handlePmTool({ env: { HOST_TOKEN: HOST }, pmApi, name: 'project_usage_get', args: {} })
  assert.deepEqual(calls[1], { method: 'GET', path: '/api/pm/usage', search: '' })
  calls.length = 0

  const badCases = [
    { windowSeconds: 0 }, { windowSeconds: 59 }, { windowSeconds: 7776001 }, { windowSeconds: -30 },
    { windowSeconds: 1.5 }, { windowSeconds: '3600' }, { projectId: 'x'.repeat(65) }, { projectId: 'a\nb' }, null,
  ]
  for (const args of badCases) {
    const result = await handlePmTool({ env: { HOST_TOKEN: HOST }, pmApi, name: 'project_usage_get', args })
    assert.equal(result.ok, false, JSON.stringify(args))
    assert.equal(result.status, 400, JSON.stringify(args))
    assert.equal(result.error, 'validation_failed', JSON.stringify(args))
    assert.ok(Array.isArray(result.errors) && result.errors.length > 0, JSON.stringify(args))
  }
  assert.equal(calls.length, 0, 'invalid args must fail before any PM API call')
  assert.equal(await handlePmTool({ env: { HOST_TOKEN: HOST }, pmApi, name: 'project_usage_nope', args: {} }), null)

  // Live worker payload.
  insertEvent(db, { id: 'mcp-1', session_id: 's-mcp', agent_id: 'agent-1', role_id: 'rt/coder', project_id: PILOT, provider: 'deepseek', model: 'deepseek-chat', occurred_at: daysAgo(1), input_tokens: 1000000, output_tokens: 1000000, cost_usd: 0.75 })
  const live = await mcpTool(env, 'project_usage_get', { projectId: PILOT, windowSeconds: 3600 })
  assert.equal(live.isError, false, JSON.stringify(live.structured))
  assert.equal(live.structured.ok, true)
  assert.equal(live.structured.projectId, PILOT)
  assert.equal(live.structured.windowSeconds, 3600)
  assert.equal(live.structured.tracked, true)
  assert.ok(typeof live.structured.asOf === 'string' && !Number.isNaN(Date.parse(live.structured.asOf)))
  assert.equal(live.structured.usage.totals.events, 0, 'event 1 day ago is outside the 1-hour window')
  const wide = await mcpTool(env, 'project_usage_get', { projectId: PILOT, windowSeconds: 2592000 })
  assert.equal(wide.isError, false, JSON.stringify(wide.structured))
  assert.equal(wide.structured.usage.totals.events, 1)
  assert.equal(wide.structured.usage.totals.costUsd, 0.75)
  assert.equal(wide.structured.usage.recent[0].id, 'mcp-1')
  assert.equal(wide.structured.usage.recent[0].status, 'priced')

  // Window outside the PM API range is refused by the PM API (structured 400).
  const badWindow = await mcpTool(env, 'project_usage_get', { windowSeconds: 5 })
  assert.equal(badWindow.isError, true)
  assert.equal(badWindow.structured.error, 'validation_failed')
  assert.match(badWindow.structured.errors.join(' '), /between 60 and 7776000/)

  // Read-only: calling the tool does not write any row.
  const before = usageCount(db)
  await mcpTool(env, 'project_usage_get', { projectId: PILOT, windowSeconds: 3600 })
  assert.equal(usageCount(db), before)
})

// ---------------------------------------------------------------------------
// Read endpoint requires the host token (router auth unchanged)
// ---------------------------------------------------------------------------
test('usage routes keep the host-token requirement', async () => {
  const { env } = makeEnv()
  expectError(await get(env, '/api/pm/usage', { host: null }), 403, 'host_token_required')
  expectError(await post(env, '/api/pm/usage/record', { events: [baseEvent()] }, { host: null }), 403, 'host_token_required')
  expectError(await post(env, '/api/pm/usage', {}), 405, 'method_not_allowed')
  expectError(await get(env, '/api/pm/usage/record'), 405, 'method_not_allowed')
})
