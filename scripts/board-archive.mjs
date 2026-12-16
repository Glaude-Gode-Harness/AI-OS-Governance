/**
 * P0 old-board archive manifest and read-only snapshot builder.
 *
 * Pure functions only: no I/O, no D1 calls. The migration is
 * db/0026_board_archive.sql. A host/Watchdog executor inserts the returned
 * statements once; UPDATE/DELETE are refused by the schema triggers.
 */
import { createHash } from 'node:crypto'
import { gzipSync } from 'node:zlib'

export const ARCHIVE_SCHEMA_VERSION = 1
// D1 rejects any SQL statement longer than 100,000 bytes (SQLITE_TOOBIG). Keep
// each base64 chunk plus its INSERT overhead comfortably below that limit.
export const ARCHIVE_PART_MAX_CHARS = 64000
export const ARCHIVE_OBJECT_KINDS = Object.freeze(['seed', 'live-state', 'local-storage', 'rendered'])
export const ARCHIVE_OBJECT_STATUSES = Object.freeze(['captured', 'unavailable'])

export function sha256Hex(value) {
  return createHash('sha256').update(Buffer.isBuffer(value) ? value : String(value)).digest('hex')
}

/** Deterministic JSON: object keys sorted recursively; arrays keep order. */
export function canonicalJson(value) {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value === undefined ? null : value)
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalJson(item === undefined ? null : item)).join(',')}]`
  }
  const entries = Object.keys(value)
    .filter((key) => value[key] !== undefined)
    .sort()
    .map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`)
  return `{${entries.join(',')}}`
}

export function archiveSnapshotId(capturedAt) {
  const ms = Date.parse(capturedAt)
  if (!Number.isFinite(ms)) throw new Error(`invalid capturedAt: ${capturedAt}`)
  const compact = String(capturedAt).replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z')
  return `bas_${compact}`
}

function requireObject(value, label) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error(`${label} must be an object`)
  return value
}

function requireArray(value, label) {
  if (!Array.isArray(value)) throw new Error(`${label} must be an array`)
  return value
}

function requireUnique(rows, key, label) {
  const seen = new Set()
  for (const row of rows) {
    if (!row || typeof row[key] !== 'string' || !row[key]) throw new Error(`${label} without ${key}`)
    if (seen.has(row[key])) throw new Error(`duplicate ${label} ${key}: ${row[key]}`)
    seen.add(row[key])
  }
}

function countBy(rows, key) {
  const out = {}
  for (const row of rows) {
    const value = String(row[key] ?? '')
    out[value] = (out[value] ?? 0) + 1
  }
  return out
}

/** Normalize the live state into immutable archive rows; original statuses are kept. */
export function normalizeBoardState(state) {
  const source = requireObject(state, 'state')
  const projects = requireArray(source.projects, 'state.projects')
  const tasks = requireArray(source.tasks, 'state.tasks')
  const goals = requireArray(source.goals, 'state.goals')
  requireUnique(projects, 'id', 'project')
  requireUnique(tasks, 'id', 'task')
  requireUnique(goals, 'id', 'goal')

  const projectRows = projects.map((project) => ({
    project_id: project.id,
    project_key: project.key ?? null,
    name: project.name ?? project.id,
    status: project.status ?? 'unknown',
    payload_json: canonicalJson(project),
    row_sha256: sha256Hex(canonicalJson(project)),
  }))
  const taskRows = tasks.map((task) => ({
    task_id: task.id,
    project_id: task.projectId ?? null,
    goal_id: task.goalId ?? null,
    title: task.title ?? '',
    status: task.status ?? 'unknown',
    payload_json: canonicalJson(task),
    row_sha256: sha256Hex(canonicalJson(task)),
  }))
  const goalRows = goals.map((goal) => ({
    goal_id: goal.id,
    project_id: goal.projectId ?? null,
    title: goal.title ?? '',
    status: goal.status ?? 'unknown',
    payload_json: canonicalJson(goal),
    row_sha256: sha256Hex(canonicalJson(goal)),
  }))

  return {
    projects: projectRows,
    tasks: taskRows,
    goals: goalRows,
    counts: {
      projects: projectRows.length,
      tasks: taskRows.length,
      goals: goalRows.length,
      projectStatus: countBy(projectRows, 'status'),
      taskStatus: countBy(taskRows, 'status'),
      goalStatus: countBy(goalRows, 'status'),
    },
  }
}

export function buildArchiveManifest({
  snapshotId,
  capturedAt,
  asOf,
  objects,
  counts = {},
  localStorageStatus = 'unavailable',
  renderedStatus = 'unavailable',
}) {
  if (typeof snapshotId !== 'string' || !/^bas_[A-Za-z0-9TZ._-]+$/.test(snapshotId)) {
    throw new Error('snapshotId must start with bas_')
  }
  if (!Number.isFinite(Date.parse(capturedAt))) throw new Error('capturedAt must be an ISO instant')
  if (!Number.isFinite(Date.parse(asOf))) throw new Error('asOf must be an ISO instant')
  requireArray(objects, 'objects')
  for (const status of [localStorageStatus, renderedStatus]) {
    if (!ARCHIVE_OBJECT_STATUSES.includes(status)) throw new Error(`invalid archive status: ${status}`)
  }
  const normalizedObjects = objects.map((object, ordinal) => {
    const item = requireObject(object, 'archive object')
    if (!ARCHIVE_OBJECT_KINDS.includes(item.objectKind)) throw new Error(`invalid object kind: ${item.objectKind}`)
    if (!ARCHIVE_OBJECT_STATUSES.includes(item.status)) throw new Error(`invalid object status: ${item.status}`)
    if (item.status === 'captured' && (!/^[a-f0-9]{64}$/.test(item.sha256 ?? '') || !Number.isInteger(item.bytes) || item.bytes < 0)) {
      throw new Error(`captured object ${item.objectKind} requires sha256 and nonnegative bytes`)
    }
    if (item.status === 'unavailable' && (item.sha256 != null || item.bytes != null)) {
      throw new Error(`unavailable object ${item.objectKind} must not claim sha256 or bytes`)
    }
    return {
      ordinal,
      object_kind: item.objectKind,
      source_ref: item.sourceRef ?? '',
      sha256: item.status === 'captured' ? item.sha256 : null,
      bytes: item.status === 'captured' ? item.bytes : null,
      status: item.status,
      metadata: item.metadata ?? {},
    }
  })
  const manifest = {
    schema: 'board_archive_manifest@1',
    snapshotId,
    capturedAt,
    asOf,
    counts,
    localStorageStatus,
    renderedStatus,
    objects: normalizedObjects,
  }
  return { manifest, manifestSha256: sha256Hex(canonicalJson(manifest)), objects: normalizedObjects }
}

/** Gzip + base64 a captured object and split the base64 into bounded chunks. */
export function encodeArchiveBlob(buffer, maxChars = ARCHIVE_PART_MAX_CHARS) {
  if (!Number.isInteger(maxChars) || maxChars <= 0 || maxChars > ARCHIVE_PART_MAX_CHARS) {
    throw new Error(`maxChars must be 1..${ARCHIVE_PART_MAX_CHARS}`)
  }
  const raw = Buffer.isBuffer(buffer) ? buffer : Buffer.from(String(buffer))
  const compressed = gzipSync(raw)
  const base64 = compressed.toString('base64')
  const parts = []
  for (let offset = 0, partNo = 0; offset < base64.length; offset += maxChars, partNo += 1) {
    const data = base64.slice(offset, offset + maxChars)
    parts.push({ partNo, encoding: 'gzip+base64', data, chars: data.length, partSha256: sha256Hex(data) })
  }
  return {
    encoding: 'gzip+base64',
    rawSha256: sha256Hex(raw),
    rawBytes: raw.length,
    compressedBytes: compressed.length,
    base64Chars: base64.length,
    parts,
  }
}

function capturedObject(kind, raw, sourceRef, metadata = {}) {
  const buffer = Buffer.isBuffer(raw) ? raw : Buffer.from(String(raw))
  return {
    objectKind: kind,
    sourceRef,
    status: 'captured',
    sha256: sha256Hex(buffer),
    bytes: buffer.length,
    metadata,
    raw: buffer,
  }
}

function unavailableObject(kind, sourceRef, metadata = {}) {
  return { objectKind: kind, sourceRef, status: 'unavailable', sha256: null, bytes: null, metadata }
}

function statementsFor(table, columns, rows) {
  const sql = `INSERT INTO ${table} (${columns.join(', ')}) VALUES (${columns.map(() => '?').join(', ')})`
  return rows.map((row) => ({ sql, params: columns.map((column) => row[column]) }))
}

/**
 * Build the immutable archive plan: manifest, snapshot row, chunks and normalized
 * rows. No network or database access happens here.
 */
export function buildArchivePlan(input = {}) {
  const capturedAt = input.capturedAt
  const asOf = input.asOf
  if (!Number.isFinite(Date.parse(capturedAt))) throw new Error('capturedAt must be an ISO instant')
  if (!Number.isFinite(Date.parse(asOf))) throw new Error('asOf must be an ISO instant')
  const snapshotId = input.snapshotId ?? archiveSnapshotId(capturedAt)
  if (input.stateRaw == null) throw new Error('stateRaw is required')
  if (input.seedRaw == null) throw new Error('seedRaw is required')
  const stateRaw = Buffer.isBuffer(input.stateRaw) ? input.stateRaw : Buffer.from(String(input.stateRaw))
  const state = typeof input.state === 'string' ? JSON.parse(input.state) : input.state
  const normalized = normalizeBoardState(state)

  const local = input.localStorage ?? {
    status: 'unavailable',
    sourceRef: 'localStorage:dsh-race-team/projects-v3',
    metadata: {
      requestedKey: 'dsh-race-team/projects-v3',
      searched: ['DSH desktop Local Storage leveldb', 'Chrome Local Storage leveldb', 'Edge Local Storage leveldb'],
      found: false,
      observedLegacyKey: 'dsh-race-team/projects-v1',
      observedOrigin: 'http://127.0.0.1:3080',
      substituted: false,
      reason: 'requested v3 key absent in accessible profiles; legacy v1 not substituted without owner acceptance',
    },
  }
  const rendered = input.rendered ?? {
    status: 'unavailable',
    sourceRef: 'rendered:old-board',
    metadata: { status: 'unavailable', reason: 'host browser capture not available at archive time' },
  }
  for (const [label, value] of [['localStorage', local], ['rendered', rendered]]) {
    if (!ARCHIVE_OBJECT_STATUSES.includes(value?.status)) throw new Error(`invalid ${label}.status: ${value?.status}`)
    if (value.status === 'captured' && value.raw == null) throw new Error(`captured ${label} requires raw bytes`)
  }
  if (local.status === 'unavailable' && local.sha256 != null) throw new Error('unavailable localStorage must not claim a digest')
  if (rendered.status === 'unavailable' && rendered.sha256 != null) throw new Error('unavailable rendered state must not claim a digest')

  const objects = [
    capturedObject('seed', input.seedRaw, input.seedRef ?? 'seed', input.seedMetadata ?? {}),
    capturedObject('live-state', stateRaw, input.stateRef ?? 'state.json', input.stateMetadata ?? {}),
    local.status === 'captured'
      ? capturedObject('local-storage', local.raw, local.sourceRef ?? 'localStorage:dsh-race-team/projects-v3', local.metadata ?? {})
      : unavailableObject('local-storage', local.sourceRef ?? 'localStorage:dsh-race-team/projects-v3', local.metadata ?? {}),
    rendered.status === 'captured'
      ? capturedObject('rendered', rendered.raw, rendered.sourceRef ?? 'rendered:old-board', rendered.metadata ?? {})
      : unavailableObject('rendered', rendered.sourceRef ?? 'rendered:old-board', rendered.metadata ?? {}),
  ]
  const { manifest, manifestSha256, objects: manifestObjects } = buildArchiveManifest({
    snapshotId,
    capturedAt,
    asOf,
    objects: objects.map(({ raw, ...object }) => object),
    counts: normalized.counts,
    localStorageStatus: local.status,
    renderedStatus: rendered.status,
  })

  const blobParts = []
  for (const object of objects) {
    if (object.status !== 'captured') continue
    const encoded = encodeArchiveBlob(object.raw)
    for (const part of encoded.parts) {
      blobParts.push({
        snapshot_id: snapshotId,
        object_kind: object.objectKind,
        part_no: part.partNo,
        encoding: part.encoding,
        data: part.data,
        part_sha256: part.partSha256,
        chars: part.chars,
      })
    }
  }

  const liveStateObject = manifestObjects.find((object) => object.object_kind === 'live-state')
  const snapshotRow = {
    snapshot_id: snapshotId,
    schema_version: ARCHIVE_SCHEMA_VERSION,
    captured_at: capturedAt,
    as_of: asOf,
    source_kind: 'state-json',
    source_ref: input.stateRef ?? 'state.json',
    source_sha256: liveStateObject.sha256,
    source_bytes: liveStateObject.bytes,
    manifest_sha256: manifestSha256,
    counts_json: canonicalJson(normalized.counts),
    localStorage_status: local.status,
    rendered_status: rendered.status,
    read_only: 1,
    created_at: capturedAt,
  }
  const manifestRows = manifestObjects.map((object) => ({
    snapshot_id: snapshotId,
    ordinal: object.ordinal,
    object_kind: object.object_kind,
    source_ref: object.source_ref,
    sha256: object.sha256,
    bytes: object.bytes,
    status: object.status,
    metadata_json: canonicalJson(object.metadata),
  }))
  const projectRows = normalized.projects.map((row) => ({ snapshot_id: snapshotId, ...row }))
  const taskRows = normalized.tasks.map((row) => ({ snapshot_id: snapshotId, ...row }))
  const goalRows = normalized.goals.map((row) => ({ snapshot_id: snapshotId, ...row }))

  const statements = [
    ...statementsFor('board_archive_snapshot',
      ['snapshot_id', 'schema_version', 'captured_at', 'as_of', 'source_kind', 'source_ref', 'source_sha256', 'source_bytes', 'manifest_sha256', 'counts_json', 'localStorage_status', 'rendered_status', 'read_only', 'created_at'],
      [snapshotRow]),
    ...statementsFor('board_archive_manifest_object',
      ['snapshot_id', 'ordinal', 'object_kind', 'source_ref', 'sha256', 'bytes', 'status', 'metadata_json'],
      manifestRows),
    ...statementsFor('board_archive_blob_part',
      ['snapshot_id', 'object_kind', 'part_no', 'encoding', 'data', 'part_sha256', 'chars'],
      blobParts),
    ...statementsFor('board_archive_project',
      ['snapshot_id', 'project_id', 'project_key', 'name', 'status', 'payload_json', 'row_sha256'],
      projectRows),
    ...statementsFor('board_archive_task',
      ['snapshot_id', 'task_id', 'project_id', 'goal_id', 'title', 'status', 'payload_json', 'row_sha256'],
      taskRows),
    ...statementsFor('board_archive_goal',
      ['snapshot_id', 'goal_id', 'project_id', 'title', 'status', 'payload_json', 'row_sha256'],
      goalRows),
  ]

  return {
    snapshotId,
    manifest,
    manifestSha256,
    snapshotRow,
    manifestObjects,
    blobParts,
    normalized,
    statements,
  }
}
