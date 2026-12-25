-- BI D1 FTS5 retrieval index over existing BI records (platform-economics-bi).
--
-- O3 (2026-12-25): "Fund D1 FTS first, keep G1-K." This adds a *derived retrieval index*
-- for the existing knowledge plane only. It creates no second authoritative graph: no
-- new claims, evidence, edges, scope, ACL or lap records. Scope/ACL, status and citation
-- filtering stay on the base tables at query time.
--
-- STABLE-ID KEY (owner review must-fix): the FTS tables are keyed on the entity's stable
-- TEXT id (`claim_id`, `rule_id`, `evidence_id`, `template_id`), NOT on base-table rowid.
-- Base tables have TEXT primary keys and ordinary rowids that can change on
-- REPLACE/bulk rebuild/VACUUM; a rowid join could return the WRONG row. The read path
-- joins `base.id = bi_fts_*.id_column` and no trigger/query uses rowid for joining.
-- Triggers insert/update/delete FTS rows by id.
--
-- DERIVED COPY (not "no second store"): the FTS5 tables use the default contentful mode,
-- so the indexed text is duplicated in the FTS `_content` shadow tables as a derived
-- copy. The base tables remain the single source of truth/authority. Contentful mode is
-- used for simple DELETE-by-id/backfill/rollback; external-content/contentless variants
-- are a possible later optimization (benchmark before scaling).
--
-- WRITE DEPENDENCY (not unqualified "additive"): this migration adds schema objects and
-- changes no base rows, but the 10 triggers make base writes on
-- claims/rules/evidence/appbuilder_template_links execute FTS writes in the same
-- transaction. If the FTS tables/shadow tables are corrupted/dropped or a trigger fails,
-- base writes can fail until repaired. Rollback drops the triggers first, then the FTS
-- tables, restoring independent base writes. Accepted O3 dependency/risk.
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
--   - bi_fts_claims   (claim_id UNINDEXED, title, statement)      -> claims
--   - bi_fts_rules    (rule_id UNINDEXED, title, statement)       -> rules
--   - bi_fts_evidence (evidence_id UNINDEXED, quote, locator)     -> evidence
--   - bi_fts_templates(template_id UNINDEXED, name, description)  -> appbuilder_template_links
-- * Triggers keep the index in sync on INSERT/UPDATE/DELETE by stable id. `evidence` is
--   append-only (its own BEFORE UPDATE/DELETE triggers abort), so only AFTER INSERT is
--   needed there. UPDATE triggers also fire if the base TEXT id itself changes.
-- * Backfill is idempotent: the derived rows are deleted and rebuilt from the base
--   tables, so a retried/re-run apply cannot duplicate index rows.
-- * The read path (`workers/findings/src/bi-read.mjs` `biSearch`) joins on the stable id,
--   still applies the original LIKE predicate to FTS candidates, runs a per-group count
--   guard (FTS count vs base count; on divergence that group falls back to LIKE with
--   `fts_count_mismatch`), and falls back to LIKE when FTS is missing/errored, the query
--   is shorter than the trigram minimum, or FTS returns no rows.
--
-- ROLLBACK: `0001_bi_search_fts.rollback.sql` drops the 10 triggers first, then the 4 FTS
-- tables (shadow tables go with them). Base rows are untouched. Rollback on a scratch DB
-- was exercised apply->rollback->re-apply with base rows unchanged (see
-- `verification/bi-fts-stable-id/`).
--
-- SCHEMA OBJECT COUNT CHANGE (for the Host `schema_objects` resourceRef):
--   before: 33 tables / 4 views / 14 triggers
--   after : 57 tables / 4 views / 24 triggers (verified locally on D1; +4 FTS5 virtual
--           tables, +20 FTS5 shadow tables and +10 sync triggers are counted by the Host
--           adapter's USER_SCHEMA filter; indexes stay 34).
--   Rollback: 0001_bi_search_fts.rollback.sql drops these derived objects only.

-- 1. FTS5 virtual tables keyed by stable TEXT id (derived copy; base tables authoritative)
CREATE VIRTUAL TABLE IF NOT EXISTS bi_fts_claims USING fts5(
  claim_id UNINDEXED,
  title,
  statement,
  tokenize = 'trigram'
);

CREATE VIRTUAL TABLE IF NOT EXISTS bi_fts_rules USING fts5(
  rule_id UNINDEXED,
  title,
  statement,
  tokenize = 'trigram'
);

CREATE VIRTUAL TABLE IF NOT EXISTS bi_fts_evidence USING fts5(
  evidence_id UNINDEXED,
  quote,
  locator,
  tokenize = 'trigram'
);

CREATE VIRTUAL TABLE IF NOT EXISTS bi_fts_templates USING fts5(
  template_id UNINDEXED,
  name,
  description,
  tokenize = 'trigram'
);

-- 2. Sync triggers: base tables remain authoritative; FTS rows are maintained by stable id
CREATE TRIGGER IF NOT EXISTS trg_bi_fts_claims_ai AFTER INSERT ON claims
BEGIN
  INSERT INTO bi_fts_claims(claim_id, title, statement) VALUES (new.id, new.title, new.statement);
END;

CREATE TRIGGER IF NOT EXISTS trg_bi_fts_claims_au AFTER UPDATE OF id, title, statement ON claims
BEGIN
  DELETE FROM bi_fts_claims WHERE claim_id = old.id;
  INSERT INTO bi_fts_claims(claim_id, title, statement) VALUES (new.id, new.title, new.statement);
END;

CREATE TRIGGER IF NOT EXISTS trg_bi_fts_claims_ad AFTER DELETE ON claims
BEGIN
  DELETE FROM bi_fts_claims WHERE claim_id = old.id;
END;

CREATE TRIGGER IF NOT EXISTS trg_bi_fts_rules_ai AFTER INSERT ON rules
BEGIN
  INSERT INTO bi_fts_rules(rule_id, title, statement) VALUES (new.id, new.title, new.statement);
END;

CREATE TRIGGER IF NOT EXISTS trg_bi_fts_rules_au AFTER UPDATE OF id, title, statement ON rules
BEGIN
  DELETE FROM bi_fts_rules WHERE rule_id = old.id;
  INSERT INTO bi_fts_rules(rule_id, title, statement) VALUES (new.id, new.title, new.statement);
END;

CREATE TRIGGER IF NOT EXISTS trg_bi_fts_rules_ad AFTER DELETE ON rules
BEGIN
  DELETE FROM bi_fts_rules WHERE rule_id = old.id;
END;

CREATE TRIGGER IF NOT EXISTS trg_bi_fts_evidence_ai AFTER INSERT ON evidence
BEGIN
  INSERT INTO bi_fts_evidence(evidence_id, quote, locator) VALUES (new.id, COALESCE(new.quote, ''), COALESCE(new.locator, ''));
END;

CREATE TRIGGER IF NOT EXISTS trg_bi_fts_templates_ai AFTER INSERT ON appbuilder_template_links
BEGIN
  INSERT INTO bi_fts_templates(template_id, name, description) VALUES (new.template_id, new.name, COALESCE(new.description, ''));
END;

CREATE TRIGGER IF NOT EXISTS trg_bi_fts_templates_au AFTER UPDATE OF template_id, name, description ON appbuilder_template_links
BEGIN
  DELETE FROM bi_fts_templates WHERE template_id = old.template_id;
  INSERT INTO bi_fts_templates(template_id, name, description) VALUES (new.template_id, new.name, COALESCE(new.description, ''));
END;

CREATE TRIGGER IF NOT EXISTS trg_bi_fts_templates_ad AFTER DELETE ON appbuilder_template_links
BEGIN
  DELETE FROM bi_fts_templates WHERE template_id = old.template_id;
END;

-- 3. Backfill from the existing base rows (idempotent; rebuilds only derived rows) --------
DELETE FROM bi_fts_claims;
INSERT INTO bi_fts_claims(claim_id, title, statement)
  SELECT id, title, statement FROM claims;

DELETE FROM bi_fts_rules;
INSERT INTO bi_fts_rules(rule_id, title, statement)
  SELECT id, title, statement FROM rules;

DELETE FROM bi_fts_evidence;
INSERT INTO bi_fts_evidence(evidence_id, quote, locator)
  SELECT id, COALESCE(quote, ''), COALESCE(locator, '') FROM evidence;

DELETE FROM bi_fts_templates;
INSERT INTO bi_fts_templates(template_id, name, description)
  SELECT template_id, name, COALESCE(description, '') FROM appbuilder_template_links;
