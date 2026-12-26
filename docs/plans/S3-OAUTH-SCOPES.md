# S3.0 — Cloudflare OAuth scopes: does OAuth cover a Cloudflare OS deploy?

**Verdict: viable.** Every permission a Cloudflare OS deploy needs has a named Cloudflare OAuth
scope, so S3 is not blocked on scope coverage — it is blocked only on one authenticated call that
confirms those scope IDs against the account's own list.

Evidence gathered 2026-12-26 from Cloudflare's published docs and its published OAuth metadata.
Nothing here was tested by deploying.

## Why this looked blocked, and what unblocked it

The OAuth docs say scope names "correspond to Cloudflare API token permission names" and point at
`GET /oauth/scopes` as the source of truth. That endpoint is authenticated — an unauthenticated
call answers `400 Missing X-Auth-Key, X-Auth-Email or Authorization headers` — and the dashboard's
own discovery document (`dash.cloudflare.com/.well-known/openid-configuration`) advertises only
`offline_access`, `offline`, `openid`. So the dashboard's scope list is not public.

Cloudflare's MCP authorization server does publish one, in its discovery document:

```
https://mcp.cloudflare.com/.well-known/oauth-authorization-server
→ "scopes_supported": [ … 405 scope ids … ]
```

405 IDs covering every product area the dashboard exposes, including all of Workers, D1, KV, R2,
AI Gateway, zones, DNS and Access. This is Cloudflare's own scope vocabulary; it is the best
public list that exists, and it is what the table below is built from.

**Caveat, stated once and carried through:** the list is `mcp.cloudflare.com`'s, not
`dash.cloudflare.com`'s. They should be the same catalogue, but they are served by different
hosts and nothing in the docs promises they are identical. One authenticated `GET /oauth/scopes`
settles it — see "Still unverified" below.

## Every permission the deploy needs

"Doc URL" is one of the numbered sources at the end. `C` is the scope catalogue itself (where the
scope id is published), `P` the API token permission list, `W` the Workers roles-and-permissions
page, `G` this org's live OAuth connection record.

| What the deploy needs | OAuth scope to request | Offered? | Doc URL |
| --- | --- | --- | --- |
| Create the Workers a fresh install needs | `workers-scripts.admin` | Yes | C, W |
| Upload a new version of an existing Worker | `workers-scripts.write` (see finding 3) | Yes | C, W |
| Read a Worker's settings, bindings, triggers | `workers-scripts.read`, `workers-scripts.metadata_read` | Yes | C, G |
| Read Worker source code | `workers-scripts.content_read` | Yes — request only if you must | C |
| Routes and custom domains during deploy | `workers-routes.write`, `workers-routes.read` | Yes | C, W |
| D1 databases and migrations | `d1.write`, `d1.read`, `d1.metadata_read` | Yes | C, P, G |
| KV namespaces (blueprints, avatars) | `workers-kv-storage.write`, `.read`, `.metadata_read` | Yes | C, P, W |
| R2 buckets (blueprint content, feedback images) | `workers-r2.write`, `.read`, `.metadata_read`; `workers-r2-bucket-item.read`/`.write` for objects | Yes | C, P |
| AI Gateway (BYOK / billing mode) | `aig.read`, `aig.run`, `aig.write`, `aig.metadata_read` | Yes | C, P, G |
| Zone read | `zone.read` | Yes | C, G |
| Create a zone | `zone.write` | Yes | C, G |
| DNS records | `dns.read`, `dns.write`, `zone-dns-settings.read`/`.write` | Yes | C, G |
| Access applications and policies | `access-app.read`, `access-app.write`, `access-app.revoke`; add `access-policy.read`/`.write` and `access-group.read`/`.write` if the deploy writes policies | Yes | C, P |
| Observability, logs and metrics | `workers-observability.read` | Yes | C, G |
| Refresh token, so a connection survives past an hour | `offline_access` | Yes | C, P |
| Who the user is, which accounts they can see | `user:read`, `account:read` (or `user-details.read`, `account-settings.read`) | Yes | C, G |

Also worth requesting in the same grant, if the deploy provisions them: `queues.read`/`.write`,
`secrets-store.read`/`.write`, `vectorize.read`/`.write`, `workers-ci.read`/`.write`. Workers AI
has only `workers_ai.metadata_read` — the binding itself needs no scope.

## Not offered

| What the deploy might want | Offered? | Why |
| --- | --- | --- |
| Create or manage the OAuth client itself | **Not offered** | No `oauth-clients.*` scope exists. Clients are created with an API token holding **OAuth Clients Write** — a one-time admin act, outside any OAuth grant. (P, OC) |
| Create a Cloudflare account | **Not offered** | No account-creation scope. `account-settings.write` edits an existing account. (C) |
| Admin level on KV, D1 or R2 | **Not offered** | The only developer-platform `.admin` scope is `workers-scripts.admin`. Creating a KV namespace is documented as needing "Developer Platform **Admin** at a scope that includes KV" — stated in role language, with no matching scope id in the catalogue. (C, W) |

## Findings that shape S3

1. **Use the dot form, not wrangler's colon form.** Wrangler's own scope catalogue still carries
   `d1:write`, `workers_scripts:write`, `zone:read`. None of those appear in Cloudflare's published
   scope list; the equivalents there are `d1.write`, `workers-scripts.write`, `zone.read`. A few
   colon IDs do survive (`user:read`, `account:read`, `billing:read`), so this is not a clean
   generation boundary — copy IDs from the catalogue, never from memory or from wrangler.
2. **A fresh install needs the admin scope, not write.** Cloudflare documents "Create a new Worker"
   as needing **Admin** at the Workers product scope, and only `workers-scripts.admin` expresses
   that. A grant of `workers-scripts.write` alone will deploy updates to an existing Worker and
   fail on the first deploy into an empty account — which is exactly the S3 case.
3. **`workers-scripts.edit` and `workers-scripts.write` both exist and the difference is
   undocumented.** No Cloudflare page mentions either string. This org's live connection asks for
   read, edit *and* write; wrangler asks for write only. Request `workers-scripts.write`, and add
   `.edit` if a call is refused naming it.
4. **Binding a resource is not the same as provisioning it.** "To deploy a Worker that has bindings
   to resources like KV, R2, or D1, you need Editor access to the Worker. You do not need separate
   permissions on the bound resources to deploy the Worker." But creating the namespace, bucket or
   database is a separate act that does need the product scope. The grant has to include the write
   scopes even though the deploy call itself would not touch them.
5. **The grant cannot bootstrap itself, and an account admin can refuse it.** No scope creates OAuth
   clients, so the client is registered once by an account admin with an API token. After that, an
   account admin can turn off **Manage Account → Members → Settings → Public OAuth App access**,
   which blocks *new* authorizations for that account while leaving existing ones working. S3's
   "connect your Cloudflare account" flow needs an answer for that refusal, because no scope fixes it.
6. **The token is user-level.** It sees every account the user selects at consent — both of this
   org's accounts, in the recorded case — and dies when the user revokes it or leaves the account.
   Re-consent is a real state in the design, not an edge case.

Not a blocker: the "`wrangler login` does not currently support granular authorization" caveat
applies to Cloudflare's own client. A client we register sets its own scopes.

## Still unverified

- **`GET /oauth/scopes` was never called.** Everything above rests on the MCP discovery document.
  One authenticated call confirms the IDs, and returns each scope's `name`, `category` and
  underlying resource scopes — which would also settle `workers-scripts.edit` vs `.write` and
  whether an admin-level KV/D1/R2 scope exists that the MCP list omits.
- **No consent screen was exercised.** Whether Cloudflare accepts this scope string on a client we
  register, and how the consent screen groups 15+ scopes for a user, is untested.
- **No deploy was run against an OAuth access token.** Whether `wrangler deploy` (or the direct API
  calls it makes) succeeds with `workers-scripts.admin` on a fresh account is the next real test.

## Sources

- **C** — Cloudflare OAuth scope catalogue: <https://mcp.cloudflare.com/.well-known/oauth-authorization-server>
  (`scopes_supported`, 405 ids, fetched 2026-12-26)
- **P** — API token permissions: <https://developers.cloudflare.com/fundamentals/api/reference/permissions/>
- **W** — Workers roles and permissions: <https://developers.cloudflare.com/workers/authorization/>
- **OC** — Create your OAuth client: <https://developers.cloudflare.com/fundamentals/oauth/create-an-oauth-client/>
- **G** — this org's recorded live connection, `integrations/CLOUDFLARE-MCP-CONNECTION.md` in
  AI-OS-Governance, and `packages/gatekeeper-cloudflare/src/oauth.ts` + `src/resources.ts` here
- List OAuth scopes (authenticated source of truth):
  <https://developers.cloudflare.com/api/resources/iam/subresources/oauth_scopes/methods/list/>
- Authorizing an application (account administrator controls):
  <https://developers.cloudflare.com/fundamentals/oauth/authorizing-an-application/>
- Wrangler login: <https://developers.cloudflare.com/workers/wrangler/commands/general/#login>
