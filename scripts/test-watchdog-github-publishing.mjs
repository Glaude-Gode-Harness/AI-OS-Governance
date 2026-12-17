import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, existsSync } from 'node:fs'

const ROOT = new URL('..', import.meta.url).pathname
const read = rel => readFileSync(`${ROOT}${rel}`, 'utf8')
const schema = JSON.parse(read('schemas/watchdog-admin-request.schema.json'))
const catalog = JSON.parse(read('schemas/watchdog-operation-catalog.json'))
const manifest = JSON.parse(read('capabilities/watchdog-capabilities.v1.json'))
const workflow = read('integrations/WATCHDOG-CAPABILITY-WORKFLOW.md')
const doc = read('integrations/WATCHDOG-GITHUB-PUBLISHING.md')

const OPS = ['publish_verify_branch', 'publish_open_pr', 'publish_inspect_pr', 'publish_merge_pr']
const REPOS = ['Glaude-Gode-Harness/AI-OS-Governance', 'Glaude-Gode-Harness/AI-OS-SHELL', 'Glaude-Gode-Harness/AI-OS-Harness']
const RUNBOOK = 'rb/watchdog-github-publish@2026-12'
const SKILL = 'watchdog-github-publishing'

test('request schema declares the four publish operations with provider github and payloadRef binding (no new top-level fields)', () => {
  const enumOps = schema.properties.operation.enum
  for (const op of OPS) assert.ok(enumOps.includes(op), `operation enum missing ${op}`)
  assert.ok(schema.properties.target.properties.provider.enum.includes('github'))
  assert.ok(schema.properties.payloadRef, 'payloadRef remains the bound parameter vehicle')
  for (const field of ['repo', 'head', 'base', 'expectedHeadSha', 'publish']) {
    assert.equal(schema.properties[field], undefined, `no new top-level request field ${field}`)
  }
})

test('operation catalog declares each publish operation under cap.publishing provider github with gates, evidence and runbook', () => {
  for (const op of OPS) {
    const entry = catalog.operations.find(o => o.operation === op)
    assert.ok(entry, `catalog missing ${op}`)
    assert.equal(entry.provider, 'github', op)
    assert.equal(entry.capability, 'cap.publishing', op)
    assert.equal(entry.runbook, RUNBOOK, op)
    assert.ok(entry.gates.length > 0, `${op} gates`)
    assert.ok(entry.evidence.includes('identity'), `${op} identity evidence`)
    assert.ok(entry.allowedRequestFields.includes('payloadRef'), `${op} payloadRef`)
  }
  const byOp = Object.fromEntries(OPS.map(op => [op, catalog.operations.find(o => o.operation === op)]))
  assert.equal(byOp.publish_verify_branch.write, false)
  assert.equal(byOp.publish_inspect_pr.write, false)
  assert.equal(byOp.publish_open_pr.write, true)
  assert.equal(byOp.publish_merge_pr.write, true)
  assert.equal(byOp.publish_merge_pr.sensitive, true)
  assert.equal(byOp.publish_merge_pr.ownerRouted, true)
  assert.ok(byOp.publish_merge_pr.gates.some(g => /owner-routed/.test(g) && /owner approval/.test(g)))
  assert.ok(byOp.publish_merge_pr.gates.some(g => /no force/.test(g)))
  assert.ok(byOp.publish_open_pr.gates.some(g => /expectedHeadSha/.test(g)))
  assert.ok(byOp.publish_inspect_pr.gates.some(g => /exactly one selector/.test(g)))
  assert.ok(byOp.publish_verify_branch.gates.some(g => /expectedSha/.test(g)))
  assert.ok(byOp.publish_open_pr.gates.some(g => /GITHUB_PUBLISH_TOKEN/.test(g) && /GITHUB_PAT/.test(g)))
})

test('capability manifest adds cap.publishing with operations, runbook, skill, owner-routed merge and the publish credential refs', () => {
  const cap = manifest.capabilities.find(c => c.id === 'cap.publishing')
  assert.ok(cap, 'cap.publishing missing')
  assert.equal(cap.name, 'Publishing (GitHub publish)')
  assert.deepEqual(cap.providers, ['github'])
  assert.deepEqual(cap.operations, OPS)
  assert.deepEqual(cap.ownerRoutedOperations, ['publish_merge_pr'])
  assert.ok(cap.runbooks.includes(RUNBOOK))
  assert.ok(cap.skills.includes(SKILL))
  assert.ok(cap.gates.some(g => /GITHUB_PUBLISH_TOKEN/.test(g) && /GITHUB_PAT/.test(g)))
  assert.ok(cap.gates.some(g => /owner-routed/.test(g)))
  assert.ok(cap.gates.some(g => /allowlist/.test(g)))
  // GitHub integration block.
  const gh = manifest.integrations.github
  assert.ok(gh.capabilities.includes('cap.publishing'))
  assert.ok(gh.credentialRefs.includes('GITHUB_PUBLISH_TOKEN'))
  assert.ok(gh.credentialRefs.includes('GITHUB_PAT'))
  assert.deepEqual(gh.allowlistedRepos, REPOS)
  assert.equal(gh.publishCredentialRefs.primary, 'GITHUB_PUBLISH_TOKEN')
  assert.equal(gh.publishCredentialRefs.fallback, 'GITHUB_PAT')
  // Runbook and skill entries.
  const rb = manifest.runbooks.find(r => r.id === RUNBOOK)
  assert.ok(rb, 'runbook entry missing')
  assert.equal(rb.capability, 'cap.publishing')
  assert.deepEqual(rb.operations, OPS)
  assert.ok(rb.gates.some(g => /owner approval/.test(g)))
  const skill = manifest.skills.find(s => s.id === SKILL)
  assert.ok(skill, 'skill entry missing')
  assert.ok(skill.done.some(d => /no gh|never runs gh|does not run gh/i.test(d) || /never runs gh/i.test(d)))
  // Publishing section: merge owner-routed, no policy change.
  assert.deepEqual(manifest.publishing.ownerRoutedOperations, ['publish_merge_pr'])
  assert.deepEqual(manifest.publishing.operations, OPS)
  assert.deepEqual(manifest.publishing.allowlistedRepos, REPOS)
  assert.equal(manifest.publishing.approvalRoutingPolicyChanged, false)
  assert.match(manifest.publishing.github, /Watchdog-routed/)
  assert.match(manifest.publishing.github, /no force-push/)
  // Authorization notes.
  const gates = manifest.authorization.gates.join('\n')
  assert.match(gates, /publish_merge_pr: Host-recorded owner approval required/)
  assert.match(gates, /credential resolved only in the Host adapter/)
  assert.match(manifest.authorization.providerCredentials.github.observed, /GITHUB_PUBLISH_TOKEN/)
})

test('workflow §7/§8/§18 and the integration doc describe Watchdog-routed publishing, payload binding, allowlist and owner-routed merge', () => {
  const s7 = workflow.slice(workflow.indexOf('## 7. Runbooks needed'), workflow.indexOf('## 8. Skills needed'))
  assert.ok(s7.includes(RUNBOOK))
  assert.ok(s7.includes('publish_verify_branch') && s7.includes('publish_merge_pr'))
  const s8 = workflow.slice(workflow.indexOf('## 8. Skills needed'), workflow.indexOf('## 9. What "done" looks like'))
  assert.ok(s8.includes(SKILL))
  const s18 = workflow.slice(workflow.indexOf('## 18. How the integrations affect publishing'), workflow.indexOf('## 19. Are they connected'))
  assert.match(s18, /Watchdog-routed/)
  assert.match(s18, /GITHUB_PUBLISH_TOKEN/)
  assert.match(s18, /GITHUB_PAT/)
  assert.match(s18, /payloadRef/)
  assert.match(s18, /owner-routed/)
  assert.match(s18, /no `force`|no force/)
  assert.match(s18, /not a publishing blocker|not\*\* a publishing blocker/)
  for (const repo of REPOS) assert.ok(s18.includes(repo), `§18 missing repo ${repo}`)
  for (const op of OPS) assert.ok(s18.includes(op), `§18 missing ${op}`)
  // Integration doc.
  assert.ok(existsSync(`${ROOT}integrations/WATCHDOG-GITHUB-PUBLISHING.md`))
  for (const op of OPS) assert.ok(doc.includes(op), `doc missing ${op}`)
  assert.match(doc, /GITHUB_PUBLISH_TOKEN/)
  assert.match(doc, /GITHUB_PAT/)
  assert.match(doc, /owner-routed/i)
  assert.match(doc, /payloadRef/)
  assert.match(doc, /no force/i)
  assert.match(doc, /No approval routing policy change/)
  assert.equal(doc.match(/T-681 \/ T-681/), null, 'doc typo T-681 / T-681 must be fixed')
  // No credential-shaped values in the doc or touched schema/manifest.
  for (const [name, text] of [['doc', doc], ['manifest', JSON.stringify(manifest)], ['workflow', workflow]]) {
    assert.ok(!/ghp_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}/.test(text), `token-shaped value in ${name}`)
  }
})
