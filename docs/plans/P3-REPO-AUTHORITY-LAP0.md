# P3 repo/environment authority — Lap 0 plan

Status: **Lap 0 plan APPROVED by Reviewer 1 (rev 3, subjectDigest 99deb105b8cbb99f34d8dac579b5b2aac60f9f585635a029b9933d1981fec277); implementation is gated on lead acceptance and host/Watchdog receipts. Owner decisions: `owner-p3-decisions-20261216`.**
Plan finding: `p3-repo-authority-plan-20261216-d7ac` (rev 3, approved digest 99deb105…); migration renumbered from 0027 to **0028** after P2 owns 0027.
Migration ownership: **P2 owns 0027; P3 owns 0028** (the next free P3 migration after P0's 0026 and P2's 0027).

## Basis and current facts

- Authoritative repo home: `Glaude-Gode-Harness/AI-OS-Governance` (schema/migrations, governance),
  `Glaude-Gode-Harness/AI-OS-Harness` (board/harness), `Glaude-Gode-Harness/AI-OS-Apps` (marketplace; local checkout missing).
  `dev-interface` is legacy and read-only.
- Live D1: `6ebd6fd405000633fd2129468f69c9da` / `fdfa0143-9dff-4868-b8aa-b65d7da51023`, Worker `race-team-findings`,
  MCP `https://race-team-findings.glaudegode.workers.dev`; ledger 26; P0 archive and P1 work-record are live.
- P1 counts at P3 start: 678 tasks (24 planning + 654 imported), 26 projects, 78 deliverables, 98 evidence
  (78 derived + 20 legacy unverified), 138 goals, 31 board_event; `repo_binding` is empty; no
  `worktree`, `task_binding` or `evidence_identity` exists.
- Active web profile `~/.dsh/profiles/web/package.json` links:
  - `dsh-race-team` -> `link:/home/jason/dev-interface/.agents/worktrees/dsh-88b56faa-3aac`
  - `@local/dsh-watchdog-admin` -> `link:/home/jason/dev-interface/.agents/worktrees/dsh-88b56faa-3aac/packages/watchdog-admin`
  - seven additional `@local` links still point to `dev-interface` (`ai-os-desktop`, `app-builders-mcp`,
    `cloudflare-mcp`, `watchdog-relay`, `findings-mcp`, `race-team-goal-guard`, `race-team-memory`).
- AI-OS-Harness `packages/watchdog-admin` does not contain the active worktree's approval/requestDigest guard;
  `race-team-goal-guard` is absent from AI-OS-Harness; `scripts/check-environment-identity.mjs` exists only in dev-interface.
- Legacy checkouts: dev-interface main `1731ac4` (110 dirty), worktree `dsh-88b56faa-3aac` `ba621a5` (70 dirty,
  2 branch-only commits), worktree `dsh-1db530fb-1262` `788adb4` (3 untracked drafts). Existing P0 archive
  preserves old board state; a fresh baseline is still required before any archive transaction.
- Old `state.repos`: 24 legacy Windows bindings across 17 projects; 8 projects have no repo.

## 1. Schema — migration 0028 (AI-OS-Governance)

Additive only; no destructive change to P1 `project`, `task`, `evidence`, `repo_binding` or legacy `planning_*`.

- `worktree`: `id PK`, `repo_binding_id FK repo_binding(id)`, `path UNIQUE`, `branch`, `commit_sha`,
  `status IN ('active','archived','retired')`, `owner_session`, `baseline_snapshot_id`, `revision`, `created_at`,
  `updated_at`. Board creates/registers worktrees per task; a path may not be registered twice.
- `task_binding`: `task_id PK FK task(id)`, `repo_binding_id FK`, `worktree_id FK`, `branch`, `commit_sha`,
  `bound_by`, `bound_at`, `released_at`, `revision`, timestamps. One current binding per task; every change is
  revision-checked and audited (board_event).
- `evidence_identity`: `evidence_id PK FK evidence(id)`, `repo_binding_id FK`, `repo_path`, `repo_sha256`,
  `commit_sha`, `account_id`, `database_id`, `worker_name`, `worker_version`, `created_at`.
  Evidence identity is required for verified evidence; legacy rows without an identity remain unverified.
- Migration tests: apply 0025/0026/0028 in-memory SQLite; unique/check/CAS/append-only/trigger tests;
  legacy row counts unchanged; P2 0027 is not touched.

## 2. Gate refusal rules

Extend the authoritative AI-OS-Harness `scripts/check-environment-identity.mjs` (ported from dev-interface) with:

- wrangler binding == deployed Worker `FINDINGS_DB` == MCP endpoint; account, database, worker name and
  worker version must agree.
- every active task has one current `task_binding` with repo, branch/worktree and commit;
- every verified evidence row has `evidence_identity` matching the task binding and environment;
- any evidence from another checkout/environment, or with missing/mismatched account/db/worker/version,
  fails the gate; unbound active task/worktree is a gate failure;
- unknown or legacy rows are classified; they are never silently treated as bound.
- Tests cover mismatch, missing identity, wrong checkout/commit, unbound task and passing valid evidence.

## 3. Worktree registration and legacy classification

- Register active authoritative checkouts (AI-OS-Harness main and task-created worktrees) in `worktree`.
- Existing 678 tasks/98 evidence rows have no P3 coordinates: classify them as `legacy-import`
  (no fabricated commit or worktree binding); divergence report reports activeUnbound=0/unclassified=0 and
  reports legacy-import separately.
- Old `state.repos` 24 Windows bindings are inventory only; archive them with the old checkouts; do not
  invent active repo bindings for legacy projects.

## 4. Profile repoint (owner-gated)

Owner decision `owner-p3-decisions-20261216`: **repoint ONLY the 2 board links**, keep the other 7 dev-interface links
and record them as drift.

Owner-approved host transaction, after the approval-guard backport and Reviewer 1 verdict:

1. Back up `~/.dsh/profiles/web/package.json`, node_modules symlinks and hashes; keep the
   `~/.dsh/storages/watchdog_admin` receipt store path unchanged and reachable.
2. Backport the active worktree's approval/requestDigest guard into
   `AI-OS-Harness/packages/watchdog-admin` with tests (store path and receipt semantics preserved).
3. Change only:
   - `dsh-race-team` from `dev-interface/.agents/worktrees/dsh-88b56faa-3aac` to `/home/jason/src/AI-OS-Harness`
   - `@local/dsh-watchdog-admin` from that worktree's `packages/watchdog-admin` to `/home/jason/src/AI-OS-Harness/packages/watchdog-admin`
4. Reload via host/plugin_manager; verify board loads from AI-OS-Harness and `admin_request_get` can still
   read an existing receipt (e.g. `p0import-20261216-002414`).
5. Rollback: restore backup + reload; record rollback receipt. Any mismatch stops the step.
6. The seven remaining dev-interface links (`ai-os-desktop`, `app-builders-mcp`, `cloudflare-mcp`,
   `watchdog-relay`, `findings-mcp`, `race-team-goal-guard`, `race-team-memory`) stay as recorded drift;
   no repoint without a further owner decision.

## 5. Seed removal and old-board write-refusal

Owner decision `owner-p3-decisions-20261216`: seed removal and old Windows `state.json` write-refusal are approved
after the P3 gate, with host receipts.

- Remove static sample/seed imports from the AI-OS-Harness live board path (`src/client/ProjectLabTab.tsx`,
  `src/client/data.ts`) and replace with fail-closed DB projection; if the DB projection/P2 board service is
  unavailable, render an explicit unavailable state rather than falling back to seed data.
- After a fresh baseline snapshot of `/mnt/c/Users/jason/.dsh/project-office/state.json`, apply a host/Watchdog
  file attribute/ACL transaction (or equivalent Windows read-only binding) so the old state is write-refused;
  verify a write attempt fails and the digest is unchanged. No dev-interface edits.
- Keep the P0 archive snapshot `bas_20261216T001820Z` immutable as the old-board source of truth.

## 6. Archive-only legacy checkouts/windows bindings + divergence report

Owner decision `owner-p3-decisions-20261216`: **archive-only after a fresh baseline snapshot; NO deletion.**

- Capture a fresh read-only baseline of dev-interface main + `dsh-88b56faa-3aac` + `dsh-1db530fb-1262`
  (git bundles/tars, dirty patches, sha256; preserve existing baseline) before any archive transaction.
- Dirty worktrees require owner confirmation before archive; no destructive changes and no deletion.
- Governed host transaction archives old checkouts and Windows bindings and records a receipt; archive-only,
  not retire/delete.
- Divergence report covers repo_binding, worktree, task_binding, evidence_identity, profile links and legacy
  classification; acceptance: `activeUnbound=0` and `unclassified=0`, with legacy-import reported explicitly.

## 7. Sequence / gates

- **G0:** lead acceptance + Reviewer 1 digest-bound verdict; no code/DB/profile/Windows changes before this.
- **G1:** migration 0028 + in-memory tests (AI-OS-Governance); no live apply without host/Watchdog receipt.
- **G2:** authoritative package parity (watchdog-admin approval guard backport + tests; identity guard port);
  host profile repoint with backup/rollback/receipt; verify board source + receipt store.
- **G3:** seed removal + old-board write-refusal via host transaction; fresh baseline first.
- **G4:** worktree/binding backfill/classification, archive-only legacy checkouts/windows bindings, divergence report.
- **G5:** independent review. Stop on first mismatch.

## 8. Owner decisions and conditions

- `owner-p3-decisions-20261216`: repoint only the 2 board links; keep the other 7 as drift; seed removal +
  old Windows state write-refusal approved after the P3 gate; legacy checkout archive-only after a fresh baseline,
  no deletion.
- Owner/E-level approvals remain owner-only; profile repoint, seed removal, write-refusal, and archive changes
  require host/Watchdog receipts and rollback. No dev-interface edits; no P4-P5; additive migrations only.
- Open/lead items: missing `race-team-goal-guard` and `AI-OS-Apps` checkout; whether/when to repoint the other 7
  profile links; legacy repo binding backfill; seed-removal dependency on P2/P4 DB board projection.

## 9. Acceptance criteria and tests

- 0028 migration tests and authoritative identity-guard tests pass; P1/P2 tables and legacy counts unchanged.
- Host profile repoint receipt records backup, exact links, rollback, board source verification and receipt-store
  reachability; watchdog-admin approval guard backport tests pass first.
- Seed removed from live path, DB projection fail-closed tested; old Windows state write-refused with unchanged digest.
- Legacy baseline captured; archive-only host receipt; no deletion; divergence activeUnbound=0/unclassified=0.
- Independent review of evidence and digests before completion.
