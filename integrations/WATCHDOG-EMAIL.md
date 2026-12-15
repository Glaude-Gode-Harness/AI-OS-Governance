# Watchdog / System Admin email — Cloudflare Email Routing plan

**Status (2026-12-15):** **inbound and outbound verified** for `agent@agents.glaudegode.com` (Email Routing subdomain + Worker `watchdog-email` + D1 `watchdog-email`; Email Sending works via the Cloudflare MCP OAuth connection and via the host `CLOUDFLARE_SENDING_TOKEN` credential ref). Temporary separation exception: Worker/D1 are in the user account while `glaudegode.com` remains there; apex Google Workspace MX is untouched.  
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

## 2b. Owner decision (2026-12-15) and the blocker found

**Owner choice:** move the apex `glaudegode.com` into the **GlaudGode (Governance)**
account and use **`agent@glaudegode.com`** (subaddressing `agent+<instance>@glaudegode.com`).

Verified facts that block an immediate move:

- `glaudegode.com` is **registered with Cloudflare, Inc.** (RDAP: registrar IANA 1910,
  created `2026-12-07T15:12:25Z`, status `client transfer prohibited`,
  `delegationSigned: false`). It is a Cloudflare Registrar domain, not an external
  registration.
- Cloudflare's inter-account Registrar move is a **manual dashboard workflow**, not an
  API: add the domain as a website to the gaining account and select a plan, turn DNSSEC
  off (already off), submit the move under **Manage Domain → Configuration**, then the
  gaining account approves **within 5 days**. The domain must have been registered more
  than 10 days — `glaudegode.com` becomes eligible at **2026-12-17T15:12Z**.
- The move loses the zone's configuration and settings (DNS records, rules, certificates);
  Cloudflare recommends exporting DNS records and re-importing, and reissuing
  certificates. The current zone is on a Pro Website plan and is active.
- The current Cloudflare MCP OAuth connection lacks the email scopes
  (`zone-settings.read/write`, `email-routing-rule.read/write`,
  `email-sending.read/write`, `dns.read/write`, and `zone.write` for zone changes).
  Email Routing settings returned 403 (`zone-settings.read`) on all zones.

No DNS, Email Routing or Worker email change has been made yet.

## 2c. Attempted subdomain route and the second blocker

After the owner selected the governance subdomain zone path (`agent@agents.glaudegode.com`),
the Cloudflare API was asked to create the zone in the GlaudGode (Governance) account:

```
POST /zones { name: "agents.glaudegode.com", account: 6ebd6fd4…, type: "full" }
→ HTTP 400, code 1116: "Please ensure you are providing the root domain and not any
  subdomains (e.g., example.com, not subdomain.example.com)"
```

Cloudflare zones are root domains only; subdomain support is an Enterprise feature. So the
"delegate a subdomain zone into the governance account" plan is not available here. No zone
was created and no DNS/Email Routing/Worker change has been made.

The Cloudflare MCP OAuth connection was re-authorized with the additional scopes
(`zone.write`, `dns.read/write`, `zone-settings.read/write`,
`email-routing-rule.read/write`, `email-sending.read/write`) and reloaded successfully.
No password/secret file is involved.

Remaining feasible paths:

1. **Wait for the apex Cloudflare Registrar move** (original owner choice): `glaudegode.com`
   is a Cloudflare Registrar domain created 2026-12-07; the inter-account move cannot be
   requested before **2026-12-17T15:12Z**, is a manual dashboard flow with gaining-account
   approval, and loses the zone's configuration/settings. Then `agent@glaudegode.com` lives
   in the Glaude Gode account.
2. **Set up `agent@glaudegode.com` on the apex zone in the current (user) account now**:
   Email Routing + Worker would be in `Jason@hetibank.com's Account`; documented temporary
   separation exception until the zone is moved.
3. **Use/register another root domain in the Glaude Gode account** (owner decision).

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


## 6. Implementation state (2026-12-15)

### Address
- **`agent@agents.glaudegode.com`**; subaddressing **`agent+<instance>@agents.glaudegode.com`**.
- `agent@glaudegode.com` (apex) is **not** configured: the apex has Google Workspace MX
  (`aspmx.l.google.com` etc.) and Google SPF. Enabling apex Email Routing would require
  replacing those records; that was not done.

### Inbound (live)
- Cloudflare Email Routing is enabled on the `glaudegode.com` zone; the **subdomain**
  `agents.glaudegode.com` is enabled (`POST /zones/{zone}/email/routing/dns` with
  `{"name":"agents.glaudegode.com"}`), id `82f9c2d42183400a9b24e027529e8cee`, status
  `ready`; `support_subaddress = true`.
- Routing rule `e0aa7bbb3c1047eeb020f570fc772544` — literal to
  `agent@agents.glaudegode.com` → action `worker: watchdog-email`, enabled.
  The catch-all rule remains disabled/drop.
- Worker **`watchdog-email`** deployed in `Jason@hetibank.com's Account` (tag
  `2814b843b0314772b89115e4c67ecfbe`, handlers `["email"]`), with bindings:
  - `DB` → D1 **`watchdog-email`** `863de5d0-50b8-402f-a873-1e1066b63d54` (table `messages`);
  - `EMAIL` → `send_email` binding.
- Worker validates `Authentication-Results` for `dmarc=pass` or `spf=pass`, rejects other
  recipients, resolves `+instance`, and stores message metadata + first 64 KiB of raw text
  in D1.
- The `glaudegode.com` **zone itself is active**. What reports `misconfigured` is
  **Email Routing's own settings status** for the zone, because of the existing apex
  Google Workspace MX/SPF (`mx.foreign` / `spf.foreign`). The subdomain `agents.glaudegode.com`
  is `ready`. Apex records were not changed.

### Outbound (pending)
- Sending subdomain `agents.glaudegode.com` was created/onboarded; DNS status `ready`
  (MX on `cf-bounce.agents…`, SPF, DKIM `cf-bounce`, DMARC `p=reject`).
- The account has `email.sending.enabled = true` (checked by the verification pass), so
  this is **not a plan/entitlement gap**. A test send via
  `POST /accounts/{account}/email/sending/send` still returned HTTP 403 `10203
  email.sending.error.email.sending_disabled`: Email Sending has not been switched on for
  the zone/sending subdomain (or the subdomain is not yet verified). Enable Email Sending
  in the dashboard (Compute & AI → Email Service → Email Sending) and re-check the sending
  subdomain DNS status; the Worker's `send_email` binding is already in place.
- The Worker has the email gateway only; no automatic reply path is exposed yet.

### Inbound verification (passed 2026-12-15)
- Test message received and stored: row `39342bb6-f61d-4078-baa9-7cca31d6fc80`,
  message-id `<CAMYL4oX85qSSisdgRq62qWmm=aHj_3b8TdfcXNcPGC6aiA=bKg@mail.gmail.com>`,
  instance **`test1`**, from `jason@proximitycapital.us`, to
  `agent+test1@agents.glaudegode.com`, subject `Test`, **dmarc=pass, spf=pass**,
  `raw_size=9039`, `received_at=2026-12-15T11:42:53.107Z`.
- This exercises the full path: Gmail → Cloudflare Email Routing subdomain → routing rule
  → Worker `watchdog-email` → D1 `messages`, including the `+test1` subaddress.
- Confirmed with the expanded-scope MCP connection: rule `e0aa7bbb…` enabled and targeting
  `watchdog-email`, `support_subaddress=true`, subdomain `agents.glaudegode.com` `ready`,
  sending subdomain enabled (`82f9c2d4…`).
