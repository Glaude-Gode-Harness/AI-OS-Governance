-- Rollback for workers/findings/bi-migrations/0001_bi_search_fts.sql (BI D1 only).
--
-- The FTS5 tables are a derived index; dropping them returns platform-economics-bi to
-- its pre-migration shape (33 tables / 4 views / 14 triggers; see bi-migrations/README.md).
-- No base table, claim, evidence, rule, template or ACL row is touched. After rollback,
-- `bi_search` transparently falls back to its original LIKE path.
--
-- Apply only through an owner-approved Watchdog apply_migration request against
-- platform-economics-bi (not FINDINGS_DB). FTS shadow tables (`bi_fts_*_data`, `_idx`,
-- `_content`, `_docsize`, `_config`) are dropped automatically with their virtual table.

DROP TRIGGER IF EXISTS trg_bi_fts_claims_ai;
DROP TRIGGER IF EXISTS trg_bi_fts_claims_au;
DROP TRIGGER IF EXISTS trg_bi_fts_claims_ad;
DROP TRIGGER IF EXISTS trg_bi_fts_rules_ai;
DROP TRIGGER IF EXISTS trg_bi_fts_rules_au;
DROP TRIGGER IF EXISTS trg_bi_fts_rules_ad;
DROP TRIGGER IF EXISTS trg_bi_fts_evidence_ai;
DROP TRIGGER IF EXISTS trg_bi_fts_templates_ai;
DROP TRIGGER IF EXISTS trg_bi_fts_templates_au;
DROP TRIGGER IF EXISTS trg_bi_fts_templates_ad;

DROP TABLE IF EXISTS bi_fts_claims;
DROP TABLE IF EXISTS bi_fts_rules;
DROP TABLE IF EXISTS bi_fts_evidence;
DROP TABLE IF EXISTS bi_fts_templates;
