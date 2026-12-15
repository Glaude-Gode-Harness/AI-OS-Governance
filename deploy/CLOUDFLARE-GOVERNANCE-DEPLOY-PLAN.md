# Glaude Gode — Cloudflare Governance Readiness Report and Deployment Plan

**Generated:** 2026-12-15T07:40:00Z (approx, from current session evidence)  
**Scope:** Current repository + protected worktree state, runtime/process state, Cloudflare findings service surface, MCP/admin seams.  
**Objective:** Prepare a clean governance slice for deployment on Cloudflare first; defer broader Harness expansion.

---

## 1) Current state summary (what is set up)

### 1.1 Process/runtime state

- DSH hosts currently running:
  - `web-recovery-20261214-205317` profile
  - `web` profile on `:3081`
- Evidence: `ps` output captured in session.

### 1.2 Filesystem and profile layout

- Profile directories present:
  - `~/.dsh/profiles/dev`
  - `~/.dsh/profiles/web`
  - `~/.dsh/profiles/web-recovery-20261214-205317`
  - plus `main`, `headless`, `render-test`
- `dev` profile isolation is configured:
  - `session-persistence-jsonl.root = dshHomePath('profiles/dev/sessions')`
  - `storage-json.root = dshHomePath('profiles/dev/storages')`
- Evidence: `~/.dsh/profiles/dev/cordis.patch.yml`.

### 1.3 Repository/worktree state

- Root repo (`main`) is dirty with governance + findings + docs + scripts changes.
- Protected worktree `.agents/worktrees/dsh-88b56faa-3aac` is dirty and contains the AI-first foundation and watchdog package work.
- Evidence:
  - root `git status --short --branch`
  - worktree `git -C ... status --short --branch`.

### 1.4 Database and schema assets already prepared (source level)

In source (not fully proven as deployed/active in production):

- Findings worker migrations include:
  - `0012_governance_findings.sql`
  - `0013_incidents.sql`
- Governance MCP surface exists in source:
  - `cloudflare/findings/src/governance.mjs`
- Environment-profile + document-projection deployment workflow exists in protected worktree:
  - `docs/research/ai-first-coding/deploy/environment-profile-host-deploy.json`
- Provisioning script for host-only governance writes exists:
  - `scripts/provision.mjs`
- Watchdog admin plugin exists in protected worktree:
  - `.agents/worktrees/dsh-88b56faa-3aac/packages/watchdog-admin/*`

### 1.5 Cloudflare findings API currently reachable

Live root endpoint confirms service availability:

- `GET https://race-team-findings.sparkling-sky-bb67.workers.dev/` returns service + endpoint list.
- Includes memory REST endpoints (`/api/memory/settings`, `/api/memory/health`) and `/mcp`.
- `/watch_dog` currently responds `401 unauthorized` (route exists and requires bearer token).

### 1.6 Governance policy artifacts present

- Governance run outputs present:
  - `governance/report.json`
  - `governance/findings.json`
  - `governance/state.json`
  - `governance/REPORT.md`
- Repair envelope policy exists:
  - `policy/repair-envelope.json`

---

## 2) Gaps and risks (what is NOT set up or not proven)

### 2.1 Cloudflare DB governance deployment not yet proven end-to-end

- No verified receipt chain in this session proving production apply of governance migrations + activation workflow.
- Host-only operations remain the required execution boundary.

### 2.2 MCP parity drift risk (source vs deployed)

- Source includes governance + memory MCP tool handlers, but authenticated `tools/list` parity is not verified in this session (no `FINDINGS_TOKEN` available in environment).
- Risk: REST and MCP may not expose identical governance capabilities until deployed and parity-tested.

### 2.3 Dirty change surfaces (cannot treat as one deployable unit)

- Root repo and protected worktree both contain mixed concerns (UI, governance, migrations, docs, scripts, onboarding).
- This blocks clean governance-only promotion and raises rollback complexity.

### 2.4 Governance docs/repo separation not yet established

- You requested governance docs to live in a separate repo under `https://github.com/Glaude-Gode-Harness`.
- No dedicated governance-docs repo structure is present yet in this workspace.

### 2.5 Credentials and host execution path still operationally external

- Session environment has no `FINDINGS_TOKEN` set.
- Governance/Cloudflare admin flow depends on watchdog/host secret authority and receipts.

---

## 3) Immediate decision boundary

To keep this controlled and non-sprawling:

1. **Freeze** broad feature work.
2. **Carve governance-only slice** from dirty state.
3. **Deploy governance DB + API/MCP parity first**.
4. **Stand up governance-docs repo** as separate source-of-truth package.
5. **Only then** continue with wider Harness expansion.

---

## 4) Execution plan — Cloudflare governance first

## Phase 0 — Freeze and isolate (same day)

- Create branch/workstream: `governance-cloudflare-foundation`.
- Separate files into governance-only scope:
  - include: governance migrations, governance handlers, provisioning scripts, policy, governance reports/docs.
  - exclude: unrelated UI/onboarding/cross-feature edits.
- Produce a clean diff and baseline checksum list.

**Exit gate:** governance slice stands alone and passes lint/test checks relevant to findings worker + scripts.

## Phase 1 — Governance DB schema deployment (host-owned)

- Apply Cloudflare D1 migrations for governance slice (attended, host-owned):
  - `0012_governance_findings.sql`
  - `0013_incidents.sql`
- Capture receipt with:
  - before digest
  - migration result
  - health check
  - rollback reference

**Exit gate:** D1 schema objects exist and are queryable; no migration errors.

## Phase 2 — Worker deploy + API/MCP parity verification

- Deploy findings worker from governance slice.
- Verify REST surfaces (root index + governance-related routes).
- Verify MCP `tools/list` with authenticated token and record parity report:
  - governance tools present
  - memory tools presence/absence explicitly recorded
  - any drift documented as blocker

**Exit gate:** approved parity report (REST vs MCP) with explicit pass/fail.

## Phase 3 — Watchdog administration contract hardening

- Use watchdog-admin request/receipt seam only (`admin_request_create`, etc.).
- Ensure every governance-affecting admin action records:
  - `secretsExposed=false`
  - bounded scope
  - rollback proof
- Reject partial/blocked receipts for promotion.

**Exit gate:** at least one successful dry-run and one successful attended operation with valid redacted receipt.

## Phase 4 — Governance documentation repo (separate)

Create dedicated repo under org (recommended name):

- `ai-os-governance` (or `glaude-gode-governance`)

Initial structure:

- `/policies/`
  - repair envelope
  - decision classes (approve/return/escalate/block)
- `/runbooks/`
  - cloudflare d1 migration
  - worker deploy + rollback
  - mcp parity check
- `/schemas/`
  - governance report schema
  - incident schema
- `/receipts/`
  - redacted examples
- `/status/`
  - current deployment state
  - known blockers

**Exit gate:** repo exists, baseline docs committed, cross-links back to harness implementation paths.

## Phase 5 — AI OS governance activation checkpoint

- Run governed checkpoint review with explicit outcomes:
  - DB schema: pass/fail
  - REST surface: pass/fail
  - MCP parity: pass/fail
  - watchdog receipt compliance: pass/fail
  - rollback tested: pass/fail

If any fail => `block` with typed blocker; no silent proceed.

---

## 5) Minimum acceptance criteria before “governance ready”

1. Clean governance-only branch and reviewable commit set.
2. D1 governance migrations applied with host receipt evidence.
3. Findings worker deployed from same reviewed digest.
4. Authenticated MCP tool parity report captured and approved.
5. Watchdog admin receipt contract validated (`secretsExposed=false`).
6. Separate governance-docs repo created and linked.
7. Rollback runbook tested at least once in attended mode.

---

## 6) Recommended next actions (order)

1. Approve governance-only slicing boundary.
2. Create governance-docs repo in `Glaude-Gode-Harness` org.
3. Run Phase 1 + 2 with host-admin attended receipts.
4. Produce parity report and blocker list.
5. Promote governance checkpoint; defer Harness-wide additions until pass.

---

## 7) Evidence pointers used for this report

- Root status: `git status --short --branch`
- Worktree status: `git -C .agents/worktrees/dsh-88b56faa-3aac status --short --branch`
- AI OS status baseline: `docs/ai-os/STATUS.md`
- Findings API/MCP drift notes: `docs/API-FINDINGS-MCP.md`
- Governance migrations: `cloudflare/findings/migrations/0012_governance_findings.sql`, `cloudflare/findings/migrations/0013_incidents.sql`
- Governance tools source: `cloudflare/findings/src/governance.mjs`
- Findings root handler/routes: `cloudflare/findings/src/index.mjs`
- Governance policy: `policy/repair-envelope.json`
- Provisioning path: `scripts/provision.mjs`
- Watchdog package readme: `.agents/worktrees/dsh-88b56faa-3aac/packages/watchdog-admin/README.md`
- Generated environment digest: `.agents/worktrees/dsh-88b56faa-3aac/generated/ai-first-harness/profile.digest.json`
- Live service check: `https://race-team-findings.sparkling-sky-bb67.workers.dev/`

---

If you want, next I can draft:

1. the exact **repo bootstrap content** for the separate governance repo, and  
2. a **single run command checklist** for the attended Cloudflare migration/deploy/parity gate sequence.
