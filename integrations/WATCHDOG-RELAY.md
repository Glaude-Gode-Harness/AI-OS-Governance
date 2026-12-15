# Watchdog relay — per-agent inbox and messaging boundary

**Status:** requirement captured 2026-12-15; design proposed, **not implemented**.  
**Owner requirement:** each agent has its own ID; all communication routes through a Watchdog relay; agents can no longer communicate directly with each other.

## 1. Current state (verified)

- **Persistent agent identities exist in the old findings DB** (`race-team-findings`
  `db45ec95…`, user account): 7 agents — `agent-lead-01`, `agent-planner-01`,
  `agent-researcher-01`, `agent-reviewer-01`, `agent-worker-01`, `agent-coach-01`,
  `agent-supervisor-01` — plus 2 company-board messages.
- The **new governance D1** (`fdfa0143…`) currently has 0 agents and 0 messages.
- The `messages` table is a **company board**, not an inbox: channel + scope
  (`public/role/panel/private`), an `author_agent_id` supplied by the caller, and no
  recipient, delivery state or read receipt. `post_company_message` trusts the caller's
  `authorAgentId`; it is not an authenticated per-agent relay.
- DSH agents are identified by their session id (`exec.agent.id` = SessionId). DSH also
  provides direct agent-to-agent messaging (`send_message` / agent inbox). That is a
  **direct path** that must be disabled or encapsulated for relay-controlled agents.
- **Inbound email:** the `watchdog-email` Worker stores messages in D1
  (`watchdog-email.messages`) keyed by raw `instance` from
  `agent+<instance>@agents.glaudegode.com`. There is no agent identity validation, no
  recipient inbox and no delivery to a running agent. Today only the
  Watchdog/System Admin session can read the rows through the Cloudflare MCP connection
  (and the test rows `test1`, `sendtest`, `oauthcheck` are in that table).

So the honest answer to "how do agents receive messages from the watchdog when they come
in" is: **they do not yet**. The message sits in the Watchdog's mailbox D1; no agent
inbox exists.

## 2. Proposed model

### Identity
- Use the persistent Race Team agent ID (`agents.id`, e.g. `agent-researcher-01`) as the
  agent's mailbox ID. The Watchdog **host** binds a DSH session (`SessionId`) to the agent ID
  at registration; relay tools derive the sender from that host binding, never from a
  caller-supplied field. This is what prevents spoofing and stops agents from addressing
  each other freely.
- If the owner prefers the DSH session id itself as the agent ID, the binding table is
  unnecessary, but the ID is a stint rather than a lifetime identity.

### Addresses
- `watchdog_agent_addresses` (or equivalent): `agent_id`, `email_instance` (unique),
  `status`, timestamps. `agent+<instance>@agents.glaudegode.com` maps to one agent ID;
  unknown instance → Watchdog triage (never a silent drop or guess).
- Default `agent@agents.glaudegode.com` (no +instance) maps to the Watchdog/System Admin
  triage inbox unless an owner decision says otherwise.

### Relay records
- `watchdog_relay_messages`: message id, thread id, sender kind (`agent` | `watchdog` |
  `external`), sender agent id, recipient kind (`agent` | `watchdog`), recipient agent id,
  source (`session` | `email` | `owner`), source ref (e.g. email message-id), subject/body
  or content ref, status (`queued` | `delivered` | `read` | `blocked` | `dropped`),
  timestamps, metadata. Secrets never in a row.
- Constraints/triggers enforce the boundary: **no agent→agent rows**. Agents may send only
  to the Watchdog; the Watchdog is the only sender to an agent. All rows are auditable.

### Flow for inbound email
1. `watchdog-email` Worker receives mail and writes it (source `email`).
2. The Watchdog ingests the Worker mailbox, resolves `+instance` through the address map,
   and creates a relay message to the agent (or to Watchdog triage when unresolved).
3. Delivery: the Watchdog either **pushes** the message into the live agent's DSH inbox
   (by host binding to session) or the agent **pulls** its own inbox through the relay
   tool. If the agent is offline, the message stays `queued` until it resumes.
4. Agent reads only messages addressed to its own ID; read receipts recorded. Agent
   replies go to the Watchdog, not to another agent.

### Isolation / enforcement
- Agents have no direct agent-to-agent send tool for relay-controlled roles. The DSH
  `send_message` path and the company-board bypass are disabled for those agents or routed
  through the relay.
- Relay tools: agent → `relay_send` (watchdog only), `relay_inbox` (own ID only),
  `relay_identity`. Watchdog-only route/send tools are host-bound/allowlisted.
- The relay is the only communication surface; every delivery has a record and receipt.

## 3. Open decisions

1. **Agent ID basis:** persistent `agents.id` (recommended; lifetime identity, host binds
   session) vs DSH session id (simpler; stint-scoped).
2. **Agent-to-agent policy:** strictly Watchdog ↔ agent only (recommended for "cannot
   communicate together anymore"), or relay-mediated agent→agent with relay filtering.
3. **Delivery mode:** push into live agent sessions + durable queue (recommended), pull-only
   inbox, or owner-facing only.
4. **Email ingress:** Watchdog host polling the `watchdog-email` D1 over the Cloudflare MCP
   path vs moving the Worker to the governance account and posting to a relay endpoint.
5. Whether to retire the company-board `messages` path or keep it as announcements only.
