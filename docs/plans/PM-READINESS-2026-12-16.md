# PM Control Plane — Readiness Audit & Independent Review

**Date:** 2026-12-16 (UTC)
**Auditor / independent reviewer:** `governance-auditor` (task-1; not an author of the implementation)
**Audit window:** 2026-12-16 22:37Z–22:50Z (14:37–14:50 PST) for baseline probes; lead decisions on the contract issues recorded at ~22:47Z and captured in §3A.
**Artifact state:** **baseline readiness audit + recorded lead decisions**, before the candidate code and live activation evidence. The final candidate review and verdict are a separate section to be appended when the lead declares code + live evidence ready.
**Mode:** read-only. No D1 write, no Worker deploy, no profile/config change, no code edit. Secrets were never printed; credential files were inspected by key name only and used only to authenticate read-only GETs.

---

## 0. Method and evidence provenance

| Layer | Method | Evidence used |
|---|---|---|
| Governance D1 `race-team-findings` (`fdfa0143-9dff-4868-b8aa-b65d7da51023`) | Cloudflare API read-only `POST /d1/database/<id>/query` (`SELECT`, `PRAGMA`) | counts, rows, `sqlite_master` DDL, migration ledger |
| BI D1 `platform-economics-bi` (`fe7ea3c5-6723-4be8-892a-3842ba508422`) | same, read-only | node/edge/claim/evidence counts, schema, samples |
| Worker `https://race-team-findings.glaudegode.workers.dev` | Cloudflare API (deployed config) + live HTTP GETs. Unauthenticated probes; authorised probes used the host's existing WSL credential refs, never printed | deploy version/date/bindings; auth-mode matrix; route status and selected response fields |
| Web profile / DSH | `dsh --version`, `--dump-config`, process table, `/proc`, profile `package.json`, `node_modules/@local` links, plugin-manager logs, `~/.dsh/.credentials.yaml` key names only | version, composed config, installed bundles, start time |
| Desktop profile / app | process table, `runtime.json`, `C:\Users\jason\.dsh\profiles\desktop\package.json`, links, credential key names only | desktop DSH version, profile, shell link |
| Shell | `C:\Apps\AI-OS-SHELL` tree + source repo `AI-OS-SHELL-STUDIO` (git at `3984098`) | deployed files vs source, mock/localStorage code |
| WSL/Windows sessions | filesystem listings of `/home/jason/.dsh/sessions` and `C:\Users\jason\.dsh\sessions` | host split between desktop and WSL web |

**Caveat on concurrency:** engineering work was in progress during this window (for example `C:\Apps\AI-OS-SHELL\server\pmProxy.ts` appeared while the audit ran). Those changes are candidate work, not baseline; they are excluded from the "Observed" column and will be reviewed only in the final candidate review. All "Observed" values below are snapshots at the times shown.

---

## 1. Live baseline — verified facts

### 1.1 Databases and migration ledger

- Account used by the governance Worker: `6ebd6fd405000633fd2129468f69c9da` (bindings in `workers/findings/wrangler.toml`; protected-D1 config in web `cordis.patch.yml`).
- D1 inventory (read-only list): `race-team-findings` `fdfa0143-9dff-4868-b8aa-b65d7da51023`; `platform-economics-bi` `fe7ea3c5-6723-4be8-892a-3842ba508422`.
- **Migration ledger: 32 rows.** Latest:
  - `32` `0032_approval_routing_plan_delegation.sql` applied `2026-12-16 21:47:52`
  - `31` `0031_approval_routing.sql` applied `2026-12-16 21:32:40`
  - `30` `0030_watchdog_relay_poll_index.sql` applied `2026-12-16 03:12:24`
  - `29` `0029_board_automation_activation.sql` applied `2026-12-16 03:11:32`
- **`0033_pm_control_plane.sql` is not applied.** Verified by absence of `project_focus`, `velocity_setting`, `velocity_sample`, `agent_session`, `agent_command`, `claim`, `claim_evidence`, `knowledge_link`, `reward_event` in `sqlite_master`; and by `PRAGMA table_info`:
  - `task` has **no** `due_at`, `started_at`, `acceptance_json`, `knowledge_refs_json`.
  - `goal` has **no** `target_at`, `started_at`, `completed_at`, `success_criteria_json`.

### 1.2 Work record (governance D1, read at ~22:40Z)

| Table | Count | Notes |
|---|---|---|
| `project` | 26 | 25 legacy `P-1`…`P-25` + `proj-race-team` ("Race Team", created `2026-12-16T00:03:15.268Z`). Status: 17 active, 9 archived. |
| `goal` | 138 | `proj-race-team` goals: **0**. |
| `task` | 678 | 654 legacy `P-*` + **24** pilot. |
| `deliverable` | 78 | |
| `evidence` | 98 | |
| `gate_result` | 0 | |
| `decision` | 2 | both owner policy approvals (see 1.4). |
| `board_event` | 33 | 31 `status` + 2 `decision`. Latest seq 33 at `2026-12-16T21:54:59.491Z`. |
| `planning_assignments` | 31 | 12 assigned, 1 in_progress, 3 blocked, 15 completed. |
| `planning_artifacts` | 93 | |
| `agents` | 7 | static role templates (`agent-coach-01`, `agent-lead-01`, `agent-planner-01`, `agent-researcher-01`, `agent-reviewer-01`, `agent-supervisor-01`, `agent-worker-01`); `total_runs = 0` on all; `status = active`. |
| `agent_runs` | 0 | |
| `session_binding` | 0 | |
| `repo_binding` | 0 | |
| `board_command` | 0 | |
| `board_archive_snapshot` | 1 | archive projects 25, tasks 654, goals 138. |
| `stage` | 0 | |
| `memory_events` | 6011 | |

Pilot `proj-race-team` detail:

- **0 goals.**
- **24 tasks:** 11 `done`, 10 `assigned`, 3 `blocked`; 4 with `owner_session IS NULL`, 20 with an owner.
- Task `created_at` range `2026-12-12T03:13:10.247Z` … `2026-12-15T21:41:40.498Z`; `updated_at` max `2026-12-15T21:46:58.075Z` (all predate the project row and the automation config enablement).
- **5 board events** for pilot rows (seq 1–5, all `status`, for done tasks `asg-browser-agent-plan-01`, `asg-browser-agent-review-01`, `asg-design-plan-01`, `asg-lead-01`, `asg-repo-merge-01`). There are **no `created`/`assigned` events** for the 10 assigned pilot tasks.
- 28 tasks total have `goal_id IS NULL` (includes all shown pilot rows).
- 10 pilot `assigned` tasks include stale owners (`session-1db530fb-…`, `session-b9f4676d-…`, `session-cb3bf63a-…`, `session-63c4928b-…`) and 4 null owners; they are from closed Dec-12 laps.

Stuck planning assignments (verified, and confirmed **not** in `task`):

- `asg-bi-20261216-lead` — role `lead`, status `in_progress`, owner `session-480a7c15-529e-4e49-bd8e-364f58f2f6b7`, updated `2026-12-16T12:23:55.602Z`.
- `asg-bi-20261216-advisor-plan` — role `planner`, status `assigned`, owner `session-1e593002-37f3-4738-99f8-769e3f9c991b`, updated `2026-12-16T12:23:04.690Z`.
- `asg-bi-20261216-review-plan` — role `reviewer`, status `assigned`, owner `session-82dc4465-bbe8-499f-acfe-a3bb43fcc2e4`, updated `2026-12-16T12:23:04.936Z`.
- `SELECT count(*) FROM task WHERE id LIKE 'asg-bi-%'` = **0**.
- Other `planning_assignments` still `assigned`: `asg-knowledge-library-domain` (null owner), `asg-global-profile-schema`, `asg-global-api-audit`, `asg-global-taxonomy-review`, `asg-tle-research-01`, `asg-tle-review-01`, `asg-tle-plan-01`, `asg-lap0-bootstrap`, `asg-lap0-bootstrap-lead`, `asg-lap0-bootstrap-reviewer` (three of these null-owner). Three older rows are `blocked`.

### 1.3 Board automation config, cursor, notifications

`board_automation_config` (9 rows; all read live):

| key | value | updated_at |
|---|---|---|
| `enabled` | `1` | `2026-12-16T03:11:32.972Z` |
| `pilot_project_id` | `"proj-race-team"` | `2026-12-16T03:11:32.972Z` |
| `wip_in_progress_per_project` | `5` | `2026-12-16T01:05:09.816Z` |
| `wip_open_board` | `25` | `2026-12-16T01:05:09.816Z` |
| `lease_seconds` | `30` | `2026-12-16T01:05:09.816Z` |
| `idle_minutes` | `15` | `2026-12-16T01:05:09.816Z` |
| `notification_retry_cap` | `3` | `2026-12-16T01:05:09.816Z` |
| `approval_expiry_hours` | `24` | `2026-12-16T01:05:09.816Z` |
| `repeated_round_limit` | `3` | `2026-12-16T01:05:09.816Z` |

- **`board_automation_cursor` = 0 rows. `board_notification` = 0 rows. `board_command` = 0 rows.**
- **No `auto_dispatch_since` key exists.**
- Therefore, despite `enabled = 1` and pilot set, **board automation has never drained live** (no lease/cursor row, no notification, no command).

### 1.4 Watchdog policy and memory settings

- `approval_routing_policy`:
  - `arp-2026-12-2` version `2026-12.2`, status **active**, created `2026-12-16T21:47:49.974Z`, activated `2026-12-16T21:54:59.491Z`, approval request `apr-policy-2026-12-2`, requested by `host-provisioning`.
  - `arp-2026-12-1` status `retired`, retired `2026-12-16T21:47:49.974Z`.
- `approval_request` = 2 rows, both `approved`:
  - `apr-policy-2026-12-1` decided `2026-12-16T21:54:46.928Z`, decision `owner-approve:policy-approval:arp-2026-12-1:d35fa265985245`.
  - `apr-policy-2026-12-2` decided `2026-12-16T21:54:59.491Z`, decision `owner-approve:policy-approval:arp-2026-12-2:444cc3411efc4b`.
- Policy rules (active): `defaultRoute: owner`; `plan-delegated-privileged-provider-mutations` routes `deploy_worker`, `apply_migration`, `create_resource` on provider `cloudflare` to `delegated_reviewer` (`rt/reviewer`, `requiresPlanEnvelope: true`, `requiresIndependentDecision: true`); owner-reserved operations include `profile_repoint`, `board_seed_cutover`, `legacy_state_write_refusal`, `legacy_checkout_archive`; owner risk flags `irreversible|destructive|sensitive`; owner scope classes E1–E6; `delegated-routine-governance-records` for `inventory`, `planning_assignment_create`, `create_governed_bi_lap`.
- **Live approval automation evidence = none yet:** `approval_plan_envelope = 0`, `approval_plan_step = 0`, `independent_decision_reference = 0`, `receipt_reference = 0`, `gate_result = 0`. The two decisions are policy approvals, not a plan-envelope flow.
- `memory_settings`:
  - `global` / project `race-team` row revision **16**, updated `2026-12-16T21:48:12.137Z` by `host`; its `values_json` contains `watchdog: {enabled: true, mode: "enforce", strictness: "moderate"}` (and `health.enabled: true`, `memory.enabled: true`, `mode: "copy-on-write"`).
  - `project` / `race-team` row revision 2, updated `2026-12-12T06:38:04.478Z`.

### 1.5 BI knowledge database (`platform-economics-bi`)

- `nodes` **1133** (all `status = active`): concept 448, evidence 177, passage 177, claim 115, example 90, template 41, proof 31, explanation 20, rule 20, source 10, vertical 4. Sample node ids: `binding:aeo-kv`, `binding:ai`, `binding:auth-db`, ….
- `edges` **1835**; top types: `about_topic` 323, `applies_to` 226, `evidence_from_passage` 177, `passage_from_source` 177, `supported_by` 177, `HAS_CAPABILITY` 175, `USES_STACK` 137, `template_fit` 91, `REQUIRES_BINDING` 58, `concern_of` 47, `derived_from` 45, `looks_like` 45, `HAS_KEYWORD` 41, `SOURCED_FROM` 41, `in_family` 41.
- `claims` **177**, all `status = draft` (claim_kind: claim 115, proof 31, explanation 20, example 11); `evidence` **177**; `claim_citations` **177**; `source_documents` 10; `source_passages` 177.
- The graph is populated and readable; **no claim is active/verified** yet (live read of `claim:S1-C01` returns `status: "partial"` with unknown `not_active`, "claim status is draft").

### 1.6 Worker — deployed state and live routes

- `race-team-findings`: deployed version **`e42c72af-0a99-4a6c-968e-34cdf78f5c73`** (100%), deployment created **`2026-12-16T21:54:26.862547Z`**; `workers.dev` `race-team-findings.glaudegode.workers.dev` on; bindings `FINDINGS_DB` → `race-team-findings`, `BI_DB` → `platform-economics-bi`; logs disabled, traces disabled; previews enabled.
- Auth behaviour (probed live on `/api/board/config`):

| Sent | Result |
|---|---|
| none | `401 {"error":"unauthorized","hint":"Authorization: Bearer <FINDINGS_TOKEN>"}` |
| `Authorization: Bearer FINDINGS_TOKEN` only | `403 {"ok":false,"error":"host_token_required"}` |
| `x-host-token: HOST_TOKEN` only | `401 unauthorized` |
| bearer **and** host token | `200 {"ok":true,"config":{…}}` |

- Live route status (with valid bearer + host token unless noted):
  - `GET /` → 200 (service/endpoint index).
  - Board (bearer + host required): `/api/board/config` 200; `/api/board/projects` 200; `/api/board/tasks?projectId=proj-race-team&limit=2` 200; `/api/board/events?after=31&limit=3` 200 (seq 32–33 decision events); `/api/board/notifications?status=pending` 200 `[]`; `/api/board/approval-requests?status=all` 200; `/api/board/bindings?taskId=asg-lead-01` 200 `[]`.
  - Approval routing (bearer + host required): `/api/approval-routing/policy` 200 active `arp-2026-12-2`; `/api/approval-routing/readback` 200.
  - BI read: `/api/bi/read/search?q=velocity`, `/api/bi/read/claim?id=claim:S1-C01`, `/api/bi/read/rules` → 200 with **bearer alone** as well as bearer+host (host token not required for BI read). `search?q=velocity` returned `no_match`; `claim:S1-C01` returned its citation and draft status. (Note: the brief says "board/BI require bearer + x-host-token"; live behaviour is: board and approval-routing require both; BI read requires bearer only.)
  - **`/api/pm/*` → `404 {"error":"not found"}`** with valid bearer + host tokens (`/api/pm/bootstrap`, `/api/pm/dashboard`, `/api/pm/agents`). Not deployed yet.
- Source repo: `workers/findings/src/index.mjs` dispatches `/api/bi/read/`, `/api/bi/`, `/api/board/`, `/api/approval-routing/`; no `/api/pm/` yet. `board-api.mjs` checks `x-host-token`; `index.mjs` checks bearer first on every `/api/*`; `tokenOk` accepts only `Authorization: Bearer <FINDINGS_TOKEN>`.

### 1.7 DSH profiles and hosts

- **WSL web host:** global `@deepseek-ai/dsh` version **`0.2.2-rc.3`** (`dsh --version`). Process `node /home/jason/.local/bin/dsh web`, PID 472705, working dir `/home/jason/.dsh/profiles/web`, started **2026-12-15 18:54:56 PST (≈2026-12-16T02:54:56Z)**, listening `127.0.0.1:3080`. Unauthenticated `GET http://127.0.0.1:3080/` → **401** `dsh web authentication required; reopen the URL printed by dsh web.`
- **Windows desktop app:** `runtime.json` at `C:\Users\jason\.dsh\dsh-runtimes\dsh-primary-runtime` says **`desktopVersion: 0.2.2-rc.5`**. DeepSeek Harness host process runs `app.asar\dsh\node_modules\@deepseek-ai\dsh-desktop-host\lib\index.js` with profile `C:\Users\jason\.dsh\profiles\desktop`; GUI listens `127.0.0.1:51060`. This is the host the current audit/team sessions run on.
- **Web profile `package.json`:** dependencies include `@local/dsh-board-automation` → `link:/home/jason/src/AI-OS-Harness/packages/board-automation`, `@local/dsh-watchdog-admin`, `@local/dsh-ai-os-desktop` → `link:/home/jason/dev-interface/packages/ai-os-desktop`; bundles include `@local/dsh-board-automation`, `@local/dsh-watchdog-admin`, `@local/dsh-ai-os-desktop`; **does not include `@local/dsh-aios-shell-studio`**.
- Composed web config (`dsh --profile web --dump-config`) for board automation: `id: board-automation`, `name: '@local/dsh-board-automation'`, `config: {pollMs: 2000, consumer: host-board-automation}` — **no `apiBase`**. No `FINDINGS_URL` in WSL credential refs (see 1.9) and none in `/proc/472705/environ`.
- Web profile install history: board-automation installed 2026-12-15 17:14 local (`operation-3Tjere`); re-linked 19:09–19:10 (`operation-lusvWT`, `operation-Gtjmca`); process started 18:54:56 local, i.e. between those events.
- **Desktop profile `package.json`:** dependencies include `@local/dsh-aios-shell-studio` → `link:C:/Apps/AI-OS-SHELL`; bundles include `@local/dsh-aios-shell-studio` (in main slot, replaced old panel). Link resolves: `C:\Users\jason\.dsh\profiles\desktop\node_modules\@local\dsh-aios-shell-studio` → `..\..\..\..\..\..\..\Apps\AI-OS-SHELL` (created 2026-12-16 02:43 local). Desktop bundles **do not** include `@local/dsh-board-automation` or `@local/dsh-watchdog-admin`.
- `ctx.agents` API in **rc.3** (verified in installed source/docs, not assumed): `ctx.agents.get(id)`, `ctx.agents.list()`, `ctx.agents.resume({ resumeSessionId, agentOptions?, signal?, setup? })`; `Agent.status` is `'idle' | 'running'`; `agent.followup(message)`, `agent.cancel(cause, {keepInbox?})` with `AgentCancelCause` including `{kind:'user'}`; `ctx.sessionPersistence` exposes `list()`/`stat()`. The brief's rc.5 version attribution is wrong, but the required capability exists in rc.3. `resume` can only load sessions persisted in the **WSL** DSH home.
- Web `cordis.patch.yml` contains **two** `watchdog-admin` patch entries (the second adds `approvalRouting: {enabled: true}`); this is a config oddity to verify does not double-mount.

### 1.8 AI OS Shell (desktop) and web-version state

- Source repo `Glaude-Gode-Harness/AI-OS-SHELL`: local `/home/jason/src/AI-OS-SHELL-STUDIO` on `main` at **`3984098`** ("feat(devlab): introduce developer lab workspace and planner endpoints"), clean. `/home/jason/src/AI-OS-SHELL` is the same commit, clean.
- Deployed package `C:\Apps\AI-OS-SHELL`: **no `.git`**; contains source + DSH Host/client conversion (`index.js`, `client.js`, `server/host.js`, `server/host.ts`, `server/apiApp.ts`, `cordis.patch.yml`, `locale`, `docs`, `scripts`, `test`, `verification`). `client.js` 432,435 bytes, built 2026-12-16 04:27 local. `.secrets.env` exists (key names: `GEMINI_API_KEY`, `GITHUB_AIOS`; values not read). `.env.example` keys: `APP_URL`, `GEMINI_API_KEY`.
- Desktop runs this package (profile link + bundled `@local/dsh-aios-shell-studio`; process args use profile `desktop`). The Shell is therefore **deployed on the Windows desktop app**.
- **Web version is not deployed with the Shell:** web profile still bundles the old `@local/dsh-ai-os-desktop` (dev-interface "global panel: background, desktop icons, footer Start menu and user menu"), not `@local/dsh-aios-shell-studio`. Port 3080 requires the printed auth URL. Web-version deployment of the Shell is **missing**.
- **Mock/localStorage in the deployed Shell (baseline):**
  - `src/types/devLab.ts`: `INITIAL_DEV_LAB_PROJECTS` contains `"Q3 Planning Workspace"` (line 498) and `"Vertical Marketplace Plugin"` (line 664); `DEV_LAB_STORAGE_KEY = "aios_developer_lab_projects_v1"`; `loadDevLabProjects()` falls back to the starter projects on missing/invalid/empty storage (lines 670–681); `saveDevLabProjects()` writes localStorage (lines 684–688).
  - `src/components/DeveloperLabOverlay.tsx`: uses `useState(() => loadDevLabProjects())` and persists via `saveDevLabProjects` (lines 17–18, 41, 56). These are the "Projects Workspace" cards called out in the brief and must be replaced by DB data with an explicit unavailable state and no sample fallback.
  - `src/App.tsx` 1,826 lines; `DeveloperLabOverlay` mounted at line 1569. No PM screen / PM API proxy at baseline (candidate `server/pmProxy.ts` appeared in-progress during this audit; not assessed here).
- **WSL/desktop session split:**
  - WSL DSH home `/home/jason/.dsh/sessions` has 3 project buckets; `--home-jason-dev-interface--` has 172 session dirs, latest mtimes `2026-12-16 12:16–12:39` local. The six WSL sessions referenced by planning assignments all exist (`session-82dc4465-…`, `session-480a7c15-…`, `session-1e593002-…`, `session-bb1fc237-…`, `session-d7ac001c-…`, `session-56f50214-…`).
  - Desktop DSH home `C:\Users\jason\.dsh\sessions\--C-Apps-WatchDogAdmin--` has sessions modified at **2026-12-16 14:37:22 local** (the current audit/team window), plus an older `session-01a2e812-…` at 12:34. The current lead/teammate sessions are therefore **desktop-host sessions**, not WSL-web-host sessions. `ctx.agents.get(sessionId)` in the WSL web host will not see them; one host cannot pause/wake or `get` an agent live in the other host.

### 1.9 Credential presence (names only — no values)

- **WSL** `/home/jason/.dsh/.credentials.yaml` refs: `DEEPSEEK_API_KEY`, `GITHUB_COPILOT_API_KEY`, `FINDINGS_TOKEN`, `GITHUB_PAT`, `HOST_TOKEN`, `CLOUDFLARE_API_TOKEN`, `CLOUDFLARE_ACCOUNT_ID`, `CLOUDFLARE_SENDING_TOKEN`, `GITHUB_AIOS`. **No `FINDINGS_URL`.**
- **Desktop** `C:\Users\jason\.dsh\.credentials.yaml` refs: `DEEPSEEK_API_KEY`, `GITHUB_TOKEN`, `CLOUDFLARE_AI_GATEWAY_API_KEY`, `CLOUDFLARE_API_TOKEN`, `CLOUDFLARE_OAUTH_CLIENT_ID`, `CLOUDFLARE_OAUTH_SCOPES`, `DEPENDENCY_HYGIENE_KEY`, `GLAUDE_LIBRARY_INGEST_TOKEN`. **No `FINDINGS_TOKEN`, no `HOST_TOKEN`, no `FINDINGS_URL`.**
- Process environment of WSL `dsh web` (names only) contains no `FINDINGS_URL`; no `.env` files exist in `/home/jason/.dsh/profiles/web`, `/home/jason/src/AI-OS-Harness`, `/home/jason/src/AI-OS-Governance`, or `/home/jason`.

### 1.10 Board-automation code baseline (AI-OS-Harness, working branch)

- `packages/board-automation/lib/client.mjs`: `request()` sends `content-type` + `x-host-token` only — **no `Authorization: Bearer`**. `resolve()` needs `config.apiBase` or `credentials.resolve('FINDINGS_URL')`; throws `board api base is not configured` if neither; throws `HOST_TOKEN is not configured` if token missing.
- `lib/service.mjs`: drains `board_event` under lease; `deliverPending` uses only `agents.get(sessionId)` + `agent.followup`; **no resume**, no pause/control, no telemetry sample, no auto-dispatch, no planning-assignment handling.
- `lib/engine.mjs`: handles `task` `created`/`p2_status`/`gate`/`decision`, `deliverable` `submitted`, and approval matching. **No `planning_assignment` handling.**
- `packages/board-automation` has **zero** occurrences of `planning`.
- `index.js` injects `['agents','credentials']`, ticks every `pollMs` (2000 default), logs only errors.

---

## 2. Readiness matrix — owner requirements (a)–(i)

Legend — **Ready:** live and verified; **Partial:** some layer live, work remains; **Missing:** not present in live state; **Blocked:** present/planned but a concrete defect or dependency prevents working.

| # | Owner requirement | Status | Live evidence | What is missing / blocker |
|---|---|---|---|---|
| a | **DB-backed structured projects** | **Partial → Missing** | 26 `project` rows in D1 (25 legacy + `proj-race-team`); `GET /api/board/projects` 200 with counts; `GET /api/pm/*` 404. Legacy rows carry free-text `description`; project table has no stage/focus. | No `project_focus`/PM schema (0033 not applied); no PM API; no structured project create/update endpoint in the contract; Shell Projects Workspace reads localStorage mock (1.8). Legacy `active` rows (16 legacy active) are not marked read-only/archived by the UI. |
| b | **Shared project focus** | **Missing** | No `project_focus` table; pilot has 0 goals; no focus row can exist. | 0033 + `POST /api/pm/focus` (owner header) + read in dashboard/bootstrap; active goal validation; cross-host visibility (desktop has no tokens → 503; web only). "Shared" across agents requires focus in every agent's context payload. |
| c | **Goals / tasks / timeline** | **Partial** | `goal` 138 / `task` 678 tables + live read routes; pilot 0 goals / 24 stale tasks; events 33. | 0033 columns absent; no PM create/update routes; no timeline; `started_at`/`completed_at` not set by any defined transition; pilot tasks have null due dates; ID generation and pilot-only writes unspecified; Stage history not persisted (focus only has current `stage` + `set_at`; `stage` table 0 rows). |
| d | **Agent status + pause/wake** | **Missing → Blocked** | `agents` = 7 static templates with `total_runs=0`; `agent_runs=0`; `session_binding=0`; no `agent_session`/`agent_command`. WSL sessions exist (1.8); rc.3 has resume/cancel/followup/status. | 0033 tables + PM routes; board automation never drained (1.3/1.10); automation auth/base defects (C1); no roster/discovery; no pause/wake processing; host split: desktop team sessions are not in WSL web host (`ctx.agents.get` sees only WSL-live agents; `resume` sees only WSL-persisted sessions); desktop profile has no automation plugin or tokens. |
| e | **Velocity max/target telemetry** | **Missing** | No `velocity_setting` / `velocity_sample`; zero samples; `wip` config is 5/25 (board WIP, not velocity). | 0033 + seed (8/6/0.75/3600 planned) + daily sample collection + time-weighted average; no live observed average, sampleCount, withinCap/withinTarget; no route in contract for `POST /api/pm/velocity/sample` (only referenced); no definition of `running` source/gaps; no enforcement proof. |
| f | **Watchdog approval routing & automation** | **Partial** | Policy `arp-2026-12-2` active; router live (`/api/approval-routing/policy` + `/readback` 200); memory watchdog `enforce`/`moderate` rev 16; 2 approved policy requests; `decisions=2`. | Live approval automation unproven: `approval_plan_envelope=0`, `plan_step=0`, `independent_decision_reference=0`, `receipt_reference=0`, `gate_result=0`. No live plan-envelope → independent decision → gate → receipt chain. Active policy routes `apply_migration`/`deploy_worker` via delegated reviewer; brief's "owner-authorized Host-operator" path may bypass it (C8). Duplicate `watchdog-admin` patch entries. Dashboard pending approvals not yet implemented. |
| g | **Claims + knowledge graph** | **Missing (tables) / Ready (graph)** | BI: 1133 nodes (all active), 1835 edges, 177 claims (all draft), 177 evidence; BI read API live (search/claim/rules 200); 93 planning artifacts. Governance: no `claim`, `claim_evidence`, `knowledge_link` tables. | 0033 tables + PM claim/KG routes + validation against BI nodes; claims are not yet line-by-line in governance D1; BI claims are draft; no evidence-backed verified claim; no deliverable/publish endpoint for `publishes`; research candidates (`docs/research/pm-rewards-kg/`) not delivered/verified. |
| h | **AI OS Desktop PM screen** | **Missing** | Desktop Shell live (desktop profile bundles `@local/dsh-aios-shell-studio` → `C:\Apps\AI-OS-SHELL`; DSH rc.5). Shell has DeveloperLab (Planner/Canvas, Developer/Browser) but no PM screen; projects are mock (1.8). | UI components + client build; PM proxy in Host; **desktop Host credential refs lack `FINDINGS_TOKEN`/`HOST_TOKEN`/`FINDINGS_URL`** → contracted proxy returns 503 on desktop; only WSL web has tokens. Must decide desktop live-data vs explicit unavailable. Planner/Developer structured-output requirement unresolved (C9). |
| i | **Web-version deployment** | **Missing** | WSL web host running on 3080 (DSH rc.3, profile web, auth required); web profile has old `@local/dsh-ai-os-desktop`, not Shell Studio; local agent team runs on desktop host, not web. | Add `@local/dsh-aios-shell-studio` bundle/link to web profile; decide old panel keep/disable; build client+host; restart web host (process has been up since Dec 15 18:54 local); verify via authenticated URL (3080 unauth = 401); commit conversion/overlay files to `AI-OS-SHELL` (deployed folder has no `.git`). |

### Owner-requirement traceability

| Owner requirement | Baseline verdict |
|---|---|
| **No prose board records** | **Not yet met for new work / partially inherited.** Legacy tables contain free-text `description`/`brief`/`goal_text`/`acceptance`; 25 legacy projects and 654 legacy tasks remain. The pilot has 24 prosaic legacy tasks. Contract enforcement is pilot-only and new writes only; acceptance element shape, lengths, and prose/markdown rejection are not specified (C7). Claims table not yet present. |
| **Claims one per row with evidence** | **Planned only.** No governance claim table; BI has 177 draft claims with evidence/citations. Need atomic statement limits and mandatory supporting evidence for `supported`/`verified` (C7). |
| **Knowledge-graph continuity idea → publishing** | **Data present, links absent.** BI graph is real and readable; governance `knowledge_link` absent. `publishes` relation exists in the contract, but no deliverable/publish endpoint is in scope; stage history is not persisted, so "idea → research → plan → build → review → publish" is a current-stage label, not a recorded progression (C7/C11). |
| **Max 8 agents / target 6** | **Not yet stored or measured.** No `velocity_setting`/`velocity_sample`; 0 samples; planned seed 8/6/0.75/3600. No live observed running count or average; cap enforcement unproven. |
| **Automation must not need manual owner assignment/wake** | **Not met at baseline; blocked by concrete defects.** (1) board automation cannot authenticate (no bearer) and cannot resolve base (no apiBase/FINDINGS_URL); (2) planning assignments (3 BI stuck + 10 other assigned) are invisible to task-only automation; (3) no auto-registration/discovery of seats; autoAssign is opt-in on a route not yet existing; (4) `auto_dispatch_since` not configured; (5) desktop vs WSL host split means the WSL automation host cannot see/wake current desktop team sessions. |

---

## 3. Contract review — issues to fix before coding lands

Numbered for tracking; sent to the lead at 22:46Z. Each has live evidence.

**C1 — Board automation cannot authenticate or resolve its base (blocker).**
- Auth matrix (1.6): bearer-only → 403 `host_token_required`; x-host-token-only → 401; both → 200.
- `BoardApiClient` sends only `x-host-token`; `resolve()` needs `config.apiBase` or `FINDINGS_URL`; neither exists in the composed web config or credential refs/env (1.7, 1.9).
- **Fix:** resolve and send `Authorization: Bearer FINDINGS_TOKEN`; set `apiBase` (or `FINDINGS_URL`) in web profile board-automation config; add tests against the real auth requirements. This also explains the "never drained" state (cursor 0 / notifications 0) even though `enabled=1`.
- **Also missing from the route contract:** `GET /api/pm/agents` and `POST /api/pm/velocity/sample` are referenced by the automation section but absent from the `/api/pm/*` route list. Add them (or state that `/api/pm/agent/sync` is the only sample path and drop the other reference).

**C2 — Planning assignments are outside automation (blocker for the 3 stuck BI items).**
- Verified: `planning_assignments` 31; 3 BI stuck (`asg-bi-20261216-lead` in_progress 12:23:55Z; `asg-bi-20261216-advisor-plan`, `asg-bi-20261216-review-plan` assigned 12:23:04Z); `task` rows LIKE `asg-bi-%` = 0; board-automation/engine have no planning handling.
- **Fix:** add planning-assignment dispatch (poll `GET /api/planning/assignments?status=assigned|in_progress`; idempotency per assignment + revision; wake via same pause/cap/resume rules; receipts) with a **scope/since filter** so the other 10 old `assigned` planning rows (4 null owner) are not woken. Note no `board_event` entity type for planning assignments and `board_notification.event_seq` is NOT NULL; specify notification/audit representation. Expose open planning assignments in `GET /api/pm/dashboard` (and `bootstrap`).
- The 3 BI owners' sessions exist in WSL persistence (1.8), so `resume` is feasible from the WSL web host; live-vs-persisted is still unproven (Unknown U2).

**C3 — `board_event` CHECK forbids the proposed focus/agent/claim triggers.**
- Live DDL: `entity_type CHECK IN ('project','repo_binding','goal','stage','task','deliverable','evidence','gate_result','decision','session_binding')`. `project_focus`, `agent_session`, `claim` are not allowed. Rebuilding `board_event` (append-only, 33 rows, referenced by the automation cursor) is not additive.
- **Fix:** drop those triggers from 0033 or use a separate append-only `pm_event` table; do not change `board_event`'s CHECK. If a project-level event is desired, `entity_type='project'` is allowed but should not break the automation drain (engine ignores unknown event types).

**C4 — DSH version claim is wrong; capability exists in rc.3.**
- WSL web host: `0.2.2-rc.3`; desktop: `0.2.2-rc.5`. rc.3 source/docs confirm `ctx.agents.resume({resumeSessionId, …})`, `get`/`list`, `agent.cancel({kind:'user'},{keepInbox:true})`, `agent.followup`, `status` `'idle'|'running'`, `ctx.sessionPersistence.list/stat`.
- **Fix:** correct the brief; implement against rc.3 semantics; remember `ctx.agents` is per-host and `resume` only loads WSL-persisted sessions; restart the WSL web host after plugin changes.

**C5 — Desktop PM path has no credentials (owner requirement h at risk).**
- Desktop credential refs have no `FINDINGS_TOKEN`/`HOST_TOKEN`/`FINDINGS_URL`; desktop Shell is live on the desktop app. As contracted, the desktop Host proxy cannot call the Worker (503 "creds missing"). `server/pmProxy.ts` fallback to `~/.dsh/.credentials.yaml` on Windows resolves the desktop file, which lacks the tokens.
- **Fix / decision:** either (a) owner/Host provisions the same token refs into desktop DSH credentials (reference names only; no values in files), or (b) make the desktop Shell surface an explicit "PM unavailable on this host — open the web host" state and set the acceptance expectation accordingly, or (c) route desktop PM through the WSL web origin. Do not silently show mock/empty data. Add an acceptance check for whichever is chosen.

**C6 — Web deploy specifics.** Web profile needs `@local/dsh-aios-shell-studio` (link to `C:\Apps\AI-OS-SHELL`) and removal/disable of old `@local/dsh-ai-os-desktop` (both insert main-canvas entries; avoid duplicate). Rebuild client+host, restart WSL web, verify via authenticated URL (unauth 3080 = 401). Commit conversion/overlay files: `C:\Apps\AI-OS-SHELL` has no `.git`; source repo `AI-OS-SHELL-STUDIO` at `3984098` is clean; deployed differs (server/host, apiApp, pmProxy, tests, build outputs). Do not commit `.secrets.env`.

**C7 — Structured contract under-specified; define before coding.**
- `acceptance[]` and `successCriteria[]` element schema (strings vs objects), max lengths, markdown/newline caps; `knowledgeRefs` validated against BI `nodes`; role validated against role/template registry; PM writes pilot-only (reject legacy `P-*`); `started_at`/`completed_at` set on transitions; collision-safe `G-<next>`/`T-<next>` (existing IDs not guaranteed contiguous; 138 goals / 678 tasks); `auto_dispatch_since` key must exist and be set **before** creating G-139 tasks.
- Claims: one atomic statement per row; max length/no multi-paragraph blobs; `supported`/`verified` require ≥1 supports evidence; evidence_ref format/source; contradictions allowed. KG: validate node exists; relation/entity constraints; deliverable/publish path for `publishes` or explicit "links only" continuity.
- Auto-assign: for "no manual owner assignment", default `autoAssign` to true when an eligible seat exists (or define the always-on rule); define seat discovery/auto-registration from live WSL sessions (not only manual `/agent/register`); define behavior when no seat exists (surface unassigned, never silent stall); respect paused/max 8.
- `GET /api/pm/dashboard` must return explicit null/unavailable for velocity before samples exist (no invented 0 average).

**C8 — Approval-routing activation path is ambiguous vs the active policy.**
- `arp-2026-12-2` routes `apply_migration`, `deploy_worker`, `create_resource` (cloudflare) to `delegated_reviewer` with plan envelope + independent decision. Live: plan envelopes/steps/independent decisions/receipts/gate results all 0.
- **Fix:** state whether 0033 apply + Worker deploy use the delegated route (plan envelope → independent reviewer decision → Host receipt; reviewer can issue the independent decision) or an explicit owner reservation; record it. Make this lap's migration/deploy the first live end-to-end proof of (f), and surface pending approvals/policy posture in the dashboard.
- Also verify the duplicate `watchdog-admin` patch entries do not double-mount; remove the stale duplicate.

**C9 — Planner/Developer outputs vs "all inputs and outputs structured".**
- Contract says "at least keep current behavior + pass live context"; owner says all inputs and outputs structured. Decide whether Planner/Developer outputs must be captured as structured plan/claims this lap (add capture route/acceptance) or are an explicit known gap. Ensure no mock project names reach them and they receive live focus/goal/task context; show unavailable state without fallback.

**C10 — Rewards.**
- `reward_event` has no write route in the contract; ledger count 0; research (`docs/research/pm-rewards-kg/`, `reward-design.json`) not yet delivered. Keep "no fake points": UI shows design status + 0 events until a validated formula and owner approval exist; add a read-only ledger summary to dashboard (already mentioned) and state the research dependency.

**C11 — Focus/timeline semantics.**
- `active_goal_id` must belong to the project; success criteria non-empty; every agent context includes focus/active goal; stage history is not persisted — either add stage events (in a safe table) or explicitly define the stage line as current stage only. `set_by`/`set_at` and revision bump are good.

**C12 — BI/auth nuance.** Live: BI read accepts bearer alone; board + approval-routing require bearer + host. Shell proxy should send both for all PM/board calls. BI read `search` works; claims are draft (not active), so knowledge links should target active concept/rule/claim nodes and the UI must not imply verified BI claims.

**C13 — Migration hygiene.** 0033 additive; current ledger 32; pre/post export + receipt + `secretsExposed:false`; verify new tables/indexes/triggers and that existing columns/data are unchanged; don't touch `board_event` CHECK; protected-D1 guard covers `fdfa0143`.

**C14 — Automation/velocity semantics.** Define the `running` observation source (live WSL `agent.status='running'` vs seats), sampling and dedupe interval (default 30s), time-weighted average formula and gaps, `withinCap` (running ≤ 8) / `withinTarget` (avg ≤ 6), cap deferral for wake + notification resume, and whether seat count may exceed max. `agent/sync` vs dedicated sample route must be consistent.

---

## 3A. Lead decisions on the contract issues (recorded 2026-12-16, after the baseline probes)

The lead responded to §3 after reviewing the live evidence. These are scope decisions for the candidate; they do **not** change the baseline facts in §1–§2. The candidate review must verify each decision is implemented and evidenced.

| Issue | Decision | What the review must verify / residual note |
|---|---|---|
| C1 | Automation fixes bearer + **default `apiBase`**; planning dispatch added; dashboard adds `planningAssignments`; `auto_dispatch_planning_since` config only. | Client resolves and sends `Bearer FINDINGS_TOKEN`; effective web config has `apiBase`; no 401/`base is not configured` in a live drain; `planningAssignments` present in dashboard. |
| C2 | Planning dispatch: only `assigned`/`in_progress` **with an owner**, **since 12:00Z**; `auto_dispatch_planning_since` config only. Dashboard adds `planningAssignments`. | All 3 BI items (owned, updated 12:23Z) are eligible and dispatched (or explicitly reported unresumable with reason); the other 10 old `assigned` rows (4 null owner, 6 before 12:00Z) are not woken; idempotent; no duplicate notifications; receipts/evidence. |
| C3 | 0033 keeps `board_event` CHECK untouched; focus records `entity_type='project'`, `event_type='focus_set'`; **no agent/claim board events** (documented limit). | Migrate check: `board_event` CHECK unchanged; `focus_set` rows appear for focus writes; no trigger inserts a forbidden entity_type; claim/agent audit relies on row timestamps/revisions only (documented limit). |
| C4 | DSH web rc.3 noted; APIs verified. | Candidate implemented against rc.3; web host restarted and capability verified live. |
| C5 | Desktop credentials: provision `FINDINGS_TOKEN`/`HOST_TOKEN` refs into the **Windows user credential store** (backed up, never printed); try loading the new Shell Host; if a desktop Host restart is unavoidable, the web version is the full live proof and desktop is explicitly documented as requiring one reload. **Acceptance:** desktop PM screen live if hot-reload works; otherwise documented one reload away with web live. | Key names present in the desktop store (values never printed), backup exists, no token values in repo/docs/logs/receipts; desktop PM state matches one of the two accepted outcomes; web full live proof captured; if a reload is required, the final report says so plainly. **Dependency:** desktop live PM depends on this owner/Host credential provisioning + Shell Host reload; not on code alone. |
| C6 | New Shell linked/bundled; old panel disabled; restart web host; verify authenticated URL; commit conversion files to repo. | Composed web config has one Shell entry and old `ai-os-desktop` absent/disabled; authenticated UI verified; commits/branches pushed; deployed files correspond to recorded commit/build. |
| C7 | PM writes **pilot-only**; acceptance shape `{criterion, evidenceKind, verifier?}`; successCriteria `{criterion, evidenceKind}`; claims `verified`/`supported` require **≥1 evidence**, atomic **≤280 chars**, no markdown; collision-safe `G-`/`T-` IDs; `auto_dispatch_since` set before G-139 tasks; publish continuity = **stage + links** (no release action this lap); Planner/Dev keep behaviour + live project context, **structured capture not claimed**. | Enforcement 400s on live writes (legacy `P-*`, wrong shapes, prose/markdown/over-length claims, verified without evidence); concurrent/high-ID collision test; config timestamps precede task/goal creation; continuity visible only as stage + links (no release/publish claim); Planner/Dev structured capture recorded as a **known gap** vs the owner's "all inputs and outputs structured" requirement. |
| C8 | 0033 and Worker deploy use the **direct owner-authorized Host-operator path** under this session's explicit owner instruction (as with 0031/0032); protected-D1 adapter guard stays; **`delegated_reviewer` path not used**; receipts state this. | Receipts name the owner instruction and the protected-D1 guard; `approval_plan_envelope`/`plan_step`/`independent_decision_reference`/`receipt_reference` remain 0 for the delegated route. **Residual:** the active policy `arp-2026-12-2` routes `apply_migration`/`deploy_worker` to `delegated_reviewer`; the owner explicitly chose the direct path for this lap, so (f) "watchdog approval routing **and automation**" stays **Partial/unproven live** — the delegated plan-envelope/receipt chain is not exercised by this lap. State this in the final report rather than claiming end-to-end approval automation. |
| C9 | Planner/Dev keep current behaviour + live project context; structured capture not claimed. | Context header + live project/focus/goal data present; no mock names; structured capture explicitly listed as a known gap in the final report. |
| C10 | Rewards: research-backed design status + ledger count; no fake points (unchanged). | Research artifact still pending; ledger 0; no points/weights invented; no write route. |
| C11 | active-goal / success-criteria validation and focus in agent context; `focus_set` events give stage history. | Focus set/read/context checks; `focus_set` event rows; timeline stage line derived from focus stage / `focus_set` history if implemented — otherwise label current-stage-only. |
| C12 | BI read nuance noted; proxy sends both headers. | BI read still 200; draft claim status surfaced, not shown as verified. |
| C13 | Migration hygiene unchanged (pre/post export, receipt, `secretsExposed:false`, protected-D1 guard). | Receipts, ledger 33, schema checks; `board_event` CHECK untouched. |
| C14 | Velocity semantics not explicitly decided in the reply. | Review must verify: running source, sampling/dedupe interval, time-weighted average formula, gaps/offline handling, `withinCap`/`withinTarget`, cap deferral, and the sample route vs sync path. Until proven, (e) stays Missing/Partial. |
| Duplicate `watchdog-admin` | **Verified:** composed web config (`dsh --profile web --dump-config`, 2029 lines) has **one** effective `watchdog-admin` entry (line 1945) with `approvalRouting.enabled: true` — the second patch block folds over the first; `watchdog-admin-skills` is a separate id; `board-automation` is one entry; old `ai-os-desktop` is one entry. | No duplicate mount in the composed config. Recommendation: remove the stale duplicate block from `web/cordis.patch.yml` for maintainability; verify the candidate patch still composes to one entry. |

**Net effect on the matrix:** (a) remains Partial→Missing until candidate UI/API; (b), (c), (e), (g), (h), (i) remain Missing/Partial at baseline and are candidate deliverables; (d) is addressed by C1/C2/C5/C14 but remains unproven until live drain/pause/wake evidence; **(f) remains Partial even after this lap because the delegated approval-automation chain is intentionally not exercised (C8)**; the "structured outputs" gap in Planner/Developer (C9) and publish continuity as links-only (C7) are explicit residual limits, not hidden.

---

## 4. Risks and unknowns

### Risks

| id | Risk | Basis | Mitigation / check |
|---|---|---|---|
| R1 | Board automation stays inert or 401s | C1; cursor 0 | Fix bearer/base; verify cursor row + notification delivery after restart |
| R2 | 3 stuck BI assignments never wake | C2; planning 31 rows, task rows 0 | Planning dispatch + dashboard exposure; controlled activation test |
| R3 | Auto-dispatch wakes legacy/stale sessions | 10 old assigned planning rows + 10 old assigned pilot tasks (4 null owner) | `auto_dispatch_since` / lap scope; dry-run summary; reject null/unknown owner |
| R4 | 0033 apply fails or violates append-only/CHECKs | C3; board_event DDL | Keep CHECK untouched; focus uses `entity_type='project'`/`event_type='focus_set'`; no agent/claim triggers; test migration on a fixture/copy; pre/post export |
| R5 | Desktop PM screen has no data | 1.9 desktop refs; C5 | Provision refs into Windows user credential store (backed up, never printed); attempt Shell Host hot reload; if a reload is required, state it and rely on web as full live proof |
| R6 | WSL automation cannot manage current desktop team | 1.8 host split; 6 desktop sessions at 14:37 | Register only valid WSL seats; test resume/pause on a WSL session; don't claim desktop control |
| R7 | Delegated approval chain remains unexercised | C8; plan envelopes/steps/independent decisions/receipts = 0 | Direct owner-authorized Host-operator path under this session's owner instruction; receipts state it and the protected-D1 guard; final report marks (f) Partial and does not claim delegated approval automation |
| R8 | Secrets leak in commits | `.secrets.env` in `C:\Apps\AI-OS-SHELL`; no `.git`; broad credential files | Commit conversion files only; secret scan before push; never copy token values into repo/docs |
| R9 | Concurrent edits confuse evidence | `pmProxy.ts` appeared mid-audit; live work ongoing | Freeze/commit candidate; review exact commit hashes; re-read live data after activation |
| R10 | Duplicate plugin entries / stale client | two `watchdog-admin` patch blocks; old `ai-os-desktop` in web | Clean patch; verify loaded plugin rows; rebuild client+host |
| R11 | Velocity metrics invented or misleading | 0 samples, no formula in contract | Explicit null before samples; show source/time/sampleCount; owner-only settings |
| R12 | Owner header trust on local Host | proxy injects `x-owner-approval: rt/owner` | Local Host is trusted boundary; confirm only owner reachable; document; do not expose raw tokens to browser |
| R13 | Legacy records remain prose / read-only confusion | 25 legacy projects (16 active), 654 legacy tasks | UI archive/read-only section; PM writes pilot-only; label legacy counts |
| R14 | Web UI visual verification gap | 3080 returns 401 without printed URL | Obtain authenticated URL from owner/Host; screenshot + smoke test after restart |
| R15 | Desktop credential provisioning leaks or breaks | C5; Windows user credential store mutation | Back up before change; inspect key names only; never print/copy values into repo, docs, receipts, logs, or chat; verify clean secret scan and that the desktop Shell still boots; if hot reload fails, record the one-reload-away state honestly |
| R16 | Owner requirement "all inputs and outputs structured" not fully met | C9 (Planner/Dev chat outputs), C7 (publish continuity links-only) | Record as explicit known gaps in the final report; do not claim full structured I/O; propose follow-up scope |

### Unknowns (explicit — do not assume)

- **U1** Which WSL sessions are live in the WSL web `ctx.agents` registry vs merely persisted (not observable read-only; automation must report observed status, and the audit will check the rows).
- **U2** Whether the 3 BI owner sessions are resumable without conflicts (they exist in WSL persistence; another host/process could hold them; `resume` behavior must be tested).
- **U3** Whether deployed Worker `e42c72af` exactly matches the committed `fix/watchdog-approval-routing-20261216` source (deployed time 21:54:26Z; live behaviour matches, but commit↔deploy provenance is not yet recorded).
- **U4 (resolved by C8; residual):** migration apply and Worker deploy use the direct owner-authorized Host-operator path under this session's explicit owner instruction; `delegated_reviewer` is not used and its tables stay 0. Residual to verify: that the receipts durably state the owner instruction + protected-D1 guard, and that no delegated-route claim is made. (f) stays Partial.
- **U5 (resolved by C5/C9; residual):** desktop PM is accepted as live if Shell Host hot-reload works, otherwise documented as one reload away with web as full live proof; Planner/Developer structured capture is not claimed this lap (known gap). Residual to verify: whether hot reload succeeds and the exact desktop state evidence.
- **U6 (resolved by C2/C7; residual):** `auto_dispatch_since` and `auto_dispatch_planning_since` are set before G-139/task creation; planning dispatch since 12:00Z only for `assigned`/`in_progress` with an owner; old pilot tasks and old planning rows are not woken. Residual to verify: the timestamp values and ordering vs row creation, and whether old rows are archived/closed or simply left untouched.
- **U7** Which BI nodes/claims the research will nominate for project/G-139 links; research artifact not yet reviewed.
- **U8** Actual rendered UI appearance/behavior on desktop and web (read-only audit did not click the UI; 3080 requires auth URL).
- **U9** Candidate branch/commit state across the three repos at the time of final review (working trees were changing during baseline).
- **U10 (resolved; re-verify):** composed web config has one effective `watchdog-admin` entry with `approvalRouting.enabled: true` (line 1945 of the 2029-line `--dump-config` output); `watchdog-admin-skills` is a separate id; `board-automation` is one entry. No duplicate mount at baseline. Re-verify against the candidate patch composition; remove the stale duplicate source block for maintainability.

---

## 5. Recommended activation order (gated)

Ordering principle: fix the contract/defects first; apply additive schema before code depends on it; deploy API before Shell; configure automation auth/base before enabling; seed focus/velocity/goal/tasks **after** the auto-dispatch cutoff is set; only then verify live automation; independent review last.

| Step | Action | Exit gate / evidence |
|---|---|---|
| 0 | Freeze baseline: record counts/ledger/Worker version; export protected D1 pre-state | Baseline export receipt; ledger 32; counts as section 1 |
| 1 | Contract fixes C1–C14 decided; candidates committed to branches (no live state yet) | Lead + reviewer agree on decisions (esp. C1/C2/C3/C5/C8/C9); tests specified |
| 2 | 0033 apply via the **direct owner-authorized Host-operator path** under this session's explicit owner instruction (C8: receipts state this; protected-D1 guard stays; `delegated_reviewer` route not used); pre/post export; receipt; ledger 33 | `d1_migrations` 33; new tables/indexes/triggers present; existing rows unchanged; `board_event` CHECK untouched; `secretsExposed:false` receipt naming the owner instruction + protected-D1 guard |
| 3 | Worker tests pass; deploy via the **direct owner-authorized Host-operator path** (same conditions; receipt states it); verify routes | New deployment version + receipt; `/api/pm/*` 200 with bearer+host; 401/403 without; legacy write rejection; `/api/bi/read/*` still 200 |
| 4 | Automation: bearer + default `apiBase`; planning dispatch (`auto_dispatch_planning_since`, since 12:00Z, `assigned`/`in_progress` with owner only); pause/wake; telemetry; auto-dispatch; unit/replay tests; additive web config | Tests incl. resume, pause, cap deferral, planning dispatch, auto-dispatch; composed config shows `apiBase` and the new config keys; no secrets in git |
| 5 | Shell host + PM UI: build client+host; commit conversion files to `AI-OS-SHELL`; link Shell Studio into web profile; **disable old `ai-os-desktop`**; restart WSL web; provision desktop `FINDINGS_TOKEN`/`HOST_TOKEN` refs into the Windows user credential store (backed up, never printed) and load the new Shell Host; desktop accepted as live-if-hot-reload, otherwise documented one reload away with web as full live proof (C5) | Web authenticated URL shows Shell + live PM; old panel absent/disabled; desktop live PM or documented one-reload-away with explicit unavailable state; no Q3/Vertical fallback; live screenshots + smoke tests; no token values in repo/docs/logs |
| 6 | Seed activation: set `auto_dispatch_since` **and** `auto_dispatch_planning_since` (UTC) **before** creating G-139 tasks/goals; owner sets focus + velocity (8/6/0.75/3600); create goal G-139 (or next free) + lap tasks (`acceptance: {criterion,evidenceKind[,verifier]}`); register valid WSL seats; claims + evidence (`≤280 chars`, no markdown) + KG links; live project context for Planner/Developer | Focus row + `focus_set` event; velocity row; goal/task rows with structured fields; claims with evidence; links validated to BI nodes; `board_event` for new task status; no legacy tasks touched; config timestamps precede row creation |
| 7 | Live automation verification: restart web host if needed; watch cursor, lease, notifications, commands, samples, pause/wake, auto-dispatch, planning dispatch, cap deferral, no-progress | Cursor row > 0; notifications delivered with receipts; ≥1 velocity sample with source/time; pause→cancel+receipt; wake→resume+followup+receipt; controlled task auto-dispatched; 3 BI planning items dispatched (since 12:00Z, owned only) while old assigned rows are not woken; running ≤ 8 respected; `focus_set` event present; no old pilot tasks woken |
| 8 | Independent review of committed candidate + live data; residual limits; final owner acceptance | Reviewer verdict (pass/blocked), commit hashes, query outputs, risks/limits; owner accepts |

Do **not** create G-139 tasks (or new planning assignments) before step 6's `auto_dispatch_since` / `auto_dispatch_planning_since` are written, or the auto-dispatch filter will either wake them incorrectly or exclude them. Per C8, the migration/deploy receipts must state the direct owner-authorized path and the protected-D1 guard; the delegated plan-envelope/receipt path is intentionally not exercised this lap and must not be reported as exercised.

---

## 6. Testable acceptance checks

Each check names the observable and expected result. Commands are illustrative; run read-only against live state unless the step is an authorised activation action.

### A. Schema / migration

1. `SELECT count(*), max(id) FROM d1_migrations` → `33`, `33`; row 33 names `0033_pm_control_plane.sql`.
2. `SELECT name FROM sqlite_master WHERE type='table' AND name IN ('project_focus','velocity_setting','velocity_sample','agent_session','agent_command','claim','claim_evidence','knowledge_link','reward_event')` → 9 rows.
3. `PRAGMA table_info(task)` includes `due_at`, `started_at`, `acceptance_json`, `knowledge_refs_json`; `PRAGMA table_info(goal)` includes `target_at`, `started_at`, `completed_at`, `success_criteria_json`.
4. `SELECT sql FROM sqlite_master WHERE name='board_event'` still has the original entity_type CHECK; no `project_focus`/`agent_session`/`claim` insert attempt is made by triggers.
5. Existing counts unchanged from baseline except intended additions: `project` 26, `goal` 138 (+new), `task` 678 (+new), pilot task count 24 (+new), `memory_events` etc.; no legacy row edited (spot-check `updated_at`/`revision`).
6. `velocity_setting` for `proj-race-team`: `max_agents=8`, `target_average_agents=6`, `target_utilization=0.75`, `measurement_window_seconds=3600`, `capacity_source='owner-2026-12-16'`, `set_by` recorded.
7. `reward_event` count = 0 (no seeded fake events).
8. No `board_automation_cursor` row from pre-migration; after activation exactly one (`consumer='host-board-automation'`).

### B. Worker auth and routes

9. `GET /api/pm/bootstrap?projectId=proj-race-team` with bearer+host → 200 JSON with project, focus, projects counts, watch posture, automation status; without bearer → 401; bearer only → 403 `host_token_required`.
10. `GET /api/pm/dashboard?projectId=proj-race-team&windowSeconds=3600` → 200 with structured fields; before any sample, observed average is explicit null/unavailable with `sampleCount: 0` (not 0).
11. `POST /api/pm/focus` without `x-owner-approval: rt/owner` → 403/401; with it → 200 and row present in D1; `stage` outside enum rejected; `active_goal_id` from another project rejected; empty success criteria rejected if required.
12. `POST /api/pm/task` missing any of projectId/goalId/title/role/goalText/acceptance[]/dueAt/focus → structured 400; valid → row with `acceptance_json` + `knowledge_refs_json`; legacy `P-*` projectId rejected; `acceptance` not a non-empty array rejected.
13. `POST /api/pm/task` with no owner, `autoAssign=true`, eligible active unpaused same-role seat → owner set to oldest eligible seat; with none → returns unassigned + machine-readable reason, no 500; paused seats excluded.
14. `POST /api/pm/claim` without evidence then `POST /api/pm/claim/evidence`; `verified`/`supported` without supporting evidence rejected; multi-paragraph/oversize statement rejected; unknown entity/KG node rejected.
15. `POST /api/pm/agent/command` `pause` → `control_state='paused'` immediately; effective status paused even while host still running; `wake` → active + command row pending; receipts recorded; duplicate/idempotent calls do not duplicate commands.
16. `GET /api/pm/knowledge?projectId=…&q=…` → 200; linked nodes exist in BI `nodes`; dashboard includes linked nodes with relation; `bi/read/*` still 200.
17. `GET /api/pm/command`-equivalent transition to `in_progress` on pilot requires goal_id, due_at, owner_session, non-empty acceptance_json (Worker `handleCommand`), rejects when absent; `done` still needs evidence.
18. Response bodies contain no freeform markdown blobs; unknown payload keys/prose-only payloads rejected (per C7 limits).

### C. Board automation (live)

19. After restart, `board_automation_cursor` has `consumer='host-board-automation'`, `last_event_seq > 0`; lease row updated.
20. `board_notification` has delivered rows with `delivered_at`/`message_id`; a controlled task created/assigned after `auto_dispatch_since` produces `task_assigned` notification delivered (no manual owner relay); old pilot tasks and old planning assignments are **not** woken (query notifications by session/task).
21. Board client sends both headers: capture from a dry-run test or server access evidence (401 no longer occurs; a bearer-only test server returns 403 but client sends bearer).
22. Pause of a live session: `agent.cancel({kind:'user'},{keepInbox:true})` observed, command receipt `completed`; no notification delivered to the paused session while paused.
23. Wake of an offline/persisted session: `ctx.agents.resume({resumeSessionId})` succeeds, `followup` with structured `<board_event>` wake payload, receipt completed; failure leaves command failed with error and does not loop.
24. Cap: with `running_agents >= 8`, wake/notification-resume is deferred (command stays pending or receipt records cap deferral), not dropped; once below cap it proceeds.
25. Telemetry: `velocity_sample` rows appended at the configured interval (dedupe prevents duplicates within interval); `running_agents` matches observed live running seats; `source` recorded; dashboard average time-weighted over window, `withinCap`/`withinTarget` computed; no sample → explicit unavailable.
26. Planning dispatch: the 3 BI assignments are dispatched (or explicitly reported as unresumable with reason); the other 10 old assigned planning rows are not woken; no duplicate notifications on repeated ticks.
27. No-progress scan unchanged in behaviour for pilot `in_progress`/`review` tasks; paused/offline does not immediately block; existing 3 replay tests + new unit tests pass.
28. No secret values in logs/API responses/notifications.

### D. Shell / UI / deployment

29. Web authenticated URL serves the Shell Studio; PM screen loads `GET /api/pm/bootstrap` + `/api/pm/dashboard` and renders DB projects; `proj-race-team` primary; legacy projects shown as archive/read-only counts; loading/error/unavailable states explicit.
30. No `Q3 Planning Workspace`/`Vertical Marketplace Plugin` and no localStorage starter fallback in the deployed client; client smoke test asserts no mock project names and no sample fallback.
31. Focus bar shows project/stage/objective/success criteria/active goal/set by+at; edit form is structured and owner-only (403 on non-owner path).
32. KPI strip shows running/max, observed avg/target, task counts, pending approvals, automation/last event; velocity shows max 8 / target 6 and no invented average.
33. Goals/tasks forms create structured rows; task transitions (Start/Submit/Block) go through Host command and reflect DB; acceptance criteria + knowledge refs visible.
34. Team shows seats with role/session/effective status/current task/last seen; pause/wake buttons produce commands; register form accepts only known sessions/roles.
35. Claims are one row per claim with type/status/confidence/evidence count/KG refs; no prose blobs; evidence input; knowledge graph shows linked BI nodes + claims and idea→publish continuity; node picker/search reads BI.
36. Rewards shows design status + ledger count 0 with no fake points/weights.
37. Timeline shows target dates by goal/task, overdue/upcoming, stage line idea→research→plan→build→review→publish.
38. Planner + Canvas and Developer + Browser still open; both show a structured context header for the selected live project (projectId, focus, active goal, task context); no mock project names; when PM unavailable they show explicit unavailable state (not sample data).
39. Desktop: after client refresh, Shell runs; PM either shows live data (if tokens provisioned to desktop refs) or explicit `unavailable — web host` state; no mock fallback; whatever was decided in C5 is proven. Host restart only if safe.
40. `/aios-shell/api/pm/*` on the web host proxies with bearer+host+owner header as needed; tokens never reach the browser; missing creds → structured 503.
41. Web profile: `@local/dsh-aios-shell-studio` loaded; old `@local/dsh-ai-os-desktop` removed or disabled without duplicate main-canvas entries; `GET http://127.0.0.1:3080/` 401 without the printed URL; authenticated UI verified with screenshot; client.js/host.js rebuild timestamps post-change.
42. Live UI screenshot after deployment (web and desktop) attached/recorded; existing tests + tsc/build/lint pass; server PM proxy test with mocked fetch passes; client smoke assertions pass.

### E. Approval routing / governance

43. For the 0033 apply and Worker deploy: either a recorded plan envelope + independent reviewer decision + Host receipt + gate result (delegated route), or a recorded owner reservation; query `approval_plan_envelope`, `approval_plan_step`, `independent_decision_reference`, `receipt_reference`, `gate_result` > 0 for the lap, and `GET /api/approval-routing/readback` reflects it.
44. Dashboard pending approvals reflects real `approval_request` rows and posture `enforce`/`moderate`; no fake pending count.
45. Only one `watchdog-admin` plugin instance is active; duplicate patch entry removed/verified harmless.
46. `secretsExposed:false` in the migration/deploy receipts; no raw credentials in receipts, docs, commits, or responses.
47. Branch/commit evidence: `AI-OS-Governance`, `AI-OS-Harness`, `AI-OS-SHELL` commits pushed; conversion/overlay files included; `git status` clean for committed scope; deployed Worker version and Shell build correspond to recorded commit hashes.

### F. Lead-decision checks (C1–C14; §3A)

48. **C1:** composed web config shows `apiBase` (default) and the automation source resolves/sends `Bearer FINDINGS_TOKEN`; live drain produces no 401/`base is not configured`; `GET /api/pm/agents` exists if still referenced (or the contract says sync-only); `POST /api/pm/velocity/sample` exists or sampling is sync-only and consistent.
49. **C2:** `auto_dispatch_planning_since` exists in `board_automation_config`; only `assigned`/`in_progress` planning rows **with an owner** are eligible; the 3 BI rows are dispatched (or reported unresumable with reason); the 10 older assigned rows (4 null owner, 6 before 12:00Z) are not woken; dashboard includes `planningAssignments`; repeated ticks do not duplicate notifications.
50. **C3:** `board_event` has `entity_type='project'`, `event_type='focus_set'` rows after focus writes; no rows of type `project_focus`/`agent_session`/`claim`; `board_event` CHECK unchanged; no trigger raises. Claim/agent history is documented as row revision/timestamps only.
51. **C5:** desktop credential key names `FINDINGS_TOKEN`/`HOST_TOKEN` present (values never printed in output/docs/commits; backup exists); desktop PM screen either live or explicitly documented as one reload away with web live evidence; web PM is live and screenshotted; no mock fallback on either.
52. **C7:** pilot-only PM writes (legacy `P-*` → 400); `acceptance` items validated as `{criterion, evidenceKind, verifier?}`; `successCriteria` as `{criterion, evidenceKind}`; claims `verified`/`supported` require ≥1 supporting evidence; statement >280 chars or markdown rejected; `G-`/`T-` ID collision test; `auto_dispatch_since`/`auto_dispatch_planning_since` timestamps precede G-139/task creation; publish continuity shown only as stage + links (no release/publish claim); Planner/Developer structured capture listed as a **known gap**.
53. **C8:** migration and deploy receipts state the direct owner-authorized Host-operator path under this session's owner instruction and the protected-D1 guard; `approval_plan_envelope`/`plan_step`/`independent_decision_reference`/`receipt_reference` remain 0; final report does not claim delegated approval automation was exercised.
54. **Watchdog config:** composed web config has exactly one effective `watchdog-admin` entry with `approvalRouting.enabled: true`; `board-automation` one entry; old `ai-os-desktop` absent/disabled; `aios-shell-studio` present; no duplicate main-canvas entries. (Source duplicate block removed or noted.)
55. **C14 velocity:** `velocity_sample` dedupe interval, running source, time-weighted average, gap/offline handling, `withinCap` (≤8), `withinTarget` (avg ≤6), cap deferral for wake + notification resume, and sample route/sync are implemented and observed; before samples, the average is explicit null/unavailable with `sampleCount: 0`.
56. **C6/commits:** branches/commits pushed in `AI-OS-Governance`, `AI-OS-Harness`, `AI-OS-SHELL`; conversion/overlay files included; deployed Worker version and Shell build correspond to recorded commits/branches; `git status` clean for committed scope; secret scan clean.
57. **C9:** Planner + Canvas and Developer + Browser show live project context (projectId, focus, active goal, tasks) and no mock names; structured capture is not claimed; explicit unavailable behavior when PM data is absent.

---

## 7. Residual limitations of this audit

- Read-only; no live D1/Worker/profile/state mutation was performed (none was authorised in this phase).
- The web GUI could not be visually inspected: port 3080 requires the authenticated URL printed by `dsh web`; the desktop Shell UI was not clicked/screenshotted in this baseline phase.
- Worker logs and traces are disabled on deployment, so no request-level telemetry was available; route checks are direct probes.
- Live agent registry membership in the WSL web process is not observable from the filesystem; `ctx.agents.get`/`list` results are an activation-time evidence item, not a baseline fact.
- Desktop vs WSL session association was inferred from separate DSH homes, profile bundles, process arguments, and directory mtimes; no session contents were read for this purpose.
- The audit window overlapped active engineering; candidate files were excluded from baseline. The final candidate review must re-query live data and inspect the exact committed diff.
- Owner approval decisions were read from DB rows (`approval_request`/`decision`); the audit did not independently verify the human action behind them.
- Timestamps: DB values are UTC as stored. WSL/Windows file mtimes are local (PST, UTC−8) and are labelled "local" where shown.

---

## 8. Final candidate review and verdict

**Status: pending.** To be completed when the lead declares candidate code and live evidence ready. The review inputs fixed by §3A are:
- committed candidate hashes/branches in `AI-OS-Governance` (0033 + `pm-api.mjs` + wiring + tests), `AI-OS-Harness` (board-automation client/service/engine + tests + web config), `AI-OS-SHELL` (Host proxy + PM UI + tests + conversion files), and the deployed Worker version;
- migration 0033 and Worker deploy receipts (direct owner-authorized Host-operator path; protected-D1 guard; `secretsExposed:false`; owner instruction stated);
- live DB evidence after activation: ledger 33, new tables/indexes, `focus_set` event, focus/velocity rows, G-139/next goal + structured tasks, claims + evidence, KG links, planning dispatch results, cursor/lease/notifications/commands/samples, `velocity_sample` rows;
- live Worker probes (auth matrix, `/api/pm/*`, legacy rejection), and web + desktop UI evidence (authenticated URL/screenshot; desktop live or documented one-reload-away);
- answers/verifications for C14 velocity semantics and the residual unknowns in §4.

The review will independently re-query D1, probe the Worker, inspect the committed diff/tests, verify the desktop and web UI state, and return **`pass`** or **`blocked`** with reasons and residual limits. Because the author team is separate, I will not approve unreviewed work; for C8 the delegated-reviewer route is not used, so I am reviewing the owner-directed direct path rather than issuing an independent decision. Residual items already known to require explicit disclosure in the final report: (f) stays Partial (delegated approval automation unexercised); Planner/Developer structured capture is a known gap (C9); publish continuity is stage + links only (C7); desktop live PM depends on credential provisioning and possible one reload (C5).

---

*End of baseline audit. This file is owned by `governance-auditor`; no other implementation files were modified.*
