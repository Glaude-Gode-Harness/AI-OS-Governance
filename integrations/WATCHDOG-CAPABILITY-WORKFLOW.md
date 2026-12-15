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
| `rt/owner` | Final authority: approvals, focus, policy, acceptance, irreversible/external effects |
| `watchdog-system-administrator` (Host) | Executes allowlisted operations; resolves credential refs; returns redacted receipts; never returns secret values |
| `rt/lead` | Orchestrates the lap; opens requests; never holds provider credentials |
| `rt/researcher` / `rt/planner` / `rt/reviewer` | Answer concerns; plan against the capability manifest; independently review; none may execute provider writes |
| `rt/publishing` | Publishes through Forge (branch/PR/checks); no force-push, no merge without gate |
| Workspace/account owner (User plane) | Delegated workspace authority; no system authority, no provider credentials |

**Rule:** agents may create `watchdog_admin_request@1` records and read
`watchdog_admin_receipt@1` receipts. They never receive provider credentials and never
write provider state directly.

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
| `capability` *(proposed)* | one of `cap.system-administration`, `cap.repo-management`, `cap.hostmaster` |
| `operation` | from the operation catalog (current schema enum + `credential_describe`, `credential_unset`) |
| `target` | `{provider, resourceType, resourceRef, organizationRef?, projectRef?}` — the exact account/org/resource |
| `scope` | `{permissions[], environment, allowedActions[], deniedActions[]}`; environment is `read-only \| local \| staging \| production \| attended-production` |
| `approval` | `{mode: pre-approved \| owner-attended \| policy-automatic, ownerDecisionRef, attendee?}` |
| `risk` | `{level, sensitive, destructive, rationale}` |
| `evidenceRequirements` | list from the schema enum (identity, digests, resource_id, migration_result, deployment_id, health_check, rollback_reference, …) |
| `rollback` | `{required, strategy, stopConditions[]}` |
| `payload` *(proposed explicit field)* | references and parameters only — **never secret values** |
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
5. approval present and unexpired (`approval.mode` + `ownerDecisionRef`);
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
  name/type/value/TTL and rollback record; destructive/production actions are
  owner-attended.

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

## 18. Current state and the first implementation slice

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
5. **Skills + runbooks + capability records** — extend `watchdog-system-administration`;
   create `watchdog-credential-management`, `watchdog-repo-management`,
   `watchdog-hostmaster`; load the runbooks and these capability records into the
   governance DB.
6. **Cloudflare MCP** — add the Cloudflare remote MCP server as a
   `@deepseek-ai/dsh-mcp-client` row (`streamable-http`, headers with
   `${credential:REF}`, `expandTemplates: true`) instead of custom REST calls.
