# Watchdog relay — per-agent inbox and review

**Status:** implemented and verified 2026-12-15.  
**Owner requirement:** each agent has its own ID; all communication routes through a Watchdog relay stored in governance; the Watchdog can review agent-to-agent messages to prevent cheating and other abuse; the relay volume is expected to be small.

## 1. What ships

- **Governance D1 migration** `0020_watchdog_relay.sql` (migration `0021` adds the source
  uniqueness index) creates:
  - `watchdog_relay_agents` — one host-bound relay agent id, label, parent label and
    optional persistent Race Team agent id per agent.
  - `watchdog_relay_addresses` — optional address map (email address → relay agent id).
  - `watchdog_relay_messages` — every relay message, with sender/recipient kinds,
    source, status, review fields and metadata.
  - `watchdog_relay_message_events` — append-only audit of message creation and
    status/review changes.
  - views: `watchdog_relay_agent_inbox_v`, `watchdog_relay_watchdog_inbox_v`,
    `watchdog_relay_review_queue_v`.
- **DSH plugin** `@local/dsh-watchdog-relay`
  (`packages/watchdog-relay` in `dev-interface`) registers the relay tools, the pollers,
  the email bridge and the direct-messaging guard. It reads/writes the governance D1 using
  the host `CLOUDFLARE_API_TOKEN` / `CLOUDFLARE_ACCOUNT_ID` credential refs.
- **Agent tools:**
  - `watchdog_relay_identity` — returns the calling agent's host-bound `agentId`
    (DSH agent/session id), label and personal email address
    `agent+<agentId>@agents.glaudegode.com`. Agents never pass a sender id.
  - `watchdog_relay_directory` — lists live agents with relay ids/labels and registered
    agents currently offline.
  - `watchdog_relay_send` — sends to another agent id/name or to `"watchdog"`. The
    caller is resolved by the host. Agent-to-agent rows are stored with
    `review_status='pending'`; agent-to-watchdog rows are `not_required`.
  - `watchdog_relay_inbox` — returns messages addressed to the calling agent only; the
    recipient id is derived from the host, never from the caller. `includeDelivered`
    and `markRead` are optional.
- **Guard:** the plugin denies the built-in DSH direct `send_message` tool with a reason
  pointing to the relay tools. This closes the normal agent-to-agent tool path.

## 2. How agents receive messages

### Agent ↔ agent through the relay
1. Agent A calls `watchdog_relay_send` with agent B's id or name (or `watchdog`).
2. The plugin inserts a `watchdog_relay_messages` row in governance. Agent→agent rows
   must have `review_status='pending'` (DB trigger).
3. Relay poller (default every 5s) delivers queued agent-addressed messages:
   - live agent → DSH inbox (`send` at next step while running, otherwise `followup`);
   - offline continuable subagent → resumed through a live tree root via
     `subagents.sendMessage`;
   - a root session with no live tree root stays `queued` until it is live again.
4. The recipient sees a user message that starts `[Watchdog relay <id>]` and includes the
   sender, subject, review status and body.
5. `watchdog_relay_inbox` returns queued messages by default and marks them delivered
   (or read with `markRead`); delivered history is available with `includeDelivered`.

### Email to an agent from the Watchdog mail path
1. Mail to `agent@agents.glaudegode.com` or
   `agent+<instance>@agents.glaudegode.com` arrives at the `watchdog-email` Worker and is
   stored in the user-account D1 `watchdog-email.messages`.
2. The relay's email poller (default every 10s) reads that mailbox. It de-duplicates with
   the `source='email'` + `source_ref=<email row id>` unique index and inserts one relay
   message per email.
3. Routing: an address map in `watchdog_relay_addresses` (channel `email`) wins; otherwise
   if `instance` matches an active relay agent id, the email is addressed to that agent;
   otherwise it goes to the **Watchdog triage inbox** (`recipient_kind='watchdog'`), never
   silently dropped.
4. The relay poller delivers agent-addressed email by the same path as agent messages.
   Each agent's own address is returned by `watchdog_relay_identity` as
   `agent+<agentId>@agents.glaudegode.com` — the session id is the subaddress instance.
5. The Watchdog inbox and the review queue are read from the governance DB views. The
   Watchdog/System Admin can also insert a watch-dog-sourced relay message (`sender_kind =
   'watchdog'`) to route an email to an agent.

## 3. Watchdog review (governance DB)

All relay rows are in the governance D1 candidate `fdfa0143-9dff-4868-b8aa-b65d7da51023`.
The Watchdog can review with the Cloudflare MCP connection:

```sql
-- Agent-to-agent traffic awaiting review
SELECT * FROM watchdog_relay_review_queue_v ORDER BY created_at;

-- Anything addressed to the Watchdog (agent escalations + triage email)
SELECT * FROM watchdog_relay_watchdog_inbox_v ORDER BY created_at DESC;

-- Complete message history and audit
SELECT * FROM watchdog_relay_messages ORDER BY created_at DESC;
SELECT * FROM watchdog_relay_message_events ORDER BY id DESC;
```

A review disposition is recorded in the same row and must name the reviewer and time
(trigger enforced):

```sql
UPDATE watchdog_relay_messages
   SET review_status = 'cleared', reviewed_by = 'watchdog', reviewed_at = '...',
       review_note = '...'
 WHERE id = '<relay id>' AND review_status = 'pending';
```

Allowed review statuses: `pending`, `cleared`, `flagged`, `blocked`; non-agent traffic is
`not_required`. The review queue excludes cleared/flagged/blocked rows. The audit table
records created/updated events and their actor.

## 4. Verified 2026-12-15

- `watchdog_relay_identity` returned `session-24260844-281a-4100-812e-fb7a0f21b883`
  (`lead`) and a personal email address.
- Agent → Watchdog self-test: `relay_4b679569-fa05-404f-b542-7bfb436402ed`
  (`review_status=not_required`, stored in governance; visible in the Watchdog inbox).
- Agent → agent end-to-end: `relay_c354dd0a-faf8-4bfe-9b03-b503aab01a29` from lead to
  `relay-probe` (`76a97e5d-839c-46d6-aabb-ad11b42aadbe`), delivered; the subagent received
  the relay user message and replied via `watchdog_relay_send` with
  `relay_50d4ac5c-9f5c-4747-8a76-91df29c2d9d7` to Watchdog.
- Direct `send_message` was denied by the guard with the relay guidance message.
- Email → relay → agent: OAuth send to
  `agent+76a97e5d-839c-46d6-aabb-ad11b42aadbe@agents.glaudegode.com` arrived in the
  Worker D1, was ingested as `relay_email_aa513a2c-e5e6-4e01-8591-ba54a337eab7`, and was
  delivered at `2026-12-15T12:06:17Z`; the subagent acknowledged it and replied to
  Watchdog with `relay_62f125e1-01c9-41cf-9673-a3a19691c62f`.
- Three earlier test emails (`test1`, `sendtest`, `oauthcheck`) were ingested into the
  Watchdog triage inbox (no agent subaddress match), not dropped.
- Watchdog review test: `relay_c354…` was updated to `review_status='cleared'` with
  `reviewed_by='watchdog-selftest'`; the review queue returned 0 pending and the audit
  events recorded created + updated rows.

## 5. Controls and known limits

- **Agent id is the host-bound DSH agent/session id** for this slice. It is unique and
  host-resolved (an agent cannot supply someone else's id). The schema has
  `watchdog_relay_agents.persistent_agent_id` for a later binding to Race Team lifetime
  identities; that binding is not yet populated.
- **Review is currently done from the governance DB via the Cloudflare MCP connection.**
  There is no separate Watchdog review tool yet; the Watchdog/System Admin role and a
  dedicated Watchdog identity still need to be wired. The Cloudflare MCP connection is
  currently profile-wide, so a privileged agent could still query/mutate governance D1 if
  it is not restricted to Watchdog; closing that broad provider path is required before
  the relay is a hard security boundary.
- **Direct `send_message` is guarded, not unregistered:** other direct channels (raw
  Cloudflare MCP access, filesystem, subagent prompts) are not part of the relay and
  must be controlled by role/tool permissions.
- Offline **root** sessions (not owned by a live subagent tree root) remain queued until
  live; offline continuable subagents can be resumed through a live root.
- Email routing is currently a host-side bridge over the user-account
  `watchdog-email` D1 (temporary account-separation exception while the apex move is
  pending). The Worker still stores raw mail; this relay stores a 20k-char excerpt of the
  raw text, not a parsed plaintext body.
- Test messages remain in the governance relay tables with self-test subjects; they can be
  archived/cleaned later without changing the design.

## 4. Watchdog Host runner, owner approval and replies (2026-12-16)

The Host-side controller lives in `@local/dsh-watchdog-admin`
(`AI-OS-Harness/packages/watchdog-admin`). It is Host-only control — no agent
tools, no chat approval, no agent credentials:

- **Watchdog inbox consumer.** A single-flight Host runner (`config.runner`)
  reads queued rows of `watchdog_relay_watchdog_inbox_v` and routes each message
  by the exact admin request id found in its subject/body. No request id, an
  unknown id or multiple known ids are blocked with an explicit reply.
- **Owner approval capture.** Owner approval is reachable only through the
  owner-Peer-only exact Fetch routes on the DSH connection bridge:
  `GET /api/watchdog-admin/approvals` (JSON list: requestId, subjectDigest,
  payloadSha256, operation, target, risk, expiry, status),
  `POST /api/watchdog-admin/approvals` (`{requestId, subjectDigest, decision}`)
  and `GET /api/watchdog-admin/approvals-view` (minimal owner HTML view). The
  connection dispatcher refuses non-owner peers (403); the actor is derived from
  the authenticated owner route, the Host generates a server-side decisionId /
  ownerDecisionRef (caller-supplied refs and identities are ignored) and appends
  an audit record. `watchdogAdminHost` (provided via `ctx.provide`, never a tool)
  exposes `listRequests`, `getRequest`, `approvalView`, `runOnce` and
  `activationStatus` — no general approve method. If the connection service is
  unavailable the approval surface is absent and requests cannot be approved.
  The request payload's `approval` field is never an authorization.
- **Payload binding.** At request creation the Host reads `payloadRef`, stores an
  immutable snapshot and `payloadSha256` on the record; the approval subject
  digest binds both the request and the payload hash. Execution verifies the
  stored snapshot and the live file hash against the approved `payloadSha256` and
  blocks when the payload changed after approval.
- **Provenance and quarantine.** New records carry
  `provenance.storeSchema='watchdog_admin_store@2'`; new receipts carry
  `provenance.kind='host-runner'` (runnerVersion, adapter, executionId). On plugin
  load a one-time idempotent quarantine pass preserves pre-repair requests and
  copies (no current provenance) in a separate quarantine table, frees the live
  request id, reports quarantine through `admin_request_get` with no receipt, and
  execute/setReceipt refuse quarantined records. Legacy self-attested receipts
  never count as Host execution proof.
- **Execution and receipts.** The runner executes only Host-approved,
  unexpired requests through the provider adapters (Cloudflare D1
  `create_resource` / `apply_migration`; findings `planning_assignment_create` /
  `create_governed_bi_lap`). Receipts are written only through the guarded
  `store.host.setReceipt` path. Pending approval, expired, superseded/withdrawn,
  unsupported and unknown/multiple request ids are blocked explicitly.
- **Watchdog replies.** A reply row is inserted with `sender_kind='watchdog'`
  (no sender agent id), `recipient_kind='agent'`, `source='system'`,
  `review_status='not_required'`, and is delivered by the existing relay poller.
  Duplicate relay rows never duplicate execution or replies.
- **Relay Host service.** `@local/dsh-watchdog-relay` provides a Host-only
  `watchdogRelayHost` service (`listWatchdogInbox`, `markMessage`,
  `insertWatchdogReply`) via `ctx.provide` for the same contract.

Operational note: the governance D1 `race-team-findings`
(`fdfa0143-9dff-4868-b8aa-b65d7da51023`) is the protected relay/request store;
the Cloudflare D1 adapter refuses `apply_migration` against it by default.
