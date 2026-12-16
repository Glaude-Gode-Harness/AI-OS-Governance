// Shared validation, serialization and identifiers for the findings service.

export const PRODUCT_DOMAINS = [
  'project-data-portability', 'backup-restore', 'settings-governance', 'focus',
  'project-time', 'fallback-fail-fast', 'roles-prompting', 'handoff-isolation',
  'review-evidence', 'automations', 'ux-transparency', 'leverage-resources',
  'security-permissions', 'cross-platform', 'efficiency-cost', 'other',
]

export const VALUE_CATEGORIES = ['works', 'transparency', 'control', 'leverage', 'quality']
export const ACTIONS = ['adopt', 'adapt', 'reject', 'monitor']
export const EFFORTS = ['S', 'M', 'L', 'XL']
export const CONFIDENCES = ['high', 'medium', 'low']
export const MATURITIES = ['documented', 'marketing', 'inferred']
export const STATUSES = ['proposed', 'accepted', 'rejected', 'deferred']
export const SOURCE_TYPES = ['official-doc', 'official-api', 'official-blog', 'third-party', 'inference']

const MAX = { title: 160, rule: 600, why: 500, example: 600, quote: 600, location: 200, what: 500, whyRec: 500, risk: 300 }

export function newId(prefix = 'rf') {
  return `${prefix}_${crypto.randomUUID().replace(/-/g, '').slice(0, 24)}`
}

export function now() {
  return new Date().toISOString()
}

export function asArray(value) {
  return Array.isArray(value) ? value : value === undefined || value === null ? [] : [value]
}

function isString(value, max) {
  return typeof value === 'string' && value.trim().length > 0 && value.length <= max
}

function isUrl(value) {
  try { const u = new URL(value); return u.protocol === 'http:' || u.protocol === 'https:' } catch { return false }
}

function oneOf(value, values) {
  return values.includes(value)
}

export function validateEvidence(evidence) {
  const errors = []
  if (!Array.isArray(evidence) || evidence.length === 0) {
    errors.push('evidence must be a non-empty array')
    return errors
  }
  evidence.forEach((item, index) => {
    if (!item || typeof item !== 'object') { errors.push(`evidence[${index}] must be an object`); return }
    if (!oneOf(item.sourceType, SOURCE_TYPES)) errors.push(`evidence[${index}].sourceType invalid`)
    if (!isUrl(item.url)) errors.push(`evidence[${index}].url must be http(s)`)
    if (!isString(item.quote, MAX.quote)) errors.push(`evidence[${index}].quote required (≤${MAX.quote})`)
    if (!isString(item.location, MAX.location)) errors.push(`evidence[${index}].location required (≤${MAX.location})`)
  })
  return errors
}

export function validateFinding(input, { partial = false } = {}) {
  const errors = []
  if (!input || typeof input !== 'object' || Array.isArray(input)) return { ok: false, errors: ['body must be an object'], value: null }

  const required = ['title', 'rule', 'whyItMatters', 'productDomain', 'valueCategories', 'evidence', 'recommendation', 'impact', 'effort', 'confidence', 'sourceMaturity', 'exampleDifference']
  if (!partial) for (const key of required) if (input[key] === undefined) errors.push(`${key} is required`)

  if (input.title !== undefined && !isString(input.title, MAX.title)) errors.push(`title required (≤${MAX.title})`)
  if (input.rule !== undefined && !isString(input.rule, MAX.rule)) errors.push(`rule/claim required (≤${MAX.rule})`)
  if (input.whyItMatters !== undefined && !isString(input.whyItMatters, MAX.why)) errors.push(`whyItMatters required (≤${MAX.why})`)
  if (input.exampleDifference !== undefined && !isString(input.exampleDifference, MAX.example)) errors.push(`exampleDifference required (≤${MAX.example})`)
  if (input.productDomain !== undefined && !oneOf(input.productDomain, PRODUCT_DOMAINS)) errors.push('productDomain invalid')

  if (input.valueCategories !== undefined) {
    if (!Array.isArray(input.valueCategories) || input.valueCategories.length === 0) errors.push('valueCategories must be a non-empty array')
    else for (const v of input.valueCategories) if (!oneOf(v, VALUE_CATEGORIES)) errors.push(`valueCategories has invalid ${v}`)
  }

  if (input.evidence !== undefined) errors.push(...validateEvidence(input.evidence))

  if (input.recommendation !== undefined) {
    const r = input.recommendation
    if (!r || typeof r !== 'object') errors.push('recommendation required')
    else {
      if (!oneOf(r.action, ACTIONS)) errors.push('recommendation.action invalid')
      if (!isString(r.what, MAX.what)) errors.push('recommendation.what required')
      if (!isString(r.why, MAX.whyRec)) errors.push('recommendation.why required')
    }
  }

  if (input.impact !== undefined && (!Number.isInteger(input.impact) || input.impact < 1 || input.impact > 5)) errors.push('impact must be 1..5')
  if (input.effort !== undefined && !oneOf(input.effort, EFFORTS)) errors.push('effort invalid')
  if (input.confidence !== undefined && !oneOf(input.confidence, CONFIDENCES)) errors.push('confidence invalid')
  if (input.sourceMaturity !== undefined && !oneOf(input.sourceMaturity, MATURITIES)) errors.push('sourceMaturity invalid')
  if (input.status !== undefined && !oneOf(input.status, STATUSES)) errors.push('status invalid')
  if (input.risks !== undefined && !Array.isArray(input.risks)) errors.push('risks must be an array')
  if (input.relatedFindings !== undefined && !Array.isArray(input.relatedFindings)) errors.push('relatedFindings must be an array')

  return { ok: errors.length === 0, errors, value: errors.length === 0 && !partial ? normalize(input) : input }
}

export function normalize(input) {
  return {
    id: input.id,
    system: input.system ?? 'manual',
    title: input.title.trim(),
    rule: input.rule.trim(),
    whyItMatters: input.whyItMatters.trim(),
    productDomain: input.productDomain,
    valueCategories: [...new Set(input.valueCategories)],
    evidence: input.evidence.map((e) => ({
      sourceType: e.sourceType,
      url: e.url,
      quote: e.quote.trim(),
      location: e.location.trim(),
    })),
    recommendation: {
      action: input.recommendation.action,
      what: input.recommendation.what.trim(),
      why: input.recommendation.why.trim(),
    },
    impact: input.impact,
    effort: input.effort,
    confidence: input.confidence,
    sourceMaturity: input.sourceMaturity,
    exampleDifference: input.exampleDifference.trim(),
    risks: asArray(input.risks).map(String),
    relatedFindings: asArray(input.relatedFindings).map(String),
    owner: input.owner ?? null,
    status: input.status ?? 'proposed',
  }
}

export function rowToFinding(row, evidence = []) {
  if (!row) return null
  return {
    id: row.id,
    system: row.system,
    title: row.title,
    rule: row.rule,
    whyItMatters: row.why_it_matters,
    productDomain: row.product_domain,
    valueCategories: safeJson(row.value_categories, []),
    evidence,
    recommendation: {
      action: row.recommendation_action,
      what: row.recommendation_what,
      why: row.recommendation_why,
    },
    impact: Number(row.impact),
    effort: row.effort,
    confidence: row.confidence,
    sourceMaturity: row.source_maturity,
    exampleDifference: row.example_difference,
    risks: safeJson(row.risks, []),
    relatedFindings: safeJson(row.related_findings, []),
    owner: row.owner,
    status: row.status,
    revision: Number(row.revision),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    deletedAt: row.deleted_at,
  }
}

export function safeJson(value, fallback) {
  if (value === null || value === undefined || value === '') return fallback
  try { return JSON.parse(value) } catch { return fallback }
}

export function bool(value) {
  return value === true || value === 'true' || value === '1'
}
