import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { randomBytes } from 'node:crypto'
import { gunzipSync } from 'node:zlib'
import { DatabaseSync } from 'node:sqlite'
import {
  ARCHIVE_PART_MAX_CHARS,
  archiveSnapshotId,
  buildArchivePlan,
  canonicalJson,
  encodeArchiveBlob,
  normalizeBoardState,
  sha256Hex,
} from './board-archive.mjs'

const ROOT = new URL('..', import.meta.url).pathname
const MIGRATION = readFileSync(`${ROOT}db/0026_board_archive.sql`, 'utf8')

const STATE = {
  projects: [
    { id: 'P-1', key: 'P1', name: 'Archived project', status: 'archived' },
    { id: 'P-2', key: 'P2', name: 'Active project', status: 'active' },
  ],
  tasks: [
    { id: 'T-1', projectId: 'P-1', goalId: 'G-1', title: 'Review task', status: 'review' },
    { id: 'T-2', projectId: 'P-2', goalId: null, title: 'Backlog task', status: 'backlog' },
    { id: 'T-3', projectId: 'P-2', goalId: 'G-2', title: 'Ready task', status: 'ready' },
  ],
  goals: [
    { id: 'G-1', projectId: 'P-1', title: 'At risk goal', status: 'at_risk' },
    { id: 'G-2', projectId: 'P-2', title: 'Planned goal', status: 'planned' },
  ],
}

const STATE_RAW = JSON.stringify(STATE)
const SEED_RAW = 'export const projects = [] // fixture seed\n'

function makeDb(includeP1 = false) {
  const db = new DatabaseSync(':memory:')
  db.exec('PRAGMA foreign_keys = ON;')
  if (includeP1) db.exec(readFileSync(`${ROOT}db/0025_work_record.sql`, 'utf8'))
  db.exec(MIGRATION)
  return db
}

function apply(db, statements) {
  for (const statement of statements) db.prepare(statement.sql).run(...statement.params)
}

function baseInput(overrides = {}) {
  return {
    snapshotId: 'bas_20261216T010000Z',
    capturedAt: '2026-12-16T01:00:00.000Z',
    asOf: '2026-12-15T14:05:25.260Z',
    state: STATE,
    stateRaw: STATE_RAW,
    stateRef: '/frozen/state.json',
    seedRaw: SEED_RAW,
    seedRef: '/frozen/seed.ts',
    localStorage: {
      status: 'unavailable',
      sourceRef: 'localStorage:dsh-race-team/projects-v3',
      metadata: { reason: 'key not found in accessible profiles' },
    },
    rendered: {
      status: 'unavailable',
      sourceRef: 'rendered:old-board',
      metadata: { reason: 'host browser capture not available' },
    },
    ...overrides,
  }
}

test('canonicalJson sorts keys recursively and keeps array order', () => {
  assert.equal(canonicalJson({ b: 1, a: { z: 2, y: 3 } }), '{"a":{"y":3,"z":2},"b":1}')
  assert.equal(canonicalJson([2, { b: 1, a: 2 }]), '[2,{"a":2,"b":1}]')
  assert.equal(sha256Hex('abc'), 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad')
  assert.equal(archiveSnapshotId('2026-12-16T01:02:03.456Z'), 'bas_20261216T010203Z')
})

test('normalizeBoardState preserves original statuses and reports exact counts', () => {
  const normalized = normalizeBoardState(STATE)
  assert.equal(normalized.projects.length, 2)
  assert.equal(normalized.tasks.length, 3)
  assert.equal(normalized.goals.length, 2)
  assert.deepEqual(normalized.counts.taskStatus, { review: 1, backlog: 1, ready: 1 })
  assert.deepEqual(normalized.counts.goalStatus, { at_risk: 1, planned: 1 })
  assert.equal(normalized.tasks[1].status, 'backlog')
  assert.equal(JSON.parse(normalized.tasks[1].payload_json).status, 'backlog')
})

test('normalizeBoardState refuses duplicate ids', () => {
  assert.throws(() => normalizeBoardState({ ...STATE, tasks: [...STATE.tasks, { id: 'T-1', projectId: 'P-1', title: 'dup', status: 'review' }] }), /duplicate task id/)
})

test('encodeArchiveBlob gzips, bounds chunks and round-trips exact bytes', () => {
  assert.ok(ARCHIVE_PART_MAX_CHARS <= 90000, 'chunk size must stay below D1 100KB statement limit')
  const raw = Buffer.from('x'.repeat(5000))
  const encoded = encodeArchiveBlob(raw, 10)
  assert.equal(encoded.encoding, 'gzip+base64')
  assert.equal(encoded.rawBytes, raw.length)
  assert.equal(encoded.rawSha256, sha256Hex(raw))
  assert.ok(encoded.parts.length > 1)
  assert.ok(encoded.parts.every((part) => part.chars <= 10 && part.chars > 0 && part.encoding === 'gzip+base64'))
  const assembled = encoded.parts.map((part) => part.data).join('')
  assert.equal(gunzipSync(Buffer.from(assembled, 'base64')).toString(), raw.toString())
  assert.throws(() => encodeArchiveBlob(raw, ARCHIVE_PART_MAX_CHARS + 1), /maxChars/)
})

test('buildArchivePlan is deterministic and records unavailable gaps honestly', () => {
  const first = buildArchivePlan(baseInput())
  const second = buildArchivePlan(baseInput())
  assert.equal(first.manifestSha256, second.manifestSha256)
  assert.match(first.manifestSha256, /^[a-f0-9]{64}$/)
  assert.equal(first.manifest.objects.length, 4)
  assert.deepEqual(first.manifest.objects.find((object) => object.object_kind === 'live-state').sha256, sha256Hex(Buffer.from(STATE_RAW)))
  const local = first.manifest.objects.find((object) => object.object_kind === 'local-storage')
  assert.equal(local.status, 'unavailable')
  assert.equal(local.sha256, null)
  assert.equal(local.bytes, null)
  const rendered = first.manifest.objects.find((object) => object.object_kind === 'rendered')
  assert.equal(rendered.status, 'unavailable')
  const defaults = buildArchivePlan(baseInput({ localStorage: undefined, rendered: undefined }))
  const defaultLocal = defaults.manifest.objects.find((object) => object.object_kind === 'local-storage')
  assert.equal(defaultLocal.metadata.requestedKey, 'dsh-race-team/projects-v3')
  assert.equal(defaultLocal.metadata.found, false)
  assert.equal(defaultLocal.metadata.substituted, false)
  assert.equal(defaults.manifest.objects.find((object) => object.object_kind === 'rendered').metadata.reason, 'host browser capture not available at archive time')
  assert.deepEqual(first.normalized.counts, {
    projects: 2,
    tasks: 3,
    goals: 2,
    projectStatus: { archived: 1, active: 1 },
    taskStatus: { review: 1, backlog: 1, ready: 1 },
    goalStatus: { at_risk: 1, planned: 1 },
  })
  assert.equal(first.blobParts.filter((part) => part.object_kind === 'live-state').map((part) => part.data).join(''), encodeArchiveBlob(STATE_RAW).parts.map((part) => part.data).join(''))
})

test('every archive INSERT stays below D1 100KB and chunks rebuild the exact state', () => {
  const largeState = {
    projects: [{ id: 'P-1', key: 'P1', name: 'Large', status: 'active' }],
    tasks: [],
    goals: [],
    knowledge: [{ id: 'K-1', text: randomBytes(300000).toString('base64') }],
  }
  const raw = Buffer.from(JSON.stringify(largeState))
  const plan = buildArchivePlan(baseInput({
    state: largeState,
    stateRaw: raw,
    snapshotId: 'bas_20261216T010000Z',
    localStorage: undefined,
    rendered: undefined,
  }))
  const quote = (value) => {
    if (value === null || value === undefined) return 'NULL'
    if (typeof value === 'number') return String(value)
    if (typeof value === 'boolean') return value ? '1' : '0'
    if (typeof value === 'string') return `'${value.replaceAll("'", "''")}'`
    throw new Error(`unsupported param: ${typeof value}`)
  }
  const statements = plan.statements.map((statement) => {
    let index = 0
    return statement.sql.replace(/\?/g, () => quote(statement.params[index++])) + ';'
  })
  const maxBytes = Math.max(...statements.map((statement) => Buffer.byteLength(statement)))
  assert.ok(maxBytes < 100000, `max statement ${maxBytes} bytes must stay below D1 100KB limit`)
  assert.ok(plan.blobParts.filter((part) => part.object_kind === 'live-state').length > 1)
  const assembled = plan.blobParts.filter((part) => part.object_kind === 'live-state').sort((a, b) => a.part_no - b.part_no).map((part) => part.data).join('')
  assert.equal(gunzipSync(Buffer.from(assembled, 'base64')).equals(raw), true)
  assert.equal(plan.manifest.objects.find((object) => object.object_kind === 'live-state').sha256, sha256Hex(raw))
})

test('buildArchivePlan refuses an invalid snapshotId prefix', () => {
  assert.throws(() => buildArchivePlan(baseInput({ snapshotId: 'bad_20261216T010000Z' })), /snapshotId must start with bas_/)
})

test('buildArchivePlan captures localStorage when explicitly supplied', () => {
  const plan = buildArchivePlan(baseInput({
    localStorage: {
      status: 'captured',
      raw: '{"archived":["e2e-verification","webstudio"],"filter":"hidden"}',
      sourceRef: 'localStorage:http://127.0.0.1:3080/dsh-race-team/projects-v1',
      metadata: { note: 'test capture only' },
    },
  }))
  const local = plan.manifest.objects.find((object) => object.object_kind === 'local-storage')
  assert.equal(local.status, 'captured')
  assert.match(local.sha256, /^[a-f0-9]{64}$/)
  assert.ok(plan.blobParts.some((part) => part.object_kind === 'local-storage'))
})

test('0026 is additive, enforces read-only rows and stores normalized snapshot', () => {
  const db = makeDb(false)
  const plan = buildArchivePlan(baseInput())
  apply(db, plan.statements)

  const snapshot = db.prepare('SELECT * FROM board_archive_snapshot').get()
  assert.equal(snapshot.snapshot_id, plan.snapshotId)
  assert.equal(snapshot.manifest_sha256, plan.manifestSha256)
  assert.equal(snapshot.source_sha256, sha256Hex(Buffer.from(STATE_RAW)))
  assert.equal(snapshot.read_only, 1)
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM board_archive_manifest_object').get().n, 4)
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM board_archive_project').get().n, 2)
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM board_archive_task').get().n, 3)
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM board_archive_goal').get().n, 2)
  assert.equal(db.prepare('SELECT status FROM board_archive_task WHERE task_id = ?').get('T-2').status, 'backlog')
  assert.equal(db.prepare('SELECT status FROM board_archive_goal WHERE goal_id = ?').get('G-1').status, 'at_risk')

  const liveParts = db.prepare("SELECT data FROM board_archive_blob_part WHERE snapshot_id = ? AND object_kind = 'live-state' ORDER BY part_no").all(plan.snapshotId)
  assert.equal(gunzipSync(Buffer.from(liveParts.map((part) => part.data).join(''), 'base64')).toString(), STATE_RAW)

  assert.throws(() => db.prepare('UPDATE board_archive_snapshot SET read_only = 0').run(), /read-only/)
  assert.throws(() => db.prepare('DELETE FROM board_archive_task WHERE task_id = ?').run('T-1'), /read-only/)
  assert.throws(() => db.prepare("UPDATE board_archive_task SET status = 'done' WHERE task_id = 'T-1'").run(), /read-only/)
  assert.throws(() => db.prepare('DELETE FROM board_archive_manifest_object').run(), /read-only/)
  assert.throws(() => db.prepare('DELETE FROM board_archive_goal WHERE goal_id = ?').run('G-1'), /read-only/)
})

test('0026 coexists with P1 0025 without altering its tables', () => {
  const db = makeDb(true)
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE type = 'table' AND name = 'task'").get().n, 1)
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE type = 'table' AND name = 'board_archive_snapshot'").get().n, 1)
  const columns = db.prepare("SELECT name FROM pragma_table_info('task')").all().map((row) => row.name)
  assert.ok(columns.includes('status'))
  assert.ok(!columns.includes('legacy_status'))
})
