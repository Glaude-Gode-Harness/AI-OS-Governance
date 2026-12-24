/**
 * race-team-mcp-auth — MCP authorization server Worker for the Race Team
 * findings MCP server (split-worker shape: OAuthAuthorizationServer +
 * OAuthResourceServer, @cloudflare/workers-oauth-provider 1.5.0).
 *
 * Serves:
 *   GET  /.well-known/oauth-authorization-server   RFC 8414 metadata (library)
 *   GET/POST /authorize                            consent page (authorize.mjs)
 *   POST /oauth/token                              token + revocation (library)
 *   POST /oauth/register                           RFC 7591 DCR (library)
 *   GET  /                                         small JSON index
 *   GET  /health                                   health (no secrets)
 *   RPC  validateToken(resource, token)            over the AUTH_SERVER service
 *                                                  binding from race-team-findings
 *
 * Storage: KV namespace OAUTH_KV (hashed tokens/codes/secrets; props encrypted).
 * CIMD requires the global_fetch_strictly_public compatibility flag.
 */
import { WorkerEntrypoint } from 'cloudflare:workers'
import { AUTHORIZE_PATH, REGISTRATION_PATH } from './config.mjs'
import { authorizationServerFor, handleAuthorize, jsonResponse } from './authorize.mjs'

const SERVICE = 'race-team-mcp-auth'

export default class RaceTeamMcpAuth extends WorkerEntrypoint {
  async fetch(request) {
    const url = new URL(request.url)
    if (url.pathname === AUTHORIZE_PATH) return handleAuthorize(request, this.env)
    if (url.pathname === '/health' && request.method === 'GET') {
      return jsonResponse({ ok: true, service: SERVICE, issuer: this.env.ISSUER, resource: this.env.MCP_SERVER_URL })
    }
    if (url.pathname === '/' && request.method === 'GET') {
      const issuer = this.env.ISSUER
      return jsonResponse({
        service: SERVICE,
        issuer,
        resource: this.env.MCP_SERVER_URL,
        metadata: `${issuer}/.well-known/oauth-authorization-server`,
        authorization_endpoint: `${issuer}${AUTHORIZE_PATH}`,
        token_endpoint: `${issuer}/oauth/token`,
        registration_endpoint: `${issuer}${REGISTRATION_PATH}`,
      })
    }
    // Everything else (metadata, token, revocation, registration) is the
    // provider's protocol surface.
    return authorizationServerFor(this.env).fetch(request, this.env, this.ctx)
  }

  // Called by race-team-findings over its AUTH_SERVER service binding.
  validateToken(resource, token) {
    return authorizationServerFor(this.env).validateToken(resource, token, this.env)
  }
}
