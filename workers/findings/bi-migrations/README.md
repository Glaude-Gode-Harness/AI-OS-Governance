# BI D1 migration: FTS5 retrieval index (O3, 2026-12-25)

`0001_bi_search_fts.sql` adds a **derived FTS5 retrieval index** over the existing
`platform-economics-bi` records. It creates no second authoritative graph: no new claims,
evidence, edges, scope, ACL or lap records. The base tables (`claims`, `rules`, `evidence`,
`appbuilder_template_links`) remain the single source of truth / authority. The read path
in `workers/findings/src/bi-read.mjs` (`biSearch`) uses the index as a candidate prefilter,
keeps the original LIKE predicate and scope/status/citation/unknown semantics on the base
tables, and falls back to LIKE when FTS is unavailable or stale.

- **Stable-ID key (owner review must-fix):** the FTS tables are keyed on the entity's
  stable TEXT id (`claim_id UNINDEXED`, `rule_id`, `evidence_id`, `template_id`) and the
  read path joins `base.id = bi_fts_*.id_column`. They do **not** join on base-table
  `rowid`: base tables have TEXT primary keys and ordinary rowids that can change on
  REPLACE / bulk rebuild / VACUUM, and a rowid join could return the **wrong** row.
  Triggers insert/update/delete FTS rows by stable id (including when a base id changes).
- **Derived copy, not "no second store":** the FTS5 tables use the default contentful mode,
  so the indexed text is stored in the FTS `_content` shadow tables as a derived copy.
  Authority remains the base tables. Contentful mode keeps DELETE-by-id/backfill/rollback
  simple; external-content or contentless variants are a possible later optimization
  (benchmark before scaling).
- **Write dependency (not unqualified "additive"):** the migration adds schema objects and
  changes no base rows, but the 10 triggers make base writes on `claims`/`rules`/
  `evidence`/`appbuilder_template_links` execute FTS writes in the same transaction. If
  the FTS tables/shadow tables are corrupted/dropped or a trigger fails, base writes can
  fail until repaired. Rollback drops the triggers first, then the FTS tables, restoring
  independent base writes. **Accepted O3 dependency/risk**; recovery is SQL rollback +
  re-apply/backfill, not a dump restore.
- **Partial staleness guard:** `biSearch` runs a per-group count guard comparing each
  `bi_fts_*` row count to its base-table count. On divergence that group falls back to
  LIKE with `fallbackReasons` including `fts_count_mismatch`; a missing/unsupported FTS
  table yields `fts_unavailable`. (Count divergence only: equal-count row substitution is
  not detected by the guard; triggers + stable-id join prevent wrong-row joins, and
  re-running the migration rebuilds the index.)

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
  `dsh-watchdog-admin/lib/cloudflare-d1.js`. No agent applies it; no live apply has been
  performed.
- **Host adapter prerequisite (PR #46, paired):** the live Host adapter must include
  AI-OS-Harness `feat/host-adapter-fts-20261225` **PR #46 head `634d708`** (merged and
  loaded by the live Host): virtual-table-safe export (`dump_options:{compatibility:
  'sqlite3_cli_only'}`), post-export folded into `verified`, rollback pre-apply export
  safe, null format/inventory on post-apply setup failure, explicit `inventoryTruncated`.
  See `verification/host-adapter-fts/REPORT.md` + `verification/host-adapter-fts-fix/REPORT.md`.
  PR #46 and PR #30 are a **pair**: #46 (Host adapter) ↔ #30 (this FTS migration/code).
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
- `migration:<path under a migrationRoot>` + `migration_sha256:835cbc21f11b130ead467ae464db05aa88dabc1689893bed26122b60f7a6256f`
  (stable-id migration; rollback file sha256 unchanged:
  `2c6c5b1d834b29f8405408dfb5d995df7534f05916e91a38d07473ad8fc98067`)
- `schema_objects:57_tables_4_views_24_triggers` (stable-id re-key does not change counts)
- goal/task refs: **G-239**, **T-808** (program), **T-813** (O3 task)
- `approval`: owner-attended (same pattern as prior BI requests such as
  `bi-apply-migration-20261216-d7ac-r2.request.json`)
- Corrected template: `verification/bi-fts/evidence/bi-fts-apply-migration-request.TEMPLATE.json`
  (updated with the new sha256, stable-id/derived-copy/trigger-dependency notes, PR #46
  head `634d708`, and the owner-accepted forensic-only-dump limitation).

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

## Export / backup limitation (owner-accepted risk; paired with PR #46)

Once FTS virtual tables exist, D1's export requires
`dump_options.compatibility = "sqlite3_cli_only"`: it **includes the virtual tables but
cannot be re-imported into D1** (forensic-only). The owner accepted this limitation/risk
(O3, 2026-12-25): recovery is the owner-approved **SQL rollback + re-apply/backfill**, not
a dump restore. If restorable D1 backups matter more than FTS5 convenience, the alternative
is a normal (non-virtual) derived table holding trigram keys (or another ordinary indexed
lookup table) kept in sync by triggers and queried through ordinary B-tree indexes, which
keeps standard importable `d1` dumps; not implemented here. The PR #46 adapter uses
`sqlite3_cli_only` automatically for virtual-table exports and gates post-apply export
failures into `blocked`.

## Rollback (exercised on a scratch DB)

`0001_bi_search_fts.rollback.sql` drops the 10 triggers first, then the 4 FTS tables
(shadow tables go with them); base rows are untouched and base writes become independent
of FTS again. It returns counts to 33 tables / 4 views / 14 triggers / 34 indexes.

Owner path: with the fixed adapter loaded, submit a separate owner-approved
`apply_migration` request with the rollback SQL (sha256
`2c6c5b1d834b29f8405408dfb5d995df7534f05916e91a38d07473ad8fc98067`, expected
`33_tables_4_views_14_triggers`). Its pre-apply export automatically uses
`sqlite3_cli_only` because the FTS tables still exist; after rollback the post-apply
export returns to standard `d1`. If the fixed adapter is not loaded, use a Host direct
rollback path or update the adapter first (the old adapter's standard pre-apply export
fails before the rollback SQL runs).

Scratch-DB exercise (apply → rollback → re-apply, W7 base rows): see
`verification/bi-fts-stable-id/rollback-probe.mjs` and its evidence — schema
33/4/14/34 → 57/4/24/34 → 33/4/14/34 → 57/4/24/34; base rows (claims 177, rules 20,
evidence 177, templates 41) identical at every step; FTS counts equal base counts after
each apply/re-apply; search is `fts` before/after and `like` (`fts_unavailable`) after
rollback; LIKE baseline complete sets match; a base rowid remap after re-apply still
returns the correct claim via the stable-id join. No live BI apply.

## Verification performed locally (not production)

- `wrangler 4.167.0 d1 execute --local` (workerd local D1): real BI-SCHEMA.sql + this
  stable-id migration applied cleanly; counts 57/4/24/34; insert/update/delete triggers by
  id kept FTS counts aligned and FTS matches returned by `claim_id`/`rule_id`/
  `evidence_id`; rollback → 33/4/14/34 with virtual-table detection 0; re-apply → 57/4/24/34
  and detection 4; evidence UPDATE still aborts (`append-only`).
- Findings worker tests (`node --import ./tests/support/cloudflare-shim.mjs --test`):
  `tests/bi-fts.test.mjs` **13 tests**: backfill/idempotency/counts/stable-id columns,
  FTS==LIKE complete sets, triggers-vs-backfill, fallback (short/missing/stale count
  guard/empty), scope/ACL/status filters, trigger sync insert/update/delete, literal
  special chars, non-ASCII, rollback with base snapshot, stable-id rowid remap + duplicate
  cleanup, count-guard partial staleness, empty-text fallback, id-join query plan.
  `bi-read.test.mjs` 4/4; full findings suite **183/183**.
- Scratch rollback probe: **21/21** checks (see above).
- Not verified: live production D1 DDL/virtual-table creation and export API behaviour
  (owner/Host route; read-only inspection only). Production FTS5 DDL remains the main
  unverified item; local D1 + node SQLite evidence only.
