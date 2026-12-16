-- 0014_governance_config_records.sql
-- Governance DB owns capability manifests, agent memory config records,
-- and design config records. File artifacts are projections only.

CREATE TABLE IF NOT EXISTS governance_capability_manifests (
  id                TEXT PRIMARY KEY,                          -- gcm_<hex>
  domain_id         TEXT NOT NULL,                             -- domain.ai_os | domain.harness | ...
  stage             TEXT NOT NULL
                     CHECK (stage IN ('pre_research','research','pre_planning','planning','review','pre_coding','coding','publishing')),
  capability_id     TEXT NOT NULL,                             -- cap.*
  authority         TEXT NOT NULL
                     CHECK (authority IN ('local','host-only','external','unknown')),
  required          INTEGER NOT NULL DEFAULT 1 CHECK (required IN (0,1)),
  fallback_outcome  TEXT NOT NULL
                     CHECK (fallback_outcome IN ('block','return','escalate')),
  source_kind       TEXT NOT NULL DEFAULT 'policy'
                     CHECK (source_kind IN ('policy','runbook','role','review','other')),
  source_ref        TEXT,
  status            TEXT NOT NULL DEFAULT 'active'
                     CHECK (status IN ('active','draft','retired')),
  created_at        TEXT NOT NULL,
  updated_at        TEXT NOT NULL,
  UNIQUE(domain_id, stage, capability_id)
);

CREATE INDEX IF NOT EXISTS idx_gcm_domain_stage
  ON governance_capability_manifests(domain_id, stage, status);

CREATE TABLE IF NOT EXISTS governance_agent_memory_configs (
  id                TEXT PRIMARY KEY,                          -- gamc_<hex>
  scope             TEXT NOT NULL
                     CHECK (scope IN ('global','project','domain','role')),
  scope_key         TEXT NOT NULL DEFAULT '',                  -- e.g. project id / domain id / role id
  config_key        TEXT NOT NULL,                             -- memory key path
  config_json       TEXT NOT NULL,                             -- canonical json payload
  source_digest     TEXT,                                      -- sha256 digest when applicable
  status            TEXT NOT NULL DEFAULT 'active'
                     CHECK (status IN ('active','draft','retired')),
  created_at        TEXT NOT NULL,
  updated_at        TEXT NOT NULL,
  UNIQUE(scope, scope_key, config_key)
);

CREATE INDEX IF NOT EXISTS idx_gamc_scope
  ON governance_agent_memory_configs(scope, scope_key, status);

CREATE TABLE IF NOT EXISTS governance_design_configs (
  id                TEXT PRIMARY KEY,                          -- gdc_<hex>
  domain_id         TEXT NOT NULL,
  config_key        TEXT NOT NULL,                             -- token/rule key
  theme_scope       TEXT NOT NULL DEFAULT 'both'
                     CHECK (theme_scope IN ('light','dark','both','na')),
  config_json       TEXT NOT NULL,                             -- canonical json payload
  source_digest     TEXT,
  status            TEXT NOT NULL DEFAULT 'active'
                     CHECK (status IN ('active','draft','retired')),
  created_at        TEXT NOT NULL,
  updated_at        TEXT NOT NULL,
  UNIQUE(domain_id, config_key, theme_scope)
);

CREATE INDEX IF NOT EXISTS idx_gdc_domain
  ON governance_design_configs(domain_id, status, theme_scope);

-- Optional view for audits and drift checks
CREATE VIEW IF NOT EXISTS governance_config_authority_v AS
SELECT 'capability_manifest' AS record_family, domain_id AS scope, stage AS key_1, capability_id AS key_2, status, updated_at
FROM governance_capability_manifests
UNION ALL
SELECT 'agent_memory_config' AS record_family, scope || ':' || scope_key AS scope, config_key AS key_1, '' AS key_2, status, updated_at
FROM governance_agent_memory_configs
UNION ALL
SELECT 'design_config' AS record_family, domain_id AS scope, config_key AS key_1, theme_scope AS key_2, status, updated_at
FROM governance_design_configs;

-- End 0014
