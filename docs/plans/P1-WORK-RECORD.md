# P1 — DB work record schema + reuse backfill (AI-OS-Governance)

Status: Lap 0 plan, awaiting lead acceptance. No live D1 apply before acceptance and a host/Watchdog receipt.
Environment verified 2026-12-15T23:55Z: Worker `race-team-findings` in account `6ebd6fd405000633fd2129468f69c9da` binds `FINDINGS_DB = fdfa0143-9dff-4868-b8aa-b65d7da51023`; home is `/home/jason/src/AI-OS-Governance`.

## 1. Tables (migration `db/0025_work_record.sql`, additive only)

All timestamps UTC TEXT; ids TEXT (existing convention); JSON columns TEXT with `json_valid()` CHECK; CAS `revision` INTEGER NOT NULL CHECK (>= 1).

| Table | Purpose | Key columns / constraints |
|---|---|---|
| `project` | work container | `id PK`, `name`, `slug UNIQUE`, `description`, `owner NOT NULL`, `status IN (active,archived)`, `archived_at`, `archive_reason`, `revision`, `created_at`, `updated_at` |
| `repo_binding` | one repo/environment per project | `id PK`, `project_id FK project`, `provider IN (github,local,other)`, `repo`, `remote_url`, `default_branch`, `pinned_commit`, `environment`, `account_id`, `database_id`, `worker_name`, `status IN (active,retired)`, `revision`, `UNIQUE(project_id, repo)` |
| `goal` | goal record | `id PK`, `project_id FK project`, `parent_goal_id FK goal`, `title`, `description`, `status IN (active,blocked,done,cancelled,archived)`, `revision`, `created_at`, `updated_at` |
| `stage` | named stage for a task/gate | `id PK`, `name`, `ordinal UNIQUE`, `gate_required IN (0,1)`, `description`, `active IN (0,1)`, `revision` |
| `task` | work record; **id = planning_assignments.id** | `id PK`, `project_id FK NOT NULL`, `goal_id FK`, `parent_task_id FK task`, `stage_id FK stage`, `title`, `brief`, `role`, `role_id`, `role_version`, `inputs_json`, `goal_text`, `tasks_json`, `acceptance`, `fallback`, `owner_session`, `status IN (assigned,in_progress,blocked,review,done,cancelled,archived)`, `dependencies_json` (from `depends_on`), `revision`, `created_at`, `updated_at`, `submitted_at`, `done_at` |
| `deliverable` | deliverable; **id = planning_artifacts.id** | `id PK`, `task_id FK task NOT NULL` (= `assignment_id`), `parent_id FK deliverable`, `kind`, `author_session`, `title`, `body_md`, `structured_json`, `status IN (draft,submitted,approved,rejected)`, `revision`, `created_at`, `updated_at` |
| `evidence` | evidence registry (append-only) | `id PK`, `task_id FK`, `goal_id FK`, `repo_binding_id FK`, `deliverable_id FK deliverable`, `kind`, `path` (repo-qualified, no absolute host path), `digest` sha256 64-hex CHECK, `produced_by`, `produced_at`, `verification IN (unverified,verified,failed)`, `reviewer_ref`, `supersedes_id FK evidence`, `created_at` |
| `gate_result` | gate outcome (append-only) | `id PK`, `task_id FK NOT NULL`, `stage_id FK`, `subject_digest` sha256 64-hex, `attempt >= 1`, `outcome IN (approve,return,escalate,block)` only, `requires_approval IN (0,1)`, `approval_status IN (pending,approved,denied)` NULL, `reviewer_session NOT NULL`, `reviewer_kind IN (agent,human,policy)`, `author_session`, `reason`, `decided_at`, `supersedes_id FK gate_result`, `created_at`, `UNIQUE(task_id,attempt)`; CHECK `outcome <> 'approve' OR requires_approval=0 OR approval_status='approved'`; CHECK `reviewer_session <> COALESCE(author_session,'')` |
| `decision` | bound decision (append-only) | `id PK`, `task_id FK`, `gate_result_id FK`, `evidence_id FK`, `outcome IN (approve,return,escalate,block)`, `subject_digest` sha256 64-hex NOT NULL, `decided_by NOT NULL`, `decided_by_kind IN (agent,human,policy)`, `approval_ref`, `rationale NOT NULL`, `parent_decision_id FK decision`, `decided_at`, `created_at` |
| `session_binding` | task/session binding | `id PK`, `task_id FK NOT NULL`, `session_id NOT NULL`, `agent_id`, `role`, `repo_binding_id FK`, `status IN (active,released,expired)`, `bound_at`, `released_at`, `revision`, `UNIQUE(task_id, session_id)` |
| `board_event` | audit log | `seq INTEGER PRIMARY KEY AUTOINCREMENT`, `id UNIQUE`, `entity_type`, `entity_id`, `event_type`, `actor NOT NULL`, `actor_session`, `at NOT NULL`, `revision_before`, `revision_after`, `before_json`, `after_json` |

Indexes: `idx_task_project(project_id,status)`, `idx_task_goal(goal_id)`, `idx_task_owner(owner_session)`, `idx_task_stage(stage_id)`, `idx_deliverable_task(task_id)`, `idx_evidence_task(task_id)`, `idx_evidence_goal(goal_id)`, `idx_gate_task(task_id,decided_at)`, `idx_decision_task(task_id)`, `idx_session_binding_task(task_id)`, `idx_board_event_entity(entity_type,entity_id,seq)`.

## 2. Constraints / triggers

- **State machine (task.status)** — trigger `trg_task_transition_guard` refuses anything outside:
  - `assigned → in_progress | blocked | cancelled`
  - `in_progress → blocked | review | cancelled`
  - `blocked → in_progress | cancelled`
  - `review → in_progress | blocked | cancelled | done`
  - `done → archived`; `cancelled → archived`; `archived` terminal.
- **Evidence required for done** — `trg_task_done_requires_evidence` (BEFORE INSERT and BEFORE UPDATE of status) aborts with `task done requires evidence` unless `EXISTS (SELECT 1 FROM evidence WHERE task_id = task.id)`.
- **CAS** — `revision` bump trigger on `project, repo_binding, goal, stage, task, deliverable, session_binding`: `NEW.revision = OLD.revision + 1`; callers update with `WHERE id=? AND revision=?`; 0 rows = stale write refused.
- **Append-only** — `gate_result`, `decision`, `evidence`, `board_event` refuse UPDATE/DELETE by trigger (immutable; corrections with `supersedes_id` or new row).
- **Four gate outcomes only** — CHECK on `gate_result.outcome` and `decision.outcome`; `'pass'`, `'conditional_pass'`, `'approve_with_notes'` are rejected. An open required approval cannot approve: with `requires_approval=1` and `approval_status <> 'approved'` the only allowed outcome is `return`.
- **One audit event per status transition** — AFTER UPDATE OF `status` ON `task` trigger inserts exactly one `board_event` row (`entity_type='task'`, `event_type='status'`, before/after JSON, revision_before/after, `actor='db-trigger'`, `at=NEW.updated_at`). Gate_result/decision inserts also write one board_event row.

## 3. Reuse contract (accepted mapping `board-plan-reuse-mapping-20261215`)

- `task.id = planning_assignments.id`; preserve `title`, `brief`, `role`, `role_id` (=roleId), `role_version` (=roleVersion), `inputs_json` (=inputs), `goal_text` (=goal), `tasks_json` (=tasks), `acceptance`, `fallback`, `owner_session` (=bound_session), `dependencies_json` (=depends_on).
- Status map: `assigned→assigned`, `in_progress→in_progress`, `blocked→blocked`, `submitted→review`, `completed→done`. Any other status is an error (`invalid assignment status`).
- `deliverable.id = planning_artifacts.id`; `task_id = assignment_id`; preserve `kind`, `author_session`, `parent_id`, `title`, `body_md`, `structured_json` (=structured), `status` (same enum: draft/submitted/approved/rejected), `created_at`, `updated_at`.
- Backfill creates one legacy project `proj-race-team` (`slug = race-team`) since assignments carry no project; no repo binding is invented (legacy rows have `repo_binding_id NULL`).
- Backfill also derives one `evidence` row per deliverable (`id = 'ev_' || artifact.id`, `deliverable_id = artifact.id`, `task_id = assignment_id`, `kind = 'deliverable:' || artifact.kind`, `path = 'artifact:' || artifact.id`, `digest = sha256(canonical JSON of [id, body_md, structured, author_session])`, `produced_by = author_session`, `produced_at = created_at`, `verification = 'unverified'`). All 11 `done` tasks have ≥1 artifact (verified live: 71 artifacts across 11 completed assignments), so `done` evidence requirement is satisfied without weakening the trigger.
- Write order: project → tasks (done tasks inserted as `review`) → deliverables (ordered parent-before-child) → evidence → tasks completed→done (UPDATE one by one) → board_events produced by triggers. No deletes.
- **Deliverable ordering rule:** deliverables are inserted in a stable topological order by `parent_id` so every parent precedes its children (FK `deliverable.parent_id -> deliverable.id`); ready rows keep snapshot order. A missing parent (`unmapped deliverable parent`) or a cycle (`cyclic deliverable parent reference`) is a validation error and the backfill refuses. Applied live: `art_1f68d9587f2945a4bb35980a` (child) is inserted after its parent `art_a2d99d9f92aa43408a7c56d6` (parent index 51 < child index 52). Other FK order: project → task → deliverable → evidence; `task.parent_task_id/goal_id/stage_id` are null in the mapping and `depends_on` is JSON (`dependencies_json`), not an FK.

## 4. Backfill + tests

- `scripts/board-work-record.mjs` exports the status maps, `mapAssignment`, `mapArtifact`, `mapEvidence`, `orderDeliverables`, `buildBackfill(assignments, artifacts)` and `backfillStatements(plan)`.
- `scripts/backfill-work-record.mjs --snapshot <file> [--apply-via-host]`: default **dry-run**; prints `{assignments, artifacts, tasks, deliverables, evidence, byStatus, unmapped, errors}` and a deterministic plan digest. Unknown status, duplicate id, artifact whose assignment is missing → errors, exit 2, zero writes.
- `scripts/test-work-record.mjs` (`node:sqlite` in-memory): builds the two legacy planning tables, applies `db/0025_work_record.sql`, loads a fixture with all 5 assignment statuses and all 4 artifact statuses, runs `buildBackfill` twice → first adds 24 tasks/78 deliverables/78 evidence (fixture counts), second adds 0/0/0; asserts status mapping (10 assigned, 3 blocked, 11 done; 77 submitted, 1 rejected), duplicate id refused, invalid status refused, child-before-parent snapshot reordered parent-before-child and inserts pass the FK, missing/cyclic parent refused, `UPDATE task SET status='done'` without evidence refused, valid transition + revision bump accepted, invalid transition refused, gate outcome `pass`/`conditional_pass` refused, approve with open approval refused, append-only UPDATE on gate_result/evidence/decision refused, exactly one board_event per status transition. 11/11 tests pass.
- Live read is not required for tests. Dry-run against the live snapshot read at 23:45Z must report 24 assignments (10/3/11), 78 artifacts (77/1), zero unmapped, rerun adds 0.

## 5. Rollback

- Migration is additive: no `planning_*` table, row or column is altered or deleted. Rollback = drop the triggers/indexes/tables created by 0025 in reverse dependency order (`board_event`, `decision`, `gate_result`, `evidence`, `deliverable`, `session_binding`, `task`, `goal`, `stage`, `repo_binding`, `project`) — zero legacy data loss.
- Backfill rollback: delete only rows whose ids were created by the backfill (`evidence.id LIKE 'ev_%'`, `task.id` and `deliverable.id` matching source ids, `project.id='proj-race-team'`), in the same order, after evidence rows gone; or restore the pre-apply D1 export (snapshot SHA-256 recorded).
- No live apply without host/Watchdog `apply_migration` receipt bound to account `6ebd…` + database `fdfa0143…`; pre-apply export exists and digest recorded.

## 6. D1 naming proposal

- D1 has no rename API (only `read_replication` is accepted on PUT/PATCH), so rename = create new + copy + rebind.
- Naming convention for AI-OS governance D1s: `glaudegode-aios-<plane>` (lower-kebab); for this database `glaudegode-aios-governance`.
- Recommended at the **P1 cutover** (not now): create `glaudegode-aios-governance` in account 6ebd, copy `fdfa0143` with per-table parity, rebind `race-team-findings` Worker `FINDINGS_DB` by database_id in wrangler.toml + deploy, verify identity (account+db+worker version) and MCP reads, then archive the old DB read-only. Keep `race-team-findings` name during P0/P1.

## 7. Environment identity verification (2026-12-15T23:55Z)

- Account `6ebd6fd405000633fd2129468f69c9da`, D1 `fdfa0143-9dff-4868-b8aa-b65d7da51023`, Worker `race-team-findings` (settings `FINDINGS_DB` = fdfa0143…).
- Live counts: `planning_assignments`: assigned 10, blocked 3, completed 11 (24); `planning_artifacts`: submitted 77, rejected 1 (78); `artifactAssignmentsMissing` 0; `completedWithoutArtifacts` 0.
