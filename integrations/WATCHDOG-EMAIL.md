# Watchdog / System Admin email — Cloudflare Email Routing plan

**Status:** captured 2026-12-15; **not configured yet** (owner decision + OAuth scope extension needed).  
**Source of the requirement:** owner direction + Cloudflare Email Routing / Email Service facts provided 2026-12-15.

## 1. What Cloudflare provides (and does not)

- **Inbound:** a zone Email Routing rule can route an address (for example
  `agent@<domain>`) to a **Worker** instead of a human mailbox. The Worker receives the raw
  message; no mailbox is needed.
- **Outbound:** a Worker `send_email` binding lets the agent reply as that address
  (threaded replies are supported for DMARC-valid mail).
- **Per-instance addressing:** subaddressing (`agent+instance@<domain>`) routes to
  different agent instances from one address — the Cloudflare Agents SDK's
  `createAddressBasedEmailResolver` pattern.
- **Not provided:** no IMAP/SMTP mailbox, no inbox UI, no storage of received mail. A
  persistent mailbox needs a real mail provider (Google Workspace, Microsoft 365,
  Fastmail) for that address. Cloudflare cannot register a new domain or create an address
  on a domain whose DNS is not in the account.

## 2. Current state (measured through the Cloudflare MCP integration, 2026-12-15)

| Zone | Zone id | Account | Status |
|---|---|---|---|
| glaudegode.com | `ae69a287e4889029b78347ea0179c7ee` | **Jason@hetibank.com's Account** `fe3f4dc811744c3285d4bcf2f7e5b753` | active (Pro Website) |
| hetibank.com | `26e7a431e55f59cdfc2b4275b0c569a3` | same | active (Free Website) |
| mlsplugin.pro | `7333602087faa489eadb97d7693e9b17` | same | active |
| platformeconomics.ai | `993420decde3c506e64f4d40c738200a` | same | active |

- No zone is in the **GlaudGode (Governance)** account (`6ebd6fd4…`) yet.
- Reading Email Routing settings (`GET /zones/{zone}/email/routing`) returned **403** on
  all four zones: the current OAuth connection lacks `zone-settings.read`. Email Routing
  and routing-rule changes additionally need `zone-settings.write`,
  `email-routing-rule.read/write` (and, for outbound sending, `email-sending.read/write`)
  in the OAuth scope list. The current connection does have Workers scripts
  read/edit/write and D1 read/write.

## 3. Decisions needed before configuring

1. **Address and domain** — a proposal: `agent@glaudegode.com` (governance brand) with
   `agent+<instance>@glaudegode.com` for instances. Alternatives: `agent@hetibank.com`,
   `watchdog@glaudegode.com`, or another local part. The examples given by Cloudflare were
   `agent@hetibank.com`, `support@`, `billing@`.
2. **Account / separation** — all zones are currently in the user account. To keep the
   governance-plane separation, either:
   - move the chosen zone (for example `glaudegode.com`) into the **GlaudGode
     (Governance)** account before enabling Email Routing/Worker (cleanest for governance
     data; DNS move needs owner approval), or
   - delegate a subdomain zone (for example `agents.glaudegode.com`) into the governance
     account and create the address there (clean, less disruptive), or
   - accept the mail Worker in the user account for now (conflicts with the documented
     governance/user account separation — not recommended).
3. **Worker behaviour** — what the inbound `email()` handler does: verify DMARC/From,
   drop or quarantine spoofed mail, dedupe, resolve the `+instance` subaddress, store the
   message as a governance record, and reply through `send_email`. Persistent inbox
   storage would require a mail provider.
4. **Re-authorization** — grant the extra Email Routing scopes through the same browser
   OAuth flow (no secret file), or use a host-held API token for the setup.

## 4. Proposed Cloudflare Resources (after decisions)

- Zone Email Routing enabled with the prompted SPF/DKIM/MX records.
- Routing rule: chosen local part → **Send to a Worker**.
- Worker (e.g. `watchdog-email`) with:
  - `email()` handler (raw message; DMARC checks; subaddress resolver; safe reply routing so
    attackers cannot inject into arbitrary agent instances);
  - `send_email` binding for outbound replies.
- Governance record of the address, Worker name, zone id, routing rule id, bindings,
  OAuth scopes and creation/verification receipts.

## 5. Next action

Owner chooses the address/domain and account arrangement; then extend OAuth scopes,
inspect Email Routing state, enable routing, deploy the Worker and add the `send_email`
binding, and verify with an inbound test message.
