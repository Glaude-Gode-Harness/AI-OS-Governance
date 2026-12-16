# BI read API / MCP — minimal deployable surface proposal

Status: implemented in `workers/findings/src/bi-read.mjs` (HTTP `/api/bi/read/*` + 8 MCP tools) with `BI_READ_PRINCIPAL` scoping; owner deploy + principal provisioning pending (no live deploy). Original proposal below. Owner approval required before the Worker
deploy and before any principal/API-key provisioning. Based on
`/home/jason/.dsh/storages/bi-20261216/BI-SCHEMA-DESIGN.md` §3 and the live setup:
one deployed findings Worker (`race-team-findings`, `FINDINGS_DB`) already serves REST +
MCP with bearer auth and `x-host-token` writes, and is gaining the `BI_DB` binding for
W7 ingestion.

## Minimal surface (reuse the existing findings Worker)

No new Worker, service or database. Add BI read routes to the same Worker, guarded by the
existing bearer auth, and register the same eight tools on the existing `/mcp` server
(the MCP tools `bi_search`, `bi_get_claim`, `bi_get_vertical`, `bi_list_rules`,
`bi_get_template`, `bi_get_product`, `bi_get_weight_profile`, `bi_get_boost_state`).

HTTP (all read-only, `GET`):
- `/api/bi/read/search?q=&verticalId=&productId=&status=&limit=<=50`
- `/api/bi/read/claim?id=`
- `/api/bi/read/vertical?slug=|id=`
- `/api/bi/read/rules?verticalId=&status=`
- `/api/bi/read/template?templateId=`
- `/api/bi/read/product?slug=|id=`
- `/api/bi/read/weight-profile?profileId=|slug=`
- `/api/bi/read/boost-state?accountId=|installationId=&productId=`

All execute parameterised SQL in `env.BI_DB` only; no cross-DB query at read time (the
template snapshot in `appbuilder_template_links.snapshot_json` is the link, no
`FINDINGS_DB` read). `bi_get_boost_state` returns current offer/trial state only; no
write path.

## Principal scoping (fail closed)

- Every read requires an authenticated principal mapped to BI `principals` (new rows) /
  `roles` / `role_permissions`, with the `bi.read` permission for at least the requested
  scope (`global` reads global + authorised verticals/products/profiles; a vertical/
  product/profile scope is filtered **in SQL** and an edge never expands the caller's
  scope).
- Minimal provisioning: one service principal per consumer (e.g. `bi-chat-agent`) stored
  in `principals`, with role `bi.reader` (`bi.read` scoped to the allowed vertical ids /
  product ids / profiles). Bearer tokens remain the existing `FINDINGS_TOKEN` model until
  the owner approves per-principal API keys; until then a single `bi.read` principal is
  bound to the existing bearer and scope filtering still applies.
- `bi.read` cannot read admin-only `principal*`/role/weight-edit tables and cannot write.
  Unknown principal, missing `bi.read`, expired/revoked principal → 403 fail closed.

## Response contract (fail closed)

Every response carries `schema_version` (e.g. `bi.read@1`), `scope`, `as_of`,
`citations`, `unknowns`, `status`. No row / unverified / expired / out-of-scope →
explicit `unknown` with a reason (never inferred, never LLM fallback). `bi_list_rules`
caps at 20 and never fabricates. `bi_get_claim` returns evidence quotes with
`quote_sha256`, locator, document URL and `evidence_status`; graph neighbours only where
the caller's scope allows.

## Rollout

1. Owner approves the Worker deploy (BI_DB binding + the `/api/bi/read/*` routes and MCP
   tools) and the initial `bi.reader` principal/scope rows.
2. Deploy via the existing approved Worker deploy path; verify with read-only smoke calls
   and the unknown/forbidden cases.
3. Add per-principal keys only after the owner approves credential provisioning.

Cost/risk: additive routes in the existing Worker, no new service; read-only; deploy
requires owner approval. Tests would run the eight read paths against the real BI schema
in SQLite with scope-filter fixtures.
