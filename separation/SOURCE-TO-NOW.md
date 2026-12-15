# What Was Presented → What Was Generated → What We Have Now

**Captured:** 2026-12-15 (UTC)  
**Purpose:** trace the governance work so the source corpus, the generated docs and
the current state are not confused with each other.

Evidence labels: **[observed]** measured in this session; **[owner]** owner
statement; **[open]** unknown / not verified.

---

## 1. What was presented — the source corpus

**Repository:** `https://github.com/gateway-global-ai/aios-governing-docs` (public)  
**Commit read:** `c09b2dff65617ffbbc6fc03dc85b55c920fccaa1` (2026-04-20)  
**Owner description:** "The original Governance docs applying more to UI, Kernal, Shell."

### 1.1 Shape of the source

- **Core trilogy** (all ratified, `core/`):
  - `AIOS-CORE-001` Technical Manifesto & Platform Economics v1.0.0
  - `AIOS-CORE-002` Governance Constitution v1.0.0
  - `AIOS-CORE-003` Master Platform Operating Agreement v3.0.0
- **Specifications** (`specifications/`, 14 markdown files + `schemas/`): e.g.
  Agent Integration Protocol, Node Contract, Policy Record, Security Sandboxing
  Model, UI Component Registry Standard, Google Workspace Integration Governance,
  Intent Primitive and Execution Model, Execution Scope and Context Bounding,
  Workspace Domain Pack, Conformance Test, CLIDeveloperGuide, agents.md.
- **Amendments** (`amendments/`, 42 files): AMD-2026-005 … AMD-2026-016 with
  ratification motions and addenda.
- **Review record** (`reviews/`, 1083 files): peer reviews by round, ratification
  gate reports, packets, checklists.
- **Tooling** (`scripts/`, 57 files; `templates/`, 32; `sdk/`, 5; `tests/`, 14):
  document lifecycle, peer review, amendment intake, registry generation,
  compliance engine, schema extractor, governance MCP server.
- **Registry:** `DOCUMENT_REGISTRY.json` has **150 entries** — 47 ratified, 80
  draft, 11 approved, 10 unregistered, 1 proposed, 1 open. [observed]

### 1.2 Model the source states

- A **governed execution environment** anchored in ratified documents;
  implementations MUST conform and cannot invent substitute rules at runtime.
- **System model:** `Intent → Contract → State → Surface → Action → Audit`.
- **Supremacy:** Constitution governs governance process; MPOA governs liability and
  economics; Manifesto governs architecture.
- **Change mechanism:** specifications + formal amendments + peer review and
  ratification workflow, tracked in a machine-readable document registry.
- **Product repositories implement; they do not override ratified governance.**

Scope emphasis: UI, Kernel, Shell (per the owner).

---

## 2. What the 2026-12-15 session generated

All in the Harness checkout `/home/jason/dev-interface` — **untracked**, not
committed, not pushed.

| Artifact | Generated | What it actually is | Derived from source? |
|---|---|---|---|
| `governance/DOMAIN-GOVERNANCE-BLUEPRINT.md` | 2026-12-15 00:25 | New working blueprint: 4 enforcement domains (`domain.ai_os`, `domain.harness`, `domain.plugins.owner_install`, `domain.plugins.marketplace`), typed outcomes `accept/block/return/escalate`, 8 stages, 17 seed concerns, required DB entities and MCP tool classes, definition of done | **No** — designed in-session from the owner's requirements; status *proposed* |
| `governance/AIOS-REFERENCE-TO-HARNESS-MAPPING-MATRIX.md` | 00:25 | Mapping scaffold: names 9 source documents (3 core, 6 specifications, 2 commercial) plus an `amendments/*` wildcard; **every disposition is `pending`**; no clause-level extraction | Points at source; no clauses extracted |
| `governance/CONCERN-PIPELINE-GRAPH.md` | 00:19 | 8-stage pipeline `pre_research → research → pre_planning → planning → review → pre_coding → coding → publishing`; stage questions; per-concern ordering | **No** — new model from the owner's examples |
| `governance/CONCERN-INTAKE-SCHEMA.json` | 00:25 | Required concern record fields, status/outcome enums, rules (e.g. `accept` needs ≥1 local source) | New |
| `governance/CONCERN-GRAPH-SCAFFOLD.json` | 00:18 | Domain list, stage list, stage edges; **`nodes: []`, coverage all zero** | New, empty |
| `governance/CLOUDFLARE-GOVERNANCE-DEPLOY-PLAN.md` | 2026-12-14 23:42 | Readiness report + phased deploy plan; states deployment is not proven | New |
| `governance/DB-SEED-PACK-0014-README.md` + `governance/seeds/0014-*` + `cloudflare/findings/migrations/0012_governance_findings.sql`, `0013_incidents.sql`, `0014_governance_config_records.sql` + `cloudflare/findings/src/governance.mjs` | 00:35 | **Real implementation**: governance_findings, incidents + incident_events, capability manifests / agent-memory configs / design configs + `governance_config_authority_v`; seed rows; host-gated governance MCP tools (`incident_list`, `incident_get`, `governance_report_get`, `incident_propose_repair`, `incident_update`) | New, not from source |
| `governance/CREDENTIAL-ENTRY-ARTIFACT.md`, `WATCHDOG-SECURE-CREDENTIAL-ENTRY-SLICE.md`, `watchdog_credential_event.schema.json`, `watchdog-admin-requests/*` | 00:51–01:20 | Credential-entry UI/flow slice for the Watchdog | Separate UI slice, not governance DB |

Additional session-only material: three subagent concern catalogs (pre-planning,
pre-research, pre-coding) were produced in the session — **~189 unique `concern.*`
ids appear in the session log but none were written to the repo**. [observed]

The generated work did **not** carry: the source's 150-document registry, its
ratification/amendment lifecycle, its peer-review record, its ratified core trilogy
and most binding specifications, or its compliance tooling.

---

## 3. What we have now (evolved)

### 3.1 Three planes + DB authority — `core/ai-os-core-plan.v1.json`

- `planId: plan/ai-os-core@2026-12-15`, **status `peer_review`**, owner `rt/owner`.
- Objective: a DB-authoritative AI OS core where **System (governance and
  administration)**, **User (personal projects)** and **Marketplace (licensed apps)**
  have explicit owners, scopes, install paths, capabilities, resources and audit;
  repository = source/publishing plane; Cloudflare = system-administration plane.
- Data authority: system of record = `race_team_findings` D1 via the Cloudflare
  Worker; secret authority = Watchdog Host services (refs only everywhere else).
- 8 slices; the first, *DB authority and profile integrity*, is `in_progress`;
  ownership/roles, app manifest/entitlement, resource middleware, profile manager,
  telemetry/Watchdog, menus, marketplace licensing are `planned`.

### 3.2 Owner decisions recorded this session

- Governance documents repo: **`https://github.com/Glaude-Gode-Harness/AI-OS-Governance`**.
- Cloudflare split: **new "Glaude Gode" account** (owner-reported empty) for
  governance/administration and sensitive data; **jason@hetibank.com** account for
  user files and plugins/apps.
- Repository separation is **multi-repo with child repos**.
- Source reference remains `gateway-global-ai/aios-governing-docs`.

### 3.3 DB slice — measured this session

- Applying `0012` → `0013` → `0014` → seed 0014 to a fresh SQLite database succeeds.
- Result: 7 objects (`governance_findings`, `incidents`, `incident_events`,
  `governance_capability_manifests`, `governance_agent_memory_configs`,
  `governance_design_configs`, view `governance_config_authority_v`); 12 active seed
  rows — 6 capability manifests, 3 agent-memory configs, 3 design configs. [observed]
- **Not deployed**: the live Worker root advertises no governance or
  environment-profile routes; Cloudflare credential refs are missing; the Watchdog
  Cloudflare adapter is inventory-only; the migration request and credential
  bootstrap request were queued and expired; the inventory receipt is `blocked`.
- Not yet built: the three-plane tables (accounts, workspaces, app installations,
  licences/entitlements), the blueprint's domain/concern/stage tables, and the MCP
  endpoints for the 0014 tables.

---

## 4. Comparison and gaps

| Item | Presented (source) | Generated (Dec 15) | Now (2026-12-15) | Gap / decision |
|---|---|---|---|---|
| Governance taxonomy | UI / Kernel / Shell constitutional corpus | 4 enforcement domains (`ai_os`, `harness`, `plugins.owner_install`, `plugins.marketplace`) | 3 ownership planes (System / User / Marketplace) + 4 enforcement domains | Reconcile the two cuts in one document; map domains to planes |
| Document inventory | 150 registered docs, 47 ratified | 9 source docs referenced; all `pending`; no clause extraction | Governance repo target named but not created | Create `AI-OS-Governance`; adopt/adapt/reject clause-by-clause, starting with the 3 core docs + binding specs |
| Amendment / ratification process | Formal workflow + scripts + 1083 review files | Absent | Not restored | Port the lifecycle or explicitly replace it with the Harness decision-record model |
| Concern catalog | Not in source | Blueprint: 17 seed concerns; 3 subagent catalogs (~189 ids) only in session logs | `CONCERN-GRAPH-SCAFFOLD.json` has `nodes: []` | Persist the concern catalog in the governance repo + DB |
| Stage model | Not in source | 8 stages (`pre_*` added) | Pipeline docs only | Define stage contracts/gates per domain |
| Governance DB | Not in source | Migrations 0012–0014 + seed 0014 + governance MCP tools | SQL verified locally; not deployed | Deploy to the Glaude Gode account after host credential + executor exist |
| Three-plane data model | Not in source | Not in SQL | Proposed in the core plan | Add schema (ownership, roles, app catalog/install, licences/entitlements) |
| Resource separation | Not defined | Deploy plan; owner org URL noted | Documented in `RESOURCE-SEPARATION.md` | Execute: create GitHub repo, provision Cloudflare creds + executor, deploy, verify |
| Repo separation | Source is a standalone docs repo | Governance docs live untracked in the Harness checkout | Staged at `/home/jason/src/AI-OS-Governance` (local git, no remote) | Create remote repo under the org and push; remove governance docs from the harness repo |

---

## 5. Next steps (in order)

1. **Create `Glaude-Gode-Harness/AI-OS-Governance`** (org admin required — current
   token gets 403) and push the staged repo.
2. **Reconcile taxonomy:** write the mapping of the 3 planes, 4 enforcement domains
   and the source's UI/Kernel/Shell scope in this repo.
3. **Execute the source mapping:** clause-level adopt/adapt/reject for the core
   trilogy and binding specs, bound to DB/runbook/gate/docs targets.
4. **Persist the concern catalog** (17 blueprint seeds + the three subagent catalogs)
   as records in the governance repo and, when deployed, the governance DB.
5. **Unblock the Cloudflare slice:** host-provide the Glaude Gode account credential
   refs; add the Watchdog host executor for `apply_migration`/`deploy_service`;
   resolve the `0012`/`0013` migration-number collision with the Harness worktree;
   apply `0012`–`0014` + seed to the governance account; verify and record receipts.
