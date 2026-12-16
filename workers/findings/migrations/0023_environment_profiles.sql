PRAGMA foreign_keys = ON;

-- DB-authoritative AI-first environment profiles. Files are generated projections.
CREATE TABLE IF NOT EXISTS environment_profiles (
  id TEXT NOT NULL,
  version TEXT NOT NULL,
  revision INTEGER NOT NULL DEFAULT 1,
  owner TEXT NOT NULL,
  base_profile_ref TEXT,
  status TEXT NOT NULL DEFAULT 'proposed' CHECK (status IN ('proposed','active','retired')),
  profile_json TEXT NOT NULL,
  profile_sha256 TEXT NOT NULL,
  schema_version TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (id, version, revision)
);

CREATE TABLE IF NOT EXISTS environment_profile_heads (
  id TEXT PRIMARY KEY,
  active_version TEXT NOT NULL,
  active_revision INTEGER NOT NULL,
  updated_at TEXT NOT NULL,
  FOREIGN KEY (id, active_version, active_revision)
    REFERENCES environment_profiles(id, version, revision)
);

CREATE TABLE IF NOT EXISTS environment_profile_layers (
  profile_id TEXT NOT NULL,
  profile_version TEXT NOT NULL,
  profile_revision INTEGER NOT NULL,
  ordinal INTEGER NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('base','vertical','product','role','environment','tenant')),
  layer_id TEXT NOT NULL,
  merge_mode TEXT NOT NULL CHECK (merge_mode IN ('inherit','add','replace','disable')),
  layer_sha256 TEXT,
  PRIMARY KEY (profile_id, profile_version, profile_revision, ordinal),
  FOREIGN KEY (profile_id, profile_version, profile_revision)
    REFERENCES environment_profiles(id, version, revision)
);

CREATE TABLE IF NOT EXISTS environment_profile_capabilities (
  profile_id TEXT NOT NULL,
  profile_version TEXT NOT NULL,
  profile_revision INTEGER NOT NULL,
  capability_id TEXT NOT NULL,
  authority TEXT NOT NULL,
  maturity_state TEXT NOT NULL CHECK (maturity_state IN ('present','partial','unavailable','owner-approved-out-of-scope')),
  backed_by_schema INTEGER NOT NULL CHECK (backed_by_schema IN (0,1)),
  backed_by_service INTEGER NOT NULL CHECK (backed_by_service IN (0,1)),
  backed_by_route INTEGER NOT NULL CHECK (backed_by_route IN (0,1)),
  last_verified TEXT NOT NULL,
  source_ref TEXT NOT NULL,
  resources_json TEXT NOT NULL DEFAULT '[]',
  policies_json TEXT NOT NULL DEFAULT '[]',
  blocker TEXT,
  fallback TEXT,
  PRIMARY KEY (profile_id, profile_version, profile_revision, capability_id),
  FOREIGN KEY (profile_id, profile_version, profile_revision)
    REFERENCES environment_profiles(id, version, revision)
);

CREATE TABLE IF NOT EXISTS environment_profile_generation_receipts (
  id TEXT PRIMARY KEY,
  profile_id TEXT NOT NULL,
  profile_version TEXT NOT NULL,
  profile_revision INTEGER NOT NULL,
  profile_sha256 TEXT NOT NULL,
  projections_json TEXT NOT NULL,
  generated_at TEXT NOT NULL,
  generated_by TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('generated','verified','failed')),
  error TEXT,
  FOREIGN KEY (profile_id, profile_version, profile_revision)
    REFERENCES environment_profiles(id, version, revision)
);

CREATE INDEX IF NOT EXISTS idx_environment_profile_heads_revision
  ON environment_profile_heads(active_version, active_revision);
CREATE INDEX IF NOT EXISTS idx_environment_profile_capability_state
  ON environment_profile_capabilities(capability_id, maturity_state);
CREATE INDEX IF NOT EXISTS idx_environment_profile_generation_profile
  ON environment_profile_generation_receipts(profile_id, profile_version, profile_revision, generated_at);
