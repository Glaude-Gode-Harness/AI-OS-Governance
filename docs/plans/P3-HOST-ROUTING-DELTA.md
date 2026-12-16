# P3 host-routing delta plan

Status: **design delta for Reviewer 1; no implementation or live change until review.**
Parent plan: `p3-repo-authority-plan-20261216-d7ac` rev 3, subjectDigest `99deb105b8cbb99f34d8dac579b5b2aac60f9f585635a029b9933d1981fec277`.
Owner decisions: `owner-p3-decisions-20261216`. Lead acceptance: `p3-lap0-acceptance-20261216`.

## Problem

The P3 live steps are owner-approved, but the Watchdog operation catalog has no operations for:
profile link repoint, board seed cutover, old Windows state write-refusal, or archive-only legacy
checkout preservation. Hand-editing `~/.dsh/profiles/web/package.json`, symlinks, or Windows state
is forbidden, and the owner must not be asked to run commands. The steps need one host-owned,
approval-bound, receipt-producing execution seam that agents cannot invoke as a direct file write.

## Minimal host path

Add a **Host-only `dsh` provider adapter** to the authoritative Watchdog admin plugin. It uses the
existing `createAdminStore` + `createExecutionCoordinator` + `setReceipt` seam; it is not registered
as an agent tool. Agents queue a normal `watchdog_admin_request@1`; the Host/Watchdog process executes
it after approval is recorded, and `setReceipt` refuses `completed` without approval.

Exact code surface:

- `schemas/watchdog-admin-request.schema.json`: add the four operation names below to the operation
  enum and an optional `host` object (operation-specific fields). `target.provider` already allows
  `dsh`; keep top-level fields otherwise unchanged.
- `schemas/watchdog-operation-catalog.json`: add the four catalog entries.
- `packages/watchdog-admin/lib/host-adapter.js`: new adapter with `operations` list and an
  `execute({request, idempotencyKey, credentials, operator})` implementation that performs
  host-owned operations through injected host seams (profile manager, board projection loader,
  Windows file-attribute API, archive API) — never through agent shell commands.
- `packages/watchdog-admin/index.js`: register provider `dsh` only when host config is present,
  like the existing cloudflare adapter; expose no direct host-write tool to agents.
- Tests for operation allowlist, approval/requestDigest guard, backup/rollback, fail-closed
  projection, write-refusal, and archive-only behavior.

Common request shape:

```json
{
  "schema": "watchdog_admin_request@1",
  "requestId": "p3...-...",
  "requestedAt": "<UTC>",
  "requester": "session-...",
  "operation": "profile_repoint",
  "target": { "provider": "dsh", "resourceType": "profile", "resourceRef": "~/.dsh/profiles/web/package.json" },
  "scope": { "permissions": ["profile:repoint"], "environment": "production" },
  "approval": { "mode": "owner-attended", "ownerDecisionRef": "owner-p3-decisions-20261216 + p3-lap0-acceptance-20261216 + review-verdict-..." },
  "risk": { "level": "medium", "sensitive": false, "destructive": false, "rationale": "..." },
  "evidenceRequirements": ["identity", "before_digest", "after_digest", "health_check", "rollback_reference", "owner_receipt"],
  "rollback": { "required": true, "strategy": "..." },
  "expiresAt": "<UTC + TTL>",
  "host": { "...": "operation-specific fields below" }
}
```

Execution: the host adapter (or a new host-only `admin_request_execute` function used by the
Watchdog/Host process, not an agent tool) calls the existing execution coordinator with an
idempotency key. The coordinator checks approval + request digest, runs the adapter, writes a
receipt via `setReceipt`, and returns it. The agent only queues/reads requests; it never performs
the file/profile/Windows mutation.

## Operations

### `profile_repoint`

- Target: `{provider:"dsh", resourceType:"profile", resourceRef:"~/.dsh/profiles/web/package.json"}`.
- `host` fields: `profileRef`, `expectedProfileSha256`, `backupRef`, `linkChanges`
  (exactly the two approved entries: `dsh-race-team` and `@local/dsh-watchdog-admin`,
  with explicit `from`/`to`), `expectedReceiptRequestId` (`p0import-20261216-002414`).
- Execution: Host profile/plugin_manager seam; snapshot `package.json`, symlinks and hashes; verify
  `AI-OS-Harness/packages/watchdog-admin` contains the approval/receipt guard (commit `78330aa` +
  `e4a124a`, 18/18 tests); apply exactly the two link changes atomically; reload; verify board source
  is AI-OS-Harness and `admin_request_get` still reads the receipt store; write receipt; restore
  backup and reload on any mismatch. The other seven dev-interface links stay unchanged/drift.

### `board_seed_cutover`

- Target: `{provider:"dsh", resourceType:"board", resourceRef:"AI-OS-Harness board source"}`.
- `host` fields: `boardRef`, `commit`, `projectionEndpoint`, `expectedProjectCount?`,
  `failClosed` (`true`), `backupRef`.
- Execution: verify the reviewed AI-OS-Harness commit has no static sample seed in the live board
  path; call the agreed P2/P4 board-projects endpoint; require a well-formed project list and render
  the explicit unavailable state if it fails (no sample fallback); reload the board; receipt.
- Dependency: **Worker 1 to provide the board-projects read endpoint** (P2 currently exposes
  `/api/board/tasks`, `/api/board/bindings`, `/api/board/config` only). Without it the operation is
  `blocked`; do not fall back to seed data and do not implement a parallel endpoint here.

### `legacy_state_write_refusal`

- Target: `{provider:"dsh", resourceType:"file", resourceRef:"/mnt/c/Users/jason/.dsh/project-office/state.json"}`.
- `host` fields: `fileRef`, `baselineRef`, `expectedStateSha256`, `expectedBytes`.
- Execution: capture/verify fresh baseline first; use the Host Windows file-attribute/ACL seam to set
  read-only/write-refusal; verify a write attempt is refused and the digest is unchanged; receipt.
  No shell, no manual owner command, no dev-interface edit. Rollback clears the attribute/ACL.

### `legacy_checkout_archive`

- Target: `{provider:"dsh", resourceType:"archive", resourceRef:"dev-interface main + two worktrees"}`.
- `host` fields: `checkoutRefs` (`/home/jason/dev-interface`, `.agents/worktrees/dsh-88b56faa-3aac`,
  `.agents/worktrees/dsh-1db530fb-1262`), `baselineRef`, `baselineSha256`, `ownerConfirmationRef`.
- Execution: Host archive API creates fresh git bundles/tars + dirty patches + sha256; **archive-only,
  no deletion**; verifies sources remain present and receipt records baseline. Requires owner
  confirmation for dirty worktrees.

## Schema/catalog delta summary

Add to `watchdog-operation-catalog@1` (capability `cap.hostmaster`, provider `dsh`, write true):

| Operation | Allowed host fields | Required evidence gates |
|---|---|---|
| `profile_repoint` | profileRef, expectedProfileSha256, backupRef, linkChanges, expectedReceiptRequestId | before/after digest, health_check, rollback_reference, owner_receipt |
| `board_seed_cutover` | boardRef, commit, projectionEndpoint, failClosed, backupRef | before/after digest, health_check, rollback_reference, owner_receipt |
| `legacy_state_write_refusal` | fileRef, baselineRef, expectedStateSha256, expectedBytes | before/after digest, health_check, rollback_reference, owner_receipt |
| `legacy_checkout_archive` | checkoutRefs, baselineRef, baselineSha256, ownerConfirmationRef | before/after digest, health_check, rollback_reference, owner_receipt |

All four require `approval.mode` owner-attended/pre-approved with an owner decision ref, a request
digest, and a host receipt. They are host-only: agents may queue/read, never execute directly.
No new agent tool, no hand-edits, no manual owner command.

## Acceptance / tests for the delta

- Catalog/schema validation accepts only the four operation names and their declared host fields.
- Host adapter refuses missing/invalid approval, unapproved receipt, wrong request digest, wrong
  `from` link, and any extra link change.
- Profile backup/rollback round-trip preserves exact package.json bytes and symlink targets; the
  receipt store remains readable after repoint.
- Seed cutover fails closed when the board-projects endpoint is missing/invalid; no sample fallback.
- Write-refusal proves a write is refused and digest unchanged; rollback reverses it.
- Archive produces a baseline with hashes and leaves all source checkouts present (no deletion).

## Open items for Reviewer 1 / lead

- Approve the delta design and exact operation names/request shapes.
- Confirm Worker 1's board-projects read endpoint contract (P2/P4) before implementing `board_seed_cutover`.
- Confirm the Host profile seam name/availability (`plugin_manager` or Host profile service) for `profile_repoint`.
- Confirm owner confirmation reference for dirty worktree archive before `legacy_checkout_archive`.
