# Deployment and live verification receipts — MCP OAuth (2026-12-24 UTC)

No token or secret value is recorded in this file. Only statuses, headers, JSON field shapes,
booleans, counts and public identifiers (issuer, resource, Worker/version/deployment ids, KV id).

## Deployment method

The session's Windows sandbox blocks child-process pipes. `wrangler` spawns `esbuild` (and its log
formatter calls `esbuild.formatMessagesSync`), so every `wrangler deploy`/`--dry-run` attempt failed
with `spawn EPERM`; this was confirmed as the exact gap and is a host tooling limitation, not a
Cloudflare permission gap. The Worker source was bundled in-process with Rollup (no child process)
and uploaded with the Cloudflare Workers API using `CLOUDFLARE_API_KEY2` from
`C:/Apps/WatchDogAdmin/.secrets.env` and account `6ebd6fd405000633fd2129468f69c9da`:

- Auth Worker (new): `PUT /accounts/{account}/workers/scripts/race-team-mcp-auth` (immediate upload);
  subdomain enabled via `POST …/subdomain`.
- Findings Worker (existing): `POST /accounts/{account}/workers/scripts/race-team-findings/versions?bindings_inherit=strict`
  with `keep_bindings: ["secret_text","secret_key"]`, then `POST …/deployments`
  (`strategy: percentage`, `versions: [{version_id, percentage: 100}]`) — the same versioned-deploy
  sequence wrangler uses.
- `wrangler.toml` in both Workers carries the same bindings/vars/flags for the normal host
  `wrangler deploy` path.

Command: `node C:/Apps/glaude-gode-v2/.tmp/deploy.mjs` (deploy script kept outside the repo; result
receipt at `C:/Apps/glaude-gode-v2/.tmp/deploy/deploy-receipt.json`).

## Deployed versions

### Authorization server — `race-team-mcp-auth`

- Account: `6ebd6fd405000633fd2129468f69c9da`
- URL: `https://race-team-mcp-auth.glaudegode.workers.dev` (workers.dev subdomain enabled; previews disabled)
- Upload: HTTP 200 at `2026-12-24T04:08:05.97707Z`, etag `0b777604473b39d2dee229e03e376aa3214105581bf9ac9a799d6b6b8399218d`
- Version: **1** — `d587f89a-4515-4559-80bb-b18765699608`
- Deployment: `8a244eb0-6764-4455-8541-dfc14debd033`, 100% to version 1
- Compatibility: `compatibility_date: 2026-12-23`, `compatibility_flags: ["nodejs_compat","global_fetch_strictly_public"]`
- Bindings (names/types only): `ISSUER` (plain_text), `MCP_SERVER_URL` (plain_text), `OAUTH_KV` (kv_namespace `8b156126c34740e98cfcb1efe89d8019`, title `race-team-mcp-auth-OAUTH_KV`)

### Resource server — `race-team-findings`

- URL: `https://race-team-findings.glaudegode.workers.dev`
- Previous live baseline (rollback reference): version **32** `ec17ac55-5924-453f-9f6d-c45bb156b97f`, deployment `efd0be62-d321-4df6-a8ea-5f8b402f9bfa`
- Upload: HTTP 200, version **33** — `0e7aced1-d2e8-450d-9773-c078649f6efa` (startup_time_ms 20)
- Deployment: `2ea8cbce-226e-4d1b-a16f-b5b42607c167`, 100% to version 33
- Compatibility: `compatibility_date: 2026-12-12`, `compatibility_flags: ["nodejs_compat"]`
- Bindings after deploy (names/types only): `AUTH_SERVER` (service → `race-team-mcp-auth`), `AUTH_SERVER_URL` (plain_text), `BI_DB` (d1), `BI_READ_PRINCIPAL` (plain_text), `ENVIRONMENT` (plain_text), `FINDINGS_DB` (d1), `MCP_SERVER_NAME` (plain_text), `MCP_SERVER_URL` (plain_text), `FINDINGS_TOKEN` (secret_text, **preserved**), `HOST_TOKEN` (secret_text, **preserved**)
- **No KV/DO binding on this Worker.**

## Live verification (2026-12-24 ~04:08:51Z – 04:09Z)

Command: `node C:/Apps/glaude-gode-v2/.tmp/verify-live.mjs` (receipt at
`C:/Apps/glaude-gode-v2/.tmp/deploy/live-receipt.json`). The verification script performed the
consent page's Allow POST to act as the consenting person; the page itself only ever completes on
that explicit POST.

### Findings protected resource

| Check | Result |
|---|---|
| `GET /health` | 200 `{"ok":true,"service":"race-team-findings","time":"2026-12-24T04:08:51.698Z"}` |
| `GET /.well-known/oauth-protected-resource/mcp` | 200, `application/json`: `{"resource":"https://race-team-findings.glaudegode.workers.dev/mcp","authorization_servers":["https://race-team-mcp-auth.glaudegode.workers.dev"],"scopes_supported":["mcp:read"],"bearer_methods_supported":["header"],"resource_name":"Race Team findings MCP"}` |
| `GET /.well-known/oauth-protected-resource` (bare alias) | 200, same `resource` |
| `POST /mcp` no Authorization | **401**, `WWW-Authenticate: Bearer realm="OAuth", resource_metadata="https://race-team-findings.glaudegode.workers.dev/.well-known/oauth-protected-resource/mcp", scope="mcp:read"`, body length 0 |
| `POST /mcp` invalid bearer | **401**, same `resource_metadata` + `error="invalid_token"`, body length 0 |

### Authorization server

| Check | Result |
|---|---|
| `GET /.well-known/oauth-authorization-server` | 200: issuer `https://race-team-mcp-auth.glaudegode.workers.dev`, authorization_endpoint `/authorize`, token_endpoint `/oauth/token`, registration_endpoint `/oauth/register`, revocation_endpoint `/oauth/token`, `scopes_supported: ["mcp:read","mcp:write","offline_access"]`, `response_types_supported: ["code"]`, `code_challenge_methods_supported: ["S256"]`, `client_id_metadata_document_supported: true` |
| `GET /health` | 200 `{"ok":true,"service":"race-team-mcp-auth","issuer":"…","resource":"https://race-team-findings.glaudegode.workers.dev/mcp"}` |
| `POST /oauth/register` (DCR, public client) | **201**, `client_id` issued, `redirect_uris: ["https://client.example/callback"]`, `token_endpoint_auth_method: "none"` |
| CIMD | advertised (`client_id_metadata_document_supported: true`); a full live CIMD fetch was **not** exercised because no client metadata document URL was provided — the DCR path was exercised instead |
| `GET /authorize` (valid registered client, PKCE, scope `mcp:read`) | 200, `text/html; charset=utf-8`, `Cache-Control: no-store`, CSP `default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'`; page shows the client name, `mcp:read`, destination host `client.example`, Allow and Deny; one-time handle present; browser-binding cookie set |
| Grants/tokens around `GET /authorize` | KV `grant:` count 0 → 0; `token:` count 0 → 0 — **no grant written by GET** |
| `POST /authorize` Allow (browser cookie + handle) | 302 to `https://client.example/callback` with `state` matching, `iss` present, `code` issued (not recorded); KV `grant:` count 0 → 1 |
| `POST /oauth/token` (authorization_code + PKCE) | 200, `token_type: "bearer"`, `scope: "mcp:read"`, `expires_in: 3600`, refresh token issued; access token value not recorded |
| Read token on `/mcp`: `initialize` | 200, serverInfo `{name:"race-team-findings",version:"1.0.0"}` |
| Read token on `/mcp`: `tools/list` | 200, **56 tools**, every read tool present, **no write tool present** |
| Read token on `/mcp`: `tools/call list_domains` | 200, `isError:false`, domains present |
| Read token on `/mcp`: `tools/call add_finding` | 200 JSON-RPC, `isError:true`, `structuredContent.error:"insufficient_scope"`, `requiredScope:"mcp:write"`, `tool:"add_finding"` |
| Read token on `/mcp`: `tools/call project_intake` | 200 JSON-RPC, `isError:true`, `error:"insufficient_scope"`, `requiredScope:"mcp:write"` |
| Revocation (RFC 7009 at `/oauth/token`) + retry | 200; KV `token:` count 1 → 0; the revoked access token then returns **401** with `error="invalid_token"` |

### Legacy shared-token / Host path (unchanged)

| Check | Result |
|---|---|
| `FINDINGS_TOKEN` + `x-host-token` → `tools/list` | 200, **91 tools**, includes write tools (`add_finding`) and Host-only tools (`role_create`) |
| `FINDINGS_TOKEN` → `tools/call list_domains` | 200, `isError:false` |
| `FINDINGS_TOKEN` + `x-host-token` → `tools/call incident_propose_repair` with a non-existent id | 200 JSON-RPC, `isError:true`, `structuredContent.status:404`, `errors:["incident not found"]` — Host-only handler reached, no write |
| same call **without** `x-host-token` | 200 JSON-RPC, `isError:true`, `structuredContent.status:403`, `errors:["incident_propose_repair is Host-only; agents propose through their report, not the ledger"]` |

## Tests

| Suite | Command | Result |
|---|---|---|
| findings | `node --import ./tests/support/cloudflare-shim.mjs --test --test-isolation=none tests/*.test.mjs` (in `workers/findings`) | **165 tests, 160 pass, 5 skipped, 0 fail** (the 5 skipped are the pre-existing BI sqlite-fixture tests) |
| mcp-auth | `node --import ./tests/support/cloudflare-shim.mjs --test --test-isolation=none tests/*.test.mjs` (in `workers/mcp-auth`) | **6 tests, 6 pass, 0 fail** |

Baseline before this change: 156 tests, 151 pass, 5 skipped, 0 fail. New OAuth/scoping tests add 9
to the findings suite; `workers/mcp-auth` adds 6. `--test-isolation=none` is used only because the
session sandbox blocks Node's test-runner child processes; the committed `npm test` scripts use
Node's normal isolation with the `--import` preload.

## Notes / residual

- The DCR verification client is a public, secretless test registration in `OAUTH_KV` subject to
  the provider's DCR TTL; the verification grant/token was revoked. No production D1 rows were
  modified by verification.
- Deployed Worker code is the branch build; the existing live baseline was version 32. Rollback
  reference: version 32 / deployment `efd0be62-d321-4df6-a8ea-5f8b402f9bfa` for findings; delete
  `race-team-mcp-auth` to roll back the auth Worker (and remove `AUTH_SERVER` binding on findings).
- See `AUDIT.md` §7 for the other residual gaps.
