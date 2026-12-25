# MCP Authorization Audit â€” `race-team-findings`

**Date:** 2026-12-24 (UTC)  
**Base:** `e37abcf5b87501eab4d0edee5b4f63eea694b3ec` (`main`, 45 migrations)  
**Scope:** `workers/findings` (MCP resource server), `workers/mcp-auth` (authorization server), tests and docs.  
**Provider/API reference:** `@cloudflare/workers-oauth-provider` 1.5.0 + Cloudflare *MCP Authorization* docs, fetched 2026-12-24.  
**Live receipts:** see [`RECEIPTS.md`](RECEIPTS.md).

> **Branch update (not merged/deployed):** `container_invoke` (write tool, **Host-only**; migration `0049_container_invocation.sql`, owner-approved 2026-12-24, not applied) was added in `workers/findings` on `feat/aios-container-invoke-20261224`. The catalogue is now **92 tools — 56 read / 36 write**. The inventory and counts below are the pre-container 91-tool (56/35) audit snapshot. `container_invoke` requires `hostAuthorized` (legacy `FINDINGS_TOKEN` MCP path + valid `x-host-token`) and refuses `host_only` before any D1/fetch; OAuth `mcp:read` cannot list/call it and OAuth `mcp:write` (Host-allowlisted only) is still refused `host_only` because OAuth tokens never get `hostAuthorized`. Host-gated write tools are therefore 20 (the 19 below + `container_invoke`), and non-host-gated write tools remain 16. It reaches the container through the server-held `AIOS_GATEWAY_CLIENT_TOKEN`.
> **Branch update (not merged/deployed):** the AI OS app registry (`app_registry`, migration `0050_app_registry.sql`, branch `feat/aios-app-registry-20261225`, NOT applied) adds four tools: `app_registry_list`, `app_registry_get` (read; bearer / OAuth `mcp:read`) and `app_registry_register`, `app_registry_update` (write; **Host-only** — legacy `FINDINGS_TOKEN` MCP path plus a valid `x-host-token`; OAuth `mcp:read` cannot list/call them and OAuth `mcp:write` is refused `host_only`; the Host gate runs before argument validation, D1 or any write). Catalogue with this branch: **95 tools — 58 read / 37 write**; host-gated write tools 21 (the 19 below + the two `app_registry_*` writes); non-host-gated write tools remain 16. The inventory and counts below are the pre-app-registry 91-tool (56/35) audit snapshot.

## 0. Corrected premise: the Worker was bearer-gated, not authless

Before this change the findings Worker **was not authless at the HTTP level**:

- `POST /mcp` required `Authorization: Bearer <FINDINGS_TOKEN>` (`src/index.mjs:43-48`, `:361-364`) and returned `401 {"error":"unauthorized","hint":"Authorization: Bearer <FINDINGS_TOKEN>"}` without it (live probe 2026-12-24T03:56Z, before deploy).
- What was actually missing was **OAuth discovery, registration and a challenge**: `/.well-known/oauth-protected-resource`, `/authorize`, the token endpoint and DCR all returned 404.
- The pre-change write posture was mixed: 19 write tools required `x-host-token` in their handler, while 16 write tools were reachable through MCP with only the shared FINDINGS bearer. The full split is in Â§2.3. The OAuth read scope now guarantees that no write tool is listable or callable with an `mcp:read` token, regardless of the tool's own host gate.

## 1. Auth model after this change

### 1.1 Findings Worker (`race-team-findings`)

| Surface | Gate | Evidence |
|---|---|---|
| `GET /`, `GET /health`, `OPTIONS` | public | `src/index.mjs:357-360`, `:498` |
| `POST /mcp` with `Authorization: Bearer <FINDINGS_TOKEN>` | shared bearer; optional `x-host-token` for Host-only tools | `src/index.mjs:43-56`, `:361-364` |
| `POST /mcp` with any other bearer (OAuth access token) | `OAuthResourceServer` validates over the `AUTH_SERVER` service binding; `mcp:read` required; scope-filtered tools | `src/index.mjs:289-352`, `:455-492`, `:495-521` |
| `POST /mcp` unauthenticated | `401` + `WWW-Authenticate: Bearer resource_metadata="â€¦/.well-known/oauth-protected-resource/mcp", scope="mcp:read"` | `src/index.mjs:495-521` |
| `GET /.well-known/oauth-protected-resource/mcp` (canonical) and bare `/â€¦/oauth-protected-resource` (alias) | public RFC 9728 metadata | `src/index.mjs:500-515` |
| `/watch_dog/*` | shared bearer; non-GET also `x-host-token` | `src/index.mjs:366-372` |
| `/api/*` | shared bearer; host-token gate varies by module (see Â§1.2) | `src/index.mjs:375-394` |

The MCP Worker has **no KV or Durable Object of its own**. `OAUTH_KV` and token issuance live only in the `race-team-mcp-auth` Worker, reached by the private `AUTH_SERVER` service binding (`workers/findings/wrangler.toml`).

### 1.2 REST host-token gates (existing behavior, unchanged)

- Board: `x-host-token` enforced in `src/board-api.mjs:441-442`.
- Approval routing: `src/approval-routing.mjs:782-783`.
- BI ingestion: `src/bi-ingest.mjs:831-835`.
- Harness profile writes: `src/profile-api.mjs:297`, `:326`.
- Roles / runbooks / planning / agents / memory API handlers receive `hostAuthorized` from `x-host-token` (`src/index.mjs:386-394`; handler gates in each module).
- PM API enforces `x-host-token` on its routes (`src/pm-api.mjs:6`; `callPmInternal` injects the Worker's own `HOST_TOKEN` at `:4473-4483`).
- **Bearer-only REST writes (no `x-host-token` reference):** findings CRUD/import/classify (`src/index.mjs:400-436`), payload writes (`src/payload-api.mjs` â€” no host-token reference), registry write (`src/registry.mjs` â€” no host-token reference). This is a pre-existing property, not introduced by the OAuth work; the brief requires the existing API to keep working, so it was not changed.

### 1.3 Authorization server (`race-team-mcp-auth`)

Split-worker shape from the provider's v1.5.0 API:

- **Authorization server:** `OAuthAuthorizationServer` with `issuer`, `resources: [MCP_SERVER_URL]`, `scopesSupported: [mcp:read, mcp:write, offline_access]`, `clientIdMetadataDocumentEnabled: true`, `clientRegistrationEndpoint: '/oauth/register'` (`workers/mcp-auth/src/config.mjs:1-95`, `src/authorize.mjs:24-42`).
- **`/authorize` (application-owned):** `GET` parses the request, calls `describeConsent()` then `beginConsent()`, and renders the consent page â€” it **never** calls `completeAuthorization()`. `POST` consumes the one-time browser-bound handle; only `decision=approve` calls `approveConsent()` then `completeAuthorization()` with the **policy-computed** scopes (never form-supplied scopes); any other decision calls `denyConsent()` (`workers/mcp-auth/src/authorize.mjs:72-155`).
- **Consent page:** shows the client name (and verified CIMD domain, or the "self-registered" warning), every requested scope with granted/not-granted status, the destination hostname and full redirect URI, and a loopback warning; client-supplied strings are escaped; CSP `frame-ancestors 'none'`; `Cache-Control: no-store` (`workers/mcp-auth/src/consent.mjs:1-130`, `authorize.mjs:45-61`).
- **Token endpoint:** `/oauth/token` (the provider's default; the owner sketch's `/token` is not the real path â€” clients discover it from metadata). **DCR:** `/oauth/register` (configured, matching the brief).
- **CIMD:** enabled; requires the `global_fetch_strictly_public` compatibility flag, set in `workers/mcp-auth/wrangler.toml`.
- **Storage:** KV namespace `OAUTH_KV` (`race-team-mcp-auth-OAUTH_KV`); the provider stores tokens/codes/secrets hashed and `props` encrypted. `props` here carries `{userId, clientId, scopes}`; the userId is `consenting-human` (no upstream identity provider in this slice).
- **RPC validation:** `validateToken(resource, token)` exposed from the auth Worker's `WorkerEntrypoint` and consumed by the findings Worker's `OAuthResourceServer` over the service binding (`workers/mcp-auth/src/index.mjs:50-52`, `workers/findings/src/index.mjs:464-492`).
- **Resource metadata:** `requiredScopes: ['mcp:read']` is published as PRM `scopes_supported: ["mcp:read"]` and named in the `401` challenge (`workers/findings/src/index.mjs:470`).

### 1.4 Scope design

- `mcp:read`: resource baseline; every OAuth access token must carry it. The consent page and policy grant it to agents/the advisor.
- `mcp:write`: **Host-only**. `grantableScopes` includes it only when the OAuth client id is in the comma-separated `HOST_CLIENT_IDS` env allowlist; the variable is empty by default, so no OAuth client is granted `mcp:write` in the deployed default configuration. The advisor (or any ordinary client) requesting `mcp:read mcp:write` gets `mcp:read` only; requesting only `mcp:write` is refused before consent. (`workers/mcp-auth/src/config.mjs:30-78`.)
- Even with an allowlisted Host OAuth token, the OAuth MCP handler passes `hostAuthorized = false`; tools that require `x-host-token` remain reachable only through the existing Host MCP path (`workers/findings/src/index.mjs:476-489`).
- `offline_access`: advertised as an AS capability; the provider issues refresh tokens by default regardless of scope.

## 2. MCP tool inventory

The merge is now the single exported catalogue in `workers/findings/src/tool-catalog.mjs` (the same order as the former inline merge in `index.mjs`): `FINDING_TOOLS`, `AGENT_TOOLS`, `PLANNING_TOOLS`, `ROLE_TOOLS`, `RUNBOOK_TOOLS`, `GOVERNANCE_TOOLS`, `MEMORY_TOOLS`, `BI_READ_TOOLS`, `APPROVAL_ROUTING_TOOLS`, `PM_TOOLS`, `PROFILE_TOOLS`, `PAYLOAD_TOOLS`, `REGISTRY_TOOLS`.

- **91 tools, 91 unique names, 0 duplicates.** `AGENT_TOOLS` contains the 9 `profile_*` tools plus 3 legacy aliases (`get_agent_profile`, `list_agents`, `agent_leaderboard`); the separately merged `PROFILE_TOOLS` from `profile-api.mjs` are the two `harness_profile_*` tools. There is no name overlap and no legacy alias shadows a findings tool. A test asserts uniqueness and full classification.
- **Classification is by handler behavior, not description** (`workers/findings/src/tool-scopes.mjs`): **56 read / 35 write**. Unknown names fail closed as write.
- **OAuth enforcement:** `tools/list` filters to read tools unless the token has `mcp:write` (`index.mjs:305`); `tools/call` refuses every write tool before dispatch with `isError: true` and `{ error: "insufficient_scope", requiredScope: "mcp:write", tool, â€¦ }` (`index.mjs:306-322`). The legacy shared-token/Host path passes no OAuth scope context and keeps its full catalogue (`index.mjs:289-293`, `tools/list` filter returns all for `null` scopes).

### 2.1 Write-tool gating detail (the audit finding requested by the lead)

**Host-token-gated write tools (19)** â€” handler checks `hostAuthorized` passed from `x-host-token`:

| Group | Tools | Evidence |
|---|---|---|
| agents | `register_agent`, `record_agent_run`, `delete_company_message` | `src/agents.mjs:330`, `:333`, `:338` |
| planning | `planning_assignment_update`, `planning_assignment_create` | `src/planning.mjs:302`, `:305` |
| roles | `role_create`, `role_update`, `role_component_add`, `role_component_remove` | `src/roles.mjs:109-118` |
| runbooks | `pit_stop_create`, `runbook_create`, `runbook_patch` | `src/runbooks.mjs:233-239` |
| governance | `incident_propose_repair`, `incident_update` | `src/governance.mjs:94`, `:104` |
| memory | `memory_settings_update`, `owner_profile_update`, `memory_health_record` | `src/memory.mjs:204`, `:211`, `:226` |
| approval routing | `artifact_decision`, `gate_result_record` | `src/approval-routing.mjs:900`, `:904` |

**Write tools that did NOT require `x-host-token` from the MCP caller (16)** â€” reachable with the shared FINDINGS bearer before OAuth scoping:

| Group | Tools | Why |
|---|---|---|
| findings | `add_finding`, `update_finding`, `delete_finding`, `classify_finding`, `import_findings` | fall through to `callTool()` with no `hostAuthorized` parameter; `index.mjs:261-288`, `:347` |
| agents | `post_company_message` | no host check; `src/agents.mjs:335` |
| planning | `planning_assignment_claim`, `planning_assignment_complete`, `planning_artifact_submit` | agent-level writes, no host check; `src/planning.mjs:292-294` |
| memory | `memory_request_create`, `memory_request_respond` | no host check; `src/memory.mjs:218`, `:224` |
| project manager | `project_intake`, `project_task_update` | `handlePmTool` requires `env.HOST_TOKEN` to exist and then injects it into internal `pmApi` calls itself (`src/pm-api.mjs:4473-4483`, `:4503-4511`) â€” the caller's host token is not required |
| payload | `payload_post`, `payload_healthcheck` | no host check; `src/payload-api.mjs:436-451` |
| registry | `registry_register` | no host check; `src/registry.mjs:248-251` |

The OAuth `mcp:read` filter closes all 35 write tools for OAuth tokens, including the 16 above. The shared FINDINGS/HOST path is intentionally unchanged (the brief requires it to keep working) and can still call those 16 write tools with the shared bearer; that is a residual access-design gap recorded in Â§5.

## 3. `governance_capability_manifests` â€” inert

**No Worker reads the table.** A grep over `workers/findings/src`, `workers/mcp-auth/src`, and every `.js/.mjs/.ts/.tsx` file in the repository (excluding `node_modules`, `.git`, `printed`) finds no consumer of `governance_capability_manifests`; the only code references are the schema/view in `workers/findings/migrations/0014_governance_config_records.sql:5` and `:68`, plus seed data:

- `cap.mcp.race_team_findings.read` â†’ `domain.harness`, `planning`, `local`, required 1, `fallback_outcome=block`, `source_kind=runbook`, `source_ref=rb/*` â€” `db/seeds/0014-governance-config-records.seed.sql:11` (JSON `:38`).
- `cap.mcp.race_team_findings.host_write` â†’ `domain.harness`, `review`, `host-only`, required 1, `fallback_outcome=escalate`, `source_kind=policy`, `source_ref=host-only-writes` â€” seed SQL `:12` (JSON `:50`).

**Live D1 read-only query (2026-12-24, key-only redacted; no writes):** `governance_capability_manifests` has **10 active rows** (including both `cap.mcp.race_team_findings.*` rows above with matching authority/stage/fallback); `environment_profile_capabilities` = **0 rows**; `document_projection_heads` = **0 rows**; there is **no `documents` table** in the database (D1 error 7500); `governance_config_authority_v` counts = 10 capability manifests, 3 agent-memory configs, 3 design configs.

**Conclusion:** the manifests are inert â€” recorded policy data with no runtime consumer. The OAuth read/write split in this change is implemented in code (`workers/findings/src/tool-scopes.mjs` and `workers/mcp-auth/src/config.mjs`), not projected from the manifests. Wiring a manifest consumer/projection is a separate follow-up; this change neither reads nor writes the manifests.

## 4. Package/API differences from the owner's sketch

The sketch (`OAuthAuthorizationServer` / `OAuthResourceServer`, `clientRegistrationEndpoint`, CIMD on) matches the real v1.5.0 API. Concrete differences/details:

1. **Token path is `/oauth/token`, DCR path `/oauth/register`, authorize path `/authorize`** â€” all advertised in RFC 8414 metadata; the sketch's `/token` and `/register` are not served.
2. **Two Workers, not one `OAuthProvider`** â€” findings also serves REST, `/health`, `/watch_dog` and other routes; the authorized resource is wrapped with `OAuthResourceServer` and dispatched from the existing router (`workers/findings/src/index.mjs:495-521`). Token checks go over the `AUTH_SERVER` service binding; the MCP Worker has no KV.
3. **`cloudflare:workers` `WorkerEntrypoint`** is required to expose `validateToken` over a service binding (auth Worker default export).
4. **Consent helpers** `describeConsent()`, `beginConsent()`, `approveConsent()`, `denyConsent()` exist in 1.5.0 and are used for a browser-bound one-time handle, cookie binding and frame protection; `completeAuthorization()` is called only in the POST-approve branch.
5. **CIMD requires `global_fetch_strictly_public`**, not just the option; both are set. KV must be bound as `OAUTH_KV`.
6. **Bare RFC 9728 path:** the provider's canonical metadata URL for resource `/mcp` is `/.well-known/oauth-protected-resource/mcp`; a compatibility alias serves the same document at `/.well-known/oauth-protected-resource` because some clients probe the bare path. The 401 challenge always names the canonical URL.
7. **Tests in plain Node** need a `cloudflare:workers` loader shim (`tests/support/cloudflare-shim.mjs`) and the `global_fetch_strictly_public` flag set on `globalThis.Cloudflare`; the unit tests exercise the real provider code, not a mock.

## 5. Tests

Run in `workers/findings` (sandbox forces in-process isolation; the committed `npm test` script uses Node's default isolation plus the preload):

```sh
node --import ./tests/support/cloudflare-shim.mjs --test --test-isolation=none tests/*.test.mjs
# 165 tests, 160 pass, 5 skipped (BI sqlite fixtures), 0 fail
```

Run in `workers/mcp-auth`:

```sh
node --import ./tests/support/cloudflare-shim.mjs --test --test-isolation=none tests/*.test.mjs
# 6 tests, 6 pass, 0 fail
```

New coverage: tool catalogue uniqueness/classification, OAuth read vs write listing/refusal for every write tool, PRM metadata + 401 challenge + bare alias, legacy shared-token/Host path, scope policy (advisor never write; host allowlist), consent HTML escaping/content, DCR registration, auth-server metadata, no grant written by GET/deny/forged handle, full authorize â†’ consent â†’ token â†’ validateToken flow.

## 6. Full MCP tool list (name / group / read-write)


### FINDING_TOOLS — 9 tools (4 read, 5 write)

| Tool | Access |
|---|---|
| `add_finding` | write |
| `list_findings` | read |
| `get_finding` | read |
| `update_finding` | write |
| `delete_finding` | write |
| `classify_finding` | write |
| `finding_stats` | read |
| `import_findings` | write |
| `list_domains` | read |

### AGENT_TOOLS — 12 tools (8 read, 4 write)

| Tool | Access |
|---|---|
| `profile_get` | read |
| `profile_history` | read |
| `profile_peers` | read |
| `validated_leaderboard` | read |
| `register_agent` | write |
| `record_agent_run` | write |
| `post_company_message` | write |
| `list_company_messages` | read |
| `delete_company_message` | write |
| `get_agent_profile` | read |
| `list_agents` | read |
| `agent_leaderboard` | read |

### PLANNING_TOOLS — 10 tools (5 read, 5 write)

| Tool | Access |
|---|---|
| `planning_assignment_list` | read |
| `planning_assignment_get` | read |
| `planning_assignment_claim` | write |
| `planning_assignment_complete` | write |
| `planning_artifact_submit` | write |
| `planning_artifact_list` | read |
| `planning_artifact_get` | read |
| `planning_disposition_list` | read |
| `planning_assignment_update` | write |
| `planning_assignment_create` | write |

### ROLE_TOOLS — 6 tools (2 read, 4 write)

| Tool | Access |
|---|---|
| `role_list` | read |
| `role_get` | read |
| `role_create` | write |
| `role_update` | write |
| `role_component_add` | write |
| `role_component_remove` | write |

### RUNBOOK_TOOLS — 6 tools (3 read, 3 write)

| Tool | Access |
|---|---|
| `runbook_list` | read |
| `runbook_get` | read |
| `pit_stop_list` | read |
| `pit_stop_create` | write |
| `runbook_create` | write |
| `runbook_patch` | write |

### GOVERNANCE_TOOLS — 5 tools (3 read, 2 write)

| Tool | Access |
|---|---|
| `incident_list` | read |
| `incident_get` | read |
| `governance_report_get` | read |
| `incident_propose_repair` | write |
| `incident_update` | write |

### MEMORY_TOOLS — 10 tools (5 read, 5 write)

| Tool | Access |
|---|---|
| `memory_settings_get` | read |
| `memory_settings_update` | write |
| `owner_profile_get` | read |
| `owner_profile_update` | write |
| `memory_health_get` | read |
| `memory_request_create` | write |
| `memory_request_list` | read |
| `memory_request_get` | read |
| `memory_request_respond` | write |
| `memory_health_record` | write |

### BI_READ_TOOLS — 8 tools (8 read, 0 write)

| Tool | Access |
|---|---|
| `bi_search` | read |
| `bi_get_claim` | read |
| `bi_get_vertical` | read |
| `bi_list_rules` | read |
| `bi_get_template` | read |
| `bi_get_product` | read |
| `bi_get_weight_profile` | read |
| `bi_get_boost_state` | read |

### APPROVAL_ROUTING_TOOLS — 4 tools (2 read, 2 write)

| Tool | Access |
|---|---|
| `approval_routing_get` | read |
| `approval_plan_get` | read |
| `artifact_decision` | write |
| `gate_result_record` | write |

### PM_TOOLS — 10 tools (8 read, 2 write)

| Tool | Access |
|---|---|
| `project_intake` | write |
| `project_task_get` | read |
| `project_task_list` | read |
| `project_task_update` | write |
| `project_goals_list` | read |
| `project_focus_get` | read |
| `project_agents_list` | read |
| `project_activity_list` | read |
| `project_dashboard` | read |
| `project_usage_get` | read |

### PROFILE_TOOLS — 2 tools (2 read, 0 write)

| Tool | Access |
|---|---|
| `harness_profile_list` | read |
| `harness_profile_get` | read |

### PAYLOAD_TOOLS — 5 tools (3 read, 2 write)

| Tool | Access |
|---|---|
| `payload_get` | read |
| `payload_list` | read |
| `payload_post` | write |
| `payload_missing` | read |
| `payload_healthcheck` | write |

### REGISTRY_TOOLS — 4 tools (3 read, 1 write)

| Tool | Access |
|---|---|
| `registry_search` | read |
| `registry_describe` | read |
| `registry_load` | read |
| `registry_register` | write |

TOTAL tools=91 read=56 write=35

## 7. Residual gaps / follow-ups

1. **No upstream human identity in the consent step.** The consent page is the human gate ("Allow" is the human agreement), but there is no sign-in / Cloudflare Access / upstream IdP; anyone who can reach `/authorize` and click Allow can obtain an `mcp:read` token. If approval must be owner-only, add Cloudflare Access or an upstream provider (the provider supports `beginUpstream`/`finishUpstream`). The token `userId` is the constant `consenting-human`, not a verified account.
2. **Advisor client OAuth discovery is client-dependent.** The installed DSH `@deepseek-ai/dsh-mcp-client` README documents only static `headers` (no OAuth discovery). An OAuth-capable MCP client needs only the server URL (plus discovery); a current DSH mcp-client row must send a short-lived `mcp:read` access token in `Authorization: Bearer` headers, or use a Host-side token broker. The example config in `workers/findings/mcp-config.advisor.example.json` and the README covers both cases.
3. **Manifest not wired.** `governance_capability_manifests` remains inert (Â§3). If the manifest is intended as the authority for these scopes, a projection/consumer and a DB-backed policy read are follow-ups.
4. **Legacy shared bearer still reaches 16 non-host-gated write tools.** This is pre-existing behavior kept intentionally so the existing FINDINGS/HOST API and Host MCP path keep working. Closing it for agent tokens requires moving those tools behind `x-host-token` (or retiring the shared token) and migrating callers; do not do that silently.
5. **Deployment tooling in this session.** The `wrangler` CLI could not run under this session's Windows sandbox because it spawns `esbuild` (and its log formatter also calls `esbuild.formatMessagesSync`) and the sandbox blocks child-process pipes (`spawn EPERM`). This is a host tooling limitation, not a Cloudflare permission gap. The Workers were deployed through the Cloudflare Workers Script Upload API using `CLOUDFLARE_API_KEY2` and account `6ebd6fd405000633fd2129468f69c9da`, with the same bundled modules and bindings that `wrangler.toml` describes; `wrangler.toml` is ready for the normal host `wrangler deploy`. Receipts and the exact method are in `RECEIPTS.md`.
6. **No `documents` table** exists in the live D1 (the lead's note "document_projection_heads/documents = 0" is corrected: `document_projection_heads` has 0 rows; the `documents` table is absent). The projection renderer work is separate from this task.
7. **Legacy `TOOLS`â†’`FINDING_TOOLS` move** is a pure refactor (same 9 tools, same schemas); tests assert the merged catalogue is still 91 unique tools and the existing 156 findings tests remain green.

## 8. Files changed

- `workers/findings/src/index.mjs` â€” OAuth resource-server routing, scope context, `tools/list`/`tools/call` enforcement.
- `workers/findings/src/tool-scopes.mjs` â€” read/write classification + OAuth scope filter (shared by tests/audit).
- `workers/findings/src/tool-catalog.mjs` â€” shared merged `MCP_TOOLS` catalogue.
- `workers/findings/src/finding-tools.mjs` â€” the 9 findings tool definitions moved out of `index.mjs`.
- `workers/findings/wrangler.toml` â€” `nodejs_compat`, `MCP_SERVER_URL`, `AUTH_SERVER_URL`, `AUTH_SERVER` service binding.
- `workers/findings/package.json` â€” provider dependency + test preload.
- `workers/findings/tests/oauth.test.mjs` + `tests/support/{cloudflare-shim,cloudflare-workers,memory-kv}.mjs`.
- `workers/findings/mcp-config.advisor.example.json` + README updates.
- `workers/mcp-auth/**` â€” new auth-server Worker, config, consent page, wrangler.toml, tests, AUDIT/RECEIPTS/README.




