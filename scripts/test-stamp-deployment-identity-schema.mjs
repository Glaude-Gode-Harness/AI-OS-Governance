import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

const ROOT = new URL('..', import.meta.url).pathname
const catalog = JSON.parse(readFileSync(`${ROOT}schemas/watchdog-operation-catalog.json`, 'utf8'))
const request = JSON.parse(readFileSync(`${ROOT}schemas/watchdog-admin-request.schema.json`, 'utf8'))
const manifest = JSON.parse(readFileSync(`${ROOT}capabilities/watchdog-capabilities.v1.json`, 'utf8'))
const OP = 'stamp_deployment_identity'
const RUNBOOK = 'rb/watchdog-deployment-identity@2026-12'

test('request schema declares stamp_deployment_identity', () => {
  assert.ok(request.properties.operation.enum.includes(OP), `operation enum missing ${OP}`)
})

test('catalog declares stamp_deployment_identity as cap.system-administration / cloudflare, explicitly not apply_migration', () => {
  const entry = catalog.operations.find((operation) => operation.operation === OP)
  assert.ok(entry, `catalog missing ${OP}`)
  assert.equal(entry.capability, 'cap.system-administration')
  assert.equal(entry.provider, 'cloudflare')
  assert.equal(entry.write, true)
  assert.equal(entry.sensitive, false)
  assert.equal(entry.runbook, RUNBOOK)
  assert.ok(entry.allowedRequestFields.includes('target.resourceRef'))
  assert.ok(entry.allowedRequestFields.includes('scope.environment'))
  assert.ok(entry.gates.some((gate) => /NOT apply_migration/.test(gate)))
  assert.ok(entry.gates.some((gate) => /no schema change/i.test(gate)))
  assert.ok(entry.gates.some((gate) => /deployments/.test(gate)))
  assert.ok(entry.gates.some((gate) => /INSERT OR IGNORE/.test(gate)))
  assert.ok(entry.gates.some((gate) => /blocked/.test(gate)))
})

test('capability manifest lists stamp_deployment_identity and its runbook', () => {
  const capability = manifest.capabilities.find((entry) => entry.id === 'cap.system-administration')
  assert.ok(capability.operations.includes(OP))
  assert.ok(capability.runbooks.includes(RUNBOOK))
  const runbook = manifest.runbooks.find((entry) => entry.id === RUNBOOK)
  assert.ok(runbook, `manifest missing ${RUNBOOK}`)
  assert.equal(runbook.capability, 'cap.system-administration')
  assert.deepEqual(runbook.operations, [OP])
  assert.ok(runbook.gates.some((gate) => /not apply_migration/i.test(gate) || /no schema change/i.test(gate)))
})
