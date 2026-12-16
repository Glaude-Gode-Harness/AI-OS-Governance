# Cloudflare templates — research gate and vertical-pack assembly line

**Status:** research captured and **catalog + MCP implemented and verified** 2026-12-15. Owner direction: use Cloudflare's
official templates in onboarding/planning so a researcher finds the template, a planner
installs/configures the Worker and produces the plan, and the user works with the vertical's
coding agent (niche worker) to build the site and plan together.

**Source:** [`cloudflare/templates`](https://github.com/cloudflare/templates) — official
Cloudflare Workers starter templates. Root license is MIT; individual templates may carry
their own license (for example `internal-sites-template` and
`workers-for-platforms-template` are Apache-2.0) — check per template.

## 0. Implemented: searchable catalog and MCP server

- **Source fork:** `Glaude-Gode-Harness/app-builders` (fork of `cloudflare/templates`), seeded at
  commit `9674298a122ac464f8d4d8d2b38c3491d6b35d18` on 2026-12-15.
- **Catalog database:** governance D1 `race-team-findings`
  (`fdfa0143-9dff-4868-b8aa-b65d7da51023`), migration `0022_app_builders_catalog.sql`:
  - `appbuilder_templates` — **41 templates** (29 maintained, 12 unmaintained), with
    README, maintained note, stack, capabilities, bindings, prerequisites, tests, scripts,
    hashes and source URLs.
  - `appbuilder_instructions` — **11 sections** extracted from the repo `AGENTS.md`
    (`Quick Reference`, `Common Issues and Fixes`, `Overview`, `Getting Started`,
    `Testing Patterns`, `Code Review Patterns`, `Pushing Changes to PRs`,
    `Workflow for Reviewing Template PRs`, `Template Compliance Summary`, `Debugging
    Tips`) plus the governance research-first instruction.
  - `appbuilder_documents` — full `agents-md` and `readme-md` documents.
  - `appbuilder_workflows` — **3 workflows**: `research.cloudflare-template-selection@1`,
    `review.template-pr@1`, `author.template@1`.
  - `appbuilder_catalog_meta` — source repo, commit, counts, fetch time.
- **MCP server:** `app-builders-mcp` Worker deployed in the Glaude Gode account at
  `https://app-builders-mcp.glaudegode.workers.dev` (read-only, no writes):
  - `appbuilder_catalog_overview`
  - `appbuilder_template_search`
  - `appbuilder_template_get`
  - `appbuilder_instruction_search` / `appbuilder_instruction_get`
  - `appbuilder_workflow_list` / `appbuilder_workflow_get`
  - `appbuilder_document_get`
- **DSH connection:** `@local/dsh-app-builders-mcp` installed; agents get
  `mcp__app_builders__*` tools. Verified: overview returned 41 templates / 29 maintained /
  12 unmaintained; "email sending" search returned `email-sending-template` with
  `ASSETS` + `EMAIL` bindings and its test posture; workflow get returned the research
  gate.
- **Refresh flow:** clone/update the fork, run (`scripts/seed-app-builders.mjs`):
  `CLOUDFLARE_API_TOKEN=... CLOUDFLARE_ACCOUNT_ID=... node scripts/seed-app-builders.mjs --source <checkout>`.
  Writes are host-only; the MCP server exposes SELECT-only tools.
- **Hygiene:** the catalog records `maintenance_status` and `research_status='seed'`; a
  template is not research-approved until a finding/manifest records the decision.

## 1. Template findings (evidence-backed)

| Template | Maintenance | What it actually is | Use / avoid |
| --- | --- | --- | --- |
| [`email-routing-template`](https://github.com/cloudflare/templates/blob/main/email-routing-template/README.md) | current | Fail-closed allowlist forwarder to one verified destination; `wrangler` top-level `addresses` creates the routing rules; static setup page | **Adapt** for simple forwarding. It is not a per-agent inbox; the governance relay stays in D1. |
| [`email-sending-template`](https://github.com/cloudflare/templates/blob/main/email-sending-template/README.md) | current | Authenticated `POST /send` with fixed from/to, bearer token via Hono; never accepts addresses from request; Playwright auth tests | **Adopt** as the pattern for forms/login test-email Workers. |
| [`chanfana-openapi-template`](https://github.com/cloudflare/templates/blob/main/chanfana-openapi-template/README.md) | current | Hono + Chanfana Worker with OpenAPI 3.1 auto-generation/validation, D1 examples, Vitest, `npm run schema` | **Adopt** for API-first verticals; API docs become a generated artifact. |
| [`agent-visibility-template`](https://github.com/cloudflare/templates/blob/main/agent-visibility-template/README.md) | current | One enriched content store projected to `llms.txt`, `llms-full.txt`, `index.json`, per-page Markdown, JSON-LD, robots/Content-Signal, optional Web Bot Auth | **Adopt** as the first AI-search/visibility vertical. |
| [`internal-sites-template`](https://github.com/cloudflare/templates/blob/main/internal-sites-template/README.md) | current | Multi-tenant site platform on Workers for Platforms: dispatch namespace per site, D1 metadata/history, subdomain routing, Cloudflare Access | **Evaluate/adapt** as the vertical-site deployment plane; requires Workers for Platforms. |
| [`saas-admin-template`](https://github.com/cloudflare/templates/blob/main/saas-admin-template/README.md) | **unmaintained** | Astro + Shadcn admin with customers/subscriptions, API token auth, D1 | Do not use as a new foundation without explicit owner risk acceptance. |
| [`workers-for-platforms-template`](https://github.com/cloudflare/templates/blob/main/workers-for-platforms-template/README.md) | **unmaintained** | Old website-builder multi-tenant platform | Superseded by `internal-sites-template`. |
| [`commerce-llms-txt-template`](https://github.com/cloudflare/templates/blob/main/commerce-llms-txt-template/README.md) | **unmaintained** | Product-catalog `llms.txt` with Workers AI enrichment | Superseded by `agent-visibility-template` for new work. |
| [`ai-brand-visibility-template`](https://github.com/cloudflare/templates/blob/main/ai-brand-visibility-template/README.md) | **unmaintained** | Brand-mention monitoring across models and prompts | Reference only; not a foundation. |
| [`agent-commerce-analytics-template`](https://github.com/cloudflare/templates/blob/main/agent-commerce-analytics-template/README.md) | **unmaintained** | Agent-commerce analytics dashboard demo | Reference only; not a foundation. |

### Repository mechanics

- Root README: *"comprehensive Playwright-based E2E test suite that validates all templates to
  ensure they work correctly."* Local mode starts dev servers dynamically; live mode is
  selected with `PLAYWRIGHT_USE_LIVE=true`.
- [`playwright-tests/template-coverage.spec.ts`](https://github.com/cloudflare/templates/blob/main/playwright-tests/template-coverage.spec.ts)
  fails when a dev-enabled `*-template` has no E2E spec.
- The central per-template specs are often thin smoke tests. For example
  [`email-routing-template.spec.ts`](https://github.com/cloudflare/templates/blob/main/playwright-tests/email-routing-template.spec.ts)
  only checks the setup page heading/alert; forwarding behavior belongs in the template's
  own tests.
- [`templates.json`](https://github.com/cloudflare/templates/blob/main/templates.json) is a
  hash manifest (40 template names → `package_json_hash`); it is not a capability catalog.
  Read each README for what the template does and whether it is maintained.
- The repository's `AGENTS.md` sets review expectations (README dashboard markers, at least
  five template-owned tests, `wrangler.json`/`jsonc`, package metadata, Playwright spec for
  dev-enabled templates). Treat it as the template-authoring quality bar.

Recorded findings: `cf-templates-discovery`, `cf-email-routing-template`,
`cf-email-sending-template`, `cf-chanfana-openapi-template`,
`cf-template-maintenance-check`, `cf-agent-visibility-template`,
`cf-internal-sites-template`, `cf-playwright-template-suite` (system
`cloudflare-templates`, all with source evidence).

## 2. Vertical-pack assembly line

### Gate 0 — Onboarding
Owner/customer answers establish the vertical, the offer, the existing content/assets and
the constraints. The onboarding gate stays as is; its answers become inputs to research.

### Gate 1 — Researcher finds the template
The researcher:
1. Checks `cloudflare/templates` (directory list, `templates.json`, README, maintenance note,
   license, bindings, setup steps, tests).
2. Produces a **template manifest**: template id, maintenance status, what it does, required
   Cloudflare resources/entitlements, required secrets/vars, test posture, reuse decision.
3. Records the finding (`cloudflare-templates` system) and recommends one template or a
   composition. Unmaintained templates are rejected unless the owner explicitly accepts the
   risk.
4. Also checks the maintained replacements before recommending: `internal-sites-template`
   for multi-site; `agent-visibility-template` for AEO; `chanfana-openapi-template` for API
   docs; `email-sending-template` for transactional test mail.

### Gate 2 — Planner installs/configure the Worker and writes the plan
The planner (host/System Admin) works in a Pit/staging scope:
1. Installs the chosen Worker template in the vertical's own project/resource scope. No
   production deployment without the owner's approval.
2. Configures bindings/vars from the manifest; secrets resolve through host credential refs,
   never project files or prompts.
3. Runs the template's own tests (`pnpm test`, `pnpm run check`) and the relevant Playwright
   spec; records commands and results.
4. Writes the vertical pack plan: site content model, pages/routes, agent roles, runbook,
   gates, fallback, and what the user/niche worker will build.

### Gate 3 — User + coding agent (niche worker) builds the plan/site
The user enters the vertical's coding-agent session (the niche worker). It has the plan,
template manifest, references and the installed staging Worker. Together they build the
site and refine the plan; the worker can run previews, tests and site content updates.
Production deploys and irreversible external effects stay behind owner/Watchdog approval.

### Agent army
Each vertical pack is a small team sharing the same governance:
- **Researcher** — finds and validates the template; no deployment authority.
- **Planner** — installs/configures in staging; writes plan and runbook.
- **Niche worker** — user-facing coding agent; builds the vertical from the plan.
- **Watchdog/System Admin** — deployment, credentials, review, relay oversight.

Agent communication goes through the Watchdog relay; agent IDs and review queue are in
governance. The relay already supports this: `watchdog_relay_identity`,
`watchdog_relay_send`, `watchdog_relay_inbox`.

## 3. Start order

1. **First vertical:** `agent-visibility-template` (AEO / `llms.txt`). It is maintained,
   directly understandable to a customer, and turns onboarding content into agent-readable
   surfaces.
2. **API-first verticals:** `chanfana-openapi-template` so `openapi.json` is generated.
3. **Form/login email verticals:** `email-sending-template` fixed-recipient authenticated
   pattern.
4. **Multi-site platform:** evaluate `internal-sites-template` once Workers for Platforms
   entitlement and Cloudflare Access are confirmed; do not start from the unmaintained
   website-builder template.

## 4. Guardrails

- The researcher reports **maintenance status first**; featured does not mean maintained.
- `templates.json` is a hash manifest, not evidence of features or health.
- The central Playwright suite is UI/flow evidence; each vertical also needs its own
  behavior tests (Vitest/Playwright) for email routing, API validation and D1 changes.
- Secrets never appear in project files; host credential refs only.
- Worker installation and `wrangler` routing changes are external effects and need the
  owner's/Watchdog's approval; staging/Pit first.
- A template is a resource, not a plan: the planner must still produce the vertical pack
  plan, roles, runbook and gates.

## 5. First proposal

Run the researcher/planner flow for one vertical, `agent-visibility`, with
`agent-visibility-template`:
- researcher: template manifest + finding (already captured in `cf-agent-visibility-template`);
- planner: install in a staging/Pit scope, configure `SITE_NAME`/`SITE_DESCRIPTION`, KV and
  Workers AI bindings, run tests, write the vertical pack plan;
- user: enter the niche worker to build the content store and site plan.
This is the smallest end-to-end proof of the army concept without starting with a
multi-tenant platform.
