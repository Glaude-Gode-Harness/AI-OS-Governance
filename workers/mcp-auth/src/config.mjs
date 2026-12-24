/**
 * config.mjs — pure OAuth scope policy and authorization-server options for
 * the race-team MCP authorization server. No Worker/runtime imports so the
 * policy and the consent page can be unit tested in plain Node.
 *
 * Scope design (2026-12-24 owner request):
 *   mcp:read      Resource baseline for agents and the Desktop PM Advisor.
 *   mcp:write     Host-only. Never granted to an ordinary/advisor client;
 *                 only a client id explicitly listed in HOST_CLIENT_IDS (a
 *                 comma-separated operator allowlist) may be granted it.
 *   offline_access Refresh tokens (the provider issues refresh tokens by
 *                 default; this scope is advertised as an AS capability).
 *
 * The authorization server can only grant what the authorization request asks
 * for, filtered by the allowlist above. HOST_CLIENT_IDS is empty by default,
 * so this AS mints mcp:read (+ optional offline_access) only; the existing
 * FINDINGS_TOKEN + x-host-token Host path remains the write path.
 */
export const READ_SCOPE = 'mcp:read'
export const WRITE_SCOPE = 'mcp:write'
export const OFFLINE_SCOPE = 'offline_access'

/** Everything this authorization server can grant (RFC 8414 scopes_supported). */
export const SCOPES_SUPPORTED = Object.freeze([READ_SCOPE, WRITE_SCOPE, OFFLINE_SCOPE])

/** Paths served by the provider or application. Token default is /oauth/token. */
export const AUTHORIZE_PATH = '/authorize'
export const REGISTRATION_PATH = '/oauth/register'

/**
 * The human who clicked Allow on the consent page. There is no upstream
 * identity provider in this slice; this id records that a person consented at
 * the browser, not a verified account identity.
 */
export const CONSENT_USER_ID = 'consenting-human'

export function hostClientIds(env) {
  const raw = typeof env?.HOST_CLIENT_IDS === 'string' ? env.HOST_CLIENT_IDS : ''
  return raw.split(',').map((value) => value.trim()).filter(Boolean)
}

export function isHostClient(env, clientId) {
  return typeof clientId === 'string' && hostClientIds(env).includes(clientId)
}

/** Deduplicated requested scopes; an empty request defaults to mcp:read. */
export function normalizeRequestedScopes(requestedScopes) {
  const list = Array.isArray(requestedScopes) ? requestedScopes : []
  const normalized = [...new Set(list.filter((scope) => typeof scope === 'string' && scope.length > 0))]
  return normalized.length > 0 ? normalized : [READ_SCOPE]
}

/**
 * The scopes this server will grant for a client: the requested scopes that
 * are in this server's policy. mcp:write requires the client id to be in
 * HOST_CLIENT_IDS. Everything else non-read/offline is dropped.
 */
export function grantableScopes(env, clientId, requestedScopes) {
  const requested = normalizeRequestedScopes(requestedScopes)
  const allowed = new Set([READ_SCOPE, OFFLINE_SCOPE])
  if (isHostClient(env, clientId)) allowed.add(WRITE_SCOPE)
  return requested.filter((scope) => allowed.has(scope))
}

/** Scope-by-scope explanation for the consent page. */
export function describeScopeDecision(env, clientId, requestedScopes) {
  const requested = normalizeRequestedScopes(requestedScopes)
  const granted = new Set(grantableScopes(env, clientId, requested))
  return requested.map((scope) => {
    if (granted.has(scope)) return { scope, granted: true, reason: null }
    if (scope === WRITE_SCOPE) return { scope, granted: false, reason: 'host-only: this client is not on the Host allowlist' }
    return { scope, granted: false, reason: 'not supported by this authorization server' }
  })
}

/** Options for `new OAuthAuthorizationServer(options)` (see index.mjs). */
export function authorizationServerOptions(env) {
  if (!env?.ISSUER) throw new Error('ISSUER is required')
  if (!env?.MCP_SERVER_URL) throw new Error('MCP_SERVER_URL is required')
  return {
    issuer: env.ISSUER,
    resources: [env.MCP_SERVER_URL],
    scopesSupported: [...SCOPES_SUPPORTED],
    // Preferred client identity for MCP clients; requires the
    // global_fetch_strictly_public compatibility flag in wrangler.toml.
    clientIdMetadataDocumentEnabled: true,
    // Compatibility fallback for MCP clients that still use RFC 7591 DCR.
    clientRegistrationEndpoint: REGISTRATION_PATH,
  }
}
