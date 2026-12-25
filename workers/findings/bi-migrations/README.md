# BI D1 migration: FTS5 retrieval index (O3, 2026-12-25)

`0001_bi_search_fts.sql` adds a **derived FTS5 retrieval index** over the existing
`platform-economics-bi` records. It does not create a second knowledge graph, store,
claim, evidence or scope record: the base tables (`claims`, `rules`, `evidence`,
`appbuilder_template_links`) stay authoritative. The read path in
`workers/findings/src/bi-read.mjs` (`biSearch`) uses the index as a candidate prefilter,
keeps the original LIKE predicate and scope/status/citation semantics on the base
tables, and falls back to LIKE when FTS is unavailable.

## Owner map (important)

- **This is a BI_DB migration, not a race-team-findings migration.**
  `workers/findings/migrations/` is bound to `FINDINGS_DB` (`migrations_dir` in
  `workers/findings/wrangler.toml`) and must **not** receive this file. `BI_DB` has no
  `migrations_dir`; its schema was created and evolved through the Host/Watchdog
  `apply_migration` path (`BI-SCHEMA.sql` under
  `/home/jason/.dsh/storages/bi-20261216/`).
- Apply only through an **owner-approved Watchdog `apply_migration` request** against
  `platform-economics-bi` (`fe7ea3c5-6723-4be8-892a-3842ba508422`, account
  `6ebd6fd405000633fd2129468f69c9da`), executed by
  `dsh-watchdog-admin/lib/cloudflare-d1.js`. No agent applies it.
- The live web profile's `migrationRoots` are
  `/home/jason/src/AI-OS-Governance` and `/home/jason/.dsh/storages/bi-20261216`
  (`cordis.patch.yml`). A worktree outside those roots is not resolvable; after this
  branch is merged to `main`, the ref is
  `migration:workers/findings/bi-migrations/0001_bi_search_fts.sql`, or the file can be
  copied under `/home/jason/.dsh/storages/bi-20261216/` with its sha256 recorded.
- Do **not** run `wrangler d1 migrations apply` for this file: the findings Worker's
  `db:migrate` script targets `race-team-findings` only.

## Current migration request fields (for the owner route)

- `operation`: `apply_migration`
- `target.resourceRef`: `6ebd6fd405000633fd2129468f69c9da/fe7ea3c5-6723-4be8-892a-3842ba508422`
- `migration:<path under a migrationRoot>` + `migration_sha256:<sha256 of the SQL file>`
- `schema_objects:57_tables_4_views_24_triggers` (see counts below)
- `approval`: owner-attended (same pattern as prior BI requests such as
  `bi-apply-migration-20261216-d7ac-r2.request.json`)

## Schema object counts (verified on local D1 with the real BI-SCHEMA + this migration)

Using the Host adapter's `USER_SCHEMA` filter (excludes `sqlite_%` and `_cf_%`):

| Object | Before | After | Delta |
| --- | --- | --- | --- |
| tables | 33 | 57 | +4 FTS5 virtual tables + 20 FTS5 shadow tables (`_data`, `_idx`, `_content`, `_docsize`, `_config` × 4) |
| views | 4 | 4 | 0 |
| triggers | 14 | 24 | +10 sync triggers (claims 3, rules 3, evidence 1, templates 3) |
| indexes | 34 | 34 | 0 (FTS5 internal structures are shadow tables, not `type='index'` rows) |

`evidence` is append-only (its own BEFORE UPDATE/DELETE triggers abort), so it has only
an AFTER INSERT sync trigger. The migration is ordered tables → triggers → backfill so a
retry after a partial failure is safe and idempotent: `IF NOT EXISTS` DDL, then the
derived rows are `DELETE`d and rebuilt from the base tables.

## Host adapter blocker before live apply (owner/Host action)

The D1 export rule for databases containing virtual tables changed on 2026-11-12:
standard export still refuses virtual tables; a SQLite-CLI-compatible dump is available
with `dump_options.compatibility = "sqlite3_cli_only"`, and that dump is **not
importable back into D1**.

The current Host adapter (`cloudflare-d1.js` `exportDatabase`) posts
`{ output_format: 'polling' }` without `dump_options`, and `executeApplyMigration` runs
the migration **before** the post-apply export. On a pre/post-export-required request
against BI after this migration, the post-apply export will fail and the request will
report `blocked` even though the DDL already ran. Before the first live apply:

1. Update the Host adapter's `exportDatabase` to pass
   `dump_options: { compatibility: 'sqlite3_cli_only' }` when the database contains
   virtual tables (or for all BI exports), or define another owner-approved pre/post
   backup/rollback evidence that the adapter accepts; and
2. Update the request's `schema_objects` to `57_tables_4_views_24_triggers` (the
   adapter compares exact counts and checks `trg_rules_cap20_insert` and active weight
   sums, which this migration does not change).

Rollback is cheap and lossless for base data: apply
`0001_bi_search_fts.rollback.sql` (drops the 10 triggers and 4 FTS5 tables; no base
rows touched), returning counts to 33/4/14. Prefer recording a pre-apply export when
possible; the `sqlite3_cli_only` dump is a forensic reference, not a restore path.

## Verification performed locally (not production)

- `wrangler 4.167.0 d1 execute --local` (workerd local D1): BI-SCHEMA.sql then this
  migration applied cleanly; FTS5 `trigram` tables, triggers and backfill worked; counts
  57/4/24/34.
- Findings worker tests (`node --import ./tests/support/cloudflare-shim.mjs --test`):
  `tests/bi-fts.test.mjs` (10 tests) covers backfill, sync triggers, LIKE fallback,
  scope/ACL/status filters, citations/unknown semantics, literal special characters,
  non-ASCII fallback, rollback, and query plan. Existing `bi-read.test.mjs`, full
  findings suite pass.
- Not verified: live production D1 DDL/virtual-table creation (read-only inspection
  only; no live writes), and the Host export behaviour with `dump_options` (outside this
  repo/scope). Confirm both on the owner route.
