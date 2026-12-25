# race-team-mcp-auth — MCP OAuth authorization server

The authorization-server half of MCP authorization for the Race Team findings MCP server
(`https://race-team-findings.glaudegode.workers.dev/mcp`). Built on
`@cloudflare/workers-oauth-provider` **1.5.0** (split-worker shape: `OAuthAuthorizationServer`
here + `OAuthResourceServer` in `workers/findings`).

- Issuer: `https://race-team-mcp-auth.glaudegode.workers.dev` (Worker `race-team-mcp-auth`, account `6ebd6fd405000633fd2129468f69c9da`)
- Resource: `https://race-team-findings.glaudegode.workers.dev/mcp`
- Storage: KV namespace `OAUTH_KV` = `race-team-mcp-auth-OAUTH_KV` (`8b156126c34740e98cfcb1efe89d8019`). The findings Worker has **no KV/DO**; it validates tokens over its private `AUTH_SERVER` service binding.

## Endpoints

| Path | Purpose |
|---|---|
| `GET /.well-known/oauth-authorization-server` | RFC 8414 metadata (advertises everything below) |
| `GET /authorize` | Consent page: client name, requested scopes, destination hostname; Allow / Deny |
| `POST /authorize` | Consumes the one-time browser-bound handle; only an explicit Allow calls `completeAuthorization()` |
| `POST /oauth/token` | Token exchange, refresh, and RFC 7009 revocation (the provider default — not `/token`) |
| `POST /oauth/register` | RFC 7591 Dynamic Client Registration (DCR), compatibility fallback for older MCP clients |
| `GET /health`, `GET /` | Health / index (no secrets) |
| RPC `validateToken(resource, token)` | Called by `race-team-findings` over the `AUTH_SERVER` service binding |

Client ID Metadata Documents (CIMD) are enabled (`clientIdMetadataDocumentEnabled: true` plus the
required `global_fetch_strictly_public` compatibility flag). Metadata advertises
`client_id_metadata_document_supported: true`.

## Scopes

| Scope | Who gets it | Notes |
|---|---|---|
| `mcp:read` | Agents and the Desktop PM Advisor | Baseline scope in the resource's `scopes_supported` and `401` challenge. Read tools only. |
| `mcp:write` | **Host-only** | Advertised in the AS catalogue. Granted only when the OAuth client id is in the comma-separated `HOST_CLIENT_IDS` env allowlist (empty by default). The advisor requesting it gets `mcp:read` only; requesting only `mcp:write` is refused before consent. |
| `offline_access` | Optional | Refresh tokens are issued by default (30-day grant); the scope is advertised as an AS capability. |

An OAuth `mcp:read` token cannot list or call any write tool: `tools/list` is filtered, and
`tools/call` on any of the 38 write tools returns an MCP error with `error: "insufficient_scope"`,
`requiredScope: "mcp:write"` before any handler runs. The legacy `FINDINGS_TOKEN` (+ `x-host-token`
for Host-only tools) path is unchanged and keeps working; `mcp:write` via OAuth never grants
`hostAuthorized` (tools that require `x-host-token` still require the Host MCP path).

## Consent

`GET /authorize` parses the request with `parseAuthRequest()`, calls `describeConsent()` (which
resolves CIMD metadata first) and `beginConsent()`, then renders an escaped HTML page with:

- the client name (and verified CIMD domain, or a "self-registered, name not verified" warning);
- every requested scope and whether it will be granted (e.g. `mcp:write` shown as not granted);
- the destination hostname and redirect URI, with a loopback warning;
- Allow and Deny buttons and the one-time handle.

`beginConsent()`'s headers forbid framing (CSP `frame-ancestors 'none'`) and bind the handle to the
browser cookie. `POST /authorize` consumes the handle; only `decision=approve` calls
`approveConsent()` then `completeAuthorization()` with the policy-computed scopes (never the posted
form values). `denyConsent()` redirects with `access_denied`. A GET, a deny, or a forged/reused
handle writes no grant.

**Residual gap:** there is no upstream identity provider or Cloudflare Access in this slice. The
consent page is the human gate, but anyone who can reach `/authorize` and click Allow can obtain an
`mcp:read` token; the token `userId` is `consenting-human`. If approval must be owner-only, add
Cloudflare Access or an upstream IdP (the provider exposes `beginUpstream`/`finishUpstream`).

## Advisor client config

An OAuth-capable MCP client needs only the server URL (MCP authorization discovery: the first
unauthenticated `POST /mcp` returns `401` with `WWW-Authenticate` → the protected-resource metadata
→ this auth server). See `workers/findings/mcp-config.advisor.example.json`:

```json
{
  "mcpServers": {
    "race_team_findings_advisor": {
      "transport": "streamable-http",
      "url": "https://race-team-findings.glaudegode.workers.dev/mcp"
    }
  }
}
```

No `FINDINGS_TOKEN` is configured for the advisor. The client requests `mcp:read` from the resource
metadata, opens the consent page, and stores the resulting OAuth token.

**Current DSH mcp-client limitation:** the installed `@deepseek-ai/dsh-mcp-client` README documents
only static `headers` (no MCP OAuth discovery). A DSH row for the advisor must therefore supply a
short-lived `mcp:read` OAuth access token through a Host-side token broker, e.g.:

```yaml
- id: mcp-race-team-findings-advisor
  name: '@deepseek-ai/dsh-mcp-client'
  config:
    serverName: race_team_findings_advisor
    transport: streamable-http
    url: https://race-team-findings.glaudegode.workers.dev/mcp
    headers:
      # Short-lived OAuth access token (mcp:read, 1h TTL) — NOT FINDINGS_TOKEN
      Authorization: 'Bearer ${credential:RACE_TEAM_MCP_READ_TOKEN}'
    toolCallTimeoutMs: 15000
    failOnStartupError: false
```

Do not put `FINDINGS_TOKEN` or `HOST_TOKEN` in an advisor config; those are the legacy shared/Host
credentials and carry write reach.

## Deploy

`wrangler.toml` is the source of configuration (KV id, vars, compatibility flags). Deploy the auth
Worker first, then the findings Worker (its `AUTH_SERVER` service binding points at this name):

```sh
# from repo root, in WSL/host where wrangler can run
cd workers/mcp-auth && wrangler deploy
cd ../findings && wrangler deploy
```

The deployment performed for this task used the Cloudflare Workers API directly because the
session sandbox cannot spawn the `esbuild` child process wrangler needs; see
[`RECEIPTS.md`](RECEIPTS.md) for the exact method, versions and live receipts. The wrangler config is
ready for the normal host path.

## Test

```sh
npm test
# or in this sandbox (no child-process spawning):
node --import ./tests/support/cloudflare-shim.mjs --test --test-isolation=none tests/*.test.mjs
```

`tests/support/cloudflare-shim.mjs` maps `cloudflare:workers` to a Node stand-in and sets the
`global_fetch_strictly_public` compatibility flag on `globalThis.Cloudflare`; `tests/support/memory-kv.mjs`
lives in `workers/findings/tests/support/` and implements the KV subset the provider uses. The tests
exercise the real provider (metadata, DCR, consent transaction, PKCE code exchange, `validateToken`),
not a mock.

## Audit and receipts

- [`AUDIT.md`](AUDIT.md) — MCP tool inventory (91-tool base snapshot; now 96 with `container_invoke` and the four `app_registry_*` tools), auth gates, the
  pre-existing write-gating finding, and the `governance_capability_manifests` inert confirmation.
- [`RECEIPTS.md`](RECEIPTS.md) — deployed versions, bindings and live verification receipts (no
  tokens or secrets).
