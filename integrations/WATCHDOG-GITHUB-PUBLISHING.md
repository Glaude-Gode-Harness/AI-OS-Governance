# Watchdog GitHub Publishing (`cap.publishing`, provider `github`)

**Status:** provider implemented and tested on 2026-12-17 in
`AI-OS-Harness/packages/watchdog-admin` (`lib/github-host-adapter.js`,
registration in `index.js`, owner-authorization pass-through in `lib/execute.js`,
tests in `test/github-publish-adapter.test.mjs`). Capability
`cap.publishing`, runbook `rb/watchdog-github-publish@2026-12` and skill
`watchdog-github-publishing` are declared here and in
`capabilities/watchdog-capabilities.v1.json`; the DB runbook row and the skill
install remain `to-create` (see §8–§9). **No approval routing policy change**:
merge is owner-routed and stays owner-routed.

This closes the T-681 failure: a Worker session (`f41aebed`) stopped at
a blocked publishing gate because it had no `gh`/token and did not know Watchdog
owns publishing. Publishing is a **Watchdog operation**, not an agent `gh` task.

## 1. Why this exists

- Old instructions/skill said "Forge / `gh`" and never said publishing is
  Watchdog-routed; a Worker session without `gh` or a token recorded a blocked
  gate instead of requesting the Host publish path.
- The capability manifest declared GitHub (`cap.repo-management`,
  `cap.system-administration`) but the plugin had **no GitHub adapter** and no
  `publish_*` operations.
- `GITHUB_PAT` / `GITHUB_AIOS` are fine-grained tokens with access to only 25
  repos and **404 on `Glaude-Gode-Harness/AI-OS-SHELL`**; the host git credential
  (`x-access-token` PAT, identity `glaudeGode`, admin on Governance, Shell and
  Harness) can access all three. The owner provisioned a dedicated
  `GITHUB_PUBLISH_TOKEN` ref; the adapter resolves that first and falls back to
  `GITHUB_PAT` only when the primary ref is missing.

## 2. Provider and operations

Provider id: `github`. Adapter: `packages/watchdog-admin/lib/github-host-adapter.js`
(`createGithubHostAdapter`, `validateGithubConfig`; registered in `index.js`
under `adapters.register('github', …)`; activation exposes `github: true`, and
`github.enabled: false` opts out and reports `github` in `activation.missing`).

| Operation | Mode | Payload parameters | Result (receipt `result`) |
|---|---|---|---|
| `publish_verify_branch` | read-only | `branch`, `expectedSha` | `repo`, `branch`, `expectedSha`, `headSha`, `matches`, `protected`; mismatch/absent branch → blocked |
| `publish_open_pr` | write | `head`, `base?` (default `main`), `title`, `body`, `expectedHeadSha`, `draft?` | `action` (`created`\|`refreshed`), `number`, `url`, `state`, `draft`, `title`, `headRef`, `headSha`, `expectedHeadSha`, `headMatches`, `baseRef`, `baseSha`, `mergeable`, `mergeableState`, `merged`, `mergeCommit`, `checks` |
| `publish_inspect_pr` | read-only | `number` **or** `head` (+ `base?` default `main`) — exactly one selector | `matchedBy`, `number`, `url`, `state`, `draft`, `merged`, `mergeCommit`, `title`, `headRef`, `headSha`, `baseRef`, `baseSha`, `mergeable`, `mergeableState`, `checks`, `reviews` |
| `publish_merge_pr` | write, **owner-routed** | `number`, `expectedHeadSha`, `method?` (`merge`\|`squash`\|`rebase`, default `merge`) | `merged`, `mergeCommit`, `method`, `headSha`, `expectedHeadSha`, `baseRef`, `baseSha`, `url`, `state`, `mergedAt`, `ownerDecisionId`, `mergeReadback` (`verified`\|`unavailable`) |

Adapter behaviour, fail-closed in this order:

1. **Operation allowlist** — only the four `publish_*` operations.
2. **Merge owner gate** (before reading credentials or calling GitHub) —
   `publish_merge_pr` requires the Host-recorded authorization kind `owner`
   (passed by the execution coordinator). `delegated_reviewer`, `monitor` and
   missing authorization are refused with a blocked envelope.
3. **Request/payload binding** — `payloadRef` is a JSON file the Host snapshots
   at request creation and binds as `payloadSha256`; the adapter re-verifies the
   digest before parsing. Unknown payload fields, `force`, and any
   token/secret/password/pat/authorization/credential field are refused.
4. **Repo allowlist** — `payload.repo` or `target.resourceRef` must be one of
   `Glaude-Gode-Harness/AI-OS-Governance`, `Glaude-Gode-Harness/AI-OS-SHELL`,
   `Glaude-Gode-Harness/AI-OS-Harness` (config may only narrow). If both are
   present they must agree.
5. **Credential resolution** — `ctx.credentials.resolve('GITHUB_PUBLISH_TOKEN')`;
   fallback `GITHUB_PAT` only when the primary is missing/empty. Both missing →
   blocked `credential` check (`unknowns` name the refs, never values).
6. **Provider read/verify before any mutation** — head branch exists and its
   head SHA equals `expectedHeadSha`/`expectedSha`; base branch is in
   `github.baseBranches` (default `['main']`) and exists.
7. **No force** — merge sends `{merge_method, sha: expectedHeadSha}` only; the
   `force` field is never sent (and is refused in the payload). A moved head
   yields GitHub 409 → blocked `merge_conflict`.
8. **Readback** — open/inspect/merge read the PR back; checks (check-runs +
   commit status) and reviews are summarised. Unavailable sections are recorded
   as typed `unknowns` and `unknown` evidence checks, never silent omission.
9. **Redaction** — every receipt string is deep-redacted for the resolved token
   value and `ghp_`/`github_pat_`/`gho_`/`ghs_` shapes; `credentialRefs` contains
   the ref name used (never a value); `secretsExposed:false` in the receipt.

## 3. Request shape

The request schema (`schemas/watchdog-admin-request.schema.json`,
`watchdog_admin_request@1`) has `additionalProperties:false`; the four
`publish_*` operations were added to the `operation` enum and `provider: "github"`
already existed. **No new top-level request fields were added.** The publish
parameters are carried in the JSON payload file bound through `payloadRef` (the
same mechanism as `deploy_worker` and the BI lap operations); `repo` may
alternatively be supplied as `target.resourceRef`, and if both are present they
must agree. Agents must never put a token in the request, payload, notes or
artifacts.

Example request (`admin_request_create` through the Watchdog Host tool; the Host
runner executes after approval):

```json
{
  "schema": "watchdog_admin_request@1",
  "requestId": "gh-publish-20261217-1",
  "requestedAt": "2026-12-17T01:30:00Z",
  "requester": { "agentId": "publishing", "sessionId": "session-…", "goalId": "G-151", "boardId": "proj-race-team", "synchronyId": "sync-1" },
  "operation": "publish_open_pr",
  "target": { "provider": "github", "resourceType": "pull_request", "resourceRef": "Glaude-Gode-Harness/AI-OS-Governance" },
  "payloadRef": "/home/jason/.dsh/storages/watchdog_admin/publish/gh-publish-20261217-1.json",
  "scope": { "permissions": ["github:pr:write", "github:checks:read", "github:repo:read"], "environment": "production" },
  "approval": { "mode": "owner-attended", "ownerDecisionRef": "owner-decision-1" },
  "risk": { "level": "medium", "sensitive": false, "destructive": false, "rationale": "opens/refreshes a reviewed PR; no merge" },
  "evidenceRequirements": ["identity", "resource_id", "before_digest", "after_digest", "health_check", "rollback_reference"],
  "rollback": { "required": true, "strategy": "close the PR or revert its commits via a new reviewed PR; no force-push" },
  "expiresAt": "2026-12-17T02:00:00Z"
}
```

Payload files (bound by `payloadSha256`; write the file on the Host-readable
filesystem before `admin_request_create`, then pass its absolute path as
`payloadRef`):

```json
// publish_verify_branch
{ "branch": "feat/example", "expectedSha": "<40-hex commit>" }
// publish_open_pr
{ "head": "feat/example", "base": "main", "title": "…", "body": "…", "expectedHeadSha": "<40-hex commit>", "draft": false }
// publish_inspect_pr  (exactly one selector)
{ "number": 9 }
{ "head": "feat/example", "base": "main" }
// publish_merge_pr  (owner-routed; requires Host-recorded owner approval)
{ "number": 9, "expectedHeadSha": "<40-hex commit>", "method": "squash" }
```

`repo` may be included in the payload; if omitted it comes from
`target.resourceRef`. Merge requests require `approval.mode` `owner-attended`
(and, authoritatively, a Host-recorded owner approval bound to the request +
payload digest — the payload `approval` field is only a claim).

## 4. Branch push vs PR/merge

The provider does **not** push commits or branches: the Worker/Lead commits and
pushes the branch with the normal host git credential (`git push` at the verified
commit — the same host git identity that can access all three repositories),
then requests `publish_verify_branch` → `publish_open_pr` → `publish_inspect_pr`
→ (after owner approval) `publish_merge_pr`. A session with no `gh`/GitHub token
is **not** blocked: `gh` is not required for verify/open/inspect/merge, and the
token is held only by the Watchdog Host. A genuine blocker is a failed git push,
a missing Watchdog capability/credential, a non-completed receipt, or missing
owner approval for the merge — report that exact gap; never substitute a manual
merge for a failed gate and never ask the owner to paste a token.

## 5. Owner routing and approval policy (unchanged)

The DB approval routing policy (`approval_routing_policy`, owner-approved
`2026-12.2`, `E2` activation) is **not changed** by this work. Merge is
owner-routed in two independent layers:

1. **Normal execution coordinator** — a request only executes after a
   Host-recorded authorization exists; `publish_merge_pr` without one is refused
   with `approval-required` before the adapter runs.
2. **Adapter owner gate** — the execution coordinator passes the authorization
   kind to the adapter; `publish_merge_pr` requires `kind === "owner"` and
   refuses delegated reviewer / monitor authorizations before resolving
   credentials or calling GitHub. This keeps merges owner-routed even if a
   policy were later to delegate the operation.

`publish_verify_branch`, `publish_open_pr` and `publish_inspect_pr` follow the
normal policy route (owner or an owner-approved plan + independent reviewer for
allowed steps). No new policy rules, no force-push, no history rewrite, no
auto-merge.

## 6. Receipts, blocked vocabulary and evidence

- Envelope: `{ ok, disposition: "completed"|"blocked", result, evidence:{before,after,checks}, credentialRefs, unknowns, rollback }`;
  the coordinator wraps it in `watchdog_admin_receipt@1`
  (`credentialHandling.secretsExposed:false`, `credentialRefs:[used ref]`,
  `redactionPassed:true`).
- Typical blocked `unknowns`: `repo not allowlisted: …`, `payload sha256 not
  bound to this approved request`, `payload must not carry credential material`,
  `credential ref unavailable: GITHUB_PUBLISH_TOKEN / GITHUB_PAT`, `branch not
  found`, `head mismatch`, `head branch not found`, `base branch not allowed`,
  `base branch not found`, `pull request not found`, `pull request is not open`,
  `pull request is a draft`, `pull request is not mergeable`, `merge not applied
  (merge_conflict|merge_refused|github_permission_denied|merge_failed)`, `merge
  response was merged:true but readback shows merged=false`, `merge response
  was merged:true…`. Merge errors also carry `result.code` and `httpStatus`.
- Read-only operations use `rollback:{required:false, strategy:"read-only …"}`;
  `publish_open_pr` uses close/revert-with-owner-approval; `publish_merge_pr`
  uses revert via a new reviewed PR (no force-push/history rewrite).

## 7. Tests and verification

- `AI-OS-Harness/packages/watchdog-admin/test/github-publish-adapter.test.mjs`
  (12 tests, fake GitHub fetch): default config and allowlist narrowing; create /
  refresh (PATCH, no second POST) / draft; verify match/mismatch/404; inspect by
  number and head/base, merged PR mergeCommit, unavailable reviews/checks as
  typed unknowns; merge owner gate (none/delegated/monitor refused before
  credential or network use), head mismatch, closed/merged/draft/not-mergeable/
  base-not-allowed/missing PR refusals before the merge call, 409/405 mapping,
  readback unavailable/mismatch, `sha` + `merge_method` sent with **no force**,
  allowlist/payload-digest/secret-field refusal, token fallback
  `GITHUB_PUBLISH_TOKEN` → `GITHUB_PAT`, token and token-shape redaction in every
  envelope; execution-coordinator test: no approval → 403, owner approval →
  adapter merges with owner kind, receipt `secretsExposed:false` and token absent.
- Full `watchdog-admin` suite: `npm test` → 115/115 (was 102).
- Index activation tests: `github:true` by default (no `config.github` needed);
  `github.enabled:false` → `github:false` + `missing` includes `github`.
- Governance: `scripts/test-watchdog-github-publishing.mjs` checks schema enum,
  catalog entries, capability `cap.publishing`, runbook/skill entries and the
  §18 wording.

Reload of the live WSL web Watchdog: the profile
`/home/jason/.dsh/profiles/web/package.json` already links
`@local/dsh-watchdog-admin` → `/home/jason/src/AI-OS-Harness/packages/watchdog-admin`
and `node_modules/@local/dsh-watchdog-admin` resolves there, so no profile/link
change is needed. The running `dsh web --no-open` host loaded the plugin before
the change; restart the host to load the new adapter (the Shell deploy script
stops the running `dsh web`, starts it detached, writes the new auth URL to
`/home/jason/.dsh/backups/pm-shell-latest-auth-url.txt` mode 600, and waits for
the host to answer):

```
wsl.exe -d Ubuntu-24.04 -- bash /mnt/c/Apps/AI-OS-SHELL/scripts/wsl-deploy-web.sh restart
```

Restart ends running turns, so do it between sessions. After restart: a new
session should show the Watchdog provider (activation `github`), then
`publish_verify_branch` → `publish_open_pr` → `publish_inspect_pr`; merge only
with Host-recorded owner approval.

## 8. Runbook `rb/watchdog-github-publish@2026-12`

**Status:** `to-create` as a DB runbook record in `race_team_findings`
(manifest entry added; provider implemented). The DB `runbook_create` path
requires `roleId` from the current role allowlist (`rt/lead`, `rt/researcher`,
`rt/planner`, `rt/reviewer`, `rt/memory-agent`, `rt/health-warden`,
`rt/design-layout`) and at least one endpoint; `rt/publishing` is a requester
role in the capability manifest but is not yet in the runbook role allowlist, so
the DB record should use `rt/lead` (or the allowlist should be extended in a
separate approved change) and one Host endpoint descriptor. Proposed shape:

- **Capability:** `cap.publishing`; **requester:** `rt/publishing`, `rt/lead`;
  **executor:** Watchdog Host runner; **provider:** `github`.
- **Purpose:** Publish a reviewed, pushed branch through Watchdog: verify the
  remote head, open/refresh the PR, inspect state/checks/mergeability/reviews,
  and merge only with owner approval and expected-head pinning; no force.
- **Parameters:** `repo` (allowlisted), `branch`/`head`, `base` (default
  `main`), `expectedSha`/`expectedHeadSha`, `title`, `body`, `number`,
  `method` (`merge`|`squash`|`rebase`), `draft`.
- **Steps:** (1) verify branch head equals expected commit (`publish_verify_branch`);
  (2) open/refresh PR from verified head to base (`publish_open_pr`), record PR
  number/URL; (3) inspect PR state/checks/mergeability/reviews (`publish_inspect_pr`);
  (4) report PR link + receipt to owner and leave the task at `review`; (5) after
  Host-recorded owner approval, merge with expected head (`publish_merge_pr`) and
  read back the merge commit.
- **Gates / `onBlock`:** allowlisted repo; payload digest bound; credential ref
  resolves (`GITHUB_PUBLISH_TOKEN`, fallback `GITHUB_PAT`); head equals
  expected; base allowed and exists; PR open/not draft/mergeable; owner approval
  recorded for merge; receipt `completed` + `secretsExposed:false`. Any failure →
  `onBlock: stop-the-lap-report-the-receipt-gap` (no manual merge, no force, no
  self-approval).

## 9. Skill `watchdog-github-publishing`

**Status:** `to-create` (content specified here; the `watchdog-system-administration`
skill in `packages/watchdog-admin/skills` and the `publishing` team skill already
carry the Watchdog-routed publishing contract).

- **Use when:** a branch/PR change is ready to publish or a publish gate is
  reached (Lead, `rt/publishing`, any Worker that would previously have run
  `gh`/Forge).
- **Agent does:** push the committed branch with host git; create a
  `watchdog_admin_request@1` via `admin_request_create` with
  `target.provider:"github"`, the right `publish_*` operation, the JSON
  parameters in `payloadRef`, approval/risk/evidence/rollback/expiry; run the
  Host runner; read the receipt; report PR number/URL/state/checks/receipt.
- **Agent does not:** hold/read/print/paste a GitHub token; put a token in a
  request/payload/note/artifact; run `gh`; self-approve a merge; force-push;
  substitute a manual merge for a failed gate; mark the task done at merge
  (owner accepts).
- **Done:** verify receipt `completed` (`headSha === expectedSha`), open receipt
  `completed` with PR number/URL, inspect receipt with checks/mergeability/
  reviews, merge receipt `completed` with `merged:true` + merge commit +
  `ownerDecisionId`, all with `secretsExposed:false`; the gate is blocked with a
  precise typed gap (capability/credential/approval/checks), not "no gh".

## 10. Residuals / follow-ups

- DB runbook row `rb/watchdog-github-publish@2026-12` and skill
  `watchdog-github-publishing` remain `to-create` (owner/lead enablement step;
  no D1 write was made by this change). The `db/seeds/0017` governance rule that
  names "the seven Watchdog runbooks" and `printed/governance-all.md` were not
  regenerated; update them with the new runbook when the DB record is created.
- `GITHUB_PAT` remains only a fallback; it cannot access `AI-OS-SHELL` (404), so
  `GITHUB_PUBLISH_TOKEN` must stay provisioned for Shell publishes.
- Branch push is normal git (host git credential), not a Watchdog operation; if
  a session cannot push, that is a separate host-git gap to report.
- `publish_open_pr` does not convert an existing draft PR to ready (GitHub PATCH
  cannot change `draft`); it records a typed unknown when `draft:false` was
  requested for an existing draft PR.
