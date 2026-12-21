// DB-backed planning assignments and artifacts. Researcher, planner and reviewer
// sessions read/write here instead of passing files around.

import { now, newId } from './lib.mjs'

const ROLES = ['lead', 'researcher', 'planner', 'reviewer', 'worker']
const KINDS = ['handoff_review', 'research', 'plan', 'review', 'lead_log']
const ASSIGNMENT_STATUS = ['assigned', 'in_progress', 'blocked', 'submitted', 'completed']
const ARTIFACT_STATUS = ['draft', 'submitted', 'approved', 'rejected']
export const DISPOSITIONS = ['already_implemented', 'required_for_integration', 'requires_correction', 'superseded', 'blocked_by_dependency']

async function all(env, sql, ...params) {
  const { results } = await env.FINDINGS_DB.prepare(sql).bind(...params).all()
  return results ?? []
}
async function first(env, sql, ...params) {
  return (await all(env, sql, ...params))[0] ?? null
}
function parse(value, fallback) {
  try { return JSON.parse(value) } catch { return fallback }
}
function assignmentRow(row) {
  if (!row) return null
  return {
    id: row.id, role: row.role, roleId: row.role_id, roleVersion: row.role_version,
    title: row.title, brief: row.brief, goal: row.goal, tasks: parse(row.tasks, []),
    acceptance: row.acceptance, fallback: row.fallback,
    inputs: parse(row.inputs, []), ownerSession: row.owner_session,
    status: row.status, dependsOn: parse(row.depends_on, []),
    createdAt: row.created_at, updatedAt: row.updated_at, submittedAt: row.submitted_at,
  }
}
function artifactRow(row) {
  if (!row) return null
  return {
    id: row.id, assignmentId: row.assignment_id, parentId: row.parent_id,
    kind: row.kind, authorSession: row.author_session, title: row.title,
    bodyMd: row.body_md, structured: parse(row.structured, {}),
    status: row.status, createdAt: row.created_at, updatedAt: row.updated_at,
  }
}
function dispositionRow(row) {
  if (!row) return null
  return {
    id: row.id, reviewArtifactId: row.review_artifact_id, capability: row.capability,
    disposition: row.disposition, requirement: row.requirement, sourceRef: row.source_ref,
    evidenceRef: row.evidence_ref, acceptanceCriteria: row.acceptance_criteria,
    createdAt: row.created_at,
  }
}

// Digest of the plan artifact's stored content — the subject a review verdict
// binds to. Computed from the stored row, so a reviewer cannot invent a
// 64-hex string that matches nothing.
export async function planSubjectDigest(row) {
  const payload = [
    row.id ?? null, row.assignment_id ?? null, row.parent_id ?? null, row.kind ?? null,
    row.author_session ?? null, row.title ?? null, row.body_md ?? null, row.structured ?? null,
    row.status ?? null, row.created_at ?? null, row.updated_at ?? null,
  ]
  const bytes = new TextEncoder().encode(JSON.stringify(payload))
  const hash = await crypto.subtle.digest('SHA-256', bytes)
  return [...new Uint8Array(hash)].map(b => b.toString(16).padStart(2, '0')).join('')
}

export async function createAssignment(env, input = {}) {
  if (!ROLES.includes(input.role)) return { ok: false, status: 400, errors: ['role must be lead|researcher|planner|reviewer|worker'] }
  if (typeof input.title !== 'string' || !input.title.trim()) return { ok: false, status: 400, errors: ['title required'] }
  if (typeof input.brief !== 'string' || !input.brief.trim()) return { ok: false, status: 400, errors: ['brief required'] }
  if (!Array.isArray(input.inputs ?? [])) return { ok: false, status: 400, errors: ['inputs must be an array'] }
  if (!Array.isArray(input.dependsOn ?? [])) return { ok: false, status: 400, errors: ['dependsOn must be an array'] }
  for (const dep of input.dependsOn ?? []) {
    if (!await first(env, 'SELECT id FROM planning_assignments WHERE id=?', dep)) return { ok: false, status: 400, errors: [`dependency ${dep} not found`] }
  }
  let roleVersion = input.roleVersion ?? null
  if (input.roleId) {
    const role = await first(env, 'SELECT * FROM roles WHERE id=?', input.roleId)
    if (!role) return { ok: false, status: 400, errors: [`roleId ${input.roleId} not found`] }
    roleVersion = roleVersion ?? role.version
    const values = await all(env, "SELECT key FROM role_components WHERE role_id=? AND role_version=? AND component_type='value' AND active=1", input.roleId, roleVersion)
    const keys = new Set(values.map((v) => v.key))
    for (const required of ['focus', 'project-time', 'fail-hard-fast', 'fallback']) {
      if (!keys.has(required)) return { ok: false, status: 400, errors: [`role ${input.roleId}@${roleVersion} is missing required value component: ${required}`] }
    }
  }
  if (input.roleId === 'rt/lead' && (!input.goal || !Array.isArray(input.tasks) || input.tasks.length === 0)) {
    return { ok: false, status: 400, errors: ['Lead assignment requires goal and at least one task'] }
  }
  const id = input.id ?? newId('asg'); const at = now()
  if (await first(env, 'SELECT id FROM planning_assignments WHERE id=?', id)) return { ok: false, status: 409, errors: [`assignment ${id} exists`] }
  await env.FINDINGS_DB.prepare('INSERT INTO planning_assignments (id, role, role_id, role_version, title, brief, goal, tasks, acceptance, fallback, inputs, owner_session, status, depends_on, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)')
    .bind(id, input.role, input.roleId ?? null, roleVersion, input.title.trim(), input.brief.trim(), input.goal ?? null, JSON.stringify(input.tasks ?? []), input.acceptance ?? null, input.fallback ?? null, JSON.stringify(input.inputs ?? []), input.ownerSession ?? null, input.status ?? 'assigned', JSON.stringify(input.dependsOn ?? []), at, at).run()
  return { ok: true, status: 201, assignment: await getAssignment(env, id) }
}

export async function getAssignment(env, id) {
  const row = await first(env, 'SELECT * FROM planning_assignments WHERE id=?', id)
  return assignmentRow(row)
}

export async function listAssignments(env, { ownerSession, role, status } = {}) {
  const where = []; const params = []
  if (ownerSession) { where.push('owner_session=?'); params.push(ownerSession) }
  if (role) { where.push('role=?'); params.push(role) }
  if (status) { where.push('status=?'); params.push(status) }
  const rows = await all(env, `SELECT * FROM planning_assignments ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY created_at`, ...params)
  return rows.map(assignmentRow)
}

export async function claimAssignment(env, id, sessionId) {
  const assignment = await getAssignment(env, id)
  if (!assignment) return { ok: false, status: 404, errors: ['assignment not found'] }
  if (assignment.ownerSession && sessionId && assignment.ownerSession !== sessionId) return { ok: false, status: 403, errors: ['assignment belongs to another session'] }
  for (const dep of assignment.dependsOn) {
    const d = await getAssignment(env, dep)
    if (!d || d.status !== 'completed') return { ok: false, status: 409, errors: [`dependency ${dep} is ${d?.status ?? 'missing'}; cannot claim yet`] }
  }
  const at = now()
  await env.FINDINGS_DB.prepare('UPDATE planning_assignments SET owner_session=?, status=?, updated_at=? WHERE id=?')
    .bind(sessionId ?? assignment.ownerSession, 'in_progress', at, id).run()
  return { ok: true, status: 200, assignment: await getAssignment(env, id) }
}

export async function completeAssignment(env, id, sessionId, note) {
  const assignment = await getAssignment(env, id)
  if (!assignment) return { ok: false, status: 404, errors: ['assignment not found'] }
  if (assignment.ownerSession && sessionId && assignment.ownerSession !== sessionId) return { ok: false, status: 403, errors: ['assignment belongs to another session'] }
  const at = now()
  await env.FINDINGS_DB.prepare('UPDATE planning_assignments SET status=?, submitted_at=?, updated_at=? WHERE id=?')
    .bind('completed', at, at, id).run()
  if (note) await env.FINDINGS_DB.prepare('INSERT INTO planning_artifacts (id, assignment_id, parent_id, kind, author_session, title, body_md, structured, status, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)')
    .bind(newId('art'), id, null, 'research', sessionId ?? 'system', 'Completion note', String(note), JSON.stringify({ note: true }), 'submitted', at, at).run()
  return { ok: true, status: 200, assignment: await getAssignment(env, id) }
}

export async function submitArtifact(env, input = {}) {
  if (!KINDS.includes(input.kind)) return { ok: false, status: 400, errors: ['kind must be research|plan|review'] }
  if (typeof input.assignmentId !== 'string') return { ok: false, status: 400, errors: ['assignmentId required'] }
  const assignment = await getAssignment(env, input.assignmentId)
  if (!assignment) return { ok: false, status: 404, errors: ['assignment not found'] }
  if (input.authorSession && assignment.ownerSession && input.authorSession !== assignment.ownerSession) return { ok: false, status: 403, errors: ['authorSession does not own this assignment'] }
  if (typeof input.title !== 'string' || !input.title.trim()) return { ok: false, status: 400, errors: ['title required'] }
  if (typeof input.bodyMd !== 'string' || !input.bodyMd.trim()) return { ok: false, status: 400, errors: ['bodyMd required'] }
  if (input.structured !== undefined && (typeof input.structured !== 'object' || Array.isArray(input.structured))) return { ok: false, status: 400, errors: ['structured must be an object'] }
  let parent = null
  if (input.parentId) {
    parent = await first(env, 'SELECT * FROM planning_artifacts WHERE id=?', input.parentId)
    if (!parent) return { ok: false, status: 400, errors: ['parentId not found'] }
    if (input.kind === 'review' && parent.kind !== 'plan') return { ok: false, status: 400, errors: ['review must reference a plan parent'] }
  }
  if (input.kind === 'review' && !parent) return { ok: false, status: 400, errors: ['review requires parentId (plan)'] }
  const expectedDigest = input.kind === 'review' && parent ? await planSubjectDigest(parent) : null
  const review = validateReviewArtifact(input, parent, expectedDigest)
  if (!review.ok) return { ok: false, status: 400, errors: review.errors }
  const dispositions = input.kind === 'review' ? input.structured?.disposition : undefined
  const dispositionCheck = validateDispositions(dispositions)
  if (!dispositionCheck.ok) return { ok: false, status: 400, errors: dispositionCheck.errors }
  if (input.kind === 'lead_log') {
    const s = input.structured
    if (!s || typeof s !== 'object') return { ok: false, status: 400, errors: ['lead_log requires structured status'] }
  }
  if (input.kind === 'handoff_review') {
    const s = input.structured
    if (!s || typeof s !== 'object') return { ok: false, status: 400, errors: ['handoff_review requires structured feedback'] }
    for (const key of ['understood', 'ambiguities', 'missingResources', 'questions', 'ready']) {
      if (s[key] === undefined) return { ok: false, status: 400, errors: [`handoff_review.structured.${key} is required`] }
    }
  }
  const id = newId('art'); const at = now()
  await env.FINDINGS_DB.prepare('INSERT INTO planning_artifacts (id, assignment_id, parent_id, kind, author_session, title, body_md, structured, status, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)')
    .bind(id, input.assignmentId, parent?.id ?? null, input.kind, input.authorSession ?? 'unknown', input.title.trim(), input.bodyMd, JSON.stringify(input.structured ?? {}), input.status ?? 'submitted', at, at).run()
  if (Array.isArray(dispositions) && dispositions.length > 0) {
    await env.FINDINGS_DB.batch(dispositionStatements(env, id, dispositions, at))
  }
  return { ok: true, status: 201, artifact: await getArtifact(env, id) }
}

// A verdict in prose is void; a decision without a subject digest is void, and
// the reviewer must not be the plan's author. Review artifacts carry a sha256
// subjectDigest bound to the plan they judge; the authorSession must differ from
// the plan artifact's author_session.
export function validateReviewArtifact(input = {}, parent = null, expectedDigest = null) {
  if (input.kind !== 'review') return { ok: true, errors: [] }
  const errors = []
  if (!parent || parent.kind !== 'plan') errors.push('review must reference a plan parent')
  const author = typeof input.authorSession === 'string' ? input.authorSession.trim() : ''
  if (!author) errors.push('review requires authorSession')
  const planAuthor = parent ? (parent.author_session ?? parent.authorSession ?? '') : ''
  if (author && planAuthor && author === planAuthor) errors.push('reviewer must not be the plan author')
  const structured = input.structured
  const digest = structured && typeof structured.subjectDigest === 'string' ? structured.subjectDigest.trim() : ''
  if (!digest) errors.push('review requires structured.subjectDigest')
  else if (!/^[a-f0-9]{64}$/.test(digest)) errors.push('review.structured.subjectDigest must be a 64-character sha256 hex digest')
  else if (expectedDigest && digest !== expectedDigest) errors.push('review.structured.subjectDigest does not match the plan digest')
  else if (parent && !expectedDigest) errors.push('plan digest unavailable for the review subject')
  return { ok: errors.length === 0, errors }
}

// A review's structured.disposition is an optional array of queryable disposition
// records. Each entry names a capability and a 5-value disposition and references the
// requirement it judges plus optional source/evidence/acceptance references. Missing or
// unknown disposition values and a missing capability fail closed; a missing
// disposition array (or an empty one) is valid, so existing subjectDigest-only reviews
// are unaffected.
export function validateDispositions(dispositions) {
  if (dispositions === undefined || dispositions === null) return { ok: true, errors: [] }
  if (!Array.isArray(dispositions)) return { ok: false, errors: ['structured.disposition must be an array'] }
  const errors = []
  dispositions.forEach((d, i) => {
    if (!d || typeof d !== 'object' || Array.isArray(d)) { errors.push(`disposition[${i}] must be an object`); return }
    if (typeof d.capability !== 'string' || !d.capability.trim()) errors.push(`disposition[${i}].capability is required`)
    if (!DISPOSITIONS.includes(d.disposition)) errors.push(`disposition[${i}].disposition must be one of ${DISPOSITIONS.join('|')}`)
    if (typeof d.requirement !== 'string' || !d.requirement.trim()) errors.push(`disposition[${i}].requirement is required`)
  })
  return { ok: errors.length === 0, errors }
}

function dispositionStatements(env, reviewArtifactId, dispositions, at) {
  return dispositions.map((d) => env.FINDINGS_DB.prepare(
    'INSERT INTO planning_disposition (id, review_artifact_id, capability, disposition, requirement, source_ref, evidence_ref, acceptance_criteria, created_at) VALUES (?,?,?,?,?,?,?,?,?)',
  ).bind(
    newId('pd'), reviewArtifactId, d.capability.trim(), d.disposition, d.requirement.trim(),
    d.source !== undefined && d.source !== null ? String(d.source).trim() : null,
    d.evidence !== undefined && d.evidence !== null ? String(d.evidence).trim() : null,
    d.acceptanceCriteria !== undefined && d.acceptanceCriteria !== null ? String(d.acceptanceCriteria).trim() : null,
    at,
  ))
}

export async function listDispositions(env, { reviewArtifactId, capability, disposition } = {}) {
  const where = []; const params = []
  if (reviewArtifactId) { where.push('review_artifact_id=?'); params.push(reviewArtifactId) }
  if (capability) { where.push('capability=?'); params.push(capability) }
  if (disposition) { where.push('disposition=?'); params.push(disposition) }
  const rows = await all(env, `SELECT * FROM planning_disposition ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY created_at`, ...params)
  return rows.map(dispositionRow)
}

export async function updateAssignment(env, id, patch = {}) {
  const existing = await getAssignment(env, id)
  if (!existing) return { ok: false, status: 404, errors: ['assignment not found'] }
  const merged = { ...existing, ...patch }
  if (patch.status && !ASSIGNMENT_STATUS.includes(patch.status)) return { ok: false, status: 400, errors: ['status invalid'] }
  if (patch.dependsOn && !Array.isArray(patch.dependsOn)) return { ok: false, status: 400, errors: ['dependsOn must be an array'] }
  const at = now()
  await env.FINDINGS_DB.prepare('UPDATE planning_assignments SET title=?, brief=?, goal=?, tasks=?, acceptance=?, fallback=?, inputs=?, owner_session=?, status=?, depends_on=?, role_id=?, role_version=?, updated_at=? WHERE id=?')
    .bind(merged.title, merged.brief, merged.goal ?? null, JSON.stringify(merged.tasks ?? []), merged.acceptance ?? null, merged.fallback ?? null, JSON.stringify(merged.inputs ?? []), merged.ownerSession ?? null, merged.status, JSON.stringify(merged.dependsOn ?? []), merged.roleId ?? null, merged.roleVersion ?? null, at, id).run()
  return { ok: true, status: 200, assignment: await getAssignment(env, id) }
}

export async function getArtifact(env, id) {
  const row = await first(env, 'SELECT * FROM planning_artifacts WHERE id=?', id)
  const artifact = artifactRow(row)
  if (artifact && artifact.kind === 'plan') artifact.subjectDigest = await planSubjectDigest(row)
  return artifact
}

export async function listArtifacts(env, { assignmentId, kind, parentId, authorSession } = {}) {
  const where = []; const params = []
  if (assignmentId) { where.push('assignment_id=?'); params.push(assignmentId) }
  if (kind) { where.push('kind=?'); params.push(kind) }
  if (parentId) { where.push('parent_id=?'); params.push(parentId) }
  if (authorSession) { where.push('author_session=?'); params.push(authorSession) }
  const rows = await all(env, `SELECT * FROM planning_artifacts ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY created_at`, ...params)
  return Promise.all(rows.map(async row => {
    const artifact = artifactRow(row)
    if (artifact.kind === 'plan') artifact.subjectDigest = await planSubjectDigest(row)
    return artifact
  }))
}

export const PLANNING_TOOLS = [
  { name: 'planning_assignment_list', description: 'List planning assignments by owner session, role or status.', inputSchema: { type: 'object', properties: { ownerSession: { type: 'string' }, role: { type: 'string', enum: ROLES }, status: { type: 'string', enum: ASSIGNMENT_STATUS } } } },
  { name: 'planning_assignment_get', description: 'Read one assignment (brief, inputs, dependencies, status).', inputSchema: { type: 'object', required: ['id'], properties: { id: { type: 'string' } } } },
  { name: 'planning_assignment_claim', description: 'Claim an assignment for a session; refuses if a dependency is not complete.', inputSchema: { type: 'object', required: ['id'], properties: { id: { type: 'string' }, sessionId: { type: 'string' } } } },
  { name: 'planning_assignment_complete', description: 'Mark an assignment complete with an optional note.', inputSchema: { type: 'object', required: ['id'], properties: { id: { type: 'string' }, sessionId: { type: 'string' }, note: { type: 'string' } } } },
  { name: 'planning_artifact_submit', description: 'Submit a handoff_review, research, plan, review or lead_log artifact (structured JSON + markdown). review requires a plan parent; handoff_review requires understood/ambiguities/missingResources/questions/ready.', inputSchema: { type: 'object', required: ['kind', 'assignmentId', 'title', 'bodyMd'], properties: { kind: { type: 'string', enum: KINDS }, assignmentId: { type: 'string' }, parentId: { type: 'string' }, authorSession: { type: 'string' }, title: { type: 'string' }, bodyMd: { type: 'string' }, structured: { type: 'object' }, status: { type: 'string', enum: ARTIFACT_STATUS } } } },
  { name: 'planning_artifact_list', description: 'Read artifacts by assignment, kind, parent or author.', inputSchema: { type: 'object', properties: { assignmentId: { type: 'string' }, kind: { type: 'string', enum: KINDS }, parentId: { type: 'string' }, authorSession: { type: 'string' } } } },
  { name: 'planning_artifact_get', description: 'Read one artifact with structured data and markdown body.', inputSchema: { type: 'object', required: ['id'], properties: { id: { type: 'string' } } } },
  { name: 'planning_disposition_list', description: 'List queryable review dispositions by review artifact, capability or disposition.', inputSchema: { type: 'object', properties: { reviewArtifactId: { type: 'string' }, capability: { type: 'string' }, disposition: { type: 'string', enum: DISPOSITIONS } } } },
  { name: 'planning_assignment_update', description: 'Host-only: correct an assignment title, brief, inputs, owner, status or dependencies after Lap 0 feedback.', inputSchema: { type: 'object', required: ['id'], properties: { id: { type: 'string' }, title: { type: 'string' }, brief: { type: 'string' }, inputs: { type: 'array', items: { type: 'string' } }, ownerSession: { type: 'string' }, status: { type: 'string', enum: ASSIGNMENT_STATUS }, dependsOn: { type: 'array', items: { type: 'string' } } } } },
  { name: 'planning_assignment_create', description: 'Host-only: create a DB-backed assignment for lead/researcher/planner/reviewer, linked to a role with values. Lead requires goal and tasks.', inputSchema: { type: 'object', required: ['role', 'title', 'brief'], properties: { id: { type: 'string' }, role: { type: 'string', enum: ROLES }, roleId: { type: 'string' }, roleVersion: { type: 'string' }, title: { type: 'string' }, brief: { type: 'string' }, goal: { type: 'string' }, tasks: { type: 'array', items: { type: 'string' } }, acceptance: { type: 'string' }, fallback: { type: 'string' }, inputs: { type: 'array', items: { type: 'string' } }, ownerSession: { type: 'string' }, dependsOn: { type: 'array', items: { type: 'string' } } } } },
]

export async function handlePlanningTool(env, name, args = {}, { hostAuthorized = false } = {}) {
  switch (name) {
    case 'planning_assignment_list': return { ok: true, status: 200, assignments: await listAssignments(env, args) }
    case 'planning_assignment_get': {
      const assignment = await getAssignment(env, args.id)
      return assignment ? { ok: true, status: 200, assignment } : { ok: false, status: 404, errors: ['assignment not found'] }
    }
    case 'planning_assignment_claim': return claimAssignment(env, args.id, args.sessionId)
    case 'planning_assignment_complete': return completeAssignment(env, args.id, args.sessionId, args.note)
    case 'planning_artifact_submit': return submitArtifact(env, args)
    case 'planning_artifact_list': return { ok: true, status: 200, artifacts: await listArtifacts(env, args) }
    case 'planning_artifact_get': {
      const artifact = await getArtifact(env, args.id)
      return artifact ? { ok: true, status: 200, artifact } : { ok: false, status: 404, errors: ['artifact not found'] }
    }
    case 'planning_disposition_list': return { ok: true, status: 200, dispositions: await listDispositions(env, args) }
    case 'planning_assignment_update':
      if (!hostAuthorized) return { ok: false, status: 403, errors: ['assignment update is Host-only'] }
      return updateAssignment(env, args.id, args)
    case 'planning_assignment_create':
      if (!hostAuthorized) return { ok: false, status: 403, errors: ['assignment creation is Host-only'] }
      return createAssignment(env, args)
    default: return null
  }
}

export async function handlePlanningApi(request, env, url, { hostAuthorized = false } = {}) {
  const path = url.pathname.replace(/\/+$/, '') || '/'
  const body = ['POST', 'PATCH'].includes(request.method) && path.startsWith('/api/planning/') ? await request.json().catch(() => ({})) : {}
  if (path === '/api/planning/assignments' && request.method === 'GET') return { status: 200, body: { assignments: await listAssignments(env, { ownerSession: url.searchParams.get('ownerSession') ?? undefined, role: url.searchParams.get('role') ?? undefined, status: url.searchParams.get('status') ?? undefined }) } }
  if (path === '/api/planning/assignments' && request.method === 'POST') {
    if (!hostAuthorized) return { status: 403, body: { error: 'Host-only', hint: 'x-host-token required' } }
    const result = await createAssignment(env, body)
    return { status: result.status, body: result.ok ? result.assignment : { errors: result.errors } }
  }
  const assignmentMatch = path.match(/^\/api\/planning\/assignments\/([^/]+)(\/claim|\/complete)?$/)
  if (assignmentMatch) {
    const id = decodeURIComponent(assignmentMatch[1]); const sub = assignmentMatch[2]
    if (!sub && request.method === 'GET') {
      const assignment = await getAssignment(env, id)
      return assignment ? { status: 200, body: assignment } : { status: 404, body: { error: 'not found' } }
    }
    if (sub === '/claim' && request.method === 'POST') {
      const result = await claimAssignment(env, id, body.sessionId)
      return { status: result.status, body: result.ok ? result.assignment : { errors: result.errors } }
    }
    if (sub === '/complete' && request.method === 'POST') {
      const result = await completeAssignment(env, id, body.sessionId, body.note)
      return { status: result.status, body: result.ok ? result.assignment : { errors: result.errors } }
    }
    if (!sub && request.method === 'PATCH') {
      if (!hostAuthorized) return { status: 403, body: { error: 'Host-only', hint: 'x-host-token required' } }
      const result = await updateAssignment(env, id, body)
      return { status: result.status, body: result.ok ? result.assignment : { errors: result.errors } }
    }
  }
  if (path === '/api/planning/artifacts' && request.method === 'GET') return { status: 200, body: { artifacts: await listArtifacts(env, { assignmentId: url.searchParams.get('assignmentId') ?? undefined, kind: url.searchParams.get('kind') ?? undefined, parentId: url.searchParams.get('parentId') ?? undefined, authorSession: url.searchParams.get('authorSession') ?? undefined }) } }
  if (path === '/api/planning/artifacts' && request.method === 'POST') {
    const result = await submitArtifact(env, body)
    return { status: result.status, body: result.ok ? result.artifact : { errors: result.errors } }
  }
  const artifactMatch = path.match(/^\/api\/planning\/artifacts\/([^/]+)$/)
  if (artifactMatch && request.method === 'GET') {
    const artifact = await getArtifact(env, decodeURIComponent(artifactMatch[1]))
    return artifact ? { status: 200, body: artifact } : { status: 404, body: { error: 'not found' } }
  }
  if (path === '/api/planning/dispositions' && request.method === 'GET') return { status: 200, body: { dispositions: await listDispositions(env, { reviewArtifactId: url.searchParams.get('reviewArtifactId') ?? undefined, capability: url.searchParams.get('capability') ?? undefined, disposition: url.searchParams.get('disposition') ?? undefined }) } }
  return null
}
