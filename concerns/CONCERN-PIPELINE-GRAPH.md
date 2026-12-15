# Concern Pipeline Graph (Research Onboarding -> Planning -> Coding)

## Stage role update

- **Planning agent doubles as Research Onboarding agent**:
  - owns `pre_research` concern intake
  - validates capability/credential/dependency readiness
  - opens concern records before research starts

---

## Graph (domain-agnostic stage flow)

```mermaid
flowchart LR
    A[pre_research\n(onboarding concerns)] --> B[research]
    B --> C[pre_planning\n(research quality gate)]
    C --> D[planning]
    D --> E[review]
    E --> F[pre_coding\n(implementation readiness gate)]
    F --> G[coding]
    G --> H[publishing/release]

    A --> A1[Vision + outcome defined]
    A --> A2[Access + credentials + MCP ready]
    A --> A3[Dependencies + constraints listed]
    A --> A4[Customer/role/journey defined]
    A --> A5[Compliance/security baseline]

    C --> C1[Requirements completeness]
    C --> C2[Architecture constraints validated]
    C --> C3[Integration contracts known]
    C --> C4[Risk/assumptions tracked]
    C --> C5[Go/no-go planning readiness]

    F --> F1[API/schema/contracts frozen]
    F --> F2[Test strategy + gates approved]
    F --> F3[Infra/env/CI/CD ready]
    F --> F4[Security/observability/rollback ready]
    F --> F5[Migration/release controls ready]
```

---

## Cross-stage concern propagation

Each concern is one durable record with stage-specific answers.

```mermaid
flowchart TB
    X[concern_id] --> RQ[research_question]
    X --> PQ[planning_question]
    X --> CQ[coding_question]
    RQ --> RR[research_result]
    PQ --> PR[planning_result]
    CQ --> CR[coding_result]
    RR --> G1[gate: pre_planning]
    PR --> G2[gate: pre_coding]
    CR --> G3[gate: release]
```

---

## Concern status model (no prose-only completion)

Required outcomes per stage: `accept | block | return | escalate`

Required evidence payload:
- `localSources[]`
- `externalSources[]`
- `unknowns[]`
- `reasonCode`
- `subjectDigest`

A stage cannot close unless:
1. question answered,
2. outcome set,
3. evidence arrays present,
4. digest bound.

---

## Initial concern groups from subagents

### `pre_research` (research onboarding)
- vision/problem/outcome/non-goals
- ownership/decision rights/SMEs
- segment/persona/journey/jobs
- scope/release/timeline/budget
- compliance/security/data policy
- repo/access/credentials/MCP readiness
- dependencies/integrations/contracts
- deliverables/evidence schema/gates
- risk/escalation/change control/parallel units

### `pre_planning`
- research sufficiency and requirement completeness
- architecture/NFR/scalability/reliability constraints
- role model and permission requirements
- data model/source-of-truth/retention/classification
- integration/auth/rate limits
- security/compliance obligations
- environment/deploy/rollback/observability/support
- repo/branch/test/release gate readiness
- governance decision/risk/assumption/open-question closure

### `pre_coding`
- traceable requirements with testable acceptance criteria
- frozen API/contracts and integration failure behavior
- approved target architecture and quantified NFRs
- IAM/authN/authZ/secrets/audit controls
- test strategy/UAT/test data/environment readiness
- deployment/rollback/migration/backup DR readiness
- cost/procurement/licensing/IP checks
- analytics/funnel/onboarding/support launch readiness
- go/no-go objective criteria

---

## How this enables parallel velocity

- Fan-out by concern group (parallel lanes).
- Enforce per-concern stage order.
- Unanswered concerns stay visible as `status=unanswered` and block dependent stages automatically.
- Agents work by queue (`unanswered`, `blocked`, `return`) instead of freeform reasoning.
