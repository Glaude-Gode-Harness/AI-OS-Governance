import test from 'node:test'
import assert from 'node:assert/strict'
import { randomBytes, createHash } from 'node:crypto'
import RaceTeamMcpAuth from '../src/index.mjs'
import { createMemoryKV } from '../../findings/tests/support/memory-kv.mjs'

const ISSUER = 'https://auth.test'
const RESOURCE = 'https://mcp.test/mcp'
const REDIRECT_URI = 'https://client.example/callback'

function makeServer(envOverrides = {}) {
  const env = {
    ISSUER,
    MCP_SERVER_URL: RESOURCE,
    OAUTH_KV: createMemoryKV(),
    ...envOverrides,
  }
  const ctx = { waitUntil() {}, passThroughOnException() {} }
  return { env, ctx, server: new RaceTeamMcpAuth(ctx, env) }
}

function request(server, path, init) {
  return server.fetch(new Request(`${ISSUER}${path}`, init))
}

async function registerClient(server, overrides = {}) {
  const res = await request(server, '/oauth/register', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      client_name: 'Advisor Test Client',
      redirect_uris: [REDIRECT_URI],
      token_endpoint_auth_method: 'none',
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
      ...overrides,
    }),
  })
  const body = await res.json()
  assert.ok([200, 201].includes(res.status), `DCR failed: ${res.status} ${JSON.stringify(body)}`)
  assert.equal(typeof body.client_id, 'string')
  return body
}

function pkce() {
  const verifier = randomBytes(32).toString('base64url')
  const challenge = createHash('sha256').update(verifier).digest('base64url')
  return { verifier, challenge }
}

function authorizeUrl(clientId, challenge, { scope = 'mcp:read', state = 'state-123' } = {}) {
  const url = new URL(`${ISSUER}/authorize`)
  url.searchParams.set('response_type', 'code')
  url.searchParams.set('client_id', clientId)
  url.searchParams.set('redirect_uri', REDIRECT_URI)
  url.searchParams.set('scope', scope)
  url.searchParams.set('state', state)
  url.searchParams.set('code_challenge', challenge)
  url.searchParams.set('code_challenge_method', 'S256')
  url.searchParams.set('resource', RESOURCE)
  return url
}

function cookieHeader(res) {
  const cookies = typeof res.headers.getSetCookie === 'function'
    ? res.headers.getSetCookie()
    : [res.headers.get('set-cookie')].filter(Boolean)
  return cookies.map((value) => value.split(';')[0]).join('; ')
}

function handleFrom(html) {
  const match = html.match(/name="handle" value="([^"]+)"/)
  assert.ok(match, 'consent page must carry a one-time handle')
  return match[1]
}

async function consentGet(server, client, challenge, options) {
  const res = await server.fetch(new Request(authorizeUrl(client.client_id, challenge, options)))
  const html = await res.text()
  return { res, html }
}

async function consentPost(server, res, html, decision) {
  return request(server, '/authorize', {
    method: 'POST',
    headers: {
      'content-type': 'application/x-www-form-urlencoded',
      cookie: cookieHeader(res),
    },
    body: new URLSearchParams({ handle: handleFrom(html), decision }).toString(),
  })
}

async function exchangeCode(server, client, code, verifier) {
  return request(server, '/oauth/token', {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'authorization_code',
      code,
      redirect_uri: REDIRECT_URI,
      client_id: client.client_id,
      code_verifier: verifier,
      resource: RESOURCE,
    }).toString(),
  })
}

function grantKeys(kv) {
  return kv.keys().filter((key) => key.startsWith('grant:') || key.startsWith('token:'))
}

test('auth server metadata, root index and health expose the issuer and endpoints (no secrets)', async () => {
  const { server, env } = makeServer()
  const metaRes = await request(server, '/.well-known/oauth-authorization-server')
  assert.equal(metaRes.status, 200)
  const meta = await metaRes.json()
  assert.equal(meta.issuer, ISSUER)
  assert.equal(meta.authorization_endpoint, `${ISSUER}/authorize`)
  assert.equal(meta.token_endpoint, `${ISSUER}/oauth/token`)
  assert.equal(meta.registration_endpoint, `${ISSUER}/oauth/register`)
  assert.equal(meta.client_id_metadata_document_supported, true)
  assert.deepEqual([...meta.scopes_supported].sort(), ['mcp:read', 'mcp:write', 'offline_access'].sort())
  assert.ok(meta.response_types_supported.includes('code'))
  assert.ok(meta.code_challenge_methods_supported.includes('S256'))

  const root = await (await request(server, '/')).json()
  assert.equal(root.service, 'race-team-mcp-auth')
  assert.equal(root.issuer, ISSUER)
  assert.equal(root.resource, RESOURCE)
  const health = await request(server, '/health')
  assert.equal(health.status, 200)
  assert.deepEqual(await health.json(), { ok: true, service: 'race-team-mcp-auth', issuer: ISSUER, resource: RESOURCE })
})

test('consent is required: GET renders the page and writes no grant; Allow completes, token works; Deny writes no grant', async () => {
  const { server, env } = makeServer()
  const client = await registerClient(server)
  const { verifier, challenge } = pkce()
  const { res, html } = await consentGet(server, client, challenge, { scope: 'mcp:read' })
  assert.equal(res.status, 200)
  assert.match(res.headers.get('content-type'), /text\/html/)
  assert.ok(html.includes('Advisor Test Client'))
  assert.ok(html.includes('mcp:read'))
  assert.ok(html.includes('client.example'))
  assert.ok(html.includes('Allow'))
  assert.ok(html.includes('Deny'))
  assert.ok(html.includes('name="handle"'))
  assert.equal(res.headers.get('cache-control'), 'no-store')
  assert.match(res.headers.get('content-security-policy'), /frame-ancestors 'none'/)
  // A GET never mints a grant or token.
  assert.deepEqual(grantKeys(env.OAUTH_KV), [])
  assert.equal(env.OAUTH_KV.keys().some((key) => key.startsWith('grant:')), false)

  // Wrong decision path first: a fresh consent, then Deny writes nothing.
  const denied = await consentGet(server, client, challenge, { scope: 'mcp:read', state: 'deny-state' })
  const denyRes = await consentPost(server, denied.res, denied.html, 'deny')
  assert.equal(denyRes.status, 302)
  const denyLoc = new URL(denyRes.headers.get('location'))
  assert.equal(denyLoc.searchParams.get('error'), 'access_denied')
  assert.equal(denyLoc.searchParams.get('state'), 'deny-state')
  assert.deepEqual(grantKeys(env.OAUTH_KV), [])

  // Approve completes the authorization and redirects with code + state + iss.
  const approved = await consentGet(server, client, challenge, { scope: 'mcp:read', state: 'ok-state' })
  const approveRes = await consentPost(server, approved.res, approved.html, 'approve')
  assert.equal(approveRes.status, 302)
  const location = new URL(approveRes.headers.get('location'))
  assert.equal(`${location.origin}${location.pathname}`, REDIRECT_URI)
  assert.equal(location.searchParams.get('state'), 'ok-state')
  assert.equal(location.searchParams.get('iss'), ISSUER)
  const code = location.searchParams.get('code')
  assert.equal(typeof code, 'string')
  assert.ok(code.length > 0)

  const tokenRes = await exchangeCode(server, client, code, verifier)
  assert.equal(tokenRes.status, 200, await tokenRes.clone().text())
  const tokens = await tokenRes.json()
  assert.equal(String(tokens.token_type).toLowerCase(), 'bearer')
  assert.equal(typeof tokens.access_token, 'string')
  assert.equal(tokens.scope, 'mcp:read')

  const validated = await server.validateToken(RESOURCE, tokens.access_token)
  assert.ok(validated, 'a freshly issued token must validate')
  assert.deepEqual(validated.scope, ['mcp:read'])
  assert.equal(validated.audience, RESOURCE)
  assert.equal(validated.clientId, client.client_id)
  assert.equal(validated.userId, 'consenting-human')
  assert.equal(await server.validateToken(RESOURCE, 'not-a-real-token'), null)
  assert.equal(await server.validateToken('https://other.test/mcp', tokens.access_token).catch(() => null), null)
})

test('advisor request for mcp:read + mcp:write is granted mcp:read only (never mcp:write)', async () => {
  const { server, env } = makeServer()
  const client = await registerClient(server)
  const { verifier, challenge } = pkce()
  const { res, html } = await consentGet(server, client, challenge, { scope: 'mcp:read mcp:write' })
  assert.equal(res.status, 200)
  assert.ok(html.includes('mcp:read'))
  assert.ok(html.includes('mcp:write'))
  assert.ok(html.includes('Not granted (Host-only scope'))
  const approveRes = await consentPost(server, res, html, 'approve')
  assert.equal(approveRes.status, 302)
  const code = new URL(approveRes.headers.get('location')).searchParams.get('code')
  const tokens = await (await exchangeCode(server, client, code, verifier)).json()
  assert.equal(tokens.scope, 'mcp:read')
  const validated = await server.validateToken(RESOURCE, tokens.access_token)
  assert.deepEqual(validated.scope, ['mcp:read'])
  assert.equal(validated.scope.includes('mcp:write'), false)
})

test('a request for only mcp:write from a non-Host client is refused before consent; no grant is written', async () => {
  const { server, env } = makeServer()
  const client = await registerClient(server)
  const { challenge } = pkce()
  const { res, html } = await consentGet(server, client, challenge, { scope: 'mcp:write' })
  assert.equal(res.status, 400)
  assert.ok(html.includes('requires the mcp:read scope'))
  assert.equal(html.includes('Allow'), false)
  assert.deepEqual(grantKeys(env.OAUTH_KV), [])
})

test('mcp:write is grantable only to an operator-allowlisted Host client (HOST_CLIENT_IDS)', async () => {
  const { server, env } = makeServer()
  const client = await registerClient(server)
  env.HOST_CLIENT_IDS = client.client_id
  const { verifier, challenge } = pkce()
  const { res, html } = await consentGet(server, client, challenge, { scope: 'mcp:read mcp:write' })
  assert.equal(res.status, 200)
  assert.ok(html.includes('mcp:write'))
  assert.equal(html.includes('Not granted (Host-only scope'), false)
  const approveRes = await consentPost(server, res, html, 'approve')
  assert.equal(approveRes.status, 302)
  const code = new URL(approveRes.headers.get('location')).searchParams.get('code')
  const tokens = await (await exchangeCode(server, client, code, verifier)).json()
  assert.equal(tokens.scope, 'mcp:read mcp:write')
  const validated = await server.validateToken(RESOURCE, tokens.access_token)
  assert.ok(validated.scope.includes('mcp:write'))
})

test('a forged or reused consent handle is refused and creates no grant', async () => {
  const { server, env } = makeServer()
  const client = await registerClient(server)
  const { challenge } = pkce()
  const { res, html } = await consentGet(server, client, challenge, { scope: 'mcp:read' })
  const forged = await request(server, '/authorize', {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded', cookie: cookieHeader(res) },
    body: new URLSearchParams({ handle: 'forged-handle', decision: 'approve' }).toString(),
  })
  assert.equal(forged.status, 400)
  assert.deepEqual(grantKeys(env.OAUTH_KV), [])

  const approved = await consentPost(server, res, html, 'approve')
  assert.equal(approved.status, 302)
  assert.notDeepEqual(grantKeys(env.OAUTH_KV), [])
  // Replaying the consumed handle must fail.
  const before = grantKeys(env.OAUTH_KV).length
  const replay = await consentPost(server, res, html, 'approve')
  assert.equal(replay.status, 400)
  assert.equal(grantKeys(env.OAUTH_KV).length, before)
})
