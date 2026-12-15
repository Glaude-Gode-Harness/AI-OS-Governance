# Onboarding / Research Score — structured completeness rating

**Status:** active in the governance DB (migration 0016)  
**Captured:** 2026-12-15T10:58Z  
**Score definition:** `score/onboarding-research-completeness@1`  
**Records:** migration `cloudflare/findings/migrations/0016_governance_onboarding_scoring.sql`,
seed `governance/seeds/0016-governance-onboarding-scoring.seed.{json,sql}`, applied to D1
`fdfa0143-9dff-4868-b8aa-b65d7da51023` in the Glaude Gode account.

This is the rule: **the onboarding/research step is rated by a structured completion score,
not by an agent review.** The agent does not have to answer everything in the first five
minutes; it has **slots to fill with structured answers**. The score rises as slots are
filled correctly, so the agent is naturally driven to complete the questionnaire.

---

## 1. Why this exists

- A prose interview loses structure and leaves the researcher searching the internet,
  the planner guessing, the reviewer without criteria and the coding agent stuck.
- Structured slots make conversation data valuable: when a conversation answers a
  question, the agent records it against that question immediately with its shape and
  evidence.
- Partial answers are allowed. Unanswered slots stay visible as `unanswered`, and the
  completion score makes the gap explicit.

## 2. The data you need and its shape

The question set is `qset/project-onboarding@1` — 23 required questions in
`governance_stage_questions`, each with:

| Field | Purpose |
|---|---|
| `id`, `ordinal`, `question` | the slot (`q.onboarding.01` … `q.onboarding.23`) |
| `concern_id` | the concern the question answers (e.g. `concern.capabilities.required`) |
| `stage` | `pre_research` (onboarding / research onboarding) |
| `answer_type`, `answer_schema` | structured shape the answer must take (`json`, `list`, `text`, …) |
| `required` | required for the onboarding gate |
| `weight` | scoring coefficient from the concern severity (blocking 3, major 2, minor 1, advisory 1). Weight is a coefficient only: severity is authoritative and read from `governance_concerns.severity_if_missing` via `concern_id`; **minor and advisory both intentionally weigh 1**, so never infer severity from weight. |
| `min_local_sources`, `min_external_sources`, `allow_unknown` | evidence rules for a complete answer |
| `gate_id` | `gate.project-onboarding@1` |

Dependency graph: `governance_question_dependencies` (30 edges) — answers must respect
dependencies (e.g. selected integrations before capabilities; runbooks before skills).

An answer is a `governance_stage_results` row:

```json
{
  "project_id": "prj_…",
  "question_id": "q.onboarding.04",
  "concern_id": "concern.capabilities.required",
  "stage": "pre_research",
  "status": "answered",
  "outcome": "accept",
  "reason_code": "evidence_sufficient",
  "answer_json": "{\"capabilities\":[{\"capabilityId\":\"cap.hostmaster\",\"exists\":false}]}",
  "local_sources": ["capabilities/watchdog-capabilities.v1.json#L1-L40"],
  "external_sources": [],
  "unknowns": [],
  "actor": "rt/planner",
  "timestamp_utc": "2026-12-15T10:58:00Z",
  "subject_digest": "sha256:…"
}
```

Rules:

- `status` ∈ `unanswered | answered | blocked | routed`; `outcome` ∈
  `accept | block | return | escalate` (required when answered).
- `outcome=accept` requires at least `min_local_sources` local sources (currently 1 for
  every onboarding question), `min_external_sources` external sources, no unresolved
  `unknowns` (unless the question allows unknown), and a non-empty `answer_json`.
- `answer_json` must follow the question's `answer_schema`.
- **Never a secret value** in `answer_json`, sources or unknowns. Credentials are refs.
- **Project row first.** A project row must exist in `governance_onboarding_projects` before
  a `governance_stage_results` row is written. Triggers `trg_gsr_require_project_insert` and
  `trg_gsr_require_project_update` reject orphan results; the score and gate views only see
  registered projects. `governance_orphan_stage_results_v` must always be empty.
- **History is trigger-maintained.** Corrections use `UPDATE` / `UPSERT`
  (`INSERT ... ON CONFLICT DO UPDATE`), never `DELETE` + `INSERT`. The `AFTER UPDATE` and
  `AFTER DELETE` triggers archive the superseded row in
  `governance_stage_results_history` with `operation`, `superseded_at`, `superseded_by`
  and `new_subject_digest`. History is append-only, so no prior answer or evidence is lost.
- The project row itself cannot be deleted while it has stage results; archive it with
  `status='archived'` instead.

## 3. The score (deterministic, no agent review)

For each required question on a project:

- **accepted** = `status='answered' AND outcome='accept'`
- **complete** = accepted **and** evidence rules pass **and** structured answer present
- each question carries its `weight`; the onboarding set today totals **58 points**
  (12 blocking × 3 + 11 major × 2). **Weight is not severity:** severity is read from
  `governance_concerns.severity_if_missing` via the question's `concern_id`; `minor` and
  `advisory` both intentionally weigh 1, so severity must never be inferred from weight.
  The score definition records this in `formula_json.weight_semantics` and
  `formula_json.severity_source`.

```
coverage_percent     = 100 × Σ(weight of accepted) / Σ(weight)
completeness_percent = 100 × Σ(weight of complete) / Σ(weight)
```

**Rating bands** (`thresholds_json`): `complete` = 100, `strong` ≥ 90, `partial` ≥ 70,
`weak` ≥ 40, otherwise `empty`.

**Gate:** `gate.project-onboarding@1` passes only when all 23 required questions are
accepted **and complete** (100% completeness). It blocks research, planning, review,
coding and publishing.

**Computed by SQL, not by an agent:**
- live view `governance_onboarding_score_v` (per project: total questions, max points,
  accepted points, complete points, coverage %, completeness %, rating)
- live gate view `governance_onboarding_status_v` (unanswered / accepted / complete
  counts, completeness %, `onboarding_gate_status` pass/fail)
- snapshots in `governance_stage_scores` (project, stage, metric, agent, points,
  percentages, rating, formula version, digest, computed_at)

Example: one answer loses its local source → completeness 96.55% (`strong`) and the
onboarding gate returns `fail`; the missing slot is explicit rather than hidden.

## 4. Validation is structured — no agent review

- The "review" of onboarding/research is **data validation**: schema validation of
  `answer_json`, required evidence presence, no-forbidden-unknowns, non-empty structured
  answer, dependency order, and gate computation. It is deterministic and repeatable.
- No LLM reviewer scores the step. There is no prose verdict to interpret.
- A failing check sets the result to `block`/`return`/`unanswered` with a typed
  `reason_code` and records unknowns; the agent fills the gap and the score recomputes.
- The owner may sample records for quality; that is audit, not the rating.

## 5. How the agent is rated

- The onboarding/research agent's score for the step is the computed
  `onboarding_research_completeness` — e.g. `96.55` / `complete`.
- The host records this on the agent run as `quality_score` / evidence reference
  (host-only; the agent cannot self-report).
- Ranking remains **cost per validated outcome** as before; the onboarding score is the
  quality gate/evidence for that outcome, not a speed reward. An agent that fills slots
  with accepted, evidenced, structured answers earns a higher score and a valid outcome.

## 6. Recording answers during conversation

1. When the conversation answers one of the 23 questions, the agent immediately writes
   a `governance_stage_results` row for that `project_id` and `question_id` with the
   structured `answer_json` and evidence refs (source paths/URLs).
2. Missing pieces stay `unanswered`; the score shows exactly what is missing.
3. The agent continues filling slots; each accepted, evidenced answer raises
   `completeness_percent`.
4. When completeness reaches 100, the gate passes and research → planning → review →
   coding → publishing proceed with the same structured context.
5. Corrections UPDATE/UPSERT the result row with a new `subject_digest`; the database
   triggers archive the superseded row in `governance_stage_results_history` (operation,
   superseded_at, superseded_by, new_subject_digest). Never use DELETE + INSERT for a
   correction. Deleting a result is also archived as a `delete` history row.

## 7. Verification queries

```sql
-- definition and question weights
SELECT id, metric, version FROM governance_score_definitions;
SELECT weight, count(*) FROM governance_stage_questions
 WHERE question_set_id = 'qset/project-onboarding@1' GROUP BY weight;

-- live score for a project
SELECT * FROM governance_onboarding_score_v WHERE project_id = 'prj_…';
SELECT * FROM governance_onboarding_status_v WHERE project_id = 'prj_…';
```

## 8. Current state (measured 2026-12-15)

- D1 `fdfa0143-9dff-4868-b8aa-b65d7da51023` (account `6ebd6fd4…`, GlaudGode Governance)
  has the full schema through migration 0019 and the onboarding, scoring, rules and guard
  seeds applied. 416 governance rules; 43 tables; 7 guard/history triggers.
- Score definition `score/onboarding-research-completeness@1` present; 23 questions,
  30 dependencies, gate criteria require completeness 100; max points 58. The score
  definition carries `weight_semantics` and `severity_source`.
- Capability manifest row `cap.onboarding-research-score` added
  (`domain.harness`, `pre_research`, `authority=local`, `fallback=block`).
- **D1 gate exercise (2026-12-15, not a scratch database):**
  - fixture project `prj_gate_selftest` + 23 accepted answers, `q.onboarding.23` missing its
    local source → `completeness_percent = 96.55`, rating `strong`, gate `fail`,
    `complete_questions = 22`.
  - UPDATE of that answer's `local_sources` → `governance_stage_results_history` got an
    `update` row with old `local_sources = []` and the new digest; score `100` / `complete`;
    gate `pass`, `complete_questions = 23`.
  - orphan INSERT for an unregistered project was rejected with
    `governance_stage_results: project_id must exist in governance_onboarding_projects`;
    deleting the fixture project while results existed was rejected.
  - fixture removed after the test; `governance_orphan_stage_results_v` returned 0.
  - real onboarding project row seeded: `prj_glaude_gode_harness` (status `onboarding`,
    no answers yet, so its gate is still `fail` until the slots are filled).
- Local SQLite remains only a fast schema check; D1 is the authoritative exercise.
