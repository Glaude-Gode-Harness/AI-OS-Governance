import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import worker from '../src/index.mjs'
import { PROFILE_TOOLS, handleProfileTool } from '../src/profile-api.mjs'

const MIG = new URL('../migrations/', import.meta.url)
const SQL = [
  readFileSync(new URL('0038_harness_profile.sql', MIG), 'utf8'),
]
const FINDINGS = 'findings-test'
const HOST = 'host-test'
const SHA40 = 'a'.repeat(40)

/** Minimal Cloudflare D1 binding shim over node:sqlite (same pattern as profile-registry.test). */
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
const post = (env, path, body, options = {}) => request(env, path, { ...options, method: 'POST', body })

async function mcpTool(env, name, args, options = {}) {
  const res = await post(env, '/mcp', {
    jsonrpc: '2.0',
    id: 1,
    method: 'tools/call',
    params: { name, arguments: args },
  }, options)
  const body = res.data
  return { status: res.status, rpc: body, structured: body?.result?.structuredContent, isError: body?.result?.isError }
}

function tableCounts(db) {
  const tables = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all().map((row) => row.name)
  const counts = {}
  for (const table of tables) counts[table] = db.prepare(`SELECT COUNT(*) AS n FROM "${table}"`).get().n
  return counts
}

const PROFILE = (overrides = {}) => ({
  user_id: 'u1', name: 'alpha', role: 'dev', host: 'wsl', profile_dir: '/home/u1/alpha', ...overrides,
})

// ---------------------------------------------------------------------------
// Catalog
// ---------------------------------------------------------------------------
test('profile MCP read tools: tools/list contains the two read-only tools with read-only schema', async () => {
  const env = makeEnv()
  const list = await post(env, '/mcp', { jsonrpc: '2.0', id: 1, method: 'tools/list' })
  assert.equal(list.status, 200, list.text)
  const byName = new Map(list.data.result.tools.map((tool) => [tool.name, tool]))
  for (const name of ['harness_profile_list', 'harness_profile_get']) {
    assert.ok(byName.has(name), `${name} must be in tools/list`)
    const tool = byName.get(name)
    assert.equal(tool.inputSchema.type, 'object', name)
    assert.match(tool.description, /read-only/i, name)
    assert.match(tool.description, /no writes/i, name)
  }
  assert.match(byName.get('harness_profile_list').description, /profiles/)
  assert.match(byName.get('harness_profile_list').description, /total/)
  assert.match(byName.get('harness_profile_get').description, /ports/)
  assert.match(byName.get('harness_profile_get').description, /runs/)

  const byId = new Map(PROFILE_TOOLS.map((tool) => [tool.name, tool]))
  const listSchema = byId.get('harness_profile_list').inputSchema
  assert.equal(listSchema.properties.limit.maximum, 200)
  assert.equal(listSchema.properties.limit.minimum, 1)
  assert.equal(listSchema.properties.offset.minimum, 0)
  assert.deepEqual(listSchema.properties.host.enum, ['wsl', 'windows', 'macos'])
  assert.deepEqual(listSchema.properties.lifecycle.enum, ['active', 'retired', 'superseded'])
  assert.deepEqual(byId.get('harness_profile_get').inputSchema.required, ['id'])
})

// ---------------------------------------------------------------------------
// List: profiles + active port + latest run, filters and paging
// ---------------------------------------------------------------------------
test('harness_profile_list via MCP: returns profiles with activePort + latestRun and filters by user_id/host/lifecycle', async () => {
  const env = makeEnv()
  const a = await post(env, '/api/profile/harness', PROFILE({ user_id: 'u1', host: 'wsl', name: 'wsl-dev', port: 8080 }))
  const b = await post(env, '/api/profile/harness', PROFILE({ user_id: 'u2', host: 'macos', name: 'mac-dev', port: 9090 }))
  await post(env, '/api/profile/harness', { id: b.data.profile.id, expectedRevision: 1, lifecycle: 'retired' })
  await post(env, `/api/profile/harness/${a.data.profile.id}/run`, { health: 'running', port: 8080, observed_checkout_sha: SHA40 })

  const list = await mcpTool(env, 'harness_profile_list', {})
  assert.equal(list.isError, false, JSON.stringify(list.structured))
  assert.equal(list.structured.total, 2)
  assert.equal(list.structured.limit, 50)
  assert.equal(list.structured.offset, 0)
  assert.equal(list.structured.profiles.length, 2)

  const active = list.structured.profiles.find((p) => p.id === a.data.profile.id)
  assert.equal(active.activePort.port, 8080)
  assert.equal(active.activePort.state, 'running')
  assert.equal(active.latestRun.health, 'running')
  const retired = list.structured.profiles.find((p) => p.id === b.data.profile.id)
  assert.equal(retired.lifecycle, 'retired')
  assert.equal(retired.activePort, null)
  assert.equal(retired.latestRun, null)

  const byUser = await mcpTool(env, 'harness_profile_list', { user_id: 'u1' })
  assert.equal(byUser.isError, false, JSON.stringify(byUser.structured))
  assert.equal(byUser.structured.total, 1)
  assert.equal(byUser.structured.profiles[0].id, a.data.profile.id)

  const byHost = await mcpTool(env, 'harness_profile_list', { host: 'macos' })
  assert.equal(byHost.structured.total, 1)
  assert.equal(byHost.structured.profiles[0].id, b.data.profile.id)

  const byLifecycle = await mcpTool(env, 'harness_profile_list', { lifecycle: 'retired' })
  assert.equal(byLifecycle.structured.total, 1)
  assert.equal(byLifecycle.structured.profiles[0].id, b.data.profile.id)

  // paging: limit/offset slice after the filter; total stays the full-scope count.
  const page = await mcpTool(env, 'harness_profile_list', { limit: 1, offset: 0 })
  assert.equal(page.structured.profiles.length, 1)
  assert.equal(page.structured.limit, 1)
  assert.equal(page.structured.offset, 0)
  assert.equal(page.structured.total, 2)
})

// ---------------------------------------------------------------------------
// Get: profile + ports + runs
// ---------------------------------------------------------------------------
test('harness_profile_get via MCP: returns profile + ports + runs; unknown id is not_found', async () => {
  const env = makeEnv()
  const created = await post(env, '/api/profile/harness', PROFILE({ port: 8080 }))
  const id = created.data.profile.id
  await post(env, `/api/profile/harness/${id}/run`, { health: 'running', port: 8080 })

  const got = await mcpTool(env, 'harness_profile_get', { id })
  assert.equal(got.isError, false, JSON.stringify(got.structured))
  assert.equal(got.structured.profile.id, id)
  assert.ok(Array.isArray(got.structured.ports))
  assert.ok(Array.isArray(got.structured.runs))
  assert.equal(got.structured.ports.length, 1)
  assert.equal(got.structured.ports[0].state, 'running')
  assert.equal(got.structured.runs.length, 1)
  assert.equal(got.structured.runs[0].health, 'running')

  const missing = await mcpTool(env, 'harness_profile_get', { id: 'nope' })
  assert.equal(missing.isError, true)
  assert.equal(missing.structured.ok, false)
  assert.equal(missing.structured.error, 'not_found')
  assert.equal(missing.structured.status, 404)
})

// ---------------------------------------------------------------------------
// Read-only: bearer gate only, no host token, no writes
// ---------------------------------------------------------------------------
test('profile MCP read tools: reads work without host token and never write', async () => {
  const env = makeEnv()
  const created = await post(env, '/api/profile/harness', PROFILE({ port: 8080 }))
  const id = created.data.profile.id

  const before = tableCounts(env.__db)

  // No x-host-token (host: null) but with bearer: both reads must still succeed.
  const list = await mcpTool(env, 'harness_profile_list', {}, { host: null })
  assert.equal(list.isError, false, JSON.stringify(list.structured))
  assert.equal(list.structured.total, 1)
  const got = await mcpTool(env, 'harness_profile_get', { id }, { host: null })
  assert.equal(got.isError, false, JSON.stringify(got.structured))
  assert.equal(got.structured.profile.id, id)

  assert.deepEqual(tableCounts(env.__db), before, 'read tools must not write any row')

  // Bearer auth is still required for /mcp itself.
  const noBearer = await post(env, '/mcp', { jsonrpc: '2.0', id: 1, method: 'tools/list' }, { bearer: null, host: null })
  assert.equal(noBearer.status, 401)
})

// ---------------------------------------------------------------------------
// Validation: bad args fail before any DB read
// ---------------------------------------------------------------------------
test('profile MCP read tools: invalid args fail validation_failed', async () => {
  const env = makeEnv()
  const cases = [
    ['harness_profile_list', null],
    ['harness_profile_list', { limit: 0 }],
    ['harness_profile_list', { limit: 201 }],
    ['harness_profile_list', { limit: 1.5 }],
    ['harness_profile_list', { limit: '5' }],
    ['harness_profile_list', { offset: -1 }],
    ['harness_profile_list', { offset: 1.5 }],
    ['harness_profile_list', { offset: '3' }],
    ['harness_profile_list', { host: 'linux' }],
    ['harness_profile_list', { lifecycle: 'bogus' }],
    ['harness_profile_list', { user_id: 'x'.repeat(129) }],
    ['harness_profile_get', null],
    ['harness_profile_get', {}],
    ['harness_profile_get', { id: '' }],
    ['harness_profile_get', { id: 'x'.repeat(129) }],
  ]
  for (const [name, args] of cases) {
    const result = await handleProfileTool(env, name, args)
    assert.equal(result.ok, false, `${name} ${JSON.stringify(args)}`)
    assert.equal(result.status, 400, `${name} ${JSON.stringify(args)}`)
    assert.equal(result.error, 'validation_failed', `${name} ${JSON.stringify(args)}`)
  }
})
