# Resource Separation — Cloudflare and GitHub

**Status:** draft for owner approval  
**Captured:** 2026-12-15 (UTC)  
**Reconciled:** 2026-12-16 (UTC) — current-state sections updated from verified 2026-12-16 evidence; 2026-12-15 measurements preserved and marked historical.
**Owner directive (this session):**
- Governance documents go to `https://github.com/Glaude-Gode-Harness/AI-OS-Governance`.
- The original source is `https://github.com/gateway-global-ai/aios-governing-docs`
  (UI / Kernel / Shell governing docs).
- Governance is separated into domains and kept clearly apart from user data and apps.
- Sensitive governance data lives in its **own Cloudflare account** (the new
  "Glaude Gode" account, owner-reported empty), separate from the
  **jason@hetibank.com** account which holds user files and plugins.
- The repository structure is **multi-repo with child repos**.

Evidence labels: **[owner]** owner statement in a session; **[observed]** measured
from this host; **[open]** cannot be verified from this host.

---

## 1. Planes and ownership

Source: `core/ai-os-core-plan.v1.json` (three planes) and
`domains/DOMAIN-GOVERNANCE-BLUEPRINT.md` (four enforcement domains).

| Plane | Owner | Write boundary | Install channel |
|---|---|---|---|
| **System — Governance and Administration** | `rt/owner` / System Administration; Host and Watchdog only | Every privileged mutation is receipted; DB is the authority | system release via owner-approved repository and Host/Watchdog deployment |
| **User — Personal Projects** | account / workspace | The account owner and delegated project agents, within workspace scope and explicit grants; scoped copies only | user installation through the AI OS installer and DSH plugin manager; no system authority |
| **Marketplace — Licensed Apps** | publisher / account entitlement | Publisher publishes immutable versions; account installs an entitled version; installation is recorded per account/workspace; system review controls catalog trust and revocation | marketplace catalog + Host installer using DSH plugin manager; requires entitlement and capability grant |

Enforcement domains inside governance: `domain.ai_os`, `domain.harness`,
`domain.plugins.owner_install`, `domain.plugins.marketplace`. Each has its own
runbooks, concern catalog, gates and evidence; no cross-domain implicit approval.

User and Marketplace may add, but may **not** remove, override or bypass a required
system capability, write system records, grant themselves provider credentials, or
read another account/workspace. System secrets stay with the Watchdog Host.

---

## 2. Cloudflare separation

### 2.1 Target layout (owner directive)

| Plane | Cloudflare account | Resources | Access |
|---|---|---|---|
| **System — Governance & Administration** (sensitive) | **Glaude Gode** account (new; owner-reported empty) | governance D1 (`race-team-findings` / governance schema and records); governance Worker (governance MCP + admin/audit); Host-held secrets and credential refs; audit and request/receipt records; system-governed metadata (accounts, principals, roles, permissions, policies, app catalog, app versions, publishers, licences, entitlements, environment profiles, document projections, telemetry/incidents) | Host/Watchdog only; owner-approved receipts; no user or marketplace access |
| **User + Apps** | **jason@hetibank.com** account | user files (storage), user projects and sessions, personal plugins, app payloads, installed app data, marketplace runtime resources | user account owner and delegated workspace agents; no governance DB, no system secrets |

Rules:

1. **Two accounts, no shared tokens.** A Cloudflare API token belongs to exactly one
   plane. A token for the user/apps account must never read or write the governance
   DB, Worker, secrets or admin records, and vice versa.
2. **Sensitive governance data never leaves the Glaude Gode account.** No governance
   table, credential reference, admin receipt or system secret is stored in the
   user/apps account, in a user workspace, or in a repository.
3. **Secrets are host-held.** Only credential *references*
   (`CLOUDFLARE_API_TOKEN`, `CLOUDFLARE_ACCOUNT_ID`, `FINDINGS_TOKEN`, `HOST_TOKEN`)
   appear in plans, DB rows, profiles and prompts. Values live in the host credential
   store; provider execution happens through the Watchdog host adapter only.
4. **Governance DB is the system of record.** The Worker exposes redacted receipts
   (`secretsExposed=false`) for privileged operations. `secretsExposed=true`, blocked
   or partial receipts stop promotion.
5. **System-governed metadata stays with the system.** Per the core plan's proposed
   data model, app catalog / versions / publishers / licences / entitlements are
   system records; they belong in the governance DB in the Glaude Gode account.
   Installed-app data and personal installation settings are user-plane data in the
   jason@hetibank.com account.
6. **Any cross-account copy** is a Watchdog scoped resource copy with a receipt
   (`sourceWritable=false`, `symlinkEscape=false`) and expires; never a shared token
   or a direct path.

### 2.2 Current state

#### 2026-12-15 measurements (historical; superseded where contradicted)

| Fact | Value | Evidence |
|---|---|---|
| Existing findings Worker | `race-team-findings` — `https://race-team-findings.sparkling-sky-bb67.workers.dev` (live; root lists findings/memory routes, no governance routes) | [observed] GET `/` |
| Existing D1 | database `race-team-findings`, id `db45ec95-ee12-4bf1-b2f3-b35fe02a5ed7`, binding `FINDINGS_DB` | [observed] `cloudflare/findings/wrangler.toml` |
| Account hosting the existing Worker/D1 | **unknown** — no Cloudflare credential refs on this host; new account is owner-reported empty | [open] |
| Host credential refs | `DEEPSEEK_API_KEY`, `FINDINGS_TOKEN`, `HOST_TOKEN`, `GITHUB_COPILOT_API_KEY`, `GITHUB_PAT`, `CLOUDFLARE`, and now `CLOUDFLARE_API_TOKEN` (aliased from the stored `CLOUDFLARE` value) + `CLOUDFLARE_ACCOUNT_ID` = `6ebd6fd405000633fd2129468f69c9da` (owner-provided 2026-12-15) | [observed] `~/.dsh/.credentials.yaml` key list; owner message |
| Watchdog inventory receipt `war-cf-inventory-20261215-090133` | `blocked`; checks: `credential: missing`; unknowns: `credential ref unavailable: CLOUDFLARE_API_TOKEN`; `secretsExposed=false` | [observed] admin request read |
| Watchdog inventory retry `war-cf-inventory-20261215-101933` (after refs added) | `blocked`; refs resolved and provider was called; `Cloudflare members inventory failed: HTTP 404`; `secretsExposed=false` | [observed] receipt 2026-12-15T10:19:41Z |
| Watchdog credential bootstrap `war-cf-credential-bootstrap-20261215-085933` | `queued`, `executionId: null`, expired 2026-12-15T09:19:33Z | [observed] admin request read |
| Watchdog migration `war-cf-migration-20261215-090133` | `queued`, `executionId: null`, expired 2026-12-15T09:21:33Z | [observed] admin request read |
| Watchdog Cloudflare adapter | `operations: ['inventory']` only | [observed] `packages/watchdog-admin/lib/cloudflare-host-adapter.js` |
| Governance DB slice | migrations `0012`–`0014` + seed pack 0014 exist in the main checkout, untracked; applied cleanly to a temp SQLite DB (7 objects, 12 active seed rows: 6 capability manifests, 3 agent-memory configs, 3 design configs) | [observed] local apply 2026-12-15 |
| Governance D1 (new Glaude Gode account) | `race-team-findings` uuid `fdfa0143-9dff-4868-b8aa-b65d7da51023` created 2026-12-15T10:53:48Z; migrations 0001–0015 + seeds 0014/0015 applied (130 statements, 0 failures): 4 domains, 37 concerns, 23 onboarding questions, 30 dependencies, 1 gate, 9 capability manifests, 3 memory configs, 3 design configs | [observed] D1 API; receipt in `db/DB-PROVISIONING-RECEIPT-2026-12-15.json` |
| Live Worker governance endpoints | not advertised by the Worker root; governance MCP tools exist in source only | [observed] GET `/`; source `cloudflare/findings/src/governance.mjs` |

**Historical inference (superseded):** because the new Glaude Gode account
was reported empty, the existing `race-team-findings` Worker/D1 had to be in the
jason@hetibank.com account. That would place governance-adjacent data in the user
account and is exactly what this separation is meant to move.

#### Verified 2026-12-16

The current values are in this block. The 2026-12-15 table above is retained as
evidence history; its account/D1/Worker facts and inference are superseded below.

| Fact | Value | Evidence |
|---|---|---|
| Governance Cloudflare account | **Glaude Gode** account `6ebd6fd405000633fd2129468f69c9da` | [observed] `CLOUDFLARE_ACCOUNT_ID` credential ref; D1 + Workers API 2026-12-16 |
| Governance D1 | `race-team-findings`, id `fdfa0143-9dff-4868-b8aa-b65d7da51023`, binding `FINDINGS_DB`; `d1_migrations` ledger 30 — `0025_work_record`, `0026_board_archive`, `0027_board_automation`, `0028_repo_authority`, `0029_board_automation_activation`, `0030_watchdog_relay_poll_index` applied 2026-12-15T23:59:27Z–2026-12-16T03:12:24Z | [observed] D1 query 2026-12-16; `workers/findings/wrangler.toml`; migration ledger |
| Governance Worker | `race-team-findings` at `https://race-team-findings.glaudegode.workers.dev`; live version `7d3c2794-54c6-4149-b46a-be5d1beb3dd8` deployed 2026-12-16T03:21:02Z | [observed] `/health` 2026-12-16; `wrangler deployments list`; deploy receipt `p2deploy-boardroute-20261216-0321` completed (`exe_85690b181515a7c3f849`) |
| Worker source | `workers/findings/` in `AI-OS-Governance` at commit `99087c5`; board route included in PR #3 `43d131b` | [observed] git; deploy receipt `p2deploy-boardroute-20261216-0321` |
| P1/P0/P2/P3 migration receipts | 0025 `p1apply-20261215-235840` (completed); 0026 `p0archive-20261216-001300` (partially_completed; archive insert `p0archive-insert-20261216-001820` completed); 0027 `p2apply0027-20261216-0059` (completed); 0028 `p3apply0028-20261216-0057` (completed); 0029 `p2activate0029-20261216-0311` (completed); 0030 `p3apply0030-20261216-0312` (completed) | [observed] admin request reads 2026-12-16; D1 ledger 30 |
| Host credential refs | `CLOUDFLARE_API_TOKEN` / `CLOUDFLARE_ACCOUNT_ID` resolve and are accepted for D1 and Workers operations; the 2026-12-15 member-inventory HTTP 404 result is historical and was not re-tested in this pass | [observed] D1/Worker API 2026-12-16; historical admin request reads |
| Legacy (superseded) endpoints | Old `race-team-findings.sparkling-sky-bb67.workers.dev` and old D1 `db45ec95-ee12-4bf1-b2f3-b35fe02a5ed7` are not the current environment; the migration to one authoritative environment is recorded in finding `migration-6ebd-complete-20261215` | [observed] findings DB; the 2026-12-15 history above |

### 2.3 Cloudflare cutover sequence

1. **Host-provision the governance-account credential refs** (`CLOUDFLARE_API_TOKEN`,
   `CLOUDFLARE_ACCOUNT_ID`) for the Glaude Gode account into the host credential store
   — host-owned, never a repo file or an agent-visible value. *Refs are now present;
   the first inventory call resolved them but the Cloudflare API returned HTTP 404 on
   `/accounts/<id>/members` — confirm the token belongs to account
   `6ebd6fd405000633fd2129468f69c9da` and has Account Settings + Workers Scripts + D1
   read access.*
2. **Add the Host executor** for `apply_migration` (and `deploy_service`) in the
   Watchdog admin plugin, with before/after digests, verification query, rollback and
   a redacted receipt. Without it the queued requests cannot execute.
3. **Deploy the governance slice to the Glaude Gode account:** apply migrations
   `0012`–`0014` + seed 0014, verify
   `SELECT record_family, scope, key_1, key_2, status FROM governance_config_authority_v`,
   deploy the Worker, record receipts. (Resolve the `0012`/`0013` migration-number
   collision with the worktree's environment-profile/document-projection migrations
   first.)
4. **Re-point** the host MCP/Client configuration to the new account's Worker URL and
   rotate tokens. Confirm old tokens no longer grant governance access.
5. **Remove governance data and governance tokens from the jason@hetibank.com
   account.** Keep only user/app resources there.
6. **Verify the boundary:** the user/apps token cannot read the governance D1/Worker;
   the governance token cannot read user files/apps; receipts show
   `secretsExposed=false`.

---

## 3. GitHub separation

### 3.1 Target layout — multi-repo with child repos

| Plane | GitHub owner | Repository | Role |
|---|---|---|---|
| **System — Governance** | org `Glaude-Gode-Harness` | **`AI-OS-Governance`** (**exists**; origin/main `43d131b`; PRs #1–#3 merged 2026-12-16) | Parent governance repo: constitution, domain packs, concern catalogs, stage contracts, gates, schemas, runbooks, decision ledger, resource separation and source traceability |
| **System — implementation (child repos)** | org `Glaude-Gode-Harness` | child repos, one per implementation/domain (e.g. Harness core, governance DB/Worker, plugin-owner-install, plugin-marketplace) — **to be created/moved** | Code and deployment artifacts that implement the governance docs; the parent repo references each child repo and the implementing commit digest |
| **User — Personal Projects** | `Platform-Economics/*` (current) | `Assumable-Loan-Marketplace`, `platform-economics-site`, `mls-plugin-pro`, `lvr-association`, … | User/business project workspaces; no governance decisions or system secrets |
| **Marketplace / plugins (implementation)** | `Platform-Economics/*` (current) | `dsh-bundles` (plugin market index), plugin/app repos | Licensed app packages and marketplace index |
| **Harness implementation (current)** | `Platform-Economics/dsh-race-team` | current checkout of `/home/jason/dev-interface` (origin) | Harness bundle implementation; today also carries untracked governance docs — those move to the governance repo |
| **Legacy harness repo** | `Platform-Economics/Glaude-Gode-Harness` | old harness repository, **not** the new org | Distinguish from the org of the same name |
| **Reference only** | `gateway-global-ai/aios-governing-docs` | public source at commit `c09b2dff65617ffbbc6fc03dc85b55c920fccaa1` | Presented governance corpus; read-only input, not an implementation target |

Rules:

1. **Governance docs only in the governance repo.** Policies, domain packs, concern
   catalogs, decision records and separation documents live here — not in the harness
   repo, not in a user/app repo.
2. **Implementation in child repos.** The parent repo names each child repo and the
   commit/digest that implements a clause; no code is copied into the parent.
3. **Multi-repo, explicit links.** Child repos remain independent remotes; the parent
   records the linkage (repo + ref/digest) so drift is visible. No submodule
   requirement is assumed.
4. **No secrets, no personal data, no credentials in any repo.** Governance references
   credentials by ref name only.
5. **Access boundary.** Governance org repos are owner/system access only; user and
   app repos stay under their own owners; no shared write identities across planes.
6. **User and marketplace planes cannot approve or mutate governance.** Review and
   acceptance records are governance data.

### 3.2 Current state

#### 2026-12-15 measurements (historical; superseded where contradicted)

| Fact | Value | Evidence |
|---|---|---|
| Org `Glaude-Gode-Harness` | exists, created `2026-12-14T23:00:48Z` | [observed] GitHub API |
| Repos in the org | none visible to the active token (`0`) | [observed] `GET /orgs/Glaude-Gode-Harness/repos` |
| `AI-OS-Governance` | **404 Not Found** | [observed] GitHub API |
| Create repo in org | **403** `You need admin access to the organization before adding a repository to it.` | [observed] POST `/orgs/Glaude-Gode-Harness/repos` |
| Active GitHub identity | `gh api user` → `glaudeGode` (id 141269284); `gh auth status` labels the keyring account `PideaAI` | [observed] |
| Harness checkout remote | `https://github.com/Platform-Economics/dsh-race-team.git`; main = `1a7cba5` = `origin/main`; worktree `dsh-88b56faa-3aac` = `e9a4f73` (local only, not pushed) | [observed] git |
| Local staging of this repo | `/home/jason/src/AI-OS-Governance` (git initialised, local commit only; no remote) | [observed] |

**Historical note:** the zero-repo count, 404, 403, local-only staging and old harness
remote describe 2026-12-15; they are superseded by the 2026-12-16 block below.

#### Verified 2026-12-16

| Fact | Value | Evidence |
|---|---|---|
| Org / repos | `Glaude-Gode-Harness` exists; `AI-OS-Governance` and `AI-OS-Harness` exist | [observed] git remotes + `git ls-remote` 2026-12-16 |
| `AI-OS-Governance` | remote `https://github.com/Glaude-Gode-Harness/AI-OS-Governance.git`; `origin/main` = `43d131b`; PRs #1 `c723d47`, #2 `252a881`, #3 `43d131b` merged; clean checkout | [observed] `git log`, `git ls-remote`, `git status` 2026-12-16 |
| `AI-OS-Harness` | remote `https://github.com/Glaude-Gode-Harness/AI-OS-Harness.git`; main = `7de7fbf`; PR #1 merged | [observed] `git ls-remote`, `git log` 2026-12-16 |
| Git access | stored git credential reads both remotes (`git ls-remote` works); the 2026-12-15 gh CLI token PideaAI 404 on the governance repo is historical — `gh` org-admin access was not re-tested in this pass | [observed] git 2026-12-16; historical note |
| Local staging | `/home/jason/src/AI-OS-Governance` is on main `43d131b` with origin; docs reconciliation worktree `/home/jason/.agents/worktrees/aios-docs-20261216` on branch `docs/reconcile-separation-20261216` | [observed] `git worktree list` 2026-12-16 |

### 3.3 GitHub cutover sequence — status

1. An org admin creates `Glaude-Gode-Harness/AI-OS-Governance` (private) — or grants
   the active token admin access to the org. At 2026-12-15 the active token got 403.
   **Status 2026-12-16: completed** — repo exists; PRs #1–#3 merged on main `43d131b`.
2. Push the staged repo (`/home/jason/src/AI-OS-Governance`) as the initial commit.
   **Status 2026-12-16: completed** — remote `origin/main` = `43d131b`.
3. Move the governance documents out of the harness checkout (`governance/` in
   `/home/jason/dev-interface` — currently untracked) into the governance repo; do not
   commit them to `Platform-Economics/dsh-race-team`.
   **Status 2026-12-16: partially completed** — tracked governance docs live in this
   repo, but untracked `governance/` copies are still present in
   `/home/jason/dev-interface` (observed) and were not removed in this docs-only pass.
4. Create/reparent child repos under `Glaude-Gode-Harness` for system implementation
   (Harness core, governance DB/Worker, domain packs as decided) and record their
   repo + digest in the parent governance repo.
   **Status 2026-12-16: partially completed** — `AI-OS-Harness` exists (main
   `7de7fbf`, PR #1 merged); `workers/findings/` is in `AI-OS-Governance` (commit
   `99087c5`); other child repos and digest records remain pending.
5. Keep user projects and apps under `Platform-Economics` (or their own owners);
   record their ownership in the separation table; no governance records there.
   **Status 2026-12-16: not re-verified** — ownership is recorded in this document;
   no new evidence was collected in this pass.
6. Verify: `AI-OS-Governance` is readable by governance roles only; no secrets are
   present; harness repo has no governance docs; child repo links resolve.
   **Status 2026-12-16: partially verified** — git read access to both org repos
   works via the stored credential; no full secrets/access audit was run and `gh`
   org-admin access was not re-tested.

---

## 3b. Agent-facing Cloudflare MCP connection (implemented 2026-12-15)

- The Cloudflare API MCP server `https://mcp.cloudflare.com/mcp` is connected in the DSH
  Web profile through the config-only bundle `@local/dsh-cloudflare-mcp` and
  `mcp-remote` OAuth. Tools are `mcp__cloudflare__*`.
- OAuth tokens are cached **host-only** at `~/.mcp-auth/mcp-remote-v1/` (mode 600), not
  in a repo, the governance DB or a prompt. Requested scopes include D1 read/write and
  Workers scripts read/edit/write.
- Verified 2026-12-15: whoami `jason@hetibank.com`; accounts visible are Glaude Gode
  (Governance) and Jason@hetibank.com's Account; d1_studio read of the governance DB
  (416 rules, 14 documents, 0 incomplete); D1 write probe created and deleted a temporary
  database.
- **No password file:** the MCP connection authenticates by browser OAuth through `mcp-remote`; tokens live host-only in `~/.mcp-auth` (mode 600) and refresh automatically. No Cloudflare API token, password or client secret is stored in a project secret file, repo, profile or prompt. The host-held Cloudflare API token is not used by this MCP integration.
- **Boundary warning:** this connection currently allows direct agent-side mutations via
  `mcp__cloudflare__execute` and sees both accounts with a user-level OAuth token. It is
  the provider capability, not the Watchdog Host executor. Privileged mutations must be
  routed through the Watchdog request/receipt seam; agent-side use stays read-only until
  that gate exists. See `integrations/CLOUDFLARE-MCP-CONNECTION.md`.

---

## 4. Cross-plane invariants

- Sensitive governance data (governance DB, admin receipts, system secrets) is only
  in the **Glaude Gode** Cloudflare account and the **AI-OS-Governance** repo/org.
- User data and app/plugin data are only in the **jason@hetibank.com** Cloudflare
  account and user/app repos.
- No Cloudflare account, API token, GitHub identity or repository is shared across
  planes.
- Every privileged mutation is a Watchdog request with a redacted receipt
  (`secretsExposed=false`); no agent holds provider credentials.
- DB is the system of record for governance records; the repository is the
  source/publishing plane; files are projections.
- Unknown is not zero: account ownership of the existing Worker/D1 is recorded as
  **open** until credentials exist to verify it.
- Watchdog/System Admin email (2026-12-15): inbound `agent@agents.glaudegode.com` is
  verified (Email Routing subdomain `agents.glaudegode.com`, rule
  `e0aa7bbb3c1047eeb020f570fc772544`, Worker `watchdog-email`, D1 `watchdog-email`); outbound
  Email Sending is verified via the Cloudflare MCP OAuth connection
  (`email-sending.write`). `CLOUDFLARE_SENDING_TOKEN` is a **host credential ref for testing
  forms and logins** (mode 600), never in a project `.secrets.env`, repo or prompt; it is not
  the Watchdog mailbox identity. Temporary separation exception: Worker and D1 are in the
  user account; the `glaudegode.com` apex and its Google Workspace MX were not changed. See
  `integrations/WATCHDOG-EMAIL.md`.
- Watchdog relay (2026-12-15): every agent message is stored in the governance D1
  `watchdog_relay_messages` table (views `watchdog_relay_agent_inbox_v`,
  `watchdog_relay_watchdog_inbox_v`, `watchdog_relay_review_queue_v`); agent-to-agent
  messages require `review_status='pending'` and are reviewed from governance. A DSH host
  plugin (`packages/watchdog-relay`) owns the tools, delivery poller, email bridge from
  `watchdog-email` and the guard that denies direct `send_message`. Agent ids are the
  host-bound DSH session ids for this slice; persistent Race Team identity binding is
  not yet populated. The Cloudflare MCP connection remains profile-wide and is a
  privileged path that must be restricted to Watchdog/System Admin before the relay is a
  hard boundary. See `integrations/WATCHDOG-RELAY.md`.

## 5. Open items for owner decision

1. Exact child-repo names under `Glaude-Gode-Harness` (Harness core, governance
   DB/Worker, domain packs) — the parent/child model is recorded; names are pending.
2. Whether the existing `race-team-findings` Worker/D1 is migrated to the Glaude Gode
   account or recreated there and the old one retired (it currently holds race-team
   roles/runbooks/findings/memory data).
3. Which Cloudflare account holds marketplace entitlement/licence records — this
   document places system-governed metadata with the system DB in the Glaude Gode
   account; confirm if different.
4. Which GitHub identity/credentials the governance org uses; the active token cannot
   administer the org today.

**Status note (2026-12-16):** item 2 is partly answered by §2.2 — the governance D1 and
Worker now run in the Glaude Gode account, and the migration to one authoritative
environment is recorded in finding `migration-6ebd-complete-20261215`; formal
retirement/cleanup of the legacy environment remains an owner decision. Items 1, 3
and 4 remain open; git read access works (verified in §3.2), while org-admin
identity/credential was not re-tested in this pass.
