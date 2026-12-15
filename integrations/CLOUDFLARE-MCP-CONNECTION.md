# Cloudflare MCP connection (agent-facing, working)

**Set up:** 2026-12-15 (UTC)  
**Server:** Cloudflare's managed API MCP server — `https://mcp.cloudflare.com/mcp` (Code Mode; not a product-specific MCP server)  
**Status:** connected and verified in the DSH Web profile; Cloudflare MCP tools are live as
`mcp__cloudflare__*`. This is **not yet** the Watchdog Host executor/receipt seam — see §6.

## 1. What was connected

A configuration-only DSH bundle, `@local/dsh-cloudflare-mcp`, at
`/home/jason/dev-interface/packages/cloudflare-mcp`:

- inserts `@deepseek-ai/dsh-mcp-client` (`serverName: cloudflare`) with
  `transport: stdio`;
- runs `npx -y mcp-remote@0.18.3 https://mcp.cloudflare.com/mcp`
  (DSH's MCP client has no OAuth flow; `mcp-remote` bridges stdio ↔ Streamable HTTP and
  performs OAuth dynamic client registration + PKCE + token refresh);
- installed in the Web profile with `plugin_manager` → `application: applied`.

Installed tools (discovered from the server):
`mcp__cloudflare__search`, `mcp__cloudflare__execute`, `mcp__cloudflare__docs`,
`mcp__cloudflare__d1_studio`, `mcp__cloudflare__workers_diagram`,
`mcp__cloudflare__whoami`, `mcp__cloudflare__submit_feedback`.

## 2. Authentication and scopes

- OAuth consent completed by the owner in the browser; no Cloudflare API token is in the
  repo, profile, prompt or MCP entry.
- Requested scopes: `user:read`, `account:read`, `d1.read`, `d1.write`,
  `workers-scripts.read`, `workers-scripts.edit`, `workers-scripts.write`,
  `workers-observability.read`, `zone.read`, `offline_access`.
- Tokens are cached by `mcp-remote` on the Host at
  `~/.mcp-auth/mcp-remote-v1/` (mode 600) — **host-only**, not in the governance DB,
  repo or prompts. The token cache records `scope` including `d1.write` and
  `offline_access`.
- Authenticated identity: `jason@hetibank.com`
  (`user:ff86c6483efd48c1b2f190500df6c595`).

## 2b. No password or secret file — how sign-in works

- The connection was set up **without putting a Cloudflare API token, password or client
  secret in a project secret file, repository, profile, prompt or MCP entry**.
- The owner completed Cloudflare's browser OAuth consent. `mcp-remote` performed dynamic
  client registration + PKCE; the token exchange and refresh happen inside the host,
  and the token cache is written only to `~/.mcp-auth/mcp-remote-v1/` with mode 600.
- Tokens refresh automatically (`offline_access` + refresh token). A browser consent is
  needed again only if the refresh token is revoked or expires.
- The Cloudflare API token kept in the host credential store is **not** used by this
  MCP integration. The MCP path authenticates by OAuth.
- To re-authorize, run the same flow with the same scope string (a short-lived
  `mcp-remote` process can be started just for the consent, then the DSH MCP client reuses
  the cached token):

```bash
npx -y mcp-remote@0.18.3 https://mcp.cloudflare.com/mcp \
  --static-oauth-client-metadata '{"scope":"user:read account:read d1.read d1.write workers-scripts.read workers-scripts.edit workers-scripts.write workers-observability.read zone.read offline_access"}'
```

The owner only clicks consent; no password is handled in a file. The exact scope string
lives in `packages/cloudflare-mcp/cordis.patch.yml`, so a future scope change is a reviewed
change to that one file, not an ad-hoc manual step.

## 3. Accounts visible through the connection

| Account id | Name |
|---|---|
| `6ebd6fd405000633fd2129468f69c9da` | GlaudeGode (Governance) |
| `fe3f4dc811744c3285d4bcf2f7e5b753` | Jason@hetibank.com's Account |

D1 through the MCP connection in the governance account:
`race-team-findings` — `fdfa0143-9dff-4868-b8aa-b65d7da51023`.

## 4. Verified through the MCP connection (2026-12-15)

- `mcp__cloudflare__whoami` → `jason@hetibank.com` / `user:ff86c6483efd48c1b2f190500df6c595`.
- `mcp__cloudflare__execute` `GET /accounts` → both accounts above.
- `mcp__cloudflare__execute` `GET /accounts/{governance}/d1/database` → the governance D1
  (`fdfa0143…`).
- `mcp__cloudflare__d1_studio` read query →
  `rules = 416`, `unique_rule_ids = 416`, `documents = 14`, `incomplete_rules = 0`.
- **D1 write verified:** `mcp__cloudflare__execute` created
  `tmp-mcp-write-probe-20261215` (uuid `90771be4-347a-45b4-b9a7-dd07ad0c8978`) and deleted
  it (`deleted: true`) — D1 write is no longer refused on this connection.

This closes the D1 read/write failure that started the Cloudflare integration work; the
Cloudflare agent's diagnosis was right — the connection needed OAuth with D1 write, not a
new product.

## 5. How to use

In the Web profile, agents can call the `mcp__cloudflare__*` tools. Typical read path:

1. `mcp__cloudflare__search` — find an endpoint in the OpenAPI spec;
2. `mcp__cloudflare__execute` — call it with `cloudflare.request(...)`;
3. `mcp__cloudflare__d1_studio` — read-only SQL rows for display;
4. `mcp__cloudflare__docs` — Cloudflare documentation search.

The server description says a refused call names the scope/permission to grant.

## 6. Governance status — important

This is the **provider capability**, not the Watchdog Host executor:

- `mcp__cloudflare__execute` can mutate Cloudflare resources directly from an agent
  session. Today those calls do **not** produce
  `watchdog_admin_request@1` / `watchdog_admin_receipt@1` records and do not pass the
  Watchdog approval/scope/TTL/rollback/redaction gates.
- The OAuth token is **user-level** (`jason@hetibank.com`) and sees **both** accounts,
  not only the Glaude Gode governance account.
- The governance rules still require: host-only execution, account separation, no agent
  provider credentials, and a request+receipt for every privileged mutation. So the next
  step is to put this verified provider capability behind the Watchdog seam:
  - use the Watchdog request/receipt contract for privileged mutations;
  - scope the connection/account selection to the governance plane where possible;
  - record the OAuth token cache as a host-held credential resource and reference it by
    host path, never by value;
  - keep agent-side use to read-only research/planning until the executor and receipts
    exist.

Until that seam is in place, the correct description is: **Cloudflare MCP integration is
working and verified; Watchdog/System Administration enforcement is still pending.**
