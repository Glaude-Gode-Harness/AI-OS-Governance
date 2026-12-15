# Cloudflare OS — evaluation and boundary

**Status:** research captured 2026-12-15; **no deployment or fork integration performed** by this session.  
**Source:** [cloudflare/cloudflare-os](https://github.com/cloudflare/cloudflare-os) (Apache-2.0;
open-sourced as an agent workspace; ~12k stars at capture). Owner fork:
[glaudeGode/GlaudeGodeCodeLab](https://github.com/glaudeGode/GlaudeGodeCodeLab).

## What it is

Cloudflare OS is a company AI productivity workspace built on Cloudflare Workers, Durable
Objects, Dynamic Workers and Facets. Its three core pieces are:

1. **Agent chat** with company context and systems.
2. **Gadgets** — private, sandboxed per-user app instances (AI-built and modifiable).
3. **Gatekeepers** — capability-based per-service workers between agents/gadgets and external
   services.

It also has **Blueprints** (whole-application templates users can instantiate as gadgets),
**Cap'n Web RPC** (client/server API and agent-friendly API for every gadget), real-time
multiplayer, and sandboxing with capability-based access.

## Why it matters here

- **Gatekeepers are the reference pattern for our missing Watchdog/provider boundary.**
  They provide narrow scoped access, OAuth, action logging, human approval, and simulated
  outcomes so agents can continue while approvals are queued. Our Cloudflare MCP is currently
  profile-wide and ambient; the relay's review boundary needs exactly this pattern.
- **Blueprints/gadgets map directly to the vertical-pack/niche-worker vision.** A Worker
  template is code to deploy; a Cloudflare OS blueprint is a whole application each user can
  instantiate privately and then modify with an agent.
- **It is not a drop-in replacement for DSH or governance.** Cloudflare OS has its own agent
  runtime (Pi/Code Mode), UI, and storage conventions. It is early-access ("many rough edges"),
  and the project says it is not seeking outside contributions.

## Recommended boundary

- Keep **DSH + governance DB** as the harness and system of record for research, planning,
  roles, runs, review, findings and the Watchdog relay.
- Keep the **app-builders catalog** as the template research source (41 templates, AGENTS.md
  instructions/workflows; MCP server `app-builders-mcp`).
- Evaluate Cloudflare OS as the **user-facing workspace/app runtime** for blueprints/gadgets
  and agent collaboration, or borrow Gatekeeper patterns for the Watchdog/provider boundary.
- Run a bounded local evaluation (`pnpm run-local`) before any production deployment;
  no owner fork modification/deployment has been made yet.

## Recorded findings

`cf-os-overview`, `cf-os-gatekeepers`, `cf-os-blueprints` (system `cloudflare-os`), with
source quotes in the findings DB. No integration decision is accepted yet.
