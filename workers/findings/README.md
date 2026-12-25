# Race Team findings service

A Cloudflare Worker + D1 database for structured research findings. It exposes:

- REST: add / list / get / update / delete / classify / stats / import.
- MCP (stateless streamable HTTP): `add_finding`, `list_findings`, `get_finding`,
  `update_finding`, `delete_finding`, `classify_finding`, `finding_stats`,
  `import_findings`, `list_domains`.
- Auth: the legacy shared `Authorization: Bearer <FINDINGS_TOKEN>` (plus `x-host-token` for
  Host-only tools) **or** an OAuth 2.1 access token issued by the separate
  `race-team-mcp-auth` Worker (`mcp:read` for agents/advisor; see "MCP authorization (OAuth)").

## AI OS app registry (`/api/apps/*`, MCP `app_registry_*`, migration 0050 — PR #31 open; not merged/applied)

The DB-driven Apps catalog for the AI OS (owner decision O2, 2026-12-25: "AI OS app
registry first, with a runtime field"; the Cloudflare OS gadget runtime integrates
later). One small table in this same findings D1: no new DB/binding, no second
sandbox/runtime, no duplicate template catalog, no second lap store and no
`node_contract_json`.

**Status:** `feat/aios-app-registry-20261225` is **pushed to origin**; **PR #31 is open** at `Glaude-Gode-Harness/AI-OS-Governance` (base `main`; **not merged** — `origin/main`/live main remains `5bef95c`; F-6, state at task-30). Migration 0050 is **NOT applied**, nothing is deployed, no live D1 write. Template/project/runbook/payload fixtures exist only in tests. Reports: `verification/app-registry/REPORT.md`; hardening follow-up (task-28, RA-1..RA-7, migration 0050 unchanged): `verification/app-registry-hardening/REPORT.md`; F-1..F-6 follow-up (task-30, after review task-29): `verification/app-registry-f1/REPORT.md`; F-1b/F-3b follow-up (task-32, after review task-31): `verification/app-registry-f1b/REPORT.md`.

**Table (`app_registry`, migration 0050):** `id` (`app_<uuid>`), `slug` (unique, immutable),
`name`, `description`, `icon`, `project_id`, `owner`, `template_id`/`template_version`
(reference to an existing `appbuilder_templates` row — the existing 41-template catalog),
`settings_json` (opaque evolving JSON object), `runtime` (`surface-worker` |
`cloudflare-gadget` | `external` | `gated-node`), `url`, `canvas` (0/1), `status`
(`draft|active|paused|archived`), `visibility` (`private|project|authenticated|public`),
`lifecycle_state` (`draft|filled|validated|ready|executing|returned|accepted`),
`runbook_ref`/`payload_ref` (references to existing `runbooks` / `project_payload` rows),
`evidence_refs_json` (reference strings), `revision` (CAS), `created_by`/`updated_by`,
`created_at`/`updated_at`. DB CHECKs backstop the runtime enum, template pair, required
runtime url/runbook and JSON shape; the Worker validates the rest before any write.

**Runtime rules:** `external` → `url` required, absolute `https://` only; `surface-worker`
→ `url` required, `https://` or hardened root-relative `/path`; `cloudflare-gadget` → `url`
optional; `gated-node` → `runbookRef` required (existing ACTIVE runbook), optional
`payloadRef` (non-superseded); no node contract is stored.

**URL hardening (task-28 RA-1; task-30 F-1/F-4; task-32 F-1b):** absolute `https://` URLs refuse
credentials, whitespace, control characters, backslashes, dot segments (`.`/`..`, raw or
decoded), `//` in the **path**, and percent-encoded dot/slash/backslash (`%2e`, `%2f`,
`%5c`, including multi-encoded forms up to 8 decode layers; chains still changing after 8 decodes fail closed — F-1b) in the **path**; encoded dot-dot (`%2e%2e`), `%5c`,
encoded control characters and malformed percent-encoding (a first-pass invalid `%` escape)
are refused anywhere in an absolute URL. Other query escapes (e.g.
`?next=https%3A%2F%2Fexample.test%2Fhome`, `?x=%2f`, `?x=%252f`) and raw `//`/`.`/`..` or
literal URLs in the query/fragment are allowed — they are not path content (F-4). Encoded
literal percent (`%25`, `%2525`, …) is valid and accepted; a bare `%` that appears only
after decoding `%25` is not treated as malformed (F-1). Chains still changing after 8
decode layers are rejected fail-closed unless one more decode stops on a bare `%` from
`%25` (F-1b): repeated `%25` chains and shallow `%25`/`%2525` remain accepted; nested
literal-percent chains deeper than 8 layers fail closed.
Root-relative `/path` targets (only `surface-worker`, or an optional gadget/gated-node url
or icon path) require a raw path with a single leading slash, no `//` and no `.`/`..`
segments; encoded dot/slash/backslash (`%2e`, `%2f`, `%5c`), encoded control characters and
malformed percent-encoding are refused **anywhere** in the target (path, query, fragment —
stricter than absolute https). Raw `//`, `.`/`..` and literal URLs in the query/fragment are
not path content and are not rejected (F-4; consumers must not treat the query as a path).
Encoded literal percent (`%25`, `%2525`, …) is accepted (F-1); chains still changing after 8
decode layers fail closed unless one more decode stops on a bare `%` from `%25` (F-1b).

**Links validated in the same D1 (fail-closed, no new store):** `templateId` must exist in
`appbuilder_templates`; `projectId` in `project` — **PM `proj-<slug>` or legacy `P-<n>`**.
Register/update check format **then existence**, and archived rows are linkable because they
still exist (live D1: 26 projects = 1 `proj-*` + 25 `P-*`; point-in-time at 2026-12-25
02:04Z / re-read ~02:12Z: 16 `P-*` active and **9 archived** — `P-4, P-5, P-8, P-10, P-14,
P-16, P-17, P-18, P-20` — F-5). The **list filter `?projectId=` validates format only**: a
well-formed unknown id such as `P-999` returns `200` with zero rows, while register/update
return `400 does not exist in project` (F-5). `runbookRef` (`rb/<id>[@<version>]`) in
`runbooks` (active for gated-node; a pinned version must match); `payloadRef` (`ply_...`)
in `project_payload` (not superseded for gated-node). The registry creates or modifies no
template, project, runbook or payload.

**Routes (JSON, camelCase in/out; UTC ISO timestamps):**
- `GET /api/apps?status=&visibility=&runtime=&projectId=&q=&limit=&offset=` — list, `updatedAt` desc;
- `GET /api/apps/:idOrSlug` — one app (`app_` prefix selects id, otherwise slug);
- `POST /api/apps` — register (**Host-only**: `x-host-token`; 403 `host_token_required` without it);
- `PATCH /api/apps/:idOrSlug` — update (**Host-only**, `expectedRevision` CAS; stale → 409
  `cas_conflict` with `currentRevision`; duplicate slug on create → 409 `slug_conflict`).

`settings` and `evidenceRefs` are returned parsed; DB columns stay snake_case. `q` is a
literal, case-insensitive substring (`%`/`_` escaped; `?q=50%25` decodes to literal `50%`, and `?q=50%2525` to literal `50%25` — F-1). Unknown query params, body fields or
tool arguments are rejected 400 `validation_failed`; malformed percent-encoding in an
`id`/`slug` path segment is 400 `validation_failed` (never 500 — RA-4). `settings` must be
an object ≤64 KiB, depth ≤10; `__proto__`/`constructor`/`prototype` are refused. Credential-
looking settings keys are refused by a **name-based heuristic, not a DLP/secret scanner**:
after lowercasing and stripping `_`/`-`, exact credential names, credential suffixes
(`…Token`, `…Secret`, `…ApiKey`, `…Password`, `…PrivateKey`, `…KeyPem`, …) and credential-
stem + sensitive-qualifier patterns (`tokenValue`, `privateKeyPem`, `authorizationHeader`,
`passwordFile`, `secretValue`, `clientSecretValue`, `apiKeyValue`, `credentialRef`,
`authHeader`, `sessionCookieValue`, `bearerValue`, …) are refused; numeric bounds and config
names such as `maxTokens`, `minToken`, `maxOutputTokens`, `tokenBudget`, `tokenCount`,
`tokenLimit`, `apiKeyId`, `passwordHint`, `authMode`, `oauthClientId` stay allowed (RA-2).
Secrets must never be stored in the registry regardless of key name.

**Field hardening (RA-3/RA-5/RA-6/RA-7; task-30 F-2/F-3; task-32 F-3b):** `name` and `description` must be
printable single-line text — C0/C1/DEL control characters and the Unicode line/paragraph
separators **U+2028/U+2029** are refused, so the "single line" claim is accurate (F-2);
`icon` must be a safe key (`[A-Za-z0-9][A-Za-z0-9._+-]{0,63}`), a short **emoji/Unicode-
symbol glyph run** (1–8 code points: emoji/flags/keycap/ZWJ, `So` symbols like ★ ☕ ✓ ♥ © ®,
and non-ASCII `Sm`/`Sc` math/currency symbols like → ≤ ± ∞ € £ ¥), an `https://` URL or a
hardened root-relative `/path` — scheme-like values (`javascript:`, `data:`, `mailto:`,
`lucide:rocket`, …), `//…`, whitespace, control characters, ASCII letters and ASCII
punctuation (incl. `§`, `!`, `?`, `<`, `>`, `$`) are refused, **except `Emoji_Component`
keycap bases `#`/`*` (and digits 0–9), which are accepted literal glyphs (F-3b)**; keys
containing `:` are refused, and an icon key is stored/treated as literal text, never as a
URL (F-3); `projectId` accepts existing `proj-*`
and legacy `P-<n>` project ids; `x-actor` (REST writes) is trimmed and bounded to 1–64
characters (`[A-Za-z0-9][A-Za-z0-9@._:/-]*`; invalid → 400 before body parse/D1; default
`host`); REST write bodies are capped at **128 KiB** before JSON parse (streaming cap +
`Content-Length` pre-check; `settings` ≤64 KiB is enforced after parse).

**Auth (existing gates only — no new auth system):** reads sit behind the existing
`/api/*` findings bearer gate (REST) or the `/mcp` bearer / OAuth `mcp:read` gate (MCP
`app_registry_list`, `app_registry_get`). Writes are **Host-only**: MCP
`app_registry_register`/`app_registry_update` require the legacy `FINDINGS_TOKEN` MCP path
plus a valid `x-host-token`; OAuth `mcp:read` cannot list/call them; OAuth `mcp:write` can
list them but OAuth tokens never get `hostAuthorized`, so they are refused `host_only`
before validation, D1 or any write. The Host gate runs before argument validation and
before any D1 access. No browser D1 write path and no new approval table.

**Honest ACL limit:** the findings Worker has no end-user identity. `visibility` is
validated, stored and filterable, but per-user visibility enforcement belongs to the future
surface / `aios-api` Access layer; this Worker enforces only the existing service/agent
bearer read gate and the Host-only write gate.

**Residual limits (RA-8/RA-11, unchanged existing conventions):** reference-existence
checks are not transactional with the write (no SQLite FK; D1 single-writer small race —
documented residual); token compares mirror the existing `===` gates (not constant-time);
the settings key guard is a name heuristic (not DLP) and cannot detect a secret stored
under an innocuous key name. **Follow-ups:** hardening task-28 / review `RA-1..RA-7`
(`verification/app-registry-hardening/REPORT.md`); task-30 F-1..F-6 after review task-29
(`verification/app-registry-f1/REPORT.md`; `%25`, U+2028/U+2029/C1, icon wording/glyphs,
path-vs-query scope, archived count/list nuance, pushed/PR #31 state); task-32 F-1b/F-3b
after review task-31 (`verification/app-registry-f1b/REPORT.md`; fail-closed after 8 decode
layers, Emoji_Component `#`/`*` wording; PR #31 updated). Migration 0050 is unchanged.

**Migration 0050 numbering:** main ends at 0048; `0049_container_invocation.sql` is
reserved by the unmerged `feat/aios-container-invoke-20261224` branch, so this branch uses
0050 to avoid a duplicate prefix. The owner/Host applies it through the existing
`apply_migration` route (never from an agent session).

## Billing control plane — operator config, API keys, append-only request ledger, customer cost view (migration 0052)

The control plane is four plain modules (no framework, no new dependencies): `src/billing-config.mjs` (typed, namespaced, versioned middleware registry, scope validation, pinned-snapshot resolution, shipped defaults), `src/billing-derive.mjs` (pure derivation: declared predicate, tenant-scoped cache key + AI Gateway call plan, cost math, completion source, billable, first pass, customer projection, CSV), `src/billing-api.mjs` (admin + tenant + Host egress routes, auth boundaries, ledger writes, reconciliation, exports) and `src/billing-pages.mjs` (self-contained `/admin` and `/billing` HTML/CSS/JS).

Migration `workers/findings/migrations/0052_billing_control_plane.sql` is ledger migration 49 in the Worker migration directory: `0049` and `0050` are reserved by open PRs #29/#31 and `0051` is unused, so the control-plane migration takes `0052` without colliding. It is additive and replay-safe; it seeds one org (`org_default`), one acceptance seat (`seat_default`), one request class (`standard` v1) and config version 1. `db/` has no mirror of 0037–0052 (those live only in `workers/findings/migrations`). The migration and Worker routes are **not deployed or applied to live D1** by this change.

### Auth boundaries (mounted before the `/api/*` FINDINGS_TOKEN guard in `src/index.mjs`)

- `/admin` — static admin shell (no data). `/admin/api/*` requires `Authorization: Bearer <ADMIN_TOKEN>` (or `x-admin-token`); `ADMIN_TOKEN` is separate from `FINDINGS_TOKEN`, `HOST_TOKEN` and every tenant API key. `ADMIN_TOKEN` and the Host egress tokens resolve from a plain env string (tests/local) **or** a Cloudflare Secrets Store binding exposing async `.get()` (`src/billing-secrets.mjs`); see "Cloudflare Secrets Store credential seam" below. If neither resolves, the admin API fails closed with `503 admin_not_configured`. The unauthenticated `/admin` shell is static HTML with a strict CSP and contains no token, key, config or ledger data; every data read/write needs `ADMIN_TOKEN`.
- `/billing` — static read-only customer shell. No configuration surface; the only input is an API key field.
- `/v1/*` — tenant API. Authentication is **only** an issued API key (`Authorization: Bearer aios_...` or `x-api-key`). Keys are stored as a SHA-256 hash + display prefix; plaintext is returned once by `POST /admin/api/keys` and is never recoverable. Every request hashes the presented key and looks it up in D1 (no cache window), so revocation takes effect on the next request; `last_used_at` is the only field updated by use.
- `POST /admin/api/egress-dispositions` additionally accepts the Host pair (`Authorization: Bearer FINDINGS_TOKEN` + `x-host-token: HOST_TOKEN`).
- Existing `/api/*` routes are unchanged; admin tokens, tenant keys and Host tokens are not interchangeable with the findings bearer.

### Middleware config registry

20 variables (`GET /admin/api/config` returns the registry with type, scope, default, validator and description of effect). Unknown keys are rejected; values are typed scalars (no free-form JSON). Types: `model_id`, `integer`, `float`, `money`, `boolean`, `string` with range/pattern/allowed validators. Scopes: `global`, `per_request_class` (stored at `request_class:<id>`, `global` fallback), `per_org` (stored at `org:<orgId>`, `global` fallback). Every change requires `reason`, writes one immutable `middleware_config_audit` row (actor, at, previous value, new value, reason), bumps the global `middleware_config_version` and appends a full `middleware_config_snapshot`. A request pins `config_version` at creation and resolves pricing, ceilings and role routes from that snapshot for its whole life; a later change never alters an in-flight request or its quoted price.

Shipped defaults (config version 1): all seven role model routes (`router.model.classifier|researcher|analyst|builder|validator|tester|publisher`) are the single MoE model **`cloudflare-auto-router/auto`** (the Cloudflare AI Gateway Auto Router route — the only evidenced MoE entry point); `router.temperature=0`, `router.max_output_tokens=8192`, `gateway.id=default`, `gateway.cache_ttl_seconds=0`, `gateway.collect_log=true`, `cache.tenant_scoped=true` (only `true` accepted), `org.max_containers=4`; class `standard`: `request.max_attempts=3`, `request.max_retries=2`, `request.context_ceiling_tokens=1000000`, `request.max_containers=4`, `request.max_agent_slots=8`, `pricing.request_class.usd=10.00` (owner-configurable placeholder price, not an economic claim). `/admin` renders the admin config; `/billing` renders none of it.

### Request lifecycle (tenant API)

`POST /v1/requests` (scope `requests:create`; `Idempotency-Key` header or `idempotency_key` body required; scoped per **(org_id, env, idempotency_key)** — the same key in `test` and `live` is two independent requests) body `{stage, declared_predicate:{text, spec, version:1}, request_class?, containers_used?, agent_slots_peak?}`. `declared_predicate` is mandatory and validated at create (missing -> `400 predicate_required`; malformed/unparseable -> `400 predicate_spec_invalid`); the machine-checkable spec is a closed JSON criteria list (`sections_present`, `required_terms`, `min_citations`, `min_output_chars`). Replaying the same idempotency key with the same body returns the existing request (`200 replayed:true`); a different body is `409 idempotency_conflict`.

`POST /v1/requests/:id/call-plan` (scope `requests:report`) body `{role, prompt_hash, context_tokens?, containers_used?, agent_slots_peak?}` enforces the class/org ceilings **before** a call runs and returns the server-side gateway plan: `{gateway_id, model (from the pinned role route), cache_key: aios:<org_id>:<request_class>:<sha256(prompt_text)>, headers:{cf-aig-cache-key, cf-aig-collect-log, cf-aig-collect-log-payload:false, cf-aig-cache-ttl | cf-aig-skip-cache}, gateway_log_id_header: cf-aig-log-id, cache_status_header: cf-aig-cache-status, transport_only:true}`. Callers cannot supply `model`/`resolved_model` to call-plan (`400 model_is_server_side`).

`POST /v1/requests/:id/calls` (scope `requests:report`) records one internal call: `{role, prompt_hash, tokens_in, tokens_out, cache_read_tokens?, cache_write_tokens?, resolved_model?, gateway_log_id, cost_estimate_usd?, cost_actual_usd?, cache_key?, cache_hit?, outcome:'ok'|'error'|'timeout', failure_origin?:'provider'|'ours', failure_reason?, latency_ms?, context_tokens?, containers_used?, agent_slots_peak?, call_ref?}`. `tokens_in` is inclusive of cache-read/cache-write tokens. **Context ceiling (B1):** the ceiling is enforced on `max(context_tokens, tokens_in)` and an explicit `context_tokens < tokens_in` is rejected (`400 validation_failed`), so `context_tokens: 0` can never hide a large `tokens_in`; `tokens_in`/`tokens_out` are bounded at 10,000,000. **Replay (m1/m2):** `call_ref` replay runs BEFORE the open/closed check, so an identical retried report replays (`200 replayed:true`) even after the request closed or was held, while a new `call_ref` after close is `409 request_closed`. The replay fingerprint covers role, prompt hash, tokens in/out, cache read/write, effective context, containers, agent slots, `gateway_log_id`, outcome, cache hit, resolved model, failure origin/reason, cost estimate, explicit cost actual (and whether one was explicit) and latency; any mismatch is `409 call_conflict`. The server resolves the routed `model` from pinned config; `resolved_model` (required when the route is the Auto Router MoE model, since Auto picks among models) is the model that answered and is used for the `model_price` lookup. `gateway_log_id` is required and stored as an opaque reference only. A caller-supplied `cache_key` must equal the tenant-scoped key derived from org + class + prompt hash; a mismatch is refused (`400`, cross-tenant cache reuse). `cache_hit:true` (caller maps `cf-aig-cache-status: HIT`) requires `outcome:'ok'` and is stored as `outcome:'cached'`. `call_ref` makes call-report replay idempotent. A call that would breach a ceiling is **not** executed/recorded: the request is held.

`POST /v1/requests/:id/accept` (scope `requests:accept` + acceptance-authority key/seat) body `{rework_count?, containers_used?, agent_slots_peak?, note?}` accepts explicitly and closes the request; it requires a successful final call (last call `ok`/`cached`), otherwise `409 no_successful_completion` — a successful HTTP call report is never acceptance. `POST .../reject` (scope `requests:reject` + authority; `reason` required) closes rejected. `POST .../close` (scope `requests:report`; `result:'failed'|'aborted'`, `reason` required) closes failed/aborted. `POST .../class-change` (authority; `request_class`, `reason` required) records an approved logged class change, re-resolves ceilings/quote from the same pinned config version and logs `class_change_approved`; without it, exceeding the class ceiling holds the request. Provider errors that exhaust `request.max_attempts` or `request.max_retries` auto-close the request as `failed`; an authority can `accept` only after a successful retry within the ceiling.

Held requests are **not a fake 200** (owner brief: "successful HTTP with an unaccepted result is NOT a success"): the HTTP status is **409** and the body is `ok:false`, `error:'held_at_class_ceiling'`, `held:true`, `acceptance_result:'held'`, a named `blocker` (`class_ceiling:context_tokens|attempts|retries|containers|agent_slots`), `block:{dimension, limit, requested}`, `billable:false`, `customer_price_usd:0` and the ledger id/revision. The structured held disposition (named blocker + zero bill) is preserved. A held request cannot be accepted later (`409 request_closed`). This was a judgment call from review: previously held returned `200 {ok:true, held:true}` with the structured body; review recommended non-2xx or at least `ok:false`, so the response is now `409 {ok:false, error:'held_at_class_ceiling', held:true, ...}`.

**Accept recheck (M2):** acceptance re-evaluates the ceilings against the FINAL class, including the largest context any recorded call actually used (`max` of `request_call.context_tokens`). A request that ran above a ceiling under an approved class change and was then changed back to a lower-ceiling class is **held with a named blocker and zero bill** at accept; it cannot be accepted billable. (Failed/aborted/rejected requests are already zero-bill, so they are not reclassified.)

### Append-only request ledger (`request_ledger`) — the single billing truth

One effective row per request = highest `revision` in the `request_ledger_effective` view. Closing inserts revision 1; reconciliation appends a NEW revision (`supersedes_ledger_id` names the previous row) and never updates the old one. DB triggers reject UPDATE/DELETE on the ledger, calls, events, audit tables, config snapshot/version and egress dispositions; `request_ledger` insert triggers enforce the supersession chain and refuse a superseding revision that changes billing truth (`acceptance_result`, `billable`, `billable_reason`, `customer_price_usd`, `quoted_price_usd`, `equivalent_list_price`, `internal_calls_json`, attempts/retries/failures, predicate, ceilings, class, `created_at`, `closed_at`, etc.). **INSERT OR REPLACE cannot bypass them (M3):** SQLite's REPLACE deletes the conflicting row without firing DELETE triggers when `recursive_triggers=0` (the SQLite/D1 default), so every append-only/identity table (ledger, call, event, config audit/snapshot/version, admin audit, egress, api key, request, middleware config, org, seat, class, credential reference) has a `BEFORE INSERT` no-replace guard that aborts (`<table>_no_replace`) when a conflicting row already exists. `INSERT OR REPLACE` is refused; append-only tables accept only new rows, and mutable tables (`middleware_config`, `credential_reference`, `api_key.revoked_at/last_used_at`, `billing_request` state) use explicit UPDATE/INSERT paths. The 0052 seeds use `INSERT ... SELECT ... WHERE NOT EXISTS`, so replaying the migration inserts 0 rows and never trips a guard. There is no API path that UPDATEs or DELETEs ledger rows: `PATCH/PUT/DELETE` on `/admin/api/ledger*` and `/v1/requests/:id` return `405`; the only correction path is `POST /admin/api/ledger/:requestId/reconcile`.

Every row carries: `ledger_id, request_id, revision, supersedes_ledger_id, idempotency_key, org_id, env, key_id, seat_id, accepted_by, request_class, request_class_version, config_version, stage, declared_predicate_text/spec/version, predicate_recorded_at, first_call_at, containers_used, agent_slots_peak, context_ceiling, class_change_approved, internal_calls_count, internal_calls_json` (self-contained call snapshot: per-call role, routed model, resolved model, tokens in/out, cache-read/write tokens, gateway_log_id, cost estimate/actual/list, cache key/hit, outcome, failure origin/reason), `reconciliation_calls_json` (per-call invoice actuals), `attempts, retries, failure_count, failure_reasons_json, internal_cost_estimate, internal_cost_actual, reconciliation_delta, reconciled_at, reconciliation_source, provider_invoice_ref, equivalent_list_price, quoted_price_usd, customer_price_usd, acceptance_result, accepted_at, rework_count, first_pass, billable, billable_reason, latency_ms, completion_source, cache_key, cache_hit, blocker, reason, correction_reason, created_at, closed_at`. `created_at` identifies the ledger row's first close and is stable across superseding revisions (the reconcile time is `reconciled_at`); `accepted_by`/`accepted_at` are populated **only** for an accepted result (a rejection records the deciding `seat_id` and the rejecting key in `request_event`, with `accepted_by`/`accepted_at` null).

**Billable (derived in code, never hand-set):** true IFF `acceptance_result == 'accepted'` AND the predicate spec is valid and was recorded before the first internal call AND the request did not exceed its class ceiling without an approved logged class change AND `completion_source != 'our_retry'`. `billable_reason` names the failing clause (`acceptance_result:rejected|failed|aborted|held`, `predicate_spec_invalid`, `predicate_recorded_after_first_call`, `class_ceiling_exceeded_without_approved_change`, `completion_source:our_retry`) or `accepted_predicate_recorded_ceiling_respected`. `first_pass = accepted && attempts==1 && failure_count==0 && rework_count==0`. `customer_price_usd = billable ? quoted_price_usd : 0`.

**Costs (AI Gateway is transport only; never billing truth):**
- `internal_cost_estimate` = sum of per-call gateway estimates (null if any call has none; 0 for zero calls).
- `internal_cost_actual` = sum of per-call actuals: explicit `cost_actual_usd` where supplied, otherwise rate-derived from `model_price` effective at call time; null if any call is unpriced/unreconciled (never 0-filled). `reconciled_at` is set at close for a non-null actual (`reconciliation_source` `close_explicit_actual` or `close_provider_rate`); reconciliation appends a revision with `reconciliation_source='provider_invoice'`, `internal_cost_actual`, `reconciliation_delta = actual − estimate` (or null), `reconciled_at`, `provider_invoice_ref`.
- `equivalent_list_price` = per-call counterfactual at public list rates (`model_price` at call time); null when unpriced.
- `quoted_price_usd` is pinned at creation from the class-scoped `pricing.request_class.usd` in the request's pinned config version; config changes never alter it (an approved class change re-quotes from the same pinned version).

`POST /admin/api/ledger/:requestId/reconcile` body `{reason, internal_cost_actual_usd?, actuals?:[{seq, cost_actual_usd}], provider_invoice_ref?}` — exactly one of total/per-call actuals; per-call actuals must cover every recorded call (`400 reconciliation_incomplete` otherwise); appends a revision, logs `ledger_reconciled` and an `admin_audit` row, never changes billable/customer price/acceptance. Reconciliation works without gateway logs. Totals and per-call actuals are bounded to `0..1,000,000` USD (`roundUsd` returns null rather than Infinity/NaN for non-finite or overflowing input, e.g. `1e308`), so no `Infinity` can reach the ledger; out-of-range reconciliation is `400 validation_failed` with no revision written. A per-call reconciliation records the invoice per-call actuals in `reconciliation_calls_json`; a later **total-only** reconciliation clears `reconciliation_calls_json` to null so the row's total and its per-call detail can never disagree. Zero-call held/failed/aborted rows keep `reconciled_at` and `reconciliation_source` null. `created_at` is copied unchanged from the previous revision.

### Customer read-only view (`/billing`, `GET /v1/usage`, `GET /v1/usage/export.csv|json`)

Scope: `usage:read`. View: `{ok, org_id, currency:'USD', generated_at, summary, requests}`. `summary` is count-only (`requests_total`, `billable_requests`, `non_billable_requests`, `by_class:[{request_class, requests, billable_requests}]`) — no money, no counterfactual sum, no savings. Each request carries: `request_id, request_class, request_class_version, stage, units_requests:1, acceptance_result, billable, disposition, disposition_reason_code, disposition_reason, blocker, customer_price_usd, quoted_price_usd, equivalent_list_price_usd|null, equivalent_list_price_counterfactual, equivalent_list_price_note|null, latency_ms, rework_count, first_pass, accepted_at, created_at, closed_at, revision, currency`. It contains **no** token counts, no per-call model names, no attempts/failure reasons, no internal cost, no gateway log ids, no cache details, no running total or savings. `equivalent_list_price_usd` appears only beside a billable actual (`equivalent_list_price_counterfactual:true`) with `EQUIVALENT_LIST_PRICE_NOTE` ("Counterfactual: public list price of the model usage ... not your price and not summed across requests"); it is null for non-billable rows (no "saved you $X" framing). Every non-success has a disposition + reason (`rejected_not_billable`, `failed_not_billable`, `aborted_not_billable`, `held_ceiling_not_billable`); accepted-but-not-billable has `accepted_not_billable_*` reasons. `/billing` renders only this view; its only input is the API key field; there is no model selector, temperature, role mapping, advanced panel, token meter, capacity pool, overage or settings.

Exports reconcile exactly to the view: `GET /v1/usage/export.json` repeats the same `summary` and `requests` (+ `export:{format,schema:'customer_usage_export@1',exported_at}`); `GET /v1/usage/export.csv` has one row per view request with columns `CUSTOMER_EXPORT_COLUMNS` in the same order (null -> empty cell, booleans `true`/`false`). Filters (`request_class`, `acceptance_result`, `request_id`, `billable`, `from`, `to`) apply identically to view and both exports, and tenant usage/views are scoped to the key's `org_id` **and** `env`. **CSV formula injection (m6):** text cells beginning with `=`, `+`, `-`, `@`, tab or CR are prefixed with a single quote (`'`) in both customer and admin CSV exports (e.g. a reason `=HYPERLINK(...)` is exported as `'=HYPERLINK(...)`); numeric cells are not neutralized, so a negative `reconciliation_delta` stays a number. JSON exports keep the original un-neutralized values. Admin exports: `GET /admin/api/ledger/export.json|csv` (admin-only, includes internal fields; `env` filter; `include_superseded=true` for all revisions; effective rows reconcile to the customer view's request ids, `billable` and `customer_price_usd`). Admin exports are **never silently truncated (m5)**: all matching rows are fetched in pages (JSON carries `count`, `total`, `truncated:false`; CSV carries `x-export-rows`, `x-export-total`, `x-export-truncated:false`), and a match above the 100,000-row safety bound fails explicitly with `413 export_too_large` rather than returning a partial file.

**Env isolation (M1):** every tenant request load, list, call-plan/call/accept/reject/close/class-change, usage view/export, CSV/JSON export and idempotency lookup is scoped to the key's `org_id` and `env` (`test`|`live`). A test key cannot read, call on, accept, reject, close or class-change a live request (and vice versa): such requests are `404 request_not_found`. The same idempotency key in `test` and `live` creates two independent requests (`UNIQUE (org_id, env, idempotency_key)`), and tenant list/usage/exports never show the other env. Admin ledger/export can filter by `env`. The ledger and request rows still record `env`; tenant responses do not expose env-specific internals.

### Egress dispositions (Zero Trust default-deny log; no live ZT config)

`egress_disposition` (append-only) records denied container egress attempts as ledger-adjacent dispositions (a disposition may reference `org_id`/`request_id`; it never mutates the ledger). `POST /admin/api/egress-dispositions` (admin token **or** Host FINDINGS_TOKEN + `x-host-token`) body `{destination_host (bare host/IP), destination_port?, protocol?, reason (required), verdict?:'denied'|'would_deny', org_id?, request_id?, key_id?, rule_id?, policy_id?, source?:'zero-trust-gateway'|'host'|'worker'|'test', observed_at?}`, audited as `egress.disposition`. `GET /admin/api/egress-dispositions` returns dispositions plus the documented default-deny allowlist (`EGRESS_ALLOWLIST` in `src/billing-derive.mjs`: provider endpoints `api.openai.com`, `api.anthropic.com`, `generativelanguage.googleapis.com`, `api.deepseek.com`, `gateway.ai.cloudflare.com`; package registries `registry.npmjs.org`, `pypi.org`, `files.pythonhosted.org`, `github.com`, `codeload.github.com`). This Worker does not create, read or change live Zero Trust configuration; the Host/Zero Trust Gateway applies the policy and reports denied attempts here.

### Admin surface endpoints

`/admin` (shell), `GET/POST /admin/api/config`, `GET /admin/api/config/audit`, `GET/POST /admin/api/orgs`, `GET/POST /admin/api/seats`, `GET/POST /admin/api/request-classes`, `GET/POST /admin/api/keys`, `POST /admin/api/keys/:keyId/revoke`, `GET/POST /admin/api/credential-references` (Cloudflare Secrets Store metadata references only; secret values are refused), `GET /admin/api/ledger`, `GET /admin/api/ledger/:requestId`, `GET /admin/api/ledger/export.csv|json`, `POST /admin/api/ledger/:requestId/reconcile`, `GET /admin/api/routing` (server-side routing view + ledger-derived insights; `accepted_requests` counts distinct accepted requests per model, not accepted calls; routing is resolved from pinned config, gateway config is an input only), `GET /admin/api/audit` (append-only `admin_audit`: key issue/revoke, org/seat/class creation, credential-reference registration, reconciliations, egress dispositions), `GET/POST /admin/api/egress-dispositions`. Every admin mutation is audited: config changes in `middleware_config_audit`, all other mutations in `admin_audit`. Key issue/revoke/credential-reference audit detail stores only `key_id`/`prefix`/metadata — never plaintext, hash or secret value. Admin mutation responses carry `audit_id` so plain-language confirmations can cite it. Reads are authenticated but not audit-logged.

### Admin UX: chat-style operator console, credential cards and secure reveal

`/admin` includes a chat-style **operator console** (input + transcript, in-memory only) for the same audited actions as the forms: `help`, `list vars`, `set-var <key> <scope|-> <value> | <reason>`, `list keys` / `list connections`, `list credentials`, `issue-key <org> <env> <scopes|all> [authority|operator] [seat:<seat_id>] | <reason>`, `re-authorize-key <key_id> | <reason>`, `revoke-key <key_id> | <reason>`, `list ledger [org]`, `export ledger csv|json [org]`, `reconcile <request_id> <actual_usd> <invoice_ref|-> | <reason>`, `list audit`, `list egress`, `routing`, `create-org`, `create-class`, `clear`. Every action answers in plain language with its audit id. The console never receives plaintext key material: `issue-key` and `re-authorize-key` open a **secure reveal modal** (`#revealModal`), which is the only place `plaintext_key` is written; closing it clears the value. The transcript is never persisted (no localStorage; console writes no browser storage), and key issue/revoke audit detail stores only `key_id`/`prefix`/metadata. **Credential cards** show each customer API key as account/org, env, display prefix (never the full key), scopes, acceptance-authority/seat, status, last used, expires, with Issue / Re-authorize / Sign out / Revoke actions; `Re-authorize` issues a fresh replacement key (the old key stays active until signed out or revoked) and opens the reveal modal; `Sign out`/`Revoke` revoke immediately with a reason. A second cards group, **Connection credentials — Cloudflare Secrets Store**, shows provider/Host credential *metadata references* only (provider, account, secret_name, store, scopes, status, last used, expires, flow, remote) from `credential_reference`; the value lives only in Cloudflare Secrets Store and the Worker never calls the Secrets Store API. The customer `/billing` page stays bare: no console, no credential manager, no reveal panel, no key actions.

### Cloudflare Secrets Store credential seam (`src/billing-secrets.mjs`)

Cloudflare Secrets Store is the source of truth for provider and Host credentials (store `glaude-gode`, id `069bb93326014bbfb1de15fefd410972`). The Worker holds no account token and never calls the Secrets Store API; it reads a bound secret's async `.get()`. `resolveSecret(env, name)` resolves, in order: (1) plain env string `env[name]` (tests, local `.dev.vars`, existing string bindings); (2) per-secret binding `env.<NAME>_SECRET` / `env.<NAME>_STORE` exposing async `.get()` (Cloudflare `secrets_store_secrets` binding shape; a string or `{value}` result is accepted); (3) multi-secret `env.SECRETS_STORE` / `env.SECRETS` exposing async `.get(name)`. Unresolved → fail closed (`503 admin_not_configured` for the admin API; Host egress `401`). `ADMIN_TOKEN` and the Host egress tokens (`FINDINGS_TOKEN` + `HOST_TOKEN`) resolve through this seam; the existing `/api/*` guard still reads the plain env string (unchanged in this slice). Deploy shape (not applied):

```toml
[[secrets_store_secrets]]
binding = "ADMIN_TOKEN_SECRET"
store_id = "069bb93326014bbfb1de15fefd410972"
secret_name = "ADMIN_TOKEN"
```

and likewise `FINDINGS_TOKEN_SECRET` / `HOST_TOKEN_SECRET`. Existing store secrets are `workers`-scoped: AI Gateway BYOK needs `ai_gateway` scope added, and gatekeepers that currently read string env secrets need a small async `.get()` adapter before binding. `.secrets.env` is bootstrap/local only. Customer-issued API keys are deliberately **not** in Secrets Store (a recoverable copy would defeat one-time plaintext): they remain SHA-256 hash + prefix in D1. Provider connection flows (GitHub/Google/Cloudflare OAuth/PAT) are a separate credential-registry/connector process beyond this slice; these cards reference existing Secrets Store metadata and do not perform a provider authorisation flow.

### Tests

### Host-based root routing (pre-determined subdomains)

The pre-determined deployment subdomains map `/` to the control-plane pages (same HTML as the explicit paths):

| Request | Served |
|---|---|
| `https://admin.glaudegode.com/` (GET) | the `/admin` page (same `ADMIN_PAGE_HTML`; static shell, strict CSP, no data/token embedded) |
| `https://billing.glaudegode.com/` (GET) | the `/billing` page (same `BILLING_PAGE_HTML`; bare read-only customer view, no config/credential/console surface) |
| `https://<any-host>/admin`, `/billing` | the same pages as before (explicit paths keep working on every host) |
| `https://<any-host>/admin/api/*`, `/v1/*` | unchanged: `ADMIN_TOKEN` boundary / tenant API-key boundary respectively |
| `https://<default-host>/` | the existing findings root JSON (endpoint list), unchanged |
| `https://<unlisted-host>/` | the existing findings root JSON — only the two pre-determined hosts are special-cased |

POST to either host root is `405`. **Admin Access is external:** Cloudflare Access in front of `admin.glaudegode.com` is the operator gate; the Worker still requires `ADMIN_TOKEN` on every `/admin/api/*` call regardless of host (a request to `admin.glaudegode.com/admin/api/config` without the token is `401`). Tenant auth is unchanged: issued keys work via `/v1/*` on any host (including the billing host), and no admin/findings/Host token is accepted as a tenant key. The routing check lives in `src/index.mjs` (before the findings root JSON handler) and `src/billing-api.mjs` (`billingApi` handles host-root `/`). No deployment/DNS/Access configuration is changed by this commit.

### Independent-review hardening (PR #32 review: B1, M1–M3, m1–m7)

| Finding | Fix | Where |
|---|---|---|
| **B1** context ceiling bypass (`context_tokens:0` + `tokens_in:1.5M` recorded then accepted billable) | Ceiling enforced on `max(context_tokens, tokens_in)`; explicit `context_tokens < tokens_in` rejected `400`; `tokens_in`/`tokens_out` bounded at 10M; stored per-call `context_tokens` is the effective max | `billing-api.mjs` (`handleRequestCall`) |
| **M1** env not enforced (test key reads/accepts live request; idempotency collides; usage leaks) | Every tenant request load/list/call/accept/reject/close/class-change, usage view/export and idempotency is scoped by `org_id` **and** `env`; `UNIQUE (org_id, env, idempotency_key)`; admin ledger/export gains `env` filter; symmetric test/live tests | `billing-api.mjs`, `0052` |
| **M2** context ceiling not rechecked at accept (class-change-back exploit) | Accept rechecks the max recorded call context against the final class ceiling; breach → held (409) with named blocker and zero bill; test runs 1.5M under extended, changes back to standard, accepts → held, no billable row | `billing-api.mjs` (`handleAccept`) |
| **M3** `INSERT OR REPLACE` bypasses triggers with `recursive_triggers=0` | 15 `BEFORE INSERT` no-replace guards (ledger, call, event, config audit/snapshot/version, admin audit, egress, api key, request, middleware config, org, seat, class, credential reference); config/credential upserts use explicit UPDATE/INSERT; 0052 seeds use `WHERE NOT EXISTS` so replay works; test proves REPLACE refused and originals intact under `recursive_triggers=0` | `0052` (now 38 triggers), `billing-api.mjs` |
| **m1** call_ref replay after close/held | Replay check moved before the open/closed check; identical replay → 200 replayed even when closed/held; new call_ref after close → 409 request_closed | `billing-api.mjs` (`handleRequestCall`) |
| **m2** replay fingerprint gaps | Fingerprint now covers context tokens, containers, agent slots, failure origin/reason, cost estimate, explicit cost actual (and explicitness), latency, cache hit; per-call `containers_used`/`agent_slots_peak` columns added | `billing-api.mjs`, `0052` |
| **m3** reconcile `1e308` → Infinity | `roundUsd` returns null for non-finite/overflow; reconcile totals/per-call actuals bounded `0..1,000,000` USD; out-of-range → `400`, no revision; no Infinity can enter the ledger | `billing-derive.mjs`, `billing-api.mjs` |
| **m4** bookkeeping | `created_at` stable across revisions (copied + immutable in trigger); `accepted_by`/`accepted_at` only for accepted (rejection keeps deciding `seat_id`); total-only reconcile clears `reconciliation_calls_json`; zero-call held/failed/aborted `reconciled_at`/`reconciliation_source` null | `billing-api.mjs`, `0052` |
| **m5** admin export silent 10k cap | All matching rows fetched in pages; JSON `total`/`truncated:false`; CSV `x-export-rows`/`x-export-total`/`x-export-truncated:false`; >100,000 rows → explicit `413 export_too_large` (nothing returned); test exports 10,002 rows | `billing-api.mjs` |
| **m6** CSV formula injection | Text cells starting `= + - @ tab CR` prefixed with `'` in both customer and admin CSV; numeric cells untouched; JSON unchanged | `billing-derive.mjs` (`neutralizeCsvFormula`, `csvCell`) |
| **m7** `accepted_requests` counted calls | Counts distinct accepted requests per model | `billing-api.mjs` (`handleAdminRouting`) |
| **held 200** ("no fake 200s") | Held now `409 {ok:false, error:'held_at_class_ceiling', held:true, blocker, block, billable:false, customer_price_usd:0, ledger_id, revision, request}`; tests updated | `billing-api.mjs` (`holdRequest`) |

All review fixes are covered by new tests in `billing-control-plane.test.mjs` (`B1 + M2 context ceiling`, `M1 env isolation`, `M3 INSERT OR REPLACE`, `0052 replays cleanly`, `m1/m2 call_ref replay`, `m3/m4 bookkeeping`, `m5 admin export`, `m6 CSV formula injection`, `host-based root routing`) and existing tests updated for the held 409 response, `accepted_by` only-for-accepted, CSV neutralization comparison and distinct accepted-request counting.

`workers/findings/tests/billing-control-plane.test.mjs` (42 tests; part of the 212-test `npm test` suite) covers the 9 acceptance criteria and the E items, plus the independent-review fixes (B1, M1-M3, m1-m7) and host-based root routing: derivation unit tests, full migration chain + seed equality + DB trigger attacks, fresh-install/no-config-surface, key→request→call→accept costs, reject/failed/aborted/held/our-retry non-billable, idempotent replay, in-flight pinned config + audit row, revocation, every exposed path refusing UPDATE/DELETE + reconcile supersede, customer/admin CSV+JSON reconciliation, class ceilings (context/containers/agent slots/attempts/retries) + approved class change, gateway_log_id reference/survival, cache key tenant scoping + cache-hit-not-acceptance, estimate vs reconciled actual, server-side routing, egress dispositions, auth boundaries, scopes/authority/org scoping/expiry, page shells/self-containment, the admin console/credential-card/secure-reveal static checks, the Secrets Store binding seam + metadata-only credential references, explicit-0 context bypass + accept context recheck, test/live env isolation (reads, calls, accept/reject, idempotency, usage, exports), INSERT OR REPLACE guards under `recursive_triggers=0` + 0052 replay, call_ref replay ordering/fingerprints, bounded reconciliation + bookkeeping, >10k-row export with no silent truncation, CSV formula neutralization, distinct accepted-request counting, and admin/billing host root routing. `scripts/test-d1-read-indexes-sql.mjs` (4 tests) confirms all migrations apply from an empty database and the 0034 indexes survive.

## DB-governed Watchdog approval routing (migrations 0031–0032, modes and strictness)

`src/approval-routing.mjs` implements the DB-owned approval routing contract for the
Watchdog Host. It binds to existing 0025/0027 records (`approval_request`,
`decision`, `gate_result`, `task`, `project`) and adds only the records that did
not exist: `approval_routing_policy` (versioned rules + owner E2 approval),
`approval_plan_envelope` (one owner-approved plan per lap), `approval_plan_step`
(immutable per-step request/payload digest pins), `independent_decision_reference`
(delegated rt/reviewer decision bound to the pinned digest, signer identity, policy
and evidence refs) and `receipt_reference` (Host receipt readback). The additive
migrations are `db/0031_approval_routing.sql` and
`db/0032_approval_routing_plan_delegation.sql`. Migration 0032 retires the superseded
`arp-2026-12-1` draft and seeds `arp-2026-12-2` (`2026-12.2`) as a draft with a pending
E2 owner approval request `apr-policy-2026-12-2`, so no policy is active until the
owner approves it.

Host-only REST endpoints (bearer `FINDINGS_TOKEN` **and** `x-host-token`, same gate
as `/api/board/*`):

- `GET /api/approval-routing/policy` and `POST /api/approval-routing/policy`
  (create a draft policy + E2 owner approval request; the owner decision activates it
  and retires the prior active policy via DB triggers)
- `POST /api/approval-routing/resolve` — operation-class routing; unknown and other
  owner-reserved operations => `owner`. The plan-level rule routes `deploy_worker`,
  `apply_migration` and `create_resource` (provider `cloudflare`) to
  `delegated_reviewer` when strictness is `moderate`; the caller must supply an
  owner-approved plan and a pinned independent reviewer decision. It also returns the
  owner-set `mode` (`monitor`/`enforce`), `strictness` (`strict`/`moderate`) and
  `watchdogEnabled` read from `memory_settings.watchdog`. Missing settings fail closed
  to enforce + moderate.
- `GET/POST /api/approval-routing/plan-envelopes` — create/read a plan envelope
  with its immutable `approval_plan_step` rows; the plan digest is computed from the
  stored `planning_artifacts` kind=`plan` row and the owner approval is an
  `approval_request` scope `task`
- `GET /api/approval-routing/steps/by-request?requestId=...` — Host runner proof
  for one Watchdog request: pinned step, envelope, owner plan approval, latest
  independent decision and receipt
- `POST /api/approval-routing/independent-decisions` — record an agent decision
  bound to the pinned step digest; refuses self-review, wrong role position, digest
  mismatch, owner-reserved steps, stale policy, unapproved/expired plan and a second
  approve
- `POST /api/approval-routing/gate-results` — append-only gate result with
  independent reviewer check and per-task attempt increment
- `POST /api/approval-routing/receipts` — idempotent Host receipt reference pinned
  to the step request and digest
- `GET /api/approval-routing/readback` — policy + plan approval + step + independent
  decision + gate + task/stage + receipt rows from the DB

MCP `tools/list` adds `approval_routing_get`, `approval_plan_get`,
`artifact_decision` and `gate_result_record`. The two write tools are Host-only
(they require `x-host-token`); the DSH Host exposes `artifact_decision` /
`gate_result_record` agent tools that derive the signer session from
`exec.agent.id` and call these REST endpoints with the Host token. Owner plan/E2
approvals still use `POST /api/board/approval-decision` with the owner-only
`x-owner-approval: rt/owner` Host route; a delegated decision never transitions an
`approval_request`. The owner controls mode and strictness through the Harness
Supervisor watchdog settings (`memory_settings.watchdog`); mutations there are
Host-token gated. `strict` keeps privileged provider mutations individually
owner-approved; `moderate` allows the plan-level delegation; `monitor` is observe-only
and does not block. Tests: `tests/approval-routing.test.mjs` (includes owner-set mode
and strictness) and the DB trigger suite `scripts/test-approval-routing-sql.mjs`.

## BI ingestion (`bi.ingest` / `sync_templates`)

Host-authorised BI W7 ingestion endpoints (BI-SCHEMA-DESIGN.md §4), added with the
`BI_DB` binding to `platform-economics-bi` (`fe7ea3c5-6723-4be8-892a-3842ba508422`):

- `POST /api/bi/ingest` — body `{requestId, idempotencyKey, envelope}` where `envelope` is
  the W7 research envelope (`schema: bi-ingestion-envelope@1`, `envelopeType: ingest`,
  9 sourceDocuments / 177 passages / 177 evidence / 177 claims / 830 nodes / 830
  nodeVersions / 1383 edges / 1383 edgeVersions / 4 verticals / 79 verticalExamples /
  20 rules / 66 ruleSources / 2 ruleOwnerRefs in the verified staging fixture sha256
  `3c699525…`).
- `POST /api/bi/sync-templates` — body `{requestId, idempotencyKey, envelope}` where
  `envelope` is the template-sync envelope (`envelopeType: sync_templates`, exactly 41
  templateLinks / 543 templateKgAttachments plus 303 non-overlapping nodes and 452
  edges; staging fixture sha256 `1c823026…`).

Both require **both** the findings bearer (`Authorization: Bearer $FINDINGS_TOKEN`) and
the Host token (`x-host-token: $HOST_TOKEN`); an agent token alone gets 403. The Host
Watchdog runner calls them through `@local/dsh-watchdog-admin` `bi.ingest` /
`sync_templates` provider operations after owner approval; no agent mutation tool or
direct D1 access exists.

Validation is fail-closed before any write: schema/envelope type, unique ids, counts
match arrays, quote/sha256 hashes, source/passage references, graph endpoints, scope and
status enums, evidence statuses (envelope `unverified`/`partial` map to `observed`,
`proposal` to `inferred`; **no `verified` graph versions are accepted**), edge evidence
or explicit `change_reason` justification, ≤20 rules, rule sources, and — for template
sync — exactly 41 `race_team_findings.appbuilder_templates` rows with matching
`package_json_hash`/`source_hash`, no node overlap with the existing BI graph, and all
edge/attachment node references resolving. Validation failures return 422 with the
whole batch rejected.

Idempotency: `ingestion_runs.id` (= envelope `ingestionRun.id`) + `ingestionRun.digest`;
a completed run with the same digest returns `idempotentReplay: true`, a different digest
is a 409 conflict. Writes run in dependency order with `INSERT OR IGNORE` on stable IDs
and append-safe version rows, chunked through D1 `batch()`; `ingestion_runs` is marked
`completed` only after every chunk succeeds (`started` → `completed`/`failed`), so an
interrupted run is retried rather than trusted. Template sync also writes
`template_sync_runs` (`row_count: 41`, `snapshot_digest`) and a failed row on mismatch.

Normalisations recorded in the run notes/receipt: `source_documents.access_status`
(`readable-local` → `open`, partial-paywalled → `blocked`; original kept in
`access_note`), evidence_status mapping above, rule status `candidate_unverified` →
`draft` (rule node versions keep the original evidence status), vertical examples
`status: active` with original `evidence_status`/note in `example_json`, and a
placeholder `owner_statement` source row for `rule_sources` owner-directive references
(`source:owner-directive`) that are not in the extracted source documents.

**Deploy note:** the `BI_DB` binding and these endpoints are additive Worker code; a
Worker deploy that activates them is an owner-approved Host request and was not applied
by this change. Without `BI_DB` the endpoints return 503.

## Roles, runbooks and planning allowlist (S1 capability-repair)

`rt/worker` is now an accepted role across the findings Worker's role-scoped allowlists,
mirroring the existing `rt/lead`, `rt/researcher`, `rt/planner` and `rt/reviewer` entries:

- `src/runbooks.mjs` `ROLES` (long form) accepts `rt/worker`, so a runbook can target the
  worker role (`roleId: rt/worker`).
- `src/planning.mjs` `ROLES` (short form) accepts `worker`, so an assignment can be created
  with `role: worker`.

The Watchdog Host findings adapter (`@local/dsh-watchdog-admin`) gains three Host-only
operations that forward a staged payload to these existing Worker Host routes with bearer
+ `x-host-token`, then read back and return a redacted receipt:

- `role_create` → `POST /api/roles`
- `role_component_add` → `POST /api/roles/:id/components`
- `agent_seat_bind` → `POST /api/pm/agent/register` (binds an agent to an `agent_session`; payload `{agentId, sessionId, roleId, roleVersion, status, projectId}` → forwarded `{sessionId, roleId, projectId, agentId}`; validates the existing agent and role@version, enforces one seat per session, surfaces the project conflict as blocked, and reads back the `agent_session` row)

Each requires both tokens (an agent token alone gets 403) and fails closed on missing or
duplicate targets.

### Governed deployment path (owner-approved `deploy_worker`)

The findings Worker is redeployed only through the Watchdog Host `cloudflare`
adapter operation **`deploy_worker`** (owner-approved request + Host receipt), never
by an agent with credentials. Path:

1. Host config `cloudflare.workers["race-team-findings"]` (profile `cordis.patch.yml`,
   applied by the Host operator with owner approval) holds the allowlist:
   `root`, `mainModule`, `compatibilityDate`, `compatibilityFlags`, the exact
   `bindings` set (d1 `FINDINGS_DB` fdfa0143-…, d1 `BI_DB` fe7ea3c5-…, plain_text
   ENVIRONMENT=production, MCP_SERVER_NAME=race-team-findings, BI_READ_PRINCIPAL=bi-reader)
   and `keepBindings: [secret_text]`.
2. The owner-approved request has operation `deploy_worker`, target
   `{provider: cloudflare, resourceType: worker, resourceRef: "6ebd…/race-team-findings"}`
   and a `payloadRef` manifest (`schema: watchdog_worker_deploy@1`) bound by
   `payloadSha256`; the manifest repeats scriptName/resourceRef/mainModule/
   compatibilityDate/compatibilityFlags/bindings/keepBindings and lists every
   uploaded module `{path, sha256}` (relative to `root`).
3. The Host adapter verifies the manifest sha256/snapshot, that the manifest matches
   the allowlist exactly, that every module path is a safe relative path under the
   allowlisted root and its sha256 matches, and that only d1/plain_text bindings are
   present. It then calls the Cloudflare Workers Script Upload API:
   `PUT https://api.cloudflare.com/client/v4/accounts/{account_id}/workers/scripts/race-team-findings`
   with `multipart/form-data`: a `metadata` JSON part `{main_module: "src/index.mjs",
   compatibility_date: "2026-12-12", bindings: [... including plain_text BI_READ_PRINCIPAL=bi-reader], keep_bindings: ["secret_text"]}`
   plus one `application/javascript+module` part per module path (relative ES-module
   imports resolve inside the uploaded module set). `keep_bindings: ["secret_text"]`
   preserves the existing FINDINGS_TOKEN/HOST_TOKEN secrets; secret values are never
   in the manifest, request or receipt. The adapter uses `CLOUDFLARE_ACCOUNT_ID` /
   `CLOUDFLARE_API_TOKEN` Host-side refs only.
4. Before/after evidence records the manifest sha256, module hashes/bindings
   allowlist checks and the Cloudflare upload response (script id/etag); the previous
   Worker version stays available for an owner-approved rollback redeploy.
   Requires no `nodejs_compat` flag (the Worker uses pure-JS SHA-256).

Deployment of this binding/routes (and the read API below) requires the
owner-approved `deploy_worker` request (not applied yet); one Worker deploy activates
`BI_DB`, `/api/bi/*`, and the read API. After deploy verify: `GET /health` 200;
`/api/bi/ingest` without a host token 401/403; a read with a valid `bi.read` principal
returns `schema_version: bi.read@1`, and without a principal/grant returns 403. Then the
owner-approved BI principal seed apply_migration, `bi.ingest` and `sync_templates` Host
requests against the live BI D1.

### BI read API / MCP (implemented, not deployed)

`workers/findings/src/bi-read.mjs` implements the scoped read surface from
`docs/plans/BI-READ-API-MCP-PROPOSAL.md` against `env.BI_DB` only (read-only; no
cross-DB query):

- HTTP `GET /api/bi/read/{search,claim,vertical,rules,template,product,weight-profile,boost-state}`
  (bearer FINDINGS_TOKEN; `POST` → 405) and the same eight tools on the existing
  `/mcp` server: `bi_search`, `bi_get_claim`, `bi_get_vertical`, `bi_list_rules`,
  `bi_get_template`, `bi_get_product`, `bi_get_weight_profile`, `bi_get_boost_state`.
- Principal: `env.BI_READ_PRINCIPAL` (wrangler var `bi-reader`) is resolved to an
  active `principals` row; it must have `bi.read` via `principal_roles` +
  `role_permissions` (non-expired). Missing/unconfigured/disabled/no-permission →
  403. The findings bearer alone is not a BI identity.
- Scope is applied in SQL: any `bi.read` principal may read `global` rows; a
  `vertical`/`product`/`profile` grant (or a global `*` grant) is required for scoped
  rows and direct lookups; edges returned for a claim are scope-filtered and never
  expand the caller's scope. Out-of-scope or missing rows return an explicit
  `unknown` (`out_of_scope` / `not_found`), never an inferred value.
- Every response includes `schema_version: bi.read@1`, `scope`, `as_of`,
  `citations`, `unknowns`, `status` (`ok`/`partial`/`unknown`). `bi_list_rules` caps
  at 20 with sources; `bi_get_weight_profile` and `bi_get_boost_state` are
  read-only; unknown/unverified data is explicit.
- Ingestion now also writes `claim_citations` from `claims[].evidence_ids` (role:
  claim→supports, explanation→context, example→example, proof→proof), so
  `bi_get_claim`/`bi_search` citations resolve to source URL, locator, quote,
  quote_sha256 and mapped evidence_status.
- Owner provisioning (not applied; owner-approved DB write when awake): the seed SQL is
  `workers/findings/seed/bi-principal-seed-20261216.sql` (idempotent INSERT OR IGNORE):
  principal `principal:bi-reader` (service, subject `bi-reader`, active), role
  `role:bi.reader` (`bi.reader`), `role_permissions('role:bi.reader','bi.read')`, and
  `principal_roles('principal:bi-reader','role:bi.reader','global','*','rt/owner',…)`.
  The initial grant is global `*` (all scopes); narrow it by replacing the
  `principal_roles` row with vertical/product/profile grants if the owner prefers.
  Apply it through the governed path as an owner-approved Watchdog **apply_migration**
  request against `platform-economics-bi` (payload/file `migration:` resourceRef =
  `/home/jason/src/AI-OS-Governance/workers/findings/seed/bi-principal-seed-20261216.sql`
  under the existing `migrationRoots` `/home/jason/src/AI-OS-Governance`; include
  `migration_sha256:<64-hex>` and `schema_objects:33_tables_4_views_14_triggers`; the
  adapter verifies unchanged schema counts + pre/post export; no schema objects change)
  plus the owner-approved Worker deploy that sets the `BI_READ_PRINCIPAL` var
  (`bi-reader`). Until both land the read endpoints return 403/503.

### BI FTS retrieval (O3, 2026-12-25; stable-id re-key 2026-12-25)

`bi_search` uses a derived D1 FTS5 index (`bi-migrations/0001_bi_search_fts.sql`) as a
candidate prefilter, then keeps the original LIKE predicate and SQL scope/status filters
on the base tables so the match set stays exact and ACL/citation/unknown semantics are
unchanged.

- Index: four `trigram` FTS5 tables (`bi_fts_claims`, `bi_fts_rules`, `bi_fts_evidence`,
  `bi_fts_templates`) keyed on the entity's **stable TEXT id** (`claim_id UNINDEXED`,
  `rule_id`, `evidence_id`, `template_id`) — **never base-table `rowid`**, which can
  change on REPLACE/bulk rebuild/VACUUM and would risk returning the wrong row. Kept in
  sync by ten triggers on `claims`/`rules`/`evidence`/`appbuilder_template_links`
  (insert/update/delete by id; UPDATE also fires if the base id changes) and backfilled
  from existing rows.
- **Derived copy, not "no second store":** contentful FTS5 stores the indexed text in
  `_content` shadow tables as a derived copy; the base tables remain the single source of
  truth/authority. No second authoritative graph/claims/edges/ACL; contentful mode is
  chosen for simple delete-by-id/backfill/rollback (external-content/contentless is a
  possible later optimization).
- **Write dependency (accepted risk):** the triggers run inside base-table write
  transactions, so base writes on those four tables depend on FTS health; corruption or a
  missing FTS table can make base writes fail until repaired. Rollback drops the triggers
  first, then the FTS tables, restoring independent base writes; recovery is SQL
  rollback + re-apply/backfill.
- Query path: FTS5 phrase (the user string is quoted, so FTS operators are literal) ->
  join base rows by stable id -> original LIKE check -> scope/status/limit. The FTS path
  ranks by `bm25()` with the original ordering as tie-break; the LIKE-only path keeps the
  original ordering.
- Staleness/count guard: before using FTS, each group compares its FTS row count with its
  base-table count; on divergence that group falls back to LIKE with
  `fallbackReasons` including `fts_count_mismatch` (partial/empty staleness cannot
  silently drop rows). A missing/unsupported FTS table yields `fts_unavailable`.
- Other LIKE fallbacks: queries shorter than 3 chars or containing non-ASCII/control
  characters use LIKE directly (trigram minimum + exact Unicode case semantics); if FTS
  returns no rows, the affected group falls back to LIKE (`fts_empty_fallback`, so a
  stale index cannot turn a match into `unknown`/`no_match`).
- `bi_search` adds an additive `retrieval` field: `{ mode: 'fts'|'like'|'mixed',
  groups: {claims,rules,templates,evidence}, fallbackReasons: [...] }`. Response
  envelope, citations, scope, `unknowns` and `status` are unchanged.
- Migration ownership: this file is for `BI_DB` (`platform-economics-bi`) only and is
  applied through an owner-approved Watchdog `apply_migration` request, not the
  findings `migrations/` chain and not `wrangler d1 migrations`. Expected schema counts
  after apply are `57_tables_4_views_24_triggers`; see
  `workers/findings/bi-migrations/README.md` for the owner map, the stable-id design, the
  Host export prerequisite (PR #46 head `634d708`: virtual-table-safe
  `dump_options.compatibility = sqlite3_cli_only`, post-export gating, rollback pre-apply
  export; `sqlite3_cli_only` dumps are forensic-only, owner-accepted risk, recovery =
  SQL rollback + re-apply; normal-table + trigram-index alternative), and the
  `0001_bi_search_fts.rollback.sql` rollback (exercised apply→rollback→re-apply on a
  scratch DB). PR #30 (this branch) and PR #46 (Host adapter) are a pair.

### Status normalization map (reviewers)

The W7 staging envelopes use status labels that are not all in the live DB CHECK
enums. Ingestion maps deterministically; nothing becomes `verified`, and original
values are preserved where a column exists:

| Envelope field / value | Stored as | Preserved / evidence | Why |
|---|---|---|---|
| `sourceDocuments[].access_status` `readable-local` | `open` | original in `source_documents.access_note` (`original access_status: readable-local`) | DB CHECK only allows open/blocked/licensed/unknown |
| `sourceDocuments[].access_status` `partial-paywalled/index+Crossref-metadata-only` | `blocked` | original in `access_note` | paywalled/partial access is not open |
| `evidence[].evidence_status` `unverified`, `partial` | `observed` | aggregate counts in `ingestion_runs.notes.normalizations.evidenceStatus` (no per-row column) | DB CHECK lacks unverified/partial; `observed` never means verified |
| `evidence[].evidence_status` `verified` | **rejected (422)** | — | ingestion never writes verified evidence/relationships |
| `verticalExamples[].evidence_status` `proposal` | stored verbatim in `vertical_examples.example_json.evidence_status`; row `status = active` | `example_json` also keeps `source_item_id`, `source_refs`, `note` | example rows have no evidence_status column; proposal status is not lost |
| `rules[].status` `candidate_unverified` | `draft` | original evidence status/weights/notes remain in the staged rule node versions; `rules.rationale = notes`, `rules.owner = joined owner_refs`, `rules.title` = rule node label (≤200 chars) | rules CHECK allows only draft/active/retired; candidates stay draft |
| `rules[].evidence_status` / `weights` | not columns in `rules` | carried in the graph node versions (e.g. `evidence_status_extraction`, `weights`) and `rx` edges; `weights` is null in the W7 fixture | preserve without inventing a rules column |
| `ruleSources[].source_document_id = source:owner-directive` | placeholder `source_documents` row `source:owner-directive` (`source_kind=owner_statement`, `access_status=unknown`, `metadata_source=bi-ingest:rule_sources_placeholder`) | counted in receipt as `syntheticSourceDocuments: 1`; envelope `sourceDocuments` stays 9 | `rule_sources.source_document_id` is a FK and the owner directive is not one of the 9 extracted documents |
| `ruleOwnerRefs` | `rules.owner` comma-joined (rule 20: both refs) | `ruleOwnerRefs` count in receipt; no dedicated table | no rule_owner_refs table in the live schema |
| `ingestionRun.status` `staged` | `ingestion_runs.status` lifecycle `started` → `completed` (or `failed`) | `counts_json` holds runtime counts (incl. syntheticSourceDocuments), `digest` = envelope run digest | run lifecycle must reflect Host execution, not staging |
| `claims[]` `evidence_ids` | `claim_citations` rows (claim_id, evidence_id, citation_role: claim→supports, explanation→context, example→example, proof→proof) | source URL/locator/quote/quote_sha256/evidence_status resolve through `evidence` | citations must be queryable by read API |
| `claims[]` other extra fields (`original_kind`, `extraction_metadata`) | not in `claims` columns | carried by the graph (claim node `node_id`, `supported_by` edges, node version `properties_json` with `original_kind`) | `claims` table is the core projection; graph keeps provenance |

## Host-mediated Advisor plan delivery — `POST /api/pm/relay/send` (T-694)

Host-only route with the same auth as every `/api/pm/*` route (`Authorization: Bearer
<FINDINGS_TOKEN>` plus `x-host-token: <HOST_TOKEN>`); it is NOT in the Shell browser
proxy allowlist and has no agent/MCP tool. It is the missing host-mediated Watchdog
relay send for the Desktop PM Advisor: the Host (not the Advisor) delivers the plan/
blocker summary to the assigned owner session.

Request body (strict allowlist; any `sender*` or `from` field is rejected — sender
identity is always the Watchdog):
`{ recipientAgentId (required; relay agent id = DSH session id), correlationId (required; idempotency key), body (required, <=8000 chars), subject?, originSession?, originSurface?, taskId?, assignmentId?, metadata? }`

Insert into `watchdog_relay_messages` per `integrations/WATCHDOG-RELAY.md` §2.5:
`id` relay_<uuid>, `thread_id`=correlationId, `sender_kind='watchdog'`
(`sender_agent_id` NULL per CHECK), `recipient_kind='agent'`,
`recipient_agent_id`=recipientAgentId, `source='system'`, `source_ref`=correlationId,
`status='queued'`, `review_status='not_required'`, `metadata_json` =
`{originSession, originSurface, correlationId, taskId, assignmentId, ...}`. The
AFTER INSERT trigger `trg_wrm_event_insert` writes the
`watchdog_relay_message_events` `created` audit row. The existing DSH relay poller
(`idx_wrm_poll`, queued agent rows) delivers to a live agent or leaves the row queued
while the agent is offline.

Idempotency: `uq_wrm_source_ref(source, source_ref)`. A replay with the identical
payload returns 200 `{replayed:true, relayId, ...}` without a duplicate row/event; the
same correlationId with a different recipient/subject/body returns 409
`relay_correlation_conflict`. First insert returns 201
`{ok, relayId, correlationId, recipientAgentId, status:'queued', reviewStatus:'not_required', replayed:false, audit:{id,event,actor,at}}`.
Errors: 401 `unauthorized`, 403 `host_token_required`, 400 `validation_failed`, 409
`relay_correlation_conflict`, 500 `relay_insert_failed`.

## Data model

Every finding is one documented rule/value with: `title`, `rule` (claim),
`whyItMatters` (importance), `exampleDifference` (how it changes output/quality/
speed/transparency/control), `productDomain`, `valueCategories`, `evidence[]`
(source type, URL, exact quote, location), `recommendation{action,what,why}`,
`impact` 1–5, `effort`, `confidence`, `sourceMaturity`, `risks`, `relatedFindings`,
`status`. Evidence is stored separately and returned with `get`.

## Harness-profile registry (`/api/profile/*`, migration 0038)

Governed Harness-profile registry in the findings D1: tracks user profiles and harness
profiles, reserved ports, desired vs observed checkout SHA, and health. Schema revised
per Cloudflare peer review. This slice is **governance only** (migration + Worker routes +
tests).

### Routes (all JSON, camelCase, UTC ISO timestamps)

- `GET /api/profile/harness?user_id=&host=&lifecycle=&limit=&offset=` — list profiles
  (newest first) with each profile's current active port row (`reserved`/`running`) and
  latest run. Filters by `user_id` (owner), **not** `created_by`. Bounded (`limit` default
  50, max 200).
- `GET /api/profile/harness/:id` — one profile plus its port rows and recent runs.
- `POST /api/profile/harness` — register / update / retire (Host-only). Body:
  `{id?, user_id, name, role, host, profile_dir, desired_checkout_path?, desired_checkout_sha?,
  lifecycle?, superseded_by?, port?, expectedRevision?}`. Create (no `id`) mints a ULID id;
  update (`id` present) requires `expectedRevision` CAS. Validated values: `name` single-line
  ≤64; `role` ∈ `admin|staging|dev|worker|advisor`; `host` ∈ `wsl|windows|macos`; `port`
  integer 1..65535; `lifecycle` ∈ `active|retired|superseded`; `desired_checkout_sha` 40-hex.
- `POST /api/profile/harness/:id/run` — insert a run observation
  (`observed_checkout_path/sha`, `health` ∈ `healthy|failed|running|unknown`, `port`,
  `started_at`/`last_heartbeat_at`/`ended_at`/`error`). When `health='running'`, the matching
  port row is set `state='running'`.

### Auth

The Worker bearer gate (`Authorization: Bearer FINDINGS_TOKEN`) runs first for every
`/api/*` route in `index.mjs`. Reads (`GET`) therefore need only the bearer token; writes
(`POST`) additionally require `x-host-token` (Host-only — no agent self-write). Missing host
token on a write returns `403 host_token_required`; missing/invalid bearer returns `401`.

### Free-port insert-and-catch contract

Port allocation is **insert-and-catch, never check-then-insert**: the `INSERT INTO
harness_profile_port` hits the partial unique index `ux_profile_port_active (host, port)
WHERE state IN ('reserved','running')` and the resulting unique violation is typed
`port_conflict` (409). The profile identity `UNIQUE(host, user_id, name)` violation is typed
`profile_conflict` (409). The two are distinguished by the constraint/column names in the
error message. Updates use a revision CAS; a mismatch returns `cas_conflict` (409).

### Retire / release semantics

Retiring (`lifecycle='retired'`) sets the profile lifecycle **and** releases its active port
(`state='released'`, `released_at` set), so the `(host, port)` slot becomes reusable.
`superseded_by` records a promotion edge and forces `lifecycle='superseded'` (which also
releases the active port). Allowed values are enforced in the Worker, not via CHECK
constraints, to keep D1 simple.

### Follow-ups (not in this repo/slice)

The findings-mcp MCP read tools for this registry and the `wrangler d1 migrations apply`
deploy step are a **separate follow-up**; this slice ships the migration file, the Worker
routes, and the tests only.

## Container invocation (`container_invoke`, migration 0049 — owner-approved, not applied)

`container_invoke` is the thin structured MCP boundary from one existing runbook step to the
Pingora AI OS gateway container (`pingora-aios-gateway`). It is one tool on this existing findings
MCP server — no second MCP server, no gate engine, no new lap store. Raw `/v1/responses` is never
exposed as the product contract. Design: `verification/container-engine/MCP-BOUNDARY.md`; readiness:
`verification/lead/container-invoke-readiness.md`; approved contract: `verification/container-engine/MCP-BOUNDARY.md`.

**Status:** branch-only (`feat/aios-container-invoke-20261224`; pushed, **PR #29 open, not merged**).
Not deployed, no live D1 write, no secret set, migration 0049 not applied. The `pingora` endpoint row
and `container:pingora-aios-gateway` Lap 0 token exist only in the test fixtures.

**Owner decisions (2026-12-24):** the `container_invocation` table (migration 0049) is **approved**
for idempotency/receipts; `container_invoke` is **Host-only**: it requires the legacy
`FINDINGS_TOKEN` MCP path plus a valid `x-host-token` (`hostAuthorized`); production
`race-team-findings` D1 is the source of truth for the runbooks/`project_payload`/`container_invocation`
records; the experimental chat preview comes first. Owner-approved contract deviations below:
`receiptRef = container_invocation:<callId>`, additive `internal_error` and `host_only` error codes,
presence/shape-only output validation (not type or truth validation), and the capabilities wording.

**Registration:** tool catalogue (`src/tool-catalog.mjs`), dispatch (`src/index.mjs`) and scope
(`src/tool-scopes.mjs`). It is a **write** tool (it calls the model and records the idempotency /
receipt row) and it is **Host-only**:

- OAuth `mcp:read` tokens cannot list or call it (write-scope filter; `insufficient_scope`).
- OAuth `mcp:write` tokens (Host-allowlisted clients only) can list it, but OAuth tokens never get
  `hostAuthorized` — even if they send `x-host-token` — so the handler refuses them with `host_only`.
- The legacy `FINDINGS_TOKEN` MCP path must send a valid `x-host-token` (`hostTokenOk` in
  `index.mjs` sets `hostAuthorized`); without it, or with `HOST_TOKEN` unset, the call is refused
  with `host_only` **before envelope validation, any D1 read or any gateway fetch**.

**Handler (`src/container-invoke.mjs`), in order:**

0. **Host gate (before everything else):** `hostAuthorized !== true` → `host_only`
   (`container_invoke is Host-only: the legacy FINDINGS_TOKEN MCP path plus a valid x-host-token is
   required`). No envelope processing, D1 read or gateway fetch happens for an unauthorized caller;
   even a malformed envelope from an unauthorized caller is refused as `host_only`.
1. Envelope validation before any D1 read or gateway fetch: `runbookId`, `stepKey`, `callId`,
   `input` (object, not a prompt string), optional `payloadId`/`taskId` (one required), optional
   `instruction` (≤2000), `model`, `capabilities`, `maxOutputTokens`; `additionalProperties:false`
   (no caller URL/headers/body). Invalid → `invalid_input`, zero D1 calls, zero fetches.
2. Config checks before D1: `AIOS_GATEWAY_CLIENT_TOKEN` (missing → `upstream_unavailable`), model
   from `model` or `AIOS_GATEWAY_MODEL` (optional `AIOS_GATEWAY_MODELS` comma allowlist; optional
   `AIOS_GATEWAY_TIMEOUT_MS`, default 60 s).
3. D1 resolution: runbook active (`unknown_runbook`), active step (`unknown_step`), step's endpoint
   must be the active `pingora` row with transport `streamable-http` and `container_invoke` in its
   `tools` (`endpoint_not_container`); the gateway URL is built from that row only
   (`https://…/v1/responses`; no http, credentials, query or hash). The step's gate
   (`unknown_step` if missing) supplies `runbook_gates.output_schema` (`{ schema, required[] }`);
   a missing/malformed output schema fails closed as `invalid_output` before any fetch.
4. Lap 0: `project_payload` by `payloadId`, or the latest **active** payload
   (`draft|posted|valid|invalid|blocked`) for `taskId`. `taskId` never falls back to a superseded
   row: if the task has no active payload (missing, or only superseded rows), no row is selected
   and the error says "no active Lap 0 record" (with `missingResources`, `missing_resources`). A
   `payloadId` naming a superseded row is refused explicitly ("is superseded"). The selected row's
   phase `0.resources` must include `container:pingora-aios-gateway`; otherwise
   `missing_resources` with `missingResources`. No new lap table.
5. Capabilities: requested `capabilities` must be a subset of the step's existing
   `runbook_steps.plugin` grant, and the step's endpoint row must declare `container_invoke` in
   `runbook_endpoints.tools`; extras → `invalid_input`. The grant may be the current
   comma-separated list (`list_domains, classify_finding, bash`) or a stored JSON array of strings
   (`["list_domains","classify_finding"]`); tokens are trimmed and empty tokens ignored. A
   malformed JSON array or a non-string token fails closed (`invalid_input`, before any fetch;
   even when no capabilities are requested). Granted capabilities are passed to the model as
   declared context only; this handler does not execute a tool loop and sends no tool definitions
   (tool execution stays control-plane/worker work).
6. Idempotency (`container_invocation`, migration 0049): canonical input digest (SHA-256 over
   sorted-key JSON including `callId`, payload/task ref, input, instruction, model, capabilities,
   maxOutputTokens). Same `callId` + same digest replays the recorded result with no second gateway
   call; same `callId` + different digest → `idempotency_conflict` before any fetch. Only validated
   successes are recorded, so a transient failure can be retried with the same `callId`.
7. Gateway call: `POST <D1 url>/v1/responses` with `x-aios-gateway-token` from
   `AIOS_GATEWAY_CLIENT_TOKEN` only (no caller credentials, no `Authorization`), server-composed
   Responses body (`model`, `instructions`, structured `input`/`output_schema`/`capabilities` as
   JSON user content, `text.format` schema built from `{schema, required}` with each property an
   empty schema `{}` — **no types** — `store:false`, optional `max_output_tokens`). Non-2xx →
   `upstream_unavailable` with the HTTP status only; fetch failure/timeout → generic
   `upstream_unavailable`; raw upstream bodies are never read/echoed.
8. Output: extract assistant text from the Responses payload (REST `output[].content[]` or
   `output_text`), accept optional code fencing, parse JSON, then check **presence/shape only**
   against the gate `runbook_gates.output_schema`. That D1 value is a schema **name** plus a
   **required-key list** (`{ schema, required[] }`), not a full JSON Schema: the check requires a
   JSON object, every `required` key present and non-null, and `schema` to equal the gate name when
   present; arrays/empty values are allowed. Types, nested shapes, formats, value semantics and a
   step input-contract schema are **not** checked. `buildResponsesRequest` sends each required
   property as `{}` (no type), so the model is not type-constrained either. This is **not**
   JSON-Schema validation, **not** type validation and **not** claim-truth validation;
   `outputSchema` in the result is only the gate schema name, and `output` must not be read by
   downstream consumers as schema-validated data. They must do their own type/contract checks and
   evidence re-resolution; gate verdicts stay with the existing runbook gates and independent
   review (G5). Failure → `invalid_output` naming only schema/field names, never raw model text.
9. Receipt: `{ endpointKey, transport, status, latencyMs, at, receiptRef }` with
   `receiptRef = container_invocation:<callId>`; plus `result_json`/`receipt_json`,
   `upstream_status`, `latency_ms`, `input_digest` and timestamps in `container_invocation`.

**Errors (owner-approved contract):** the MCP-BOUNDARY codes `unknown_runbook`, `unknown_step`,
`endpoint_not_container`, `missing_resources`, `invalid_input`, `idempotency_conflict`,
`upstream_unavailable`, `invalid_output`, plus the additive `internal_error` (unexpected
datastore/handler faults; generic message, e.g. missing receipt table → migration 0049 not applied)
and `host_only` (this tool's Host-gate refusal, 403 semantics). Reported through the MCP tool result
as `isError: true` with a contract-shaped `structuredContent` (`{ ok:false, callId, error }`) and
matching text content. Error messages never include secrets, tokens, raw upstream/model bodies,
stack traces or internal hosts.

**Known limits (from review notes, non-blocking):** replay lookup runs after the live-state checks
(runbook/endpoint/Lap 0/capability), so a changed live state can return a state error before a replay;
a concurrent same-`callId` race may incur at-least-once model cost (the loser's gateway call has
already happened; one row is kept and resolved by digest); `missingResources` always lists
`container:pingora-aios-gateway` for `missing_resources`, including when no active payload exists
(the message distinguishes "no active Lap 0 record", a `payloadId` naming a superseded row, and an
active payload without the token); `callId` is echoed on `invalid_input` (bounded only by the
message cap); no input-size/rate cap beyond `maxOutputTokens` and the gateway timeout; both
`payloadId` and `taskId` may be supplied (`payloadId` wins); output validation is presence/shape-only
as above — wrong-typed non-null required values pass and are not type- or truth-validated, and
downstream consumers must validate types/contracts and re-resolve evidence themselves.

**Migration `0049_container_invocation.sql` — owner-approved (2026-12-24), not yet applied.** It is
a branch-only migration in this branch (PR #29 open) and requires the owner/Host migration path
before any remote apply; it is not applied anywhere. The task/readiness note suggested `0040_container_invocation.sql`,
but `0040_registry.sql` already exists and the applied chain runs through
`0048_model_price_mai_code_2_variant.sql`, so the next free number is `0049` (renaming would need an
owner-approved migration plan). The table is narrowly scoped to container-call idempotency and
receipt fields; it deliberately does not reuse `receipt_reference` (approval-routing FKs) and is not
a generic receipt or lap/gate store. `receiptRef = container_invocation:<callId>` names this table's
row.

**Owner/deploy steps (not done here):** the owner decisions are recorded (migration 0049 approved;
Host-only `x-host-token`; production `race-team-findings` D1 is the source of truth; experimental
chat preview first). Remaining live steps: apply migration 0049 through the owner/Host route; add
the `pingora` endpoint row to `runbook_endpoints` and point the intended step's `endpoint_key` at it
(or add a step) — existing steps point at `findings`/`local` and will be refused with
`endpoint_not_container` until then; set `AIOS_GATEWAY_CLIENT_TOKEN` (+ `AIOS_GATEWAY_MODEL`,
optionally `AIOS_GATEWAY_MODELS` / `AIOS_GATEWAY_TIMEOUT_MS`) on the findings Worker; add
`container:pingora-aios-gateway` to the task's Lap 0 `project_payload` phase 0 resources (production
records are G-239/T-808); deploy Pingora Worker/container then the findings Worker via the
owner/Host route; run one live runbook-step call. The Responses request mapping and the live
intercept/TLS path have not been exercised against a real OpenAI call.

## Deploy

```sh
# from cloudflare/findings
# Migrations 0001-0034 are complete in this directory; 0025-0034 are mirrored
# byte-for-byte from db/ so a fresh database gets the governance schema too.
npx wrangler d1 migrations apply race-team-findings --remote
printf '%s' "$FINDINGS_TOKEN" | npx wrangler secret put FINDINGS_TOKEN
npx wrangler deploy
```

The D1 binding is `FINDINGS_DB`; the database name is `race-team-findings`.
Migration `0034_d1_read_indexes.sql` records the three D1 read-path indexes created
during the 2026-12-17 row-limit incident (`memory_events`, `velocity_sample`, `task`);
the live ledger is at 34. `scripts/test-d1-read-indexes-sql.mjs` checks that the
Worker migration directory applies from an empty database and that the `db/` copies
remain identical.
Never store live credentials in this repository. The host reads
`~/.config/race-team/findings.env` (outside the repo) and the DSH credential store;
a git-ignored `.dev.vars` may be created only for local `wrangler dev`.

## REST examples

```sh
TOKEN=...; BASE=https://<worker-url>
curl -s -H "Authorization: Bearer $TOKEN" "$BASE/api/findings?domain=automations&value=leverage"
curl -s -X POST -H "Authorization: Bearer $TOKEN" -H 'content-type: application/json' \
  -d @seed/finding.json "$BASE/api/findings"
curl -s -X POST -H "Authorization: Bearer $TOKEN" -H 'content-type: application/json' \
  -d '{"findings":[...]}' "$BASE/api/import"
curl -s -X DELETE -H "Authorization: Bearer $TOKEN" "$BASE/api/findings/<id>"
```

## MCP client config

```json
{
  "mcpServers": {
    "race-team-findings": {
      "type": "http",
      "url": "https://<worker-url>/mcp",
      "headers": { "Authorization": "Bearer <FINDINGS_TOKEN>" }
    }
  }
}
```

The MCP endpoint accepts JSON-RPC over `POST /mcp` (`initialize`, `tools/list`,
`tools/call`). Health is unauthenticated at `/health`.

## MCP authorization (OAuth 2.1 — read-only for agents/advisor)

`/mcp` is a protected resource (MCP authorization, split-worker shape, `@cloudflare/workers-oauth-provider`
1.5.0). It accepts either the legacy shared token path above **or** an OAuth 2.1 access token issued by
the separate authorization-server Worker `race-team-mcp-auth`
(`https://race-team-mcp-auth.glaudegode.workers.dev`). The findings Worker has no KV/DO; token
validation goes over the private `AUTH_SERVER` service binding.

- **Discovery:** unauthenticated `POST /mcp` returns `401` with
  `WWW-Authenticate: Bearer realm="OAuth", resource_metadata="https://race-team-findings.glaudegode.workers.dev/.well-known/oauth-protected-resource/mcp", scope="mcp:read"`.
  That PRM document names the authorization server; the auth server publishes RFC 8414 metadata at
  `https://race-team-mcp-auth.glaudegode.workers.dev/.well-known/oauth-authorization-server`.
  The bare `/.well-known/oauth-protected-resource` path serves the same metadata as a compatibility
  alias; the challenge always names the canonical path-inserted URL.
- **Auth-server endpoints:** `/authorize` (consent page — client name, requested scopes, destination
  hostname; Allow/Deny; completion only after an explicit Allow), `/oauth/token` (token, refresh,
  revocation), `/oauth/register` (RFC 7591 DCR), Client ID Metadata Documents (CIMD) enabled.
- **Scopes:** `mcp:read` is the baseline for agents and the Desktop PM Advisor. `mcp:write` is
  **Host-only**: it is granted only to OAuth client ids in the auth Worker's `HOST_CLIENT_IDS`
  allowlist (empty by default) and is never minted for the advisor. `offline_access` is optional.
- **Read-only guarantee:** an OAuth `mcp:read` token's `tools/list` contains only the 56 read tools;
  `tools/call` on any of the 36 write tools returns an MCP error (`isError: true`) with
  `error: "insufficient_scope"`, `requiredScope: "mcp:write"` before any handler runs. This applies
  to every write tool, including those that have no `x-host-token` gate in the legacy shared path.
- **Legacy path unchanged:** `FINDINGS_TOKEN` (+ `x-host-token` for Host-only tools) still gets the
  full 92-tool catalogue and the existing Host MCP path; OAuth tokens never receive `hostAuthorized`,
  so `x-host-token`-gated tools still require the Host path.
- **Audit / receipts / operator docs:** `workers/mcp-auth/AUDIT.md` (91-tool pre-container read/write
  audit snapshot; the catalogue is 92 tools with `container_invoke`), `workers/mcp-auth/RECEIPTS.md` (live verification),
  `workers/mcp-auth/README.md`.

### Advisor client config

An OAuth-capable MCP client needs only the URL; it discovers the auth server from the 401/PRM
metadata and completes the consent page for `mcp:read` (`mcp-config.advisor.example.json`):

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

No `FINDINGS_TOKEN` is configured for the advisor. The currently installed DSH
`@deepseek-ai/dsh-mcp-client` README documents only static headers (no OAuth discovery), so a DSH
advisor row needs a short-lived `mcp:read` OAuth access token supplied through a Host-side token
broker (not `FINDINGS_TOKEN`); see `workers/mcp-auth/README.md` for that example.

The older `mcp-config.example.json` / `mcp-row.example.yml` remain the shared-token / Host examples
and are not the advisor configuration.
