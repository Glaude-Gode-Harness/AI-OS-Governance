import test from 'node:test'
import assert from 'node:assert/strict'
import { validateFinding, normalize, PRODUCT_DOMAINS, VALUE_CATEGORIES } from '../src/lib.mjs'

const base = {
  title: 'Event-driven automations beat polling',
  rule: 'Trigger automation from events, not repeated status polling.',
  whyItMatters: 'Removes idle cycles and makes behavior observable.',
  productDomain: 'automations',
  valueCategories: ['works', 'leverage'],
  evidence: [{ sourceType: 'official-doc', url: 'https://example.test/docs', quote: 'Events wake the agent.', location: 'Triggers' }],
  recommendation: { action: 'adopt', what: 'Use event triggers.', why: 'Less wasted compute.' },
  impact: 4, effort: 'M', confidence: 'high', sourceMaturity: 'documented',
  exampleDifference: 'A lap starts when CI finishes instead of polling every minute.',
}

test('valid finding passes and normalizes', () => {
  const r = validateFinding(base)
  assert.equal(r.ok, true, r.errors.join('; '))
  assert.equal(r.value.rule, base.rule)
  assert.deepEqual(r.value.valueCategories, ['works', 'leverage'])
})

test('missing exampleDifference is rejected', () => {
  const { exampleDifference, ...rest } = base
  const r = validateFinding(rest)
  assert.equal(r.ok, false)
  assert.ok(r.errors.some((e) => e.includes('exampleDifference')))
})

test('invalid domain/value/evidence are rejected', () => {
  const r = validateFinding({ ...base, productDomain: 'nope', valueCategories: ['nope'], evidence: [] })
  assert.equal(r.ok, false)
  assert.ok(r.errors.length >= 3)
})

test('partial validation accepts one field', () => {
  const r = validateFinding({ status: 'accepted' }, { partial: true })
  assert.equal(r.ok, true)
})

test('normalize dedupes values and keeps evidence', () => {
  const n = normalize({ ...base, valueCategories: ['works', 'works'] })
  assert.deepEqual(n.valueCategories, ['works'])
  assert.equal(n.evidence[0].url, base.evidence[0].url)
})
