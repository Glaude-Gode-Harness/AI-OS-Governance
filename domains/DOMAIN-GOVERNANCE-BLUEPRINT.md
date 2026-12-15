# Domain Governance Blueprint (DB-Driven, Non-Prose)

**Status:** Proposed working blueprint for approval  
**Date (project-local capture):** 2026-12-15 00:13 America/Los_Angeles  
**Scope:** AI OS, Harness, Plugins (Owner Install), Plugins (Marketplace)

---

## 1) Governance domains (separate enforcement lanes)

| Domain ID | Domain | Primary authority | Enforcement scope |
|---|---|---|---|
| `domain.ai_os` | AI OS product/go-to-market/workflow system | Owner + governed reviewer decision records | Vision, requirements, UX, customer journey, onboarding, role model, funnel readiness |
| `domain.harness` | DSH/Harness runtime and control plane | Host-only + reviewer decisions | Profiles, memory, focus/time, MCP wiring, DB migrations, runtime safety |
| `domain.plugins.owner_install` | Privileged plugin intake (owner-approved install) | Owner/Host gate + security review | Source trust, permissions, capability claims, compatibility, rollback |
| `domain.plugins.marketplace` | Marketplace-distributed plugins | Policy gate + publication review | Package quality, disclosures, docs, schema quality, compatibility, support policy |

**Rule:** each domain has independent runbooks, concern catalogs, gate criteria, and enforcement policy. No cross-domain implicit approval.

---

## 2) Required governance documents per domain

Each domain must have **its own** copy of each core document type.

1. `VISION.md` — vision + desired outcomes in structured fields.
2. `CAPABILITY-MANIFEST.json` — required capabilities, authority, fallback, blockers.
3. `CONCERNS.json` — normalized concern catalog (typed questions).
4. `STAGE-CONTRACTS.json` — stage-by-stage acceptance/blocked criteria.
5. `RUNBOOK-<stage>.json` for each stage:
   - research
   - planning
   - review
   - coding
   - publishing (when applicable)
6. `GATES.json` — gate checks, approvers, subject digests, outcomes.
7. `EVIDENCE-SCHEMA.json` — required local and external citations.
8. `DECISION-LEDGER.md/json` — approve/return/escalate/block records.

---

## 3) Non-prose operating contract (must-have)

All stage outcomes are typed records. No freeform-only completion.

## Outcome enum
- `accept`
- `block`
- `return`
- `escalate`

## Evidence enum
- `local_source_ref` (repo/db/workspace reference)
- `external_source_ref` (url/spec/doc reference)
- `unknown` (explicitly unresolved)

## Minimum per step record
```json
{
  "domainId": "domain.ai_os",
  "concernId": "concern.vision.defined",
  "stage": "research",
  "questionId": "q.vision.defined",
  "outcome": "accept",
  "reasonCode": "evidence_sufficient",
  "reasonText": "...",
  "localSources": ["docs/...#L1-L40"],
  "externalSources": ["https://..."],
  "unknowns": [],
  "actor": "rt/researcher",
  "timestampUtc": "2026-12-15T08:13:03.000Z",
  "subjectDigest": "sha256:..."
}
```

---

## 4) Stage pipeline model (parallel-friendly)

## Core stages
1. `research`
2. `planning`
3. `review`
4. `coding`
5. `publishing` (domain-dependent)

## Parallelization rule
- Work can fan out **by concern** in parallel.
- Within one concern, stages are sequential (research -> planning -> review -> coding -> publishing).
- A concern may not advance if predecessor stage outcome is not `accept`.

## Dependency key
```json
{
  "concernId": "concern.vision.defined",
  "stage": "planning",
  "dependsOn": [
    { "concernId": "concern.vision.defined", "stage": "research", "requiredOutcome": "accept" }
  ]
}
```

---

## 5) Concern model (your requirement, normalized)

## Concern schema
```json
{
  "concernId": "concern.vision.defined",
  "title": "Project vision and outcome clearly defined",
  "domainIds": ["domain.ai_os", "domain.harness"],
  "severityIfMissing": "blocking",
  "questions": {
    "research": "Is the project clearly defined with a clean vision and expected outcome or goal?",
    "planning": "Did research provide enough detail to produce a clear plan for the stated vision/outcome?",
    "review": "Does the plan clearly produce the stated vision/outcome with testable steps?",
    "coding": "Is implementation scope explicitly bound to the approved vision/outcome?",
    "publishing": "Does release/publication match approved scope and outcome claims?"
  },
  "requiredEvidence": {
    "localMin": 1,
    "externalMin": 0,
    "allowUnknown": false
  }
}
```

---

## 6) Initial concern catalog seed (from your examples)

| Concern ID | Title | Default severity |
|---|---|---|
| `concern.vision.defined` | Vision and expected outcome defined | blocking |
| `concern.resources.local_access` | Local repo/db/workspace access provided | blocking |
| `concern.dependencies.listed` | Dependency list provided/validated | major |
| `concern.credentials.working` | Working credentials provided | blocking |
| `concern.oss.scan` | Public OSS alternatives scanned | advisory |
| `concern.roles.requirements` | User/role requirements defined | major |
| `concern.filestructure.requirements` | File-structure requirements defined | major |
| `concern.schema.spec.requirements` | Schema/spec requirements researched and defined | blocking |
| `concern.design.direction` | Design schema/direction provided or researched | major |
| `concern.marketing.materials` | Marketing materials/specs available or researched | advisory |
| `concern.capabilities.required` | Required capabilities identified | blocking |
| `concern.vertical.role.journey` | Vertical, role, journey, desired outcome presented | major |
| `concern.funnel.plan` | Sales funnel plan exists or is created | advisory |
| `concern.onboarding.exists` | Onboarding process exists or is proposed | major |
| `concern.domain.provided` | Domain name provided | advisory |
| `concern.github.source_repo` | Source repo provided | major |
| `concern.github.destination_repo` | Destination repo provided | major |

---

## 7) Capabilities manifest contract (per domain)

Each domain must declare required capabilities before stage execution:

```json
{
  "domainId": "domain.plugins.owner_install",
  "requiredCapabilities": [
    {
      "capabilityId": "cap.repo.read",
      "requiredAtStages": ["research", "planning", "review", "coding"],
      "authority": "local",
      "fallback": "block"
    },
    {
      "capabilityId": "cap.host.admin_request",
      "requiredAtStages": ["publishing"],
      "authority": "host-only",
      "fallback": "escalate"
    }
  ]
}
```

If a required capability is missing at stage start -> stage result must be `block` with `reasonCode=missing_capability`.

---

## 8) MCP and DB enforcement model

## Required DB entities
- `governance_domains`
- `governance_concerns`
- `governance_stage_questions`
- `governance_capability_manifests`
- `governance_stage_results`
- `governance_gate_results`
- `governance_decisions`
- `governance_unknowns`
- `governance_agent_memory_configs`
- `governance_design_configs`

## Ownership rule (authoritative record)

Governance DB is the system of record for:

1. capability manifests
2. agent memory configuration records
3. design configuration records

File exports (`*.json`, `*.md`) are projections for review and portability, not authority. If a file and DB differ, DB wins and the drift must be reported.

## Required MCP tool classes
1. Domain registry tools (`domain_get/list`)
2. Concern registry tools (`concern_get/list/upsert`)
3. Stage Q&A tools (`stage_answer_submit`, `stage_result_get/list`)
4. Capability verification tools (`capability_check`, `capability_manifest_get`)
5. Gate tools (`gate_run`, `gate_result_get`)
6. Decision tools (`decision_record`, `decision_get/list`)

No stage completion without DB record + evidence payload.

---

## 9) Runbook step template (per stage, per domain)

```json
{
  "runbookId": "rb/domain.ai_os/research@v1",
  "steps": [
    {
      "stepId": "s1.load_focus",
      "question": "Is active focus present and approved for this domain?",
      "requiredCapability": "cap.focus.read",
      "onAccept": "continue",
      "onBlock": "stop"
    },
    {
      "stepId": "s2.answer_concern_q",
      "question": "Answer concern question with local/external evidence references.",
      "requiredCapability": "cap.repo.read",
      "onAccept": "record_result",
      "onBlock": "record_block_and_stop"
    }
  ]
}
```

---

## 10) Governance mapping workflow (reference -> harness)

For each imported AI OS reference rule:

1. Classify domain (`ai_os`, `harness`, `plugins.owner_install`, `plugins.marketplace`).
2. Map to existing harness authority record (AGENTS/memory/DB/runbook/policy).
3. Assign disposition:
   - `adopt`
   - `adapt`
   - `reject`
4. Bind implementation target:
   - DB schema
   - MCP tool
   - runbook step
   - gate
   - docs repo section
5. Record reviewer decision with subject digest.

---

## 11) Immediate implementation sequence (recommended)

1. Approve this blueprint schema and domain model.
2. Create separate governance docs repo under `Glaude-Gode-Harness`.
3. Seed repo with four domain folders and required doc set.
4. Implement DB tables for domain/concern/stage-result model.
5. Implement MCP tools for concern Q&A and gate recording.
6. Load initial 17 concern seeds from this document.
7. Run one pilot concern end-to-end across all stages.
8. Enforce `no DB record -> no stage completion`.

---

## 12) Definition of done for this slice

- Four domains exist as first-class DB records.
- Each domain has runbooks for research/planning/review/coding/(publishing where needed).
- Stage outputs are accepted only via typed DB records with evidence references.
- Concern fan-out can execute in parallel; per-concern stage order is enforced.
- Decision ledger supports `accept/block/return/escalate` only.
- Governance docs repo contains the approved, versioned domain packs.
