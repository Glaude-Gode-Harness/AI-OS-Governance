# Chat → Project Board intake and runbook assignment (2026-12-17)

Task: `T-678` (legacy governed board `pm_board`, project `P-22`, goal `G-147`).
The D1 tracking records created by the live roundtrip are goal `G-140`, task `T-671`
and Project Lab assignment `asg_25c746f646cc42248ddcb69a` on the pilot project
`proj-race-team`. P-22/G-147/T-678 are legacy board rows, not D1 PM rows.

## What is live

| Surface | State |
|---|---|
| Worker | `https://race-team-findings.glaudegode.workers.dev`, version `6aa5406f-891c-4df2-b50d-519fb4fde4b8` (deployed 2026-12-17T00:34:11Z) |
| Source | `feat/chat-board-intake-20261217`, deployed code commit `9392d14` (base `ab311bc`); branch pushed to `Glaude-Gode-Harness/AI-OS-Governance` |
| Migration | **None** — existing 0025/0027/0028/0029/0031/0032/0033 objects cover intake, chat updates and task detail |
| Tests | Worker `63/63` (new `chat-intake.test.mjs` `12/12`), scripts `67/67` |
| Receipt | `/home/jason/.dsh/storages/watchdog_admin/activation/chat-board-intake-20261217/operator-deploy-worker-receipt-20261217.json` (receiptId `opdeploychat-20261217-493c33ec64`, 17/17 checks) |
| Evidence | `/home/jason/.dsh/storages/watchdog_admin/activation/chat-board-intake-20261217/evidence/` (`worker-live-verify-20261217.json`, `roundtrip-01-intake.json` … `roundtrip-09-d1-readback.json`, `roundtrip-summary.json`) |
| Rollback | Redeploy prior Worker version `0ae47ace-1a61-4696-b128-d28d4306bebe` from commit `ab311bc`; the additive D1 tracking rows remain |

## Routes (Worker; bearer `FINDINGS_TOKEN` + `x-host-token`; no owner header)

The Shell Host proxy (`AI-OS-SHELL/server/pmProxy.ts`) must add `POST /api/pm/intake`,
`POST /api/pm/chat-update` and `GET /api/pm/task-detail` (forwarding bearer + host token).

### `POST /api/pm/intake`

Body (strict allowlist): `{ request (required 1..4000), title?, projectId? (default pilot,
proj-race-team), runbookId? (default rb/delivery-lap), goalId?, goalTitle?, acceptance?
(string[] or [{criterion,evidenceKind,verifier?}]; strings map to
`{criterion, evidenceKind:"chat-intake"}`), dueAt? (ISO with zone; default now+8h),
assignTo? ("self"|"role-seat"; default "self"), sessionId?, source?
("chat"|"developer-lab"|"desktop-chat"; default "chat"), idempotencyKey? }`.

- Active runbook required; only runbooks whose role is `rt/lead` (planning `lead`) or
  `rt/researcher` (planning `researcher`) are accepted (`409 runbook_not_allowed`), and the
  role's value components must exist. Missing runbook → `404 runbook_not_found`; retired →
  `409 runbook_inactive` (e.g. `rb/probe`; `rb/design-review` is not allowed).
- `assignTo:"self"` requires `sessionId` (need not be a roster seat). `assignTo:"role-seat"`
  picks an active (`control_state=active`) `agent_session` for the runbook role, preferring
  `observed_status=idle`, then `running`, then other, oldest `last_seen_at` first; none →
  `409 no_seat_for_role` (no goal/task/assignment rows are created).
- Missing `goalId` creates an active PM goal (`title = goalTitle ?? title ?? request slice`,
  `description = request`, `targetAt = dueAt`, `successCriteria` from acceptance). Existing
  `goalId` must belong to the project (`404 goal_not_found`, `409 goal_project_mismatch`).
- Creates a structured PM task: `goalId`, `title`, `role` = roles.name (e.g. "Lead —
  Orchestrator"), `roleId` = runbook role, `goalText = request` (full 4000-char text, direct
  insert; not truncated), `acceptance_json` = structured criteria, `due_at = dueAt`,
  `owner_session`, `status = assigned`, `autoAssign` not used. `brief` is
  `runbook: <id>@<version> | source: <source> | assignment: <assignTo> | chatRef: <chatRef>`.
- Creates the `planning_assignments` row via `planning.mjs createAssignment`:
  `role` mapped (`lead`/`researcher`), `roleId` = runbook role, `roleVersion`,
  `title = task title`, `brief = request`, `goal = goal title`, `tasks = [taskId]`,
  `acceptance = JSON(acceptance)`, `inputs = ["pm-task:<taskId>",
  "runbook:<id>@<version>", "chat-source:<source>", "chat-idem:<key>"?]`, `ownerSession`,
  `status = assigned`.
- Pilot-only (`409 pilot_project_only`); requires `project_focus` (`409 focus_required`);
  `404 project_not_found`; strict validation `400 validation_failed`.
- Response `201` `{ ok:true, created:true, projectId, chatRef, goal:{id,title,status},
  task:{id,title,status,revision,ownerSession,role,roleId,goalId,dueAt},
  assignment:{id,role,roleId,runbookId,runbookVersion,runbookName,ownerSession,status},
  owner:{kind:"self"|"role-seat",sessionId,seat}, runbook:{id,name,version}, next:[...] }`.
- Idempotent replay on `idempotencyKey` (`chat-idem:<key>` input) returns **200**
  `{ ok:true, created:false, … same goal/task/assignment IDs … }` and creates nothing.
  Shell/UI must accept 200 or 201 on intake.

### `POST /api/pm/chat-update`

Body: `{ taskId (required), sessionId?, toStatus? ("in_progress"|"blocked"|"review"|"done"|
"cancelled"), expectedRevision?, note? (1..4000), kind? ("status"|"question"|"result"),
assignmentId?, ownerAccepted?: boolean, idempotencyKey? }`.

- `kind` defaults to `"status"` when `toStatus` is present, else `"question"`. No note and no
  `toStatus` → `400`. `kind:"question"`/`"result"` require `note`.
- A note/result requires `sessionId` and the task's intake assignment (`inputs` contains
  `pm-task:<taskId>`, or explicit `assignmentId`): missing → `404 assignment_not_found`;
  `assignmentId` of another task → `409 assignment_task_mismatch`; assignment owner non-null
  and different → `403 assignment_owner_mismatch`. Ownerless assignment allows any session.
- Note → `planning_artifacts` `lead_log`: title `Chat <kind> update: <task title>`,
  `bodyMd = note`, `authorSession = sessionId`, `status = submitted`,
  `structured = { chatUpdate:true, kind, taskId, fromStatus, toStatus, sessionId, at, chatIdem? }`.
- `kind:"result"` also creates `evidence`: `kind = "chat-result"`, `path =
  planning-artifact:<artifactId>`, `digest = sha256(note)` (UTF-8 lowercase hex),
  `producedBy = sessionId`, `verification = "unverified"`, linked to the task (and
  `task.goal_id` when set).
- Transitions go through the board command path (`/api/board/command`): CAS revision,
  transition table, pilot WIP limits; errors `409 cas_conflict` / `409 invalid_transition` /
  `409 wip_denied` / `409 pilot_project_only`, `404 task_not_found`.
- `toStatus:"done"` requires `ownerAccepted:true` (else `403 owner_acceptance_required`) and
  at least one evidence row for the task (else `409 done_requires_evidence`). For
  `kind:"result"` the artifact + chat-result evidence are created **before** the done
  transition; a non-result note relies on existing evidence and is refused before writing
  when none exists. For non-done transitions the transition runs first, then the note/result
  artifact (+ evidence). If a done transition is refused after creating a result artifact/evidence,
  the error JSON carries `artifact` and `evidence`.
- `idempotencyKey` scopes the board command (`chat-update:<taskId>:<key>`) and dedupes the
  artifact/evidence (artifact `structured.chatIdem`); replay returns `{replayed:true}` without
  duplicating rows.
- Response `200` `{ ok:true, taskId, fromStatus, toStatus, transitioned, replayed, task:<full
  task incl. status, revision, ownerSession, acceptance, counts, validated>, artifact,
  evidence }`. `toStatus` equals current status when no transition was requested.

### `GET /api/pm/task-detail?taskId=`

`200` `{ ok:true, taskId, projectId, task, goal, assignment (primary intake assignment|null),
assignments:[...], artifacts:[...], evidence:[...], events:[...] (up to 20 recent task
board_event rows, chronological), asOf }`. Assignments include `runbookId`, `runbookVersion`,
`runbookName`, `chatSource`, `chatIdem`, `chatRef` derived from `inputs`. Read-only; works for
legacy tasks (empty assignments/artifacts/evidence). `400 validation_failed`, `404 task_not_found`.

### MCP tools (agent-callable, NOT host-only)

`project_intake`, `project_task_get`, `project_task_list`, `project_task_update` — listed in
`tools/list` (73 tools total) and dispatched through `handleMcp` with the PM handler passed
in. They call the PM API internally with `env.HOST_TOKEN`; the MCP request only needs the
findings bearer. `project_intake` is described to the agent as the mandatory first call
before substantive work, with an instruction to report goal/task/assignment/runbook IDs to
the owner. `project_task_list` filters `{projectId?, status?, ownerSession?, limit?}` over the
dashboard projection (default pilot, limit 50, max 200).

## `chatRef` format note

`chatRef = chat:<source>:<taskId>` — the leading `chat:` is the reference scheme and
`<source>` is the chat surface (`chat`, `developer-lab`, `desktop-chat`). With the default
source `chat` the value therefore reads `chat:chat:T-671`; this doubled-looking prefix is
intentional (scheme + source), not a formatting bug. Examples:
`chat:chat:T-671`, `chat:developer-lab:T-680`, `chat:desktop-chat:T-681`. The same value is
stored in the task `brief` (`chatRef: <ref>`) and returned by `intake` and `task-detail`.
A future cleanup could shorten the scheme to `intake:` or drop the source; that would be a
contract change for the Shell/MCP consumers and is out of scope for T-678.

## Live verification (2026-12-17)

- `project_intake` (MCP, bearer only, session `session-bc9483a5-1455-43b7-a771-84c1070be6fe`,
  `assignTo:"self"`, `runbookId:"rb/delivery-lap"`, `source:"chat"`,
  `idempotencyKey:"control-plane:t678:verification"`): 201 → goal `G-140`
  ("Chat → Project Board intake and runbook assignment"), task `T-671`
  ("Chat→board intake verification"), assignment `asg_25c746f646cc42248ddcb69a`, owner
  `self`, runbook `rb/delivery-lap@2026-12`, `chatRef: chat:chat:T-671`.
- Replay with the same key and different request text: 200 `created:false`, same IDs, no
  duplicates.
- `project_task_update`: `in_progress` (rev 1→2); `kind:"status"` note → artifact
  `art_87e650e350ca439eb0140158`; `kind:"result"` note + `toStatus:"review"` (rev 2→3) →
  artifact `art_9e82c048eb254d998c4bc51e` + evidence `ev_6029ae28e81c4cee86b57665`
  (`chat-result`, `planning-artifact:art_9e82c048eb254d998c4bc51e`, sha256 of the note,
  unverified).
- `project_task_get` / `task-detail`: task `review`, artifacts 2, evidence 1, events 5
  (`board_event` seq 121–125: created, p2_status in_progress, status, p2_status review,
  status); `project_task_list` filtered by owner/status returns `[T-671]`.
- Independent D1 readback verified rows, linkage, digests, statuses and the two board
  commands. Task `T-671` is left in `review` (not `done`; `done_at` null) for owner
  acceptance; the assignment remains `status=assigned` (chat-update tracks task status,
  artifacts and evidence; it does not mutate `planning_assignments.status`).

## Hotfix 2026-12-17 (D1 LIKE pattern cap + optional-string sentinels)

Fresh-session intake exposed two real defects in `project_intake`; both are fixed and covered by
regression tests (`workers/findings/tests/chat-intake.test.mjs` 14/14; Worker 65/65; scripts 67/67).

1. **D1 caps LIKE/GLOB patterns at ~50 characters.** Measured on remote D1: a 50-char pattern
   works, a 52-char pattern fails with 500 `LIKE or GLOB pattern too complex`. `findIntakeByIdem`
   built `%chat-idem:<key>%`, so long session-scoped keys (e.g. the auditor's 72-char key →
   85-char pattern) failed intake before the key could be checked. Fix: no LIKE on idempotency —
   `SELECT * FROM planning_assignments WHERE instr(inputs, ?) > 0 ORDER BY created_at, rowid`
   with the JSON-escaped `chat-idem:<key>` token prefilter, then an exact JS
   `inputs.includes(token)` comparison. Literal `instr()` has no pattern semantics and handles
   `%`, `_`, backslash and quotes; it was verified on remote D1 (`instr` works, long LIKE fails).
   The same cap affected BI knowledge search in `pm-api.mjs` (`q` up to 200 chars); those LIKEs
   now use `instr(lower(col), lower(?)) > 0` too. The only remaining `LIKE` in `pm-api.mjs` is
   `nextId` with short fixed prefixes (`T-%`, `G-%`, …). Pre-existing `LIKE` search queries in
   `bi-read.mjs` and `index.mjs` findings search were scanned and reported but are out of scope
   for this hotfix.
2. **Optional string sentinels.** Agents commonly fill optional string fields with `""`,
   `"null"` or `"undefined"` (the auditor's attempts sent `goalId:""` then the literal string
   `"null"`). `normalizeOptionalStrings` now treats empty/whitespace strings, the literal
   `"null"`/`"undefined"` (case-insensitive) and explicit JSON `null` as absent before validation:
   intake (`projectId, title, goalTitle, runbookId, goalId, dueAt, sessionId, source, assignTo,
   idempotencyKey`), chat-update (`sessionId, toStatus, note, kind, assignmentId, idempotencyKey`)
   and the MCP `project_task_list` filters. `goalId:""` / `goalId:"null"` / `goalId:null` all
   create a new goal; `sessionId:""` with `assignTo:"self"` reports the normal required-session
   validation error; `sessionId:""` with `assignTo:"role-seat"` is fine.
3. The auditor's keyed task was created after the hotfix via `project_intake` with the auditor's
   exact c1a63144 args/key (goalId omitted) so a new session can replay it with
   `idempotencyKey = chat:session-c1a63144-ff03-419b-9505-ed4ffc50e3f6:pm-sync-audit-20261217`
   and get 200 `created:false` + the same IDs. See the hotfix receipt in the activation directory.

## Hotfix #2 2026-12-17 (same-status `toStatus` is a no-op, not an invalid transition)

A post-hotfix fresh session (auditor session `2e35356a`, task T-680 owned by it) sent a status note
with `toStatus:"in_progress"` while the task was already `in_progress`. `handleChatUpdate` passed
that to the board command, which correctly refused `in_progress -> in_progress` as
`invalid_transition`, so the note was lost. A status note that names the current status is a
normal, valid pattern: it should record the note (and evidence for a result note) without moving
the task.

Fix in `handleChatUpdate`:

- When `toStatus` equals the task's current status, the board command is **not** called. The call
  is a no-op (`transitioned:false`, `fromStatus = toStatus = current`), still writes the
  `lead_log` note artifact (title `Chat <kind> update: <task title>`) and, for `kind:"result"`,
  the `chat-result` evidence. No `board_command` or `board_event` row is created and the task
  `revision` does not change.
- `expectedRevision`, when supplied, is still checked against the current revision; a mismatch
  returns `409 cas_conflict` with `current:{status,revision}` and writes nothing.
- Idempotency: the note artifact is deduped by `chatIdem` as before; replaying the same key
  returns the same artifact/evidence with `replayed:true`. If the key previously recorded a real
  transition (whose target now equals the current status), the stored board command is replayed
  (`transitioned:true, replayed:true`). Replaying a same-status no-op note after the task has
  moved stays a no-op (or `409 cas_conflict` when a stale `expectedRevision` is supplied) and
  never re-opens the task.
- `done -> done` is an idempotent terminal no-op: it does **not** re-demand
  `ownerAccepted:true` or re-run the done evidence gate (the task is already done), still records
  a closing note artifact, and leaves `done_at` unchanged. `done -> review` etc. remain
  `invalid_transition`.
- True invalid transitions are unchanged: `assigned -> review` (and other non-done invalid moves)
  are refused before any note is written; `assigned -> done` with `ownerAccepted:true` still
  follows the evidence-first done rule (artifact + evidence created, then the board refuses with
  `invalid_transition`, task stays `assigned`).
- Tested in `workers/findings/tests/chat-intake.test.mjs`: in_progress same-status status note
  (no board command/event, replay, CAS, no-revision, pure no-op), review same-status result note
  (evidence + digest + replay), blocked same-status question note, done same-status no-op (no
  ownerAccepted needed, done_at stable, stale revision 409, done->review 409), and true invalid
  transitions (assigned->review, assigned->done) remain rejected.
