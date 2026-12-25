import test from 'node:test'
import assert from 'node:assert/strict'
import worker from '../src/index.mjs'
import { MCP_TOOLS, MCP_TOOL_GROUPS } from '../src/tool-catalog.mjs'
import {
  READ_TOOLS, WRITE_TOOLS, toolAccess, isKnownTool,
  filterToolsForScopes, scopeAllowsTool, writeScopeRefusal,
} from '../src/tool-scopes.mjs'
import {
  grantableScopes, normalizeRequestedScopes, describeScopeDecision,
  authorizationServerOptions, SCOPES_SUPPORTED,
} from '../../mcp-auth/src/config.mjs'
import { renderConsentPage, escapeHtml } from '../../mcp-auth/src/consent.mjs'
import { createMemoryKV } from './support/memory-kv.mjs'
import { OAuthAuthorizationServer } from '@cloudflare/workers-oauth-provider'

const FINDINGS = 'findings-test-token'
const HOST = 'host-test-token'
const READ_TOKEN = 'oauth-read-token'
const WRITE_TOKEN = 'oauth-write-token'
const RESOURCE = 'https://worker.test/mcp'
const AUTH_SERVER_URL = 'https://auth.test'

const VALIDATIONS = {
  [READ_TOKEN]: { props: { userId: 'advisor-user', scopes: ['mcp:read'] }, audience: RESOURCE, scope: ['mcp:read'], userId: 'advisor-user', clientId: 'advisor-client' },
  [WRITE_TOKEN]: { props: { userId: 'host-user', scopes: ['mcp:read', 'mcp:write'] }, audience: RESOURCE, scope: ['mcp:read', 'mcp:write'], userId: 'host-user', clientId: 'host-client' },
}

function oauthEnv() {
  return {
    FINDINGS_TOKEN: FINDINGS,
    HOST_TOKEN: HOST,
    MCP_SERVER_URL: RESOURCE,
    AUTH_SERVER_URL,
    AUTH_SERVER: {
      async validateToken(resource, token) {
        const found = VALIDATIONS[token]
        if (!found || found.audience !== resource) return null
        return found
      },
    },
  }
}

function ctx() {
  return { waitUntil() {}, passThroughOnException() {} }
}

async function mcp(env, body, { token = READ_TOKEN, host = null } = {}) {
  const headers = { 'content-type': 'application/json' }
  if (token) headers.authorization = `Bearer ${token}`
  if (host) headers['x-host-token'] = host
  const res = await worker.fetch(new Request(RESOURCE, { method: 'POST', headers, body: JSON.stringify(body) }), env, ctx())
  const text = await res.text()
  let data = null
  try { data = JSON.parse(text) } catch { /* empty / non-JSON */ }
  return { res, status: res.status, data, text }
}

// ---------------------------------------------------------------------------
// Tool catalogue / scope classification
// ---------------------------------------------------------------------------
test('MCP tool catalogue: 96 unique tools, every name classified read or write', () => {
  assert.equal(MCP_TOOLS.length, 96)
  const names = MCP_TOOLS.map((tool) => tool.name)
  assert.equal(new Set(names).size, names.length, 'tools/list must not contain duplicate names')
  for (const tool of MCP_TOOLS) {
    assert.ok(isKnownTool(tool.name), `${tool.name} must be classified in tool-scopes.mjs`)
    assert.ok(['read', 'write'].includes(toolAccess(tool.name)))
  }
  assert.equal(READ_TOOLS.length, 58)
  assert.equal(WRITE_TOOLS.length, 38)
  assert.equal(READ_TOOLS.length + WRITE_TOOLS.length, MCP_TOOLS.length)
  assert.equal(new Set([...READ_TOOLS, ...WRITE_TOOLS]).size, 96)
  for (const name of READ_TOOLS) assert.equal(toolAccess(name), 'read', name)
  for (const name of WRITE_TOOLS) assert.equal(toolAccess(name), 'write', name)
  // Every group contributes tools to the merged catalogue and no group is empty.
  for (const [group, tools] of Object.entries(MCP_TOOL_GROUPS)) {
    assert.ok(tools.length > 0, group)
    for (const tool of tools) assert.ok(names.includes(tool.name), `${group}:${tool.name}`)
  }
  // Representative classification by actual handler behavior, not description.
  for (const name of ['add_finding', 'update_finding', 'delete_finding', 'classify_finding', 'import_findings', 'post_company_message', 'planning_assignment_claim', 'planning_artifact_submit', 'memory_request_create', 'project_intake', 'payload_post', 'payload_healthcheck', 'registry_register', 'container_invoke']) {
    assert.equal(toolAccess(name), 'write', name)
  }
  for (const name of ['list_findings', 'get_finding', 'finding_stats', 'list_domains', 'profile_get', 'bi_search', 'project_dashboard', 'harness_profile_get', 'payload_get']) {
    assert.equal(toolAccess(name), 'read', name)
  }
  // Fail closed: an unknown tool name is treated as write.
  assert.equal(toolAccess('not_a_real_tool'), 'write')
})

test('scope filter: mcp:read lists read tools only; unknown tools fail closed', () => {
  const legacy = filterToolsForScopes(MCP_TOOLS, null)
  assert.equal(legacy.length, 96)
  const readOnly = filterToolsForScopes(MCP_TOOLS, ['mcp:read'])
  assert.equal(readOnly.length, 58)
  assert.ok(readOnly.every((tool) => toolAccess(tool.name) === 'read'))
  assert.equal(readOnly.some((tool) => WRITE_TOOLS.includes(tool.name)), false)
  const withWrite = filterToolsForScopes(MCP_TOOLS, ['mcp:read', 'mcp:write'])
  assert.equal(withWrite.length, 96)
  for (const name of WRITE_TOOLS) {
    assert.equal(scopeAllowsTool(name, ['mcp:read']), false, name)
    assert.equal(scopeAllowsTool(name, ['mcp:read', 'mcp:write']), true, name)
  }
  assert.equal(scopeAllowsTool('list_findings', ['mcp:read']), true)
  assert.equal(scopeAllowsTool('not_a_real_tool', ['mcp:read']), false)
  const refusal = writeScopeRefusal('add_finding', ['mcp:read'])
  assert.equal(refusal.ok, false)
  assert.equal(refusal.error, 'insufficient_scope')
  assert.equal(refusal.requiredScope, 'mcp:write')
  assert.match(refusal.errors[0], /insufficient_scope/)
})

// ---------------------------------------------------------------------------
// Findings Worker as OAuth resource server
// ---------------------------------------------------------------------------
test('PRM metadata advertises the auth server; unauthenticated /mcp is 401 with WWW-Authenticate', async () => {
  const env = oauthEnv()
  const prm = await worker.fetch(new Request('https://worker.test/.well-known/oauth-protected-resource/mcp'), env, ctx())
  assert.equal(prm.status, 200)
  const metadata = await prm.json()
  assert.equal(metadata.resource, RESOURCE)
  assert.deepEqual(metadata.authorization_servers, [AUTH_SERVER_URL])
  assert.deepEqual(metadata.scopes_supported, ['mcp:read'])
  assert.deepEqual(metadata.bearer_methods_supported, ['header'])

  // Compatibility alias: the bare RFC 9728 well-known path serves the same document.
  const bare = await worker.fetch(new Request('https://worker.test/.well-known/oauth-protected-resource'), env, ctx())
  assert.equal(bare.status, 200)
  assert.deepEqual(await bare.json(), metadata)

  const noAuth = await mcp(env, { jsonrpc: '2.0', id: 1, method: 'tools/list' }, { token: null })
  assert.equal(noAuth.status, 401)
  const challenge = noAuth.res.headers.get('www-authenticate')
  assert.match(challenge, /^Bearer /)
  assert.match(challenge, /resource_metadata="https:\/\/worker\.test\/\.well-known\/oauth-protected-resource\/mcp"/)
  assert.match(challenge, /scope="mcp:read"/)

  const bad = await mcp(env, { jsonrpc: '2.0', id: 1, method: 'tools/list' }, { token: 'not-a-valid-token' })
  assert.equal(bad.status, 401)
  assert.match(bad.res.headers.get('www-authenticate'), /error="invalid_token"/)
})

test('OAuth mcp:read token: tools/list hides every write tool; write calls are refused with a scope error', async () => {
  const env = oauthEnv()
  const list = await mcp(env, { jsonrpc: '2.0', id: 1, method: 'tools/list' })
  assert.equal(list.status, 200)
  const tools = list.data.result.tools
  assert.equal(tools.length, 58)
  assert.equal(tools.some((tool) => WRITE_TOOLS.includes(tool.name)), false)
  assert.ok(tools.some((tool) => tool.name === 'list_findings'))
  assert.ok(tools.every((tool) => READ_TOOLS.includes(tool.name)))

  // Read tool works with the read token (list_domains needs no DB).
  const domains = await mcp(env, { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'list_domains', arguments: {} } })
  assert.equal(domains.status, 200)
  assert.equal(domains.data.result.isError, false)
  assert.ok(Array.isArray(domains.data.result.structuredContent.domains))

  // Every write tool is refused before any handler runs.
  for (const name of WRITE_TOOLS) {
    const refused = await mcp(env, { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name, arguments: {} } })
    assert.equal(refused.status, 200, name)
    assert.equal(refused.data.result.isError, true, name)
    const sc = refused.data.result.structuredContent
    assert.equal(sc.ok, false, name)
    assert.equal(sc.error, 'insufficient_scope', name)
    assert.equal(sc.requiredScope, 'mcp:write', name)
    assert.equal(sc.tool, name, name)
    assert.match(refused.data.result.content[0].text, /insufficient_scope/, name)
  }
})

test('OAuth token with mcp:write (host-allowlisted client) lists and may call the full catalogue', async () => {
  const env = oauthEnv()
  const list = await mcp(env, { jsonrpc: '2.0', id: 1, method: 'tools/list' }, { token: WRITE_TOKEN })
  assert.equal(list.data.result.tools.length, 96)
  assert.ok(list.data.result.tools.some((tool) => tool.name === 'add_finding'))
  // A read call still works.
  const call = await mcp(env, { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'list_domains', arguments: {} } }, { token: WRITE_TOKEN })
  assert.equal(call.data.result.isError, false)
})

test('legacy FINDINGS_TOKEN path is unchanged: full tools/list and Host MCP path keep working', async () => {
  const env = oauthEnv()
  const list = await mcp(env, { jsonrpc: '2.0', id: 1, method: 'tools/list' }, { token: FINDINGS, host: HOST })
  assert.equal(list.status, 200)
  assert.equal(list.data.result.tools.length, 96)
  assert.ok(list.data.result.tools.some((tool) => tool.name === 'add_finding'))
  assert.ok(list.data.result.tools.some((tool) => tool.name === 'role_create'))

  const read = await mcp(env, { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'list_domains', arguments: {} } }, { token: FINDINGS })
  assert.equal(read.data.result.isError, false)

  // A Host-only tool still refuses a shared bearer without x-host-token (existing gate).
  const hostOnly = await mcp(env, { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'role_create', arguments: {} } }, { token: FINDINGS })
  assert.equal(hostOnly.data.result.isError, true)
  assert.match(JSON.stringify(hostOnly.data.result.structuredContent), /Host-only/)
})

test('container_invoke host gate: OAuth mcp:read is scope-refused; OAuth mcp:write is still host_only; only the legacy Host path can call it', async () => {
  const env = oauthEnv()
  const args = { runbookId: 'rb/test-lap', stepKey: 'G4', callId: 'call-oauth-host-0001', payloadId: 'ply_oauth1', input: {} }

  // mcp:read cannot list or call container_invoke (write tool).
  const readList = await mcp(env, { jsonrpc: '2.0', id: 1, method: 'tools/list' }, { token: READ_TOKEN })
  assert.equal(readList.data.result.tools.some((tool) => tool.name === 'container_invoke'), false)
  const readCall = await mcp(env, { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'container_invoke', arguments: args } }, { token: READ_TOKEN })
  assert.equal(readCall.data.result.isError, true)
  assert.equal(readCall.data.result.structuredContent.error, 'insufficient_scope')
  assert.equal(readCall.data.result.structuredContent.requiredScope, 'mcp:write')

  // mcp:write lists it, but OAuth tokens never get hostAuthorized — even with x-host-token.
  const writeList = await mcp(env, { jsonrpc: '2.0', id: 3, method: 'tools/list' }, { token: WRITE_TOKEN })
  assert.ok(writeList.data.result.tools.some((tool) => tool.name === 'container_invoke'))
  for (const host of [null, HOST]) {
    const call = await mcp(env, { jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'container_invoke', arguments: args } }, { token: WRITE_TOKEN, host })
    assert.equal(call.data.result.isError, true)
    assert.equal(call.data.result.structuredContent.ok, false)
    assert.equal(call.data.result.structuredContent.error.code, 'host_only')
  }

  // The legacy shared bearer without x-host-token is refused before any D1 read (oauthEnv has no DB).
  const legacyNoHost = await mcp(env, { jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: 'container_invoke', arguments: args } }, { token: FINDINGS })
  assert.equal(legacyNoHost.data.result.isError, true)
  assert.equal(legacyNoHost.data.result.structuredContent.error.code, 'host_only')
})

// ---------------------------------------------------------------------------
// Authorization-server scope policy + consent page
// ---------------------------------------------------------------------------
test('scope policy: mcp:write is Host-only and never granted to an ordinary/advisor client', () => {
  assert.deepEqual(SCOPES_SUPPORTED, ['mcp:read', 'mcp:write', 'offline_access'])
  assert.deepEqual(normalizeRequestedScopes([]), ['mcp:read'])
  assert.deepEqual(normalizeRequestedScopes(['mcp:read', 'mcp:read']), ['mcp:read'])
  assert.deepEqual(grantableScopes({}, 'advisor', ['mcp:read']), ['mcp:read'])
  assert.deepEqual(grantableScopes({}, 'advisor', ['mcp:read', 'mcp:write']), ['mcp:read'])
  assert.deepEqual(grantableScopes({}, 'advisor', ['mcp:write']), [])
  assert.deepEqual(grantableScopes({}, 'advisor', ['mcp:read', 'offline_access']), ['mcp:read', 'offline_access'])
  assert.deepEqual(grantableScopes({ HOST_CLIENT_IDS: 'host-client, other' }, 'host-client', ['mcp:read', 'mcp:write']), ['mcp:read', 'mcp:write'])
  assert.deepEqual(grantableScopes({ HOST_CLIENT_IDS: 'host-client' }, 'advisor', ['mcp:read', 'mcp:write']), ['mcp:read'])
  const decision = describeScopeDecision({}, 'advisor', ['mcp:read', 'mcp:write'])
  assert.deepEqual(decision.map((item) => [item.scope, item.granted]), [['mcp:read', true], ['mcp:write', false]])
  assert.match(decision[1].reason, /host-only/)
})

test('consent page shows client name, requested scopes and destination hostname; escapes client-supplied text', () => {
  const details = {
    clientId: 'https://client.example/meta.json',
    clientName: 'Advisor <script>alert(1)</script>',
    clientDomain: 'client.example',
    redirectUri: 'http://localhost:1234/cb',
    redirectHost: 'localhost',
    redirectIsLoopback: true,
    scope: ['mcp:read', 'mcp:write'],
  }
  const html = renderConsentPage({
    details,
    requestedScopes: ['mcp:read', 'mcp:write'],
    grantedScopes: ['mcp:read'],
    handle: 'handle-<&>',
  })
  assert.match(html, /Advisor &#60;script&#62;alert\(1\)&#60;\/script&#62;/)
  assert.equal(html.includes('<script>alert(1)</script>'), false)
  assert.ok(html.includes('mcp:read'))
  assert.ok(html.includes('mcp:write'))
  assert.ok(html.includes('localhost'))
  assert.ok(html.includes('client.example'))
  assert.ok(html.includes('This sends access to an app on your computer'))
  assert.ok(html.includes('Allow'))
  assert.ok(html.includes('Deny'))
  assert.ok(html.includes('Not granted (Host-only scope'))
  assert.ok(html.includes('name="handle" value="handle-&#60;&#38;&#62;"'))
  assert.equal(escapeHtml('<&>"\''), '&#60;&#38;&#62;&#34;&#39;')
})

// ---------------------------------------------------------------------------
// Real provider: authorization-server metadata + DCR (the mcp-auth Worker
// wraps these in src/index.mjs; the full consent flow is tested in mcp-auth)
// ---------------------------------------------------------------------------
test('authorization server metadata advertises endpoints, scopes and CIMD; DCR registers a public client', async () => {
  const kv = createMemoryKV()
  const env = { ISSUER: 'https://auth.test', MCP_SERVER_URL: RESOURCE, OAUTH_KV: kv }
  const server = new OAuthAuthorizationServer(authorizationServerOptions(env))

  const metaRes = await server.fetch(new Request('https://auth.test/.well-known/oauth-authorization-server'), env, ctx())
  assert.equal(metaRes.status, 200)
  const meta = await metaRes.json()
  assert.equal(meta.issuer, 'https://auth.test')
  assert.equal(meta.authorization_endpoint, 'https://auth.test/authorize')
  assert.equal(meta.token_endpoint, 'https://auth.test/oauth/token')
  assert.equal(meta.registration_endpoint, 'https://auth.test/oauth/register')
  assert.deepEqual([...meta.scopes_supported].sort(), ['mcp:read', 'mcp:write', 'offline_access'].sort())
  assert.equal(meta.client_id_metadata_document_supported, true)
  assert.ok(meta.response_types_supported.includes('code'))
  assert.ok(meta.code_challenge_methods_supported.includes('S256'))

  const regRes = await server.fetch(new Request('https://auth.test/oauth/register', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      client_name: 'Advisor Test Client',
      redirect_uris: ['https://client.example/callback'],
      token_endpoint_auth_method: 'none',
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
    }),
  }), env, ctx())
  assert.ok([200, 201].includes(regRes.status), `DCR status ${regRes.status}`)
  const client = await regRes.json()
  assert.equal(typeof client.client_id, 'string')
  assert.ok(client.client_id.length > 0)
  assert.deepEqual(client.redirect_uris, ['https://client.example/callback'])
})

test('app_registry write tools are Host-only: OAuth mcp:read is scope-refused; OAuth mcp:write and legacy-without-host are refused host_only before D1', async () => {
  // oauthEnv() has no FINDINGS_DB binding: any D1 access would throw, so these refusals must happen before D1.
  const env = oauthEnv()
  const writeArgs = { slug: 'oauth-app', name: 'OAuth App', runtime: 'external', url: 'https://example.test/oauth' }

  // mcp:read cannot list or call the app_registry write tools; the read tools stay visible.
  const readList = await mcp(env, { jsonrpc: '2.0', id: 1, method: 'tools/list' }, { token: READ_TOKEN })
  assert.equal(readList.data.result.tools.some((tool) => tool.name === 'app_registry_register'), false)
  assert.equal(readList.data.result.tools.some((tool) => tool.name === 'app_registry_update'), false)
  assert.equal(readList.data.result.tools.some((tool) => tool.name === 'app_registry_list'), true)
  assert.equal(readList.data.result.tools.some((tool) => tool.name === 'app_registry_get'), true)
  for (const name of ['app_registry_register', 'app_registry_update']) {
    const readCall = await mcp(env, { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name, arguments: writeArgs } }, { token: READ_TOKEN })
    assert.equal(readCall.data.result.isError, true, name)
    assert.equal(readCall.data.result.structuredContent.error, 'insufficient_scope', name)
    assert.equal(readCall.data.result.structuredContent.requiredScope, 'mcp:write', name)
  }

  // OAuth mcp:write can list them, but OAuth tokens never get hostAuthorized — host_only even with x-host-token.
  const writeList = await mcp(env, { jsonrpc: '2.0', id: 3, method: 'tools/list' }, { token: WRITE_TOKEN })
  assert.ok(writeList.data.result.tools.some((tool) => tool.name === 'app_registry_register'))
  assert.ok(writeList.data.result.tools.some((tool) => tool.name === 'app_registry_update'))
  for (const host of [null, HOST]) {
    const call = await mcp(env, { jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'app_registry_register', arguments: writeArgs } }, { token: WRITE_TOKEN, host })
    assert.equal(call.data.result.isError, true)
    assert.equal(call.data.result.structuredContent.ok, false)
    assert.equal(call.data.result.structuredContent.error, 'host_only')
  }

  // Legacy shared bearer without a valid x-host-token is refused host_only before any D1 read or write.
  for (const host of [null, 'wrong-host']) {
    const legacy = await mcp(env, { jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: 'app_registry_register', arguments: writeArgs } }, { token: FINDINGS, host })
    assert.equal(legacy.data.result.isError, true)
    assert.equal(legacy.data.result.structuredContent.error, 'host_only')
  }
  const legacyUpdate = await mcp(env, { jsonrpc: '2.0', id: 6, method: 'tools/call', params: { name: 'app_registry_update', arguments: { id: 'app_00000000-0000-0000-0000-000000000000', expectedRevision: 1, name: 'X' } } }, { token: FINDINGS, host: null })
  assert.equal(legacyUpdate.data.result.isError, true)
  assert.equal(legacyUpdate.data.result.structuredContent.error, 'host_only')

  // Read-side argument validation also precedes D1: a bad app_registry_get returns validation_failed with no DB binding.
  const badGet = await mcp(env, { jsonrpc: '2.0', id: 7, method: 'tools/call', params: { name: 'app_registry_get', arguments: {} } }, { token: READ_TOKEN })
  assert.equal(badGet.data.result.isError, true)
  assert.equal(badGet.data.result.structuredContent.error, 'validation_failed')
})
