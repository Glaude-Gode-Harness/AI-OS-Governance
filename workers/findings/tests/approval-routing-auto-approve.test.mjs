import test from 'node:test'
import assert from 'node:assert/strict'
import { resolvePolicyRoute, validateRoutingPolicyRules } from '../src/approval-routing.mjs'

/** A policy row shaped as the active one is read: rules_json is what resolvePolicyRoute parses. */
function policyRow(rules, { id = 'arp-test', version = 'test.1', status = 'active' } = {}) {
  return { id, version, status, rules_json: JSON.stringify(rules), rules_digest: 'x'.repeat(64) }
}

const SAFE_RULE = {
  ruleId: 'auto-safe-work',
  route: 'auto_approve',
  match: {
    operations: ['planning_assignment_create', 'publish_verify_branch', 'publish_open_pr', 'runbook_create'],
    noRiskFlags: ['irreversible', 'destructive', 'sensitive'],
  },
}

const policy = (rules) => ({ schema: 'approval_routing_policy@1', defaultRoute: 'owner', rules })

test('a well-formed auto_approve rule validates', () => {
  const result = validateRoutingPolicyRules(policy([SAFE_RULE]))
  assert.deepEqual(result.errors, [])
  assert.equal(result.ok, true)
})

test('auto_approve must exclude every risk flag', () => {
  const partial = {
    ...SAFE_RULE,
    match: { operations: SAFE_RULE.match.operations, noRiskFlags: ['destructive'] },
  }
  const result = validateRoutingPolicyRules(policy([partial]))
  assert.equal(result.ok, false)
  assert.match(result.errors.join('\n'), /must exclude every risk flag/)
})

test('auto_approve may not borrow the delegated reviewer fields', () => {
  const borrowing = {
    ...SAFE_RULE,
    roleId: 'rt/reviewer',
    requiresPlanEnvelope: true,
    requiresIndependentDecision: true,
  }
  const result = validateRoutingPolicyRules(policy([borrowing]))
  assert.equal(result.ok, false)
  const text = result.errors.join('\n')
  assert.match(text, /roleId is not allowed for auto_approve/)
  assert.match(text, /requiresPlanEnvelope is not allowed for auto_approve/)
  assert.match(text, /requiresIndependentDecision is not allowed for auto_approve/)
})

test('an unknown route is still refused', () => {
  const result = validateRoutingPolicyRules(policy([{ ...SAFE_RULE, route: 'approve' }]))
  assert.equal(result.ok, false)
  assert.match(result.errors.join('\n'), /route must be owner\|delegated_reviewer\|auto_approve/)
})

test('a covered low-risk operation is decided by the policy', () => {
  const resolved = resolvePolicyRoute(
    policyRow(policy([SAFE_RULE])),
    { operation: 'planning_assignment_create', provider: 'race_team_findings', risk: {}, scopeClasses: ['E2'] },
    { mode: 'enforce', strictness: 'moderate', enabled: true },
  )
  assert.equal(resolved.ok, true)
  assert.equal(resolved.route, 'auto_approve')
  assert.equal(resolved.ruleId, 'auto-safe-work')
  assert.equal(resolved.requiresPlanEnvelope, false)
  assert.equal(resolved.requiresIndependentDecision, false)
})

test('a set risk flag is never auto-approved, whichever net catches it', () => {
  for (const flag of ['sensitive', 'destructive', 'irreversible']) {
    const resolved = resolvePolicyRoute(
      // A well-formed rule declares the flags it excludes, so the policy validates and is
      // active. With a flag set, `matchRule` then excludes the rule — the first net.
      policyRow(policy([{
        ...SAFE_RULE,
        match: { operations: ['planning_assignment_create'], noRiskFlags: ['irreversible', 'destructive', 'sensitive'] },
      }])),
      { operation: 'planning_assignment_create', provider: 'race_team_findings', risk: { [flag]: true }, scopeClasses: [] },
      { mode: 'enforce', strictness: 'moderate', enabled: true },
    )
    assert.equal(resolved.route, 'owner', flag)
    // Which net catches it is an implementation detail and both are correct:
    //   'default'            — the matcher excluded the rule because a flag is set
    //   'auto-approve-guard' — the rule matched anyway and the guard refused it
    // Asserting one specific source here would pin an implementation rather than the
    // outcome the test exists to protect: a set risk flag never auto-approves.
    assert.ok(
      ['default', 'auto-approve-guard'].includes(resolved.source),
      `${flag} → source ${resolved.source}`,
    )
  }
})

test('a privileged provider mutation never auto-approves', () => {
  for (const operation of ['deploy_worker', 'apply_migration', 'create_resource']) {
    const resolved = resolvePolicyRoute(
      policyRow(policy([{
        ...SAFE_RULE,
        match: { operations: [operation], noRiskFlags: ['irreversible', 'destructive', 'sensitive'] },
      }])),
      { operation, provider: 'cloudflare', risk: {}, scopeClasses: [] },
      { mode: 'enforce', strictness: 'moderate', enabled: true },
    )
    assert.equal(resolved.route, 'owner', operation)
    assert.equal(resolved.source, 'auto-approve-guard', operation)
  }
})

test('an uncovered operation still goes to the owner', () => {
  const resolved = resolvePolicyRoute(
    policyRow(policy([SAFE_RULE])),
    { operation: 'delete_workspace', provider: 'race_team_findings', risk: {}, scopeClasses: [] },
    { mode: 'enforce', strictness: 'moderate', enabled: true },
  )
  assert.equal(resolved.route, 'owner')
  assert.equal(resolved.source, 'default')
})

test('with no active policy every route is the owner', () => {
  const resolved = resolvePolicyRoute(
    { id: 'arp-x', version: 'x', status: 'draft', rules_json: JSON.stringify(policy([SAFE_RULE])) },
    { operation: 'planning_assignment_create', provider: 'race_team_findings', risk: {}, scopeClasses: [] },
    {},
  )
  assert.equal(resolved.route, 'owner')
  assert.equal(resolved.source, 'no-active-policy')
})

test('monitor mode is reported alongside the route', () => {
  const resolved = resolvePolicyRoute(
    policyRow(policy([SAFE_RULE])),
    { operation: 'publish_open_pr', provider: 'github', risk: {}, scopeClasses: [] },
    { mode: 'monitor', strictness: 'moderate', enabled: true },
  )
  assert.equal(resolved.route, 'auto_approve')
  assert.equal(resolved.mode, 'monitor')
  assert.equal(resolved.watchdogEnabled, true)
})
