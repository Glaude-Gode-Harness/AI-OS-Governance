/**
 * AI OS app registry (`app_registry`, migration 0050) — offline tests.
 *
 * Runs the real findings Worker (REST /api/apps + MCP /mcp tools/call) against an
 * in-memory node:sqlite D1 seeded with the real runbooks / appbuilder catalog /
 * project / project_payload migrations plus the branch-only 0050 app_registry
 * migration. Fixtures only: the template, project, runbook and payload rows below
 * exist only in these tests — no live D1, no network, no secrets, no template
 * catalog seed and no lap store.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import worker from '../src/index.mjs'
import { APP_REGISTRY_TOOLS } from '../src/app-registry.mjs'
import { MCP_TOOLS } from '../src/tool-catalog.mjs'

const MIG = new URL('../migrations/', import.meta.url)
const SQL = [
  '0007_runbooks.sql',
  '0022_app_builders_catalog.sql',
  '0025_work_record.sql',
  '0039_project_payload.sql',
  '0050_app_registry.sql',
].map((file) => readFileSync(new URL(file, MIG), 'utf8'))

const FINDINGS = 'findings-test'
const HOST = 'host-test'
const AT = '2026-12-25T00:00:00.000Z'
const READ_TOKEN = 'oauth-read-token'
const WRITE_TOKEN = 'oauth-write-token'
const RESOURCE = 'https://worker.test/mcp'
const AUTH_SERVER_URL = 'https://auth.test'
const VALIDATIONS = {
  [READ_TOKEN]: { props: { userId: 'advisor-user', scopes: ['mcp:read'] }, audience: RESOURCE, scope: ['mcp:read'], userId: 'advisor-user', clientId: 'advisor-client' },
  [WRITE_TOKEN]: { props: { userId: 'host-user', scopes: ['mcp:read', 'mcp:write'] }, audience: RESOURCE, scope: ['mcp:read', 'mcp:write'], userId: 'host-user', clientId: 'host-client' },
}

const BASE_EXTERNAL = Object.freeze({
  slug: 'demo-app',
  name: 'Demo App',
  runtime: 'external',
  url: 'https://example.test/app',
})

/** Minimal Cloudflare D1 shim over node:sqlite; counts prepare() calls and can fail closed. */
function makeD1(db, { fail = false } = {}) {
  let calls = 0
  let failNext = fail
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
    get calls() { return calls },
    setFail(value) { failNext = value },
    prepare(sql) {
      calls += 1
      if (failNext) throw new Error('D1 must not be touched')
      return statement(sql)
    },
  }
}

/** Seed test-only fixtures for the existing tables the registry validates against. */
function seedFixtures(db) {
  const insertProject = db.prepare('INSERT INTO project (id, name, slug, owner, status, created_at, updated_at) VALUES (?,?,?,?,?,?,?)')
  insertProject.run('proj-race-team', 'Race Team', 'race-team', 'owner', 'active', AT, AT)
  insertProject.run('proj-second', 'Second Project', 'second', 'owner', 'active', AT, AT)
  // Legacy project rows: the live D1 has 25 P-<n> rows, some archived (fixtures only).
  insertProject.run('P-1', 'Legacy P-1', 'p-1', 'owner', 'active', AT, AT)
  insertProject.run('P-2', 'Legacy P-2', 'p-2', 'owner', 'archived', AT, AT)

  const insertTemplate = db.prepare(
    `INSERT INTO appbuilder_templates
      (id, repo, upstream_repo, path, name, description, maintenance_status, readme_url, upstream_url, source_checked_at, created_at, updated_at)
     VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`,
  )
  for (const [id, name] of [['saas-admin-template', 'SaaS Admin Template'], ['ai-chat-template', 'AI Chat Template']]) {
    insertTemplate.run(
      id, 'glaudeGode/app-builders', 'cloudflare/templates', id, name, `${name} fixture`,
      'maintained', `https://example.test/readme/${id}`, `https://example.test/upstream/${id}`, AT, AT, AT,
    )
  }

  const insertRunbook = db.prepare(
    `INSERT INTO runbooks (id, name, version, revision, role_id, role_version, status, purpose, readme, created_at, updated_at)
     VALUES (?,?,?,?,?,?,?,?,?,?,?)`,
  )
  insertRunbook.run('rb/test-lap', 'Test lap', '2026-12', 1, 'rt/researcher', '2026-12', 'active', 'Exercise app registry', '# test lap', AT, AT)
  insertRunbook.run('rb/retired-lap', 'Retired lap', '2026-12', 1, 'rt/researcher', '2026-12', 'retired', 'Retired', '# retired', AT, AT)

  const insertPayload = db.prepare(
    `INSERT INTO project_payload
      (id, project_id, goal_id, task_id, title, department, level, payload_json, status, health, health_checks_json, revision, created_by, updated_by, created_at, updated_at)
     VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
  )
  insertPayload.run('ply_test1', 'proj-race-team', null, 'T-900', 'Live Lap 0', 'governance', 'feature', JSON.stringify({ '0': { resources: ['repo:AI-OS-Governance'] } }), 'posted', 'healthy', '[]', 1, 'test', 'test', AT, AT)
  insertPayload.run('ply_superseded', 'proj-race-team', null, 'T-901', 'Old Lap 0', 'governance', 'feature', JSON.stringify({ '0': { resources: [] } }), 'superseded', 'healthy', '[]', 2, 'test', 'test', AT, AT)
}

function openDb() {
  const db = new DatabaseSync(':memory:')
  db.exec('PRAGMA foreign_keys = ON;')
  for (const sql of SQL) db.exec(sql)
  seedFixtures(db)
  return db
}

function makeEnv({ failD1 = false, hostToken = HOST } = {}) {
  const db = openDb()
  const d1 = makeD1(db, { fail: failD1 })
  const env = { FINDINGS_TOKEN: FINDINGS, FINDINGS_DB: d1, __db: db, __d1: d1 }
  if (hostToken !== null) env.HOST_TOKEN = hostToken
  return env
}

function makeOauthEnv({ failD1 = false } = {}) {
  const db = openDb()
  const d1 = makeD1(db, { fail: failD1 })
  return {
    FINDINGS_TOKEN: FINDINGS,
    HOST_TOKEN: HOST,
    FINDINGS_DB: d1,
    MCP_SERVER_URL: RESOURCE,
    AUTH_SERVER_URL,
    AUTH_SERVER: {
      async validateToken(resource, token) {
        const found = VALIDATIONS[token]
        if (!found || found.audience !== resource) return null
        return found
      },
    },
    __db: db,
    __d1: d1,
  }
}

function ctx() {
  return { waitUntil() {}, passThroughOnException() {} }
}

async function request(env, path, { method = 'GET', bearer = FINDINGS, host = HOST, body, rawBody, actor } = {}) {
  const headers = {}
  if (bearer) headers.authorization = `Bearer ${bearer}`
  if (host) headers['x-host-token'] = host
  if (actor !== undefined) headers['x-actor'] = actor
  const init = { method, headers }
  if (rawBody !== undefined) {
    headers['content-type'] = 'application/json'
    init.body = rawBody
  } else if (body !== undefined) {
    headers['content-type'] = 'application/json'
    init.body = JSON.stringify(body)
  }
  const res = await worker.fetch(new Request(`https://worker.test${path}`, init), env, ctx())
  const text = await res.text()
  let data = null
  try { data = JSON.parse(text) } catch { /* empty / non-JSON */ }
  return { status: res.status, data, text }
}
const get = (env, path, opts = {}) => request(env, path, { method: 'GET', ...opts })
const post = (env, path, body, opts = {}) => request(env, path, { method: 'POST', body, ...opts })
const patch = (env, path, body, opts = {}) => request(env, path, { method: 'PATCH', body, ...opts })

async function mcp(env, body, { token = FINDINGS, host = HOST } = {}) {
  const headers = { 'content-type': 'application/json' }
  if (token) headers.authorization = `Bearer ${token}`
  if (host) headers['x-host-token'] = host
  const res = await worker.fetch(new Request(RESOURCE, { method: 'POST', headers, body: JSON.stringify(body) }), env, ctx())
  const text = await res.text()
  let data = null
  try { data = JSON.parse(text) } catch { /* empty / non-JSON */ }
  return { status: res.status, data, text }
}

async function toolCall(env, name, args, opts = {}) {
  const response = await mcp(env, { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }, opts)
  const result = response?.data?.result
  return {
    status: response.status,
    isError: result?.isError,
    content: result?.structuredContent,
    text: result?.content?.[0]?.text,
  }
}

const createApp = (env, overrides = {}, opts = {}) => post(env, '/api/apps', { ...BASE_EXTERNAL, ...overrides }, opts)

const errorsText = (data) => (Array.isArray(data?.errors) ? data.errors.join(' ; ') : '')

// ---------------------------------------------------------------------------
// Migration / schema
// ---------------------------------------------------------------------------
test('migration 0050: app_registry is the minimal registry — no template catalog, node contract or lap store', () => {
  const db = openDb()
  const tables = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name").all().map((row) => row.name)
  assert.equal(tables.includes('app_registry'), true)
  assert.equal(tables.filter((name) => name.startsWith('app_registry_')).length, 0, 'no companion app_registry template/lap tables')

  const columns = db.prepare('PRAGMA table_info(app_registry)').all().map((column) => column.name)
  assert.deepEqual(columns, [
    'id', 'slug', 'name', 'description', 'icon', 'project_id', 'owner', 'template_id', 'template_version',
    'settings_json', 'runtime', 'url', 'canvas', 'status', 'visibility', 'lifecycle_state',
    'runbook_ref', 'payload_ref', 'evidence_refs_json', 'revision', 'created_by', 'updated_by', 'created_at', 'updated_at',
  ])
  assert.equal(columns.includes('node_contract_json'), false, 'no second lap/node contract store')
  assert.equal(db.prepare('SELECT count(*) AS n FROM app_registry').get().n, 0, 'migration seeds no app records')

  // Database backstop CHECKs (direct SQL, bypassing the Worker validation).
  const insert = (overrides = {}) => {
    const row = {
      id: `app_${randomUUID()}`,
      slug: 'db-demo-app',
      name: 'DB Demo',
      runtime: 'external',
      url: 'https://example.test/app',
      created_at: AT,
      updated_at: AT,
      ...overrides,
    }
    const keys = Object.keys(row)
    db.prepare(`INSERT INTO app_registry (${keys.join(',')}) VALUES (${keys.map(() => '?').join(',')})`).run(...Object.values(row))
  }
  insert()
  assert.throws(() => insert(), /UNIQUE constraint failed: app_registry\.slug/)
  assert.throws(() => insert({ slug: 'db-bad-runtime', runtime: 'lambda' }), /CHECK constraint failed/)
  assert.throws(() => insert({ slug: 'db-bad-settings-array', settings_json: '[]' }), /CHECK constraint failed/)
  assert.throws(() => insert({ slug: 'db-bad-settings-json', settings_json: '{oops' }), /CHECK constraint failed/)
  assert.throws(() => insert({ slug: 'db-bad-evidence', evidence_refs_json: '{}' }), /CHECK constraint failed/)
  assert.throws(() => insert({ slug: 'db-bad-template', template_id: 'saas-admin-template' }), /CHECK constraint failed/)
  assert.throws(() => insert({ slug: 'db-bad-external', url: null }), /CHECK constraint failed/)
  assert.throws(() => insert({ slug: 'db-bad-node', runtime: 'gated-node', url: null }), /CHECK constraint failed/)
  assert.throws(() => insert({ slug: 'db-bad-canvas', canvas: 2 }), /CHECK constraint failed/)
  assert.throws(() => insert({ slug: 'db-bad-revision', revision: 0 }), /CHECK constraint failed/)
  // A valid gated-node row with a runbook reference is accepted by the schema backstop.
  insert({ slug: 'db-node-app', runtime: 'gated-node', url: null, runbook_ref: 'rb/test-lap@2026-12' })
})

// ---------------------------------------------------------------------------
// Read ACL
// ---------------------------------------------------------------------------
test('HTTP reads require the existing findings bearer; an OAuth token does not open /api/apps', async () => {
  const env = makeEnv()
  let res = await get(env, '/api/apps', { bearer: null, host: null })
  assert.equal(res.status, 401)
  res = await get(env, '/api/apps', { bearer: READ_TOKEN, host: null })
  assert.equal(res.status, 401, 'OAuth access tokens are for /mcp; /api/* uses the existing findings bearer')
  res = await get(env, '/api/apps', { host: null })
  assert.equal(res.status, 200)
  assert.deepEqual(res.data, { ok: true, apps: [], count: 0, limit: 50, offset: 0 })
})

// ---------------------------------------------------------------------------
// Write ACL (HTTP)
// ---------------------------------------------------------------------------
test('HTTP writes are Host-only: missing, wrong or unset x-host-token is 403 with zero D1 access and zero writes', async () => {
  const env = makeEnv({ failD1: true })
  let res = await post(env, '/api/apps', { ...BASE_EXTERNAL }, { host: null })
  assert.equal(res.status, 403)
  assert.equal(res.data.error, 'host_token_required')
  assert.equal(env.__d1.calls, 0, 'host gate refuses before reading the body or touching D1')

  res = await post(env, '/api/apps', { ...BASE_EXTERNAL }, { host: 'wrong-host' })
  assert.equal(res.status, 403)
  assert.equal(env.__d1.calls, 0)

  // HOST_TOKEN not configured on the Worker: even a matching-looking header cannot pass.
  const unset = makeEnv({ hostToken: null })
  res = await post(unset, '/api/apps', { ...BASE_EXTERNAL }, { host: HOST })
  assert.equal(res.status, 403)
  assert.equal(res.data.error, 'host_token_required')
  assert.equal(unset.__d1.calls, 0)
  assert.equal(unset.__db.prepare('SELECT count(*) AS n FROM app_registry').get().n, 0)

  const ok = makeEnv()
  res = await post(ok, '/api/apps', { ...BASE_EXTERNAL }, { host: null })
  assert.equal(res.status, 403)
  res = await post(ok, '/api/apps', { ...BASE_EXTERNAL }, { host: 'wrong-host' })
  assert.equal(res.status, 403)
  assert.equal(ok.__db.prepare('SELECT count(*) AS n FROM app_registry').get().n, 0)

  res = await post(ok, '/api/apps', { ...BASE_EXTERNAL })
  assert.equal(res.status, 201)
  assert.equal(ok.__db.prepare('SELECT count(*) AS n FROM app_registry').get().n, 1)
})

test('HTTP register validates malformed/invalid input before any D1 access', async () => {
  const env = makeEnv({ failD1: true })
  const cases = [
    [{ ...BASE_EXTERNAL, id: 'app_forged' }, /unknown argument: id/],
    [{ ...BASE_EXTERNAL, runtime: 'lambda' }, /runtime must be one of/],
    [{ ...BASE_EXTERNAL, slug: 'Bad Slug' }, /slug must be/],
    [{ ...BASE_EXTERNAL, name: '' }, /name must be/],
    [{ ...BASE_EXTERNAL, settings: [] }, /settings must be a JSON object/],
    [{ ...BASE_EXTERNAL, templateId: 'saas-admin-template' }, /provided together/],
  ]
  for (const [body, pattern] of cases) {
    const res = await post(env, '/api/apps', body)
    assert.equal(res.status, 400, JSON.stringify(body))
    assert.equal(res.data.ok, false)
    assert.equal(res.data.error, 'validation_failed')
    assert.match(errorsText(res.data), pattern)
  }
  const badJson = await request(env, '/api/apps', { method: 'POST', rawBody: '{not-json' })
  assert.equal(badJson.status, 400)
  assert.equal(badJson.data.error, 'validation_failed')
  assert.equal(env.__d1.calls, 0, 'no D1 prepare() for rejected register bodies')
})

// ---------------------------------------------------------------------------
// Register: defaults, runtime, references, settings, fields
// ---------------------------------------------------------------------------
test('register: defaults, camelCase contract and snake_case persistence for an external app', async () => {
  const env = makeEnv()
  const res = await createApp(env, {}, { actor: 'owner' })
  assert.equal(res.status, 201)
  const app = res.data.app
  assert.match(app.id, /^app_[A-Za-z0-9-]{8,64}$/)
  assert.equal(app.slug, 'demo-app')
  assert.equal(app.name, 'Demo App')
  assert.equal(app.description, '')
  assert.equal(app.icon, null)
  assert.equal(app.projectId, null)
  assert.equal(app.owner, 'owner')
  assert.equal(app.templateId, null)
  assert.equal(app.templateVersion, null)
  assert.deepEqual(app.settings, {})
  assert.equal(app.runtime, 'external')
  assert.equal(app.url, 'https://example.test/app')
  assert.equal(app.canvas, true)
  assert.equal(app.status, 'draft')
  assert.equal(app.visibility, 'private')
  assert.equal(app.lifecycleState, 'draft')
  assert.equal(app.runbookRef, null)
  assert.equal(app.payloadRef, null)
  assert.deepEqual(app.evidenceRefs, [])
  assert.equal(app.revision, 1)
  assert.equal(app.createdBy, 'owner')
  assert.equal(app.updatedBy, 'owner')
  assert.equal(Number.isNaN(Date.parse(app.createdAt)), false)
  assert.ok(Date.parse(app.updatedAt) >= Date.parse(app.createdAt))

  const byId = await get(env, `/api/apps/${app.id}`, { host: null })
  assert.equal(byId.status, 200)
  assert.deepEqual(byId.data.app, app)
  const bySlug = await get(env, `/api/apps/${app.slug}`, { host: null })
  assert.equal(bySlug.status, 200)
  assert.deepEqual(bySlug.data.app, app)

  const row = env.__db.prepare('SELECT * FROM app_registry WHERE id = ?').get(app.id)
  assert.equal(row.project_id, null)
  assert.equal(row.template_id, null)
  assert.equal(row.settings_json, '{}')
  assert.equal(row.canvas, 1)
  assert.equal(row.evidence_refs_json, '[]')
  assert.equal(row.revision, 1)
  assert.equal(row.created_by, 'owner')
  assert.equal(row.updated_by, 'owner')
})

test('runtime discriminator: per-runtime url/runbook rules (external, surface-worker, cloudflare-gadget, gated-node)', async () => {
  const env = makeEnv()

  // external: absolute https only; url required.
  let res = await createApp(env, { slug: 'ext-no-url', url: undefined })
  assert.equal(res.status, 400)
  assert.match(errorsText(res.data), /url is required for runtime external/)
  res = await createApp(env, { slug: 'ext-path', url: '/apps/only-path' })
  assert.equal(res.status, 400)
  assert.match(errorsText(res.data), /absolute https:\/\/ URL/)
  res = await createApp(env, { slug: 'ext-http', url: 'http://example.test/app' })
  assert.equal(res.status, 400)
  res = await createApp(env, { slug: 'ext-creds', url: 'https://user:pass@example.test/app' })
  assert.equal(res.status, 400)
  res = await createApp(env, { slug: 'ext-js', url: 'javascript:alert(1)' })
  assert.equal(res.status, 400)
  res = await createApp(env, { slug: 'ext-traversal', url: '/apps/../admin' })
  assert.equal(res.status, 400)

  // surface-worker: https URL or root-relative /path; url required (O1 path-routed Worker).
  res = await createApp(env, { slug: 'sw-no-url', runtime: 'surface-worker', url: undefined })
  assert.equal(res.status, 400)
  assert.match(errorsText(res.data), /url is required for runtime surface-worker/)
  res = await createApp(env, { slug: 'sw-path', runtime: 'surface-worker', url: '/apps/foo' })
  assert.equal(res.status, 201)
  assert.equal(res.data.app.runtime, 'surface-worker')
  assert.equal(res.data.app.url, '/apps/foo')
  res = await createApp(env, { slug: 'sw-https', runtime: 'surface-worker', url: 'https://apps.example.test/foo' })
  assert.equal(res.status, 201)

  // cloudflare-gadget: url optional; Cloudflare OS gadget runtime integrates later.
  res = await createApp(env, { slug: 'gadget-no-url', runtime: 'cloudflare-gadget', url: undefined })
  assert.equal(res.status, 201)
  assert.equal(res.data.app.runtime, 'cloudflare-gadget')
  assert.equal(res.data.app.url, null)
  res = await createApp(env, { slug: 'gadget-path', runtime: 'cloudflare-gadget', url: '/gadgets/g1' })
  assert.equal(res.status, 201)

  // gated-node: runbookRef required; references an existing active runbook; no node contract stored.
  res = await createApp(env, { slug: 'node-no-runbook', runtime: 'gated-node', url: undefined })
  assert.equal(res.status, 400)
  assert.match(errorsText(res.data), /runtime gated-node requires runbookRef/)
  res = await createApp(env, { slug: 'node-active', runtime: 'gated-node', url: undefined, runbookRef: 'rb/test-lap@2026-12', payloadRef: 'ply_test1' })
  assert.equal(res.status, 201)
  assert.equal(res.data.app.runbookRef, 'rb/test-lap@2026-12')
  assert.equal(res.data.app.payloadRef, 'ply_test1')
  res = await createApp(env, { slug: 'node-unpinned', runtime: 'gated-node', url: undefined, runbookRef: 'rb/test-lap' })
  assert.equal(res.status, 201)
  res = await createApp(env, { slug: 'node-unknown-runbook', runtime: 'gated-node', url: undefined, runbookRef: 'rb/nope@2026-12' })
  assert.equal(res.status, 400)
  assert.match(errorsText(res.data), /does not exist in runbooks/)
  res = await createApp(env, { slug: 'node-wrong-version', runtime: 'gated-node', url: undefined, runbookRef: 'rb/test-lap@2025-01' })
  assert.equal(res.status, 400)
  assert.match(errorsText(res.data), /pins version/)
  res = await createApp(env, { slug: 'node-retired', runtime: 'gated-node', url: undefined, runbookRef: 'rb/retired-lap' })
  assert.equal(res.status, 400)
  assert.match(errorsText(res.data), /active runbook/)
  res = await createApp(env, { slug: 'node-superseded', runtime: 'gated-node', url: undefined, runbookRef: 'rb/test-lap', payloadRef: 'ply_superseded' })
  assert.equal(res.status, 400)
  assert.match(errorsText(res.data), /superseded/)
  res = await createApp(env, { slug: 'node-unknown-payload', runtime: 'gated-node', url: undefined, runbookRef: 'rb/test-lap', payloadRef: 'ply_missing-0001' })
  assert.equal(res.status, 400)
  assert.match(errorsText(res.data), /does not exist in project_payload/)

  res = await createApp(env, { slug: 'bad-runtime', runtime: 'lambda' })
  assert.equal(res.status, 400)
  assert.match(errorsText(res.data), /runtime must be one of/)
})

test('template, project, runbook and payload links validate against existing records (no catalog or lap duplication)', async () => {
  const env = makeEnv()
  const templateCountBefore = env.__db.prepare('SELECT count(*) AS n FROM appbuilder_templates').get().n

  let res = await createApp(env, {
    slug: 'tpl-app', templateId: 'saas-admin-template', templateVersion: '1.2.3', projectId: 'proj-race-team',
  })
  assert.equal(res.status, 201)
  assert.equal(res.data.app.templateId, 'saas-admin-template')
  assert.equal(res.data.app.templateVersion, '1.2.3')
  assert.equal(res.data.app.projectId, 'proj-race-team')
  assert.equal(env.__db.prepare('SELECT count(*) AS n FROM appbuilder_templates').get().n, templateCountBefore, 'the existing catalog is referenced, never seeded')

  res = await createApp(env, { slug: 'tpl-unknown', templateId: 'no-such-template', templateVersion: '1.0.0' })
  assert.equal(res.status, 400)
  assert.match(errorsText(res.data), /not in the existing appbuilder catalog/)
  res = await createApp(env, { slug: 'tpl-only-id', templateId: 'saas-admin-template' })
  assert.equal(res.status, 400)
  assert.match(errorsText(res.data), /provided together/)
  res = await createApp(env, { slug: 'tpl-only-version', templateVersion: '1.0.0' })
  assert.equal(res.status, 400)
  assert.match(errorsText(res.data), /provided together/)
  res = await createApp(env, { slug: 'tpl-bad-version', templateId: 'saas-admin-template', templateVersion: 'bad version!' })
  assert.equal(res.status, 400)
  assert.match(errorsText(res.data), /templateVersion must be/)

  res = await createApp(env, { slug: 'proj-unknown', projectId: 'proj-missing' })
  assert.equal(res.status, 400)
  assert.match(errorsText(res.data), /does not exist in project/)
  res = await createApp(env, { slug: 'proj-malformed', projectId: 'race-team' })
  assert.equal(res.status, 400)
  assert.match(errorsText(res.data), /projectId must be an existing project id/)

  // A runbook/payload reference is optional for non-gated runtimes, but still validated when supplied.
  res = await createApp(env, { slug: 'refs-ok', projectId: 'proj-second', runbookRef: 'rb/test-lap@2026-12', payloadRef: 'ply_test1' })
  assert.equal(res.status, 201)
  res = await createApp(env, { slug: 'refs-bad-runbook', runbookRef: 'rb/nope@2026-12' })
  assert.equal(res.status, 400)
  assert.match(errorsText(res.data), /does not exist in runbooks/)
  res = await createApp(env, { slug: 'refs-bad-payload', payloadRef: 'ply_missing-0001' })
  assert.equal(res.status, 400)
  assert.match(errorsText(res.data), /does not exist in project_payload/)
})

test('settings is an opaque bounded JSON object; credential-looking keys and forbidden keys are refused', async () => {
  const env = makeEnv()
  const settings = {
    theme: { preset: 'calm', density: 'compact' },
    maxOutputTokens: 1200,
    tokenBudget: 500,
    gadget: { id: 'g-1' },
    features: ['a', 'b'],
    enabled: true,
    note: null,
  }
  let res = await createApp(env, { slug: 'settings-ok', settings })
  assert.equal(res.status, 201)
  assert.deepEqual(res.data.app.settings, settings)
  const readBack = await get(env, '/api/apps/settings-ok', { host: null })
  assert.deepEqual(readBack.data.app.settings, settings)

  const badSettings = [
    [{ apiKey: 'x' }, /credential key/],
    [{ auth: { token: 'x' } }, /credential key/],
    [{ dbPassword: 'x' }, /credential key/],
    [{ secretKey: 'x' }, /credential key/],
    [{ access_token: 'x' }, /credential key/],
    [{ constructor: 'x' }, /forbidden key/],
    [{ prototype: 'x' }, /forbidden key/],
    [{ big: 'x'.repeat(70000) }, /at most 65536 bytes/],
  ]
  let index = 0
  for (const [value, pattern] of badSettings) {
    res = await createApp(env, { slug: `settings-bad-${index}`, settings: value })
    index += 1
    assert.equal(res.status, 400, JSON.stringify({ value: Object.keys(value) }))
    assert.match(errorsText(res.data), pattern)
  }
  // Too deeply nested.
  let deep = {}
  let cursor = deep
  for (let i = 0; i < 12; i += 1) { cursor.a = {}; cursor = cursor.a }
  res = await createApp(env, { slug: 'settings-deep', settings: deep })
  assert.equal(res.status, 400)
  assert.match(errorsText(res.data), /nested too deeply/)

  // Raw JSON `__proto__` key is refused and cannot pollute Object.prototype.
  const raw = JSON.stringify({
    slug: 'settings-proto', name: 'Proto', runtime: 'external', url: 'https://example.test/proto',
    settings: JSON.parse('{"__proto__":{"polluted":true}}'),
  })
  res = await request(env, '/api/apps', { method: 'POST', rawBody: raw })
  assert.equal(res.status, 400)
  assert.match(errorsText(res.data), /forbidden key/)
  assert.equal({}.polluted, undefined)
})

test('field validation: status, lifecycle, visibility, canvas, evidence refs, name/description/icon/owner', async () => {
  const env = makeEnv()

  let res = await createApp(env, { slug: 'status-archived', status: 'archived' })
  assert.equal(res.status, 400)
  assert.match(errorsText(res.data), /draft or active on register/)
  res = await createApp(env, { slug: 'status-paused', status: 'paused' })
  assert.equal(res.status, 400)
  res = await createApp(env, { slug: 'status-active', status: 'active' })
  assert.equal(res.status, 201)
  assert.equal(res.data.app.status, 'active')
  res = await createApp(env, { slug: 'status-bogus', status: 'live' })
  assert.equal(res.status, 400)

  res = await createApp(env, { slug: 'lifecycle-ok', lifecycleState: 'ready' })
  assert.equal(res.status, 201)
  assert.equal(res.data.app.lifecycleState, 'ready')
  res = await createApp(env, { slug: 'lifecycle-bad', lifecycleState: 'shipped' })
  assert.equal(res.status, 400)
  res = await createApp(env, { slug: 'visibility-ok', visibility: 'authenticated' })
  assert.equal(res.status, 201)
  assert.equal(res.data.app.visibility, 'authenticated')
  res = await createApp(env, { slug: 'visibility-bad', visibility: 'friends' })
  assert.equal(res.status, 400)

  res = await createApp(env, { slug: 'canvas-bad', canvas: 'yes' })
  assert.equal(res.status, 400)
  assert.match(errorsText(res.data), /canvas must be a boolean/)

  res = await createApp(env, { slug: 'evidence-ok', evidenceRefs: ['planning-artifact:art_1', 'gate_result:gr_1'] })
  assert.equal(res.status, 201)
  assert.deepEqual(res.data.app.evidenceRefs, ['planning-artifact:art_1', 'gate_result:gr_1'])
  res = await createApp(env, { slug: 'evidence-dup', evidenceRefs: ['evidence:e1', 'evidence:e1'] })
  assert.equal(res.status, 400)
  assert.match(errorsText(res.data), /duplicates/)
  res = await createApp(env, { slug: 'evidence-space', evidenceRefs: ['evidence: e1'] })
  assert.equal(res.status, 400)
  res = await createApp(env, { slug: 'evidence-type', evidenceRefs: 'evidence:e1' })
  assert.equal(res.status, 400)
  res = await createApp(env, { slug: 'evidence-many', evidenceRefs: Array.from({ length: 33 }, (_, i) => `evidence:e${i}`) })
  assert.equal(res.status, 400)
  assert.match(errorsText(res.data), /at most 32 references/)

  res = await createApp(env, { slug: 'name-empty', name: '' })
  assert.equal(res.status, 400)
  res = await createApp(env, { slug: 'name-long', name: 'x'.repeat(201) })
  assert.equal(res.status, 400)
  res = await createApp(env, { slug: 'desc-long', description: 'x'.repeat(2001) })
  assert.equal(res.status, 400)

  res = await createApp(env, { slug: 'icon-emoji', icon: '🚀' })
  assert.equal(res.status, 201)
  assert.equal(res.data.app.icon, '🚀')
  res = await createApp(env, { slug: 'icon-url', icon: 'https://cdn.example.test/icon.png' })
  assert.equal(res.status, 201)
  res = await createApp(env, { slug: 'icon-path', icon: '/icons/app.svg' })
  assert.equal(res.status, 201)
  res = await createApp(env, { slug: 'icon-space', icon: 'my icon' })
  assert.equal(res.status, 400)
  res = await createApp(env, { slug: 'icon-http', icon: 'http://cdn.example.test/icon.png' })
  assert.equal(res.status, 400)

  res = await createApp(env, { slug: 'owner-empty', owner: '   ' })
  assert.equal(res.status, 400)
  res = await createApp(env, { slug: 'owner-ok', owner: 'team-aios' })
  assert.equal(res.status, 201)
  assert.equal(res.data.app.owner, 'team-aios')
})

// ---------------------------------------------------------------------------
// Conflicts + CAS updates
// ---------------------------------------------------------------------------
test('slug is unique (409 slug_conflict); a template may back multiple app records', async () => {
  const env = makeEnv()
  const first = await createApp(env, { slug: 'alpha-app', templateId: 'saas-admin-template', templateVersion: '1.2.3' })
  assert.equal(first.status, 201)
  const duplicate = await createApp(env, { slug: 'alpha-app', name: 'Other', templateId: 'saas-admin-template', templateVersion: '1.2.3' })
  assert.equal(duplicate.status, 409)
  assert.equal(duplicate.data.error, 'slug_conflict')
  assert.match(errorsText(duplicate.data), /already registered/)
  assert.equal(env.__db.prepare('SELECT count(*) AS n FROM app_registry').get().n, 1)

  const second = await createApp(env, { slug: 'beta-app', templateId: 'saas-admin-template', templateVersion: '1.2.3' })
  assert.equal(second.status, 201)
  assert.notEqual(first.data.app.id, second.data.app.id)
  assert.equal(env.__db.prepare("SELECT count(*) AS n FROM app_registry WHERE template_id = 'saas-admin-template'").get().n, 2)
})

test('update uses optimistic CAS: revision increments, stale revision is 409 cas_conflict with currentRevision', async () => {
  const env = makeEnv()
  const created = await createApp(env, { slug: 'cas-app' }, { actor: 'owner' })
  assert.equal(created.status, 201)
  const id = created.data.app.id

  let res = await patch(env, `/api/apps/${id}`, {
    expectedRevision: 1, name: 'Renamed', status: 'active', canvas: false, evidenceRefs: ['planning-artifact:art_1'],
  }, { actor: 'owner' })
  assert.equal(res.status, 200)
  assert.equal(res.data.app.revision, 2)
  assert.equal(res.data.app.name, 'Renamed')
  assert.equal(res.data.app.status, 'active')
  assert.equal(res.data.app.canvas, false)
  assert.deepEqual(res.data.app.evidenceRefs, ['planning-artifact:art_1'])
  assert.equal(res.data.app.slug, 'cas-app')
  assert.equal(res.data.app.createdAt, created.data.app.createdAt)
  assert.ok(Date.parse(res.data.app.updatedAt) >= Date.parse(created.data.app.updatedAt))
  assert.equal(res.data.app.updatedBy, 'owner')
  assert.equal(res.data.app.createdBy, 'owner')

  const stale = await patch(env, `/api/apps/${id}`, { expectedRevision: 1, name: 'Stale Write' })
  assert.equal(stale.status, 409)
  assert.equal(stale.data.error, 'cas_conflict')
  assert.equal(stale.data.currentRevision, 2)
  assert.equal((await get(env, `/api/apps/${id}`, { host: null })).data.app.name, 'Renamed')
  assert.equal((await get(env, `/api/apps/${id}`, { host: null })).data.app.revision, 2)

  assert.equal((await patch(env, `/api/apps/${id}`, { name: 'No Revision' })).status, 400)
  assert.equal((await patch(env, `/api/apps/${id}`, { expectedRevision: 0, name: 'Bad Revision' })).status, 400)
  assert.equal((await patch(env, `/api/apps/${id}`, { expectedRevision: 2 })).status, 400, 'a patch with no fields is refused')
  assert.equal((await patch(env, `/api/apps/${id}`, { expectedRevision: 2, bogus: 1 })).status, 400)
  assert.equal((await patch(env, '/api/apps/app_missing-0001', { expectedRevision: 1, name: 'X' })).status, 404)
  assert.equal((await patch(env, '/api/apps/Bad_Slug', { expectedRevision: 1, name: 'X' })).status, 400)
})

test('update rules: slug immutable, template pair, merged runtime validation, clearing and whole-object settings replace', async () => {
  const env = makeEnv()
  const created = await createApp(env, {
    slug: 'update-app', icon: '🚀', description: 'first', templateId: 'saas-admin-template', templateVersion: '1.0.0',
    settings: { theme: 'calm' }, evidenceRefs: ['evidence:e1'],
  })
  assert.equal(created.status, 201)
  const id = created.data.app.id

  // Slug is immutable: HTTP selector comes from the path, and the MCP both-selector path is refused.
  let res = await patch(env, `/api/apps/${id}`, { slug: 'renamed-slug', expectedRevision: 1, name: 'X' })
  assert.equal(res.status, 400)
  const bothSelectors = await toolCall(env, 'app_registry_update', { id, slug: 'renamed-slug', expectedRevision: 1, name: 'X' })
  assert.equal(bothSelectors.isError, true)
  assert.equal(bothSelectors.content.error, 'validation_failed')
  assert.match(bothSelectors.content.errors.join(' '), /immutable/)
  assert.equal((await get(env, `/api/apps/${id}`, { host: null })).data.app.slug, 'update-app')

  // A slug selector updates the record without changing the slug.
  let mcpUpdate = await toolCall(env, 'app_registry_update', { slug: 'update-app', expectedRevision: 1, name: 'Updated' })
  assert.equal(mcpUpdate.isError, false)
  assert.equal(mcpUpdate.content.app.name, 'Updated')
  assert.equal(mcpUpdate.content.app.slug, 'update-app')
  assert.equal(mcpUpdate.content.app.revision, 2)

  // Replace settings (not a merge), clear icon, change url and evidence refs.
  res = await patch(env, `/api/apps/${id}`, {
    expectedRevision: 2, icon: null, url: 'https://new.example.test/app', settings: { a: 1 }, evidenceRefs: [], description: '',
  })
  assert.equal(res.status, 200)
  assert.equal(res.data.app.revision, 3)
  assert.equal(res.data.app.icon, null)
  assert.equal(res.data.app.url, 'https://new.example.test/app')
  assert.deepEqual(res.data.app.settings, { a: 1 })
  assert.deepEqual(res.data.app.evidenceRefs, [])
  assert.equal(res.data.app.description, '')

  // Template fields must move together; then a full pair change; then clear.
  res = await patch(env, `/api/apps/${id}`, { expectedRevision: 3, templateId: 'ai-chat-template' })
  assert.equal(res.status, 400)
  assert.match(errorsText(res.data), /updated together/)
  res = await patch(env, `/api/apps/${id}`, { expectedRevision: 3, templateId: 'ai-chat-template', templateVersion: '2.0.0' })
  assert.equal(res.status, 200)
  assert.equal(res.data.app.revision, 4)
  assert.equal(res.data.app.templateId, 'ai-chat-template')
  assert.equal(res.data.app.templateVersion, '2.0.0')
  res = await patch(env, `/api/apps/${id}`, { expectedRevision: 4, templateId: null, templateVersion: null })
  assert.equal(res.status, 200)
  assert.equal(res.data.app.revision, 5)
  assert.equal(res.data.app.templateId, null)
  assert.equal(res.data.app.templateVersion, null)

  // Runtime change re-validates the merged record.
  res = await patch(env, `/api/apps/${id}`, { expectedRevision: 5, runtime: 'gated-node' })
  assert.equal(res.status, 400)
  assert.match(errorsText(res.data), /requires runbookRef/)
  res = await patch(env, `/api/apps/${id}`, { expectedRevision: 5, runtime: 'gated-node', runbookRef: 'rb/test-lap@2026-12', url: null })
  assert.equal(res.status, 200)
  assert.equal(res.data.app.revision, 6)
  assert.equal(res.data.app.runtime, 'gated-node')
  assert.equal(res.data.app.runbookRef, 'rb/test-lap@2026-12')
  assert.equal(res.data.app.url, null)
  res = await patch(env, `/api/apps/${id}`, { expectedRevision: 6, runtime: 'external', runbookRef: null, url: 'https://ext.example.test' })
  assert.equal(res.status, 200)
  assert.equal(res.data.app.revision, 7)
  assert.equal(res.data.app.runtime, 'external')
  assert.equal(res.data.app.runbookRef, null)

  // Invalid patches leave the record unchanged.
  for (const body of [
    { expectedRevision: 7, settings: [] },
    { expectedRevision: 7, icon: '' },
    { expectedRevision: 7, status: 'bogus' },
    { expectedRevision: 7, templateId: 'no-such-template', templateVersion: '1.0.0' },
    { expectedRevision: 7, url: null },
  ]) {
    const failed = await patch(env, `/api/apps/${id}`, body)
    assert.equal(failed.status, 400, JSON.stringify(body))
  }
  const final = await get(env, `/api/apps/${id}`, { host: null })
  assert.equal(final.data.app.revision, 7)
  assert.equal(final.data.app.runtime, 'external')
  assert.equal(final.data.app.url, 'https://ext.example.test')

  res = await patch(env, '/api/apps/no-such-app', { expectedRevision: 1, name: 'X' })
  assert.equal(res.status, 404)
})

// ---------------------------------------------------------------------------
// List / get / method rules
// ---------------------------------------------------------------------------
test('list: filters, literal q (LIKE wildcards escaped), pagination, ordering and query validation', async () => {
  const env = makeEnv()
  const ext = await createApp(env, { slug: 'ext-app', name: 'External 100% App', url: 'https://ext.example.test', status: 'active', visibility: 'authenticated', projectId: 'proj-race-team' })
  const gadget = await createApp(env, { slug: 'gadget-app', name: 'Gadget', runtime: 'cloudflare-gadget', url: undefined })
  const node = await createApp(env, { slug: 'node-app', name: 'Node Flow', runtime: 'gated-node', url: undefined, runbookRef: 'rb/test-lap', projectId: 'proj-second' })
  const workerApp = await createApp(env, { slug: 'worker-app', name: 'Worker', runtime: 'surface-worker', url: '/apps/worker', status: 'active', visibility: 'public', projectId: 'proj-race-team' })
  for (const res of [ext, gadget, node, workerApp]) assert.equal(res.status, 201)

  // Make ext-app the most recently updated record so the default ordering is deterministic.
  await new Promise((resolve) => setTimeout(resolve, 5))
  const bumped = await patch(env, `/api/apps/${ext.data.app.id}`, { expectedRevision: 1, description: 'recent edit' })
  assert.equal(bumped.status, 200)

  const all = await get(env, '/api/apps', { host: null })
  assert.equal(all.status, 200)
  assert.equal(all.data.count, 4)
  assert.equal(all.data.limit, 50)
  assert.equal(all.data.offset, 0)
  assert.equal(all.data.apps[0].slug, 'ext-app', 'default order is updatedAt desc')
  const slugs = all.data.apps.map((app) => app.slug).sort()
  assert.deepEqual(slugs, ['ext-app', 'gadget-app', 'node-app', 'worker-app'])
  for (let i = 1; i < all.data.apps.length; i += 1) {
    assert.ok(Date.parse(all.data.apps[i - 1].updatedAt) >= Date.parse(all.data.apps[i].updatedAt))
  }

  let res = await get(env, '/api/apps?status=active', { host: null })
  assert.equal(res.data.count, 2)
  assert.deepEqual(res.data.apps.map((app) => app.slug).sort(), ['ext-app', 'worker-app'])
  res = await get(env, '/api/apps?runtime=gated-node', { host: null })
  assert.deepEqual(res.data.apps.map((app) => app.slug), ['node-app'])
  res = await get(env, '/api/apps?projectId=proj-race-team', { host: null })
  assert.deepEqual(res.data.apps.map((app) => app.slug).sort(), ['ext-app', 'worker-app'])
  res = await get(env, '/api/apps?visibility=authenticated', { host: null })
  assert.deepEqual(res.data.apps.map((app) => app.slug), ['ext-app'])
  res = await get(env, '/api/apps?status=active&runtime=surface-worker', { host: null })
  assert.deepEqual(res.data.apps.map((app) => app.slug), ['worker-app'])

  // q is a literal substring: case-insensitive, and % / _ are not wildcards.
  res = await get(env, '/api/apps?q=EXTERNAL', { host: null })
  assert.deepEqual(res.data.apps.map((app) => app.slug), ['ext-app'])
  res = await get(env, '/api/apps?q=flow', { host: null })
  assert.deepEqual(res.data.apps.map((app) => app.slug), ['node-app'])
  res = await get(env, `/api/apps?q=${encodeURIComponent('%')}`, { host: null })
  assert.deepEqual(res.data.apps.map((app) => app.slug), ['ext-app'], '% matches only the literal percent')
  res = await get(env, `/api/apps?q=${encodeURIComponent('_app')}`, { host: null })
  assert.equal(res.data.count, 0, '_ is literal, not a single-character wildcard')
  res = await get(env, '/api/apps?q=', { host: null })
  assert.equal(res.data.count, 4, 'empty q is treated as absent')

  // Pagination.
  const page1 = await get(env, '/api/apps?limit=2', { host: null })
  const page2 = await get(env, '/api/apps?limit=2&offset=2', { host: null })
  assert.equal(page1.data.count, 2)
  assert.equal(page2.data.count, 2)
  assert.deepEqual([...page1.data.apps, ...page2.data.apps].map((app) => app.slug).sort(), ['ext-app', 'gadget-app', 'node-app', 'worker-app'])

  // Query validation.
  for (const query of [
    '?owner=x', '?status=active&status=draft', '?runtime=lambda', '?limit=0', '?limit=201', '?limit=abc',
    '?offset=-1', '?offset=1000001', '?projectId=race-team',
  ]) {
    res = await get(env, `/api/apps${query}`, { host: null })
    assert.equal(res.status, 400, query)
    assert.equal(res.data.error, 'validation_failed', query)
  }
})

test('get / method rules: 404 for unknown apps and nested paths, 405 for unsupported methods, 400 for bad selectors', async () => {
  const env = makeEnv()
  await createApp(env, { slug: 'methods-app' })

  assert.equal((await get(env, '/api/apps/app_missing-0001', { host: null })).status, 404)
  assert.equal((await get(env, '/api/apps/missing-app', { host: null })).status, 404)
  assert.equal((await get(env, '/api/apps/Bad_Slug', { host: null })).status, 400, 'app_ prefix selects id; otherwise slug')
  assert.equal((await get(env, '/api/apps/app_bad', { host: null })).status, 400, 'app_-prefixed segments are validated as ids')
  assert.equal((await get(env, '/api/apps/methods-app/extra', { host: null })).status, 404)
  assert.equal((await get(env, '/api/apps/nope/extra', { host: null })).status, 404)

  assert.equal((await request(env, '/api/apps/methods-app', { method: 'DELETE' })).status, 405)
  assert.equal((await request(env, '/api/apps/methods-app', { method: 'PUT', body: {} })).status, 405)
  assert.equal((await request(env, '/api/apps', { method: 'PATCH', body: {} })).status, 405)
  assert.equal((await request(env, '/api/apps/methods-app', { method: 'POST', body: {} })).status, 405)
  assert.equal((await request(env, '/api/apps/methods-app', { method: 'DELETE', host: null })).status, 405)

  // PATCH without Host auth is 403 before method work; no record change.
  const denied = await patch(env, '/api/apps/methods-app', { expectedRevision: 1, name: 'x' }, { host: null })
  assert.equal(denied.status, 403)
  assert.equal((await get(env, '/api/apps/methods-app', { host: null })).data.app.name, 'Demo App')
})

// ---------------------------------------------------------------------------
// MCP read tools + OAuth scope
// ---------------------------------------------------------------------------
test('MCP reads: app_registry tools are registered; list/get work over legacy bearer and OAuth mcp:read; mcp:read cannot write', async () => {
  const env = makeEnv()
  const created = await createApp(env, { slug: 'mcp-read-app', runtime: 'surface-worker', url: '/apps/mcp-read', projectId: 'proj-race-team' })
  assert.equal(created.status, 201)
  const id = created.data.app.id

  assert.deepEqual(APP_REGISTRY_TOOLS.map((tool) => tool.name).sort(), [
    'app_registry_get', 'app_registry_list', 'app_registry_register', 'app_registry_update',
  ])
  assert.equal(MCP_TOOLS.filter((tool) => tool.name.startsWith('app_registry_')).length, 4)

  const list = await mcp(env, { jsonrpc: '2.0', id: 1, method: 'tools/list' })
  assert.equal(list.status, 200)
  const names = list.data.result.tools.map((tool) => tool.name)
  for (const name of APP_REGISTRY_TOOLS.map((tool) => tool.name)) assert.ok(names.includes(name), name)

  let call = await toolCall(env, 'app_registry_list', {})
  assert.equal(call.isError, false)
  assert.equal(call.content.ok, true)
  assert.equal(call.content.count, 1)
  assert.equal(call.content.apps[0].slug, 'mcp-read-app')

  call = await toolCall(env, 'app_registry_get', { slug: 'mcp-read-app' })
  assert.equal(call.isError, false)
  assert.equal(call.content.app.id, id)
  call = await toolCall(env, 'app_registry_get', { id })
  assert.equal(call.isError, false)
  assert.equal(call.content.app.id, id)

  call = await toolCall(env, 'app_registry_get', {})
  assert.equal(call.isError, true)
  assert.equal(call.content.error, 'validation_failed')
  call = await toolCall(env, 'app_registry_get', { id, slug: 'mcp-read-app' })
  assert.equal(call.isError, true)
  assert.equal(call.content.error, 'validation_failed')
  call = await toolCall(env, 'app_registry_get', { id: 'app_missing-0001' })
  assert.equal(call.isError, true)
  assert.equal(call.content.error, 'not_found')
  assert.equal(call.content.status, 404)
  call = await toolCall(env, 'app_registry_list', { bogus: 1 })
  assert.equal(call.isError, true)
  assert.equal(call.content.error, 'validation_failed')

  // OAuth mcp:read: lists and calls the read tools, never the Host-only write tools.
  const oenv = makeOauthEnv()
  await createApp(oenv, { slug: 'oauth-app' })
  const olist = await mcp(oenv, { jsonrpc: '2.0', id: 1, method: 'tools/list' }, { token: READ_TOKEN })
  const onames = olist.data.result.tools.map((tool) => tool.name)
  assert.ok(onames.includes('app_registry_list'))
  assert.ok(onames.includes('app_registry_get'))
  assert.equal(onames.includes('app_registry_register'), false)
  assert.equal(onames.includes('app_registry_update'), false)
  call = await toolCall(oenv, 'app_registry_list', {}, { token: READ_TOKEN })
  assert.equal(call.isError, false)
  assert.equal(call.content.count, 1)
  call = await toolCall(oenv, 'app_registry_get', { slug: 'oauth-app' }, { token: READ_TOKEN })
  assert.equal(call.isError, false)
  assert.equal(call.content.app.slug, 'oauth-app')

  call = await toolCall(oenv, 'app_registry_register', { ...BASE_EXTERNAL, slug: 'oauth-write-app' }, { token: READ_TOKEN })
  assert.equal(call.isError, true)
  assert.equal(call.content.error, 'insufficient_scope')
  assert.equal(call.content.requiredScope, 'mcp:write')
  assert.equal(oenv.__db.prepare('SELECT count(*) AS n FROM app_registry').get().n, 1)
})

// ---------------------------------------------------------------------------
// MCP write tools: Host-only gate, ordering, success, conflicts
// ---------------------------------------------------------------------------
test('MCP writes are Host-only: gate runs before validation/D1; OAuth mcp:write is still host_only; legacy Host path registers and updates', async () => {
  // Fail-closed D1: any D1 access would throw, so a success proves rejection happened first.
  const fail = makeEnv({ failD1: true })
  let call = await toolCall(fail, 'app_registry_register', { ...BASE_EXTERNAL }, { host: null })
  assert.equal(call.isError, true)
  assert.equal(call.content.error, 'host_only')
  assert.equal(call.content.status, 403)
  assert.equal(fail.__d1.calls, 0)

  call = await toolCall(fail, 'app_registry_register', { ...BASE_EXTERNAL }, { host: 'wrong-host' })
  assert.equal(call.content.error, 'host_only')
  assert.equal(fail.__d1.calls, 0)

  // Gate precedes argument validation: even an empty/malformed envelope is host_only.
  call = await toolCall(fail, 'app_registry_register', {}, { host: null })
  assert.equal(call.content.error, 'host_only')
  assert.equal(fail.__d1.calls, 0)

  call = await toolCall(fail, 'app_registry_update', { id: 'app_missing-0001', expectedRevision: 1, name: 'X' }, { host: null })
  assert.equal(call.content.error, 'host_only')
  assert.equal(fail.__d1.calls, 0)

  // Pure validation runs before D1 for the authorised Host path too.
  call = await toolCall(fail, 'app_registry_register', { ...BASE_EXTERNAL, bogus: 1 })
  assert.equal(call.isError, true)
  assert.equal(call.content.error, 'validation_failed')
  assert.equal(fail.__d1.calls, 0)
  call = await toolCall(fail, 'app_registry_update', { id: 'app_00000000-0000-0000-0000-000000000000', expectedRevision: 1 })
  assert.equal(call.content.error, 'validation_failed')
  assert.equal(fail.__d1.calls, 0)

  // OAuth mcp:write tokens can list write tools, but never get hostAuthorized (even with x-host-token).
  const oauthFail = makeOauthEnv({ failD1: true })
  call = await toolCall(oauthFail, 'app_registry_register', { ...BASE_EXTERNAL }, { token: WRITE_TOKEN, host: HOST })
  assert.equal(call.isError, true)
  assert.equal(call.content.error, 'host_only')
  assert.equal(oauthFail.__d1.calls, 0)
  call = await toolCall(oauthFail, 'app_registry_update', { id: 'app_00000000-0000-0000-0000-000000000000', expectedRevision: 1, name: 'X' }, { token: WRITE_TOKEN, host: HOST })
  assert.equal(call.content.error, 'host_only')
  assert.equal(oauthFail.__d1.calls, 0)

  // Legacy FINDINGS_TOKEN + valid x-host-token registers and updates.
  const env = makeEnv()
  call = await toolCall(env, 'app_registry_register', { ...BASE_EXTERNAL, slug: 'mcp-app', projectId: 'proj-race-team' })
  assert.equal(call.isError, false)
  assert.equal(call.content.ok, true)
  assert.equal(call.content.status, 201)
  assert.equal(call.content.app.createdBy, 'mcp')
  assert.equal(call.content.app.updatedBy, 'mcp')
  assert.equal(call.content.app.revision, 1)
  const id = call.content.app.id
  assert.equal(env.__db.prepare('SELECT count(*) AS n FROM app_registry').get().n, 1)

  call = await toolCall(env, 'app_registry_update', { id, expectedRevision: 1, name: 'MCP Renamed', status: 'active' })
  assert.equal(call.isError, false)
  assert.equal(call.content.app.revision, 2)
  assert.equal(call.content.app.name, 'MCP Renamed')
  assert.equal(call.content.app.status, 'active')
  assert.equal(call.content.app.updatedBy, 'mcp')

  call = await toolCall(env, 'app_registry_update', { id, expectedRevision: 1, name: 'Stale' })
  assert.equal(call.isError, true)
  assert.equal(call.content.error, 'cas_conflict')
  assert.equal(call.content.currentRevision, 2)

  call = await toolCall(env, 'app_registry_register', { ...BASE_EXTERNAL, slug: 'mcp-app' })
  assert.equal(call.isError, true)
  assert.equal(call.content.error, 'slug_conflict')
  assert.equal(call.content.status, 409)
  assert.equal(env.__db.prepare('SELECT count(*) AS n FROM app_registry').get().n, 1)
})

// ---------------------------------------------------------------------------
// REST ↔ MCP shared records; no duplication of existing stores
// ---------------------------------------------------------------------------
test('REST and MCP operate on the same records (HTTP register -> MCP get/update -> HTTP get)', async () => {
  const env = makeEnv()
  const httpCreated = await createApp(env, { slug: 'shared-app', name: 'HTTP Created' })
  assert.equal(httpCreated.status, 201)
  const id = httpCreated.data.app.id

  let call = await toolCall(env, 'app_registry_get', { id })
  assert.equal(call.isError, false)
  assert.equal(call.content.app.name, 'HTTP Created')
  assert.equal(call.content.app.createdBy, 'host')

  call = await toolCall(env, 'app_registry_update', { slug: 'shared-app', expectedRevision: 1, name: 'MCP Updated' })
  assert.equal(call.isError, false)
  assert.equal(call.content.app.revision, 2)

  const read = await get(env, `/api/apps/${id}`, { host: null })
  assert.equal(read.status, 200)
  assert.equal(read.data.app.name, 'MCP Updated')
  assert.equal(read.data.app.revision, 2)

  const restPatch = await patch(env, '/api/apps/shared-app', { expectedRevision: 2, visibility: 'project', canvas: false })
  assert.equal(restPatch.status, 200)
  call = await toolCall(env, 'app_registry_get', { slug: 'shared-app' })
  assert.equal(call.content.app.visibility, 'project')
  assert.equal(call.content.app.canvas, false)
  assert.equal(call.content.app.revision, 3)
})

test('registering a fully linked app adds no tables and does not mutate the template catalog, projects, runbooks or payloads', async () => {
  const env = makeEnv()
  const tableNames = () => env.__db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name").all().map((row) => row.name)
  const counts = () => ({
    templates: env.__db.prepare('SELECT count(*) AS n FROM appbuilder_templates').get().n,
    projects: env.__db.prepare('SELECT count(*) AS n FROM project').get().n,
    runbooks: env.__db.prepare('SELECT count(*) AS n FROM runbooks').get().n,
    payloads: env.__db.prepare('SELECT count(*) AS n FROM project_payload').get().n,
  })
  const tablesBefore = tableNames()
  const countsBefore = counts()

  const res = await createApp(env, {
    slug: 'reuse-app',
    projectId: 'proj-race-team',
    templateId: 'saas-admin-template',
    templateVersion: '1.2.3',
    runbookRef: 'rb/test-lap@2026-12',
    payloadRef: 'ply_test1',
    evidenceRefs: ['evidence:ev_1'],
  })
  assert.equal(res.status, 201)
  assert.deepEqual(tableNames(), tablesBefore, 'registering an app creates no tables')
  assert.deepEqual(counts(), countsBefore, 'the catalog/projects/runbooks/payloads are referenced, not written')
  assert.equal(env.__db.prepare('SELECT count(*) AS n FROM app_registry').get().n, 1)
})

// ---------------------------------------------------------------------------
// Hardening regression tests (task-28 / review RA-1..RA-7, RA-9)
// ---------------------------------------------------------------------------
test('RA-1 URL hardening: external https and root-relative targets reject dot segments, "//" and encoded dot/slash/backslash forms', async () => {
  const env = makeEnv()

  // external: absolute https only; path traversal / encoded escapes / double slashes refused.
  const badExternal = [
    'https://e.test/a/../b',
    'https://e.test/..',
    'https://e.test/a/.',
    'https://e.test/a/./b',
    'https://e.test/%2e%2e/x',
    'https://e.test/%2E%2E/x',
    'https://e.test/a/%2f/b',
    'https://e.test/a/%5c..%5cb',
    'https://e.test/a//b',
    'https://e.test//evil.test',
    'https://e.test/a//',
    'https://e.test/a/..%2fb',
    'https://e.test/a/%252e%252e/admin',
    'https://e.test/a/%252f/b',
    'https://e.test/a/%2e./b',
    'https://e.test/app?next=%2e%2e%2fadmin',
    'https://e.test/app?x=%5c',
    'https://e.test/app?bad=%zz',
    'https://e.test/app?x=%00',
    'https://e.test/app?x=%0a',
    'https://e.test/a%00b',
  ]
  let index = 0
  for (const url of badExternal) {
    const res = await createApp(env, { slug: `ra1-ext-bad-${index}`, url })
    index += 1
    assert.equal(res.status, 400, url)
    assert.equal(res.data.error, 'validation_failed', url)
  }

  // Accepted external forms: clean https path, trailing slash, no path, encoded query values
  // (other than %2e%2e / %5c), encoded space in the path, explicit port.
  const okExternal = [
    'https://e.test/app',
    'https://e.test/',
    'https://e.test',
    'https://e.test/a/b/?tab=1#top',
    'https://e.test/app?next=https%3A%2F%2Fexample.test%2Fhome',
    'https://e.test/app?x=1&q=a%20b',
    'https://e.test/a%20b',
    'https://e.test:8443/x',
    // F-4: raw //, .. and encoded slashes in the query are not path content on absolute https.
    'https://e.test/app?x=//',
    'https://e.test/app?x=..',
    'https://e.test/app?x=%2f',
    'https://e.test/app?x=%252f',
    // F-1: literal percent forms are valid.
    'https://e.test/a?q=50%25',
    'https://e.test/100%25',
  ]
  index = 0
  for (const url of okExternal) {
    const res = await createApp(env, { slug: `ra1-ext-ok-${index}`, url })
    index += 1
    assert.equal(res.status, 201, `${url} -> ${JSON.stringify(res.data)}`)
  }

  // Root-relative path targets: strict single slash; no //, dot segments or encoded path escapes anywhere.
  const badPaths = [
    '/apps//foo',
    '/apps/./foo',
    '/apps/../admin',
    '/apps/%2e%2e/admin',
    '/apps/%2E%2E/admin',
    '/%2f%2fevil.test',
    '/apps/%2f/foo',
    '/apps/%5cfoo',
    '/apps/foo//',
    '/apps/foo/../bar',
    '/apps/%252e%252e/admin',
    '/apps/%252f/foo',
    '/apps/foo?next=%2f%2fevil.test',
    '/apps/foo?bad=%zz',
    '/apps/foo?x=%00',
    '/apps/%00foo',
  ]
  index = 0
  for (const url of badPaths) {
    const res = await createApp(env, { slug: `ra1-path-bad-${index}`, runtime: 'surface-worker', url })
    index += 1
    assert.equal(res.status, 400, url)
    assert.equal(res.data.error, 'validation_failed', url)
  }
  const okPaths = [
    '/', '/apps/foo', '/apps/foo/bar', '/apps/foo?tab=1#top', '/apps/foo-1_bar.baz', '/apps/caf%C3%A9',
    // F-4: raw //, .. and literal URLs in the query/fragment are not path content (encoded forms still refused).
    '/apps/foo?x=//', '/apps/foo?next=https://example.test/x', '/apps/foo?x=..', '/apps/foo#..',
    // F-1: literal percent forms are valid.
    '/apps/foo?x=50%25', '/apps/100%25', '/apps/100%2525',
  ]
  index = 0
  for (const url of okPaths) {
    const res = await createApp(env, { slug: `ra1-path-ok-${index}`, runtime: 'surface-worker', url })
    index += 1
    assert.equal(res.status, 201, `${url} -> ${JSON.stringify(res.data)}`)
  }

  // Runtime rules unchanged: external still refuses path-only; gadget/gated use the same hardened check.
  let res = await createApp(env, { slug: 'ra1-ext-path-only', url: '/apps/only-path' })
  assert.equal(res.status, 400)
  res = await createApp(env, { slug: 'ra1-gadget-hardened', runtime: 'cloudflare-gadget', url: '/gadgets/%2e%2e/x' })
  assert.equal(res.status, 400)
  res = await createApp(env, { slug: 'ra1-gadget-ok', runtime: 'cloudflare-gadget', url: '/gadgets/g1' })
  assert.equal(res.status, 201)

  // PATCH re-validates the merged URL: a traversal URL is refused, a clean one is accepted.
  res = await createApp(env, { slug: 'ra1-patch', url: 'https://e.test/ok' })
  assert.equal(res.status, 201)
  res = await patch(env, '/api/apps/ra1-patch', { expectedRevision: 1, url: 'https://e.test/a/../b' })
  assert.equal(res.status, 400)
  res = await patch(env, '/api/apps/ra1-patch', { expectedRevision: 1, url: 'https://e.test/ok2' })
  assert.equal(res.status, 200)
  assert.equal((await get(env, '/api/apps/ra1-patch', { host: null })).data.app.url, 'https://e.test/ok2')
})

test('RA-2 settings key guard: expanded credential-key patterns are rejected; token bounds and config names stay allowed (name heuristic, not DLP)', async () => {
  const env = makeEnv()
  const rejected = [
    'token', 'apiKey', 'accessToken', 'access_token', 'clientSecret', 'dbPassword', 'db_password', 'secretKey',
    'password', 'authorization', 'cookie', 'Authorization', 'refreshToken', 'authToken',
    'tokenValue', 'privateKeyPem', 'authorizationHeader', 'passwordFile', 'secretValue', 'clientSecretValue',
    'apiKeyValue', 'credentialRef', 'authHeader', 'sessionCookieValue', 'bearerValue',
    'accessTokenHash', 'x-api-key', 'proxy-authorization', 'set-cookie', 'signingKey', 'webhookSecret',
    'passwordHash', 'tokenSecret', 'jwtToken', 'authTokenValue', 'secretRef', 'apiKeyFile', 'passwordValue',
    'cookieHeader', 'credentialFile', 'client_secret', 'private_key', 'githubToken', 'myTokenValue', 'maxTokenSecret',
  ]
  let index = 0
  for (const key of rejected) {
    const res = await createApp(env, { slug: `ra2-bad-${index}`, settings: { [key]: 'do-not-store' } })
    index += 1
    assert.equal(res.status, 400, key)
    assert.match(errorsText(res.data), /credential key/, key)
  }

  // Nested variants are rejected too; errors name keys, never values.
  let res = await createApp(env, { slug: 'ra2-nested', settings: { auth: { header: 'x', tokenValue: 'do-not-store' } } })
  assert.equal(res.status, 400)
  assert.match(errorsText(res.data), /settings\.auth\.tokenValue looks like a credential key/)
  assert.equal(JSON.stringify(res.data).includes('do-not-store'), false, 'error output must not echo the value')
  res = await createApp(env, { slug: 'ra2-nested2', settings: { integrations: [{ apiKeyValue: 'z' }] } })
  assert.equal(res.status, 400)

  // Allowed names (probe false-positive guards): token bounds, config identifiers, ordinary settings.
  const allowed = {
    maxTokens: 1024,
    minToken: 1,
    maxOutputTokens: 2048,
    tokenBudget: 500,
    tokenCount: 3,
    tokenLimit: 10,
    tokensPerMinute: 60,
    apiKeyId: 'key-1',
    passwordHint: 'ask owner',
    authMode: 'oauth',
    oauthClientId: 'client-1',
    oauthProvider: 'github',
    iconKey: 'rocket',
    sortKey: 'name',
    depth: 2,
    theme: { preset: 'calm' },
  }
  res = await createApp(env, { slug: 'ra2-allowed', settings: allowed })
  assert.equal(res.status, 201, JSON.stringify(res.data))
  assert.deepEqual(res.data.app.settings, allowed)
})

test('RA-3/F-2/F-3/F-3b field hardening: control/line-separator characters in name/description and scheme-like or non-key icons are refused', async () => {
  const env = makeEnv()
  for (const [slug, name] of [
    ['ra3-name-nl', 'Line\nBreak'], ['ra3-name-nul', 'Nul\u0000Name'], ['ra3-name-tab', 'Tab\tName'],
    ['ra3-name-ls', 'Line\u2028Break'], ['ra3-name-ps', 'Para\u2029Break'], ['ra3-name-nel', 'Next\u0085Line'], ['ra3-name-c1', 'C1\u0080Ctl'],
  ]) {
    const res = await createApp(env, { slug, name })
    assert.equal(res.status, 400, JSON.stringify(name))
    assert.match(errorsText(res.data), /name must be a non-empty printable string/)
  }
  for (const [slug, description] of [
    ['ra3-desc-bell', 'desc\u0007here'], ['ra3-desc-nl', 'line\nbreak'], ['ra3-desc-del', 'del\u007fhere'],
    ['ra3-desc-ls', 'line\u2028break'], ['ra3-desc-ps', 'para\u2029break'], ['ra3-desc-nel', 'nel\u0085line'],
  ]) {
    const res = await createApp(env, { slug, description })
    assert.equal(res.status, 400, JSON.stringify(description))
    assert.match(errorsText(res.data), /description must be a printable string/)
  }
  let res = await createApp(env, { slug: 'ra3-unicode', name: 'Café ☕ App', description: 'Résumé — one line only' })
  assert.equal(res.status, 201)
  assert.equal(res.data.app.name, 'Café ☕ App')

  const badIcons = [
    'javascript:alert(1)', 'data:text/html,hi', 'vbscript:msgbox(1)', 'mailto:owner@example.test',
    '//evil.test/icon.png', 'lucide:rocket', 'my icon', '!', '§', 'x'.repeat(65), '→a', 'a#', '#!',
    'https://cdn.example.test/icons/../evil.png', 'https://cdn.example.test/%2e%2e/evil.png',
  ]
  let index = 0
  for (const icon of badIcons) {
    res = await createApp(env, { slug: `ra3-icon-bad-${index}`, icon })
    index += 1
    assert.equal(res.status, 400, icon)
    assert.match(errorsText(res.data), /icon must be a safe icon key/)
  }
  const okIcons = [
    'rocket', 'app-icon_1', 'v1.2', '🚀', '🚀✨', '👩‍💻', '🇺🇸', '★', '☕', '✓', '♥', '©', '®', '✅',
    // F-3: non-ASCII Sm/Sc symbols are safe glyphs.
    '→', '≤', '€', '±', '∞', '→≤',
    // F-3b: Emoji_Component digits and #/* are keycap bases and accepted as literal glyphs.
    '#', '*', '#*', '1#', '#→', '#️⃣', '*️⃣', '1️⃣',
    'https://cdn.example.test/icon.png', '/icons/app.svg', '/icons/app.svg?v=2', '/icons/100%25.svg',
  ]
  index = 0
  for (const icon of okIcons) {
    res = await createApp(env, { slug: `ra3-icon-ok-${index}`, icon })
    index += 1
    assert.equal(res.status, 201, `${icon} -> ${JSON.stringify(res.data)}`)
    assert.equal(res.data.app.icon, icon)
  }

  // PATCH enforces the same rules on the merged record.
  res = await createApp(env, { slug: 'ra3-patch' })
  assert.equal(res.status, 201)
  res = await patch(env, '/api/apps/ra3-patch', { expectedRevision: 1, name: 'bad\nname' })
  assert.equal(res.status, 400)
  res = await patch(env, '/api/apps/ra3-patch', { expectedRevision: 1, description: 'bad\u0007desc' })
  assert.equal(res.status, 400)
  res = await patch(env, '/api/apps/ra3-patch', { expectedRevision: 1, icon: 'javascript:alert(1)' })
  assert.equal(res.status, 400)
  res = await patch(env, '/api/apps/ra3-patch', { expectedRevision: 1, icon: 'rocket', name: 'Rocket App' })
  assert.equal(res.status, 200)
  assert.equal(res.data.app.icon, 'rocket')
})

test('RA-5 project linkability: existing PM proj-* and legacy P-<n> project ids are accepted with DB existence checks', async () => {
  const env = makeEnv()
  let res = await createApp(env, { slug: 'ra5-p1', projectId: 'P-1' })
  assert.equal(res.status, 201)
  assert.equal(res.data.app.projectId, 'P-1')
  res = await createApp(env, { slug: 'ra5-p2-archived', projectId: 'P-2' })
  assert.equal(res.status, 201, 'archived legacy project rows still exist and are linkable')
  res = await createApp(env, { slug: 'ra5-proj', projectId: 'proj-race-team' })
  assert.equal(res.status, 201)

  // Unknown P-<n> (format ok, DB check fails) and malformed ids refused.
  res = await createApp(env, { slug: 'ra5-p-unknown', projectId: 'P-999' })
  assert.equal(res.status, 400)
  assert.match(errorsText(res.data), /does not exist in project/)
  for (const [slug, projectId] of [['ra5-bad-1', 'P-'], ['ra5-bad-2', 'P-abc'], ['ra5-bad-3', 'p-1'], ['ra5-bad-4', 'P-1-2'], ['ra5-bad-5', 'race-team']]) {
    res = await createApp(env, { slug, projectId })
    assert.equal(res.status, 400, projectId)
    assert.match(errorsText(res.data), /projectId must be an existing project id/)
  }

  // List filter accepts both formats (format check only; an unknown P id returns 0 rows).
  res = await get(env, '/api/apps?projectId=P-1', { host: null })
  assert.equal(res.status, 200)
  assert.deepEqual(res.data.apps.map((app) => app.slug), ['ra5-p1'])
  res = await get(env, '/api/apps?projectId=P-999', { host: null })
  assert.equal(res.status, 200)
  assert.equal(res.data.count, 0)
  res = await get(env, '/api/apps?projectId=P-abc', { host: null })
  assert.equal(res.status, 400)

  // Update can switch to a P-<n> project and refuses unknown P ids.
  res = await createApp(env, { slug: 'ra5-update' })
  assert.equal(res.status, 201)
  res = await patch(env, '/api/apps/ra5-update', { expectedRevision: 1, projectId: 'P-1' })
  assert.equal(res.status, 200)
  assert.equal(res.data.app.projectId, 'P-1')
  res = await patch(env, '/api/apps/ra5-update', { expectedRevision: 2, projectId: 'P-999' })
  assert.equal(res.status, 400)
  assert.equal((await get(env, '/api/apps/ra5-update', { host: null })).data.app.projectId, 'P-1')

  // MCP surface accepts P-<n> too.
  const call = await toolCall(env, 'app_registry_register', { slug: 'ra5-mcp-p1', name: 'MCP P1', runtime: 'external', url: 'https://e.test/mcp', projectId: 'P-1' })
  assert.equal(call.isError, false)
  assert.equal(call.content.app.projectId, 'P-1')
})

test('RA-4 malformed percent-encoding in id/slug is 400 validation_failed on GET and PATCH (never 500)', async () => {
  const env = makeEnv()
  await createApp(env, { slug: 'ra4-app' })

  for (const path of ['/api/apps/%E0%A4%A', '/api/apps/%', '/api/apps/app_%ZZ', '/api/apps/%2', '/api/apps/%C0%AF']) {
    const res = await get(env, path, { host: null })
    assert.equal(res.status, 400, path)
    assert.equal(res.data.error, 'validation_failed', path)
    assert.match(errorsText(res.data), /malformed percent-encoding in app id\/slug/, path)
  }

  // PATCH: Host gate is still first; with Host auth the malformed path is 400 before body/D1.
  let res = await patch(env, '/api/apps/%E0%A4%A', { expectedRevision: 1, name: 'X' }, { host: null })
  assert.equal(res.status, 403)
  assert.equal(res.data.error, 'host_token_required')
  const fail = makeEnv({ failD1: true })
  res = await patch(fail, '/api/apps/%E0%A4%A', { expectedRevision: 1, name: 'X' })
  assert.equal(res.status, 400)
  assert.equal(res.data.error, 'validation_failed')
  assert.equal(fail.__d1.calls, 0, 'malformed path is rejected before D1')

  // A valid %-encoded slug segment still decodes and works (e.g. %2D -> '-'; not a path escape).
  res = await get(env, '/api/apps/ra4%2Dapp', { host: null })
  assert.equal(res.status, 200)
  assert.equal(res.data.app.slug, 'ra4-app')
  res = await patch(env, '/api/apps/ra4%2Dapp', { expectedRevision: 1, name: 'Decoded Patch' })
  assert.equal(res.status, 200)
  assert.equal(res.data.app.name, 'Decoded Patch')
})

test('RA-6/RA-7 REST hardening: x-actor is trimmed/bounded before body/D1; raw bodies over 128 KiB are refused before parse', async () => {
  // RA-6: valid actor forms stored trimmed; default host when absent.
  const env = makeEnv()
  let res = await createApp(env, { slug: 'ra6-owner' }, { actor: 'owner' })
  assert.equal(res.status, 201)
  assert.equal(res.data.app.createdBy, 'owner')
  res = await createApp(env, { slug: 'ra6-session' }, { actor: ' session-abc123 ' })
  assert.equal(res.status, 201)
  assert.equal(res.data.app.createdBy, 'session-abc123')
  res = await createApp(env, { slug: 'ra6-role' }, { actor: 'rt/owner' })
  assert.equal(res.status, 201)
  assert.equal(res.data.app.createdBy, 'rt/owner')
  res = await createApp(env, { slug: 'ra6-default' })
  assert.equal(res.data.app.createdBy, 'host')

  // Invalid x-actor -> 400 before body parse / D1; PATCH too. Host gate still wins first.
  const fail = makeEnv({ failD1: true })
  for (const actor of ['bad actor', 'x'.repeat(65), '<script>', 'owner;drop', '']) {
    res = await post(fail, '/api/apps', { ...BASE_EXTERNAL, slug: 'ra6-bad' }, { actor })
    assert.equal(res.status, 400, JSON.stringify(actor))
    assert.equal(res.data.error, 'validation_failed')
    assert.match(errorsText(res.data), /x-actor must be 1-64 characters/)
  }
  assert.equal(fail.__d1.calls, 0, 'invalid x-actor rejected before D1')
  res = await patch(fail, '/api/apps/demo-app', { expectedRevision: 1, name: 'X' }, { actor: 'bad actor' })
  assert.equal(res.status, 400)
  assert.equal(fail.__d1.calls, 0)
  const bigBody = JSON.stringify({ ...BASE_EXTERNAL, slug: 'ra7-big', settings: { big: 'x'.repeat(140 * 1024) } })
  assert.ok(Buffer.byteLength(bigBody) > 128 * 1024)
  res = await request(fail, '/api/apps', { method: 'POST', rawBody: bigBody, host: null, actor: 'bad actor' })
  assert.equal(res.status, 403)
  assert.equal(res.data.error, 'host_token_required')
  assert.equal(fail.__d1.calls, 0)

  // RA-7: raw body cap via Content-Length pre-check.
  const failBody = makeEnv({ failD1: true })
  res = await request(failBody, '/api/apps', { method: 'POST', rawBody: bigBody })
  assert.equal(res.status, 400)
  assert.equal(res.data.error, 'validation_failed')
  assert.match(errorsText(res.data), /exceeds the 131072-byte \(128 KiB\) limit/)
  assert.equal(failBody.__d1.calls, 0, 'oversized body rejected before D1')
  res = await patch(failBody, '/api/apps/demo-app', { expectedRevision: 1, name: 'X' }, { rawBody: bigBody })
  assert.equal(res.status, 400)
  assert.match(errorsText(res.data), /exceeds the 131072-byte \(128 KiB\) limit/)
  assert.equal(failBody.__d1.calls, 0)

  // RA-7: streaming cap without Content-Length (no declared length; actual bytes over the cap).
  const stream = new ReadableStream({
    start(controller) {
      const chunk = new TextEncoder().encode('x'.repeat(16 * 1024))
      for (let i = 0; i < 9; i += 1) controller.enqueue(chunk) // 144 KiB
      controller.close()
    },
  })
  const streamReq = new Request('https://worker.test/api/apps', {
    method: 'POST',
    headers: { authorization: `Bearer ${FINDINGS}`, 'x-host-token': HOST, 'content-type': 'application/json' },
    body: stream,
    duplex: 'half',
  })
  const streamRes = await worker.fetch(streamReq, failBody, ctx())
  const streamData = await streamRes.json()
  assert.equal(streamRes.status, 400)
  assert.equal(streamData.error, 'validation_failed')
  assert.match(streamData.errors.join(' '), /exceeds the 131072-byte \(128 KiB\) limit/)
  assert.equal(failBody.__d1.calls, 0)

  // A valid large body (settings 60 KiB, under both caps) still registers.
  res = await createApp(env, { slug: 'ra7-valid-large', settings: { big: 'y'.repeat(60 * 1024) } })
  assert.equal(res.status, 201)
  assert.equal(res.data.app.settings.big.length, 60 * 1024)
})

// ---------------------------------------------------------------------------
// F-1 follow-up (task-29 review): literal percent forms are valid; traversal/control chains stay rejected
// ---------------------------------------------------------------------------
test('F-1 literal percent (%25/%2525) is accepted in URLs, icons and query; multi-encoded traversal/control chains remain rejected', async () => {
  const env = makeEnv()

  // Absolute https: encoded literal percent in path and query.
  const okExternal = [
    'https://example.test/a?q=50%25',
    'https://example.test/100%25',
    'https://example.test/a%25b',
    'https://example.test/a?q=50%2525',
    'https://example.test/a?x=50%25&y=100%25',
    'https://example.test/a%2525b',
  ]
  let index = 0
  for (const url of okExternal) {
    const res = await createApp(env, { slug: `f1-ext-ok-${index}`, url })
    index += 1
    assert.equal(res.status, 201, `${url} -> ${JSON.stringify(res.data)}`)
  }
  const read = await get(env, '/api/apps/f1-ext-ok-0', { host: null })
  assert.equal(read.data.app.url, 'https://example.test/a?q=50%25', 'stored verbatim (no re-encoding by the registry)')

  // Root-relative path/query: encoded literal percent accepted.
  const okPaths = ['/apps/foo?x=50%25', '/apps/100%25', '/apps/100%2525', '/apps/a%25b']
  index = 0
  for (const url of okPaths) {
    const res = await createApp(env, { slug: `f1-path-ok-${index}`, runtime: 'surface-worker', url })
    index += 1
    assert.equal(res.status, 201, `${url} -> ${JSON.stringify(res.data)}`)
  }

  // Icon URL / path with encoded literal percent accepted.
  let res = await createApp(env, { slug: 'f1-icon-url', icon: 'https://example.test/100%25' })
  assert.equal(res.status, 201)
  assert.equal(res.data.app.icon, 'https://example.test/100%25')
  res = await createApp(env, { slug: 'f1-icon-path', icon: '/icons/100%25.svg' })
  assert.equal(res.status, 201)

  // Multi-encoded traversal/control chains stay rejected (absolute path/query, root path/query, icon).
  const badEncoded = [
    ['https://example.test/%252e%252e/x', 'external'],
    ['https://example.test/a/%2525252e%2525252e/b', 'external'],
    ['https://example.test/a%2525252f/b', 'external'],
    ['https://example.test/app?x=%2500', 'external'],
    ['https://example.test/app?x=%252e%252e', 'external'],
    ['https://example.test/%', 'external'],
    ['https://example.test/app?x=%25%zz', 'external'],
    ['/apps/%252e%252e/admin', 'surface-worker'],
    ['/apps/%2525252f/foo', 'surface-worker'],
    ['/apps/%2500foo', 'surface-worker'],
    ['/apps/foo?x=%2500', 'surface-worker'],
    ['/apps/foo?x=%252e%252e', 'surface-worker'],
    ['/apps/foo?bad=%25%zz', 'surface-worker'],
  ]
  index = 0
  for (const [url, runtime] of badEncoded) {
    const bad = await createApp(env, { slug: `f1-bad-${index}`, runtime, url })
    index += 1
    assert.equal(bad.status, 400, `${runtime} ${url}`)
    assert.equal(bad.data.error, 'validation_failed', `${runtime} ${url}`)
  }
  res = await createApp(env, { slug: 'f1-icon-bad', icon: 'https://example.test/%252e%252e/icon.png' })
  assert.equal(res.status, 400)
  res = await createApp(env, { slug: 'f1-icon-bad2', icon: 'https://example.test/%2500.png' })
  assert.equal(res.status, 400)

  // REST list query: `?q=50%25` decodes to the literal `q=50%` (percent is not a LIKE wildcard).
  res = await createApp(env, { slug: 'f1-q-app', name: '50% off sale', description: 'literal percent' })
  assert.equal(res.status, 201)
  let list = await get(env, '/api/apps?q=50%25', { host: null })
  assert.equal(list.status, 200)
  assert.deepEqual(list.data.apps.map((app) => app.slug), ['f1-q-app'])
  list = await get(env, '/api/apps?q=50%2525', { host: null })
  assert.equal(list.status, 200)
  assert.equal(list.data.count, 0, 'q=50%2525 decodes to the literal "50%25", not "50%"')
  list = await get(env, `/api/apps?q=${encodeURIComponent('50%')}`, { host: null })
  assert.equal(list.data.count, 1)

  // MCP list accepts the same literal `q`.
  const call = await toolCall(env, 'app_registry_list', { q: '50%' })
  assert.equal(call.isError, false)
  assert.deepEqual(call.content.apps.map((app) => app.slug), ['f1-q-app'])
})

// ---------------------------------------------------------------------------
// F-1b (task-32): chains nested deeper than MAX_DECODE_PASSES fail closed
// ---------------------------------------------------------------------------
test('F-1b deep dot/slash/backslash/NUL/newline chains (9/10/12 layers) are rejected fail-closed; literal percent and repeated %25 chains stay accepted', async () => {
  const env = makeEnv()
  // layer k = "%" + "25"*(k-1) + hex (k=1: %2e; k=2: %252e; ...): needs k decodes to reach the decoded char.
  const layered = (hex, k) => '%' + '25'.repeat(k - 1) + hex
  for (const [label, hex] of [['dot', '2e'], ['slash', '2f'], ['backslash', '5c'], ['nul', '00'], ['newline', '0a']]) {
    for (const k of [9, 10, 12]) {
      const s = layered(hex, k)
      const base = `f1b-${label}-${k}`
      let res = await createApp(env, { slug: `${base}-abs-path`, url: `https://example.test/a/${s}` })
      assert.equal(res.status, 400, `${label} ${k}x absolute path`)
      res = await createApp(env, { slug: `${base}-abs-query`, url: `https://example.test/a?x=${s}` })
      assert.equal(res.status, 400, `${label} ${k}x absolute query`)
      res = await createApp(env, { slug: `${base}-root-path`, runtime: 'surface-worker', url: `/apps/${s}` })
      assert.equal(res.status, 400, `${label} ${k}x root path`)
      res = await createApp(env, { slug: `${base}-root-query`, runtime: 'surface-worker', url: `/apps/foo?x=${s}` })
      assert.equal(res.status, 400, `${label} ${k}x root query`)
      res = await createApp(env, { slug: `${base}-icon`, icon: `https://example.test/i/${s}` })
      assert.equal(res.status, 400, `${label} ${k}x icon URL`)
      assert.equal(res.data.error, 'validation_failed', `${label} ${k}x -> ${JSON.stringify(res.data)}`)
    }
  }
  assert.equal(env.__d1.calls, 0, 'deep-chain rejections happen before any D1 access')

  // Valid literal-percent forms still accepted (absolute/root path+query, icon).
  const repeated = '%25'.repeat(12)
  const okUrls = [
    ['https://example.test/a?q=50%25', 'external'],
    ['https://example.test/100%25', 'external'],
    ['https://example.test/a%25b', 'external'],
    ['https://example.test/a?q=50%2525', 'external'],
    ['https://example.test/a%2525b', 'external'],
    [`https://example.test/a/${repeated}b`, 'external'],
    [`https://example.test/a?x=${repeated}`, 'external'],
    ['/apps/foo?x=50%25', 'surface-worker'],
    ['/apps/100%25', 'surface-worker'],
    ['/apps/100%2525', 'surface-worker'],
    ['/apps/a%25b', 'surface-worker'],
    [`/apps/${repeated}b`, 'surface-worker'],
  ]
  let index = 0
  for (const [url, runtime] of okUrls) {
    const res = await createApp(env, { slug: `f1b-ok-${index}`, runtime, url })
    index += 1
    assert.equal(res.status, 201, `${url} -> ${JSON.stringify(res.data)}`)
  }
  let res = await createApp(env, { slug: 'f1b-icon-repeated', icon: `https://example.test/i/${repeated}` })
  assert.equal(res.status, 201, '12x repeated %25 ends in a bare % inside the loop -> accepted')

  // Nested literal-percent chains: 8 layers reach a bare `%` inside the loop (accepted);
  // 9 layers are still changing after 8 passes -> fail closed (documented F-1b consequence).
  const nested = (n) => '%' + '25'.repeat(n)
  res = await createApp(env, { slug: 'f1b-nested-8', url: `https://example.test/a/${nested(8)}` })
  assert.equal(res.status, 201, 'nested literal-% 8 layers accepted')
  res = await createApp(env, { slug: 'f1b-nested-9', url: `https://example.test/a/${nested(9)}` })
  assert.equal(res.status, 400, 'nested literal-% 9 layers fails closed')
  res = await createApp(env, { slug: 'f1b-nested-root-8', runtime: 'surface-worker', url: `/apps/${nested(8)}` })
  assert.equal(res.status, 201)
  res = await createApp(env, { slug: 'f1b-nested-root-9', runtime: 'surface-worker', url: `/apps/${nested(9)}` })
  assert.equal(res.status, 400)

  // REST list: literal-percent query still matches literal 50%.
  res = await createApp(env, { slug: 'f1b-q', name: '50% off sale', description: 'literal percent' })
  assert.equal(res.status, 201)
  let list = await get(env, '/api/apps?q=50%25', { host: null })
  assert.equal(list.status, 200)
  assert.deepEqual(list.data.apps.map((app) => app.slug), ['f1b-q'])
  list = await get(env, '/api/apps?q=50%2525', { host: null })
  assert.equal(list.data.count, 0)

  // Icon: deep chain rejected, shallow literal percent accepted.
  res = await createApp(env, { slug: 'f1b-icon-deep', icon: `https://example.test/i/${layered('2f', 10)}` })
  assert.equal(res.status, 400)
  res = await createApp(env, { slug: 'f1b-icon-ok', icon: 'https://example.test/i/100%25' })
  assert.equal(res.status, 201)
})
