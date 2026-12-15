-- Seed pack for 0015_governance_onboarding.sql
-- Idempotent upserts for domains, concerns, question set, gate, onboarding questions, dependencies, capabilities.

-- Domains
INSERT INTO governance_domains (id, name, primary_authority, enforcement_scope, status, created_at, updated_at) VALUES
('domain.ai_os', 'AI OS product/go-to-market/workflow system', 'Owner + governed reviewer decision records', 'Vision, requirements, UX, customer journey, onboarding, role model, funnel readiness', 'active', datetime('now'), datetime('now')),
('domain.harness', 'DSH/Harness runtime and control plane', 'Host-only + reviewer decisions', 'Profiles, memory, focus/time, MCP wiring, DB migrations, runtime safety', 'active', datetime('now'), datetime('now')),
('domain.plugins.owner_install', 'Privileged plugin intake (owner-approved install)', 'Owner/Host gate + security review', 'Source trust, permissions, capability claims, compatibility, rollback', 'active', datetime('now'), datetime('now')),
('domain.plugins.marketplace', 'Marketplace-distributed plugins', 'Policy gate + publication review', 'Package quality, disclosures, docs, schema quality, compatibility, support policy', 'active', datetime('now'), datetime('now'))
ON CONFLICT(id) DO UPDATE SET name=excluded.name, primary_authority=excluded.primary_authority, enforcement_scope=excluded.enforcement_scope, status=excluded.status, updated_at=datetime('now');

-- Question set
INSERT INTO governance_question_sets (id, name, version, description, status, created_at, updated_at) VALUES ('qset/project-onboarding@1', 'Project onboarding workflow', '1.0.0', 'Structured onboarding questions answered before research; answers become the synchronous context for research, planning, review, coding and publishing.', 'active', datetime('now'), datetime('now'))
ON CONFLICT(id) DO UPDATE SET name=excluded.name, version=excluded.version, description=excluded.description, status=excluded.status, updated_at=datetime('now');

-- Onboarding gate
INSERT INTO governance_gates (id, name, domain_id, stage, description, criteria_json, on_fail, status, created_at, updated_at) VALUES ('gate.project-onboarding@1', 'Project onboarding readiness', NULL, 'pre_research', 'Passes only when every required active onboarding question has an accepted result for the project.', '{"questionSetId":"qset/project-onboarding@1","stage":"pre_research","allRequiredOutcome":"accept","blocks":["research","planning","review","coding","publishing"]}', 'block', 'active', datetime('now'), datetime('now'))
ON CONFLICT(id) DO UPDATE SET name=excluded.name, stage=excluded.stage, description=excluded.description, criteria_json=excluded.criteria_json, on_fail=excluded.on_fail, status=excluded.status, updated_at=datetime('now');

-- Concerns (blueprint catalog + onboarding concerns)
INSERT INTO governance_concerns (id, title, severity_if_missing, status, created_at, updated_at) VALUES
('concern.vision.defined', 'Vision and expected outcome defined', 'blocking', 'active', datetime('now'), datetime('now')),
('concern.resources.local_access', 'Local repo/db/workspace access provided', 'blocking', 'active', datetime('now'), datetime('now')),
('concern.dependencies.listed', 'Dependency list provided/validated', 'major', 'active', datetime('now'), datetime('now')),
('concern.credentials.working', 'Working credentials provided', 'blocking', 'active', datetime('now'), datetime('now')),
('concern.oss.scan', 'Public OSS alternatives scanned', 'advisory', 'active', datetime('now'), datetime('now')),
('concern.roles.requirements', 'User/role requirements defined', 'major', 'active', datetime('now'), datetime('now')),
('concern.filestructure.requirements', 'File-structure requirements defined', 'major', 'active', datetime('now'), datetime('now')),
('concern.schema.spec.requirements', 'Schema/spec requirements researched and defined', 'blocking', 'active', datetime('now'), datetime('now')),
('concern.design.direction', 'Design schema/direction provided or researched', 'major', 'active', datetime('now'), datetime('now')),
('concern.marketing.materials', 'Marketing materials/specs available or researched', 'advisory', 'active', datetime('now'), datetime('now')),
('concern.capabilities.required', 'Required capabilities identified', 'blocking', 'active', datetime('now'), datetime('now')),
('concern.vertical.role.journey', 'Vertical, role, journey, desired outcome presented', 'major', 'active', datetime('now'), datetime('now')),
('concern.funnel.plan', 'Sales funnel plan exists or is created', 'advisory', 'active', datetime('now'), datetime('now')),
('concern.onboarding.exists', 'Onboarding process exists or is proposed', 'major', 'active', datetime('now'), datetime('now')),
('concern.domain.provided', 'Domain name provided', 'advisory', 'active', datetime('now'), datetime('now')),
('concern.github.source_repo', 'Source repo provided', 'major', 'active', datetime('now'), datetime('now')),
('concern.github.destination_repo', 'Destination repo provided', 'major', 'active', datetime('now'), datetime('now')),
('concern.onboarding.business_intent', 'Business apps/projects intent defined', 'blocking', 'active', datetime('now'), datetime('now')),
('concern.integrations.required', 'Required integrations listed', 'blocking', 'active', datetime('now'), datetime('now')),
('concern.integrations.selected', 'Core integrations selected and connected', 'blocking', 'active', datetime('now'), datetime('now')),
('concern.runbooks.required', 'Runbooks needed for each outcome', 'blocking', 'active', datetime('now'), datetime('now')),
('concern.skills.required', 'Skills needed to execute runbooks', 'major', 'active', datetime('now'), datetime('now')),
('concern.skills.done', 'Done criteria defined for each skill', 'major', 'active', datetime('now'), datetime('now')),
('concern.contracts.request_schema', 'Request structured data defined', 'blocking', 'active', datetime('now'), datetime('now')),
('concern.contracts.request_artifact', 'Request artifact defined', 'blocking', 'active', datetime('now'), datetime('now')),
('concern.contracts.response_schema', 'Response structured data defined', 'blocking', 'active', datetime('now'), datetime('now')),
('concern.contracts.response_artifact', 'Response artifact defined', 'blocking', 'active', datetime('now'), datetime('now')),
('concern.gates.required', 'Gates and required parameters defined per outcome', 'blocking', 'active', datetime('now'), datetime('now')),
('concern.integrations.research_impact', 'Integration impact on research defined', 'major', 'active', datetime('now'), datetime('now')),
('concern.integrations.planning_impact', 'Integration impact on planning defined', 'major', 'active', datetime('now'), datetime('now')),
('concern.integrations.coding_impact', 'Integration impact on coding defined', 'major', 'active', datetime('now'), datetime('now')),
('concern.integrations.publishing_impact', 'Integration impact on publishing defined', 'major', 'active', datetime('now'), datetime('now')),
('concern.integrations.mcp', 'Integration MCP connection status known', 'major', 'active', datetime('now'), datetime('now')),
('concern.integrations.plugin', 'Integration plugin incorporation known', 'major', 'active', datetime('now'), datetime('now')),
('concern.source.ownership', 'Source ownership (governance/user/apps) defined', 'major', 'active', datetime('now'), datetime('now')),
('concern.authorization.access', 'Authorization and access model defined', 'blocking', 'active', datetime('now'), datetime('now')),
('concern.rate_limits.middleware', 'Middleware rate limits per request defined', 'major', 'active', datetime('now'), datetime('now'))
ON CONFLICT(id) DO UPDATE SET title=excluded.title, severity_if_missing=excluded.severity_if_missing, status=excluded.status, updated_at=datetime('now');

-- Onboarding questions
INSERT INTO governance_stage_questions (id, question_set_id, concern_id, domain_id, stage, ordinal, question, answer_type, required, answer_schema, required_capability, gate_id, status, created_at, updated_at) VALUES
('q.onboarding.01', 'qset/project-onboarding@1', 'concern.onboarding.business_intent', NULL, 'pre_research', 1, 'What applications or projects does the user want to create or manage for the business?', 'json', 1, '{"type":"object","required":["projects"],"properties":{"projects":{"type":"array","items":{"type":"object","required":["name","goal"],"properties":{"name":{"type":"string"},"goal":{"type":"string"}}}}}}', NULL, 'gate.project-onboarding@1', 'active', datetime('now'), datetime('now')),
('q.onboarding.02', 'qset/project-onboarding@1', 'concern.integrations.required', NULL, 'pre_research', 2, 'Which integrations are required to manage security, web hosting, databases and domains?', 'list', 1, '{"type":"array","items":{"type":"string","enum":["cloudflare","github","twilio","email","storage","other"]}}', NULL, 'gate.project-onboarding@1', 'active', datetime('now'), datetime('now')),
('q.onboarding.03', 'qset/project-onboarding@1', 'concern.integrations.selected', NULL, 'pre_research', 3, 'Which core integrations are selected and connected, and what is their connection status?', 'json', 1, '{"type":"object","required":["selected"],"properties":{"selected":{"type":"array","items":{"type":"object","required":["provider","status"],"properties":{"provider":{"type":"string"},"status":{"enum":["connected","missing","planned"]},"credentialRefs":{"type":"array","items":{"type":"string"}}}}}}}', NULL, 'gate.project-onboarding@1', 'active', datetime('now'), datetime('now')),
('q.onboarding.04', 'qset/project-onboarding@1', 'concern.capabilities.required', NULL, 'pre_research', 4, 'Which capabilities are required (System Administration, Repo Management, Hostmaster), and does each exist?', 'list', 1, '{"type":"array","items":{"type":"object","required":["capabilityId","exists"],"properties":{"capabilityId":{"type":"string","enum":["cap.system-administration","cap.repo-management","cap.hostmaster"]},"exists":{"type":"boolean"},"evidence":{"type":"string"}}}}', NULL, 'gate.project-onboarding@1', 'active', datetime('now'), datetime('now')),
('q.onboarding.05', 'qset/project-onboarding@1', 'concern.roles.requirements', NULL, 'pre_research', 5, 'Who is the user role, who approves, who executes, and what is the workspace role?', 'json', 1, '{"type":"object","required":["ownerRole","approverRole","executorRole","workspaceRole"],"properties":{"ownerRole":{"const":"rt/owner"},"approverRole":{"const":"rt/owner"},"executorRole":{"const":"watchdog-system-administrator"},"workspaceRole":{"type":"string"}}}', NULL, 'gate.project-onboarding@1', 'active', datetime('now'), datetime('now')),
('q.onboarding.06', 'qset/project-onboarding@1', 'concern.vision.defined', NULL, 'pre_research', 6, 'What are the desired outcomes for the project or business, and how are they measured?', 'json', 1, '{"type":"array","items":{"type":"object","required":["outcome","measure"],"properties":{"outcome":{"type":"string"},"measure":{"type":"string"},"status":{"enum":["proposed","accepted"]}}}}', NULL, 'gate.project-onboarding@1', 'active', datetime('now'), datetime('now')),
('q.onboarding.07', 'qset/project-onboarding@1', 'concern.runbooks.required', NULL, 'pre_research', 7, 'Which runbooks are needed to produce each desired outcome?', 'list', 1, '{"type":"array","items":{"type":"string"}}', NULL, 'gate.project-onboarding@1', 'active', datetime('now'), datetime('now')),
('q.onboarding.08', 'qset/project-onboarding@1', 'concern.skills.required', NULL, 'pre_research', 8, 'Which skills are needed to execute those runbooks?', 'list', 1, '{"type":"array","items":{"type":"string"}}', NULL, 'gate.project-onboarding@1', 'active', datetime('now'), datetime('now')),
('q.onboarding.09', 'qset/project-onboarding@1', 'concern.skills.done', NULL, 'pre_research', 9, 'What does done look like for each skill?', 'json', 1, '{"type":"object","description":"skillId -> array of done criteria","additionalProperties":{"type":"array","items":{"type":"string"}}}', NULL, 'gate.project-onboarding@1', 'active', datetime('now'), datetime('now')),
('q.onboarding.10', 'qset/project-onboarding@1', 'concern.contracts.request_schema', NULL, 'pre_research', 10, 'What is the structured data for a request?', 'json', 1, '{"type":"object","required":["schemaId"],"properties":{"schemaId":{"type":"string"},"storage":{"type":"string"}}}', NULL, 'gate.project-onboarding@1', 'active', datetime('now'), datetime('now')),
('q.onboarding.11', 'qset/project-onboarding@1', 'concern.contracts.request_artifact', NULL, 'pre_research', 11, 'What is the artifact for a request?', 'json', 1, '{"type":"object","required":["artifactType"],"properties":{"artifactType":{"type":"string"},"storage":{"type":"string"},"digest":{"type":"string"}}}', NULL, 'gate.project-onboarding@1', 'active', datetime('now'), datetime('now')),
('q.onboarding.12', 'qset/project-onboarding@1', 'concern.contracts.response_schema', NULL, 'pre_research', 12, 'What is the structured data for a response?', 'json', 1, '{"type":"object","required":["schemaId"],"properties":{"schemaId":{"type":"string"},"fields":{"type":"array","items":{"type":"string"}}}}', NULL, 'gate.project-onboarding@1', 'active', datetime('now'), datetime('now')),
('q.onboarding.13', 'qset/project-onboarding@1', 'concern.contracts.response_artifact', NULL, 'pre_research', 13, 'What is the structured data artifact for a response?', 'json', 1, '{"type":"object","required":["artifactType"],"properties":{"artifactType":{"type":"string"},"binding":{"type":"string"}}}', NULL, 'gate.project-onboarding@1', 'active', datetime('now'), datetime('now')),
('q.onboarding.14', 'qset/project-onboarding@1', 'concern.gates.required', NULL, 'pre_research', 14, 'Are there gates or required parameters for each outcome?', 'json', 1, '{"type":"array","items":{"type":"object","required":["outcome","gates"],"properties":{"outcome":{"type":"string"},"gates":{"type":"array","items":{"type":"string"}},"requiredParameters":{"type":"array","items":{"type":"string"}}}}}', NULL, 'gate.project-onboarding@1', 'active', datetime('now'), datetime('now')),
('q.onboarding.15', 'qset/project-onboarding@1', 'concern.integrations.research_impact', NULL, 'pre_research', 15, 'How do the required integrations affect research?', 'json', 1, '{"type":"object","required":["researchImpact"],"properties":{"researchImpact":{"type":"array","items":{"type":"string"}}}}', NULL, 'gate.project-onboarding@1', 'active', datetime('now'), datetime('now')),
('q.onboarding.16', 'qset/project-onboarding@1', 'concern.integrations.planning_impact', NULL, 'pre_research', 16, 'How do the required integrations affect the planning process?', 'json', 1, '{"type":"object","required":["planningImpact"],"properties":{"planningImpact":{"type":"array","items":{"type":"string"}}}}', NULL, 'gate.project-onboarding@1', 'active', datetime('now'), datetime('now')),
('q.onboarding.17', 'qset/project-onboarding@1', 'concern.integrations.coding_impact', NULL, 'pre_research', 17, 'How do the required integrations affect the coding process?', 'json', 1, '{"type":"object","required":["codingImpact"],"properties":{"codingImpact":{"type":"array","items":{"type":"string"}}}}', NULL, 'gate.project-onboarding@1', 'active', datetime('now'), datetime('now')),
('q.onboarding.18', 'qset/project-onboarding@1', 'concern.integrations.publishing_impact', NULL, 'pre_research', 18, 'How do the required integrations affect the publishing process?', 'json', 1, '{"type":"object","required":["publishingImpact"],"properties":{"publishingImpact":{"type":"array","items":{"type":"string"}}}}', NULL, 'gate.project-onboarding@1', 'active', datetime('now'), datetime('now')),
('q.onboarding.19', 'qset/project-onboarding@1', 'concern.integrations.mcp', NULL, 'pre_research', 19, 'Are the integrations connected to an MCP server?', 'json', 1, '{"type":"object","required":["integrations"],"properties":{"integrations":{"type":"array","items":{"type":"object","required":["provider","endpoint","configured"],"properties":{"provider":{"type":"string"},"endpoint":{"type":"string"},"configured":{"type":"boolean"},"auth":{"type":"string"}}}}}}', NULL, 'gate.project-onboarding@1', 'active', datetime('now'), datetime('now')),
('q.onboarding.20', 'qset/project-onboarding@1', 'concern.integrations.plugin', NULL, 'pre_research', 20, 'Are the integrations incorporated into a Plugin?', 'json', 1, '{"type":"object","required":["plugin"],"properties":{"plugin":{"type":"object","required":["package","incorporates"],"properties":{"package":{"type":"string"},"incorporates":{"type":"boolean"},"tools":{"type":"array","items":{"type":"string"}},"skills":{"type":"array","items":{"type":"string"}}}}}}', NULL, 'gate.project-onboarding@1', 'active', datetime('now'), datetime('now')),
('q.onboarding.21', 'qset/project-onboarding@1', 'concern.source.ownership', NULL, 'pre_research', 21, 'Are the source files located in governance, the user domain, or apps?', 'json', 1, '{"type":"object","required":["artifacts"],"properties":{"artifacts":{"type":"array","items":{"type":"object","required":["artifact","plane","location"],"properties":{"artifact":{"type":"string"},"plane":{"enum":["governance","system","user","marketplace","host"]},"location":{"type":"string"}}}}}}', NULL, 'gate.project-onboarding@1', 'active', datetime('now'), datetime('now')),
('q.onboarding.22', 'qset/project-onboarding@1', 'concern.authorization.access', NULL, 'pre_research', 22, 'How is authorization and access handled?', 'json', 1, '{"type":"object","required":["requester","approver","executor"],"properties":{"requester":{"type":"string"},"approver":{"type":"string"},"executor":{"type":"string"},"credentialHandling":{"type":"string"},"gates":{"type":"array","items":{"type":"string"}}}}', NULL, 'gate.project-onboarding@1', 'active', datetime('now'), datetime('now')),
('q.onboarding.23', 'qset/project-onboarding@1', 'concern.rate_limits.middleware', NULL, 'pre_research', 23, 'What are the middleware rate limits per request?', 'json', 1, '{"type":"object","required":["currentMiddleware","providerLimits","proposedPolicy"],"properties":{"currentMiddleware":{"type":"object"},"providerLimits":{"type":"object"},"proposedPolicy":{"type":"object"}}}', NULL, 'gate.project-onboarding@1', 'active', datetime('now'), datetime('now'))
ON CONFLICT(id) DO UPDATE SET question_set_id=excluded.question_set_id, concern_id=excluded.concern_id, stage=excluded.stage, ordinal=excluded.ordinal, question=excluded.question, answer_type=excluded.answer_type, required=excluded.required, answer_schema=excluded.answer_schema, gate_id=excluded.gate_id, status=excluded.status, updated_at=datetime('now');

-- Question dependency graph
INSERT OR IGNORE INTO governance_question_dependencies (question_id, depends_on_question_id) VALUES
('q.onboarding.02', 'q.onboarding.01'),
('q.onboarding.03', 'q.onboarding.02'),
('q.onboarding.04', 'q.onboarding.03'),
('q.onboarding.04', 'q.onboarding.06'),
('q.onboarding.05', 'q.onboarding.01'),
('q.onboarding.06', 'q.onboarding.01'),
('q.onboarding.07', 'q.onboarding.04'),
('q.onboarding.07', 'q.onboarding.06'),
('q.onboarding.08', 'q.onboarding.07'),
('q.onboarding.09', 'q.onboarding.08'),
('q.onboarding.10', 'q.onboarding.07'),
('q.onboarding.11', 'q.onboarding.10'),
('q.onboarding.12', 'q.onboarding.10'),
('q.onboarding.13', 'q.onboarding.12'),
('q.onboarding.14', 'q.onboarding.06'),
('q.onboarding.14', 'q.onboarding.07'),
('q.onboarding.15', 'q.onboarding.04'),
('q.onboarding.15', 'q.onboarding.06'),
('q.onboarding.16', 'q.onboarding.04'),
('q.onboarding.16', 'q.onboarding.06'),
('q.onboarding.17', 'q.onboarding.04'),
('q.onboarding.17', 'q.onboarding.06'),
('q.onboarding.18', 'q.onboarding.04'),
('q.onboarding.18', 'q.onboarding.06'),
('q.onboarding.19', 'q.onboarding.03'),
('q.onboarding.19', 'q.onboarding.04'),
('q.onboarding.20', 'q.onboarding.04'),
('q.onboarding.21', 'q.onboarding.04'),
('q.onboarding.22', 'q.onboarding.04'),
('q.onboarding.23', 'q.onboarding.04');

-- Capability manifests for the three onboarding capabilities
INSERT INTO governance_capability_manifests (id, domain_id, stage, capability_id, authority, required, fallback_outcome, source_kind, source_ref, status, created_at, updated_at) VALUES
('gcm_domain_harness_pre_research_cap_system_administration_v1', 'domain.harness', 'pre_research', 'cap.system-administration', 'host-only', 1, 'escalate', 'policy', 'manifest/watchdog-integrations@2026-12-15', 'active', datetime('now'), datetime('now')),
('gcm_domain_harness_pre_research_cap_repo_management_v1', 'domain.harness', 'pre_research', 'cap.repo-management', 'host-only', 1, 'block', 'policy', 'manifest/watchdog-integrations@2026-12-15', 'active', datetime('now'), datetime('now')),
('gcm_domain_harness_pre_research_cap_hostmaster_v1', 'domain.harness', 'pre_research', 'cap.hostmaster', 'host-only', 1, 'escalate', 'policy', 'manifest/watchdog-integrations@2026-12-15', 'active', datetime('now'), datetime('now'))
ON CONFLICT(domain_id, stage, capability_id) DO UPDATE SET authority=excluded.authority, required=excluded.required, fallback_outcome=excluded.fallback_outcome, source_kind=excluded.source_kind, source_ref=excluded.source_ref, status=excluded.status, updated_at=datetime('now');
