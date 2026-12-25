-- 0049_container_invocation.sql
--
-- OWNER-APPROVED 2026-12-24 (the container_invocation table / migration 0049
-- was approved by the owner). NOT YET APPLIED: this file is not applied to any
-- D1 database by this branch. Apply it only through the owner/Host migration
-- route; do not run `wrangler d1 migrations apply --remote` (or deploy the
-- Worker) from an agent session. The SQL below is unchanged from the reviewed
-- proposal; only this approval header was updated.
--
-- Why this table exists: `container_invoke` needs a per-call idempotency key
-- (callId), a canonical input digest and a receipt reference. The existing
-- `receipt_reference` table is the approval-routing execution receipt and has
-- foreign keys to approval_plan tables; reusing it with a synthetic envelope
-- would mix container-call rows into approval readback. This narrowly scoped
-- table is the owner option (c) in the readiness note, not a generic receipt
-- store and not a lap/gate store: no gate verdict or claim truth is written
-- here.
--
-- Numbering note: the task/readiness note referred to `0040_container_invocation.sql`.
-- Migration 0040 is already taken by `0040_registry.sql` and the applied chain
-- runs through `0048_model_price_mai_code_2_variant.sql`, so this file uses the
-- next free number (0049) to avoid a duplicate/out-of-order migration prefix.
-- Rename only together with an owner-approved migration plan.
--
-- Scope of a row: one completed, validated container invocation (success only).
-- Upstream failures / invalid model output are NOT recorded, so a caller can
-- retry the same callId after a transient failure. A same-callId replay with the
-- same input_digest returns `result_json`; a different digest is refused with
-- `idempotency_conflict` before any upstream call.
--
-- `receiptRef` returned by the tool is `container_invocation:<call_id>`; it
-- names this row, not an existing `receipt_reference` row (owner-approved).

CREATE TABLE IF NOT EXISTS container_invocation (
  call_id         TEXT PRIMARY KEY,
  runbook_id      TEXT NOT NULL,
  runbook_version TEXT NOT NULL,
  step_key        TEXT NOT NULL,
  payload_id      TEXT NOT NULL,
  input_digest    TEXT NOT NULL CHECK (length(input_digest) = 64),
  endpoint_key    TEXT NOT NULL,
  output_schema   TEXT NOT NULL,
  upstream_status INTEGER NOT NULL,
  latency_ms      INTEGER NOT NULL CHECK (latency_ms >= 0),
  result_json     TEXT NOT NULL CHECK (json_valid(result_json)),
  receipt_json    TEXT NOT NULL CHECK (json_valid(receipt_json)),
  created_at      TEXT NOT NULL,
  updated_at      TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_container_invocation_step
  ON container_invocation(runbook_id, step_key, created_at);
CREATE INDEX IF NOT EXISTS idx_container_invocation_payload
  ON container_invocation(payload_id, created_at);
