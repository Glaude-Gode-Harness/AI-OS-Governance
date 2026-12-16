# PM Rewards + Knowledge-Graph Continuity — Research

**Status:** research delivered for lead review; design only (no code or live data changed).  
**Author:** `rewards-researcher` (shared task `task-2`)  
**Date / evidence window:** 2026-12-16, live reads at 22:35–22:41Z.  
**Read-only sources:** `platform-economics-bi` D1 `fe7ea3c5-6723-4be8-892a-3842ba508422` and `race-team-findings` D1 `fdfa0143-9dff-4868-b8aa-b65d7da51023` (account `6ebd6fd405000633fd2129468f69c9da`) via read-only Cloudflare MCP `d1_studio`; repository files in `/home/jason/src/AI-OS-Governance`.  
**Artifacts:**
- `docs/research/pm-rewards-kg/PM-REWARDS-KG-RESEARCH.md` (this file)
- `docs/research/pm-rewards-kg/reward-design.json` (machine-readable formula/metric/event model + runbook)
- `docs/research/pm-rewards-kg/knowledge-links.json` (25 proposed `knowledge_link` seed rows; 25 distinct BI nodes, 20 BI claim IDs, verified live)

**Lead decisions applied (2026-12-16):** 0033 is being amended to add `fairness_class`, `run_class`, `observation_window_seconds`, `outcome` includes `escalated`, unique index on `gate_result_id`; a Host-only `POST /api/pm/reward-event` records validated outcomes only when `gate_result.outcome='approve'` **and** at least one evidence row is `verification='verified'` (cost/quality may be null); `POST /api/pm/evidence` is being added but `verification='verified'` still requires a P3 `evidence_identity`; CPVO stays **unknown** when cost is null; `reward_event` is the canonical validated-outcome ledger and `agent_runs` remains raw telemetry; entity IDs are `proj-race-team`, `G-139`, `T-665`..`T-670` (mapping in §6.1). The exact amended DDL/route contract was still being written at research time; verify against `db/0033_pm_control_plane.sql` and `workers/findings/src/pm-api.mjs` at apply.

---

## 0. Executive summary

1. **The board already has the right reward primitives in fragments, but not in the PM tables.** The live governance rules require ranking only by **cost per validated outcome on clean same-version runs with a minimum sample** (`rule.core.rank_cost_per_validated_outcome@1`, `rule.trap.goodhart_scoring@1`), and `workers/findings/src/agents.mjs` already implements that leaderboard over `agent_runs` (`clean` only, same `role_version`, default minimum sample 3). The PM ledger (`reward_event` in 0033) should record **outcome events keyed to `gate_result_id`**, not points: `validated` iff terminal `gate_result.outcome='approve'` **and** ≥1 `evidence.verification='verified'` **and** the reviewer is independent of the author. No reward event is emitted for activity, speed, tool counts, token counts, velocity or task completion.
2. **A validated outcome is currently impossible to create live, and that is the top blocker.** `gate_result=0`, verified evidence `0/98`, deliverables approved `0/78`, `agent_runs=0`, and P3 authority tables are all empty (`repo_binding=0`, `worktree=0`, `task_binding=0`, `evidence_identity=0`). `pm-api.mjs` refuses `verification='verified'` through `/api/pm/evidence` because it requires a P3 `evidence_identity`, and no Worker route writes the P3 tables. Do **not** fake it: the ledger/recorder should exist and legitimately stay at **0** this lap unless the P3 path is actually exercised (§5.4 runbook).
3. **Cost per validated outcome is unknown, not zero.** `agent_runs=0`, all `agents.total_cost_usd=0`, and `agent_runs` has no `task_id`. `cost_usd` defaults to `0` in `agent_runs`/`agents` and `agents.mjs` coerces missing input to `0`; copying that into the ledger would make missing cost the best-ranked. `reward_event.cost_usd` is nullable; CPVO must return `null` unless at least one validated outcome has non-null cost, and the formula must never impute 0.
4. **Goodhart controls are already specified; enforce them structurally.** Forbidden reward inputs: speed, tool calls, tool ms, reasoning ms, tokens, revisions, task/activity counts, velocity ratio (profile data only). Exclusions: `fairness_class`/`run_class` must be `clean`; same `roleId@roleVersion` cohort; minimum validated sample 3 (derived existing default); failure classes diagnostic only; no self-report (Host-only); reviewer independent; unknown ≠ zero; no unapproved weights/targets/thresholds.
5. **Knowledge-graph continuity is a bridge, not a new store.** BI is the knowledge graph (`nodes`/`edges`/`node_versions`/`edge_versions`/`evidence`/`claims`/`claim_citations`/`rules`); the governance DB is the governance + execution graph (`project_focus`/`goal`/`task`/`deliverable`/`evidence`/`gate_result`/`decision`/`board_event`/`agent_runs`/`velocity_sample`) and now the economic ledger (`reward_event`). `knowledge_link` rows join PM entities to existing BI nodes; `claim` + `claim_evidence` carry atomic, evidence-referenced findings. This is exactly S8's "four interconnected graphs" implemented as logical views over structured D1 records (`item:S8-C07`, `item:S8-E01`, `item:S8-C09`).
6. **25 concrete BI nodes are verified and proposed for seeding** (`knowledge-links.json`): 20 claim-backed `item:*` nodes (matching BI claim IDs `claim:S8-*`, `claim:S1-*`, `claim:S5-C01`, `claim:S7-D04`, `claim:S2-C01`) and 5 `topic:pe:*` concepts, spread across project, goal, research, plan/build, review and publish entities. Rationale and evidence are in §6.
7. **First validated outcome runbook** is in §5.4: exact rows needed in `repo_binding`, `task_binding`, `evidence`, `evidence_identity`, `gate_result`, `reward_event`, with checks and gotchas. Running it yields **one validated event and zero costed events**, so CPVO correctly remains unknown.

**Evidence quality caveat (must be carried into any UI/claim):** all 177 BI claims are `status='draft'`, all 10 source documents have `body_verified=0`, all 20 rules are `status='draft'`, and BI `evidence` rows are observed *passages*, not verified outcomes. `source:S1` is an owner attachment whose own claims say figures are hypothetical and weights/thresholds are proposed examples (`claim:S1-L01`, `S1-L02`, `S1-L03`); `source:S8` is owner-provided peer review that `claim:S8-L02` says must be treated as expert input, **not authority**. BI nodes support design rationale and provenance; they are not reward evidence. S8 also warns causation requires supporting evidence (`claim:S8-L01`) and that an LLM must not freely populate authoritative relationships (`claim:S8-C13`).

---

## 1. What exists live (measured)

### 1.1 Governance/board state (`race-team-findings`)

| Object | Live value | Evidence |
|---|---|---|
| projects | 26 (25 legacy `P-*` + `proj-race-team`) | `project` count; `proj-race-team` active |
| goals | 138 total, **0 in `proj-race-team`**; 24/24 pilot tasks have `goal_id IS NULL` | `goal`/`task` queries |
| tasks | 678 total; pilot **24**: `done 11`, `assigned 10`, `blocked 3` | `task` grouped by status |
| pilot roles/cohorts | `rt/planner@2026-12` 8, `rt/reviewer@2026-12` 7, `rt/lead@2026-12` 4, `rt/researcher@2026-12` 4, `rt/publishing@2026-12` 1 | `task.role_id/role_version`; 4 of 10 assigned have null owner |
| deliverables | 78: `submitted 77`, `rejected 1`, `approved 0` | `deliverable` |
| evidence | 98: `unverified 98`, `verified 0`, `failed 0`; kinds `deliverable:lead_log 34`, `handoff_review 20`, `legacy:old-board:task 20`, `research 11`, `plan 7`, `review 6` | `evidence` grouped |
| gate_result | **0** (approve/return/escalate/block all 0) | `gate_result` |
| decision | 2, both E2 policy approvals (`apr-policy-2026-12-1/-2`), not task gates; `independent_decision_reference=0` | `decision`/`approval_request` |
| agent_runs | **0** | `agent_runs` |
| agents | 7 static role templates; all `total_cost_usd=0`, `validated_runs=0`, `validated_cost_usd=0` | `agents` |
| P3 authority | `repo_binding 0`, `worktree 0`, `task_binding 0`, `evidence_identity 0`; 678 tasks + 98 evidence classified `legacy-import`; `v_repo_authority_divergence`: `identified_evidence=0`, `verified_evidence_unidentified=0` | live counts + view |
| board_event | 33: `task.status 31`, `decision.decision 2` | `board_event` |
| automation | config enabled=1, pilot `proj-race-team`, WIP 5/25; cursor rows 0; notifications 0 | `board_automation_config`, counts |
| PM tables | `project_focus`/`velocity_setting`/`velocity_sample`/`agent_session`/`agent_command`/`claim`/`claim_evidence`/`knowledge_link`/`reward_event` **do not exist yet** (0033 not applied) | `sqlite_master` |

### 1.2 Existing governance rules and scoring (live + seeds)

Live `governance_rules`: 416 rows, **407 active**. The relevant active rules:

- `rule.core.rank_cost_per_validated_outcome@1` — "Rank only by cost per validated outcome on clean same-version runs with a minimum sample; raw averages are profile data, not ranking data." (`db/seeds/0017-governance-rules.seed.json:65`; `printed/AGENTS.md:38-45`).
- `rule.trap.goodhart_scoring@1` — "A leaderboard that rewards speed, tool counts or activity will be gamed; score cost per validated outcome, tie it to the lap failure_class, exclude unfair/exhibition/contaminated runs, require a minimum sample, and segment by role version (aggregates across versions are not comparable)." (`0017…seed.json:1559`; `printed/AGENTS.md:488-495`).
- `rule.core.no_self_performance_write@1` — agents cannot write their own performance record; Host-only `record_agent_run` (`0017…seed.json:47`; `printed/AGENTS.md:29-36`; `agents.mjs:317-334,356-359`).
- Velocity: capacity cap owner-set, ratio `running/maxAgents`, time-weighted average from telemetry samples, single-thread reason required, **quality gates win**, cap is a limit not a spawn instruction, no invented numeric targets without telemetry/owner approval (`0017…seed.json:5015-5141`; `core/ai-os-core-plan.v1.json:111-156`). Live rule `rule.cp.velocity_quality_gates_win@1` is blocking-active and target `rule.cp.velocity_no_invented_targets@1` is blocking-active.
- Scoring: onboarding/research completeness is the only stored deterministic score (`score/onboarding-research-completeness@1`, live `governance_score_definitions=1`, thresholds `complete 100 / strong 90 / partial 70 / weak 40 / empty 0`; formula weights `blocking 3, major 2, minor 1, advisory 1`; complete = accepted + evidence rules + non-empty structured answer; `db/0016_governance_onboarding_scoring.sql:1-80`; rules `0017…seed.json:3251-3375`). `rule.scoring.agent_rating_host_recorded@1` says the onboarding agent rating is that computed score and "ranking remains cost per validated outcome". `governance_stage_results=0`, `governance_stage_scores=0` live — no score has been computed.
- `rule.scoring.validation_not_agent_review@1` — validation is deterministic schema/evidence/gate validation; no LLM reviewer scores; `rule.scoring.gate_100@1` (onboarding gate needs 100% completeness).
- `rule.trap.board_contamination@1` — board posts are scoped, read-mostly, untrusted (`0017…seed.json:1577`).

### 1.3 Existing reward machinery in the Worker

`workers/findings/src/agents.mjs` is the current implementation of the reward rules:

- `agent_runs` carries first-class fairness/version/failure/validation fields: `fairness_class`, `run_class`, `failure_class`, `validated_outcome`, `role_version`, `cost_usd`, `quality_score`, `outcome`, `gate_result` (`workers/findings/migrations/0003_identity_versioning.sql:10-15`; `agents.mjs:151-162`).
- `rankable(run)` = `fairness_class==='clean' && run_class==='clean'` (`agents.mjs:29-31`); raw averages are explicitly profile data (`agents.mjs:75-86`); the only ranking signal is `costPerValidatedOutcome = validatedCost / validated.length`, with `eligible = validated.length >= 3` (`agents.mjs:88-92`); `leaderboard` requires `roleVersion`, filters active agents by `role_version` (optional `role`), excludes unfair/contaminated/exhibition/unknown, default `minSample=3` (`agents.mjs:223-246`; route default at `:373`). `record_agent_run` is Host-only (`agents.mjs:332-334,356-359`).
- **Gaps in the existing implementation for PM rewards:** (a) `validated_outcome` is a caller-supplied boolean (`agents.mjs:146`) not derived from `gate_result` + verified evidence; (b) `agent_runs` has no `task_id` (columns `id,agent_id,role_id,project_id,lap_id,session_id,…`), so cost cannot be attributed to a specific task/gate; (c) `cost_usd REAL NOT NULL DEFAULT 0` (`0002_agents_messages.sql:40`) and `num()` fallback `0` (`agents.mjs:19-22,154`) mean missing cost becomes $0 — a missing-cost run would rank best; (d) `agent_runs.gate_result` enum is `pass|conditional|fail|none` while `gate_result.outcome` is `approve|return|escalate|block` — no mapping defined; (e) `agents` has `validated_runs`/`validated_cost_usd` projections (`agents.mjs:185-186`); these must not become a second competing ledger.
- The live root endpoint list advertises `GET /api/leaderboard` (`workers/findings/src/index.mjs:352`; live fetch of `https://race-team-findings.glaudegode.workers.dev/` returned HTTP 200 with this list). Unauthenticated `/api/leaderboard?roleVersion=2026-12`, `/api/agents` and `/api/pm/bootstrap` return `401 {"error":"unauthorized"}` because auth is checked before route dispatch (`index.mjs:368`). The root list currently has **no `/api/pm/*` routes**; `pm-api.mjs` is untracked work in progress. `/api/board/*`, `/api/approval-routing/*`, `/api/bi/*` and `/api/bi/read/*` are dispatched at `index.mjs:369-372`.

### 1.4 BI graph model (`platform-economics-bi`)

`nodes`/`edges` are versioned (`node_versions` 1133, `edge_versions` 1835; `edge_evidence` 0). Content is a knowledge graph of platform economics + HETIBANK templates:

- **Node types (1133):** `concept 448` (topics `topic:pe:*` 82, capabilities 164, stacks 66, concerns 47, keywords 41, bindings 31, families 17), `evidence 177`, `passage 177`, `claim 115`, `example 90` (11 `item:S*` + 79 `vex:*`), `template 41`, `proof 31`, `explanation 20`, `rule 20`, `source 10`, `vertical 4`. `item:*` nodes are the 177 claim-backed rows: `item:S8-C07` ↔ `claim:S8-C07`, etc.
- **Edge types (1835):** `about_topic 323`, `applies_to 226`, `evidence_from_passage 177`, `passage_from_source 177`, `supported_by 177`, `HAS_CAPABILITY 175`, `USES_STACK 137`, `template_fit 91`, `REQUIRES_BINDING 58`, `concern_of 47`, `derived_from 45`, `looks_like 45`, `HAS_KEYWORD 41`, `SOURCED_FROM 41`, `in_family 41`, `does_not_like 34`.
- **Claim model:** `claims` (177: `claim 115`, `proof 31`, `explanation 20`, `example 11`; all `status='draft'`, global scope) → `claim_citations` (177: supports 115, proof 31, context 20, example 11) → `evidence` (177, evidence_kind `passage`, status `observed`, confidence 0.9; ids `evidence:S*-*`) → `passages` 177 → `source_documents` 10. `claims.node_id` points at `item:*`; S8 claims carry `about_topic` edges (e.g. `item:S8-C07 → topic:pe:four-graphs`; `item:S1-C03 → topic:pe:cost-accounting, topic:pe:outcome-verification, topic:pe:workflow-value`).
- **Rules:** `rules` 20 (all `status='draft'`, `v_active_rules=0`), ids `rule:bi-rule-01..20`, sourced from S1/S2/S4/S4b/S5/S7/S8 plus owner directives; e.g. `rule:bi-rule-03` = count a verified outcome once after independent acceptance/window with all-in costs; `rule:bi-rule-06` = cohort targets, ±100% cap, weights sum to 100; `rule:bi-rule-07` = dollars primary, points secondary; `rule:bi-rule-08` = release conditions; `rule:bi-rule-09` = aggregate inputs cannot establish confidence.
- **Sources (10):** S1 owner attachment "Platform Economics | Workflow rewards"; S2 Agentomics arXiv 2606.14769; S3 Rochet & Tirole (blocked); S4/S4b CPO; S5 reward-model overoptimization; S6 Brynjolfsson et al. (blocked); S7 "Acting Less is Reasoning More" (tool productivity); S8 owner-provided peer review (four graphs, D1 schema, evidence classification, caution); `owner-directive` placeholder; `appbuilder_templates` template source.
- **Ingestion:** `ingestion_runs` 2 completed (ingest 2026-12-16T11:35Z; sync_templates 11:34Z→20:09Z), counts include `claims 177, nodes 830, edges 1383` then template sync `nodes 303, edges 452`; `admin_settings`/`admin_profiles`/`products`/`product_boundaries`/`boost_offers`/`boost_trials`/`weight_sets`/`weight_items`/`admin_audit` are all empty. Only `template_kg_attachments` 543 / `appbuilder_template_links` 41 are populated beyond the S1–S8 graph; `principal:bi-reader` exists with 1 role/permission for `/api/bi/read/*`.

**Implication for the PM system:** the BI graph's reward-relevant content is the S1/S5/S7/S2 claim cluster (workflow economics, Goodhart, tool productivity, agent valuation) and the S8 claim cluster (four graphs, D1 relational schema, evidence classification, permission-aware edges, continuity flow), plus the topic concepts. Sections §3–§6 use exactly those.

---

## 2. (a) Structuring the board so rewards reinforce validated outcomes

The board already has the state machine and evidence rule (`db/0025_work_record.sql:208-235`): `assigned→in_progress→review→done→archived`; `done` requires ≥1 `evidence` row; `gate_result`/`decision`/`evidence`/`board_event` are append-only; `gate_result` has four outcomes and enforces reviewer ≠ author (`0025:132-151`). 0033 adds structured focus/timeline/velocity/seats/claims/knowledge-link/reward ledger.

### 2.1 Rules to enforce structurally

| # | Board rule | Why (evidence) |
|---|---|---|
| R1 | **Reward events are outcome events, not activity events.** One `reward_event` per terminal `gate_result` attempt; no event for transitions, comments, board posts, velocity samples, tool calls or elapsed time. | `rule.core.rank_cost_per_validated_outcome@1`; `rule.trap.goodhart_scoring@1`; `bi:claim:S8-C06` (activity logs are not enough) |
| R2 | **`validated` = terminal `gate_result.outcome='approve'` + ≥1 `evidence.verification='verified'` + independent reviewer.** `done` alone, a submitted deliverable, or an unreviewed approval without verified evidence is **not** validated. | `0025:132-151`; lead decision 2026-12-16; `bi:claim:S1-C03` (count once after independent acceptance) |
| R3 | **Independent review is enforced, not trusted.** `gate_result` CHECK `reviewer_session <> author_session`; approval-routing refuses self-review and requires a reviewer position (`approval-routing.mjs:296-310,604-606,662`). | `rule.trap.goodhart_scoring@1`; `bi:claim:S1-C09` |
| R4 | **No self-report.** `reward_event`/`agent_runs` writes are Host-only; agents cannot write their own runs or rewards. | `rule.core.no_self_performance_write@1`; `agents.mjs:317-334` |
| R5 | **Every task in flight is structured:** `goal_id`, `owner_session`, `due_at`, non-empty `acceptance_json` (testable criteria), `knowledge_refs_json` (BI node IDs). Every goal has `target_at` and non-empty `success_criteria_json`; focus has `stage`, `objective`, `active_goal_id`. | `db/0033_pm_control_plane.sql:27-49`; brief "structured enforcement" |
| R6 | **Claims are one atomic statement per row with `claim_evidence` rows**; no prose blobs. `claim.status='verified'` only after independent gate + verified evidence; `proposed`/`supported` until then. | `db/0033:120-141`; `bi:claim:S8-C14`; brief constraint |
| R7 | **Reward inputs are forbidden:** speed (`first_token_ms`), tool calls/ms, reasoning ms, tokens, revisions, task counts, board events, velocity ratio. They may appear as profile/diagnostic data only. | `rule.trap.goodhart_scoring@1`; `agents.mjs:75-86`; `bi:claim:S7-D04`; `bi:claim:S5-C01`; `bi:claim:S2-C01` |
| R8 | **Clean-only and same-role-version cohorts.** Exclude `unfair`, `exhibition`, `contaminated`, `unknown`; never aggregate across role versions; unknown cohort is ineligible. | `rule.trap.goodhart_scoring@1`; `agents.mjs:29-31,223-246` |
| R9 | **Minimum validated sample before ranking.** Display "insufficient validated sample" below 3 (derived existing default); the rule requires a minimum sample, not a specific number. | `agents.mjs:223,233`; `rule.core.rank_cost_per_validated_outcome@1` |
| R10 | **Failure classes are diagnostic.** Record `failure_class` on returned/blocked/escalated; report distribution; no points/cost penalty until the owner approves weights/taxonomy. | `rule.trap.goodhart_scoring@1`; `agents.mjs:42-48`; §4.3 |
| R11 | **Unknown ≠ zero.** Null cost/quality/evidence/cohort excludes or marks unknown; CPVO null until costed validated outcomes exist; no invented targets/weights. | `core/ai-os-core-plan.v1.json:109`; lead decision; `bi:claim:S1-L02`; `rule.cp.velocity_no_invented_targets@1` |
| R12 | **Dollars primary; points secondary.** The ledger records outcome events and cost; no points/merit/score emitted until owner approves formula, weights and targets. | `bi:claim:S1-C08`; `bi:claim:S1-C07`; `db/0033:158-159`; `bi:claim:S1-L02` |
| R13 | **Done ≠ validated in the UI.** Show `done (ungated)` / `validated` distinctly; rewards panel shows ledger counts, outcome distribution and explicit unknown reasons, never fake points. | live pilot: done 11, gate_result 0; `0025:222-235` |

### 2.2 What the board should show per outcome

- **Task row:** goal, role + role version, owner session/effective seat status, `due_at`, status, structured acceptance criteria, knowledge refs, and (when present) the latest gate outcome and evidence verification count. The UI must not render a completion percentage derived from task counts as a reward.
- **Claims panel:** one row per claim: id, statement, claim type, status, confidence, evidence count, evidence refs, linked BI nodes. "Verified" claims link to the gate/evidence that verified them.
- **Knowledge panel:** linked BI nodes with DB label/type/relation and found/unknown state; search from BI_DB; node picker only links existing nodes (pm-api validates via `noteNodeExists`; `pm-api.mjs:1684-1729`). No freeform graph edits.
- **Rewards panel:** `ledgerCount`, `byOutcome {validated, returned, blocked, escalated}`, CPVO per cohort with `validatedEvents`, `costedValidatedEvents`, `eligible`, `value|null`, `reason`; failure distribution; design status. (Note: current `pm-api.mjs:596-622` `byOutcome` initialises only `validated/returned/blocked` and `design:null`; add `escalated` and the design status when the amendment lands.)
- **Velocity panel:** owner-set max/target/window with `capacity_source`, observed time-weighted avg from `velocity_sample` (`sampleCount`, `asOf`, `source`), within cap/target; unknown when `sampleCount=0`. Velocity is never shown as a reward.
- **Timeline:** stage line `idea→research→plan→build→review→publish→operate` from `project_focus.stage`; goal/task target dates; overdue/upcoming. Stage is descriptive/audit (`board_event` `project/focus_set`), not a gate; do not present a stage as validation.

### 2.3 Why this structure resists Goodhart gaming

- Rewarding speed/tool counts would be gamed; the proxy-vs-ground-truth risk is empirically established (`bi:claim:S5-C01`), and "tool productivity = correct answers / total tool calls" is a research metric, not a reward (`bi:claim:S7-D04`; cognitive offloading `S7-E01`). Outcome evaluation must be economic contribution, not isolated technical performance (`bi:claim:S2-C01`).
- A task can only be "validated" by an independent reviewer's `approve` on a specific `subject_digest` plus a verified evidence row. The author can't self-approve (`0025` CHECK; approval-routing refusal), and can't write its own run/reward.
- Clean-run exclusion + same-version cohorts prevent cross-version and contaminated-run comparisons; minimum sample prevents noisy one-off rankings; cohort keys prevent pooling incomparable roles.
- A "failed" attempt is still recorded (returned/blocked/escalated) with a failure class so rejections are not hidden or rewarded; failure distribution is diagnostic, not a points penalty (penalty weights unapproved).
- No points, weights, caps, targets or windows are invented; unapproved values are `null` with reasons, so there is nothing arbitrary to game (beyond the validated outcome itself).
- Unknown cost/quality is null and excludes ranking rather than producing a zero-cost "best" agent.

---

## 3. (b) Reward ledger formula and event model

### 3.1 What can be computed from existing data (and what cannot)

| Input | Live state | Consequence |
|---|---|---|
| `gate_result` rows | 0 | no gate outcome at all; no validated/returned/blocked/escalated event can exist |
| `evidence.verification='verified'` | 0 (98 unverified) | validated predicate unsatisfied |
| `deliverables.status='approved'` | 0 (77 submitted, 1 rejected) | no deliverable approval to bind a gate to |
| `agent_runs` | 0 | no run cost/quality/fairness/failure data |
| `agents.total_cost_usd` | 0 for all 7 | no cost baseline |
| task-attributed cost | none (`agent_runs` has no `task_id`; no cost feed) | CPVO cannot be computed |
| `task.role_id/role_version` | all 24 pilot tasks populated (5 cohorts) | cohorts are definable today |
| `task.owner_session` | 4 of 10 assigned have null owner; assigned/blocked are stale | attribution incomplete |
| `governance_score` | score definition exists; 0 results/scores | no quality score computed |
| `velocity_sample` | 0 rows | observed velocity unknown; only owner-set targets exist |

**Dry-run of the validated predicate today returns 0 rows** (`gate_result` is empty). A diagnostic query counted: gate_results 0, gate_approve 0, verified evidence 0, pilot done 11, pilot done with verified evidence 0, agent_runs 0, agents total cost 0. So the correct live answers are: **validated outcomes = 0, reward ledger = 0, CPVO = unknown, failure distribution = empty, observed velocity = unknown.** The board must not backfill a synthetic value to make these non-zero.

### 3.2 Event model: `reward_event` (0033 + lead amendments)

- **Granularity:** one append-only row per terminal `gate_result` attempt. `gate_result_id` unique (lead amendment) = idempotency anchor. No reward event for anything else.
- **Canonical role:** `reward_event` is the PM validated-outcome ledger; `agent_runs` is raw telemetry; `agents.validated_*` are projections.
- **Fields** (full list + sources in `reward-design.json.rewardEvent.fields`): `id`, `project_id`, `agent_id?`, `session_id?`, `task_id?`, `gate_result_id`, `outcome ∈ {validated, returned, blocked, escalated}`, `cost_usd?`, `quality_score?`, `failure_class?`, `cohort`, `observation_window_seconds?`, `fairness_class`, `run_class`, `basis_json`, `recorded_by`, `recorded_at`.

**Outcome mapping** (derived only from existing gate outcomes + the validated predicate):

| `gate_result.outcome` | verified evidence | `reward_event.outcome` | Notes |
|---|---|---|---|
| `approve` | ≥1 verified | `validated` | Host-only record; `cost_usd`/`quality_score` may be null |
| `approve` | 0 verified | none | not validated; surface evidence gap (proposed failure class `evidence:verified_missing`; taxonomy pending) |
| `return` | any | `returned` | `failure_class` required |
| `block` | any | `blocked` | `failure_class` required |
| `escalate` | any | `escalated` | added by lead amendment; if 0033 lands without it, map to `blocked` with `basis.gateOutcome='escalate'` + `failure_class='gate:escalate'` (proposed) |

**Validated predicate (read-only dry-run SQL):**

```sql
SELECT g.id AS gate_result_id, t.id AS task_id, t.project_id,
       t.role_id || '@' || t.role_version AS cohort,
       g.author_session AS session_id, g.outcome AS gate_outcome, g.decided_at,
       (SELECT COUNT(*) FROM evidence e
         WHERE e.task_id = t.id AND e.verification = 'verified') AS verified_evidence_count
FROM gate_result g JOIN task t ON t.id = g.task_id
WHERE t.project_id = 'proj-race-team'
  AND g.outcome = 'approve'
  AND g.attempt = (SELECT MAX(g2.attempt) FROM gate_result g2 WHERE g2.task_id = t.id)
  AND EXISTS (SELECT 1 FROM evidence e WHERE e.task_id = t.id AND e.verification = 'verified')
ORDER BY g.decided_at;
-- live result: 0 rows (gate_result=0, verified evidence=0)
```

`basis_json` required keys (structured, no prose): `gateOutcome`, `gateAttempt`, `subjectDigest`, `evidenceRefs`, `verifiedEvidenceIds`, `roleId`, `roleVersion`, `costSource`, `qualitySource`, `fairnessClass`, `runClass`, `observationWindowConfigured`, `formulaVersion`; optional `agentRunIds`, `deliverableId`, `claimIds`, `knowledgeNodeIds`, `acceptanceRefs`, `failureDetail`.

**Recording authority:** Host-only `POST /api/pm/reward-event`; agent tokens are refused. `recorded_by` names the Host path. `recorded_at` UTC.

**Cost:** `cost_usd` nullable; `NULL` means unknown. The ledger must not coerce null→0. `costSource` in `basis_json` records where a non-null cost came from (e.g. `agent_run:<id>`, `provider_bill:<ref>`); currently there is no source.

**Quality:** `quality_score` nullable 0..1 (mirrors `agent_runs.quality_score` clamp at `agents.mjs:150`). The only active deterministic score is `score/onboarding-research-completeness@1` (0–100, thresholds 100/90/70/40/0; `db/0016…sql:1-80`; live `governance_score_definitions=1`). For onboarding/research tasks `quality_score = completeness_percent / 100` with `qualitySource='score/onboarding-research-completeness@1'` is a defensible conversion (recommend confirming the 0–100→0–1 scaling); for all other tasks `quality_score` stays `null` until the owner approves a formula. No score has been computed live (`governance_stage_results=0`, `governance_stage_scores=0`).

**Observation window:** `observation_window_seconds` nullable (lead amendment). S1 says count a verified outcome once after "the agreed observation window" (`bi:claim:S1-C03`); no window value or policy exists. Do not invent one. If `null`, `basis.observationWindowConfigured=false` and the owner decides whether counting is deferred; the ledger should not claim a closed window it does not have.

**Fairness/run class:** `clean` only is rank-eligible; `unfair`, `exhibition`, `contaminated`, `unknown` are excluded from ranking (`agents.mjs:29-31,243`; rule 54). They remain in the ledger for profile/diagnostic reporting.

**Failure class:** `failure_class` required in practice for non-validated events; existing field is free text with no taxonomy; `agents.mjs` falls back to `unclassified`. Proposed minimal derivation (owner approval required): `gate:return`, `gate:block`, `gate:escalate`, `evidence:verified_missing`, else `unclassified`. No failure-based point/cost penalties until approved.

**Cohort:** `cohort = task.role_id || '@' || task.role_version`, e.g. `rt/reviewer@2026-12`; unknown role/version → ineligible; never aggregate across versions or roles. This is stricter than the existing leaderboard's `role_version` + optional `role` filter; confirm with owner, but it satisfies "same-role-version cohorts".

### 3.3 CPVO formula

Existing approved rule + implemented semantics:

```
rankable = fairness_class = 'clean' AND run_class = 'clean'
validated = outcome = 'validated' (or legacy agent_runs.validated_outcome = 1 on a clean run)
eligible = same roleId@roleVersion AND validated_sample >= 3
CPVO = SUM(cost_usd for eligible validated outcomes with cost_usd IS NOT NULL)
     / COUNT(eligible validated outcomes with cost_usd IS NOT NULL)
CPVO = NULL when COUNT(costed validated outcomes) = 0       -- unknown, never 0
lower CPVO is better
```

SQL from `reward_event`:

```sql
SELECT r.cohort,
       COUNT(*) AS validated_events,
       COUNT(r.cost_usd) AS costed_validated_events,
       CASE WHEN COUNT(r.cost_usd) = 0 THEN NULL
            ELSE ROUND(SUM(r.cost_usd) / COUNT(r.cost_usd), 4) END AS cost_per_validated_outcome
FROM reward_event r
WHERE r.project_id = 'proj-race-team'
  AND r.outcome = 'validated'
  AND r.fairness_class = 'clean'
  AND r.run_class = 'clean'
GROUP BY r.cohort
HAVING COUNT(r.cost_usd) >= 3;   -- minimum sample = existing leaderboard default, not an invented target
```

Existing `agent_runs` equivalent (per agent + role_version, clean, validated, sample ≥ 3) is in `reward-design.json.metricDefinitions.costPerValidatedOutcome.sqlFromAgentRunsExisting`; it must not be used for task/gate attribution until `agent_runs` has a task link and real cost. If some validated events lack cost while others have it, report `validated_events` vs `costed_validated_events` and do not rank/treat the missing ones as $0; CPVO is a statement about costed outcomes only, and eligibility should surface coverage.

**Sample threshold:** `minValidatedSample = 3` is **derived from the existing implementation** (`agents.mjs:223,233`; route default `:373`). The rule text says "minimum sample" with no number; the owner may override via the `minSample` parameter. It is a ranking-eligibility threshold, not a payout threshold.

**Missing cost telemetry:** no `agent_runs`, no task link on `agent_runs`, no LLM/tool cost feed, all `agents.total_cost_usd=0`. Cost attribution design (owner/lead decision, not invented): Host records cost per run/task at the provider boundary (model API billing/tool billing), attributed to `agent_id`+`session_id`+`task_id`, then `reward_event.cost_usd` receives it with `costSource`. Token counts alone are not cost.

### 3.4 Candidate formulas that are NOT active

- **S1 reward score** — `sum_i w_i * clamp(change_i/target_i, -1, +1)`, cohort absolute targets, each term capped ±100% of target, weights sum 100 (`bi:claim:S1-C07`, `S1-D01`; `rule:bi-rule-06`). Status: **candidate from owner attachment, not approved**. `weights`, `targets`, `perTermCap`, `weightsSum` are `null` in `reward-design.json`; reasons: `S1-L02` (proposed examples, no real results/optimal weights), claims `draft`, `S1-L03` (manual evidence checks), `rule:bi-rule-09`. The formula is documented only so the owner can decide; no points are emitted.
- **Net gain per eligible request** — S1's headline economic measure keeps failed/abandoned/escalated requests in the denominator and adds residual-loss exposure (`S1-C01`, `C03`, `C04`, `C12`, `C13`). **Not computable** from the PM board: there is no eligible-request cohort/volume, no realized contribution/benefit/savings field, no incident probability/severity, no shared-cost allocation. Do not import it or fake it.
- **90% verified completion / lower 95% CI > 0 / ±100% / 100-point weights / P90** — all S1 candidates; thresholds are `null` with reasons (`S1-C06`, `S1-C09`, `S1-C10`, `S1-C11`, `S1-L02`). `S1-C11` explicitly says aggregate inputs cannot establish statistical confidence.
- **Onboarding completeness** — the only stored active score; applies to onboarding/research stage only; usable as `quality_score` via the stated conversion when computed; not a general reward.

### 3.5 (First) validated outcome runbook — exact rows

**Goal:** one genuine validated outcome without faking verification, to prove the path end-to-end. **Expected result:** 1 `reward_event` (`outcome='validated'`, `cost_usd=null`, `quality_score=null`); CPVO stays unknown.

**Prerequisite/blocker:** live P3 tables are empty and no Worker route writes them (`/api/pm/evidence` refuses `verification='verified'` at `pm-api.mjs:1496`). The rows below must be written through a governed Host/P3 operator path (or P3 implementation) with owner authorisation; they are not writable through current `/api/pm/*`. A candidate task is any non-legacy pilot task under review (e.g. `T-669` if its role is `rt/researcher@2026-12`, reviewed by the independent reviewer session that owns `T-670` with role `rt/reviewer`). Use `<PLACEHOLDER>` values only from real facts (commit SHA, file SHA-256, deployed worker version, session ids); never invent them.

| Order | Table | Key | Required values (checks in parentheses) | Writer |
|---|---|---|---|---|
| 1 | `repo_binding` | `id='rb-proj-race-team-1'` | `project_id='proj-race-team'`, `provider`, `repo` (e.g. `Glaude-Gode-Harness/AI-OS-Governance`), `default_branch`, `pinned_commit=<COMMIT_SHA>`, `environment` (e.g. `wsl-web`), `account_id='6ebd6fd405000633fd2129468f69c9da'`, `database_id='fdfa0143-9dff-4868-b8aa-b65d7da51023'`, `worker_name='race-team-findings'`, `status='active'`, `revision=1`, `created_at`, `updated_at`; `UNIQUE(project_id, repo)` | Host/P3 operator |
| 2 | `task_binding` | `task_id=<TASK_ID>` | `repo_binding_id='rb-proj-race-team-1'`, `worktree_id` may be null, `branch`, `commit_sha=<COMMIT_SHA>` (40 or 64 lowercase hex; must equal evidence_identity), `bound_by`, `bound_at`, `released_at` null, `revision=1`, timestamps; triggers require task project = repo_binding project and matching worktree if set | Host/P3 operator |
| 3 | `evidence` | `id='ev-<slug>'` | `task_id=<TASK_ID>`, `goal_id` null or G-139, `repo_binding_id='rb-proj-race-team-1'` (or null, must match identity if set), `deliverable_id` null, `kind` (e.g. `research`), `path=<repo-relative path>` (no absolute host path), `digest=<sha256(file bytes)>`, `produced_by=<author session>`, `produced_at`, `verification='verified'`, `reviewer_ref=<reviewer session or gate id>`, `supersedes_id` null, `created_at`; **append-only** | Host/P3 operator; `/api/pm/evidence` cannot set verified |
| 4 | `evidence_identity` | `evidence_id='ev-<slug>'` | `repo_binding_id='rb-proj-race-team-1'`, `repo_path=<same path>`, `repo_sha256=<same 64-hex digest>`, `commit_sha=<same COMMIT_SHA>`, `account_id`, `database_id`, `worker_name='race-team-findings'`, `worker_version=<deploy receipt version>`, `created_at`; triggers enforce repo/commit consistency with evidence/task_binding; append-only | Host/P3 operator |
| 5 | `gate_result` | `id=gr-<...>` | `task_id=<TASK_ID>`, `stage_id` optional, `subject_digest=<same 64-hex digest>` (convention: equal to evidence digest; DB does not require it), `attempt = MAX(attempt)+1`, `outcome='approve'`, `requires_approval=0`, `approval_status=null`, `reviewer_session=<independent rt/reviewer session>`, `reviewer_kind='agent'|'human'`, `author_session=<task owner session>` (≠ reviewer), `reason`, `decided_at`, `supersedes_id` null, `created_at` | Host-only `POST /api/approval-routing/gate-results`; reviewer must hold active `rt/reviewer` position (`approval-routing.mjs:296-310,642-688`) |
| 6 | `reward_event` | `gate_result_id=<gr id>` | `outcome='validated'`, `project_id='proj-race-team'`, `agent_id` null or registered, `session_id=<author session>`, `task_id=<TASK_ID>`, `cohort=<roleId>@<roleVersion>`, `cost_usd=null`, `quality_score=null`, `failure_class=null`, `fairness_class='clean'`, `run_class='clean'`, `observation_window_seconds=null`, `basis_json` structured (keys in §3.2), `recorded_by='host:…'`, `recorded_at` | Host-only `POST /api/pm/reward-event` (in progress) or governed Host recorder |

**Verification after the run:**

```sql
SELECT * FROM v_repo_authority_divergence;  -- expect identified_evidence=1, verified_evidence_unidentified=0
SELECT id, outcome, attempt FROM gate_result WHERE task_id='<TASK_ID>';  -- 1 row, approve
SELECT count(*) FROM evidence WHERE task_id='<TASK_ID>' AND verification='verified';  -- >=1
SELECT gate_result_id, outcome, cohort, cost_usd FROM reward_event WHERE gate_result_id='<gr id>';  -- 1 row, validated, null cost
-- CPVO: no row for the cohort (no costed validated outcome) -> unknown; do NOT add cost=0
```

**Gotchas:** (1) all 678 legacy tasks / 98 evidence are `legacy-import`; the task must be created after 0028/0033 and bound explicitly; (2) `evidence_identity` trigger requires `commit_sha = task_binding.commit_sha` and matching `repo_binding_id`; (3) `subject_digest` is not DB-bound to `evidence.digest` — set them equal by convention so the basis can cite both; (4) reviewer must differ from author and hold an active `rt/reviewer` position (a reviewer owning an active `rt/reviewer` task/session_binding/planning assignment); (5) keep `requires_approval=0` (otherwise an E-scope owner approval is required first); (6) do not set `cost_usd=0`; cost stays null until real telemetry; (7) after the gate, move the task to `done` through the board so done and validated agree, and record an `agent_run` separately when telemetry exists.

### 3.6 Implementation deltas (before/after 0033 apply)

Already directed by the lead: `fairness_class`, `run_class`, `observation_window_seconds`, `outcome` includes `escalated`, unique `gate_result_id`, Host-only `POST /api/pm/reward-event` (approve + ≥1 verified evidence; cost/quality nullable), `POST /api/pm/evidence`. Remaining items to confirm at implementation:

1. `pm-api.mjs:596-622` `loadRewards` should add `escalated` to `byOutcome` and expose the reward-design status/unknown reasons; `design:null` currently.
2. `reward-event` endpoint should record non-validated outcomes (`returned`/`blocked`/`escalated`) from the corresponding gate outcomes with `failure_class`, or explicitly state it is validated-only; the outcome enum implies the former. Do not allow `validated` without the predicate.
3. `agent_runs`/`agents` zero-default hazard: keep `reward_event.cost_usd` nullable and never fall back to 0 in CPVO; consider fixing `agents.mjs` `num(costUsd)` fallback for future runs (or documenting zero as "recorded 0", with `costSource`).
4. `agent_runs.validatedOutcome` should be derived from `reward_event`; set `agent_runs.gate_result` mapping from `gate_result.outcome` (proposed: approve→`pass`, return/block/escalate→`fail`, unresolved→`none`; `conditional` unused by gate_result).
5. `claim.status='verified'` should be Host/reviewer/gate-derived, not caller-supplied; `claim_evidence` should cite verified evidence or clearly labelled BI evidence.
6. `evidence_identity`/`task_binding`/`repo_binding` writer path is missing from the Worker; the runbook needs a governed operator path (or P3 implementation) before any validated outcome.
7. `knowledge_link` seed script must strip to the POST subset (`entityType, entityId, nodeId, relation, graph`); pm-api rejects unknown keys and validates entity existence + BI node existence.

---

## 4. (c) Knowledge-graph continuity: idea → research/claims → plan → build → review → publish

### 4.1 Four graphs as logical views over D1 (S8)

`bi:claim:S8-C07` says the design should comprise four interconnected graphs:

| Graph (S8-C07) | Purpose (S8-C07) | Where it lives today |
|---|---|---|
| **Knowledge** | what is known, source, validity, dependencies | BI: `nodes`/`edges`/`node_versions`/`edge_versions`/`evidence`/`claims`/`claim_citations`/`rules`/`sources`; PM: `claim`/`claim_evidence` (0033), `knowledge_link` (bridges PM entity → BI node), `deliverable`/`evidence` |
| **Governance** | who is authorized to do what, under which conditions | PM: `project`/`project_focus`/`goal`/`task`/`gate_result`/`decision`/`approval_request`/`approval_routing_policy`/`agent_session`/`agent_command`; BI `rule:*` nodes for policy content |
| **Execution** | what happened, in what sequence, using which resources | PM: `board_event`, task transitions, `board_command`, `deliverable`, `agent_runs`, `velocity_sample`, `agent_session`; BI has no execution events |
| **Economic** | value, liability, waste | PM: `reward_event` (cost/quality/failure), `evidence`; BI `topic:pe:cost-accounting`, `item:S8-X05`, S1 claims; no `economic_events` table exists |

`bi:claim:S8-C09` recommends relational tables `nodes, edges, node_versions, edge_versions, evidence, execution_events, requirements, gate_results, economic_events and reward_events`; BI implements the knowledge half, PM implements governance/execution (`gate_result`, `board_event`, `task`, `deliverable`) and adds `reward_event`; `execution_events`/`requirements`/`economic_events` are not separate tables (board_event/claims/reward_event cover the needed projections). `bi:claim:S8-E01` says the four graphs can be logical views over one shared structured dataset — exactly the D1 + BI arrangement. `bi:claim:S8-C11` says do not add a graph database until measured traversal cost justifies it; `bi:claim:S8-C12` prefers deterministic SQL over LLM history reconstruction; `bi:claim:S8-C18` says build the graph, keep D1 authoritative, make relationships structured, versioned, permission-aware and evidence-backed.

### 4.2 Types that carry continuity

- **BI nodes:** claim-backed `item:*` (claim/explanation/example/proof), topic concepts `topic:pe:*`, `rule:*`, `source:*`, `passage:*`, `evidence:*`, templates/verticals. Claim nodes are the anchor for PM links; topics are the anchor for stages/outcomes.
- **BI edges:** `supported_by` (claim → evidence), `evidence_from_passage` (evidence → passage), `passage_from_source` (passage → source), `about_topic` (claim → topic), `derived_from`, `applies_to`, `concern_of`, `SOURCED_FROM`. These are the provenance chain a PM claim or link cites (e.g. `item:S8-C14 → evidence:S8-C14 → passage:S8-C14 → source:S8`).
- **PM records:** `project_focus` (stage/objective/success criteria/knowledge refs), `goal` (target/success criteria), `task` (acceptance/knowledge refs), `claim` + `claim_evidence` (atomic statements + evidence refs), `knowledge_link` (entity → BI node + relation), `deliverable` + `evidence`, `gate_result`/`decision` (independent validation), `reward_event` (economic outcome).

### 4.3 The lifecycle and what carries each stage

`project_focus.stage` enum is `idea|research|plan|build|review|publish|operate` (`db/0033:30`). S8's illustrative flow is Business Objective → Requirements → Research → Dependencies → Planning → Execution → Review → Verified Outcome → Economic Reward, with Governance affecting Research/Planning/Execution/Review and Economic Reward feeding Performance History and Future Agent Selection (`item:S8-X01`; `claim:S8-X01`).

| Stage | PM record | Claim/evidence | Gate | `knowledge_link` relations (entity → BI) | BI node/claim types | Exit condition |
|---|---|---|---|---|---|---|
| **idea** | `project` + `project_focus` (objective, stage=idea) | objective/constraint claims if any | none | `project` `targets` topics/outcomes; `project` `publishes`/plan later | topics (`outcome-verification`, `cost-accounting`), S8-C07/C18 | focus recorded by owner; objective + success criteria |
| **research** | `claim` rows (finding/requirement/constraint) + `claim_evidence`; `task` for research | evidence refs to BI `evidence:S*` / governance evidence; confidence low/medium/high/unknown | onboarding/research completeness score if applicable | `task` `derived-from` claim nodes; `task` `defines` concept topics; `claim` `derived-from` claim nodes | `item:S1-C03`, `item:S5-C01`, `item:S7-D04`, `item:S2-C01`, `topic:pe:measurement-cohort` | claims proposed/supported with evidence refs; research deliverable; no prose-only blobs |
| **plan** | `goal` (target_at, success_criteria_json); `task` rows with `acceptance_json` + `knowledge_refs_json`; focus active_goal | acceptance claims = objective/acceptance | none at plan (reviewer gate later) | `goal` `defines`/`derived-from`/`targets`; `task` `derived-from` claim/rule nodes | `item:S8-C07`, `item:S8-C09`, `item:S8-C14`, `topic:pe:governance` | goal + tasks structured; every accepted task has owner/due/acceptance/refs |
| **build** | `task` in_progress→review; `deliverable`; `evidence` (unverified) | findings/decisions added as claims; evidence produced | none until review | `task` `derived-from`/`defines`/`supports`; `deliverable`/`task` `supports` nodes | `item:S8-C09` (schema), `item:S8-X03` (edge shape), `item:S8-C15`/`C13` (permissions/authority), `item:S8-D01` | structured deliverable + evidence rows with digest; claim evidence linked |
| **review** | `gate_result` (approve/return/escalate/block), `decision`, `approval_request` if required | claims move supported→verified only with gate + verified evidence | **mandatory** for validated; independent reviewer ≠ author | `task`/`claim` `supports` claim/concept nodes; `task` `derived-from` release/review-gate claims | `item:S1-C09` (release conditions), `item:S1-C10` (review gate), `item:S8-C13` (no LLM authority) | terminal gate outcome; `approve` + ≥1 verified evidence = validated; failure class on others |
| **publish** | `deliverable` approved/evidence verified; publish evidence/receipt; `reward_event` emitted; project `publishes` | claim `verified`; knowledge link `publishes`; reward `validated` | release/publish gate checks (auth, data boundary, mandatory evidence; S1-C15/C09) | `project`/`task`/`deliverable` `publishes` flow/claim nodes | `item:S8-X01` (flow), `item:S8-C18` (D1 authoritative), `item:S8-X05` (cost per verified outcome) | published digest + verified evidence + independent review + ledger event (cost may be null) |
| **operate** | post-release outcomes, cost telemetry, `reward_event` updates via new events; velocity samples | claims from operation | none | `project` `targets` cost/outcome; claims `derived-from` S1 claims | S1 cost/outcome claims, `topic:pe:cost-accounting`, `topic:pe:outcome-verification` | measured cost/benefit (currently missing) |

Relation semantics in `knowledge_link` (subject = PM entity → object = BI node; documented so the UI and queries are unambiguous):

- `derived-from` — the entity's design/claim is derived from the BI node (research, plan, candidate formulas).
- `supports` — the entity supplies evidence/implementation that supports or validates the BI node (build, review, control-plane enforcement).
- `defines` — the entity defines the schema, vocabulary or contract the BI node represents (e.g. control plane defines edge-record/status vocabulary; research defines the measurement cohort).
- `targets` — a project/goal aims to realize or verify the node's concept/outcome.
- `publishes` — the project/task/deliverable publishes the flow or claim as an output of the work.

### 4.4 Authority and evidence rules for continuity

- Every relation/knowledge link needs an evidence classification: `observed`, `declared`, `derived`, `inferred`, `verified`, `rejected`, `superseded` (`item:S8-D01`; `item:S8-C14`). BI's own `node_versions` are `observed 657`, `inferred 303`, `declared 91`, `derived 82`; the PM side should carry `evidenceRef` + relation; claims carry confidence/status.
- An LLM must not freely populate authoritative relationships (`item:S8-C13`); Host-only writes and structured endpoints (`pm-api` knowledge-link validation, claim evidence refs) keep authorship attributable.
- Resource separation: a link must never implicitly grant access to either entity (`item:S8-C15`); BI read uses a principal with `bi.read` (`bi-read.mjs:31-40`), PM read scopes by project and linked entity; PM proxy must never send tokens to the browser.
- `claim` text is one atomic statement; evidence is referenced by id, not embedded as prose; high-confidence assertions still require evidence and independent gate before `verified`.
- **"Verified" in PM** means independently gate-approved + verified evidence; **"verified" in BI** currently means `evidence.status='observed'` for a passage (all 177) — the two must not be conflated in the UI. BI claims are draft; linking to a BI claim is provenance, not proof.

### 4.5 Continuity gaps today

- 0033 not applied: no `claim`/`claim_evidence`/`knowledge_link`/`reward_event` rows.
- Pilot has 0 goals, so project→goal→task→claim→deliverable continuity is only formable once G-139 and T-665..T-670 exist.
- No Worker path sets `claim.status='verified'` from a gate; API accepts caller `status` (pm-api `handleClaim` allows `status` in body) — recommend restricting verified to Host/reviewer/gate-derived.
- No stage history beyond focus row + `board_event`; stage does not gate tasks.
- 78 deliverables exist but are legacy-import rows with 0 approved; they are not linked to goals or BI nodes.
- BI is a separate D1; cross-DB referential integrity is validated in code at link time (`noteNodeExists`), not by FK; a BI node could later change status without the link knowing.

---

## 5. (d) Proposed `knowledge_link` seed rows (25 nodes / 20 claim IDs)

### 5.1 Verified node and claim inventory

Verified live against `platform-economics-bi` at 2026-12-16T22:41Z with one `IN (...)` query per set:

- **25/25 nodes** exist in `nodes` (20 `item:*` claim-backed nodes + 5 `topic:pe:*` concepts; 5 topic nodes also checked individually: all `node_type='concept'`, `status='active'`).
- **20/20 BI claim IDs** exist in `claims` (`claim:S8-C07`, `S8-C09`, `S8-C13`, `S8-C14`, `S8-C15`, `S8-C18`, `S8-D01`, `S8-X01`, `S8-X03`, `S8-X05`, `S8-E03`, `S1-C03`, `S1-C07`, `S1-C08`, `S1-C09`, `S1-C10`, `S1-D01`, `S5-C01`, `S7-D04`, `S2-C01`).
- **20/20 evidence IDs** cited in row evidence (`evidence:S8-C07`, `S8-C09`, `S8-C13`, `S8-C14`, `S8-C15`, `S8-C18`, `S8-D01`, `S8-E03`, `S8-X01`, `S8-X03`, `S8-X05`, `S1-C03`, `S1-C07`, `S1-C08`, `S1-C09`, `S1-C10`, `S1-D01`, `S5-C01`, `S7-D04`, `S2-C01`) exist in `evidence` with `evidence_kind='passage'`, `evidence_status='observed'`; all 20 claim IDs match their `node_id` (`claim:S8-C07` ↔ `item:S8-C07`, etc.).
- All 20 claim-backed nodes have the matching `claim:S*` id and a `supported_by` edge to `evidence:S*` (e.g. `item:S8-C07 --supported_by--> evidence:S8-C07 --evidence_from_passage--> passage:S8-C07 --passage_from_source--> source:S8`).
- `item:S8-X01`, `S8-X03`, `S8-X05` are claim rows of `claim_kind='example'`, `item:S8-E03` is `explanation`, `item:S8-D01` is `claim`; all are `item:*` claim nodes. `item:S8-C13/C15` have no `about_topic` row in the sample; they are still valid claim nodes.
- Topic nodes: `topic:pe:governance` (edge from `item:S8-X01`), `topic:pe:outcome-verification` and `topic:pe:cost-accounting` (edges from `item:S1-C03`), `topic:pe:measurement-cohort` (edges from `item:S1-C01/C02/C07/D02`), `topic:pe:knowledge-graph` (edges from `item:S8-C01/C02/C03/C04/C19`).

### 5.2 Entity mapping (lead-accepted)

| Entity | ID used | Meaning |
|---|---|---|
| project | `proj-race-team` | pilot project (exists live) |
| goal | `G-139` | this work's goal (to be created; 0 goals in pilot today) |
| task | `T-665` | control-plane (0033, `/api/pm/*`, structured enforcement) |
| task | `T-666` | board-automation (sync, pause/wake, auto-dispatch, velocity samples) |
| task | `T-667` | desktop-ui (PM workspace, claims, knowledge, rewards status) |
| task | `T-668` | host-deploy (Shell Host proxy, WSL web deploy, live verification) |
| task | `T-669` | rewards/KG research (this research; knowledge-link seeding) |
| task | `T-670` | independent review |

`knowledge-links.json` rows carry the POST subset `{entityType, entityId, graph, nodeId, relation}` plus provenance `rationale`, `evidenceRef`, `biClaimId`. The pm-api knowledge-link handler allows only `id, entityType, entityId, nodeId, relation, graph, createdBy` and rejects unknown keys (`pm-api.mjs:1688-1698`), so the seed script must strip provenance fields. It also requires the entity to exist (`entityExists`) and the BI node to exist in `BI_DB` (`noteNodeExists`; `:1711-1713`), and returns 409 on duplicates. Create `G-139` and `T-665..T-670` before seeding; `claim:pm-*` entities are intentionally not in the JSON because the PM claims are not yet created.

### 5.3 The 25 links (one distinct node per row)

Short labels below are shortened human labels; the DB `nodes.label` is the first 100 chars of the claim title (e.g. `The design should comprise four interconnected graphs: knowledge (what is known, source, validity, d…`). Type is `nodes.node_type`; evidence is the `supported_by` evidence id and source locator.

| # | nodeId | type | BI claim ID | label (short) | entity → relation | evidence |
|---|---|---|---|---|---|---|
| 1 | `topic:pe:outcome-verification` | concept | — | Topic: pe:outcome-verification | `proj-race-team` → targets | topic; `claim:S1-C03`, `evidence:S1-C03` (S1 §01) |
| 2 | `topic:pe:cost-accounting` | concept | — | Topic: pe:cost-accounting | `proj-race-team` → targets | topic; `claim:S1-C03`, `claim:S1-C08` |
| 3 | `item:S8-C18` | claim | `claim:S8-C18` | Build the graph; keep D1 as initial authoritative storage; structured, versioned, permission-aware, evidence-backed | `proj-race-team` → publishes | `evidence:S8-C18` (S8 §7) |
| 4 | `item:S8-C07` | claim | `claim:S8-C07` | Four interconnected graphs: knowledge, governance, execution, economic | `G-139` → defines | `evidence:S8-C07` (S8 §3) |
| 5 | `topic:pe:governance` | concept | — | Topic: pe:governance | `G-139` → targets | topic; edge from `item:S8-X01` (`claim:S8-X01`) |
| 6 | `item:S8-C14` | claim | `claim:S8-C14` | Every relationship must carry an evidence classification | `G-139` → targets | `evidence:S8-C14` (S8 §6) |
| 7 | `item:S8-C09` | claim | `claim:S8-C09` | Relational schema: nodes, edges, node_versions, edge_versions, evidence, execution_events, requirements, gate_results, economic_events, reward_events | `T-665` → derived-from | `evidence:S8-C09` (S8 §4) |
| 8 | `item:S8-C15` | claim | `claim:S8-C15` | Graph edges respect resource separation; no implicit permission | `T-665` → supports | `evidence:S8-C15` (S8 §6) |
| 9 | `item:S8-X03` | example | `claim:S8-X03` | Edge record: edge_id, source, relationship, target, domain, workflow_id, evidence_ref, status, version | `T-665` → defines | `evidence:S8-X03` (S8 §4 D1 schema) |
| 10 | `item:S8-D01` | claim | `claim:S8-D01` | Relationship statuses: observed, declared, derived, inferred, verified, rejected, superseded | `T-665` → derived-from | `evidence:S8-D01` (S8 §6 caution) |
| 11 | `item:S8-E03` | explanation | `claim:S8-E03` | Each completed assignment enriches relationships among resources, decisions, dependencies, human intervention, costs, outcomes, agent performance | `T-666` → supports | `evidence:S8-E03` (S8 §7) |
| 12 | `topic:pe:knowledge-graph` | concept | — | Topic: pe:knowledge-graph | `T-667` → derived-from | topic; `claim:S8-C02`, `S8-C08`, `S8-C18` |
| 13 | `item:S8-X05` | example | `claim:S8-X05` | Graph questions incl. model with lowest cost per verified outcome | `T-667` → derived-from | `evidence:S8-X05` (S8 §5 graph questions) |
| 14 | `item:S8-X01` | example | `claim:S8-X01` | Flow: Business Objective → Requirements → Research → Dependencies → Planning → Execution → Review → Verified Outcome → Economic Reward; Governance affects; Reward feeds Performance History/Agent Selection | `T-668` → publishes | `evidence:S8-X01` (S8 §1 flow) |
| 15 | `item:S1-C03` | claim | `claim:S1-C03` | Count verified outcome once after independent acceptance + observation window; all-in workflow costs; only realized/redeployed savings | `T-669` → derived-from | `evidence:S1-C03` (S1 §01) |
| 16 | `item:S5-C01` | claim | `claim:S5-C01` | Imperfect reward proxy over-optimized degrades ground truth (Goodhart) | `T-669` → derived-from | `evidence:S5-C01` (S5 Abstract) |
| 17 | `item:S1-C07` | claim | `claim:S1-C07` | Reward targets absolute cohort improvements; each term capped ±100% target; weights sum 100 | `T-669` → derived-from | `evidence:S1-C07` (S1 §02) |
| 18 | `item:S1-D01` | claim | `claim:S1-D01` | Reward score = weighted sum of change toward objective ÷ target; ratio bounded −1..+1 | `T-669` → derived-from | `evidence:S1-D01` (S1 §02) |
| 19 | `topic:pe:measurement-cohort` | concept | — | Topic: pe:measurement-cohort | `T-669` → defines | topic; `claim:S1-C01/C02/C07/D02` |
| 20 | `item:S1-C09` | claim | `claim:S1-C09` | Release requires independent review complete, observation window closed, lower 95% CI on net gain > 0 | `T-670` → supports | `evidence:S1-C09` (S1 §03 Apply release conditions) |
| 21 | `item:S1-C10` | claim | `claim:S1-C10` | Candidate must preserve acceptance, meet stress ceiling, reach 90% verified completion, pass checks, positive net gain/reward; positive decision qualifies for review only | `T-670` → supports | `evidence:S1-C10` (S1 §03 Apply release conditions) |
| 22 | `item:S8-C13` | claim | `claim:S8-C13` | An LLM should not freely populate authoritative relationships from its own reasoning | `T-670` → supports | `evidence:S8-C13` (S8 §6) |
| 23 | `item:S1-C08` | claim | `claim:S1-C08` | Dollars are the primary economic measure; reward points reflect management preferences | `T-669` → derived-from | `evidence:S1-C08` (S1 §02) |
| 24 | `item:S7-D04` | claim | `claim:S7-D04` | Tool productivity = correct answers / total tool calls | `T-669` → derived-from | `evidence:S7-D04` (S7 Abstract); `claim:S7-E01` |
| 25 | `item:S2-C01` | claim | `claim:S2-C01` | Existing evaluation measures isolated technical performance, not economic contribution in workflows | `T-669` → derived-from | `evidence:S2-C01` (S2 Abstract) |

Relation counts: `targets` 4, `supports` 5, `defines` 3, `derived-from` 11, `publishes` 2. Entity counts: project 3, goal 3, T-665 4, T-666 1, T-667 2, T-668 1, T-669 8, T-670 3. Every one of the 25 nodes appears exactly once; 20 rows carry a `biClaimId` (matching `claim:S*`); the 5 topic rows have `biClaimId: null`.

### 5.4 Proposed PM claims to seed alongside the links (not in knowledge-links.json)

One atomic statement per row; create via `POST /api/pm/claim` with `evidence` refs, then optionally link to the BI claim nodes (`claim` entity → `derived-from`). These are proposals, not verified claims; status starts `proposed`.

| Proposed claim ID | claimType | Statement | Evidence refs |
|---|---|---|---|
| `claim:pm-reward-validated-outcomes` | requirement | "PM reward events record only terminal gate outcomes; a validated outcome requires gate_result approve by an independent reviewer plus at least one verified evidence row on a clean same-role-version cohort; activity, speed and tool counts are never reward inputs." | `platform-economics-bi:evidence:S1-C03`; `evidence:S5-C01`; `evidence:S7-D04`; `evidence:S2-C01`; `rule:rule.core.rank_cost_per_validated_outcome@1` |
| `claim:pm-cost-unknown-not-zero` | constraint | "Cost per validated outcome is unknown until task-attributed cost telemetry exists; missing cost must not be coerced to zero or ranked as best." | `platform-economics-bi:evidence:S1-C03`; `evidence:S1-C08`; `rule:rule.trap.goodhart_scoring@1` |
| `claim:pm-kg-continuity` | finding | "PM continuity uses structured claims and knowledge_link rows to existing BI nodes with an evidence classification; authoritative relations are Host-written and never LLM-authored; verified claims link to the independent gate and verified evidence." | `platform-economics-bi:evidence:S8-C07`; `evidence:S8-C09`; `evidence:S8-C14`; `evidence:S8-C13`; `evidence:S8-C15`; `evidence:S8-D01` |
| `claim:pm-no-points-until-approved` | decision | "No reward points, weights, targets or release thresholds are emitted until the owner approves them; S1 examples and the 90%/95%-CI values remain candidate, not policy." | `platform-economics-bi:evidence:S1-C07`; `evidence:S1-D01`; `evidence:S1-C10`; `evidence:S1-C09`; `evidence:S1-L02` |

These four are not required to seed `knowledge_link` rows (their target entities would need to exist first); they are offered so the claims panel and idea→research continuity can be populated with the same evidence chain. If created with explicit IDs, the lead may add `knowledge_link` rows `claim:<id> → derived-from → item:<node>`.

### 5.5 How the links make continuity visible

- `proj-race-team` → targets outcomes/cost + publishes the graph recommendation and flow = the **idea/publish** anchors.
- `G-139` → defines the four graphs, targets governance/evidence-classification = the **plan** anchor.
- `T-669` → derives design from S1/S5/S7/S2 and defines the measurement cohort = **research**.
- `T-665` → derives schema/status vocabulary and supports permission-aware/authority rules = **plan/build**.
- `T-666` → supports execution-enrichment = **build**.
- `T-667` → exposes the knowledge graph and cost-per-outcome question = **review visibility/publish**.
- `T-668` → publishes the live end-to-end flow = **publish**.
- `T-670` → supports release/review conditions and the no-LLM-authority rule = **review**.

The dashboard can render this as entity → linked BI node (label/type/relation) → claim/evidence/source chain; the rewards panel's CPVO question is `item:S8-X05` and the evidence classification is `item:S8-C14`.

---

## 6. (e) Open questions, unknowns and decisions needed

**Owner decisions (cannot be derived):**
1. **Verified evidence path:** first validated outcome requires P3 `repo_binding`/`task_binding`/`evidence_identity` rows (all 0) or an owner-approved alternative definition. Is the P3 operator path authorised for one controlled task this lap?
2. **Observation window:** value and policy; may a validated outcome be counted before a window is configured? `reward_event.observation_window_seconds` is currently null.
3. **Failure-class taxonomy:** owner-approved vocabulary; current proposal is minimal gate-derived mapping (`gate:return`, `gate:block`, `gate:escalate`, `evidence:verified_missing`, `unclassified`).
4. **Reward formula/weights/targets/release thresholds:** none approved. S1's ±100% cap, weights summing 100, 90% verified completion, lower-95%-CI > 0, P90 and reward-score formula remain candidate examples (`S1-L02`, `S1-L03`, `S1-C11`); `reward-design.json` sets them null.
5. **Quality score for non-onboarding tasks:** no approved formula; onboarding completeness (0–100) is the only active score; confirm the 0–100→0–1 conversion and whether it applies to research tasks.
6. **`done` vs validated policy:** should pilot `done` require a gate approve (currently any evidence row suffices), or is done-without-gate allowed and shown as unvalidated?
7. **Cohort key:** `roleId@roleVersion` (recommended) vs `role_version` + optional role filter (existing leaderboard).
8. **Ledger authority:** confirm `reward_event` canonical, `agent_runs.validatedOutcome` derived from it, and `agents.validated_*` remain projections; confirm whether non-validated outcomes are recorded as events or only validated ones.
9. **Known-unknown/unknown-cost semantics for low sample:** confirm whether CPVO is reported on costed validated events only with coverage, or withheld until all validated events in the cohort have cost.

**Telemetry/implementation gaps (not owner policy but required for measurement):**
10. Cost telemetry: no `agent_runs`, no task link on `agent_runs`, no LLM/tool cost feed; all `agents.total_cost_usd=0`. Who records cost, from what provider boundary, attributed how across shared sessions/tasks?
11. Verified evidence: no Worker writer for P3 tables; `/api/pm/evidence` refuses verified; evidence append-only. Need a governed path (or P3 implementation) and a subject_digest↔evidence.digest binding convention (currently any 64-hex passes in `recordGateResult`).
12. `reward_event`/`byOutcome` in `pm-api.mjs` needs `escalated` and rewards-design status; `loadRewards` currently initialises only validated/returned/blocked and `design:null`.
13. `agents.mjs` zero-cost default and caller-supplied `validatedOutcome`; proposed mapping `agent_runs.gate_result ∈ {pass,fail,none}` vs `gate_result.outcome`.
14. `claim.status='verified'` authority; Host/reviewer/gate-derived transition vs caller-supplied.
15. Stage history: only `project_focus` + `board_event` project/focus_set; no stage-gating or stage transition table.
16. BI read: no dedicated node-by-id operation in `/api/bi/read/*` (search/claim/vertical/rules/template/product/weight-profile/boost-state); the PM dashboard reads `BI_DB` directly and links are validated by `noteNodeExists`. Note BI nodes can change status independently of PM links.
17. BI evidence quality: 177/177 claims draft, 0/10 source bodies verified, 20/20 rules draft, 0 `v_active_rules`; S8 is expert input not authority (`S8-L02`); S1 figures hypothetical (`S1-L01`); causation requires evidence (`S8-L01`). Knowledge links are provenance, not verified outcomes.

---

## 7. Verification and reproduction

Read-only SQL used (all via `d1_studio`; no writes):

```sql
-- BI counts / model
SELECT (SELECT count(*) FROM claims) claims, (SELECT count(*) FROM evidence) evidence,
       (SELECT count(*) FROM nodes) nodes, (SELECT count(*) FROM edges) edges,
       (SELECT count(*) FROM node_versions) node_versions, (SELECT count(*) FROM edge_versions) edge_versions;
SELECT node_type, count(*) FROM nodes GROUP BY node_type ORDER BY 2 DESC;
SELECT edge_type, count(*) FROM edges GROUP BY edge_type ORDER BY 2 DESC;
SELECT claim_kind, status, count(*) FROM claims GROUP BY claim_kind, status;
SELECT evidence_kind, evidence_status, count(*) FROM evidence GROUP BY evidence_kind, evidence_status;

-- 25 nodes verified (returned 25 rows; 5 topics checked individually as concept/active)
SELECT id, node_type, label FROM nodes WHERE id IN
 ('item:S8-C07','item:S8-C09','item:S8-C13','item:S8-C14','item:S8-C15','item:S8-C18','item:S8-X01','item:S8-X03','item:S8-X05','item:S8-D01','item:S8-E03',
  'item:S1-C03','item:S1-C07','item:S1-C08','item:S1-C09','item:S1-C10','item:S1-D01','item:S5-C01','item:S7-D04','item:S2-C01',
  'topic:pe:governance','topic:pe:outcome-verification','topic:pe:cost-accounting','topic:pe:measurement-cohort','topic:pe:knowledge-graph');

-- 20 BI claim IDs / 20 evidence IDs / 20 claim-node mappings verified (20/20, 20/20, 20/20)
SELECT count(*) FROM claims WHERE id IN ('claim:S8-C07','claim:S8-C09','claim:S8-C13','claim:S8-C14','claim:S8-C15','claim:S8-C18','claim:S8-D01','claim:S8-X01','claim:S8-X03','claim:S8-X05','claim:S8-E03','claim:S1-C03','claim:S1-C07','claim:S1-C08','claim:S1-C09','claim:S1-C10','claim:S1-D01','claim:S5-C01','claim:S7-D04','claim:S2-C01');

-- Live reward compute (all zero/unknown)
SELECT (SELECT count(*) FROM gate_result) gate_results, (SELECT count(*) FROM gate_result WHERE outcome='approve') gate_approve,
       (SELECT count(*) FROM evidence WHERE verification='verified') evidence_verified,
       (SELECT count(*) FROM evidence WHERE verification='unverified') evidence_unverified,
       (SELECT count(*) FROM task WHERE project_id='proj-race-team' AND status='done') pilot_done,
       (SELECT count(*) FROM agent_runs) agent_runs,
       (SELECT ROUND(COALESCE(SUM(total_cost_usd),0),4) FROM agents) agents_total_cost_usd;
SELECT * FROM v_repo_authority_divergence;  -- identified_evidence 0, verified_evidence_unidentified 0, legacy_import_tasks 678, legacy_import_evidence 98
```

Artifact validation:

```bash
wsl -d Ubuntu-24.04 -- bash -lc 'cd /home/jason/src/AI-OS-Governance/docs/research/pm-rewards-kg && node -e "
const fs=require(\"fs\");
const links=JSON.parse(fs.readFileSync(\"knowledge-links.json\",\"utf8\"));
const design=JSON.parse(fs.readFileSync(\"reward-design.json\",\"utf8\"));
console.log(\"links\",links.length,\"nodes\",new Set(links.map(l=>l.nodeId)).size,\"claims\",new Set(links.map(l=>l.biClaimId).filter(Boolean)).size,\"design\",design.schema);
"'
```

Expected: `links 25 nodes 25 claims 20 design pm_reward_design@1`.

**Limitations:** no authenticated live Worker calls were made (no tokens were read or printed); `/api/leaderboard`, `/api/agents`, `/api/pm/bootstrap` unauthenticated all return 401 before dispatch, so `/api/pm/*` route presence is inferred from the repo/root endpoint list, not probed with credentials. 0033/pm-api changes were in progress during research (untracked `db/0033_pm_control_plane.sql`, `workers/findings/src/pm-api.mjs`, `scripts/test-pm-control-plane-sql.mjs`); line citations for those files are as read during the window and the amended reward field list is from the lead's message. No database writes, no schema changes, no secrets in artifacts.

---

## 8. Source index (key evidence)

**Live DB (read-only, 2026-12-16T22:41Z):**
- BI `platform-economics-bi`: 1133 nodes / 1835 edges / 177 claims (all draft) / 177 evidence (observed passages) / 177 citations / 20 draft rules / 10 sources (0 body-verified) / 2 ingestion runs; node/edge type distributions above.
- Governance `race-team-findings`: pilot 24 tasks (11 done/10 assigned/3 blocked, 0 goals), 78 deliverables (0 approved), 98 evidence (0 verified), 0 gate_result, 2 policy decisions, 0 agent_runs, 7 agents (0 cost), 0 P3 identity rows, 33 board_event, automation config enabled/pilot/WIP 5-25, cursor 0.

**Rules / plan:**
- `db/seeds/0017-governance-rules.seed.json`: `rule.core.rank_cost_per_validated_outcome@1` (:65), `rule.core.no_self_performance_write@1` (:47), `rule.trap.goodhart_scoring@1` (:1559), `rule.trap.board_contamination@1` (:1577), scoring rules (:3197-3375), velocity rules (:5015-5141), goal/observed/parity (:6037-6091).
- `printed/AGENTS.md`: §3 (:29-36), §4 (:38-45), §54 (:488-495).
- `core/ai-os-core-plan.v1.json`: invariants/unknown≠zero (:98-110), velocity (:111-156), C5 scope (:338-355).
- `db/0025_work_record.sql`: tables (:7-204), state machine (:208-220), done-evidence triggers (:222-235), append-only (:266-282), audit triggers (:284-308).
- `db/0028_repo_authority.sql`: worktree/task_binding (:7-42), evidence_identity (:48-65), legacy classification (:80-94), identity guards (:165-184), views/divergence (:188-242).
- `db/0033_pm_control_plane.sql`: focus/timeline (:27-49), velocity (:54-76), seats/commands (:83-115), claims (:120-141), knowledge_link (:146-156), reward_event (:158-175), indexes (:180-199), velocity seed (:204-207), triggers (:212-270).
- `db/0016_governance_onboarding_scoring.sql`: score definition/view (:1-80); live `governance_score_definitions` row `score/onboarding-research-completeness@1`, thresholds 100/90/70/40/0.

**Worker / scripts:**
- `workers/findings/src/agents.mjs`: fairness/run classes (:6-10), rankable (:29-31), profile/averages/ranking (:33-101), recordAgentRun (:133-192), leaderboard (:223-246), Host-only tools/routes (:317-334,352-359), `/api/leaderboard` default min sample 3 (:372-374).
- `workers/findings/src/board-api.mjs`: transitions (:11-19), command/done evidence (:119-196), approvals (:272-316), routes (:332-420).
- `workers/findings/src/approval-routing.mjs`: reviewer position (:296-310), self-review refusal (:604-606,662), recordGateResult (:642-688), route (:818).
- `workers/findings/src/pm-api.mjs`: rewards loader (:596-622), knowledge links/load (:638-692), evidence (:1465-1526; verified refusal :1496), claim (:1528-1620), knowledge link validation (:1684-1729), route table (:2228-2240).
- `workers/findings/src/bi-read.mjs`: principal/scope (:31-40), operation map (:230-242,264-279).
- `workers/findings/src/index.mjs`: root endpoint list (:352), auth gate (:368), route dispatch (:369-377).
- `workers/findings/migrations/0002_agents_messages.sql` (:40 cost default), `0003_identity_versioning.sql` (:10-15).
- `docs/plans/P1-WORK-RECORD.md` (:1-72), `docs/plans/P3-REPO-AUTHORITY-LAP0.md` (:1-60).
- BI evidence/source IDs: `evidence:S8-C07` (S8 §3 four graphs), `evidence:S8-C09` (S8 §4 D1 schema), `evidence:S8-C14` (S8 §6 evidence classification), `evidence:S8-C18` (S8 §7 build the graph), `evidence:S1-C03` (S1 §01), `evidence:S1-C07` (S1 §02), `evidence:S1-D01` (S1 §02), `evidence:S1-C09`/`S1-C10` (S1 §03 release conditions), `evidence:S5-C01` (S5 Abstract), `evidence:S7-D04` (S7 Abstract), `evidence:S2-C01` (S2 Abstract).
