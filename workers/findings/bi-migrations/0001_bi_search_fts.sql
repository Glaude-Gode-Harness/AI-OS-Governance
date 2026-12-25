-- BI D1 FTS5 retrieval index over existing BI records (platform-economics-bi).
--
-- O3 (2026-12-25): "Fund D1 FTS first, keep G1-K." This adds a *derived retrieval
-- index* for the existing knowledge plane only. It creates no second graph, claim,
-- evidence or scope record: the four base tables remain the single source of truth.
-- Scope/ACL, status and citation filtering stay on the base tables at query time.
--
-- OWNERSHIP: this is a BI_DB migration, NOT a race-team-findings migration.
-- `workers/findings/migrations/` is bound to FINDINGS_DB only (`migrations_dir` in
-- wrangler.toml). This file is applied to `platform-economics-bi` only through an
-- owner-approved Watchdog `apply_migration` request (Host adapter:
-- `dsh-watchdog-admin/lib/cloudflare-d1.js`), under the existing migration root
-- `/home/jason/src/AI-OS-Governance` once merged, or a copy placed under
-- `/home/jason/.dsh/storages/bi-20261216` (the two configured migrationRoots).
-- Never run `wrangler d1 migrations apply` against FINDINGS_DB for this file.
--
-- DESIGN
-- * One FTS5 virtual table per searchable entity group, tokenizer `trigram`:
--   - bi_fts_claims   -> claims(title, statement)
--   - bi_fts_rules    -> rules(title, statement)
--   - bi_fts_evidence -> evidence(quote, locator)
--   - bi_fts_templates-> appbuilder_template_links(name, description)
-- * FTS rowid == base table rowid (base tables are ordinary rowid tables with TEXT
--   primary keys; a per-entity FTS table avoids cross-table rowid collisions).
-- * Triggers keep the index in sync on INSERT/UPDATE/DELETE. `evidence` is
--   append-only (its own BEFORE UPDATE/DELETE triggers abort), so only AFTER INSERT
--   is needed there.
-- * Backfill is idempotent: the derived rows are deleted and rebuilt from the base
--   tables, so a retried/re-run apply cannot duplicate index rows.
-- * The read path (`workers/findings/src/bi-read.mjs` `biSearch`) still applies the
--   original LIKE predicate to FTS candidates and falls back to LIKE when FTS is
--   missing, errored, or the query is shorter than the trigram minimum (3 chars).
--
-- SCHEMA OBJECT COUNT CHANGE (for the Host `schema_objects` resourceRef):
--   before: 33 tables / 4 views / 14 triggers
--   after : 57 tables / 4 views / 24 triggers (verified locally on D1; +4 FTS5 virtual
--           tables, +20 FTS5 shadow tables and +10 sync triggers are counted by the Host
--           adapter's USER_SCHEMA filter; indexes stay 34).
--   Rollback: 0001_bi_search_fts.rollback.sql drops these derived objects only.

-- 1. FTS5 virtual tables (content is stored in the index; no second durable store) --
CREATE VIRTUAL TABLE IF NOT EXISTS bi_fts_claims USING fts5(
  title,
  statement,
  tokenize = 'trigram'
);

CREATE VIRTUAL TABLE IF NOT EXISTS bi_fts_rules USING fts5(
  title,
  statement,
  tokenize = 'trigram'
);

CREATE VIRTUAL TABLE IF NOT EXISTS bi_fts_evidence USING fts5(
  quote,
  locator,
  tokenize = 'trigram'
);

CREATE VIRTUAL TABLE IF NOT EXISTS bi_fts_templates USING fts5(
  name,
  description,
  tokenize = 'trigram'
);

-- 2. Sync triggers: base tables remain authoritative; only the derived index moves --
CREATE TRIGGER IF NOT EXISTS trg_bi_fts_claims_ai AFTER INSERT ON claims
BEGIN
  INSERT INTO bi_fts_claims(rowid, title, statement) VALUES (new.rowid, new.title, new.statement);
END;

CREATE TRIGGER IF NOT EXISTS trg_bi_fts_claims_au AFTER UPDATE OF title, statement ON claims
BEGIN
  DELETE FROM bi_fts_claims WHERE rowid = old.rowid;
  INSERT INTO bi_fts_claims(rowid, title, statement) VALUES (new.rowid, new.title, new.statement);
END;

CREATE TRIGGER IF NOT EXISTS trg_bi_fts_claims_ad AFTER DELETE ON claims
BEGIN
  DELETE FROM bi_fts_claims WHERE rowid = old.rowid;
END;

CREATE TRIGGER IF NOT EXISTS trg_bi_fts_rules_ai AFTER INSERT ON rules
BEGIN
  INSERT INTO bi_fts_rules(rowid, title, statement) VALUES (new.rowid, new.title, new.statement);
END;

CREATE TRIGGER IF NOT EXISTS trg_bi_fts_rules_au AFTER UPDATE OF title, statement ON rules
BEGIN
  DELETE FROM bi_fts_rules WHERE rowid = old.rowid;
  INSERT INTO bi_fts_rules(rowid, title, statement) VALUES (new.rowid, new.title, new.statement);
END;

CREATE TRIGGER IF NOT EXISTS trg_bi_fts_rules_ad AFTER DELETE ON rules
BEGIN
  DELETE FROM bi_fts_rules WHERE rowid = old.rowid;
END;

CREATE TRIGGER IF NOT EXISTS trg_bi_fts_evidence_ai AFTER INSERT ON evidence
BEGIN
  INSERT INTO bi_fts_evidence(rowid, quote, locator) VALUES (new.rowid, COALESCE(new.quote, ''), COALESCE(new.locator, ''));
END;

CREATE TRIGGER IF NOT EXISTS trg_bi_fts_templates_ai AFTER INSERT ON appbuilder_template_links
BEGIN
  INSERT INTO bi_fts_templates(rowid, name, description) VALUES (new.rowid, new.name, COALESCE(new.description, ''));
END;

CREATE TRIGGER IF NOT EXISTS trg_bi_fts_templates_au AFTER UPDATE OF name, description ON appbuilder_template_links
BEGIN
  DELETE FROM bi_fts_templates WHERE rowid = old.rowid;
  INSERT INTO bi_fts_templates(rowid, name, description) VALUES (new.rowid, new.name, COALESCE(new.description, ''));
END;

CREATE TRIGGER IF NOT EXISTS trg_bi_fts_templates_ad AFTER DELETE ON appbuilder_template_links
BEGIN
  DELETE FROM bi_fts_templates WHERE rowid = old.rowid;
END;

-- 3. Backfill from the existing base rows (idempotent; rebuilds only derived rows) ---
DELETE FROM bi_fts_claims;
INSERT INTO bi_fts_claims(rowid, title, statement)
  SELECT rowid, title, statement FROM claims;

DELETE FROM bi_fts_rules;
INSERT INTO bi_fts_rules(rowid, title, statement)
  SELECT rowid, title, statement FROM rules;

DELETE FROM bi_fts_evidence;
INSERT INTO bi_fts_evidence(rowid, quote, locator)
  SELECT rowid, COALESCE(quote, ''), COALESCE(locator, '') FROM evidence;

DELETE FROM bi_fts_templates;
INSERT INTO bi_fts_templates(rowid, name, description)
  SELECT rowid, name, COALESCE(description, '') FROM appbuilder_template_links;
