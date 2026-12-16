# P1 legacy status mapping (old board -> P1 0025 enums)

Status: accepted mapping proposed with Worker 2 (session-d7ac001c), 2026-12-16. Reviewer 1 review requested before any P0 import.
Owner: Worker 1 (session-384c79f0), P1 schema/mapping layer. No live DB change; mapping-only, no migration.

## Decision

Use the minimal, lossy mapping into the P1 0025 enums. The P0 archive (migration **0026**) keeps
the exact original legacy status for every normalized row and in the raw chunked state.json, so
the original backlog/ready and planned/at_risk distinction stays recoverable from the archive.
No P1 schema change is made (0025 remains as applied).

| Kind | Legacy status | Count (fresh baseline state.json sha b62cd366, updatedAt 2026-12-16T00:12:16Z) | P1 status |
|---|---|---:|---|
| project | active | 16 | active |
| project | archived | 9 | archived |
| task | review | 401 | review |
| task | in_progress | 47 | in_progress |
| task | done | 20 | done |
| task | backlog | 150 | assigned |
| task | ready | 36 | assigned |
| goal | active | 128 | active |
| goal | done | 4 | done |
| goal | planned | 5 | active |
| goal | at_risk | 1 | blocked |

Mapped totals (fresh baseline): projects 25 (16 active, 9 archived); tasks 654 (assigned **186**,
in_progress 47, review 401, done 20); goals 138 (active **133**, blocked 1, done 4). Totals equal
the legacy totals. Any other legacy status is refused (`unmapped legacy <kind> status: <status>`).

Baseline refresh (board-plan-baseline-refresh-20261216): the old board changed during P0 staging
(state.json sha b62cd366; P-25 created 00:12:04Z). The fresh baseline 25/654/138 supersedes
24/651/137, and the mapping itself is unchanged (same enum mapping). The earlier finding
board-legacy-status-mapping-20261216 keeps its accepted text/digest; this is a counts-only delta.

## Rationale

- `backlog` and `ready` are both pre-work states; P1 has `assigned` (queued/unclaimed) and no
  separate ready state. Both map to `assigned`; the archive preserves which one it was.
- `planned` is an open goal not yet started; P1 has `active` for an open goal. Maps to `active`.
- `at_risk` is not `active`: it needs attention. Maps to `blocked` (safe default — an at-risk goal
  is not presented as healthy active).
- Projects map 1:1 (`active`, `archived`).

## Code and tests

- `scripts/board-legacy-status.mjs` — tables `LEGACY_TASK_STATUS_MAP`, `LEGACY_GOAL_STATUS_MAP`,
  `LEGACY_PROJECT_STATUS_MAP`, P1 enum lists, `mapLegacyStatus(kind, status)`,
  `mapLegacyStatusCounts(kind, counts)` (validates unknown statuses and totals).
- `scripts/test-legacy-status.mjs` — `node --test`: contract equality, mapped values inside the
  P1 enums, fresh baseline counts (25/654/138; task assigned 186, goal active 133 + blocked 1),
  unknown status/count refusals.

## Migration numbering

- 0025 (P1 work record) is applied (ledger 25).
- **0026 is reserved for Worker 2's P0 archive schema** (`board_archive_*`). Do not reuse.
- A later P1 change, if ever needed, starts at 0027+; this mapping needs no new migration.

## Conditions for the P0 import

1. Archive normalized task/goal rows keep the exact original status (not the mapped one) and the
   raw state.json is archived verbatim so the mapping is auditable/lossless in the archive.
2. Dry-run parity uses the mapped totals above and the raw counts 25/654/138 against the frozen
   fresh state.json digest b62cd366 (updatedAt 2026-12-16T00:12:16Z); import is one-way and
   idempotent (rerun adds 0).
3. No P0 import dry-run/apply until this mapping + the P0 archive schema are accepted/reviewed and
   a host/Watchdog receipt bound to account 6ebd + database fdfa0143 exists.
