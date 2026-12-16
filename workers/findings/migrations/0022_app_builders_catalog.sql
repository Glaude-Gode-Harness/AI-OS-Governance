-- 0022_app_builders_catalog.sql
-- Searchable catalog of Cloudflare Worker templates for the Glaude Gode app-builders flow.
-- Records the repository snapshot, template metadata, research instructions, and workflows.

CREATE TABLE IF NOT EXISTS appbuilder_templates (
  id TEXT PRIMARY KEY,
  repo TEXT NOT NULL,
  upstream_repo TEXT NOT NULL,
  path TEXT NOT NULL,
  name TEXT NOT NULL,
  description TEXT,
  summary TEXT,
  maintenance_status TEXT NOT NULL
    CHECK (maintenance_status IN ('maintained','unmaintained','unknown')),
  maintenance_note TEXT,
  license TEXT,
  stack_json TEXT NOT NULL DEFAULT '[]',
  capabilities_json TEXT NOT NULL DEFAULT '[]',
  bindings_json TEXT NOT NULL DEFAULT '[]',
  requirements_json TEXT NOT NULL DEFAULT '[]',
  tests_json TEXT NOT NULL DEFAULT '{}',
  keywords TEXT,
  readme_md TEXT,
  readme_url TEXT NOT NULL,
  upstream_url TEXT NOT NULL,
  package_json_hash TEXT,
  package_scripts_json TEXT NOT NULL DEFAULT '{}',
  package_meta_json TEXT NOT NULL DEFAULT '{}',
  research_status TEXT NOT NULL DEFAULT 'seed'
    CHECK (research_status IN ('seed','reviewed','approved','rejected')),
  source_checked_at TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_abt_maintenance ON appbuilder_templates(maintenance_status, name);
CREATE INDEX IF NOT EXISTS idx_abt_research ON appbuilder_templates(research_status, name);

CREATE TABLE IF NOT EXISTS appbuilder_instructions (
  id TEXT PRIMARY KEY,
  source TEXT NOT NULL,
  source_url TEXT NOT NULL,
  section TEXT NOT NULL,
  title TEXT NOT NULL,
  body_md TEXT NOT NULL,
  order_index INTEGER NOT NULL,
  tags_json TEXT NOT NULL DEFAULT '[]',
  fetched_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_abi_section ON appbuilder_instructions(section, order_index);

CREATE TABLE IF NOT EXISTS appbuilder_documents (
  id TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('instructions','readme','policy')),
  source_url TEXT NOT NULL,
  body_md TEXT NOT NULL,
  fetched_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS appbuilder_workflows (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  version TEXT NOT NULL,
  purpose TEXT,
  steps_json TEXT NOT NULL,
  gates_json TEXT NOT NULL DEFAULT '[]',
  source_url TEXT,
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','retired')),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS appbuilder_catalog_meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
