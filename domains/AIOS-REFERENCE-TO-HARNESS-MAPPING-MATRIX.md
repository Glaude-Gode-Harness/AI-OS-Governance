# AIOS Reference -> Harness Governance Mapping Matrix

**Reference source:** [gateway-global-ai/aios-governing-docs](https://github.com/gateway-global-ai/aios-governing-docs) (input/reference only)  
**Harness authority:** project AGENTS + memory records + DB/MCP runbooks/roles/settings  
**Status:** Initial matrix scaffold (to be completed with clause-level extraction)

---

## Mapping decision codes

- `adopt` = keep rule intent and semantics as-is in Harness
- `adapt` = keep intent, translate implementation to Harness architecture
- `reject` = do not carry into Harness governance baseline
- `pending` = not yet clause-reviewed

---

## A. Constitutional layer

| Ref document | Ref scope | Harness equivalent target | Proposed disposition | Notes |
|---|---|---|---|---|
| `core/technical_manifesto.md` | Architecture principles | `domain.harness` policy + runbook gates | pending | Needs clause extraction against existing AGENTS + DSH constraints |
| `core/governance_constitution.md` | Governance process, amendments | `domain.ai_os` + `domain.harness` decision/gate model | pending | Likely adapt to reviewer decision states and Host-only boundaries |
| `core/master_platform_operating_agreement.md` | Liability/economic governance | `domain.ai_os` commercial governance set | pending | Separate legal/commercial doc lane recommended |

---

## B. Specification layer

| Ref document | Ref scope | Harness equivalent target | Proposed disposition | Notes |
|---|---|---|---|---|
| `specifications/AgentIntegrationProtocol.md` | Agent integration protocol | Stage contracts + MCP tool contracts | pending | Strong candidate for adapt |
| `specifications/NodeContract.md` | node contract | DB schema + capability manifest contracts | pending | May map to concern/stage result schema |
| `specifications/PolicyRecord.md` | policy records | governance decision ledger + policy tables | pending | Align with decision digest binding |
| `specifications/SecuritySandboxingModel.md` | execution safety model | Harness policy + Host boundary checks | pending | Must align with watchdog admin seam |
| `specifications/UIComponentRegistryStandard.md` | UI registry model | plugin/marketplace governance + DSH plugin row standards | pending | adapt to DSH client slot model |
| `specifications/GoogleWorkspaceIntegrationGovernance.md` | integration governance | optional domain extension (`domain.integrations.workspace`) | pending | out-of-scope unless requested |

---

## C. Commercial/marketplace layer

| Ref document | Ref scope | Harness equivalent target | Proposed disposition | Notes |
|---|---|---|---|---|
| `commercial/MarketplaceTermsOnboarding.md` | marketplace onboarding governance | `domain.plugins.marketplace` runbooks and publication gates | pending | directly relevant |
| `commercial/DataPrivacyComplianceAddendum.md` | data/privacy obligations | privacy controls in all 4 domains | pending | include evidence requirements in publishing stage |

---

## D. Amendment layer

| Ref document | Ref scope | Harness equivalent target | Proposed disposition | Notes |
|---|---|---|---|---|
| `amendments/*` | change governance over time | versioned policy records + migration runbooks | pending | must map amendment lifecycle to DB-governed versioning |

---

## E. Required implementation targets in Harness

For each adopted/adapted clause, bind one implementation target:

1. `db.table` (schema/migration)
2. `mcp.tool` (read/write contract)
3. `runbook.step` (stage execution)
4. `gate.check` (review/publish blocking gate)
5. `docs.domain` (governance docs repo)
6. `db.config.memory` (agent memory configuration records)
7. `db.config.design` (design configuration records)
8. `db.config.capability_manifest` (capability manifest records)

No clause is considered implemented without at least one bound target and a verification record.
DB config records above are authoritative; file copies are projections only.

---

## F. Next pass (clause-level)

1. Pull each reference document section-by-section.
2. Extract normalized rule statements (`rule_id`, `text`, `obligation_type`).
3. Classify domain (`ai_os`, `harness`, `plugins.owner_install`, `plugins.marketplace`).
4. Assign `adopt/adapt/reject` with rationale and evidence refs.
5. Bind implementation target and owner.
6. Record reviewer decision with subject digest.

---

## G. Completion criteria for this matrix

- 100% of in-scope reference clauses have disposition.
- 100% of `adopt/adapt` clauses have target binding.
- 100% of target bindings have verification status (`pass/fail/unknown`).
- Reviewer decision record exists for each domain package.
