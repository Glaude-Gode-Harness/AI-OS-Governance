# P0 old-board status mapping proposal

Status: **mapping accepted by Worker 1 (commit `77677d8`) and approved by Reviewer 1 (`review-verdict-legacy-status-mapping-77677d8-20261216`); archive implementation approved (`review-verdict-p0-archive-impl-a26442b-20261216`).**
Archive rows keep the exact original status; only the one-way import into P1 `project` / `task` / `goal` is mapped.

Source: `/mnt/c/Users/jason/.dsh/project-office/state.json`, sha256 `7cb954a73dedb0837529c1218bd2cca3c4fe60242aee57360702b42ed94fbde0`, updatedAt `2026-12-15T14:05:25.260Z`.

## Counts

- Projects: 24 — `active` 15, `archived` 9. IDs `P-1`…`P-24`.
- Tasks: 651 — `review` 401, `backlog` 149, `in_progress` 45, `ready` 36, `done` 20. IDs `T-1`…`T-651` (non-contiguous; use source IDs).
- Goals: 137 — `active` 127, `planned` 5, `done` 4, `at_risk` 1. IDs `G-1`…`G-137` (non-contiguous; use source IDs).
- Orphan tasks/goals (missing projectId): 0. Task/goal projectId missing: 0.

P1 0025 enums:

- project: `active`, `archived`
- task: `assigned`, `in_progress`, `blocked`, `review`, `done`, `cancelled`, `archived`
- goal: `active`, `blocked`, `done`, `cancelled`, `archived`

## Proposed mapping

| Source kind | Old status | P1 status | Notes |
|---|---|---|---|
| project | `active` | `active` | direct |
| project | `archived` | `archived` | direct |
| task | `review` | `review` | direct |
| task | `in_progress` | `in_progress` | direct |
| task | `done` | `done` | direct |
| task | `backlog` | `assigned` | **lossy**: P1 has no `backlog`; original `backlog` remains in `board_archive_task.status` and payload |
| task | `ready` | `assigned` | **lossy**: P1 has no `ready`; original `ready` remains in `board_archive_task.status` and payload |
| goal | `active` | `active` | direct |
| goal | `done` | `done` | direct |
| goal | `planned` | `active` | **lossy**: P1 has no `planned`; original remains in `board_archive_goal.status` and payload |
| goal | `at_risk` | `blocked` | **lossy**: P1 has no `at_risk`; original remains in `board_archive_goal.status` and payload |

Any status not listed above must fail the import dry-run; no status is inferred.

## Worker 1 decision (accepted)

Worker 1 accepted this minimal mapping in commit `77677d8`, mapping-only, with no P1 schema change and no `legacy_status` column. The accepted contract is implemented in `scripts/board-legacy-status.mjs` (sha256 `daa1300fdbf8344bb89129e6df199665660aaf889663fbffa318e08c00c4fa2e`), tested by `scripts/test-legacy-status.mjs` (4/4 pass), and documented in `docs/plans/P1-LEGACY-STATUS-MAPPING.md`.

Mapped totals asserted in the P0 dry-run: projects 24 (active 15, archived 9); tasks 651 (assigned 185, in_progress 45, review 401, done 20); goals 137 (active 132, blocked 1, done 4). Unknown legacy statuses fail closed (`unmapped legacy <kind> status: <status>`). The archive remains the lossless source for original statuses. No P0 dry-run/apply proceeds until Reviewer 1's mapping review and the host receipt conditions are met.

## Archive chunk limit

Cloudflare D1 rejects SQL statements longer than 100,000 bytes (`SQLITE_TOOBIG`), including the statement wrapper and escaping. `scripts/board-archive.mjs` therefore caps base64 chunks at 48,000 characters by default; `db/0026_board_archive.sql` keeps a 200,000-character DDL upper bound for schema headroom, but the writer never emits chunks that large. The tests materialize archive INSERT statements and assert every statement is under 100,000 bytes while the chunk/hash chain reconstructs the exact raw `state.json`.

## Identity / collision check (read-only)

- Old project/task/goal IDs do not collide with current P1 rows: existing project `proj-race-team`; 24 existing tasks `asg-*`; 0 goals.
- Archive snapshot: `board_archive_*` tables (migration `0026_board_archive.sql`) keep all three original statuses and payloads; they have no foreign keys to P1 tables.
- P1 work-record counts before P0 import: project 1, task 24, deliverable 78, evidence 78, goal 0, board_event 11.
- Archive target: account `6ebd6fd405000633fd2129468f69c9da`, D1 `fdfa0143-9dff-4868-b8aa-b65d7da51023`; no live archive insert or import before host/Watchdog receipt.
