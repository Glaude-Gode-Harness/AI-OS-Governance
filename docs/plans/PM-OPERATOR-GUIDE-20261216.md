# PM operator guide — live governance + project management (2026-12-16)

This is the operator handoff for the structured project-management system deployed from
`AI-OS-Governance`, `AI-OS-Harness`, and `AI-OS-SHELL`. It is written for the owner and the
next lead. Read `docs/plans/PM-READINESS-2026-12-16.md` for the independent audit and
`docs/research/pm-rewards-kg/PM-REWARDS-KG-RESEARCH.md` for the rewards and knowledge-graph
research.

## 1. What is live

| Surface | Live state |
|---|---|
| WSL web host | `http://127.0.0.1:3080`; host pid in `/home/jason/.dsh/backups/LATEST-pm-shell-web.txt` context; launch URL in `/home/jason/.dsh/backups/pm-shell-latest-auth-url.txt` (0600, token not printed) |
| Web Shell | `@local/dsh-aios-shell-studio` links `/mnt/c/Apps/AI-OS-SHELL`; old `@local/dsh-ai-os-desktop` removed from bundles |
| Desktop Host | Same deployed package; PM Host proxy became live after `plugin_manager set_bundle` without restarting the desktop session; if the desktop window shows the old workspace, refresh the window once |
| Worker | `https://race-team-findings.glaudegode.workers.dev`; version `0ae47ace-1a61-4696-b128-d28d4306bebe` |
| Governance D1 | `race-team-findings` `fdfa0143-9dff-4868-b8aa-b65d7da51023`; migration ledger **33** |
| BI D1 | `platform-economics-bi` `fe7ea3c5-6723-4be8-892a-3842ba508422` |
| Web host backup | `/home/jason/.dsh/backups/pm-shell-web-20261216T230508Z/`; rollback via `scripts/wsl-deploy-web.sh rollback <backup>` |

Open the web version with the authenticated URL from the 0600 file (do not paste it into
committed files):

```bash
wsl.exe -d Ubuntu-24.04 -- cat /home/jason/.dsh/backups/pm-shell-latest-auth-url.txt
```

In the signed-in web or desktop app: **AI OS Desktop → Developer icon → Projects Workspace**.
The workspace is DB-backed (`/aios-shell/api/pm/*` → Worker `/api/pm/*`); there is no mock
project fallback.

## 2. The structured model (no prose board records)

Cloudflare D1 is authoritative. The board/PM API validates every write; prose-only records
are refused.

- `project_focus` — one row per project: objective, stage (`idea|research|plan|build|review|publish|operate`),
  active goal, structured success criteria, knowledge refs, revision, set_by. Owner-only write
  (`POST /api/pm/focus`, `x-owner-approval: rt/owner` injected by the Shell Host).
- `goal` / `task` — the work record. Goals carry `target_at`, `started_at`, `success_criteria_json`;
  tasks carry `goal_id`, `owner_session`, `role_id`, `brief`, `goal_text`, `due_at`, `acceptance_json`,
  `knowledge_refs_json`, timeline columns and revision. Task **creation is create-only**; status
  changes go through the board command path with CAS revision and transition rules.
- `claim` + `claim_evidence` — one atomic claim per row (single line, ≤280 chars, no markdown);
  `claimType` ∈ objective/acceptance/finding/requirement/constraint/decision; evidence is a
  separate row reference. `supported`/`verified` require evidence. Claims are append-oriented,
  not prose summaries.
- `evidence` — append-only rows linked to a task or goal; `kind`, `path`, 64-hex `digest`,
  `produced_by`, `verification` (`unverified|verified|failed`), `reviewer_ref`. Verified evidence
  is not created through `/api/pm/evidence`; that route only records `unverified` in practice
  because the P3 identity tables are empty (see §6).
- `knowledge_link` — join of a PM entity (`project|goal|task|claim|deliverable`) to an existing
  Platform Economics BI node (`node_id`), with a relation
  (`supports|defines|targets|publishes|derived-from`) and graph name. Nodes are validated
  against `BI_DB` before insert.
- `project_focus` + `board_event` + `velocity_sample` — the timeline/continuity surface.
- `agent_session` — roster seats with `control_state` (`active|paused`), observed status
  (`running|idle|offline|unknown`), role, agent id, current task, last seen. `agent_command`
  records pause/wake requests and receipts.
- `reward_event` — validated-outcome ledger; see §5.

Owner-only writes: focus and velocity. Everything else is Host/lead/agent-writable under the
Worker's bearer + host-token checks; the browser never holds credentials or owner headers.

## 3. The shared focus and velocity

Focus at deployment capture: stage `build`, active goal `G-139` ("AI OS governance and project
management system"), four structured success criteria, four KG refs. The goal has six tasks
`T-665..T-670`. Check the live focus row for the current stage after review/publish.

Velocity (owner-2026-12-16): max **8** seats, target average **6** agents, target utilization
0.75, measurement window 3600 s. Observed average is computed only from host `velocity_sample`
rows; it is never inferred from task counts or tokens. The wake/resume path enforces the
velocity cap; when at the cap, wake/notification delivery defers to the next drain.

## 4. Board automation (runs in the WSL web Host)

Plugin `@local/dsh-board-automation` (AI-OS-Harness `packages/board-automation`). Config in D1
`board_automation_config`:

| Key | Current | Meaning |
|---|---|---|
| `enabled` / `pilot_project_id` | `1` / `proj-race-team` | only the pilot project is writable |
| `auto_dispatch_planning_since` | `2026-12-16T12:00:00.000Z` | open planning assignments created at/after this are dispatched once |
| `auto_dispatch_since` | `2026-12-16T23:06:27.708Z` | future work-record tasks created at/after this are auto-dispatched; older tasks are skipped |
| `velocity_sample_interval_seconds` | `30` | roster telemetry cadence |
| `idle_minutes` / `repeated_round_limit` | `15` / `3` | no-progress scan blocks idle `in_progress`/`review` tasks and notifies the owner |
| `wip_in_progress_per_project` / `wip_open_board` | `5` / `25` | WIP limits enforced in the task transition SQL |

What it does each drain:

1. Acquires one lease and advances the `host-board-automation` cursor; does not replay old
   events (cursor was pre-seeded to the max existing seq before first start).
2. Processes pending pause/wake `agent_command` rows, then pending notifications; wakes owners
   with a structured `<board_event>` message. It resumes offline sessions and **unarchives
   archived seats first** (see §7); receipts include `unarchived: true`.
3. Syncs the seven-seat roster (`agent_session`) and records `velocity_sample` rows.
4. Auto-dispatches eligible work-record tasks and open planning assignments (throttled).
5. Blocks no-progress tasks and notifies the owner.

Live proof (23:06–23:23Z): 3 `assignment_assigned` notifications delivered to the BI lead,
planner, reviewer; the lead ran; the planner (an archived seat) was unarchived and **completed
`asg-bi-20261216-advisor-plan`** with handoff_review, plan and research artifacts; a pause/wake
test on a seat completed with receipts. After the 23:19Z host restart dropped the seats, the
lead woke the BI lead and reviewer; the reviewer **completed `asg-bi-20261216-review-plan`**
at 23:22:50Z and the lead was running. The no-progress scan also blocked five lap tasks owned
by the desktop lead session after 15 min idle; that exposed the cross-Host scope defect fixed
in `af22da8`: the scan now blocks only tasks whose owner is a live, unpaused agent on the
draining Host (foreign/offline/paused owners are skipped), and the ten pre-fix failed
notifications remain only as historical receipts (no pending notifications).

## 5. Rewards and the Platform Economics BI graph

The canonical ledger is `reward_event`. A validated outcome requires all of:

- a terminal `gate_result` with `outcome='approve'` by a reviewer independent of the author;
- at least one `evidence` row for the task with `verification='verified'`; and
- a clean, same-cohort event (`fairness_class='clean'`, `run_class='clean'`, same
  `role_id@role_version`) for ranking.

Cost per validated outcome (CPVO) is `sum(cost_usd for clean validated events with non-null
cost) / count` on costed validated events; it is **unknown**, never 0, when cost telemetry is
missing. Minimum validated sample is 3. Forbidden reward inputs: speed, tool calls/times,
reasoning time, tokens, revisions, task/activity counts, velocity ratio (profile data only).
Failure classes are diagnostic only. The full design, rule map and owner decisions are in
`docs/research/pm-rewards-kg/`.

Live state: **0 validated events**, 0 `agent_runs`, no task-attributed cost. `reward_event` is
empty and CPVO is unknown. No points, weights, targets or release thresholds were emitted;
the owner decisions in the research doc (§6) remain open. `claim:pm-rewards-empty` records this.

The graph bridge: 25 verified BI nodes are linked to project/goal/tasks through `knowledge_link`
(25 rows, 25 nodes; 20 `item:*` and 5 `topic:pe:*`). Four proposed research claims plus
implementation claims are stored as atomic rows with evidence; the research caveat stands:
BI claims/rules are draft, source bodies are not verified, and BI nodes are design provenance,
not reward evidence.

## 6. How work gets assigned and driven

- **Planning loop**: `planning_assignments` rows have `owner_session`, `role_id`, `brief`, `goal`,
  `tasks`, `acceptance`; agents claim/complete through the findings MCP planning tools and
  submit artifacts. The board automation dispatches open assignments to their owners; the
  owner does not need to relay.
- **Work-record loop**: `/api/pm/task` creates a structured task and auto-assigns an active,
  non-paused seat by role unless `autoAssign:false`. The pilot `in_progress` gate requires
  `goalId`, `dueAt`, `ownerSession` and non-empty structured `acceptance`. Status changes use
  `/api/board/command` with `expectedRevision` and an idempotency key. `done` requires at least
  one evidence row.
- **Current work-record gap**: there are no agent-facing MCP tools yet for `task_get` /
  `task_update` / `evidence_add`. Agents can read work records through the PM API/UI and
  planning assignments through the existing MCP planning tools; the owner/lead (or the Shell
  UI) performs work-record transitions. This is the next integration slice.
- **Cross-Host owner limit**: the WSL automation can only wake/resume sessions that exist on
  the WSL Host. Since `af22da8` the no-progress scan skips a task whose owner is not a live,
  unpaused agent on the draining Host, so a desktop-owned task is no longer falsely blocked on
  idle time; its notifications would still fail with `session not found` if one were emitted.
  Assign future work-record tasks to a registered WSL seat (or run a second automation on the
  desktop Host).

## 7. Archived seats — the wake problem that was fixed

DSH's archived-session gate rejects every model step of an archived session; the turn ends
`blocked` within milliseconds. `ctx.agents.resume` still returns a live handle, so a wake that
only resumes looks successful but produces no work. Fix (`AI-OS-Harness` `52ff42f`): the board
automation injects `workspaceRegistry`, and before a wake/notification resume it calls
`unarchiveSession(sessionId)` only when the session is actually archived; the wake receipt
records `unarchived: true`.

Live evidence: before the fix, the three woken BI seats' session logs showed
`turn/start → turn/end {kind:'blocked'}` in 30–70 ms with no assistant step. After the fix, the
wake receipts for the planner, reviewer and worker show `unarchived: true`; the planner ran and
completed the advisor plan. `workspace.json` archived count fell from 32 to 29 (the three
targeted seats removed; `session-327` and other archived sessions were left alone).

## 8. Operating commands

Worker auth: `Authorization: Bearer FINDINGS_TOKEN` **and** `x-host-token: HOST_TOKEN` for
`/api/board/*`, `/api/pm/*`, `/api/approval-routing/*`; owner header `x-owner-approval: rt/owner`
only for focus/velocity. The Shell Host injects credentials and the owner header; the browser
never sees them.

Useful read-only checks (run inside WSL; credentials read from the user credential store, not
printed):

```bash
# worker and PM API
bash /mnt/c/Apps/AI-OS-SHELL/scripts/wsl-check-worker.sh

# live host state (host pid, auth-url file, verify)
bash /mnt/c/Apps/AI-OS-SHELL/scripts/wsl-deploy-web.sh status
bash /mnt/c/Apps/AI-OS-SHELL/scripts/wsl-deploy-web.sh verify /home/jason/.dsh/backups/pm-shell-web-20261216T230508Z

# UI screenshot evidence (authenticated Playwright)
bash /mnt/c/Apps/AI-OS-SHELL/scripts/wsl-deploy-web.sh ui /home/jason/.dsh/backups/pm-shell-web-20261216T230508Z

# tests
cd /home/jason/src/AI-OS-Governance/workers/findings && npm test        # 51
cd /home/jason/src/AI-OS-Governance && node --test scripts/test-*.mjs   # 67
cd /home/jason/src/AI-OS-Harness && node --test packages/board-automation/test/*.test.mjs  # 42
cd /mnt/c/Apps/AI-OS-SHELL && npm run test && npm run lint             # 15, clean
```

Operator actions (owner/lead): focus and velocity via the PM UI or `POST /api/pm/focus` /
`POST /api/pm/velocity` with the owner header; task start/submit/block/reopen via the UI or
`POST /api/pm/command` (which proxies `/api/board/command`); pause/wake through the Team panel
or `POST /api/pm/agent/command`; agent register/sync; claim and evidence writes through the
Claims/Knowledge panels. Done/approval remains an owner/Supervisor action, not a PM workspace
button (explicit gap).

## 9. Evidence and provenance

Staging: `/home/jason/.dsh/storages/watchdog_admin/activation/pm-control-plane-20261216/`

- `operator-apply-0033-receipt-20261216.json` — migration receipt `opapply0033-20261216-57b3a3fca5`.
- `operator-deploy-worker-receipt-20261216.json` — deploy receipt `opdeploypm-20261216-5e41baaf4c`,
  version `0ae47ace-1a61-4696-b128-d28d4306bebe`.
- `evidence/` — test reports, live dashboard readback, pause/wake, unarchive wake, wake outcome,
  UI report and screenshots, shell tests/lint, desktop Host probe, cross-host no-progress record.
- Worker evidence rows `ev-pm-*` in D1 bind the paths and digests to claims and tasks.
- `C:\Apps\AI-OS-SHELL\verification\pm-web-20261216T232037Z\` — post-restart clean live Playwright
  screenshots (`03-pm-workspace.png`, `04-pm-workspace-full.png`) and `ui-report.json`; earlier
  capture `pm-web-20261216T230640Z\`.

Commits: Governance `481d00e` (plus `a2e4277`); Harness `af22da8` (plus `52ff42f`, `581f0d0`,
`ec2f5af`); Shell `f8ffd86` on `feat/pm-control-plane-shell-web-20261216`. No PR was opened for
Shell (no `gh` CLI in WSL); the branch is pushed.

## 10. Residual limits and next actions

1. **Validated outcomes**: no gate_result approve + verified evidence/P3 identity exists, so the
   reward ledger is legitimately 0 and CPVO is unknown. Owner decisions on failure taxonomy,
   observation window, formula/weights, done-vs-validated and cost telemetry are open.
2. **Work-record MCP tools**: planning assignments have agent tools; work-record tasks do not.
   Add `work_task_list/get/update` and `work_evidence_add` (owner-session scoped) to the
   findings MCP, then let woken agents drive tasks end to end.
3. **Done/approve flow**: the PM workspace has no Done/Approve action; approval decisions stay
   with the owner/Supervisor. Decide whether the pilot `done` requires a gate approve.
4. **Cross-Host ownership**: WSL automation cannot notify/resume a desktop session; no-progress
   now skips foreign owners (`af22da8`), but use a WSL seat for tasks that automation must
   drive, or run a desktop-side automation instance.
5. **Desktop client reload**: the desktop Host PM proxy is live; the client bundle hot-reload
   was not independently screenshot-verified. Refresh the window if the old workspace is shown.
6. **BI planning loop**: `asg-bi-20261216-advisor-plan` completed 23:17:43Z and
   `asg-bi-20261216-review-plan` completed 23:22:50Z; the lead assignment was still
   `in_progress` at 23:23Z after the post-restart manual wake. Let the BI lap finish through
   its own lead, not through this PM lap. Evidence: `unarchive-wake-outcome-20261216.json`,
   `bi-wake-outcome-20261216.json`.
8. **Host-restart recovery**: planning dispatch is once per assignment (a delivered notification
   is not re-sent), so after a Host restart open assignments whose owners are offline are not
   auto-woken. A future automation rule should re-wake offline owners of open assignments on
   startup; until then, use the Team panel wake or `POST /api/pm/agent/command`.
7. **Privileged-path provenance**: migration 0033 and Worker deploy used the owner-directed
   direct operator path, not the `delegated_reviewer` plan-envelope path; that path remains
   unexercised and is disclosed in receipts/audit.
