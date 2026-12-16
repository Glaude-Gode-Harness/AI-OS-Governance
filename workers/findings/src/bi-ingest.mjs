/**
 * BI W7 ingestion: Host-authorised `bi.ingest` and `sync_templates` operations
 * (BI-SCHEMA-DESIGN.md §4). The findings Worker owns both the BI D1 binding
 * (`env.BI_DB`, database platform-economics-bi) and the findings binding
 * (`env.FINDINGS_DB`, race-team-findings). Requests arrive only from the Host
 * Watchdog runner with `x-host-token`; agents never receive D1 access.
 *
 * Contract: validate the complete envelope first (fail the whole batch on any
 * mismatch), then write in dependency order with INSERT OR IGNORE for stable IDs
 * (idempotent replay by run id + digest, append-safe versions). Statements run in
 * chunks through D1 `batch()`; `ingestion_runs` is completed only after every
 * chunk succeeds, so an interrupted run is retried rather than half-trusted.
 */
// Pure-JS SHA-256 so the Worker needs no nodejs_compat flag or extra runtime binding.
const SHA256_K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
])
export function sha256Hex(value) {
  const data = new TextEncoder().encode(String(value))
  const bitLen = data.length * 8
  const padLen = ((data.length + 9 + 63) >> 6) << 6
  const buf = new Uint8Array(padLen)
  buf.set(data)
  buf[data.length] = 0x80
  const view = new DataView(buf.buffer)
  view.setUint32(padLen - 8, Math.floor(bitLen / 0x100000000))
  view.setUint32(padLen - 4, bitLen >>> 0)
  const H = new Uint32Array([0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19])
  const W = new Uint32Array(64)
  for (let off = 0; off < padLen; off += 64) {
    for (let i = 0; i < 16; i++) W[i] = view.getUint32(off + i * 4)
    for (let i = 16; i < 64; i++) {
      const s0 = ((W[i - 15] >>> 7) | (W[i - 15] << 25)) ^ ((W[i - 15] >>> 18) | (W[i - 15] << 14)) ^ (W[i - 15] >>> 3)
      const s1 = ((W[i - 2] >>> 17) | (W[i - 2] << 15)) ^ ((W[i - 2] >>> 19) | (W[i - 2] << 13)) ^ (W[i - 2] >>> 10)
      W[i] = (W[i - 16] + s0 + W[i - 7] + s1) >>> 0
    }
    let [a, b, c, d, e, f, g, h] = H
    for (let i = 0; i < 64; i++) {
      const S1 = ((e >>> 6) | (e << 26)) ^ ((e >>> 11) | (e << 21)) ^ ((e >>> 25) | (e << 7))
      const ch = (e & f) ^ (~e & g)
      const t1 = (h + S1 + ch + SHA256_K[i] + W[i]) >>> 0
      const S0 = ((a >>> 2) | (a << 30)) ^ ((a >>> 13) | (a << 19)) ^ ((a >>> 22) | (a << 10))
      const maj = (a & b) ^ (a & c) ^ (b & c)
      const t2 = (S0 + maj) >>> 0
      h = g; g = f; f = e; e = (d + t1) >>> 0; d = c; c = b; b = a; a = (t1 + t2) >>> 0
    }
    H[0] = (H[0] + a) >>> 0; H[1] = (H[1] + b) >>> 0; H[2] = (H[2] + c) >>> 0; H[3] = (H[3] + d) >>> 0
    H[4] = (H[4] + e) >>> 0; H[5] = (H[5] + f) >>> 0; H[6] = (H[6] + g) >>> 0; H[7] = (H[7] + h) >>> 0
  }
  return [...H].map(x => x.toString(16).padStart(8, '0')).join('')
}
const sha256 = sha256Hex
const HEX64 = /^[0-9a-f]{64}$/
const ENVELOPE_SCHEMA = 'bi-ingestion-envelope@1'
const CHUNK = 100

const EVIDENCE_STATUSES = ['observed', 'declared', 'derived', 'inferred', 'verified', 'rejected', 'superseded']
const ENVELOPE_EVIDENCE_STATUS = {
  unverified: 'observed',
  partial: 'observed',
  proposal: 'inferred',
  'owner-directive': 'declared',
}
const ACCESS_STATUS = {
  open: 'open',
  'readable-local': 'open',
  'partial-paywalled/index+Crossref-metadata-only': 'blocked',
}
const SOURCE_KINDS = ['paper', 'preprint', 'html', 'pdf', 'report', 'web', 'book', 'dataset', 'owner_statement']
const EVIDENCE_KINDS = ['passage', 'observation', 'measurement', 'derivation', 'test', 'peer_review', 'owner_statement']
const CLAIM_KINDS = ['claim', 'explanation', 'example', 'proof']
const SCOPE_TYPES = ['global', 'vertical', 'product', 'profile']
const NODE_TYPES = ['claim', 'explanation', 'example', 'proof', 'concept', 'vertical', 'rule', 'product', 'template', 'source', 'passage', 'evidence', 'workflow', 'metric', 'principal', 'organization', 'decision']
const NODE_STATUSES = ['active', 'retired', 'superseded']
const CLAIM_STATUSES = ['draft', 'active', 'retired', 'rejected', 'superseded']
const EXAMPLE_KINDS = ['looks_like', 'does_not_like']
const RULE_STATUSES = ['draft', 'active', 'retired']
const ATTACHMENT_KINDS = ['capability', 'binding', 'stack', 'keyword', 'family', 'vertical', 'evidence']
const MAX_RULES = 20
const TEMPLATE_COUNT = 41

const isNonEmpty = value => typeof value === 'string' && value.trim().length > 0
const isHex64 = value => typeof value === 'string' && HEX64.test(value)
const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value)
const json = (status, body) => new Response(JSON.stringify(body), {
  status,
  headers: { 'content-type': 'application/json; charset=utf-8' },
})

export function normalizeEvidenceStatus(value) {
  if (EVIDENCE_STATUSES.includes(value)) return value
  return ENVELOPE_EVIDENCE_STATUS[value] ?? null
}

function checkArray(errors, label, value, required = true) {
  if (!Array.isArray(value)) {
    if (required) errors.push(`${label}: array required`)
    return []
  }
  return value
}

function dupes(ids) {
  const seen = new Set()
  const dup = new Set()
  for (const id of ids) {
    if (seen.has(id)) dup.add(id)
    seen.add(id)
  }
  return [...dup]
}

function validateCommon(errors, envelope, expectedType) {
  if (!isObject(envelope)) { errors.push('envelope must be an object'); return }
  if (envelope.schema !== ENVELOPE_SCHEMA) errors.push(`envelope schema must be ${ENVELOPE_SCHEMA}`)
  if (envelope.envelopeType !== expectedType) errors.push(`envelopeType must be ${expectedType}`)
  if (!isNonEmpty(envelope.idempotencyKey)) errors.push('idempotencyKey required')
  if (typeof envelope.generated_at !== 'string' || Number.isNaN(Date.parse(envelope.generated_at))) errors.push('generated_at must be an ISO timestamp')
  const run = envelope.ingestionRun
  if (!isObject(run)) { errors.push('ingestionRun required'); return }
  if (!isNonEmpty(run.id)) errors.push('ingestionRun.id required')
  if (run.run_kind !== expectedType) errors.push(`ingestionRun.run_kind must be ${expectedType}`)
  if (!isHex64(run.digest)) errors.push('ingestionRun.digest must be sha256 hex')
  if (typeof run.started_at !== 'string' || Number.isNaN(Date.parse(run.started_at))) errors.push('ingestionRun.started_at must be an ISO timestamp')
}

function validateCounts(errors, envelope, pairs) {
  if (!isObject(envelope.counts)) { errors.push('envelope.counts required'); return }
  for (const [key, actual] of pairs) {
    if (envelope.counts[key] !== undefined && Number(envelope.counts[key]) !== actual) {
      errors.push(`counts.${key}: envelope says ${envelope.counts[key]} but array has ${actual}`)
    }
  }
}

/** Validate the W7 research ingestion envelope (bi.ingest). */
export function validateResearchEnvelope(envelope) {
  const errors = []
  validateCommon(errors, envelope, 'ingest')
  if (errors.length > 0 && !isObject(envelope)) return { ok: false, errors }
  const generatedAt = envelope?.generated_at ?? new Date().toISOString()

  const sources = checkArray(errors, 'sourceDocuments', envelope.sourceDocuments)
  const passages = checkArray(errors, 'passages', envelope.passages)
  const evidence = checkArray(errors, 'evidence', envelope.evidence)
  const claims = checkArray(errors, 'claims', envelope.claims)
  const nodes = checkArray(errors, 'nodes', envelope.nodes)
  const nodeVersions = checkArray(errors, 'nodeVersions', envelope.nodeVersions)
  const edges = checkArray(errors, 'edges', envelope.edges)
  const edgeVersions = checkArray(errors, 'edgeVersions', envelope.edgeVersions)
  const verticals = checkArray(errors, 'verticals', envelope.verticals, false)
  const verticalExamples = checkArray(errors, 'verticalExamples', envelope.verticalExamples, false)
  const rules = checkArray(errors, 'rules', envelope.rules, false)
  const ruleSources = checkArray(errors, 'ruleSources', envelope.ruleSources, false)
  const ruleOwnerRefs = checkArray(errors, 'ruleOwnerRefs', envelope.ruleOwnerRefs, false)

  for (const [label, rows] of [['sourceDocuments', sources], ['passages', passages], ['evidence', evidence], ['claims', claims], ['nodes', nodes], ['nodeVersions', nodeVersions], ['edges', edges], ['edgeVersions', edgeVersions], ['verticals', verticals], ['verticalExamples', verticalExamples], ['rules', rules]]) {
    if (rows.length > 0 && rows.some(row => !isNonEmpty(row?.id))) errors.push(`${label}: every row needs a non-empty id`)
    const ids = rows.map(row => row?.id).filter(isNonEmpty)
    const d = dupes(ids)
    if (d.length > 0) errors.push(`${label}: duplicate ids ${d.slice(0, 5).join(', ')}`)
  }

  const sourceIds = new Set(sources.map(s => s?.id))
  const passageIds = new Set(passages.map(p => p?.id))
  const evidenceIds = new Set(evidence.map(e => e?.id))
  const nodeIds = new Set(nodes.map(n => n?.id))
  const nodeVersionMap = new Map(nodeVersions.map(v => [v?.id, v]))
  const edgeIds = new Set(edges.map(e => e?.id))
  const edgeVersionMap = new Map(edgeVersions.map(v => [v?.edge_id, v]))
  const verticalIds = new Set(verticals.map(v => v?.id))
  const ruleIds = new Set(rules.map(r => r?.id))

  for (const s of sources) {
    if (!SOURCE_KINDS.includes(s?.source_kind)) errors.push(`source ${s?.id}: invalid source_kind ${s?.source_kind}`)
    if (s?.sha256 !== null && s?.sha256 !== undefined && !isHex64(s.sha256)) errors.push(`source ${s?.id}: sha256 must be 64-hex or null`)
    if (typeof s?.retrieved_at !== 'string' || Number.isNaN(Date.parse(s.retrieved_at))) errors.push(`source ${s?.id}: retrieved_at required`)
    if (!(s?.access_status in ACCESS_STATUS || ['blocked', 'licensed', 'unknown'].includes(s?.access_status))) errors.push(`source ${s?.id}: unknown access_status ${s?.access_status}`)
    if (s?.status !== undefined && !['active', 'retired', 'superseded'].includes(s.status)) errors.push(`source ${s?.id}: invalid status`)
  }
  for (const p of passages) {
    if (!sourceIds.has(p?.document_id)) errors.push(`passage ${p?.id}: document_id ${p?.document_id} not in sourceDocuments`)
    if (!isNonEmpty(p?.quote)) errors.push(`passage ${p?.id}: quote required`)
    if (!isHex64(p?.quote_sha256)) errors.push(`passage ${p?.id}: quote_sha256 must be 64-hex`)
    else if (sha256(String(p?.quote ?? '')) !== p.quote_sha256) errors.push(`passage ${p?.id}: quote_sha256 does not match quote`)
    if (p?.char_start !== null && p?.char_start !== undefined && p?.char_end !== null && p?.char_end !== undefined && p.char_end < p.char_start) errors.push(`passage ${p?.id}: char_end < char_start`)
  }
  for (const e of evidence) {
    if (!EVIDENCE_KINDS.includes(e?.evidence_kind)) errors.push(`evidence ${e?.id}: invalid evidence_kind ${e?.evidence_kind}`)
    const status = normalizeEvidenceStatus(e?.evidence_status)
    if (!status) errors.push(`evidence ${e?.id}: invalid evidence_status ${e?.evidence_status}`)
    else if (status === 'verified') errors.push(`evidence ${e?.id}: ingestion never writes verified evidence`)
    if (e?.source_document_id && !sourceIds.has(e.source_document_id)) errors.push(`evidence ${e?.id}: source_document_id not found`)
    if (e?.source_passage_id && !passageIds.has(e.source_passage_id)) errors.push(`evidence ${e?.id}: source_passage_id not found`)
    if (e?.quote !== null && e?.quote !== undefined) {
      if (!isHex64(e?.quote_sha256)) errors.push(`evidence ${e?.id}: quote_sha256 required with quote`)
      else if (sha256(String(e.quote)) !== e.quote_sha256) errors.push(`evidence ${e?.id}: quote_sha256 does not match quote`)
    }
    if (e?.confidence !== null && e?.confidence !== undefined && !(typeof e.confidence === 'number' && e.confidence >= 0 && e.confidence <= 1)) errors.push(`evidence ${e?.id}: confidence must be 0..1 or null`)
  }
  const canonicalKeys = new Set()
  for (const n of nodes) {
    if (!NODE_TYPES.includes(n?.node_type)) errors.push(`node ${n?.id}: invalid node_type ${n?.node_type}`)
    if (!isNonEmpty(n?.label)) errors.push(`node ${n?.id}: label required`)
    if (!SCOPE_TYPES.includes(n?.scope_type)) errors.push(`node ${n?.id}: invalid scope_type`)
    if (!isNonEmpty(n?.scope_id)) errors.push(`node ${n?.id}: scope_id required`)
    if (!NODE_STATUSES.includes(n?.status)) errors.push(`node ${n?.id}: invalid status ${n?.status}`)
    if (!Number.isInteger(n?.current_version) || n.current_version < 1) errors.push(`node ${n?.id}: current_version must be >= 1`)
    if (n?.canonical_key !== null && n?.canonical_key !== undefined) {
      const key = `${n.node_type}::${n.canonical_key}`
      if (canonicalKeys.has(key)) errors.push(`node ${n?.id}: duplicate canonical key ${n.canonical_key} for ${n.node_type}`)
      canonicalKeys.add(key)
    }
  }
  for (const v of nodeVersions) {
    if (!nodeIds.has(v?.node_id)) errors.push(`nodeVersion ${v?.id}: node_id ${v?.node_id} not in nodes`)
    if (!Number.isInteger(v?.version) || v.version < 1) errors.push(`nodeVersion ${v?.id}: version must be >= 1`)
    const status = normalizeEvidenceStatus(v?.evidence_status)
    if (!status) errors.push(`nodeVersion ${v?.id}: invalid evidence_status ${v?.evidence_status}`)
    else if (status === 'verified') errors.push(`nodeVersion ${v?.id}: ingestion never writes verified graph versions`)
    if (status === 'inferred' && !isNonEmpty(v?.change_reason)) errors.push(`nodeVersion ${v?.id}: inferred requires an explicit change_reason justification`)
    if (!isHex64(v?.digest)) errors.push(`nodeVersion ${v?.id}: digest must be 64-hex`)
    if (typeof v?.valid_from !== 'string' || Number.isNaN(Date.parse(v.valid_from))) errors.push(`nodeVersion ${v?.id}: valid_from required`)
  }
  for (const e of edges) {
    if (!nodeIds.has(e?.source_node_id) || !nodeIds.has(e?.target_node_id)) errors.push(`edge ${e?.id}: endpoints must exist in nodes`)
    if (e?.source_node_id === e?.target_node_id) errors.push(`edge ${e?.id}: self edge not allowed`)
    if (!SCOPE_TYPES.includes(e?.scope_type)) errors.push(`edge ${e?.id}: invalid scope_type`)
    if (!isNonEmpty(e?.scope_id)) errors.push(`edge ${e?.id}: scope_id required`)
    if (!NODE_STATUSES.includes(e?.status)) errors.push(`edge ${e?.id}: invalid status ${e?.status}`)
    if (e?.evidence_id && !evidenceIds.has(e.evidence_id)) errors.push(`edge ${e?.id}: evidence_id not found`)
  }
  for (const v of edgeVersions) {
    if (!edgeIds.has(v?.edge_id)) errors.push(`edgeVersion ${v?.id}: edge_id ${v?.edge_id} not in edges`)
    if (!Number.isInteger(v?.version) || v.version < 1) errors.push(`edgeVersion ${v?.id}: version must be >= 1`)
    const status = normalizeEvidenceStatus(v?.evidence_status)
    if (!status) errors.push(`edgeVersion ${v?.id}: invalid evidence_status ${v?.evidence_status}`)
    else if (status === 'verified') errors.push(`edgeVersion ${v?.id}: ingestion never writes verified graph versions`)
    if (v?.evidence_id && !evidenceIds.has(v.evidence_id)) errors.push(`edgeVersion ${v?.id}: evidence_id not found`)
    // observed/derived edges must cite evidence; edges without evidence_id (declared/inferred)
    // must carry an explicit change_reason justification. Never verified at ingestion.
    if (['observed', 'derived'].includes(status) && !v?.evidence_id) errors.push(`edgeVersion ${v?.id}: ${status} requires evidence_id`)
    if (!v?.evidence_id && !isNonEmpty(v?.change_reason)) errors.push(`edgeVersion ${v?.id}: requires evidence_id or an explicit change_reason justification`)
    if (!isHex64(v?.digest)) errors.push(`edgeVersion ${v?.id}: digest must be 64-hex`)
    if (typeof v?.valid_from !== 'string' || Number.isNaN(Date.parse(v.valid_from))) errors.push(`edgeVersion ${v?.id}: valid_from required`)
    if (v?.confidence !== null && v?.confidence !== undefined && !(typeof v.confidence === 'number' && v.confidence >= 0 && v.confidence <= 1)) errors.push(`edgeVersion ${v?.id}: confidence must be 0..1 or null`)
  }
  for (const c of claims) {
    if (!CLAIM_KINDS.includes(c?.claim_kind)) errors.push(`claim ${c?.id}: invalid claim_kind ${c?.claim_kind}`)
    if (!isNonEmpty(c?.title) || !isNonEmpty(c?.statement)) errors.push(`claim ${c?.id}: title and statement required`)
    if (!SCOPE_TYPES.includes(c?.scope_type)) errors.push(`claim ${c?.id}: invalid scope_type`)
    if (!isNonEmpty(c?.scope_id)) errors.push(`claim ${c?.id}: scope_id required`)
    if (!CLAIM_STATUSES.includes(c?.status)) errors.push(`claim ${c?.id}: invalid status ${c?.status}`)
    if (c?.node_id && !nodeIds.has(c.node_id)) errors.push(`claim ${c?.id}: node_id ${c.node_id} not in nodes`)
    if (c?.evidence_ids !== undefined && !Array.isArray(c.evidence_ids)) errors.push(`claim ${c?.id}: evidence_ids must be an array`)
    for (const eid of Array.isArray(c?.evidence_ids) ? c.evidence_ids : []) {
      if (!evidenceIds.has(eid)) errors.push(`claim ${c?.id}: evidence_id ${eid} not in evidence`)
    }
  }
  for (const v of verticals) {
    if (!isNonEmpty(v?.slug) || !isNonEmpty(v?.name)) errors.push(`vertical ${v?.id}: slug and name required`)
  }
  const verticalSlugs = new Set()
  for (const v of verticals) {
    if (verticalSlugs.has(v?.slug)) errors.push(`vertical ${v?.id}: duplicate slug ${v?.slug}`)
    verticalSlugs.add(v?.slug)
  }
  const exampleKeys = new Set()
  for (const x of verticalExamples) {
    if (!verticalIds.has(x?.vertical_id)) errors.push(`verticalExample ${x?.id}: vertical_id ${x?.vertical_id} not found`)
    if (!EXAMPLE_KINDS.includes(x?.example_kind)) errors.push(`verticalExample ${x?.id}: invalid example_kind`)
    if (!isNonEmpty(x?.title) || !isNonEmpty(x?.body)) errors.push(`verticalExample ${x?.id}: title and body required`)
    const key = `${x?.vertical_id}::${x?.example_kind}::${x?.title}`
    if (exampleKeys.has(key)) errors.push(`verticalExample ${x?.id}: duplicate (vertical, kind, title)`)
    exampleKeys.add(key)
  }
  if (rules.length > MAX_RULES) errors.push(`rules: ${rules.length} exceeds the cap of ${MAX_RULES}`)
  const ruleCodes = new Set()
  for (const r of rules) {
    if (!isNonEmpty(r?.rule_id) || !isNonEmpty(r?.statement)) errors.push(`rule ${r?.id}: rule_id and statement required`)
    if (ruleCodes.has(r?.rule_id)) errors.push(`rule ${r?.id}: duplicate rule_id ${r?.rule_id}`)
    ruleCodes.add(r?.rule_id)
    if (!['candidate_unverified', 'draft', 'active', 'retired'].includes(r?.status)) errors.push(`rule ${r?.id}: unsupported status ${r?.status}`)
    if (!isNonEmpty(r?.evidence_status)) errors.push(`rule ${r?.id}: evidence_status required`)
  }
  const syntheticSources = []
  const missingSourceRefs = new Set()
  for (const s of ruleSources) {
    if (!ruleIds.has(s?.rule_id)) errors.push(`ruleSource: rule_id ${s?.rule_id} not in rules`)
    if (s?.source_document_id && !sourceIds.has(s.source_document_id)) missingSourceRefs.add(s.source_document_id)
    if (s?.evidence_id && !evidenceIds.has(s.evidence_id)) errors.push(`ruleSource ${s?.rule_id}: evidence_id not found`)
    if (!s?.source_document_id && !s?.evidence_id) errors.push(`ruleSource ${s?.rule_id}: source_document_id or evidence_id required`)
  }
  // A rule may cite an owner directive reference (e.g. source:owner-directive) that is not
  // one of the extracted source documents. rule_sources.source_document_id is a FK, so a
  // deterministic placeholder document row is written (owner_statement) and reported.
  for (const id of missingSourceRefs) {
    syntheticSources.push({
      id, title: `Referenced source ${id}`, source_kind: /owner/i.test(id) ? 'owner_statement' : 'report', url: null, citation: null,
      authors: null, published_at: null, retrieved_at: generatedAt, sha256: null, local_ref: null, is_primary: 0,
      status: 'active', license_note: null, doi: null, access_status: 'unknown',
      access_note: 'placeholder for rule_sources FK; document was not part of the ingestion envelope',
      metadata_source: 'bi-ingest:rule_sources_placeholder', body_verified: 0, access_checked_at: null,
      created_at: generatedAt, updated_at: generatedAt,
    })
  }
  for (const r of ruleOwnerRefs) {
    if (!ruleIds.has(r?.rule_id)) errors.push(`ruleOwnerRef: rule_id ${r?.rule_id} not in rules`)
    if (!isNonEmpty(r?.owner_ref)) errors.push('ruleOwnerRef: owner_ref required')
  }
  validateCounts(errors, envelope, [
    ['sourceDocuments', sources.length], ['passages', passages.length], ['evidence', evidence.length],
    ['claims', claims.length], ['nodes', nodes.length], ['nodeVersions', nodeVersions.length],
    ['edges', edges.length], ['edgeVersions', edgeVersions.length], ['verticals', verticals.length],
    ['verticalExamples', verticalExamples.length], ['rules', rules.length], ['ruleSources', ruleSources.length],
  ])
  if (errors.length > 0) return { ok: false, errors: errors.slice(0, 80) }
  return {
    ok: true,
    normalized: {
      generatedAt,
      sources: [...sources, ...syntheticSources], originalSourceCount: sources.length, syntheticSourceCount: syntheticSources.length,
      passages, evidence, claims, nodes, nodeVersions, edges, edgeVersions,
      verticals, verticalExamples, rules, ruleSources, ruleOwnerRefs,
      nodeVersionMap, edgeVersionMap,
    },
  }
}

/** Validate the W7 template-sync envelope (sync_templates). Source verification runs against FINDINGS_DB. */
export function validateTemplateSyncEnvelope(envelope) {
  const errors = []
  validateCommon(errors, envelope, 'sync_templates')
  if (errors.length > 0 && !isObject(envelope)) return { ok: false, errors }
  const generatedAt = envelope?.generated_at ?? new Date().toISOString()
  const links = checkArray(errors, 'templateLinks', envelope.templateLinks)
  const attachments = checkArray(errors, 'templateKgAttachments', envelope.templateKgAttachments)
  const nodes = checkArray(errors, 'nodes', envelope.nodes, false)
  const nodeVersions = checkArray(errors, 'nodeVersions', envelope.nodeVersions, false)
  const edges = checkArray(errors, 'edges', envelope.edges, false)
  const edgeVersions = checkArray(errors, 'edgeVersions', envelope.edgeVersions, false)
  if (links.length !== TEMPLATE_COUNT) errors.push(`templateLinks: expected exactly ${TEMPLATE_COUNT} rows, got ${links.length}`)
  if (attachments.length === 0) errors.push('templateKgAttachments: at least one attachment required')
  for (const [label, rows] of [['nodes', nodes], ['nodeVersions', nodeVersions], ['edges', edges], ['edgeVersions', edgeVersions], ['templateKgAttachments', attachments]]) {
    const ids = rows.map(row => row?.id).filter(isNonEmpty)
    if (rows.length !== ids.length) errors.push(`${label}: every row needs a non-empty id`)
    const d = dupes(ids)
    if (d.length > 0) errors.push(`${label}: duplicate ids ${d.slice(0, 5).join(', ')}`)
  }
  const templateIds = new Set()
  for (const l of links) {
    if (!isNonEmpty(l?.template_id) || !isNonEmpty(l?.source_id) || !isNonEmpty(l?.name)) errors.push(`templateLink ${l?.template_id}: template_id, source_id and name required`)
    if (templateIds.has(l?.template_id)) errors.push(`templateLink ${l?.template_id}: duplicate template_id`)
    templateIds.add(l?.template_id)
    if (l?.source_database !== 'race_team_findings' || l?.source_table !== 'appbuilder_templates') errors.push(`templateLink ${l?.template_id}: source must be race_team_findings.appbuilder_templates`)
    if (!isNonEmpty(l?.source_hash)) errors.push(`templateLink ${l?.template_id}: source_hash required`)
    if (!isHex64(l?.snapshot_digest)) errors.push(`templateLink ${l?.template_id}: snapshot_digest must be 64-hex`)
    if (!isNonEmpty(l?.snapshot_json)) errors.push(`templateLink ${l?.template_id}: snapshot_json required`)
  }
  const syncNodeIds = new Set(nodes.map(n => n?.id))
  for (const n of nodes) {
    if (!NODE_TYPES.includes(n?.node_type)) errors.push(`node ${n?.id}: invalid node_type`)
    if (!isNonEmpty(n?.label)) errors.push(`node ${n?.id}: label required`)
    if (!SCOPE_TYPES.includes(n?.scope_type)) errors.push(`node ${n?.id}: invalid scope_type`)
    if (!NODE_STATUSES.includes(n?.status)) errors.push(`node ${n?.id}: invalid status`)
  }
  const syncNodeVersionsByNode = new Map()
  for (const v of nodeVersions) {
    if (!syncNodeIds.has(v?.node_id)) errors.push(`nodeVersion ${v?.id}: node_id not in sync nodes`)
    const status = normalizeEvidenceStatus(v?.evidence_status)
    if (!status) errors.push(`nodeVersion ${v?.id}: invalid evidence_status`)
    else if (status === 'verified') errors.push(`nodeVersion ${v?.id}: ingestion never writes verified graph versions`)
    if (!isHex64(v?.digest)) errors.push(`nodeVersion ${v?.id}: digest must be 64-hex`)
    syncNodeVersionsByNode.set(v?.node_id, v)
  }
  const syncEdgeIds = new Set(edges.map(e => e?.id))
  for (const e of edges) {
    if (!NODE_TYPES.length || !isNonEmpty(e?.edge_type)) errors.push(`edge ${e?.id}: edge_type required`)
    if (!isNonEmpty(e?.source_node_id) || !isNonEmpty(e?.target_node_id)) errors.push(`edge ${e?.id}: endpoints required`)
    if (e?.source_node_id === e?.target_node_id) errors.push(`edge ${e?.id}: self edge not allowed`)
    if (!SCOPE_TYPES.includes(e?.scope_type) || !NODE_STATUSES.includes(e?.status)) errors.push(`edge ${e?.id}: invalid scope_type/status`)
  }
  for (const v of edgeVersions) {
    if (!syncEdgeIds.has(v?.edge_id)) errors.push(`edgeVersion ${v?.id}: edge_id not in sync edges`)
    const status = normalizeEvidenceStatus(v?.evidence_status)
    if (!status) errors.push(`edgeVersion ${v?.id}: invalid evidence_status`)
    else if (status === 'verified') errors.push(`edgeVersion ${v?.id}: ingestion never writes verified graph versions`)
    if (!isHex64(v?.digest)) errors.push(`edgeVersion ${v?.id}: digest must be 64-hex`)
  }
  for (const a of attachments) {
    if (!templateIds.has(a?.template_id)) errors.push(`attachment ${a?.id}: template_id not in templateLinks`)
    if (!ATTACHMENT_KINDS.includes(a?.attachment_kind)) errors.push(`attachment ${a?.id}: invalid attachment_kind`)
    if (!isNonEmpty(a?.normalized_id)) errors.push(`attachment ${a?.id}: normalized_id required`)
    if (!normalizeEvidenceStatus(a?.evidence_status)) errors.push(`attachment ${a?.id}: invalid evidence_status`)
  }
  if (!isHex64(envelope?.snapshot_digest)) errors.push('snapshot_digest must be 64-hex')
  validateCounts(errors, envelope, [
    ['templateLinks', links.length], ['templateKgAttachments', attachments.length],
    ['nodes', nodes.length], ['nodeVersions', nodeVersions.length], ['edges', edges.length], ['edgeVersions', edgeVersions.length],
  ])
  if (errors.length > 0) return { ok: false, errors: errors.slice(0, 80) }
  return {
    ok: true,
    normalized: {
      generatedAt, links, attachments, nodes, nodeVersions, edges, edgeVersions,
      syncNodeIds, syncNodeVersionsByNode,
    },
  }
}

/** Verify the sync envelope against the authoritative findings appbuilder_templates rows. */
export function verifyTemplateSource(envelope, findingsRows) {
  const errors = []
  const rows = Array.isArray(findingsRows) ? findingsRows : []
  if (rows.length !== TEMPLATE_COUNT) errors.push(`source race_team_findings.appbuilder_templates: expected ${TEMPLATE_COUNT} rows, observed ${rows.length}`)
  const byId = new Map(rows.map(row => [row.id, row]))
  const seen = new Set()
  for (const link of envelope.templateLinks ?? []) {
    const row = byId.get(link.source_id)
    if (!row) { errors.push(`templateLink ${link.template_id}: source_id ${link.source_id} not found in appbuilder_templates`); continue }
    seen.add(link.source_id)
    if (link.package_json_hash && row.package_json_hash && link.package_json_hash !== row.package_json_hash) errors.push(`templateLink ${link.template_id}: package_json_hash mismatch with source row`)
    if (link.source_hash && row.package_json_hash && link.source_hash !== row.package_json_hash) errors.push(`templateLink ${link.template_id}: source_hash mismatch with source row`)
  }
  for (const row of rows) if (!seen.has(row.id)) errors.push(`source row ${row.id} missing from templateLinks`)
  if (errors.length > 0) return { ok: false, errors: errors.slice(0, 80) }
  return { ok: true }
}


function countBy(list, pick) {
  const out = {}
  for (const item of list) {
    const key = String(pick(item) ?? 'null')
    out[key] = (out[key] ?? 0) + 1
  }
  return out
}

export function normalizationReport(n) {
  return {
    accessStatus: countBy(n.sources.filter(s => !String(s.metadata_source ?? '').startsWith('bi-ingest:')), s => s.access_status),
    evidenceStatus: countBy(n.evidence, e => e.evidence_status),
    ruleStatus: countBy(n.rules, r => r.status),
    verticalExampleStatus: countBy(n.verticalExamples, x => x.evidence_status),
    placeholderSourceDocuments: n.sources.filter(s => String(s.metadata_source ?? '').startsWith('bi-ingest:')).map(s => s.id),
  }
}

function stmt(sql, params = []) { return { sql, params } }
function insert(table, row) {
  const cols = Object.keys(row)
  return stmt(`INSERT OR IGNORE INTO ${table} (${cols.join(', ')}) VALUES (${cols.map(() => '?').join(', ')})`, cols.map(c => row[c]))
}

/** Build dependency-ordered statements for the research envelope. */
export function buildResearchStatements(n) {
  const ts = n.generatedAt
  const out = []
  const nodeLabel = new Map(n.nodes.map(node => [node.id, node]))
  const ownerByRule = new Map()
  for (const ref of n.ruleOwnerRefs) ownerByRule.set(ref.rule_id, [...(ownerByRule.get(ref.rule_id) ?? []), ref.owner_ref])

  for (const s of n.sources) {
    out.push(insert('source_documents', {
      id: s.id, title: s.title, source_kind: s.source_kind, url: s.url ?? null, citation: s.citation ?? null,
      authors: s.authors ?? null, published_at: s.published_at ?? null, retrieved_at: s.retrieved_at, sha256: s.sha256 ?? null,
      local_ref: s.local_ref ?? null, is_primary: s.is_primary ?? 0, status: s.status ?? 'active', license_note: s.license_note ?? null,
      doi: s.doi ?? null,
      access_status: ACCESS_STATUS[s.access_status] ?? (['open', 'blocked', 'licensed', 'unknown'].includes(s.access_status) ? s.access_status : 'unknown'),
      access_note: s.access_note ?? (ACCESS_STATUS[s.access_status] && ACCESS_STATUS[s.access_status] !== s.access_status ? `original access_status: ${s.access_status}` : null),
      metadata_source: s.metadata_source ?? null, body_verified: s.body_verified ?? 0, access_checked_at: s.access_checked_at ?? null,
      created_at: s.created_at ?? ts, updated_at: s.updated_at ?? s.created_at ?? ts,
    }))
  }
  for (const p of n.passages) {
    out.push(insert('source_passages', {
      id: p.id, document_id: p.document_id, locator: p.locator, page: p.page ?? null, heading: p.heading ?? null,
      quote: p.quote, quote_sha256: p.quote_sha256, char_start: p.char_start ?? null, char_end: p.char_end ?? null,
      created_at: p.created_at ?? ts,
    }))
  }
  for (const e of n.evidence) {
    out.push(insert('evidence', {
      id: e.id, evidence_kind: e.evidence_kind, source_document_id: e.source_document_id ?? null,
      source_passage_id: e.source_passage_id ?? null, source_url: e.source_url ?? null, quote: e.quote ?? null,
      quote_sha256: e.quote_sha256 ?? null, locator: e.locator ?? null, observed_at: e.observed_at ?? ts,
      evidence_status: normalizeEvidenceStatus(e.evidence_status), confidence: e.confidence ?? null,
      created_by: e.created_by ?? 'bi-ingest', created_at: e.created_at ?? ts, supersedes_id: e.supersedes_id ?? null,
    }))
  }
  for (const node of n.nodes) {
    out.push(insert('nodes', {
      id: node.id, node_type: node.node_type, label: node.label, canonical_key: node.canonical_key ?? null,
      scope_type: node.scope_type, scope_id: node.scope_id, status: node.status, current_version: node.current_version,
      created_at: ts, updated_at: ts,
    }))
  }
  for (const v of n.nodeVersions) {
    out.push(insert('node_versions', {
      id: v.id, node_id: v.node_id, version: v.version, label: v.label, properties_json: v.properties_json ?? '{}',
      evidence_status: normalizeEvidenceStatus(v.evidence_status), change_reason: v.change_reason ?? null,
      valid_from: v.valid_from, valid_to: v.valid_to ?? null, created_by: v.created_by ?? 'bi-ingest',
      created_at: v.created_at ?? ts, digest: v.digest,
    }))
  }
  for (const c of n.claims) {
    out.push(insert('claims', {
      id: c.id, claim_kind: c.claim_kind, title: c.title, statement: c.statement, explanation: c.explanation ?? null,
      example_text: c.example_text ?? null, proof_text: c.proof_text ?? null, proof_json: c.proof_json ?? null,
      scope_type: c.scope_type, scope_id: c.scope_id, status: c.status, node_id: c.node_id ?? null,
      revision: c.revision ?? 1, created_at: c.created_at ?? ts, updated_at: c.updated_at ?? c.created_at ?? ts,
      author_session: c.author_session ?? null,
    }))
  }
  const citationRole = { claim: 'supports', explanation: 'context', example: 'example', proof: 'proof' }
  for (const c of n.claims) {
    for (const eid of Array.isArray(c.evidence_ids) ? c.evidence_ids : []) {
      out.push(insert('claim_citations', {
        claim_id: c.id, evidence_id: eid, citation_role: citationRole[c.claim_kind] ?? 'context',
        locator: null, note: null, created_at: c.created_at ?? ts,
      }))
    }
  }
  for (const e of n.edges) {
    out.push(insert('edges', {
      id: e.id, edge_type: e.edge_type, source_node_id: e.source_node_id, target_node_id: e.target_node_id,
      scope_type: e.scope_type, scope_id: e.scope_id, status: e.status, current_version: e.current_version ?? 1,
      created_at: ts, updated_at: ts,
    }))
  }
  for (const v of n.edgeVersions) {
    out.push(insert('edge_versions', {
      id: v.id, edge_id: v.edge_id, version: v.version, relationship: v.relationship, properties_json: v.properties_json ?? '{}',
      evidence_status: normalizeEvidenceStatus(v.evidence_status), evidence_id: v.evidence_id ?? null,
      confidence: v.confidence ?? null, change_reason: v.change_reason ?? null, valid_from: v.valid_from,
      valid_to: v.valid_to ?? null, created_by: v.created_by ?? 'bi-ingest', created_at: v.created_at ?? ts, digest: v.digest,
    }))
  }
  for (const v of n.verticals) {
    out.push(insert('verticals', {
      id: v.id, slug: v.slug, name: v.name, description: v.description ?? null, status: 'active',
      owner: v.owner ?? null, created_at: ts, updated_at: ts,
    }))
  }
  for (const x of n.verticalExamples) {
    out.push(insert('vertical_examples', {
      id: x.id, vertical_id: x.vertical_id, example_kind: x.example_kind, title: x.title, body: x.body,
      example_json: JSON.stringify({ evidence_status: x.evidence_status ?? null, source_item_id: x.source_item_id ?? null, source_refs: x.source_refs ?? [], note: x.note ?? null }),
      claim_id: null, evidence_id: null, status: 'active', created_at: ts, updated_at: ts,
    }))
  }
  for (const r of n.rules) {
    const node = nodeLabel.get(r.id)
    const title = node?.label ? String(node.label).slice(0, 200) : r.rule_id
    const owners = ownerByRule.get(r.id) ?? []
    out.push(insert('rules', {
      id: r.id, code: r.rule_id, title, statement: r.statement, rationale: r.notes ?? null,
      status: RULE_STATUSES.includes(r.status) ? r.status : 'draft', priority: 0,
      owner: owners.length > 0 ? owners.join(',') : null, revision: 1, created_at: ts, updated_at: ts,
    }))
  }
  n.ruleSources.forEach((s, index) => {
    out.push(insert('rule_sources', {
      id: `rs:${s.rule_id}:${index}`, rule_id: s.rule_id, source_document_id: s.source_document_id ?? null,
      evidence_id: s.evidence_id ?? null, locator: s.locator ?? null, note: null, created_at: ts,
    }))
  })
  out.push(stmt('UPDATE nodes SET current_version = (SELECT MAX(version) FROM node_versions WHERE node_versions.node_id = nodes.id) WHERE id IN (SELECT node_id FROM node_versions) AND current_version IS NOT NULL'))
  out.push(stmt('UPDATE edges SET current_version = (SELECT MAX(version) FROM edge_versions WHERE edge_versions.edge_id = edges.id) WHERE id IN (SELECT edge_id FROM edge_versions)'))
  return out
}

/** Build dependency-ordered statements for the template-sync envelope. */
export function buildTemplateSyncStatements(n) {
  const ts = n.generatedAt
  const out = []
  for (const node of n.nodes) {
    out.push(insert('nodes', {
      id: node.id, node_type: node.node_type, label: node.label, canonical_key: node.canonical_key ?? null,
      scope_type: node.scope_type, scope_id: node.scope_id, status: node.status, current_version: node.current_version ?? 1,
      created_at: ts, updated_at: ts,
    }))
  }
  for (const v of n.nodeVersions) {
    out.push(insert('node_versions', {
      id: v.id, node_id: v.node_id, version: v.version, label: v.label, properties_json: v.properties_json ?? '{}',
      evidence_status: normalizeEvidenceStatus(v.evidence_status), change_reason: v.change_reason ?? null,
      valid_from: v.valid_from, valid_to: v.valid_to ?? null, created_by: v.created_by ?? 'bi-ingest',
      created_at: v.created_at ?? ts, digest: v.digest,
    }))
  }
  for (const e of n.edges) {
    out.push(insert('edges', {
      id: e.id, edge_type: e.edge_type, source_node_id: e.source_node_id, target_node_id: e.target_node_id,
      scope_type: e.scope_type, scope_id: e.scope_id, status: e.status, current_version: e.current_version ?? 1,
      created_at: ts, updated_at: ts,
    }))
  }
  for (const v of n.edgeVersions) {
    out.push(insert('edge_versions', {
      id: v.id, edge_id: v.edge_id, version: v.version, relationship: v.relationship, properties_json: v.properties_json ?? '{}',
      evidence_status: normalizeEvidenceStatus(v.evidence_status), evidence_id: v.evidence_id ?? null,
      confidence: v.confidence ?? null, change_reason: v.change_reason ?? null, valid_from: v.valid_from,
      valid_to: v.valid_to ?? null, created_by: v.created_by ?? 'bi-ingest', created_at: v.created_at ?? ts, digest: v.digest,
    }))
  }
  for (const l of n.links) {
    const jsonText = value => typeof value === 'string' ? value : JSON.stringify(value ?? null)
    out.push(stmt(
      `INSERT INTO appbuilder_template_links (template_id, source_database, source_table, source_id, source_hash, source_updated_at, package_json_hash, repo, path, name, description, maintenance_status, license, family, research_status, upstream_url, vertical_overlay_json, snapshot_json, snapshot_digest, synced_at, node_id, sync_status, created_at, updated_at)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
       ON CONFLICT(template_id) DO UPDATE SET
         source_hash=excluded.source_hash, source_updated_at=excluded.source_updated_at, package_json_hash=excluded.package_json_hash,
         repo=excluded.repo, path=excluded.path, name=excluded.name, description=excluded.description,
         maintenance_status=excluded.maintenance_status, license=excluded.license, family=excluded.family,
         research_status=excluded.research_status, upstream_url=excluded.upstream_url, vertical_overlay_json=excluded.vertical_overlay_json,
         snapshot_json=excluded.snapshot_json, snapshot_digest=excluded.snapshot_digest, synced_at=excluded.synced_at,
         node_id=excluded.node_id, sync_status=excluded.sync_status, updated_at=excluded.updated_at`,
      [l.template_id, l.source_database, l.source_table, l.source_id, l.source_hash, l.source_updated_at ?? null,
       l.package_json_hash ?? null, l.repo ?? null, l.path ?? null, l.name, l.description ?? null, l.maintenance_status ?? null,
       l.license ?? null, l.family ?? null, l.research_status ?? null, l.upstream_url ?? null,
       jsonText(l.vertical_overlay_json ?? {}), jsonText(l.snapshot_json), l.snapshot_digest, l.synced_at ?? ts,
       l.node_id ?? null, l.sync_status ?? 'linked', l.created_at ?? ts, l.updated_at ?? ts],
    ))
  }
  for (const a of n.attachments) {
    out.push(insert('template_kg_attachments', {
      id: a.id, template_id: a.template_id, attachment_kind: a.attachment_kind, raw_value: a.raw_value ?? null,
      normalized_id: a.normalized_id, node_id: a.node_id ?? null, source_field: a.source_field ?? null,
      evidence_status: normalizeEvidenceStatus(a.evidence_status), curation_note: a.curation_note ?? null,
      created_at: a.created_at ?? ts, updated_at: a.updated_at ?? a.created_at ?? ts,
    }))
  }
  return out
}

async function runChunks(db, statements) {
  for (let i = 0; i < statements.length; i += CHUNK) {
    const chunk = statements.slice(i, i + CHUNK)
    const prepared = chunk.map(s => db.prepare(s.sql).bind(...s.params))
    if (typeof db.batch === 'function') await db.batch(prepared)
    else for (const p of prepared) await p.run()
  }
}

async function existingNodeIds(db, ids) {
  const unique = [...new Set(ids.filter(isNonEmpty))]
  const found = new Set()
  for (let i = 0; i < unique.length; i += 80) {
    const chunk = unique.slice(i, i + 80)
    const rows = await db.prepare(`SELECT id FROM nodes WHERE id IN (${chunk.map(() => '?').join(',')})`).bind(...chunk).all()
    for (const row of rows?.results ?? []) found.add(row.id)
  }
  return found
}

function countsOf(n, kind) {
  if (kind === 'ingest') {
    return {
      sourceDocuments: n.originalSourceCount, syntheticSourceDocuments: n.syntheticSourceCount, passages: n.passages.length, evidence: n.evidence.length, claims: n.claims.length,
      nodes: n.nodes.length, nodeVersions: n.nodeVersions.length, edges: n.edges.length, edgeVersions: n.edgeVersions.length,
      verticals: n.verticals.length, verticalExamples: n.verticalExamples.length, rules: n.rules.length, ruleSources: n.ruleSources.length,
      ruleOwnerRefs: n.ruleOwnerRefs.length,
    }
  }
  return {
    templateLinks: n.links.length, templateKgAttachments: n.attachments.length,
    nodes: n.nodes.length, nodeVersions: n.nodeVersions.length, edges: n.edges.length, edgeVersions: n.edgeVersions.length,
  }
}

function outcome(operation, runId, counts, digest, idempotentReplay, before, after, checks, unknowns = []) {
  return {
    ok: true,
    disposition: 'completed',
    result: { operation, ingestionRunId: runId, counts, digest, idempotentReplay },
    evidence: {
      before: [{ check: 'ingestion_runs', value: before }],
      after: [{ check: 'ingestion_runs', value: after }],
      checks,
    },
    credentialRefs: [],
    unknowns,
    rollback: null,
  }
}

function failure(operation, errors, unknowns = [], extra = {}) {
  return {
    ok: false,
    disposition: 'failed',
    result: { operation, ...extra },
    evidence: { before: [], after: [], checks: [{ check: 'validation', status: 'fail' }] },
    credentialRefs: [],
    unknowns: [...unknowns, ...errors.slice(0, 20)],
    rollback: null,
  }
}

async function applyResearch(env, envelope, request) {
  const validation = validateResearchEnvelope(envelope)
  if (!validation.ok) return { status: 422, body: failure('bi.ingest', validation.errors) }
  const n = validation.normalized
  const runId = envelope.ingestionRun.id
  const digest = envelope.ingestionRun.digest
  const existing = await env.BI_DB.prepare('SELECT id, status, digest, counts_json FROM ingestion_runs WHERE id = ?').bind(runId).first()
  if (existing?.status === 'completed') {
    if (existing.digest === digest) {
      const counts = JSON.parse(existing.counts_json || '{}')
      return { status: 200, body: outcome('bi.ingest', runId, counts, digest, true, { runId, status: 'completed', digest }, { runId, status: 'completed', digest }, [{ check: 'idempotent_replay', status: 'pass' }]) }
    }
    return { status: 409, body: failure('bi.ingest', [`idempotency conflict: run ${runId} already completed with a different digest`], [], { ingestionRunId: runId }) }
  }
  const counts = countsOf(n, 'ingest')
  const notes = JSON.stringify({ idempotencyKey: envelope.idempotencyKey, envelopeType: envelope.envelopeType, requestId: request?.requestId ?? null, normalizations: normalizationReport(n) })
  const statements = buildResearchStatements(n)
  try {
    await env.BI_DB.prepare(`INSERT INTO ingestion_runs (id, actor_principal_id, agent_session, source_document_id, run_kind, status, started_at, completed_at, counts_json, digest, notes)
      VALUES (?,?,?,?,?,?,?,?,?,?,?)
      ON CONFLICT(id) DO UPDATE SET status='started', started_at=excluded.started_at, completed_at=NULL, counts_json=excluded.counts_json, digest=excluded.digest, notes=excluded.notes`)
      .bind(runId, null, request?.requester?.agentId ?? null, null, 'ingest', 'started', envelope.ingestionRun.started_at, null, JSON.stringify(counts), digest, notes).run()
    await runChunks(env.BI_DB, statements)
    const completedAt = new Date().toISOString()
    await env.BI_DB.prepare("UPDATE ingestion_runs SET status='completed', completed_at=?, counts_json=?, digest=?, notes=? WHERE id=?")
      .bind(completedAt, JSON.stringify(counts), digest, notes, runId).run()
    const checks = [
      { check: 'validation', status: 'pass' },
      { check: 'quote_hashes', status: 'pass' },
      { check: 'graph_endpoints', status: 'pass' },
      { check: 'no_verified_relationships', status: 'pass' },
      { check: 'ingestion_run_completed', status: 'pass' },
    ]
    return { status: 200, body: outcome('bi.ingest', runId, counts, digest, false, { runId, status: existing?.status ?? 'absent' }, { runId, status: 'completed', digest, completedAt }, checks) }
  } catch (error) {
    await env.BI_DB.prepare("UPDATE ingestion_runs SET status='failed', completed_at=?, notes=? WHERE id=?")
      .bind(new Date().toISOString(), `write failed: ${String(error?.message ?? error)}`, runId).run().catch(() => {})
    return { status: 500, body: failure('bi.ingest', [`write failed: ${String(error?.message ?? error)}`], [], { ingestionRunId: runId }) }
  }
}

async function applySyncTemplates(env, envelope, request) {
  const validation = validateTemplateSyncEnvelope(envelope)
  if (!validation.ok) return { status: 422, body: failure('sync_templates', validation.errors) }
  const n = validation.normalized
  const runId = envelope.ingestionRun.id
  const digest = envelope.ingestionRun.digest
  const existing = await env.BI_DB.prepare('SELECT id, status, digest, counts_json FROM ingestion_runs WHERE id = ?').bind(runId).first()
  if (existing?.status === 'completed') {
    if (existing.digest === digest) {
      const counts = JSON.parse(existing.counts_json || '{}')
      return { status: 200, body: outcome('sync_templates', runId, counts, digest, true, { runId, status: 'completed', digest }, { runId, status: 'completed', digest }, [{ check: 'idempotent_replay', status: 'pass' }]) }
    }
    return { status: 409, body: failure('sync_templates', [`idempotency conflict: run ${runId} already completed with a different digest`], [], { ingestionRunId: runId }) }
  }
  if (!env.FINDINGS_DB) return { status: 503, body: failure('sync_templates', ['FINDINGS_DB binding unavailable']) }

  const sourceRows = await env.FINDINGS_DB.prepare('SELECT id, package_json_hash FROM appbuilder_templates').all()
  const source = verifyTemplateSource(envelope, sourceRows?.results ?? [])
  const errors = [...(source.errors ?? [])]
  if (source.ok) {
    const neededNodeIds = [
      ...n.syncNodeIds,
      ...n.links.map(l => l.node_id).filter(isNonEmpty),
      ...n.attachments.map(a => a.node_id).filter(isNonEmpty),
      ...n.edges.flatMap(e => [e.source_node_id, e.target_node_id]).filter(isNonEmpty),
    ]
    const dbNodes = await existingNodeIds(env.BI_DB, neededNodeIds)
    const overlap = [...n.syncNodeIds].filter(id => dbNodes.has(id))
    if (overlap.length > 0) errors.push(`sync nodes already exist in BI graph (no overlap allowed): ${overlap.slice(0, 5).join(', ')}`)
    const available = new Set([...dbNodes, ...n.syncNodeIds])
    for (const e of n.edges) {
      if (!available.has(e.source_node_id) || !available.has(e.target_node_id)) errors.push(`edge ${e.id}: endpoint missing from BI graph`)
    }
    for (const l of n.links) if (l.node_id && !available.has(l.node_id)) errors.push(`templateLink ${l.template_id}: node_id ${l.node_id} missing from BI graph`)
    for (const a of n.attachments) if (a.node_id && !available.has(a.node_id)) errors.push(`attachment ${a.id}: node_id ${a.node_id} missing from BI graph`)
  }
  if (errors.length > 0) {
    const observedRows = sourceRows?.results?.length ?? 0
    await env.BI_DB.prepare(`INSERT INTO template_sync_runs (id, source_database, source_table, status, started_at, completed_at, row_count, snapshot_digest, notes)
      VALUES (?,?,?,?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET status='failed', completed_at=excluded.completed_at, row_count=excluded.row_count, notes=excluded.notes`)
      .bind(runId, 'race_team_findings', 'appbuilder_templates', 'failed', envelope.ingestionRun.started_at, new Date().toISOString(), observedRows, envelope.snapshot_digest ?? null, errors.slice(0, 10).join('; ')).run().catch(() => {})
    return { status: 422, body: failure('sync_templates', errors, [], { ingestionRunId: runId, rowCount: observedRows }) }
  }

  const counts = countsOf(n, 'sync')
  const notes = JSON.stringify({ idempotencyKey: envelope.idempotencyKey, envelopeType: envelope.envelopeType, requestId: request?.requestId ?? null, snapshotDigest: envelope.snapshot_digest, rowCount: 41 })
  const statements = buildTemplateSyncStatements(n)
  try {
    await env.BI_DB.prepare(`INSERT INTO ingestion_runs (id, actor_principal_id, agent_session, source_document_id, run_kind, status, started_at, completed_at, counts_json, digest, notes)
      VALUES (?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET status='started', completed_at=NULL, counts_json=excluded.counts_json, digest=excluded.digest, notes=excluded.notes`)
      .bind(runId, null, request?.requester?.agentId ?? null, null, 'sync_templates', 'started', envelope.ingestionRun.started_at, null, JSON.stringify(counts), digest, notes).run()
    await env.BI_DB.prepare(`INSERT INTO template_sync_runs (id, source_database, source_table, status, started_at, completed_at, row_count, snapshot_digest, notes)
      VALUES (?,?,?,?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET status='running', started_at=excluded.started_at, completed_at=NULL, row_count=excluded.row_count, snapshot_digest=excluded.snapshot_digest, notes=excluded.notes`)
      .bind(runId, 'race_team_findings', 'appbuilder_templates', 'running', envelope.ingestionRun.started_at, null, 41, envelope.snapshot_digest, notes).run()
    await runChunks(env.BI_DB, statements)
    const completedAt = new Date().toISOString()
    await env.BI_DB.prepare("UPDATE ingestion_runs SET status='completed', completed_at=?, counts_json=?, digest=?, notes=? WHERE id=?")
      .bind(completedAt, JSON.stringify(counts), digest, notes, runId).run()
    await env.BI_DB.prepare("UPDATE template_sync_runs SET status='completed', completed_at=?, row_count=?, snapshot_digest=?, notes=? WHERE id=?")
      .bind(completedAt, 41, envelope.snapshot_digest, notes, runId).run()
    const checks = [
      { check: 'validation', status: 'pass' },
      { check: 'source_row_count', status: 'pass', value: 41 },
      { check: 'source_digest_match', status: 'pass' },
      { check: 'no_node_overlap', status: 'pass' },
      { check: 'graph_endpoints', status: 'pass' },
      { check: 'template_sync_completed', status: 'pass' },
    ]
    return { status: 200, body: outcome('sync_templates', runId, counts, digest, false, { runId, status: existing?.status ?? 'absent', sourceRows: 41 }, { runId, status: 'completed', digest, completedAt, snapshotDigest: envelope.snapshot_digest }, checks) }
  } catch (error) {
    await env.BI_DB.prepare("UPDATE ingestion_runs SET status='failed', completed_at=?, notes=? WHERE id=?")
      .bind(new Date().toISOString(), `write failed: ${String(error?.message ?? error)}`, runId).run().catch(() => {})
    await env.BI_DB.prepare("UPDATE template_sync_runs SET status='failed', completed_at=?, notes=? WHERE id=?")
      .bind(new Date().toISOString(), `write failed: ${String(error?.message ?? error)}`, runId).run().catch(() => {})
    return { status: 500, body: failure('sync_templates', [`write failed: ${String(error?.message ?? error)}`], [], { ingestionRunId: runId }) }
  }
}

/** Worker fetch handler for /api/bi/* (Host-token only for ingest/sync). */
export async function biApi(request, env) {
  const url = new URL(request.url)
  const path = url.pathname.replace(/\/+$/, '') || '/'
  const hostAuthorized = Boolean(env.HOST_TOKEN) && request.headers.get('x-host-token') === env.HOST_TOKEN
  if (request.method === 'OPTIONS') return new Response(null, { status: 204 })
  if (path === '/api/bi/ingest' || path === '/api/bi/sync-templates') {
    if (request.method !== 'POST') return json(405, { ok: false, error: 'POST only' })
    if (!hostAuthorized) return json(403, { ok: false, error: 'host token required' })
    if (!env.BI_DB) return json(503, { ok: false, error: 'BI_DB binding not configured' })
    let body
    try { body = await request.json() } catch { return json(400, { ok: false, error: 'invalid JSON body' }) }
    const envelope = body?.envelope
    if (!envelope || !isObject(envelope)) return json(400, { ok: false, error: 'envelope required' })
    if (!isNonEmpty(body?.idempotencyKey) || body.idempotencyKey !== envelope.idempotencyKey) return json(400, { ok: false, errors: ['idempotencyKey must match envelope.idempotencyKey'] })
    const result = path === '/api/bi/ingest' ? await applyResearch(env, envelope, body) : await applySyncTemplates(env, envelope, body)
    return json(result.status, result.body)
  }
  return json(404, { ok: false, error: 'not found' })
}
