/**
 * BI scoped read API + MCP tools (BI-SCHEMA-DESIGN.md §3). Read-only, executed only
 * against env.BI_DB. Every call requires an active BI principal with the `bi.read`
 * permission in `principal_roles`/`role_permissions`; the caller identity for the
 * findings bearer is env.BI_READ_PRINCIPAL (owner-provisioned principal row).
 * Scope filtering happens in SQL (global rows are readable by any bi.read principal;
 * vertical/product/profile rows require a matching grant, and a global '*' grant
 * allows all scopes). Edges never expand a caller's scope; missing, unverified or
 * out-of-scope data returns an explicit `unknown`, never an inferred answer.
 *
 * Retrieval (O3, 2026-12-25): `bi_search` uses the BI D1 FTS5 index (migration
 * `bi-migrations/0001_bi_search_fts.sql`) as a candidate prefilter, then applies the
 * original LIKE predicate and scope/status filters on the base tables so results stay
 * exact. FTS rows are keyed and joined on the entity's stable TEXT id (`claim_id`,
 * `rule_id`, `evidence_id`, `template_id`), never on base-table rowid (rowids can change
 * on REPLACE/bulk rebuild/VACUUM and a rowid join could return the wrong row). FTS5
 * contentful tables hold a derived copy of the indexed text in `_content` shadow tables;
 * the base tables remain the single source of truth/authority. When the FTS tables are
 * absent/unsupported, the query is shorter than the trigram minimum, contains
 * non-ASCII/control characters, a group's FTS row count diverges from its base count
 * (`fts_count_mismatch`), or the index returns nothing, the search falls back to the
 * original LIKE path. `retrieval` in the response reports which path each group used.
 */
const SCHEMA_VERSION = 'bi.read@1'
const MAX_LIMIT = 50

const json = (status, body) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json; charset=utf-8' } })
const isNonEmpty = (v) => typeof v === 'string' && v.trim().length > 0
const clampLimit = (v) => { const n = Number.parseInt(v ?? '20', 10); return Number.isFinite(n) ? Math.max(1, Math.min(MAX_LIMIT, n)) : 20 }
const likeEscape = (q) => `%${String(q).replace(/[\\%_]/g, '\\$&')}%`
const parseJson = (v) => { try { return v === null || v === undefined ? null : JSON.parse(v) } catch { return null } }
const asOf = () => new Date().toISOString()

function envelope(scope, extra) {
  return { schema_version: SCHEMA_VERSION, scope, as_of: asOf(), citations: [], unknowns: [], status: 'ok', ...extra }
}

function unknown(scope, reason, extra = {}) {
  return { ok: true, status: 200, ...envelope(scope, { status: 'unknown', unknowns: [{ code: extra.code ?? 'unknown', reason }], ...extra.body }) }
}

/** Resolve the BI read principal + granted scopes. Fails closed. */
export async function authorizeBiRead(env, now = asOf()) {
  if (!env.BI_DB) return { ok: false, status: 503, errors: ['BI_DB binding not configured'] }
  const subject = env.BI_READ_PRINCIPAL
  if (!isNonEmpty(subject)) return { ok: false, status: 403, errors: ['BI_READ_PRINCIPAL not configured'] }
  const principal = await env.BI_DB.prepare("SELECT id, subject, principal_kind, status FROM principals WHERE (subject = ? OR id = ?) AND status = 'active'").bind(subject, subject).first()
  if (!principal) return { ok: false, status: 403, errors: ['bi.read principal not found or disabled'] }
  const rows = await env.BI_DB.prepare(`SELECT pr.scope_type, pr.scope_id, pr.expires_at FROM principal_roles pr JOIN role_permissions rp ON rp.role_id = pr.role_id AND rp.permission = 'bi.read' JOIN roles r ON r.id = pr.role_id AND r.status = 'active' WHERE pr.principal_id = ?`).bind(principal.id).all()
  const scopes = (rows?.results ?? []).filter(r => !r.expires_at || r.expires_at > now).map(r => ({ scope_type: r.scope_type, scope_id: r.scope_id }))
  if (scopes.length === 0) return { ok: false, status: 403, errors: ['principal has no bi.read permission'] }
  return { ok: true, principal, scopes, allScopes: scopes.some(s => s.scope_type === 'global' && (s.scope_id === '*' || s.scope_id === 'global')) }
}

function scopeSummary(auth) {
  return auth.allScopes ? { grants: 'global:*' } : { grants: auth.scopes }
}

/** SQL fragment limiting rows to global rows + explicitly granted scopes. */
function scopeSql(alias, auth) {
  if (auth.allScopes) return { sql: '1=1', params: [] }
  const parts = [`${alias}.scope_type = 'global'`]
  const params = []
  for (const s of auth.scopes) {
    // A '*' scope_id wildcard grants every row of that scope_type (same semantics as
    // canAccessScope); otherwise the row's scope_id must equal the granted id exactly.
    if (s.scope_id === '*') { parts.push(`${alias}.scope_type = ?`); params.push(s.scope_type) }
    else { parts.push(`(${alias}.scope_type = ? AND ${alias}.scope_id = ?)`); params.push(s.scope_type, s.scope_id) }
  }
  return { sql: `(${parts.join(' OR ')})`, params }
}

/** SQL filter limiting rows with a product_id column to the caller's product grants. */
function productScopeSql(alias, auth) {
  if (auth.allScopes) return { sql: '1=1', params: [] }
  const grants = auth.scopes.filter(s => s.scope_type === 'product').map(s => s.scope_id)
  if (grants.length === 0) return { sql: '0=1', params: [] }
  if (grants.includes('*')) return { sql: '1=1', params: [] }
  const marks = grants.map(() => '?').join(',')
  return { sql: `(${alias}.product_id IN (SELECT p.id FROM products p WHERE p.id IN (${marks}) OR p.slug IN (${marks})))`, params: [...grants, ...grants] }
}

function canAccessScope(auth, type, ids) {
  if (auth.allScopes) return true
  if (type === 'global') return true
  return auth.scopes.some(s => s.scope_type === type && (s.scope_id === '*' || ids.includes(s.scope_id)))
}

async function all(env, sql, params = []) { return (await env.BI_DB.prepare(sql).bind(...params).all())?.results ?? [] }
async function first(env, sql, params = []) { return (await env.BI_DB.prepare(sql).bind(...params).first()) ?? null }

async function claimCitations(env, claimIds) {
  const out = new Map()
  for (let i = 0; i < claimIds.length; i += 50) {
    const chunk = claimIds.slice(i, i + 50)
    const rows = await all(env, `SELECT cc.claim_id, e.id AS evidence_id, e.source_url, e.quote, e.quote_sha256, e.locator, e.evidence_status FROM claim_citations cc JOIN evidence e ON e.id = cc.evidence_id WHERE cc.claim_id IN (${chunk.map(() => '?').join(',')})`, chunk)
    for (const r of rows) { if (!out.has(r.claim_id)) out.set(r.claim_id, []); out.get(r.claim_id).push({ evidenceId: r.evidence_id, sourceUrl: r.source_url, quote: r.quote, quoteSha256: r.quote_sha256, locator: r.locator, evidenceStatus: r.evidence_status }) }
  }
  return out
}

const FTS_GROUPS = ['claims', 'rules', 'templates', 'evidence']
const FTS_MIN_CHARS = 3
/** FTS5 trigram phrase: quote the whole user string so it can never be parsed as FTS5
 *  operators (`OR`, `NEAR`, `-`, `*`, `:`); embedded double quotes are doubled. */
const ftsPhrase = (q) => `"${String(q).replace(/"/g, '""')}"`

async function biSearch(env, auth, args) {
  const q = args?.q
  if (!isNonEmpty(q)) return { ok: false, status: 400, errors: ['q required'] }
  const limit = clampLimit(args.limit)
  const pattern = likeEscape(q)
  const scope = scopeSql('c', auth)
  // Trigram needs >= 3 characters. Non-printable/non-ASCII queries use LIKE directly so
  // Unicode case-folding/normalization cannot change LIKE's exact match semantics.
  const canFts = [...q].length >= FTS_MIN_CHARS && /^[\x20-\x7E]+$/.test(q)
  const match = ftsPhrase(q)
  const groups = {}
  const fallbackReasons = []
  /**
   * Run one search group. FTS narrows candidates; the original LIKE predicate is
   * applied on the joined base rows so the match set stays exact (LIKE is the
   * declared semantics, FTS is only the index). Fallback to LIKE when:
   *  - the query is shorter than the trigram minimum (3 chars) or contains non-ASCII /
   *    control characters (LIKE's exact Unicode case semantics),
   *  - the per-group count guard detects a stale/partial index: FTS row count differs
   *    from the base-table count (`fts_count_mismatch`) — covers partial staleness where
   *    FTS would otherwise silently return fewer rows,
   *  - FTS throws (tables absent / FTS unsupported / query rejected), or
   *  - FTS returns no rows (an empty index must not turn a match into no_match).
   */
  const runGroup = async (group, { guardSql, ftsSql, ftsParams, likeSql, likeParams }) => {
    let rows
    let path = 'like'
    let fallback = null
    if (!canFts) {
      rows = await all(env, likeSql, likeParams)
      fallback = [...q].length < FTS_MIN_CHARS ? 'short_query' : 'unsupported_query_chars'
    } else {
      try {
        // Cheap count guard: if this FTS table's row count diverges from its base table's
        // count, the index may be partially stale; use LIKE for this group instead.
        // (One row: { fts_count, base_count }.)
        const guardRows = await all(env, guardSql)
        const guard = guardRows[0] ?? {}
        const ftsCount = Number(guard.fts_count ?? -1)
        const baseCount = Number(guard.base_count ?? -2)
        if (ftsCount !== baseCount) {
          rows = await all(env, likeSql, likeParams)
          path = 'like'
          fallback = 'fts_count_mismatch'
        } else {
          rows = await all(env, ftsSql, ftsParams)
          path = 'fts'
          if (rows.length === 0) {
            const likeRows = await all(env, likeSql, likeParams)
            if (likeRows.length > 0) { rows = likeRows; path = 'like'; fallback = 'fts_empty_fallback' }
          }
        }
      } catch {
        rows = await all(env, likeSql, likeParams)
        path = 'like'
        fallback = 'fts_unavailable'
      }
    }
    groups[group] = path
    if (fallback && !fallbackReasons.includes(fallback)) fallbackReasons.push(fallback)
    return rows
  }

  const claimExtra = []
  const claimExtraParams = []
  if (isNonEmpty(args.status)) { claimExtra.push('c.status = ?'); claimExtraParams.push(args.status) }
  if (isNonEmpty(args.verticalId)) { claimExtra.push("c.scope_type = 'vertical' AND c.scope_id IN (?, ?)"); claimExtraParams.push(args.verticalId, args.verticalId.replace(/^vertical:/, '')) }
  if (isNonEmpty(args.productId)) { claimExtra.push("c.scope_type = 'product' AND c.scope_id IN (?, ?)"); claimExtraParams.push(args.productId, args.productId.replace(/^product:/, '')) }
  const claimExtraSql = claimExtra.length > 0 ? ` AND ${claimExtra.join(' AND ')}` : ''
  const claimLike = "(c.title LIKE ? ESCAPE '\\' OR c.statement LIKE ? ESCAPE '\\')"
  const claimCols = 'c.id, c.claim_kind, c.title, c.statement, c.scope_type, c.scope_id, c.status, c.updated_at'
  const claims = await runGroup('claims', {
    guardSql: 'SELECT (SELECT COUNT(*) FROM bi_fts_claims) AS fts_count, (SELECT COUNT(*) FROM claims) AS base_count',
    ftsSql: `SELECT ${claimCols} FROM bi_fts_claims JOIN claims c ON c.id = bi_fts_claims.claim_id WHERE bi_fts_claims MATCH ? AND ${claimLike} AND ${scope.sql}${claimExtraSql} ORDER BY bm25(bi_fts_claims), c.updated_at DESC, c.id LIMIT ?`,
    ftsParams: [match, pattern, pattern, ...scope.params, ...claimExtraParams, limit],
    likeSql: `SELECT ${claimCols} FROM claims c WHERE ${claimLike} AND ${scope.sql}${claimExtraSql} ORDER BY c.updated_at DESC LIMIT ?`,
    likeParams: [pattern, pattern, ...scope.params, ...claimExtraParams, limit],
  })
  const cites = await claimCitations(env, claims.map(c => c.id))
  const claimResults = claims.map(c => ({ ...c, citations: cites.get(c.id) ?? [] }))

  const ruleLike = "(r.title LIKE ? ESCAPE '\\' OR r.statement LIKE ? ESCAPE '\\')"
  const ruleCols = 'r.id, r.code, r.title, r.statement, r.status, r.priority'
  const rules = await runGroup('rules', {
    guardSql: 'SELECT (SELECT COUNT(*) FROM bi_fts_rules) AS fts_count, (SELECT COUNT(*) FROM rules) AS base_count',
    ftsSql: `SELECT ${ruleCols} FROM bi_fts_rules JOIN rules r ON r.id = bi_fts_rules.rule_id WHERE bi_fts_rules MATCH ? AND ${ruleLike} ORDER BY bm25(bi_fts_rules), r.priority DESC, r.code LIMIT ?`,
    ftsParams: [match, pattern, pattern, limit],
    likeSql: `SELECT ${ruleCols} FROM rules r WHERE ${ruleLike} ORDER BY r.priority DESC, r.code LIMIT ?`,
    likeParams: [pattern, pattern, limit],
  })

  const templateLike = "(t.name LIKE ? ESCAPE '\\' OR COALESCE(t.description, '') LIKE ? ESCAPE '\\')"
  const templateCols = 't.template_id, t.name, t.description, t.family, t.maintenance_status, t.snapshot_digest, t.sync_status'
  const templates = await runGroup('templates', {
    guardSql: 'SELECT (SELECT COUNT(*) FROM bi_fts_templates) AS fts_count, (SELECT COUNT(*) FROM appbuilder_template_links) AS base_count',
    ftsSql: `SELECT ${templateCols} FROM bi_fts_templates JOIN appbuilder_template_links t ON t.template_id = bi_fts_templates.template_id WHERE bi_fts_templates MATCH ? AND ${templateLike} ORDER BY bm25(bi_fts_templates), t.name LIMIT ?`,
    ftsParams: [match, pattern, pattern, limit],
    likeSql: `SELECT ${templateCols} FROM appbuilder_template_links t WHERE ${templateLike} ORDER BY t.name LIMIT ?`,
    likeParams: [pattern, pattern, limit],
  })

  const evidenceLike = "(e.quote LIKE ? ESCAPE '\\' OR e.locator LIKE ? ESCAPE '\\') AND e.evidence_status <> 'rejected'"
  const evidenceCols = 'e.id, e.source_url, e.quote, e.locator, e.quote_sha256, e.evidence_status, e.confidence'
  const evidence = await runGroup('evidence', {
    guardSql: 'SELECT (SELECT COUNT(*) FROM bi_fts_evidence) AS fts_count, (SELECT COUNT(*) FROM evidence) AS base_count',
    ftsSql: `SELECT ${evidenceCols} FROM bi_fts_evidence JOIN evidence e ON e.id = bi_fts_evidence.evidence_id WHERE bi_fts_evidence MATCH ? AND ${evidenceLike} ORDER BY bm25(bi_fts_evidence), e.observed_at DESC, e.id LIMIT ?`,
    ftsParams: [match, pattern, pattern, limit],
    likeSql: `SELECT ${evidenceCols} FROM evidence e WHERE ${evidenceLike} ORDER BY e.observed_at DESC LIMIT ?`,
    likeParams: [pattern, pattern, limit],
  })

  const citations = [
    ...claimResults.flatMap(c => c.citations.map(x => ({ ...x, claimId: c.id }))),
    ...evidence.map(e => ({ evidenceId: e.id, sourceUrl: e.source_url, quote: e.quote, quoteSha256: e.quote_sha256, locator: e.locator, evidenceStatus: e.evidence_status })),
  ]
  const unknowns = []
  if (claimResults.length === 0 && rules.length === 0 && templates.length === 0 && evidence.length === 0) unknowns.push({ code: 'no_match', reason: `no scoped BI rows match ${JSON.stringify(q)}` })
  const mode = FTS_GROUPS.every(g => groups[g] === 'fts') ? 'fts' : (FTS_GROUPS.every(g => groups[g] === 'like') ? 'like' : 'mixed')
  return { ok: true, status: 200, ...envelope(scopeSummary(auth), { query: { q, verticalId: args.verticalId ?? null, productId: args.productId ?? null, status: args.status ?? null, limit }, retrieval: { mode, groups, fallbackReasons }, results: { claims: claimResults, rules, templates, evidence }, citations, unknowns, status: unknowns.length ? 'unknown' : 'ok' }) }
}

async function biGetClaim(env, auth, args) {
  if (!isNonEmpty(args?.id)) return { ok: false, status: 400, errors: ['id required'] }
  const claim = await first(env, 'SELECT c.id, c.claim_kind, c.title, c.statement, c.explanation, c.example_text, c.proof_text, c.proof_json, c.scope_type, c.scope_id, c.status, c.node_id, c.revision, c.created_at, c.updated_at FROM claims c WHERE c.id = ?', [args.id])
  if (!claim) return unknown(scopeSummary(auth), `claim ${args.id} not found`, { code: 'not_found' })
  if (claim.scope_type !== 'global' && !canAccessScope(auth, claim.scope_type, [claim.scope_id])) return unknown(scopeSummary(auth), `claim ${args.id} is outside the caller scope`, { code: 'out_of_scope' })
  const citesMap = await claimCitations(env, [claim.id])
  const citations = citesMap.get(claim.id) ?? []
  let neighbors = []
  let versions = []
  if (claim.node_id) {
    const edgeScope = scopeSql('e', auth)
    neighbors = await all(env, `SELECT e.id, e.edge_type, e.source_node_id, e.target_node_id, e.scope_type, e.scope_id, v.evidence_status, v.evidence_id, v.confidence FROM edges e JOIN edge_versions v ON v.edge_id = e.id AND v.version = e.current_version WHERE (e.source_node_id = ? OR e.target_node_id = ?) AND ${edgeScope.sql} ORDER BY e.edge_type, e.id LIMIT 50`, [claim.node_id, claim.node_id, ...edgeScope.params])
    versions = await all(env, 'SELECT id, version, label, properties_json, evidence_status, change_reason, valid_from, valid_to, created_at FROM node_versions WHERE node_id = ? ORDER BY version DESC LIMIT 20', [claim.node_id])
  }
  const unknowns = []
  if (claim.status !== 'active') unknowns.push({ code: 'not_active', reason: `claim status is ${claim.status}` })
  if (citations.length === 0) unknowns.push({ code: 'no_citations', reason: 'claim has no evidence citations' })
  return { ok: true, status: 200, ...envelope(scopeSummary(auth), { claim, citations, graph: { neighbors, versions }, unknowns, status: unknowns.length ? 'partial' : 'ok' }) }
}

async function biGetVertical(env, auth, args) {
  const key = args?.slug ?? args?.id
  if (!isNonEmpty(key)) return { ok: false, status: 400, errors: ['slug or id required'] }
  const vertical = await first(env, 'SELECT id, slug, name, description, status, owner, created_at, updated_at FROM verticals WHERE slug = ? OR id = ?', [key, key])
  if (!vertical) return unknown(scopeSummary(auth), `vertical ${key} not found`, { code: 'not_found' })
  if (!canAccessScope(auth, 'vertical', [vertical.id, vertical.slug])) return unknown(scopeSummary(auth), `vertical ${key} is outside the caller scope`, { code: 'out_of_scope' })
  const examples = await all(env, 'SELECT id, example_kind, title, body, example_json, status FROM vertical_examples WHERE vertical_id = ? AND status = ? ORDER BY example_kind, title LIMIT 100', [vertical.id, 'active'])
  const claims = await all(env, "SELECT id, claim_kind, title, statement, status, updated_at FROM claims WHERE scope_type = 'vertical' AND scope_id IN (?, ?) ORDER BY updated_at DESC LIMIT 50", [vertical.id, vertical.slug])
  const unknowns = []
  if (examples.length === 0) unknowns.push({ code: 'no_examples', reason: 'no active vertical examples' })
  return { ok: true, status: 200, ...envelope(scopeSummary(auth), { vertical, examples: examples.map(e => ({ ...e, example: parseJson(e.example_json) })), claims, unknowns, status: unknowns.length ? 'partial' : 'ok' }) }
}

async function biListRules(env, auth, args) {
  const params = []
  let sql = 'SELECT id, code, title, statement, rationale, status, priority, owner, revision, updated_at FROM rules WHERE 1=1'
  if (isNonEmpty(args?.status)) { sql += ' AND status = ?'; params.push(args.status) }
  if (isNonEmpty(args?.verticalId)) { sql += " AND 'rule:' || id IN (SELECT DISTINCT source_node_id FROM edges WHERE edge_type = 'applies_to' AND target_node_id IN (?, ?))"; params.push(args.verticalId, args.verticalId.replace(/^vertical:/, '')) }
  sql += ' ORDER BY priority DESC, code LIMIT 20'
  const rules = await all(env, sql, params)
  const ruleIds = rules.map(r => r.id)
  let sources = []
  if (ruleIds.length > 0) {
    sources = await all(env, `SELECT rs.id, rs.rule_id, rs.source_document_id, rs.evidence_id, rs.locator, sd.title AS source_title, sd.url AS source_url, e.quote, e.quote_sha256, e.evidence_status FROM rule_sources rs LEFT JOIN source_documents sd ON sd.id = rs.source_document_id LEFT JOIN evidence e ON e.id = rs.evidence_id WHERE rs.rule_id IN (${ruleIds.map(() => '?').join(',')}) ORDER BY rs.rule_id, rs.id`, ruleIds)
  }
  const byRule = new Map()
  for (const s of sources) { if (!byRule.has(s.rule_id)) byRule.set(s.rule_id, []); byRule.get(s.rule_id).push(s) }
  const results = rules.map(r => ({ ...r, sources: byRule.get(r.id) ?? [] }))
  return { ok: true, status: 200, ...envelope(scopeSummary(auth), { rules: results, citations: results.flatMap(r => r.sources.map(s => ({ ruleId: r.id, sourceDocumentId: s.source_document_id, evidenceId: s.evidence_id, sourceUrl: s.source_url, quote: s.quote, quoteSha256: s.quote_sha256, evidenceStatus: s.evidence_status }))), unknowns: results.length === 0 ? [{ code: 'no_rules', reason: 'no rules match the filters' }] : [], status: results.length === 0 ? 'unknown' : 'ok' }) }
}

async function biGetTemplate(env, auth, args) {
  if (!isNonEmpty(args?.templateId)) return { ok: false, status: 400, errors: ['templateId required'] }
  const link = await first(env, 'SELECT template_id, source_database, source_table, source_id, source_hash, source_updated_at, package_json_hash, repo, path, name, description, maintenance_status, license, family, research_status, upstream_url, vertical_overlay_json, snapshot_json, snapshot_digest, synced_at, node_id, sync_status FROM appbuilder_template_links WHERE template_id = ?', [args.templateId])
  if (!link) return unknown(scopeSummary(auth), `template ${args.templateId} not found`, { code: 'not_found' })
  const attachments = await all(env, 'SELECT id, attachment_kind, raw_value, normalized_id, node_id, source_field, evidence_status, curation_note FROM template_kg_attachments WHERE template_id = ? ORDER BY attachment_kind, normalized_id LIMIT 600', [args.templateId])
  return { ok: true, status: 200, ...envelope(scopeSummary(auth), { template: { ...link, snapshot: parseJson(link.snapshot_json), verticalOverlay: parseJson(link.vertical_overlay_json) }, attachments, unknowns: [], status: 'ok' }) }
}

async function biGetProduct(env, auth, args) {
  const key = args?.slug ?? args?.id
  if (!isNonEmpty(key)) return { ok: false, status: 400, errors: ['slug or id required'] }
  const product = await first(env, 'SELECT id, slug, name, description, vertical_id, status, owner, revision, created_at, updated_at FROM products WHERE slug = ? OR id = ?', [key, key])
  if (!product) return unknown(scopeSummary(auth), `product ${key} not found`, { code: 'not_found' })
  if (!canAccessScope(auth, 'product', [product.id, product.slug])) return unknown(scopeSummary(auth), `product ${key} is outside the caller scope`, { code: 'out_of_scope' })
  const boundaries = await all(env, 'SELECT id, boundary_type, statement, evidence_id, claim_id, status, created_at, updated_at FROM product_boundaries WHERE product_id = ? AND status = ? ORDER BY boundary_type, id LIMIT 100', [product.id, 'active'])
  const evidenceIds = [...new Set(boundaries.map(b => b.evidence_id).filter(Boolean))]
  let evidence = []
  if (evidenceIds.length > 0) evidence = await all(env, `SELECT id, evidence_kind, source_url, quote, quote_sha256, locator, evidence_status, confidence FROM evidence WHERE id IN (${evidenceIds.map(() => '?').join(',')})`, evidenceIds)
  return { ok: true, status: 200, ...envelope(scopeSummary(auth), { product, boundaries, evidence, citations: evidence.map(e => ({ evidenceId: e.id, sourceUrl: e.source_url, quote: e.quote, quoteSha256: e.quote_sha256, locator: e.locator, evidenceStatus: e.evidence_status })), unknowns: boundaries.length === 0 ? [{ code: 'no_boundaries', reason: 'product has no active boundaries' }] : [], status: boundaries.length === 0 ? 'partial' : 'ok' }) }
}

async function biGetWeightProfile(env, auth, args) {
  const key = args?.profileId ?? args?.slug
  if (!isNonEmpty(key)) return { ok: false, status: 400, errors: ['profileId or slug required'] }
  const profile = await first(env, 'SELECT id, slug, name, description, status, owner, revision, updated_at FROM admin_profiles WHERE id = ? OR slug = ?', [key, key])
  if (!profile) return unknown(scopeSummary(auth), `weight profile ${key} not found`, { code: 'not_found' })
  if (!canAccessScope(auth, 'profile', [profile.id, profile.slug])) return unknown(scopeSummary(auth), `profile ${key} is outside the caller scope`, { code: 'out_of_scope' })
  const sets = await all(env, 'SELECT id, profile_id, name, version, release_rules_json, status, digest, created_at, updated_at, created_by, approved_by, approval_ref FROM weight_sets WHERE profile_id = ? AND status = ? ORDER BY version DESC LIMIT 5', [profile.id, 'active'])
  const withItems = []
  for (const s of sets) {
    const items = await all(env, 'SELECT objective_key, weight, target, cap, direction FROM weight_items WHERE weight_set_id = ? ORDER BY objective_key', [s.id])
    withItems.push({ ...s, releaseRules: parseJson(s.release_rules_json), items })
  }
  return { ok: true, status: 200, ...envelope(scopeSummary(auth), { profile, weightSets: withItems, unknowns: withItems.length === 0 ? [{ code: 'no_active_weight_set', reason: 'profile has no active weight set' }] : [], status: withItems.length === 0 ? 'unknown' : 'ok' }) }
}

async function biGetBoostState(env, auth, args) {
  const filters = []
  const params = []
  if (isNonEmpty(args?.accountId)) { filters.push('bt.account_id = ?'); params.push(args.accountId) }
  if (isNonEmpty(args?.installationId)) { filters.push('bt.installation_id = ?'); params.push(args.installationId) }
  if (isNonEmpty(args?.productId)) { filters.push('bt.product_id = ?'); params.push(args.productId) }
  if (filters.length === 0) return { ok: false, status: 400, errors: ['accountId, installationId or productId required'] }
  if (isNonEmpty(args?.productId)) {
    const product = await first(env, 'SELECT id, slug FROM products WHERE id = ? OR slug = ?', [args.productId, args.productId])
    const ids = product ? [product.id, product.slug] : [args.productId]
    if (!canAccessScope(auth, 'product', ids)) return unknown(scopeSummary(auth), 'boost state is outside the caller scope', { code: 'out_of_scope' })
  }
  // Product scope is enforced in SQL for EVERY lookup path (account/installation/product),
  // so an accountId or installationId lookup can never return out-of-scope products.
  const productScope = productScopeSql('bt', auth)
  if (isNonEmpty(args?.productId) && productScope.sql === '0=1') return unknown(scopeSummary(auth), 'boost state is outside the caller scope', { code: 'out_of_scope' })
  const rows = await all(env, `SELECT bt.id, bt.offer_id, bt.account_id, bt.installation_id, bt.product_id, bt.status, bt.trial_started_at, bt.trial_expires_at, bt.decision_due_at, bt.decision_at, bt.metadata_json, bo.offer_text, bo.status AS offer_status, bo.expires_at AS offer_expires_at FROM boost_trials bt JOIN boost_offers bo ON bo.id = bt.offer_id WHERE ${filters.join(' AND ')} AND ${productScope.sql} ORDER BY bt.created_at DESC LIMIT 20`, [...params, ...productScope.params])
  if (rows.length === 0) {
    const noProductGrant = !auth.allScopes && !auth.scopes.some(s => s.scope_type === 'product')
    return unknown(scopeSummary(auth), noProductGrant && !isNonEmpty(args?.productId) ? 'boost state is outside the caller scope' : 'no boost offer/trial matches the given identifiers', { code: noProductGrant && !isNonEmpty(args?.productId) ? 'out_of_scope' : 'not_found' })
  }
  const trials = rows.map(r => ({ ...r, metadata: parseJson(r.metadata_json) }))
  return { ok: true, status: 200, ...envelope(scopeSummary(auth), { trials, unknowns: [], status: 'ok' }) }
}

function dispatch(env, auth, operation, args) {
  switch (operation) {
    case 'bi_search': return biSearch(env, auth, args)
    case 'bi_get_claim': return biGetClaim(env, auth, args)
    case 'bi_get_vertical': return biGetVertical(env, auth, args)
    case 'bi_list_rules': return biListRules(env, auth, args)
    case 'bi_get_template': return biGetTemplate(env, auth, args)
    case 'bi_get_product': return biGetProduct(env, auth, args)
    case 'bi_get_weight_profile': return biGetWeightProfile(env, auth, args)
    case 'bi_get_boost_state': return biGetBoostState(env, auth, args)
    default: return null
  }
}

const TOOL_DEFS = {
  bi_search: { description: 'Search BI claims, rules, templates and evidence (scoped, max 50).', inputSchema: { type: 'object', properties: { q: { type: 'string' }, verticalId: { type: 'string' }, productId: { type: 'string' }, status: { type: 'string' }, limit: { type: 'integer', minimum: 1, maximum: 50 } }, required: ['q'] } },
  bi_get_claim: { description: 'Get a BI claim with citations, versions and scoped graph neighbours.', inputSchema: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] } },
  bi_get_vertical: { description: 'Get a BI vertical with looks_like/does_not_like examples and linked claims.', inputSchema: { type: 'object', properties: { slug: { type: 'string' }, id: { type: 'string' } } } },
  bi_list_rules: { description: 'List BI rules (max 20) with sources.', inputSchema: { type: 'object', properties: { verticalId: { type: 'string' }, status: { type: 'string' } } } },
  bi_get_template: { description: 'Get a BI template snapshot link, digest and knowledge-graph attachments.', inputSchema: { type: 'object', properties: { templateId: { type: 'string' } }, required: ['templateId'] } },
  bi_get_product: { description: 'Get a BI product with included/excluded/condition boundaries and evidence.', inputSchema: { type: 'object', properties: { slug: { type: 'string' }, id: { type: 'string' } } } },
  bi_get_weight_profile: { description: 'Get a BI weight profile with active weight sets/items and release rules (read-only).', inputSchema: { type: 'object', properties: { profileId: { type: 'string' }, slug: { type: 'string' } } } },
  bi_get_boost_state: { description: 'Get BI boost offer/trial state for an account, installation or product (read-only).', inputSchema: { type: 'object', properties: { accountId: { type: 'string' }, installationId: { type: 'string' }, productId: { type: 'string' } } } },
}

export const BI_READ_TOOLS = Object.entries(TOOL_DEFS).map(([name, def]) => ({ name, ...def }))

export async function handleBiReadTool(env, name, args) {
  if (!TOOL_DEFS[name]) return { ok: false, status: 404, errors: [`unknown BI read tool ${name}`] }
  const auth = await authorizeBiRead(env)
  if (!auth.ok) return { ok: false, status: auth.status, errors: auth.errors }
  return dispatch(env, auth, name, args ?? {})
}

/** Worker fetch handler for GET /api/bi/read/<operation> (bearer auth handled by the caller). */
export async function biReadApi(request, env, url) {
  if (request.method !== 'GET') return json(405, { ok: false, errors: ['GET only'] })
  const path = url.pathname.replace(/\/+$/, '')
  const match = path.match(/^\/api\/bi\/read\/([a-z-]+)$/)
  if (!match) return json(404, { ok: false, errors: ['not found'] })
  const map = { search: 'bi_search', claim: 'bi_get_claim', vertical: 'bi_get_vertical', rules: 'bi_list_rules', template: 'bi_get_template', product: 'bi_get_product', 'weight-profile': 'bi_get_weight_profile', 'boost-state': 'bi_get_boost_state' }
  const operation = map[match[1]]
  if (!operation) return json(404, { ok: false, errors: ['not found'] })
  const args = Object.fromEntries([...url.searchParams.entries()].filter(([, v]) => v !== ''))
  if (args.limit !== undefined) args.limit = Number(args.limit)
  const auth = await authorizeBiRead(env)
  if (!auth.ok) return json(auth.status, { ok: false, errors: auth.errors })
  const result = await dispatch(env, auth, operation, args)
  if (!result) return json(404, { ok: false, errors: ['not found'] })
  return json(typeof result.status === 'number' ? result.status : 200, result)
}
