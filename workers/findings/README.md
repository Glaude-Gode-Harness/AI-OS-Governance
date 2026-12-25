# Race Team findings service

A Cloudflare Worker + D1 database for structured research findings. It exposes:

- REST: add / list / get / update / delete / classify / stats / import.
- MCP (stateless streamable HTTP): `add_finding`, `list_findings`, `get_finding`,
  `update_finding`, `delete_finding`, `classify_finding`, `finding_stats`,
  `import_findings`, `list_domains`.
- Auth: the legacy shared `Authorization: Bearer <FINDINGS_TOKEN>` (plus `x-host-token` for
  Host-only tools) **or** an OAuth 2.1 access token issued by the separate
  `race-team-mcp-auth` Worker (`mcp:read` for agents/advisor; see "MCP authorization (OAuth)").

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
