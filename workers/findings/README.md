# Race Team findings service

A Cloudflare Worker + D1 database for structured research findings. It exposes:

- REST: add / list / get / update / delete / classify / stats / import.
- MCP (stateless streamable HTTP): `add_finding`, `list_findings`, `get_finding`,
  `update_finding`, `delete_finding`, `classify_finding`, `finding_stats`,
  `import_findings`, `list_domains`.
- Auth: `Authorization: Bearer <FINDINGS_TOKEN>`.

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

## Review types (planning.mjs validator; owner workflow improvement 2026-12-17)

A review artifact binds its verdict to what was actually reviewed (author != reviewed
artifact author; 64-hex digest bound to the stored parent row). `structured.reviewType`
selects one of three types (omitted => `planning`, backward compatible):

- **planning** — parent must be a `plan` artifact; `subjectDigest` = `planSubjectDigest(parent)`.
- **implementation** — parent must be an implementation result artifact (`research` or `lead_log`);
  `structured.implementation.commits` is a non-empty array of `{repo?, commit}` (7-64 hex,
  order-independent); `subjectDigest` = sha256 of `['race-team-review@1','implementation',
  artifactSubjectDigest(parent), commits]`.
- **release** — parent must be an approved implementation review artifact (`kind:'review'`,
  `reviewType:'implementation'`, `verdict:'approve'`); `structured.deployment.manifestSha256`
  (64 hex) is required; `subjectDigest` = sha256 of `['race-team-review@1','release',
  artifactSubjectDigest(parent), manifestSha256]`.

`validateReviewArtifact` reports typed errors for wrong parent kind, unapproved release
parent, missing commits/manifest, missing author/digest, digest mismatch, and self-review
(`reviewer must not be the plan author` / `reviewed artifact author`).

## Capacity model (board-api + pm-api; owner refinement 2026-12-17)

Three independent controls (finding rf_58500239f9924362bcf0be4b):

- **Open inventory** — outstanding work (assigned + in_progress + blocked + review). It is
  reported in `GET /api/pm/agents|bootstrap|dashboard` under `automation.capacity.inventory`
  and NEVER blocks already-admitted work from progressing. `blocksProgress: false`.
- **Velocity (execution capacity)** — concurrent executing tasks, limited by the tenant
  entitlement `velocity_setting.max_agents` for the project (fallback
  `board_automation_config.wip_in_progress_per_project`). Only actively executing
  (`in_progress`) tasks consume capacity: **blocked** and **awaiting-owner** (`review`) tasks
  release execution capacity. The `toStatus:'in_progress'` transition carries the capacity
  predicate inside the atomic UPDATE (CAS + count < limit), so simultaneous starts cannot
  exceed capacity; refusal is 409 `wip_denied` `{scope:'in_progress', control:'velocity',
  current, limit, source}`. Restoring a blocked task respects the same available velocity.
- **Admission control** — gates NEW work only: `POST /api/pm/intake` and `POST /api/pm/task`
  refuse a new task (409 `wip_denied` `{scope:'admission', control:'inventory', open, limit}`)
  when open inventory >= `board_automation_config.wip_open_board` (when automation is
  enabled). Idempotent replays and existing work are not gated. Task state table (also in
  `automation.capacity.taskStates`): assigned open/exec no; in_progress open/exec yes; review
  open/exec if actively executing; blocked open/exec no; awaiting owner open/exec no;
  completed open/exec no.

Idle classification (board-automation no-progress scan) requires verified inactivity: the
activity record must be present and parseable; an activity lookup failure or a missing
timestamp skips the task fail-safe (`task_activity_failed:<id>` / `task_activity_unverified:<id>`).

## W4/W5 governance gates (owner acceptance, task activity, memory projection)

Added 2026-12-17 (owner-approved W4/W5 code; findings worker):

- **Explicit actor on chat updates** — `POST /api/pm/chat-update` and MCP
  `project_task_update`: `sessionId` is the explicit acting session (actor). It
  may differ from the assignment owner and is recorded as the author
  (`planning_artifacts.author_session`, `structured.actor`, `evidence.produced_by`)
  — the API never substitutes the assignment owner for it. `assignment_owner_mismatch`
  is no longer returned for notes/results. A chat-update `lead_log`
  (`structured.chatUpdate: true`, `structured.actor === authorSession`) is the only
  artifact kind that may be authored by a non-owner session; research/plan/review
  submissions stay owner-bound.
- **Bound owner acceptance** — `toStatus:"done"` requires `ownerAccepted:true` AND
  `ownerDecision:{decisionId, subjectDigest}`. The `decision` row must be for this
  task, `outcome:'approve'`, `decided_by:'rt/owner'`, `decided_by_kind:'human'`,
  `approval_ref` present, and `subject_digest` equal to BOTH the supplied
  `subjectDigest` and the acceptance-subject digest recomputed from D1 rows; the
  referenced `approval_request` must be an approved task-scope request for the
  same task/subject and linked to that decision (`decision_id`). Typed refusals:
  `owner_acceptance_required`, `owner_decision_required`, `owner_decision_not_found`,
  `owner_decision_task_mismatch`, `owner_decision_not_approved`,
  `owner_decision_not_owner`, `owner_decision_unbound`,
  `owner_decision_digest_mismatch`, `owner_decision_subject_missing`,
  `owner_decision_subject_mismatch`, `owner_decision_approval_ref_not_found`,
  `owner_decision_approval_ref_mismatch`, `done_evidence_frozen`,
  `invalid_owner_decision`.
  - **Acceptance-subject rule (frozen evidence set):** `sha256` hex of the canonical
    JSON array `['race-team-acceptance@1', taskId, [[evidenceId, kind, path, digest], ...]]`
    over ALL evidence rows of the task, ordered by id, evaluated at acceptance time.
    The evidence set is frozen: a done request that would add result evidence
    (`kind:"result"`) after the owner decision is refused with `done_evidence_frozen`
    (409) — close with a status note or no note. Any evidence added after the owner
    decision changes the digest and the done transition is refused with
    `owner_decision_subject_mismatch`. The Host opens a task-scope
    `approval_request` (`POST /api/board/approval-request`) with this digest as
    `subjectDigest`; the owner decision is recorded only through
    `POST /api/board/approval-decision` (`x-owner-approval: rt/owner`).
  - **Authoritative enforcement:** the board transition boundary
    (`POST /api/board/command`, also reached via `POST /api/pm/command` and the
    chat-update done path) requires `ownerDecision` and re-validates it against the
    frozen evidence set (`workers/findings/src/acceptance.mjs`); the pm-api check is
    an early refusal, not the only gate. The four pre-fix boolean-only acceptances
    (T-672/674/675/678) were not retrofitted.
- **Task activity** — `GET /api/pm/task-activity?taskId=...` returns `{ok, taskId,
  updatedAt, lastArtifactAt, lastEvidenceAt, lastEventAt, lastActivityAt,
  lastActivitySource, asOf}`: the latest timestamp across the task row, its
  assignment artifacts (status notes/results), its evidence rows and its board
  events. The Host board-automation idle rule reads it so a recent note/artifact
  resets the idle clock even when `task.updated_at` did not move
  (`board-idle-blocks-active-task-20261217`).
- **Memory projection read** — `GET /api/memory/projection?targetPath=AGENTS.md[&documentId=...]`
  (bearer) returns the active `document_projection_heads` document
  (`{documentId, version, revision, targetPath, format, sourceType, contentSha256,
  content, status, sourceRefs, updatedAt, activatedAt}`) or `projection:null` when
  no projection is active. The `@local/race-team-memory` health digest gate uses it
  first, then the project-scope `memory_settings` prompt (`agents-md-full` or
  `agents-md-basic` by `contractProfile`), then the global-scope prompt; it alarms
  in `memory_health` (checks `agents-md-project-digest` / `agents-md-global-digest`)
  on digest mismatch or missing D1 source.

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

## Data model

Every finding is one documented rule/value with: `title`, `rule` (claim),
`whyItMatters` (importance), `exampleDifference` (how it changes output/quality/
speed/transparency/control), `productDomain`, `valueCategories`, `evidence[]`
(source type, URL, exact quote, location), `recommendation{action,what,why}`,
`impact` 1–5, `effort`, `confidence`, `sourceMaturity`, `risks`, `relatedFindings`,
`status`. Evidence is stored separately and returned with `get`.

## Deploy

```sh
# from cloudflare/findings
npx wrangler d1 migrations apply race-team-findings --remote
printf '%s' "$FINDINGS_TOKEN" | npx wrangler secret put FINDINGS_TOKEN
npx wrangler deploy
```

The D1 binding is `FINDINGS_DB`; the database name is `race-team-findings`.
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
