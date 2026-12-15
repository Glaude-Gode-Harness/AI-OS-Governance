-- Seed pack for 0014_governance_config_records.sql
-- Applies idempotent upserts for capability manifests, memory configs, design configs.

-- Capability manifests
INSERT INTO governance_capability_manifests (
  id, domain_id, stage, capability_id, authority, required, fallback_outcome,
  source_kind, source_ref, status, created_at, updated_at
) VALUES
('gcm_domain_harness_pre_research_cap_focus_read_v1','domain.harness','pre_research','cap.focus.read','local',1,'block','policy','focus@1','active',datetime('now'),datetime('now')),
('gcm_domain_harness_pre_research_cap_project_time_read_v1','domain.harness','pre_research','cap.project_time.read','local',1,'block','policy','project_time@1','active',datetime('now'),datetime('now')),
('gcm_domain_harness_planning_cap_mcp_findings_read_v1','domain.harness','planning','cap.mcp.race_team_findings.read','local',1,'block','runbook','rb/*','active',datetime('now'),datetime('now')),
('gcm_domain_harness_review_cap_mcp_findings_write_host_v1','domain.harness','review','cap.mcp.race_team_findings.host_write','host-only',1,'escalate','policy','host-only-writes','active',datetime('now'),datetime('now')),
('gcm_domain_plugins_owner_install_publishing_cap_watchdog_admin_v1','domain.plugins.owner_install','publishing','cap.watchdog.admin_request','host-only',1,'escalate','policy','watchdog_admin_request@1','active',datetime('now'),datetime('now')),
('gcm_domain_plugins_marketplace_publishing_cap_license_check_v1','domain.plugins.marketplace','publishing','cap.license.compliance_check','local',1,'block','policy','marketplace-policy','active',datetime('now'),datetime('now'))
ON CONFLICT(domain_id, stage, capability_id) DO UPDATE SET
  authority=excluded.authority,
  required=excluded.required,
  fallback_outcome=excluded.fallback_outcome,
  source_kind=excluded.source_kind,
  source_ref=excluded.source_ref,
  status=excluded.status,
  updated_at=datetime('now');

-- Agent memory configs
INSERT INTO governance_agent_memory_configs (
  id, scope, scope_key, config_key, config_json, source_digest, status, created_at, updated_at
) VALUES
('gamc_project_default_memory_sor_v1','project','default','memory.system_of_record','{"value":"governance_db","projectionPolicy":"files_are_projections_only"}',NULL,'active',datetime('now'),datetime('now')),
('gamc_project_default_memory_focus_required_v1','project','default','memory.focus.required','{"value":true,"onMissing":"block"}',NULL,'active',datetime('now'),datetime('now')),
('gamc_project_default_memory_project_time_required_v1','project','default','memory.project_time.required','{"value":true,"onMissing":"block"}',NULL,'active',datetime('now'),datetime('now'))
ON CONFLICT(scope, scope_key, config_key) DO UPDATE SET
  config_json=excluded.config_json,
  source_digest=excluded.source_digest,
  status=excluded.status,
  updated_at=datetime('now');

-- Design configs
INSERT INTO governance_design_configs (
  id, domain_id, config_key, theme_scope, config_json, source_digest, status, created_at, updated_at
) VALUES
('gdc_domain_harness_design_tokens_required_v1','domain.harness','design.tokens.required','both','{"value":true,"disallowHardcodedValues":true}',NULL,'active',datetime('now'),datetime('now')),
('gdc_domain_harness_design_light_dark_required_v1','domain.harness','design.light_dark.parity_required','both','{"value":true}',NULL,'active',datetime('now'),datetime('now')),
('gdc_domain_plugins_marketplace_design_disclosure_required_v1','domain.plugins.marketplace','design.disclosure.required','na','{"value":true,"fields":["permissions","data_usage","support_policy"]}',NULL,'active',datetime('now'),datetime('now'))
ON CONFLICT(domain_id, config_key, theme_scope) DO UPDATE SET
  config_json=excluded.config_json,
  source_digest=excluded.source_digest,
  status=excluded.status,
  updated_at=datetime('now');

-- quick verification query
-- SELECT record_family, scope, key_1, key_2, status, updated_at FROM governance_config_authority_v ORDER BY record_family, scope, key_1;
