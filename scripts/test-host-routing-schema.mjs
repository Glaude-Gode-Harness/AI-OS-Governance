import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

const ROOT = new URL('..', import.meta.url).pathname
const request = JSON.parse(readFileSync(`${ROOT}schemas/watchdog-admin-request.schema.json`, 'utf8'))
const catalog = JSON.parse(readFileSync(`${ROOT}schemas/watchdog-operation-catalog.json`, 'utf8'))
const HOST_OPS = ['profile_repoint', 'profile_config_apply', 'board_seed_cutover', 'legacy_state_write_refusal', 'legacy_checkout_archive']

test('request schema adds the four host operations and the optional host object', () => {
  for (const op of HOST_OPS) assert.ok(request.properties.operation.enum.includes(op), op)
  assert.ok(request.properties.host, 'host object required')
  for (const field of ['profileRef', 'expectedProfileSha256', 'profilePatchRef', 'expectedProfileConfigSha256', 'overrideRef', 'overrideSha256', 'backupRef', 'linkChanges', 'boardRef', 'commit', 'projectionEndpoint', 'failClosed', 'fileRef', 'baselineRef', 'expectedStateSha256', 'expectedBytes', 'checkoutRefs', 'baselineSha256', 'ownerConfirmationRef']) {
    assert.ok(request.properties.host.properties[field], field)
  }
  assert.equal(request.properties.host.properties.failClosed.type, 'boolean')
  assert.equal(request.properties.host.properties.linkChanges.items.required.length, 3)
})

test('operation catalog declares each host operation as provider=dsh with gates and evidence', () => {
  for (const op of HOST_OPS) {
    const entry = catalog.operations.find((o) => o.operation === op)
    assert.ok(entry, op)
    assert.equal(entry.provider, 'dsh')
    assert.equal(entry.write, true)
    assert.ok(entry.gates.length > 0)
    assert.ok(entry.evidence.includes('identity'))
    assert.ok(entry.evidence.includes('rollback_reference'))
  }
  assert.ok(catalog.operations.find((o) => o.operation === 'board_seed_cutover').gates.some((g) => g.includes('board-projects')))
  assert.ok(catalog.operations.find((o) => o.operation === 'profile_repoint').gates.some((g) => g.includes('exact two board links')))
})
