/**
 * Owner-acceptance contract shared by the PM API (early gate) and the board API
 * (authoritative transition boundary).
 *
 * Acceptance subject = the task's FROZEN evidence set:
 *   sha256 hex over canonical JSON
 *     ['race-team-acceptance@1', taskId, [[evidenceId, kind, path, digest], ...]]
 *   with the task's evidence rows ordered by id.
 *
 * The evidence set is frozen before the owner decision: the task-scope approval_request
 * carries this digest as subject_digest and the owner decision binds to it. A done
 * request must not add evidence after the digest check (a done request that would add
 * evidence is refused with `done_evidence_frozen`), and every transition to `done` is
 * validated against this frozen set at the board command boundary, not only in pm-api
 * (owner-acceptance frozen evidence, finding rf_348d3939e1c545eebabac3ed).
 */

async function sha256Hex(text) {
  const bytes = new TextEncoder().encode(text)
  const hash = await crypto.subtle.digest('SHA-256', bytes)
  return [...new Uint8Array(hash)].map((b) => b.toString(16).padStart(2, '0')).join('')
}

/** True for a 64-character lowercase sha256 hex digest. */
export function isHex64(value) {
  return typeof value === 'string' && /^[a-f0-9]{64}$/.test(value)
}

/**
 * Acceptance-subject digest over the task's full (frozen) evidence set, or null when
 * the task has no evidence. Rows are ordered by id so the digest is deterministic.
 */
export async function acceptanceSubjectDigest(db, taskId) {
  const rows = await db.all('SELECT id, kind, path, digest FROM evidence WHERE task_id = ? ORDER BY id', [taskId])
  if (!Array.isArray(rows) || rows.length === 0) return null
  return sha256Hex(JSON.stringify([
    'race-team-acceptance@1',
    taskId,
    rows.map((row) => [row.id, row.kind, row.path ?? null, row.digest]),
  ]))
}

/**
 * Validate a bound owner-acceptance reference against the D1 decision record and the
 * current (frozen) evidence set.
 * Requires: decision exists, belongs to this task, outcome=approve, owner/human signer,
 * approval_ref present, subject_digest == supplied subjectDigest == the recomputed
 * acceptance-subject digest, and the referenced approval_request is an approved
 * task-scope request for the same task/subject linked to this decision.
 * @returns {Promise<{ok:boolean,status:number,error?:string,detail?:object,decision?:object,acceptanceDigest?:string}>}
 */
export async function validateOwnerDecision(db, taskId, ref) {
  if (!ref || typeof ref !== 'object' || Array.isArray(ref)) {
    return { ok: false, status: 400, error: 'invalid_owner_decision', detail: { required: ['decisionId', 'subjectDigest'] } }
  }
  const decision = await db.first('SELECT * FROM decision WHERE id = ?', [ref.decisionId])
  if (!decision) return { ok: false, status: 403, error: 'owner_decision_not_found', detail: { decisionId: ref.decisionId } }
  if (decision.task_id !== taskId) return { ok: false, status: 403, error: 'owner_decision_task_mismatch', detail: { decisionId: decision.id, decisionTaskId: decision.task_id ?? null } }
  if (decision.outcome !== 'approve') return { ok: false, status: 403, error: 'owner_decision_not_approved', detail: { decisionId: decision.id, outcome: decision.outcome } }
  if (decision.decided_by !== 'rt/owner' || decision.decided_by_kind !== 'human') return { ok: false, status: 403, error: 'owner_decision_not_owner', detail: { decisionId: decision.id, decidedBy: decision.decided_by, decidedByKind: decision.decided_by_kind } }
  if (typeof decision.approval_ref !== 'string' || decision.approval_ref.trim() === '') return { ok: false, status: 403, error: 'owner_decision_unbound', detail: { decisionId: decision.id } }
  if (decision.subject_digest !== ref.subjectDigest) return { ok: false, status: 403, error: 'owner_decision_digest_mismatch', detail: { decisionId: decision.id } }
  const acceptanceDigest = await acceptanceSubjectDigest(db, taskId)
  if (!acceptanceDigest) return { ok: false, status: 409, error: 'owner_decision_subject_missing', detail: { decisionId: decision.id } }
  if (decision.subject_digest !== acceptanceDigest) return { ok: false, status: 403, error: 'owner_decision_subject_mismatch', detail: { decisionId: decision.id } }
  const approval = await db.first('SELECT * FROM approval_request WHERE request_id = ?', [decision.approval_ref])
  if (!approval) return { ok: false, status: 403, error: 'owner_decision_approval_ref_not_found', detail: { decisionId: decision.id, approvalRef: decision.approval_ref } }
  if (approval.task_id !== taskId || approval.scope !== 'task' || approval.subject_digest !== decision.subject_digest || approval.status !== 'approved' || approval.decision_id !== decision.id) {
    return { ok: false, status: 403, error: 'owner_decision_approval_ref_mismatch', detail: { decisionId: decision.id, approvalRef: decision.approval_ref } }
  }
  return { ok: true, decision, acceptanceDigest }
}
