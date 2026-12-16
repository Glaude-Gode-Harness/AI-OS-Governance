# Watchdog Approval Routing, Modes and Strictness

**Status:** implemented in the findings Worker and `@local/dsh-watchdog-admin`; migration 0031/0032 applied to the governance D1 on 2026-12-16 by the owner-authorized Host-operator path.
**Owner decision (2026-12-16):** activation default is **Enforce + Moderate**. Monitor mode is observe-only. Strict mode keeps privileged provider mutations under individual owner approval; Moderate mode allows one owner-approved lap plan + independent rt/reviewer sign-off per step.

## Where the Watchdog lives

| Layer | Repository / record | Role |
|---|---|---|
| Authority schema and policy | `AI-OS-Governance/db/0031_approval_routing.sql`, `db/0032_approval_routing_plan_delegation.sql` | `approval_routing_policy`, `approval_plan_envelope`, `approval_plan_step`, `independent_decision_reference`, `receipt_reference`, `v_approval_routing_readback`; owner E2 activation triggers |
| Worker API | `AI-OS-Governance/workers/findings/src/approval-routing.mjs` | Host-only `/api/approval-routing/*` resolve, policy, plan, independent decisions, gate results, receipts, readback |
| Host runner | `AI-OS-Harness/packages/watchdog-admin/lib/{approval-routing,store,execute,host-runner}.js` | Resolves the DB route, verifies owner plan + independent reviewer, records authorization and receipt, enforces mode |
| Owner surface | `AI-OS-Harness/index.js`, `src/client/components/SupervisorPage.tsx`, `WatchdogStatus.tsx`, owner overlay in `watchdog-admin` | Owner sets mode/strictness; owner approves E2 policy and lap plan once; delegated steps do not wait for an owner click |
| Operational settings | `memory_settings` global `race-team`, `watchdog` object | `{ enabled, mode: monitor|enforce, strictness: strict|moderate }`; Host-token gated writes; read via `/watch_dog` |
| Runbook | `rb/owner-signoff@2026-12` | Delegated reviewer sign-off runbook; landed through the Host `runbook_create` request path |

This is the same Host execution seam described in `WATCHDOG-CAPABILITY-WORKFLOW.md` and
`WATCHDOG-RELAY.md`: the Watchdog is Host-side control, not an LLM agent, and agents
never receive provider credentials.

## Roles

| Role | Authority in approval routing |
|---|---|
| `rt/owner` | Final authority. Approves the E2 policy version, approves one lap plan envelope (which pins every step's request and payload digest), and may owner-approve any individual request. Owner approval remains sufficient for any route. |
| Independent `rt/reviewer` | Holds delegated sign-off for plan steps. Records one digest-bound decision per step with evidence refs. Must not be the request requester, plan author/requester, or step author. Cannot execute provider writes. |
| Watchdog Host runner | Reads the DB route, checks the owner-approved plan and independent decision, records authorizations/receipts, and applies the owner's mode/strictness. Never exposes secret values. |
| Agents (lead, planner, etc.) | Create `watchdog_admin_request@1` requests, submit plans, read receipts/readback, and may hold an independent reviewer position. Cannot set mode/strictness, approve a request for themselves, or execute provider writes directly. |

## Modes and strictness

Owner-set on the Supervisor page and persisted in `memory_settings.watchdog`:

| Setting | Values | Meaning |
|---|---|---|
| `mode` | `enforce` | Host runner blocks requests that lack the required owner or plan+reviewer authorization. |
| `mode` | `monitor` | **Observe-only.** Host runner records a monitor authorization (including the policy route it would have required), records the receipt, and executes without owner/reviewer blocking. `enabled:false` is treated as monitor. |
| `strictness` | `strict` | `deploy_worker`, `apply_migration`, and `create_resource` stay under individual owner approval even inside a plan. Other policy rules are unchanged. |
| `strictness` | `moderate` | The policy's `plan-delegated-privileged-provider-mutations` rule routes those three Cloudflare operations to `delegated_reviewer`: one owner-approved plan + an independent rt/reviewer decision per step. |

Mode and strictness are read by `/api/approval-routing/resolve` and returned with every
route. Missing settings fail closed to **enforce + moderate**. Monitor mode still writes
the would-be route and strictness into the Host audit so the owner can review decisions
later. Monitor-mode requests are excluded from the owner pending-approval queue.

## Approval flow

1. Owner approves policy version `2026-12.2` (E2 request `apr-policy-2026-12-2`). The DB
   trigger activates it and retires the prior active policy. The superseded `arp-2026-12-1`
   draft was retired by migration 0032, so approving its old request cannot activate it.
2. Host pins each Watchdog request digest and payload hash into an approved plan step.
   The owner approves the plan envelope once; steps are immutable after approval.
3. A delegated step needs an independent active `rt/reviewer` decision bound to the exact
   pinned subject digest and evidence refs. Self-review, digest drift, stale policy and
   expired plans are refused. The Host runner records a per-step `receipt_reference`.
4. Moderate mode lets those pinned privileged steps execute without a per-step owner
   click. Strict mode routes the privileged operations back to individual owner approval.
   Monitor mode records the missing authorization and executes.
5. The owner can always record an individual owner approval; the request payload's
   `approval` field is never authority. Policy E2 approval still uses the owner-only
   `POST /api/board/approval-decision` route.

## Non-regression and safety invariants

- The policy is data: only an owner-approved active policy resolves routes; no request
  can self-declare `delegated_reviewer`.
- Monitor mode does not change the policy and never silently rewrites it; it records an
  explicit Host monitor authorization and receipt.
- Agent tool `cloudflare_parity_inventory` remains inventory-only; mutations run only
  through the Host runner.
- `WATCHDOG` mode/strictness mutations require the Host token; the bearer token alone can
  read status but cannot change the posture.
- Protected governance D1 remains protected from the Cloudflare adapter. Migration
  0031/0032 were applied through the owner-authorized Host-operator path with pre/post
  exports and `secretsExposed=false` receipts; the adapter guard was not bypassed
  (`cloudflare.d1.protectedDatabaseIds` still contains `fdfa0143-9dff-4868-b8aa-b65d7da51023`).

## Evidence

- Migrations: `db/0031_approval_routing.sql`, `db/0032_approval_routing_plan_delegation.sql`.
- Worker tests: `workers/findings/tests/approval-routing.test.mjs` (owner-set mode and
  strictness), `scripts/test-approval-routing-sql.mjs` (trigger/seed lifecycle).
- Host tests: `packages/watchdog-admin/test/delegated-routing.test.mjs` (plan-delegated
  step, monitor-mode execution, refusals), `test/delegated-owner-overlay.test.mjs`.
- Staging evidence: `~/.dsh/storages/watchdog_admin/activation/approval-routing-20261216/`
  (operator receipts, pre/post D1 exports, fresh-process proof).
