# Watchdog Integrations — Capability, Runbook and Request Workflow

**Status:** draft for owner approval  
**Captured:** 2026-12-15T10:46Z  
**Companion records:** [`../capabilities/watchdog-capabilities.v1.json`](../capabilities/watchdog-capabilities.v1.json),
[`../schemas/watchdog-admin-request.schema.json`](../schemas/watchdog-admin-request.schema.json),
[`../schemas/watchdog-admin-receipt.schema.json`](../schemas/watchdog-admin-receipt.schema.json),
[`../schemas/watchdog-operation-catalog.json`](../schemas/watchdog-operation-catalog.json)

This is the structured answer to the 17 workflow questions. The system of record for the
finished records is the Cloudflare governance DB; these files are the design projection
and the seed for that DB.

---

## 1–3. Flow and selected integrations

1. **User wants to create apps and manage projects for the business.** The user is the
   account/workspace owner (User plane); the human principal is `rt/owner` (System
   plane, final authority).
2. **The user needs integrations** for security, web hosting, databases and domains.
3. **Selected core integrations:** **Cloudflare** (domains, DNS, hosting, databases,
   storage, account administration) and **GitHub** (repositories, organizations,
   access).

Integrations are provider connections owned by the **Watchdog Host**. Each connection
has its own credential references — the Watchdog may have several database connections
(D1, governance DB, project DBs) and several provider accounts. A request always names
the exact provider, account/org and resource; credentials stay in the host store.

---

## 4. Capabilities

| Capability | Owner / executor | Providers | What it covers |
|---|---|---|---|
| **System Administration** | Watchdog Host executes; `rt/owner` approves | Watchdog, Cloudflare, GitHub, DSH | credential refs, account/access, inventory, D1 migrations/deploy, activation, receipts, rollback |
| **Repo Management** | Watchdog Host executes; `rt/owner` approves | GitHub | repository creation under the correct org/plane, access grants, inventory, initial content |
| **Hostmaster** | Watchdog Host executes; `rt/owner` approves | Cloudflare | zones/DNS, Workers/Pages hosting, D1 database creation/migrations, R2 storage, routes/TLS, rollback |

The complete operation lists, runbooks, skills, gates and done criteria are in
[`watchdog-capabilities.v1.json`](../capabilities/watchdog-capabilities.v1.json).
The operation-by-operation contract (providers, allowed request fields, evidence,
gates, runbook) is in
[`watchdog-operation-catalog.json`](../schemas/watchdog-operation-catalog.json).

---

## 5. Roles

| Role | Authority |
|---|---|
| `rt/owner` | Final authority: approvals, focus, policy, acceptance, irreversible/external effects. Approves the E2 routing policy and one lap plan; may owner-approve any individual request. |
| `watchdog-system-administrator` (Host) | Executes allowlisted operations; resolves credential refs; enforces the owner-set monitor/enforce mode and strict/moderate strictness; returns redacted receipts; never returns secret values |
| `rt/lead` | Orchestrates the lap; opens requests; never holds provider credentials |
| `rt/researcher` / `rt/planner` / `rt/reviewer` | Answer concerns; plan against the capability manifest; independently review. An active `rt/reviewer` may hold delegated plan-step sign-off; none may execute provider writes |
| `rt/publishing` | Publishes through Forge (branch/PR/checks); no force-push, no merge without gate |
| Workspace/account owner (User plane) | Delegated workspace authority; no system authority, no provider credentials |

**Rule:** agents may create `watchdog_admin_request@1` records and read
`watchdog_admin_receipt@1` receipts. They never receive provider credentials and never
write provider state directly. Approval routing is DB-governed: see
[`WATCHDOG-APPROVAL-ROUTING.md`](WATCHDOG-APPROVAL-ROUTING.md). The owner sets
`monitor`/`enforce` mode and `strict`/`moderate` strictness through the Supervisor
watchdog settings; changing them is a Host-only write. `monitor` is observe-only and
never blocks; `enforce` applies the active policy; `strict` keeps privileged provider
mutations individually owner-approved; `moderate` allows one owner-approved lap plan
with an independent rt/reviewer decision and Host receipt per step.

---

## 6. Desired outcomes

1. A repository exists (or a project is created) under the declared org/visibility with
   verified access and initial content.
2. Cloudflare resources (zone, DNS records, Worker/Pages, D1, R2) exist and are verified
   by a provider readback / health check.
3. Credentials are provisioned, rotated and revoked by the Watchdog Host, with the
   value never visible to an agent, request, receipt or repo.
4. Every privileged mutation is a request + redacted receipt pair with before/after
   evidence and a rollback reference.
5. Capability checks before research/planning/coding prove the required capability
   exists; a missing capability blocks with `missing_capability`.

---

## 7. Runbooks needed

| Runbook | Capability | Operations | Done when |
|---|---|---|---|
| `rb/watchdog-credential-admin@2026-12` | System Administration | `credential_describe`, `rotate_credential`, `credential_unset` | ref configured/rotated/unset through host intake; receipt `secretsExposed=false`; describe confirms state |
| `rb/watchdog-integration-inventory@2026-12` | System Administration | `inventory` | provider parity readback recorded; per-section failures become typed unknowns |
| `rb/watchdog-d1-migration@2026-12` | Hostmaster | `apply_migration` | pre-export exists; migration applied; verification query returned; rollback reference recorded |
| `rb/watchdog-worker-deploy@2026-12` | Hostmaster | `deploy_service` | reviewed source digest; before/after version; health check; rollback version |
| `rb/watchdog-repo-provision@2026-12` | Repo Management | `create_project`, `grant_access`, `revoke_access`, `inventory` | repo exists at owner/name/visibility; access readback matches; initial content digest matches |
| `rb/watchdog-cloudflare-provision@2026-12` | Hostmaster | `create_resource`, `activate_record`, `inventory`, `rollback` | ownership verified; change previewed; post-change check passes; rollback recorded |
| `rb/watchdog-rollback@2026-12` | System Administration | `rollback` | original request/receipt bound; before state restored; post-rollback verification |
| `rb/watchdog-github-publish@2026-12` | Publishing | `publish_verify_branch`, `publish_open_pr`, `publish_inspect_pr`, `publish_merge_pr` | remote head equals expected commit; PR created/refreshed and inspected with checks/mergeability/reviews; merge only with Host-recorded owner approval (owner-routed), expected-head `sha` pinned, no force, merge commit read back; receipt `secretsExposed=false` |

All runbooks are **DB records in the `race_team_findings` governance database**; this
table is the staging shape. Each step names its question, required capability, endpoint,
gate and `onBlock` action.

---

## 8. Skills needed

| Skill | Status | Purpose |
|---|---|---|
| `watchdog-system-administration` | exists — must be extended | create valid requests, read receipts, never handle secret values, stop on blocked/refused/partial |
| `watchdog-credential-management` | to create | host-owned secure intake, ref naming, describe/verify/rotate/unset without exposing values |
| `watchdog-repo-management` | to create | repo creation request shape, org/plane/visibility, initial content digest, access verification |
| `watchdog-hostmaster` | to create | DNS/zone, Worker/Pages, D1, R2 request shapes; environment gates; verification and rollback |
| `watchdog-github-publishing` | to create (provider implemented 2026-12-17) | Watchdog-routed GitHub publish: push branch with host git; request `publish_verify_branch`/`publish_open_pr`/`publish_inspect_pr`/`publish_merge_pr` with `target.provider:github` and `payloadRef`-bound parameters; no `gh`, no token in session; merge owner-routed; report receipt + PR evidence |

---

## 9. What "done" looks like for each skill

- **watchdog-system-administration:** operation chosen from the catalog; request contains
  refs only; receipt received; only `secretsExposed=false` accepted; disposition
  `blocked`/`refused`/`partially_completed` stops the lap with a typed blocker.
- **watchdog-credential-management:** credential ref named and scoped to one
  provider/account; value entered only through host-owned secure intake; describe shows
  configured after write; provider health is valid where a check exists; receipt records
  old/new state without values; caller sees no value.
- **watchdog-repo-management:** org admin verified before the request; owner class
  (system/user/marketplace), visibility and initial content digest declared; receipt
  proves repo exists with the expected access; no secrets in seeded content.
- **watchdog-hostmaster:** account/zone ownership verified by inventory; every change has
  resource id, before/after evidence and rollback reference; health/verification observed;
  destructive or production changes are owner-attended.
- **watchdog-github-publishing:** the committed branch is pushed with host git at the
  verified head; the Watchdog request names `provider: github` and one `publish_*`
  operation with parameters in the digest-bound `payloadRef` (repo, head/branch,
  base, expected head SHA, title/body, PR number, merge method); no token or `gh` is
  used or needed; verify/open/inspect receipts are `completed` with
  `secretsExposed:false`; merge is requested only after owner approval and reads back
  the merge commit; a typed capability/credential/approval/checks gap blocks the lap.

---

## 10. Structured data for a request

Schema: [`watchdog-admin-request.schema.json`](../schemas/watchdog-admin-request.schema.json)
(`watchdog_admin_request@1`).

| Field | Meaning / rule |
|---|---|
| `schema` | `watchdog_admin_request@1` |
| `requestId` | unique id (`war_…`) |
| `requestedAt`, `expiresAt` | UTC instants; TTL enforced |
| `requester` | `{agentId, sessionId, goalId, boardId, synchronyId}` |
| `capability` *(proposed)* | one of `cap.system-administration`, `cap.repo-management`, `cap.publishing`, `cap.hostmaster` |
| `operation` | from the operation catalog (current schema enum + `credential_describe`, `credential_unset`) |
| `target` | `{provider, resourceType, resourceRef, organizationRef?, projectRef?}` — the exact account/org/resource |
| `scope` | `{permissions[], environment, allowedActions[], deniedActions[]}`; environment is `read-only \| local \| staging \| production \| attended-production` |
| `approval` | `{mode: pre-approved \| owner-attended \| policy-automatic, ownerDecisionRef, attendee?}` |
| `risk` | `{level, sensitive, destructive, rationale}` |
| `evidenceRequirements` | list from the schema enum (identity, digests, resource_id, migration_result, deployment_id, health_check, rollback_reference, …) |
| `rollback` | `{required, strategy, stopConditions[]}` |
| `payloadRef` | Host-readable JSON file with operation parameters; the Host snapshots it at request creation and binds `payloadSha256` (used by `deploy_worker`, the BI lap operations and all `publish_*` operations: repo/branch/head/base/title/body/expectedSha/expectedHeadSha/PR number/method). Only references and parameters — **never secret values**; no `force` field for merge. |
| `notes` | optional non-secret context |

**Hard rule:** no token, password, client secret or raw credential value in any request
field, note or agent message. A credential value is supplied only by the owner through a
host-owned secure intake owned by the Watchdog.

---

## 11. Artifact for a request

- **Artifact type:** `watchdog_admin_request@1`.
- **Storage:** DSH storage domain `watchdog_admin`, table `requests`, file
  `~/.dsh/storages/watchdog_admin/requests/<requestId>.json` as `record.request`
  (governance DB table `watchdog_admin_requests` when the DB store lands).
- **Immutability:** the request is immutable once queued; a correction is a new request.
- **Binding:** `requestDigest` = sha256 over the canonical request JSON; the stored record
  also carries `version`, `caller`, `createdAt`, `status`, `executionId`, `receipt`.
- **Status values:** `queued` → `executed`/`blocked`/`refused` (read back through
  `admin_request_get`).

---

## 12. Structured data for a response

Schema: [`watchdog-admin-receipt.schema.json`](../schemas/watchdog-admin-receipt.schema.json)
(`watchdog_admin_receipt@1`).

| Field | Meaning / rule |
|---|---|
| `schema` | `watchdog_admin_receipt@1` |
| `requestId` | binds to the request |
| `executionId` | unique host execution id |
| `operator` | `{actor, authority}` — the Watchdog host |
| `startedAt`, `endedAt` | UTC instants |
| `disposition` | `completed \| refused \| blocked \| rolled_back \| partially_completed` |
| `result` | typed result object (resource ids/names/URLs only) |
| `evidence` | `{before[], after[], checks[], logRefs[], resourceIds[]}` with digests / observed checks |
| `credentialHandling` | `{secretsExposed: false (const), credentialRefs[], redactionPassed}` |
| `unknowns` | explicit unresolved items (e.g. provider errors, missing scope) |
| `rollback` | rollback record or `null` |
| `idempotencyKey`, `requestDigest` | idempotency and binding (present in the running store; add to schema) |

---

## 13. Structured data artifact for a response

- Stored in the same `watchdog_admin` request record as `record.receipt`, bound to
  `requestId` and `requestDigest`; append-only and immutable.
- A provider evidence payload (before/after digests, health checks, resource ids) is
  attached to the receipt, not copied into prompts or repo data.
- A **blocked** or **refused** receipt **stops the lap** and is the typed failure record;
  it is never converted into success.
- Secrets never appear in a receipt; a receipt with `secretsExposed !== false` is refused
  by the store.

---

## 14. Gates and required parameters

**Common gates (every operation):**

1. request validates against `watchdog_admin_request@1`;
2. requester identity complete (agent, session, goal, board, synchrony);
3. capability exists in the capability manifest (`capability_check`); missing ⇒ `block`
   with `reasonCode: missing_capability`;
4. provider and operation are allowlisted by the adapter registry;
5. approval present and unexpired (`approval.mode` + `ownerDecisionRef`), or an active owner-approved routing policy + owner-approved plan envelope + independent rt/reviewer decision for a delegated step; the owner-set mode/strictness applies (see `WATCHDOG-APPROVAL-ROUTING.md`);
6. scope environment explicit; TTL expires;
7. no secret values in the request or notes;
8. a rollback strategy is recorded when the action is destructive;
9. receipt proves `secretsExposed=false` with before/after evidence.

**Capability-specific parameters and gates:**

- **System Administration / credential admin:** `credentialRef`, provider; owner approval
  for value entry/rotation; value enters only via host-owned secure intake; after-set
  `describe` shows configured; provider health valid where available; `credential_unset`
  only after consumer check.
- **Repo Management:** `organizationRef`, repository name, visibility, owner class
  (`system/user/marketplace`), default branch, initial content digest; org admin verified;
  access grant bounded to a named team/role; receipt has repo id/URL and access readback.
- **Hostmaster (Cloudflare):** `accountRef`/`zoneRef`, resource type and config,
  environment; ownership verified by inventory; D1 migration requires pre-export,
  ordered/idempotent migration and a verification query; Worker deploy requires reviewed
  source digest, before/after version, health URL; DNS changes require record
  name/type/value/TTL and rollback record; destructive/production actions require
   owner approval — one owner-approved plan in moderate mode, or individual owner
   approval in strict mode (and in monitor mode the Host records the would-be route and
   executes observe-only).

---

## 15–17. How the integrations affect research, planning and coding

### Research

- Every research lap starts by answering **integration capability and credential
  readiness** from the capability manifest and provider inventory: which providers are
  connected, which account/org, which credential refs exist (describe only), which
  capability is missing. That becomes evidence for `concern.credentials.working` and
  `concern.capabilities.required`.
- Research must cite provider limits/permissions/terms and record unknowns; it must not
  assume direct provider access or handle secret values.
- Research deliverables state which outcomes are achievable now vs blocked by
  `missing_capability`, with the runbook/operation that would unblock them.

### Planning

- Every privileged step in a plan names: capability id, runbook id, operation, required
  parameters, environment, approval mode, evidence requirements, rollback and the
  request/response artifact types.
- The plan runs a **capability preflight** (`capability_check`) before any stage work;
  missing capability = `block` (`missing_capability`), not a workaround.
- Dependency order in plans: credential refs → provider inventory → repo/zone/DNS/D1 →
  migrations/dependencies → deploy → verification → handoff. Parallel work is only
  permitted where the preflight and resource dependencies are satisfied.
- Plans define acceptance in terms of receipts and observed provider state, not prose.

### Coding

- Code never contains provider credentials; adapters live in the Watchdog host, resolve
  credential refs per operation, and return redacted receipts.
- Application/harness code produces or consumes request/receipt artifacts through the
  agent tools; it never calls provider APIs directly with secrets.
- Tests use fixtures/mocks for provider adapters (no live credentials) and assert:
  schema validation, idempotency, redaction (`secretsExposed=false`), rollback,
  allowlisted operation/provider, and refusal on expired/unapproved/missing capability.
- Skill and runbook updates ship with any adapter capability change.
- Done evidence is a receipt with before/after digests and a verified provider readback.

---

## 18. How the integrations affect publishing

Publishing is the final gate and it is **Watchdog-routed**. `rt/publishing` (or any
Lead/Worker reaching the gate) does **not** run `gh`/Forge and does not hold a GitHub
token: it pushes the reviewed branch with the normal host git credential, then requests
the Watchdog GitHub publish operations (`provider: github`, `cap.publishing`). The
Watchdog Host holds `GITHUB_PUBLISH_TOKEN` (fallback `GITHUB_PAT`), executes against the
GitHub REST API and returns a redacted receipt. A missing `gh` or GitHub token in a
session is **not** a publishing blocker.

- **GitHub publish operations (cap.publishing, provider `github`):**
  - `publish_verify_branch` — read-only: confirm the remote branch head equals
    `expectedSha`;
  - `publish_open_pr` — verify the head equals `expectedHeadSha`, then create or refresh
    the PR from `head` to base `main` (returns PR number/URL/state/headSha/base/mergeable
    and observed checks; no force; no merge);
  - `publish_inspect_pr` — read-only: PR state, checks, mergeability, reviews and merge
    commit by PR `number` or `head`/`base`;
  - `publish_merge_pr` — **owner-routed**: only after a Host-recorded owner approval
    (the execution coordinator passes the authorization kind; delegated reviewer and
    monitor authorizations are refused), with the PR open/not draft/mergeable, head
    equal to `expectedHeadSha`, base in the allowed branches, `sha` pinned and no
    `force`; the merge commit is read back. Rollback is a revert via a new reviewed PR.
- **Request shape:** operation parameters live in a JSON file bound through `payloadRef`
  (Host-pinned `payloadSha256`); `repo` may be `target.resourceRef`. Allowlisted repos
  only: `Glaude-Gode-Harness/AI-OS-Governance`, `Glaude-Gode-Harness/AI-OS-SHELL`,
  `Glaude-Gode-Harness/AI-OS-Harness`. No
  token/secret material or `force` in the payload; no new top-level request fields.
- **Approval routing is unchanged.** The DB approval routing policy (owner-approved
  `2026-12.2`) still governs routes; this capability adds no policy rule. Merge is
  owner-routed in the adapter as well as the normal coordinator flow, so a delegated or
  monitor authorization can never merge. The team `publishing` skill and
  `watchdog-system-administration` skill carry the same contract; the dedicated
  `watchdog-github-publishing` skill and `rb/watchdog-github-publish@2026-12` DB runbook
  remain `to-create`.
- **Cloudflare / Hostmaster:** publishing a hosting change (Worker/Pages), DNS change,
  or DB migration is a Watchdog operation (`deploy_service`, `apply_migration`,
  `create_resource`, `activate_record`) with: reviewed source digest, environment
  (`staging` or `attended-production`), before/after version, health check, rollback
  reference. The publish gate requires an approved review bound to the same digest.
- **Receipts are publication evidence.** A release is not done until the provider
  receipt is `completed` with observed readback/health and a rollback reference; a
  blocked/refused/partial receipt stops the publish and the typing gap is reported.
- **Plane/account routing:** system/governance publishes go to the Glaude-Gode-Harness
  org (Governance/Shell/Harness repos) and the Glaude Gode account; user/app deploys go
  to the user account and user repos. No shared tokens; no secret values in repository
  files, requests, payloads, notes or artifacts.
- **Done:** merged change (owner-routed) with merge-commit readback + completed
  deploy/migration receipt with health check + recorded rollback + updated status record.
  Published digest must equal the reviewed digest; a publish operation never marks a
  task done by itself.

## 19. Are they connected to an MCP server?

| Surface | MCP server | Status |
|---|---|---|
| Governance DB/worker (`race-team-findings`) | `https://race-team-findings.sparkling-sky-bb67.workers.dev/mcp` (stateless streamable HTTP; findings, roles, runbooks, planning, memory, governance incidents) | **Configured** in the web profile as `race_team_findings` |
| Watchdog administration tools (`admin_request_create`, `admin_request_get`, `resource_copy_request`, `resource_copy_receipt`, `cloudflare_parity_inventory`) | — | **Not an MCP server.** DSH plugin tools registered on `ctx.tools`; request/receipt storage is the DSH storage domain `watchdog_admin` |
| Cloudflare MCP | `https://mcp.cloudflare.com/mcp` (official managed API MCP server, streamable HTTP) | **Not configured.** Cloudflare documents OAuth for its managed remote MCP servers ([Cloudflare MCP docs](https://developers.cloudflare.com/agents/model-context-protocol/cloudflare/servers-for-cloudflare/)); an `Authorization: Bearer` probe with `CLOUDFLARE_API_TOKEN` returned **HTTP 403** |
| GitHub MCP | `https://api.githubcopilot.com/mcp/` (official remote GitHub MCP server) | **Not configured.** A read-only `initialize` probe with `Authorization: Bearer` + `GITHUB_PAT` returned **HTTP 200**; ready for a `@deepseek-ai/dsh-mcp-client` row (`streamable-http`, `expandTemplates: true`, `Authorization: Bearer ${credential:GITHUB_PAT}`) |

Rules: provider MCP tools are for **read-only research/exploration** with a least-privilege
token; **privileged writes stay behind Watchdog requests + receipts**, not raw provider
MCP tools. No provider MCP server is configured in the web profile today (only
`race_team_findings` and `rea`).

## 20. Are they incorporated into a Plugin?

**Yes — Watchdog administration is the DSH plugin bundle `@local/dsh-watchdog-admin`**
(`packages/watchdog-admin`):

- `package.json` (exports, DSH bundle patch), `cordis.patch.yml` (rows `watchdog-admin`
  and `watchdog-admin-skills`), host entry `index.js`, `lib/` (store, execute, adapters,
  Cloudflare inventory), skill `skills/watchdog-system-administration/SKILL.md`, tests.
- Installed in the `web` and `dev` profiles by link dependency + bundle list; it
  registers its tools through `ctx.tools.register` and injects `tools`, `storageDomain`,
  `credentials`.
- It has **no client half** today. The credential UI (`CredentialEntryPage`) lives in
  the separate `dsh-race-team` client bundle and currently calls the race-team host RPC
  (`credential_set`), not Watchdog — that path must move behind the Watchdog seam.
- The governance DB worker (`cloudflare/findings`) is a Cloudflare Worker service, not a
  DSH plugin; it is reached through the `race-team-findings` MCP client row.

Capability additions (credential admin, repo management, hostmaster) belong in this
same plugin (host adapters + operation allowlist + skill), not a parallel plugin.

## 21. Where are the source files — governance, user domain, or apps?

| Artifact | Plane | Current location | Target |
|---|---|---|---|
| Governance docs, schemas, manifests, runbook/concern records | Governance (system) | `/home/jason/src/AI-OS-Governance` (local staging git) | `Glaude-Gode-Harness/AI-OS-Governance` (repo not created yet; needs org admin) |
| Governance DB schema, migrations `0012`–`0014`, seed pack, `governance.mjs`, worker source | System implementation (governance DB) | Harness checkout `/home/jason/dev-interface/cloudflare/findings/` and `governance/` (untracked; migration numbers collide with the worktree's `0012`/`0013`) | Governance/system child repo (DB authority service) under `Glaude-Gode-Harness` |
| Watchdog plugin source (`index.js`, `lib/`, skill, tests) | System implementation (harness) | `.agents/worktrees/dsh-88b56faa-3aac/packages/watchdog-admin/` (untracked) | System child repo under `Glaude-Gode-Harness` |
| Race-team bundle UI incl. credential page | System implementation (harness) | Worktree `src/client/components/CredentialEntryPage.tsx` etc. | Harness repo (current `Platform-Economics/dsh-race-team`; child repo after move) |
| Environment profile, AI-first research/generated files | System/knowledge | Worktree `docs/research/ai-first-coding/`, `generated/` | System child repo |
| User projects, business apps, marketplace apps | User / Marketplace | `/home/jason/src/*`, `Platform-Economics/*` | User/app repos (no governance or Watchdog source) |
| Credential values | Host-only, not a repo | `~/.dsh/.credentials.yaml` (mode 600) | Host credential store only |

Rules: governance repo holds policy/contracts/schemas/manifests; implementation repos
hold code, skill, adapters and runbook seed packs; user/app repos hold product code.
Cross-plane references are repo + commit digest. No governance or Watchdog source in
user/app repos.

## 22. How authorization and access are handled

- **Identity and separation of duties:** a request names `requester{agentId, sessionId,
  goalId, boardId, synchronyId}`; `rt/owner` approves (or a recorded policy approval);
  `watchdog-system-administrator` (Host) is the only executor. Agents can create requests
  and read receipts; they have no provider credentials and no direct provider mutation.
- **Request authorization fields:** `approval{mode, ownerDecisionRef, attendee?}`,
  `scope{permissions, environment, allowedActions, deniedActions}`, TTL (`expiresAt`),
  capability id + capability check, risk class and destructive flag. Missing approval,
  capability, scope or rollback ⇒ refused/blocked, never silently executed.
- **Provider credentials:** only credential *refs* appear in plans, requests, DB rows,
  profiles and prompts. The Host resolves each ref per operation from the credential
  store (`~/.dsh/.credentials.yaml`, mode 600) and returns redacted receipts
  (`credentialHandling.secretsExposed: false`). Cloudflare: `CLOUDFLARE_API_TOKEN` +
  `CLOUDFLARE_ACCOUNT_ID` (account `6ebd6fd4…` = GlaudGode (Governance)); GitHub:
  `GITHUB_PAT`. Rotation/unset is a Watchdog credential operation (to build).
- **Observed token boundaries today:** Cloudflare token verifies active and reads the
  governance account, but Access apps read and `/user/tokens` return 403 (add scopes only
  for the capability that needs them); the GitHub PAT initializes the remote MCP server
  (200) but the active identity lacks org-admin to create a repo in
  `Glaude-Gode-Harness` (403).
- **Providers and planes:** governance account (Glaude Gode) vs user/apps account
  (jason@hetibank.com); no shared tokens, no cross-account credentials. Governance DB
  uses `FINDINGS_TOKEN` (bearer) for API/MCP and `HOST_TOKEN` for host-only writes; the
  agent MCP connector never carries the host token.
- **Repository access:** governance org repo access is owner/system only; user/app repos
  stay under their owners; publishing uses Forge (branch/PR/checks; no force-push; no
  merge without gate); owner remains final authority for irreversible/external effects.
- **Audit:** every privileged mutation is an immutable request + receipt pair with
  `requestDigest`, `idempotencyKey`, before/after evidence, operator identity and
  rollback; `admin_request_get` is read-only.
- **Current gap:** the race-team credential page writes `ctx.credentials.set` directly
  from its host RPC (outside Watchdog request/receipt); that must route through the
  Watchdog credential-management seam.

## 23. Middleware rate limits per request

**Current implementation: none.** `watchdog-admin` has no rate limiter, retry/backoff,
per-request call budget or 429 handling. One admin request executes one allowlisted
operation; the Cloudflare inventory performs up to **6 sequential provider GETs**
(members, groups, access apps, access policies, account tokens, user tokens). The
`cloudflare_parity_inventory` tool declares no `timeoutMs`; the DSH timeout policy only
enforces per-tool timeouts where declared, and the MCP client default
`toolCallTimeoutMs` is 60,000 ms. Request TTL defaults to 30 minutes; resource-copy limits
are 1 GiB / 100,000 files.

**Provider limits (external, apply regardless of middleware):**

- **Cloudflare:** client API **1,200 requests / 5 minutes per user/account token**
  (global, cumulative across dashboard/API key/API token), **200/second per IP**,
  GraphQL max 320 / 5 minutes; headers `Ratelimit`, `Ratelimit-Policy`, `retry-after`;
  over-limit returns **HTTP 429** and blocks calls for 5 minutes; 50 user API tokens and
  500 account API tokens per account. ([Cloudflare API limits](https://developers.cloudflare.com/fundamentals/api/reference/limits/))
- **GitHub REST:** **5,000 requests/hour** for an authenticated user/PAT (15,000/hour
  via a GitHub App owned by a GitHub Enterprise Cloud organization), plus secondary
  limits with `Retry-After`; search endpoints have stricter limits.
  ([GitHub REST rate limits](https://docs.github.com/en/rest/using-the-rest-api/rate-limits-for-the-rest-api))

**Proposed middleware policy (to approve and implement — not current behaviour):**

- per request: ≤ **10 provider calls** (inventory ≤ 6), one connection at a time;
- timeout: **30 s per provider call**, **60 s per request** total; the tool declares
  `timeoutMs` so DSH can enforce it;
- retries: at most **1** retry for idempotent GET on 429/5xx, honour `retry-after` /
  `Ratelimit-Policy`; no automatic retries on mutations unless an idempotency key is
  present; 429 ⇒ blocked receipt with `retryAfter` unknown;
- per-account budget well below provider limits with a token bucket, plus recording of
  provider rate-limit headers in the receipt;
- max request/receipt payload size and evidence size; expired TTL ⇒ refused.

## 24. Current state and the first implementation slice

**Watchdog cannot manage credentials with the current plugin and skills.**
Evidence: five tools registered (no credential tool); Cloudflare adapter operations
`['inventory']`; host tools `admin_execute`, `admin_refuse`, `admin_rollback`,
`admin_receipt_record` from the tool contract are not implemented; the credentials
service is only read (`resolve`) for Cloudflare calls; the skill waits for receipts that
no credential operation can produce; capability manifest has no credential capability.

First slice (in order):

1. **Credential administration in `watchdog-admin`** — request operations
   `credential_describe`, `rotate_credential`, `credential_unset`; host-owned secure
   value intake (browser → host, never agent); `ctx.credentials.set/unset/describe`;
   receipt with `secretsExposed=false`, ref/source/masked only; tests.
2. **Host executor registry** — implement `admin_execute`, `admin_refuse`,
   `admin_rollback`, `admin_receipt_record` from the tool contract; register provider
   adapters per operation allowlist.
3. **Cloudflare adapter** — finish `/client/v4` base path (done); add operations for
   `apply_migration` and `deploy_service`; treat per-section permission failures as
   typed partial unknowns; inventory currently reaches Cloudflare but Access apps is 403
   and user token listing is 403 for the current token.
4. **GitHub adapter** — `inventory`, `create_project`, `grant_access`, `revoke_access`.
   **Publish subset implemented 2026-12-17:** provider `github` with
   `publish_verify_branch`, `publish_open_pr`, `publish_inspect_pr` and owner-routed
   `publish_merge_pr` in `packages/watchdog-admin/lib/github-host-adapter.js`,
   registered in `index.js` (activation `github:true`), tests 115/115; see
   [`WATCHDOG-GITHUB-PUBLISHING.md`](WATCHDOG-GITHUB-PUBLISHING.md). DB runbook
   `rb/watchdog-github-publish@2026-12` and skill `watchdog-github-publishing`
   remain to-create; approval routing policy unchanged.
5. **Skills + runbooks + capability records** — extend `watchdog-system-administration`;
   create `watchdog-credential-management`, `watchdog-repo-management`,
   `watchdog-hostmaster`; load the runbooks and these capability records into the
   governance DB.
6. **Cloudflare MCP** — add the Cloudflare remote MCP server as a
   `@deepseek-ai/dsh-mcp-client` row (`streamable-http`, headers with
   `${credential:REF}`, `expandTemplates: true`) instead of custom REST calls.
