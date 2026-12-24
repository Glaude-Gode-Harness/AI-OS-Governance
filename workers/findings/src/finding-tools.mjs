/**
 * finding-tools.mjs — MCP tool definitions for the findings domain (the original
 * 9 tools). Kept separate from index.mjs so the tool catalogue and its scope
 * classification can be imported without importing the Worker runtime.
 */
import {
  PRODUCT_DOMAINS, VALUE_CATEGORIES, ACTIONS, EFFORTS, CONFIDENCES, MATURITIES,
  STATUSES, SOURCE_TYPES,
} from './lib.mjs'

export const findingInput = {
  type: 'object',
  additionalProperties: false,
  required: ['title', 'rule', 'whyItMatters', 'productDomain', 'valueCategories', 'evidence', 'recommendation', 'impact', 'effort', 'confidence', 'sourceMaturity', 'exampleDifference'],
  properties: {
    id: { type: 'string' },
    system: { type: 'string' },
    title: { type: 'string', maxLength: 160 },
    rule: { type: 'string', maxLength: 600 },
    whyItMatters: { type: 'string', maxLength: 500 },
    productDomain: { type: 'string', enum: PRODUCT_DOMAINS },
    valueCategories: { type: 'array', minItems: 1, items: { type: 'string', enum: VALUE_CATEGORIES } },
    evidence: { type: 'array', minItems: 1, items: { type: 'object', required: ['sourceType', 'url', 'quote', 'location'], properties: { sourceType: { type: 'string', enum: SOURCE_TYPES }, url: { type: 'string' }, quote: { type: 'string' }, location: { type: 'string' } } } },
    recommendation: { type: 'object', required: ['action', 'what', 'why'], properties: { action: { type: 'string', enum: ACTIONS }, what: { type: 'string' }, why: { type: 'string' } } },
    impact: { type: 'integer', minimum: 1, maximum: 5 },
    effort: { type: 'string', enum: EFFORTS },
    confidence: { type: 'string', enum: CONFIDENCES },
    sourceMaturity: { type: 'string', enum: MATURITIES },
    exampleDifference: { type: 'string', maxLength: 600 },
    risks: { type: 'array', items: { type: 'string' } },
    relatedFindings: { type: 'array', items: { type: 'string' } },
    owner: { type: 'string' },
    status: { type: 'string', enum: STATUSES },
  },
}

export const FINDING_TOOLS = [
  { name: 'add_finding', description: 'Add a research finding (claim/rule, source, importance, example difference, domain, value, recommendation).', inputSchema: findingInput },
  { name: 'list_findings', description: 'List findings with optional domain/value/action/status/system/search filters.', inputSchema: { type: 'object', properties: { domain: { type: 'string' }, value: { type: 'string' }, action: { type: 'string' }, status: { type: 'string' }, system: { type: 'string' }, q: { type: 'string' }, limit: { type: 'integer' }, offset: { type: 'integer' } } } },
  { name: 'get_finding', description: 'Get one finding with its evidence.', inputSchema: { type: 'object', required: ['id'], properties: { id: { type: 'string' } } } },
  { name: 'update_finding', description: 'Update a finding (partial).', inputSchema: { type: 'object', required: ['id'], properties: { id: { type: 'string' }, patch: { type: 'object' } } } },
  { name: 'delete_finding', description: 'Soft-delete a finding (set hard=true for permanent delete).', inputSchema: { type: 'object', required: ['id'], properties: { id: { type: 'string' }, hard: { type: 'boolean' } } } },
  { name: 'classify_finding', description: 'Classify a finding by product domain and value categories.', inputSchema: { type: 'object', required: ['id'], properties: { id: { type: 'string' }, productDomain: { type: 'string', enum: PRODUCT_DOMAINS }, valueCategories: { type: 'array', items: { type: 'string', enum: VALUE_CATEGORIES } }, status: { type: 'string', enum: STATUSES } } } },
  { name: 'finding_stats', description: 'Counts by domain, value, action, status and average impact.', inputSchema: { type: 'object', properties: {} } },
  { name: 'import_findings', description: 'Import an array of findings (upsert by id).', inputSchema: { type: 'object', required: ['findings'], properties: { findings: { type: 'array', items: findingInput } } } },
  { name: 'list_domains', description: 'List product domains, value categories, actions, efforts, confidences and statuses.', inputSchema: { type: 'object', properties: {} } },
]
