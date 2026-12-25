/**
 * container_invoke — offline tests for the thin structured container MCP boundary.
 *
 * Runs the real findings Worker (MCP /mcp tools/call + tools/list) against an
 * in-memory node:sqlite D1 shim seeded with the real runbook/endpoint/gate and
 * project_payload migrations plus the branch-only 0049 container_invocation
 * migration. The container gateway is a fake fetch: no network, no OpenAI call,
 * no real secret, no live D1. `container:pingora-aios-gateway` is seeded only in
 * these fixtures; the `pingora` endpoint row exists only here.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import worker from '../src/index.mjs'
import { handleContainerInvokeTool, LAP0_CONTAINER_RESOURCE } from '../src/container-invoke.mjs'
import { MCP_TOOLS, MCP_TOOL_GROUPS } from '../src/tool-catalog.mjs'
import { READ_TOOLS, WRITE_TOOLS, filterToolsForScopes, scopeAllowsTool, toolAccess } from '../src/tool-scopes.mjs'

const MIG = new URL('../migrations/', import.meta.url)
const SQL = [
  readFileSync(new URL('0007_runbooks.sql', MIG), 'utf8'),
  readFileSync(new URL('0008_runbook_endpoints.sql', MIG), 'utf8'),
  readFileSync(new URL('0039_project_payload.sql', MIG), 'utf8'),
  readFileSync(new URL('0049_container_invocation.sql', MIG), 'utf8'),
]
const FINDINGS = 'findings-test'
const HOST = 'host-test'
const GW_TOKEN = 'gw-token-not-a-real-secret-7f3a'
const MODEL = 'gpt-test-model'
const AT = '2026-12-24T00:00:00.000Z'
const RUNBOOK = 'rb/test-lap'
const GATEWAY_URL = 'https://gateway.worker.test'
const VALID_OUTPUT = {
  schema: 'research_findings@1',
  system: 'container-test',
  capturedAt: AT,
  findings: [{ id: 'f-1', title: 'Example finding' }],
}

/** Minimal Cloudflare D1 shim over node:sqlite; counts every prepare() call. */
function makeD1(db, { fail = false, failOn = null } = {}) {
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
      if (failOn && failOn.test(sql)) throw new Error('D1 simulated failure')
      return statement(sql)
    },
  }
}

function seedDefault(db) {
  const insertRunbook = db.prepare(
    `INSERT INTO runbooks (id, name, version, revision, role_id, role_version, status, purpose, readme, created_at, updated_at)
     VALUES (?,?,?,?,?,?,?,?,?,?,?)`,
  )
  insertRunbook.run(RUNBOOK, 'Test lap', '2026-12', 1, 'rt/researcher', '2026-12', 'active', 'Exercise container_invoke', '# test lap', AT, AT)
  insertRunbook.run('rb/retired-lap', 'Retired lap', '2026-12', 1, 'rt/researcher', '2026-12', 'retired', 'Retired', '# retired', AT, AT)

  const insertStep = db.prepare(
    `INSERT INTO runbook_steps (id, runbook_id, runbook_version, key, ordinal, name, plugin, action, gate_key, endpoint_key, active, created_at, updated_at)
     VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`,
  )
  // G3 points at the local endpoint (not the container); G4 points at pingora.
  insertStep.run('st_g3', RUNBOOK, '2026-12', 'G3', 0, 'Capture and verify', 'web_search, read, grep', 'capture', 'G3', 'local', 1, AT, AT)
  insertStep.run('st_g4', RUNBOOK, '2026-12', 'G4', 1, 'Classify and package', 'list_domains, classify_finding, bash', 'classify', 'G4', 'pingora', 1, AT, AT)

  const insertGate = db.prepare(
    `INSERT INTO runbook_gates (id, runbook_id, runbook_version, key, name, criteria, output_schema, on_fail, active, created_at, updated_at)
     VALUES (?,?,?,?,?,?,?,?,?,?,?)`,
  )
  insertGate.run('gt_g3', RUNBOOK, '2026-12', 'G3', 'Capture', '[]', JSON.stringify({ schema: 'findings_verified@1', required: ['checks', 'findings'] }), 'retry', 1, AT, AT)
  insertGate.run('gt_g4', RUNBOOK, '2026-12', 'G4', 'Classify', '[]', JSON.stringify({ schema: 'research_findings@1', required: ['schema', 'system', 'capturedAt', 'findings'] }), 'return', 1, AT, AT)

  const insertEndpoint = db.prepare(
    `INSERT INTO runbook_endpoints (id, runbook_id, runbook_version, key, name, transport, url, auth_ref, tools, required, ordinal, active, created_at, updated_at)
     VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
  )
  insertEndpoint.run('ep_local', RUNBOOK, '2026-12', 'local', 'Local tools', 'local', 'local://dsh', null, JSON.stringify(['web_search', 'read', 'grep']), 1, 0, 1, AT, AT)
  insertEndpoint.run('ep_pingora', RUNBOOK, '2026-12', 'pingora', 'Pingora gateway', 'streamable-http', GATEWAY_URL, 'AIOS_GATEWAY_CLIENT_TOKEN', JSON.stringify(['container_invoke']), 1, 1, 1, AT, AT)

  const insertPayload = db.prepare(
    `INSERT INTO project_payload (id, project_id, goal_id, task_id, title, department, level, payload_json, status, health, health_checks_json, revision, created_by, updated_by, created_at, updated_at)
     VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
  )
  const payload = (resources) => JSON.stringify({ '0': { resources } })
  insertPayload.run('ply_test1', 'proj-race-team', null, 'T-777', 'container test', 'governance', 'feature', payload(['repo:AI-OS-Governance', 'container:pingora-aios-gateway']), 'posted', 'healthy', '[]', 1, 'test', 'test', AT, AT)
  insertPayload.run('ply_noresource', 'proj-race-team', null, 'T-778', 'no container token', 'governance', 'feature', payload(['repo:AI-OS-Governance']), 'posted', 'healthy', '[]', 1, 'test', 'test', AT, AT)
  insertPayload.run('ply_superseded', 'proj-race-team', null, 'T-779', 'superseded', 'governance', 'feature', payload(['container:pingora-aios-gateway']), 'superseded', 'healthy', '[]', 2, 'test', 'test', AT, AT)
}

function buildEnv({ failD1 = false, failOn = null, overrides = {} } = {}) {
  const db = new DatabaseSync(':memory:')
  db.exec('PRAGMA foreign_keys = ON;')
  for (const sql of SQL) db.exec(sql)
  seedDefault(db)
  const d1 = makeD1(db, { fail: failD1, failOn })
  return {
    FINDINGS_TOKEN: FINDINGS,
    HOST_TOKEN: HOST,
    FINDINGS_DB: d1,
    AIOS_GATEWAY_CLIENT_TOKEN: GW_TOKEN,
    AIOS_GATEWAY_MODEL: MODEL,
    __db: db,
    __d1: d1,
    ...overrides,
  }
}

function baseArgs(overrides = {}) {
  return {
    runbookId: RUNBOOK,
    stepKey: 'G4',
    callId: 'call-test-0001',
    payloadId: 'ply_test1',
    input: { question: 'What does the gateway expose?', findings: [] },
    instruction: 'Classify each finding.',
    capabilities: ['list_domains', 'classify_finding'],
    maxOutputTokens: 1200,
    ...overrides,
  }
}

function responsesBody(text) {
  return {
    id: 'resp_test_1',
    object: 'response',
    output: [
      { type: 'message', role: 'assistant', content: [{ type: 'output_text', text }] },
    ],
  }
}

const okResponse = (output) => new Response(JSON.stringify(responsesBody(JSON.stringify(output))), {
  status: 200,
  headers: { 'content-type': 'application/json' },
})
const textResponse = (text, status = 200) => new Response(JSON.stringify(responsesBody(text)), {
  status,
  headers: { 'content-type': 'application/json' },
})

/**
 * Call container_invoke through the real Worker MCP endpoint with a fake fetch.
 * The worker MCP path is the legacy FINDINGS_TOKEN path; by default it carries
 * the fixture x-host-token (container_invoke is Host-only). Pass `{ host: null }`
 * or `{ host: 'wrong' }` to test the refusal without host auth.
 */
async function invoke(env, args, respond, { host = HOST } = {}) {
  const calls = []
  const original = globalThis.fetch
  globalThis.fetch = async (url, init) => {
    calls.push({ url: String(url), init })
    if (!respond) throw new Error('gateway fetch must not be called')
    return respond(url, init)
  }
  try {
    const headers = { authorization: `Bearer ${FINDINGS}`, 'content-type': 'application/json' }
    if (host) headers['x-host-token'] = host
    const request = new Request('https://worker.test/mcp', {
      method: 'POST',
      headers,
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'container_invoke', arguments: args } }),
    })
    const response = await worker.fetch(request, env)
    const data = await response.json()
    return {
      status: response.status,
      data,
      result: data?.result?.structuredContent,
      text: data?.result?.content?.[0]?.text,
      isError: data?.result?.isError,
      calls,
    }
  } finally {
    globalThis.fetch = original
  }
}

async function mcp(env, method, params) {
  const response = await worker.fetch(new Request('https://worker.test/mcp', {
    method: 'POST',
    headers: { authorization: `Bearer ${FINDINGS}`, 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
  }), env)
  return { status: response.status, data: await response.json() }
}

const rows = (env) => env.__db.prepare('SELECT * FROM container_invocation ORDER BY call_id').all()
const rowCount = (env) => env.__db.prepare('SELECT COUNT(*) AS n FROM container_invocation').get().n

// ---------------------------------------------------------------------------
// Catalogue / scope registration
// ---------------------------------------------------------------------------
test('container_invoke is registered once as a write tool and listed by tools/list', async () => {
  const env = buildEnv()
  const names = MCP_TOOLS.map((tool) => tool.name)
  assert.equal(names.filter((name) => name === 'container_invoke').length, 1)
  assert.ok(MCP_TOOL_GROUPS.CONTAINER_INVOKE_TOOLS.some((tool) => tool.name === 'container_invoke'))
  assert.equal(toolAccess('container_invoke'), 'write')
  assert.ok(WRITE_TOOLS.includes('container_invoke'))
  assert.equal(READ_TOOLS.includes('container_invoke'), false)
  assert.equal(scopeAllowsTool('container_invoke', ['mcp:read']), false)
  assert.equal(scopeAllowsTool('container_invoke', ['mcp:read', 'mcp:write']), true)
  assert.equal(filterToolsForScopes(MCP_TOOLS, ['mcp:read']).some((tool) => tool.name === 'container_invoke'), false)
  assert.ok(filterToolsForScopes(MCP_TOOLS, ['mcp:read', 'mcp:write']).some((tool) => tool.name === 'container_invoke'))

  const list = await mcp(env, 'tools/list', {})
  assert.equal(list.status, 200)
  const tool = list.data.result.tools.find((item) => item.name === 'container_invoke')
  assert.ok(tool, 'container_invoke must appear in tools/list')
  assert.equal(tool.inputSchema.additionalProperties, false)
  assert.deepEqual(tool.inputSchema.required, ['runbookId', 'stepKey', 'callId', 'input'])
  assert.equal(tool.inputSchema.properties.input.type, 'object')
})

// ---------------------------------------------------------------------------
// Host gate (owner decision 2026-12-24): x-host-token / hostAuthorized first
// ---------------------------------------------------------------------------
test('Host gate: missing/wrong x-host-token is refused as host_only before envelope, D1 or fetch', async () => {
  // Missing x-host-token on the legacy FINDINGS_TOKEN path.
  let env = buildEnv({ failD1: true })
  let result = await invoke(env, baseArgs(), undefined, { host: null })
  assert.equal(result.isError, true)
  assert.equal(result.result.ok, false)
  assert.equal(result.result.error.code, 'host_only')
  assert.match(result.result.error.message, /Host-only/)
  assert.match(String(result.text), /host_only/)
  assert.equal(env.__d1.calls, 0, 'no D1 read before the host gate')
  assert.equal(result.calls.length, 0, 'no gateway fetch before the host gate')

  // Wrong x-host-token.
  env = buildEnv({ failD1: true })
  result = await invoke(env, baseArgs(), undefined, { host: 'wrong-host-token' })
  assert.equal(result.result.error.code, 'host_only')
  assert.equal(env.__d1.calls, 0)
  assert.equal(result.calls.length, 0)

  // HOST_TOKEN not configured: the header cannot authorize.
  env = buildEnv({ failD1: true, overrides: { HOST_TOKEN: '' } })
  result = await invoke(env, baseArgs(), undefined, { host: HOST })
  assert.equal(result.result.error.code, 'host_only')
  assert.equal(env.__d1.calls, 0)
  assert.equal(result.calls.length, 0)

  // Authorization precedes validation: a malformed envelope is still refused as host_only.
  env = buildEnv({ failD1: true })
  result = await invoke(env, { runbookId: 'bad', callId: 'call-host-0001' }, undefined, { host: null })
  assert.equal(result.result.error.code, 'host_only')
  assert.equal(env.__d1.calls, 0)
  assert.equal(result.calls.length, 0)

  // Direct handler call without hostAuthorized (default false) is refused too.
  env = buildEnv({ failD1: true })
  const direct = await handleContainerInvokeTool(env, 'container_invoke', baseArgs({ callId: 'call-host-0002' }), {
    fetchImpl: () => { throw new Error('must not fetch') },
  })
  assert.equal(direct.ok, false)
  assert.equal(direct.error.code, 'host_only')
  assert.equal(env.__d1.calls, 0)
})

// ---------------------------------------------------------------------------
// Validation before D1 / before fetch
// ---------------------------------------------------------------------------
test('invalid envelopes return invalid_input with zero D1 reads and zero gateway calls', async () => {
  const env = buildEnv({ failD1: true })
  const cases = [
    ['not-an-object', 'not-an-object'],
    ['missing runbookId', { stepKey: 'G4', callId: 'call-bad-0001', payloadId: 'ply_test1', input: {} }],
    ['missing stepKey', { runbookId: RUNBOOK, callId: 'call-bad-0002', payloadId: 'ply_test1', input: {} }],
    ['missing callId', { runbookId: RUNBOOK, stepKey: 'G4', payloadId: 'ply_test1', input: {} }],
    ['missing input', { runbookId: RUNBOOK, stepKey: 'G4', callId: 'call-bad-0003', payloadId: 'ply_test1' }],
    ['bad runbookId', baseArgs({ runbookId: 'not-a-runbook' })],
    ['bad stepKey (bad char)', baseArgs({ stepKey: 'G4!' })],
    ['bad stepKey (leading digit)', baseArgs({ stepKey: '4G' })],
    ['short callId', baseArgs({ callId: 'short' })],
    ['bad payloadId', baseArgs({ payloadId: 'bad-id' })],
    ['no payload reference', baseArgs({ payloadId: undefined, taskId: undefined })],
    ['input is a prompt string', baseArgs({ input: 'write me a report' })],
    ['input is an array', baseArgs({ input: ['a'] })],
    ['instruction too long', baseArgs({ instruction: 'x'.repeat(2001) })],
    ['bad model', baseArgs({ model: 'bad model!' })],
    ['capabilities not an array', baseArgs({ capabilities: 'list_domains' })],
    ['duplicate capabilities', baseArgs({ capabilities: ['list_domains', 'list_domains'] })],
    ['bad capability token', baseArgs({ capabilities: ['Bad-Cap'] })],
    ['maxOutputTokens zero', baseArgs({ maxOutputTokens: 0 })],
    ['maxOutputTokens fraction', baseArgs({ maxOutputTokens: 1.5 })],
    ['maxOutputTokens too large', baseArgs({ maxOutputTokens: 100001 })],
    ['caller-supplied url', baseArgs({ url: 'https://evil.example/v1/responses' })],
    ['caller-supplied endpoint', baseArgs({ endpoint: 'pingora' })],
    ['caller-supplied headers', baseArgs({ headers: { authorization: 'Bearer x' } })],
  ]
  for (const [label, args] of cases) {
    const result = await invoke(env, args)
    assert.equal(result.result?.ok, false, label)
    assert.equal(result.result?.error?.code, 'invalid_input', `${label}: ${JSON.stringify(result.result)}`)
    assert.equal(result.isError, true, label)
    assert.equal(result.calls.length, 0, `${label}: must not call the gateway`)
    assert.equal(env.__d1.calls, 0, `${label}: must not read D1`)
    assert.ok(!String(result.text).includes('gw-token-not-a-real-secret'), label)
  }
})

test('missing AIOS_GATEWAY_CLIENT_TOKEN and model config fail before D1', async () => {
  let env = buildEnv({ failD1: true, overrides: { AIOS_GATEWAY_CLIENT_TOKEN: '' } })
  let result = await invoke(env, baseArgs())
  assert.equal(result.result.error.code, 'upstream_unavailable')
  assert.match(result.result.error.message, /AIOS_GATEWAY_CLIENT_TOKEN/)
  assert.equal(env.__d1.calls, 0)
  assert.equal(result.calls.length, 0)

  env = buildEnv({ failD1: true, overrides: { AIOS_GATEWAY_MODEL: '' } })
  result = await invoke(env, baseArgs({ model: undefined }))
  assert.equal(result.result.error.code, 'invalid_input')
  assert.match(result.result.error.message, /AIOS_GATEWAY_MODEL/)
  assert.equal(env.__d1.calls, 0)
  assert.equal(result.calls.length, 0)

  env = buildEnv({ failD1: true, overrides: { AIOS_GATEWAY_MODELS: 'allowed-model' } })
  result = await invoke(env, baseArgs({ model: 'not-allowed-model' }))
  assert.equal(result.result.error.code, 'invalid_input')
  assert.match(result.result.error.message, /allowlist/)
  assert.equal(env.__d1.calls, 0)
  assert.equal(result.calls.length, 0)
})

// ---------------------------------------------------------------------------
// D1 resolution: runbook / step / endpoint / gate
// ---------------------------------------------------------------------------
test('unknown runbook and unknown step return typed errors before fetch', async () => {
  const env = buildEnv()
  let result = await invoke(env, baseArgs({ runbookId: 'rb/does-not-exist' }))
  assert.equal(result.result.error.code, 'unknown_runbook')
  assert.equal(result.calls.length, 0)

  result = await invoke(env, baseArgs({ runbookId: 'rb/retired-lap' }))
  assert.equal(result.result.error.code, 'unknown_runbook')
  assert.match(result.result.error.message, /not active/)
  assert.equal(result.calls.length, 0)

  result = await invoke(env, baseArgs({ stepKey: 'G9' }))
  assert.equal(result.result.error.code, 'unknown_step')
  assert.equal(result.calls.length, 0)

  assert.equal(rowCount(env), 0)
})

test('a step whose endpoint is not the pingora container endpoint is refused', async () => {
  let env = buildEnv()
  // G3 exists on the runbook, but its endpoint is `local`.
  let result = await invoke(env, baseArgs({ stepKey: 'G3' }), () => okResponse({ checks: {}, findings: [] }))
  assert.equal(result.result.error.code, 'endpoint_not_container')
  assert.equal(result.calls.length, 0)

  env = buildEnv()
  env.__db.prepare("UPDATE runbook_endpoints SET tools = ? WHERE runbook_id = ? AND key = 'pingora'").run(JSON.stringify(['other_tool']), RUNBOOK)
  result = await invoke(env, baseArgs({ callId: 'call-test-0002' }))
  assert.equal(result.result.error.code, 'endpoint_not_container')
  assert.match(result.result.error.message, /container_invoke/)
  assert.equal(result.calls.length, 0)

  env = buildEnv()
  env.__db.prepare("UPDATE runbook_endpoints SET url = ? WHERE runbook_id = ? AND key = 'pingora'").run('http://gateway.worker.test', RUNBOOK)
  result = await invoke(env, baseArgs({ callId: 'call-test-0003' }))
  assert.equal(result.result.error.code, 'endpoint_not_container')
  assert.match(result.result.error.message, /https/)
  assert.equal(result.calls.length, 0)

  env = buildEnv()
  env.__db.prepare("UPDATE runbook_endpoints SET url = ? WHERE runbook_id = ? AND key = 'pingora'").run('https://user:pass@gateway.worker.test', RUNBOOK)
  result = await invoke(env, baseArgs({ callId: 'call-test-0004' }))
  assert.equal(result.result.error.code, 'endpoint_not_container')
  assert.equal(result.calls.length, 0)
})

test('missing gate row or unusable gate output_schema fails closed before fetch', async () => {
  let env = buildEnv()
  env.__db.prepare("DELETE FROM runbook_gates WHERE runbook_id = ? AND key = 'G4'").run(RUNBOOK)
  let result = await invoke(env, baseArgs({ callId: 'call-gate-0001' }))
  assert.equal(result.result.error.code, 'unknown_step')
  assert.match(result.result.error.message, /gate G4/)
  assert.equal(result.calls.length, 0)

  env = buildEnv()
  env.__db.prepare("UPDATE runbook_gates SET output_schema = '{}' WHERE runbook_id = ? AND key = 'G4'").run(RUNBOOK)
  result = await invoke(env, baseArgs({ callId: 'call-gate-0002' }))
  assert.equal(result.result.error.code, 'invalid_output')
  assert.match(result.result.error.message, /output_schema/)
  assert.equal(result.calls.length, 0)

  env = buildEnv()
  env.__db.prepare("UPDATE runbook_gates SET output_schema = ? WHERE runbook_id = ? AND key = 'G4'").run(JSON.stringify({ schema: 'research_findings@1', required: 'findings' }), RUNBOOK)
  result = await invoke(env, baseArgs({ callId: 'call-gate-0003' }))
  assert.equal(result.result.error.code, 'invalid_output')
  assert.equal(result.calls.length, 0)
  assert.equal(rowCount(env), 0)
})

// ---------------------------------------------------------------------------
// Lap 0 resource check
// ---------------------------------------------------------------------------
test('Lap 0: project_payload phase 0 must include container:pingora-aios-gateway', async () => {
  let env = buildEnv()
  // Active payload without the token -> missing_resources naming the token.
  let result = await invoke(env, baseArgs({ payloadId: 'ply_noresource', callId: 'call-lap0-0001' }))
  assert.equal(result.result.error.code, 'missing_resources')
  assert.deepEqual(result.result.error.missingResources, [LAP0_CONTAINER_RESOURCE])
  assert.match(result.result.error.message, /do not include container:pingora-aios-gateway/)
  assert.equal(result.calls.length, 0)

  // taskId resolves the latest active payload (T-778 -> ply_noresource).
  result = await invoke(env, baseArgs({ payloadId: undefined, taskId: 'T-778', callId: 'call-lap0-0002' }))
  assert.equal(result.result.error.code, 'missing_resources')
  assert.match(result.result.error.message, /do not include container:pingora-aios-gateway/)
  assert.equal(result.calls.length, 0)

  // A payloadId naming a superseded row is refused explicitly (addressed by id).
  result = await invoke(env, baseArgs({ payloadId: 'ply_superseded', callId: 'call-lap0-0003' }))
  assert.equal(result.result.error.code, 'missing_resources')
  assert.match(result.result.error.message, /is superseded/)
  assert.equal(result.calls.length, 0)

  // taskId with only a superseded payload selects NO fallback row: the error says
  // "no active Lap 0 record" rather than picking a row that can only be rejected.
  result = await invoke(env, baseArgs({ payloadId: undefined, taskId: 'T-779', callId: 'call-lap0-0004' }))
  assert.equal(result.result.error.code, 'missing_resources')
  assert.match(result.result.error.message, /no active Lap 0 record/)
  assert.match(result.result.error.message, /taskId T-779/)
  assert.doesNotMatch(result.result.error.message, /ply_superseded is superseded/)
  assert.deepEqual(result.result.error.missingResources, [LAP0_CONTAINER_RESOURCE])
  assert.equal(result.calls.length, 0)

  // taskId with no payload at all: same no-active-record error.
  result = await invoke(env, baseArgs({ payloadId: undefined, taskId: 'T-999', callId: 'call-lap0-0005' }))
  assert.equal(result.result.error.code, 'missing_resources')
  assert.match(result.result.error.message, /no active Lap 0 record/)
  assert.equal(result.calls.length, 0)

  // payloadId that does not exist: no active Lap 0 record for that id.
  result = await invoke(env, baseArgs({ payloadId: 'ply_missing', callId: 'call-lap0-0006' }))
  assert.equal(result.result.error.code, 'missing_resources')
  assert.match(result.result.error.message, /no active Lap 0 record/)
  assert.match(result.result.error.message, /payloadId ply_missing/)
  assert.equal(result.calls.length, 0)
  assert.equal(rowCount(env), 0)

  // taskId still prefers an active payload over a newer superseded one: the active
  // payload lacking the token is selected (message names payload contents, not
  // "no active record").
  const insertPayload = env.__db.prepare(
    `INSERT INTO project_payload (id, project_id, goal_id, task_id, title, department, level, payload_json, status, health, health_checks_json, revision, created_by, updated_by, created_at, updated_at)
     VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
  )
  insertPayload.run(
    'ply_active_old', 'proj-race-team', null, 'T-781', 'active old', 'governance', 'feature',
    JSON.stringify({ '0': { resources: ['repo:AI-OS-Governance'] } }), 'posted', 'healthy', '[]', 1, 'test', 'test', AT, AT,
  )
  insertPayload.run(
    'ply_super_new', 'proj-race-team', null, 'T-781', 'superseded new', 'governance', 'feature',
    JSON.stringify({ '0': { resources: ['container:pingora-aios-gateway'] } }), 'superseded', 'healthy', '[]', 2, 'test', 'test',
    '2026-12-24T01:00:00.000Z', '2026-12-24T01:00:00.000Z',
  )
  result = await invoke(env, baseArgs({ payloadId: undefined, taskId: 'T-781', callId: 'call-lap0-0007' }))
  assert.equal(result.result.error.code, 'missing_resources')
  assert.match(result.result.error.message, /ply_active_old phase 0 resources do not include/)
  assert.doesNotMatch(result.result.error.message, /no active Lap 0 record/)
  assert.equal(result.calls.length, 0)
})

// ---------------------------------------------------------------------------
// Capability subset check
// ---------------------------------------------------------------------------
test('requested capabilities must be a subset of the step plugin grant', async () => {
  const env = buildEnv()
  const result = await invoke(env, baseArgs({ capabilities: ['web_search'], callId: 'call-cap-0001' }), () => okResponse(VALID_OUTPUT))
  assert.equal(result.result.error.code, 'invalid_input')
  assert.match(result.result.error.message, /capabilities not granted to step G4: web_search/)
  assert.equal(result.calls.length, 0)
  assert.equal(rowCount(env), 0)
})

test('capability grant accepts both the comma list and a JSON array of strings (tokens trimmed)', async () => {
  const setPlugin = (env, plugin) => env.__db.prepare("UPDATE runbook_steps SET plugin = ? WHERE runbook_id = ? AND key = 'G4'").run(plugin, RUNBOOK)

  // Existing comma-separated format, with whitespace around the tokens.
  let env = buildEnv()
  setPlugin(env, ' list_domains , classify_finding , bash ')
  let result = await invoke(env, baseArgs({ callId: 'call-grant-0001' }), () => okResponse(VALID_OUTPUT))
  assert.equal(result.result.ok, true, JSON.stringify(result.result?.error))
  let structured = JSON.parse(JSON.parse(result.calls[0].init.body).input[0].content[0].text)
  assert.deepEqual(structured.capabilities, ['list_domains', 'classify_finding'])

  // Stored JSON array of strings (the format the old comma split broke on).
  env = buildEnv()
  setPlugin(env, JSON.stringify(['list_domains', 'classify_finding', 'bash']))
  result = await invoke(env, baseArgs({ callId: 'call-grant-0002' }), () => okResponse(VALID_OUTPUT))
  assert.equal(result.result.ok, true, JSON.stringify(result.result?.error))
  structured = JSON.parse(JSON.parse(result.calls[0].init.body).input[0].content[0].text)
  assert.deepEqual(structured.capabilities, ['list_domains', 'classify_finding'])

  // JSON array with whitespace inside the strings: tokens are trimmed.
  env = buildEnv()
  setPlugin(env, '[" list_domains ", " classify_finding ", "bash"]')
  result = await invoke(env, baseArgs({ callId: 'call-grant-0003' }), () => okResponse(VALID_OUTPUT))
  assert.equal(result.result.ok, true, JSON.stringify(result.result?.error))

  // A JSON array grant still denies an ungranted capability.
  env = buildEnv()
  setPlugin(env, JSON.stringify(['list_domains', 'classify_finding', 'bash']))
  result = await invoke(env, baseArgs({ capabilities: ['web_search'], callId: 'call-grant-0004' }), () => okResponse(VALID_OUTPUT))
  assert.equal(result.result.error.code, 'invalid_input')
  assert.match(result.result.error.message, /capabilities not granted to step G4: web_search/)
  assert.equal(result.calls.length, 0)
  assert.equal(rowCount(env), 0)
})

test('malformed or non-string step plugin grants fail closed before fetch', async () => {
  const cases = [
    ['malformed JSON array (truncated)', '["list_domains", '],
    ['malformed JSON array (bad literal)', '["list_domains", nope]'],
    ['JSON array with number', '["list_domains", 42]'],
    ['JSON array with null', '["list_domains", null]'],
    ['JSON array with boolean', '["list_domains", true]'],
    ['JSON array with object', '["list_domains", {"name":"bash"}]'],
    ['JSON array with nested array', '["list_domains", ["bash"]]'],
  ]
  for (const [label, plugin] of cases) {
    // Even when capabilities are requested, the malformed grant is refused.
    let env = buildEnv()
    env.__db.prepare("UPDATE runbook_steps SET plugin = ? WHERE runbook_id = ? AND key = 'G4'").run(plugin, RUNBOOK)
    let result = await invoke(env, baseArgs({ callId: 'call-badgrant-0001' }), () => okResponse(VALID_OUTPUT))
    assert.equal(result.result.ok, false, label)
    assert.equal(result.result.error.code, 'invalid_input', `${label}: ${JSON.stringify(result.result)}`)
    assert.match(result.result.error.message, /plugin grant is unusable/, label)
    assert.equal(result.calls.length, 0, `${label}: must not call the gateway`)
    assert.equal(rowCount(env), 0, `${label}: must not write a receipt`)

    // Fail closed even when the caller requests no capabilities: a malformed
    // stored grant is not silently treated as an empty/valid grant.
    env = buildEnv()
    env.__db.prepare("UPDATE runbook_steps SET plugin = ? WHERE runbook_id = ? AND key = 'G4'").run(plugin, RUNBOOK)
    result = await invoke(env, baseArgs({ capabilities: [], callId: 'call-badgrant-0002' }), () => okResponse(VALID_OUTPUT))
    assert.equal(result.result.ok, false, label)
    assert.equal(result.result.error.code, 'invalid_input', label)
    assert.match(result.result.error.message, /plugin grant is unusable/, label)
    assert.equal(result.calls.length, 0, label)
    assert.equal(rowCount(env), 0, label)
  }

  // An empty JSON array is a valid empty grant: no capabilities are granted.
  let env = buildEnv()
  env.__db.prepare("UPDATE runbook_steps SET plugin = ? WHERE runbook_id = ? AND key = 'G4'").run('[]', RUNBOOK)
  let result = await invoke(env, baseArgs({ callId: 'call-badgrant-0003' }), () => okResponse(VALID_OUTPUT))
  assert.equal(result.result.error.code, 'invalid_input')
  assert.match(result.result.error.message, /capabilities not granted to step G4: list_domains, classify_finding/)
  assert.equal(result.calls.length, 0)

  // Empty plugin stays an empty grant (current behavior): a request with no
  // capabilities is accepted.
  env = buildEnv()
  env.__db.prepare("UPDATE runbook_steps SET plugin = ? WHERE runbook_id = ? AND key = 'G4'").run('', RUNBOOK)
  result = await invoke(env, baseArgs({ capabilities: [], callId: 'call-badgrant-0004' }), () => okResponse(VALID_OUTPUT))
  assert.equal(result.result.ok, true, JSON.stringify(result.result?.error))
})

// ---------------------------------------------------------------------------
// Success path
// ---------------------------------------------------------------------------
test('success: calls the D1 gateway URL with the server token, presence-checks output, records the receipt', async () => {
  const env = buildEnv()
  const args = baseArgs({ callId: 'call-success-0001' })
  const result = await invoke(env, args, () => okResponse(VALID_OUTPUT))

  assert.equal(result.status, 200)
  assert.equal(result.isError, false)
  assert.equal(result.result.ok, true)
  assert.equal(result.result.callId, 'call-success-0001')
  assert.equal(result.result.runbookId, RUNBOOK)
  assert.equal(result.result.stepKey, 'G4')
  assert.equal(result.result.outputSchema, 'research_findings@1')
  assert.deepEqual(result.result.output, VALID_OUTPUT)
  assert.equal(result.result.receipt.endpointKey, 'pingora')
  assert.equal(result.result.receipt.transport, 'streamable-http')
  assert.equal(result.result.receipt.status, 200)
  assert.equal(result.result.receipt.receiptRef, 'container_invocation:call-success-0001')
  assert.ok(Number.isInteger(result.result.receipt.latencyMs) && result.result.receipt.latencyMs >= 0)
  assert.ok(!Number.isNaN(Date.parse(result.result.receipt.at)))
  assert.deepEqual(JSON.parse(result.text), result.result, 'text content equals the structured result')
  assert.equal(JSON.stringify(result.data).includes(GW_TOKEN), false, 'no token in the response')

  // The gateway call: D1 URL, server-held token, no caller credentials, no raw provider request.
  assert.equal(result.calls.length, 1)
  const { url, init } = result.calls[0]
  assert.equal(url, `${GATEWAY_URL}/v1/responses`)
  assert.equal(init.method, 'POST')
  assert.deepEqual(Object.keys(init.headers).sort(), ['accept', 'content-type', 'x-aios-gateway-token'])
  assert.equal(init.headers['x-aios-gateway-token'], GW_TOKEN)
  assert.equal(init.headers.authorization, undefined)
  assert.equal(init.headers.cookie, undefined)
  const sent = JSON.parse(init.body)
  assert.equal(sent.model, MODEL)
  assert.equal(sent.instructions, 'Classify each finding.')
  assert.equal(sent.store, false)
  assert.equal(sent.max_output_tokens, 1200)
  assert.equal(sent.text.format.type, 'json_schema')
  assert.equal(sent.text.format.name, 'research_findings_1')
  assert.deepEqual(sent.text.format.schema.required, ['schema', 'system', 'capturedAt', 'findings'])
  const structured = JSON.parse(sent.input[0].content[0].text)
  assert.deepEqual(structured.input, args.input)
  assert.deepEqual(structured.capabilities, ['list_domains', 'classify_finding'])
  assert.deepEqual(structured.output_schema, { schema: 'research_findings@1', required: ['schema', 'system', 'capturedAt', 'findings'] })
  assert.equal(init.body.includes(GW_TOKEN), false, 'token is only in the header, never in the body')

  // Receipt/idempotency row.
  const recorded = rows(env)
  assert.equal(recorded.length, 1)
  const row = recorded[0]
  assert.equal(row.call_id, 'call-success-0001')
  assert.equal(row.runbook_id, RUNBOOK)
  assert.equal(row.runbook_version, '2026-12')
  assert.equal(row.step_key, 'G4')
  assert.equal(row.payload_id, 'ply_test1')
  assert.match(row.input_digest, /^[0-9a-f]{64}$/)
  assert.equal(row.endpoint_key, 'pingora')
  assert.equal(row.output_schema, 'research_findings@1')
  assert.equal(row.upstream_status, 200)
  assert.ok(Number.isInteger(row.latency_ms) && row.latency_ms >= 0)
  assert.deepEqual(JSON.parse(row.result_json), result.result)
  assert.deepEqual(JSON.parse(row.receipt_json), result.result.receipt)
  assert.equal(row.created_at, row.updated_at)
})

test('success: taskId resolves the active Lap 0 payload and the path of the D1 URL is used', async () => {
  const env = buildEnv()
  env.__db.prepare("UPDATE runbook_endpoints SET url = ? WHERE runbook_id = ? AND key = 'pingora'").run('https://gateway.worker.test/gw/', RUNBOOK)
  const args = baseArgs({ payloadId: undefined, taskId: 'T-777', callId: 'call-task-0001', capabilities: [] })
  const result = await invoke(env, args, () => okResponse(VALID_OUTPUT))
  assert.equal(result.result.ok, true)
  assert.equal(result.calls[0].url, 'https://gateway.worker.test/gw/v1/responses')
  assert.equal(rows(env)[0].payload_id, 'ply_test1')
})

test('success accepts fenced JSON and the output_text helper shape', async () => {
  let env = buildEnv()
  let result = await invoke(env, baseArgs({ callId: 'call-fence-0001' }), () => textResponse('```json\n' + JSON.stringify(VALID_OUTPUT) + '\n```'))
  assert.equal(result.result.ok, true)
  assert.deepEqual(result.result.output, VALID_OUTPUT)

  env = buildEnv()
  const helper = new Response(JSON.stringify({ output_text: JSON.stringify(VALID_OUTPUT) }), { status: 200, headers: { 'content-type': 'application/json' } })
  result = await invoke(env, baseArgs({ callId: 'call-helper-0001' }), () => helper)
  assert.equal(result.result.ok, true)
  assert.deepEqual(result.result.output, VALID_OUTPUT)
})

test('output check is presence/shape-only: no types are sent or checked, and no schema/truth validation is claimed', async () => {
  const env = buildEnv()
  // Every required key is present and non-null, but the values have the "wrong"
  // types. Presence-only validation accepts them (a documented limit, not a type
  // check): downstream consumers must do their own type/contract and truth checks.
  const wrongTyped = { schema: 'research_findings@1', system: 42, capturedAt: { nested: true }, findings: 'not-an-array', extra: 'ignored' }
  const result = await invoke(env, baseArgs({ callId: 'call-shape-0001' }), () => okResponse(wrongTyped))
  assert.equal(result.isError, false)
  assert.equal(result.result.ok, true)
  assert.equal(result.result.outputSchema, 'research_findings@1', 'outputSchema is only the gate schema name')
  assert.deepEqual(result.result.output, wrongTyped)

  // The Responses request's structured-output hint is only a required-key list:
  // each property is an empty schema ({}) with no type, so the model is not
  // type-constrained either.
  const sent = JSON.parse(result.calls[0].init.body)
  assert.deepEqual(sent.text.format.schema.properties, { schema: {}, system: {}, capturedAt: {}, findings: {} })
  assert.deepEqual(sent.text.format.schema.required, ['schema', 'system', 'capturedAt', 'findings'])
  assert.equal(sent.text.format.schema.additionalProperties, true)

  // Presence failures are still rejected: a null required value counts as absent.
  const env2 = buildEnv()
  const withNull = await invoke(env2, baseArgs({ callId: 'call-shape-0002' }), () => textResponse(JSON.stringify({ schema: 'research_findings@1', system: 'x', capturedAt: AT, findings: null })))
  assert.equal(withNull.result.error.code, 'invalid_output')
  assert.match(withNull.result.error.message, /missing required field: findings/)
  assert.equal(rowCount(env2), 0)
})

// ---------------------------------------------------------------------------
// Idempotency
// ---------------------------------------------------------------------------
test('replay: same callId and same input digest returns the recorded result without a second gateway call', async () => {
  const env = buildEnv()
  const args = baseArgs({ callId: 'call-replay-0001' })
  const first = await invoke(env, args, () => okResponse(VALID_OUTPUT))
  assert.equal(first.result.ok, true)
  assert.equal(first.calls.length, 1)

  // The same input with object keys in a different order has the same digest.
  const reordered = { ...args, input: { findings: [], question: 'What does the gateway expose?' } }
  const second = await invoke(env, reordered)
  assert.equal(second.result.ok, true)
  assert.deepEqual(second.result, first.result)
  assert.equal(second.calls.length, 0, 'replay must not call the gateway')
  assert.equal(rowCount(env), 1)
})

test('idempotency conflict: same callId with a different input is refused before any gateway call', async () => {
  const env = buildEnv()
  const args = baseArgs({ callId: 'call-conflict-0001' })
  const first = await invoke(env, args, () => okResponse(VALID_OUTPUT))
  assert.equal(first.result.ok, true)

  const changed = { ...args, input: { question: 'A different question', findings: [] } }
  const second = await invoke(env, changed)
  assert.equal(second.result.ok, false)
  assert.equal(second.result.error.code, 'idempotency_conflict')
  assert.match(second.result.error.message, /different input/)
  assert.equal(second.calls.length, 0)
  assert.equal(rowCount(env), 1)
  assert.deepEqual(JSON.parse(rows(env)[0].result_json), first.result)
})

test('idempotency race: a concurrent commit between lookup and insert is resolved by digest', async () => {
  const insertSql = `INSERT INTO container_invocation (call_id, runbook_id, runbook_version, step_key, payload_id, input_digest, endpoint_key, output_schema, upstream_status, latency_ms, result_json, receipt_json, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`

  // Concurrent *same-digest* commit: another caller recorded the same call while this one was in flight.
  const env = buildEnv()
  const args = baseArgs({ callId: 'call-race-0001' })
  const first = await invoke(env, args, () => okResponse(VALID_OUTPUT))
  assert.equal(first.result.ok, true)
  const saved = rows(env)[0]
  env.__db.prepare('DELETE FROM container_invocation WHERE call_id = ?').run(args.callId)
  const second = await invoke(env, args, () => {
    env.__db.prepare(insertSql).run(
      saved.call_id, saved.runbook_id, saved.runbook_version, saved.step_key, saved.payload_id, saved.input_digest,
      saved.endpoint_key, saved.output_schema, saved.upstream_status, saved.latency_ms, saved.result_json, saved.receipt_json,
      saved.created_at, saved.updated_at,
    )
    return okResponse(VALID_OUTPUT)
  })
  assert.equal(second.result.ok, true)
  assert.deepEqual(second.result, first.result)
  assert.equal(second.calls.length, 1)
  assert.equal(rowCount(env), 1, 'the concurrent winner row is kept; the loser does not overwrite it')

  // Concurrent *different-digest* commit: the callId was committed with another input while in flight.
  const conflictEnv = buildEnv()
  const conflict = await invoke(conflictEnv, baseArgs({ callId: 'call-race-0002' }), () => {
    conflictEnv.__db.prepare(insertSql).run(
      'call-race-0002', RUNBOOK, '2026-12', 'G4', 'ply_test1', 'b'.repeat(64), 'pingora', 'research_findings@1',
      200, 5, JSON.stringify({ ok: true, callId: 'call-race-0002' }), '{}', AT, AT,
    )
    return okResponse(VALID_OUTPUT)
  })
  assert.equal(conflict.result.ok, false)
  assert.equal(conflict.result.error.code, 'idempotency_conflict')
  assert.equal(conflict.calls.length, 1)
  assert.equal(rowCount(conflictEnv), 1)
})

// ---------------------------------------------------------------------------
// Upstream failures — structured, bounded, not recorded
// ---------------------------------------------------------------------------
test('upstream 503 returns upstream_unavailable without the raw body and is not recorded (retry works)', async () => {
  const env = buildEnv()
  const args = baseArgs({ callId: 'call-503-0001' })
  const failed = await invoke(env, args, () => new Response('{"error":"gateway_unavailable","detail":"RAW_UPSTREAM_BODY"}', {
    status: 503,
    headers: { 'content-type': 'application/json' },
  }))
  assert.equal(failed.result.ok, false)
  assert.equal(failed.result.error.code, 'upstream_unavailable')
  assert.match(failed.result.error.message, /HTTP 503/)
  assert.equal(JSON.stringify(failed.data).includes('RAW_UPSTREAM_BODY'), false)
  assert.equal(String(failed.text).includes('RAW_UPSTREAM_BODY'), false)
  assert.equal(JSON.stringify(failed.data).includes(GW_TOKEN), false)
  assert.equal(rowCount(env), 0)

  // Because failures are not recorded, the same callId can be retried after recovery.
  const retry = await invoke(env, args, () => okResponse(VALID_OUTPUT))
  assert.equal(retry.result.ok, true)
  assert.equal(retry.calls.length, 1)
  assert.equal(rowCount(env), 1)
})

test('gateway fetch failure/timeout is generic and leaks no internal host or error text', async () => {
  const env = buildEnv()
  let result = await invoke(env, baseArgs({ callId: 'call-net-0001' }), async () => {
    throw new Error('connect ECONNREFUSED https://internal.secret-host.example')
  })
  assert.equal(result.result.error.code, 'upstream_unavailable')
  assert.equal(result.result.error.message, 'gateway request failed')
  assert.equal(JSON.stringify(result.data).includes('secret-host'), false)
  assert.equal(JSON.stringify(result.data).includes('ECONNREFUSED'), false)

  result = await invoke(env, baseArgs({ callId: 'call-net-0002' }), async () => {
    throw new DOMException('The operation timed out', 'TimeoutError')
  })
  assert.equal(result.result.error.code, 'upstream_unavailable')
  assert.equal(result.result.error.message, 'gateway request timed out')
  assert.equal(rowCount(env), 0)
})

// ---------------------------------------------------------------------------
// Invalid model output — rejected at the MCP boundary, never recorded/leaked
// ---------------------------------------------------------------------------
test('invalid model output returns invalid_output and never echoes raw model text', async () => {
  const env = buildEnv()
  const cases = [
    ['non-JSON text', 'call-out-0001', () => textResponse('TOP_SECRET_MODEL_TEXT not json')],
    ['missing required field', 'call-out-0002', () => textResponse(JSON.stringify({ schema: 'research_findings@1', system: 'x', capturedAt: AT }))],
    ['wrong schema id', 'call-out-0003', () => textResponse(JSON.stringify({ ...VALID_OUTPUT, schema: 'other_schema@1' }))],
    ['array instead of object', 'call-out-0004', () => textResponse(JSON.stringify([1, 2, 3]))],
    ['no output text', 'call-out-0005', () => new Response(JSON.stringify({ id: 'resp_1', output: [] }), { status: 200, headers: { 'content-type': 'application/json' } })],
    ['non-JSON gateway body', 'call-out-0006', () => new Response('<html>RAW_BAD_GATEWAY_PAGE</html>', { status: 200, headers: { 'content-type': 'text/html' } })],
  ]
  for (const [label, callId, respond] of cases) {
    const result = await invoke(env, baseArgs({ callId }), respond)
    assert.equal(result.result.ok, false, label)
    assert.equal(result.result.error.code, 'invalid_output', `${label}: ${result.result.error?.message}`)
    const text = JSON.stringify(result.data)
    assert.equal(text.includes('TOP_SECRET_MODEL_TEXT'), false, label)
    assert.equal(text.includes('RAW_BAD_GATEWAY_PAGE'), false, label)
    assert.equal(text.includes('other_schema@1'), false, label)
    assert.equal(result.calls.length, 1, label)
  }
  assert.equal(rowCount(env), 0, 'no invalid output may be recorded as a success')

  const missing = await invoke(env, baseArgs({ callId: 'call-out-0007' }), () => textResponse(JSON.stringify({ schema: 'research_findings@1', system: 'x', capturedAt: AT })))
  assert.match(missing.result.error.message, /missing required field: findings/)
})

// ---------------------------------------------------------------------------
// Migration 0049 (branch-only proposal; never applied to live D1)
// ---------------------------------------------------------------------------
test('migration 0049 defines the container_invocation receipt/idempotency table with PK and JSON checks', () => {
  const db = new DatabaseSync(':memory:')
  const sql = readFileSync(new URL('0049_container_invocation.sql', MIG), 'utf8')
  db.exec(sql)
  db.exec(sql) // CREATE ... IF NOT EXISTS is idempotent
  const columns = db.prepare('PRAGMA table_info(container_invocation)').all().map((column) => column.name)
  assert.deepEqual(columns, [
    'call_id', 'runbook_id', 'runbook_version', 'step_key', 'payload_id', 'input_digest',
    'endpoint_key', 'output_schema', 'upstream_status', 'latency_ms',
    'result_json', 'receipt_json', 'created_at', 'updated_at',
  ])
  const insert = db.prepare(
    `INSERT INTO container_invocation (call_id, runbook_id, runbook_version, step_key, payload_id, input_digest, endpoint_key, output_schema, upstream_status, latency_ms, result_json, receipt_json, created_at, updated_at)
     VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
  )
  // Column order: call_id, runbook_id, runbook_version, step_key, payload_id, input_digest,
  // endpoint_key, output_schema, upstream_status, latency_ms, result_json, receipt_json, created_at, updated_at
  const valid = ['call-mig-0001', RUNBOOK, '2026-12', 'G4', 'ply_test1', 'a'.repeat(64), 'pingora', 'research_findings@1', 200, 10, '{"ok":true}', '{"receiptRef":"x"}', AT, AT]
  insert.run(...valid)
  assert.throws(() => insert.run(...valid), /constraint/i, 'call_id is the primary key')
  assert.throws(
    () => insert.run(...['call-mig-0003', ...valid.slice(1, 10), 'not json', valid[11], valid[12], valid[13]]),
    /constraint/i,
    'result_json must be valid JSON',
  )
  assert.throws(
    () => insert.run(...['call-mig-0004', ...valid.slice(1, 5), 'short', ...valid.slice(6)]),
    /constraint/i,
    'input_digest must be 64 chars',
  )
  assert.throws(
    () => insert.run(...['call-mig-0005', ...valid.slice(1, 9), -1, ...valid.slice(10)]),
    /constraint/i,
    'latency_ms must be non-negative',
  )
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM container_invocation').get().n, 1)
})

// ---------------------------------------------------------------------------
// Direct handler: unexpected handler errors are caught, not thrown to Worker 500
// ---------------------------------------------------------------------------
test('missing receipt table (migration 0049 not applied) returns a clear internal_error before fetch', async () => {
  const env = buildEnv({ failOn: /container_invocation/ })
  const result = await invoke(env, baseArgs({ callId: 'call-notable-0001' }), () => okResponse(VALID_OUTPUT))
  assert.equal(result.result.ok, false)
  assert.equal(result.result.error.code, 'internal_error')
  assert.match(result.result.error.message, /migration 0049/)
  assert.equal(result.calls.length, 0)
  assert.equal(JSON.stringify(result.data).includes('simulated failure'), false)
})

test('handler catches unexpected internal errors and returns a generic internal_error', async () => {
  const env = buildEnv()
  // Simulate a datastore failure after validation: reads for the runbook fail.
  env.FINDINGS_DB.setFail(true)
  const result = await handleContainerInvokeTool(env, 'container_invoke', baseArgs({ callId: 'call-internal-0001' }), {
    hostAuthorized: true,
    fetchImpl: () => { throw new Error('must not fetch') },
  })
  assert.equal(result.ok, false)
  assert.equal(result.error.code, 'internal_error')
  assert.equal(result.error.message, 'container_invoke failed unexpectedly')
  assert.equal(JSON.stringify(result).includes('D1 must not be touched'), false)
})
