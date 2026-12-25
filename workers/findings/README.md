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
- **Read-only guarantee:** an OAuth `mcp:read` token's `tools/list` contains only the 58 read tools;
  `tools/call` on any of the 37 write tools returns an MCP error (`isError: true`) with
  `error: "insufficient_scope"`, `requiredScope: "mcp:write"` before any handler runs. This applies
  to every write tool, including those that have no `x-host-token` gate in the legacy shared path.
- **Legacy path unchanged:** `FINDINGS_TOKEN` (+ `x-host-token` for Host-only tools) still gets the
  full 95-tool catalogue and the existing Host MCP path; OAuth tokens never receive `hostAuthorized`,
  so `x-host-token`-gated tools still require the Host path.
- **Audit / receipts / operator docs:** `workers/mcp-auth/AUDIT.md` (91-tool base audit snapshot; now 95 tools with the four
  `app_registry_*` tools, auth gates, manifest-inert check), `workers/mcp-auth/RECEIPTS.md` (live verification),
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
