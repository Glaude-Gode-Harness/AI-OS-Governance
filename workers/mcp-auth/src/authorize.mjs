/**
 * authorize.mjs — the application-owned /authorize consent flow for the
 * race-team MCP authorization server (split-worker role: OAuthAuthorizationServer
 * from @cloudflare/workers-oauth-provider v1.5.0).
 *
 * GET  /authorize  parses the request, renders the consent page and starts a
 *                  one-time consent transaction. It NEVER completes an
 *                  authorization.
 * POST /authorize  consumes the handle. Only an explicit `decision=approve`
 *                  from a human in the consent browser calls
 *                  completeAuthorization(); the scopes granted are the policy
 *                  filter (grantableScopes), never the posted form values.
 */
import {
  AuthorizationError,
  CimdFetchError,
  OAuthAuthorizationServer,
} from '@cloudflare/workers-oauth-provider'
import {
  AUTHORIZE_PATH, CONSENT_USER_ID, READ_SCOPE,
  authorizationServerOptions, grantableScopes, normalizeRequestedScopes,
} from './config.mjs'
import { renderConsentPage, renderErrorPage } from './consent.mjs'

const servers = new Map()

/** The provider instance for this Worker env (one per issuer|resource). */
export function authorizationServerFor(env) {
  const options = authorizationServerOptions(env)
  const key = `${options.issuer}|${options.resources.join(',')}`
  let server = servers.get(key)
  if (!server) {
    server = new OAuthAuthorizationServer(options)
    servers.set(key, server)
  }
  return server
}

function htmlResponse(html, status = 200, extraHeaders = null) {
  const headers = new Headers(extraHeaders ? new Headers(extraHeaders) : undefined)
  headers.set('content-type', 'text/html; charset=utf-8')
  headers.set('cache-control', 'no-store')
  headers.set('x-content-type-options', 'nosniff')
  headers.set('referrer-policy', 'no-referrer')
  headers.set('x-frame-options', 'DENY')
  headers.set('content-security-policy', "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'")
  return new Response(html, { status, headers })
}

function errorResponse(error) {
  if (error instanceof AuthorizationError) {
    // Redirect only when the provider attached a redirectTo, which happens
    // only after the client and its exact redirect URI were validated.
    if (error.redirectTo) {
      return new Response(null, { status: 302, headers: { Location: error.redirectTo } })
    }
    return htmlResponse(renderErrorPage(error.description || 'Invalid authorization request'), 400)
  }
  if (error instanceof CimdFetchError) {
    return htmlResponse(renderErrorPage('This app could not be verified: its client metadata document could not be fetched.'), 400)
  }
  throw error
}

export function jsonResponse(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
  })
}

async function handleAuthorizeGet(request, env) {
  const oauth = authorizationServerFor(env).getOAuthApi(env)
  let authRequest
  try {
    authRequest = await oauth.parseAuthRequest(request)
  } catch (error) {
    return errorResponse(error)
  }
  try {
    // describeConsent() resolves the client (and CIMD metadata) first; a
    // failed lookup must leave nothing in KV, so beginConsent() comes after.
    const details = await oauth.describeConsent(authRequest)
    const requestedScopes = normalizeRequestedScopes(details.scope)
    const grantedScopes = grantableScopes(env, details.clientId, requestedScopes)
    if (!grantedScopes.includes(READ_SCOPE)) {
      return htmlResponse(renderErrorPage('This server requires the mcp:read scope; the requested scope set contains no grantable scope for this client.'), 400)
    }
    const consent = await oauth.beginConsent(authRequest)
    const html = renderConsentPage({ details, requestedScopes, grantedScopes, handle: consent.handle })
    return htmlResponse(html, 200, consent.headers)
  } catch (error) {
    return errorResponse(error)
  }
}

async function handleAuthorizePost(request, env) {
  const oauth = authorizationServerFor(env).getOAuthApi(env)
  let form
  try {
    form = await request.formData()
  } catch {
    return htmlResponse(renderErrorPage('Invalid consent form.'), 400)
  }
  const handle = String(form.get('handle') ?? '')
  const decision = String(form.get('decision') ?? '')
  try {
    if (decision === 'approve') {
      // approveConsent() validates the browser-bound one-time handle and
      // consumes it. It returns the stored authorization request; the scope
      // we grant is recomputed from policy, never taken from the form.
      const approved = await oauth.approveConsent(request, handle)
      const requestedScopes = normalizeRequestedScopes(approved.request.scope)
      const grantedScopes = grantableScopes(env, approved.request.clientId, requestedScopes)
      if (!grantedScopes.includes(READ_SCOPE)) {
        return htmlResponse(renderErrorPage('This server requires the mcp:read scope.'), 400)
      }
      const { redirectTo } = await oauth.completeAuthorization({
        request: approved.request,
        userId: CONSENT_USER_ID,
        metadata: { clientId: approved.request.clientId },
        scope: grantedScopes,
        props: {
          userId: CONSENT_USER_ID,
          clientId: approved.request.clientId,
          scopes: grantedScopes,
        },
      })
      const headers = new Headers(approved.headers)
      headers.set('Location', redirectTo)
      return new Response(null, { status: 302, headers })
    }
    // Deny (or any decision other than approve): consume the handle and
    // redirect the client with access_denied. No grant is written.
    const denied = await oauth.denyConsent(request, handle)
    return new Response(null, { status: 302, headers: denied.headers })
  } catch (error) {
    return errorResponse(error)
  }
}

/** Application-owned /authorize handler. */
export async function handleAuthorize(request, env) {
  if (request.method === 'GET') return handleAuthorizeGet(request, env)
  if (request.method === 'POST') return handleAuthorizePost(request, env)
  return new Response(JSON.stringify({ error: 'method_not_allowed' }), {
    status: 405,
    headers: { 'content-type': 'application/json; charset=utf-8', Allow: 'GET, POST' },
  })
}

export { AUTHORIZE_PATH }
