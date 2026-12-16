# Race Team findings service

A Cloudflare Worker + D1 database for structured research findings. It exposes:

- REST: add / list / get / update / delete / classify / stats / import.
- MCP (stateless streamable HTTP): `add_finding`, `list_findings`, `get_finding`,
  `update_finding`, `delete_finding`, `classify_finding`, `finding_stats`,
  `import_findings`, `list_domains`.
- Auth: `Authorization: Bearer <FINDINGS_TOKEN>`.

## BI ingestion (`bi.ingest` / `sync_templates`)

Host-authorised BI W7 ingestion endpoints (BI-SCHEMA-DESIGN.md §4), added with the
`BI_DB` binding to `platform-economics-bi` (`fe7ea3c5-6723-4be8-892a-3842ba508422`):

- `POST /api/bi/ingest` — body `{requestId, idempotencyKey, envelope}` where `envelope` is
  the W7 research envelope (`schema: bi-ingestion-envelope@1`, `envelopeType: ingest`,
  9 sourceDocuments / 177 passages / 177 evidence / 177 claims / 830 nodes / 830
  nodeVersions / 1383 edges / 1383 edgeVersions / 4 verticals / 79 verticalExamples /
  20 rules / 66 ruleSources / 2 ruleOwnerRefs in the verified staging fixture sha256
  `3c699525…`).
- `POST /api/bi/sync-templates` — body `{requestId, idempotencyKey, envelope}` where
  `envelope` is the template-sync envelope (`envelopeType: sync_templates`, exactly 41
  templateLinks / 543 templateKgAttachments plus 303 non-overlapping nodes and 452
  edges; staging fixture sha256 `1c823026…`).

Both require **both** the findings bearer (`Authorization: Bearer $FINDINGS_TOKEN`) and
the Host token (`x-host-token: $HOST_TOKEN`); an agent token alone gets 403. The Host
Watchdog runner calls them through `@local/dsh-watchdog-admin` `bi.ingest` /
`sync_templates` provider operations after owner approval; no agent mutation tool or
direct D1 access exists.

Validation is fail-closed before any write: schema/envelope type, unique ids, counts
match arrays, quote/sha256 hashes, source/passage references, graph endpoints, scope and
status enums, evidence statuses (envelope `unverified`/`partial` map to `observed`,
`proposal` to `inferred`; **no `verified` graph versions are accepted**), edge evidence
or explicit `change_reason` justification, ≤20 rules, rule sources, and — for template
sync — exactly 41 `race_team_findings.appbuilder_templates` rows with matching
`package_json_hash`/`source_hash`, no node overlap with the existing BI graph, and all
edge/attachment node references resolving. Validation failures return 422 with the
whole batch rejected.

Idempotency: `ingestion_runs.id` (= envelope `ingestionRun.id`) + `ingestionRun.digest`;
a completed run with the same digest returns `idempotentReplay: true`, a different digest
is a 409 conflict. Writes run in dependency order with `INSERT OR IGNORE` on stable IDs
and append-safe version rows, chunked through D1 `batch()`; `ingestion_runs` is marked
`completed` only after every chunk succeeds (`started` → `completed`/`failed`), so an
interrupted run is retried rather than trusted. Template sync also writes
`template_sync_runs` (`row_count: 41`, `snapshot_digest`) and a failed row on mismatch.

Normalisations recorded in the run notes/receipt: `source_documents.access_status`
(`readable-local` → `open`, partial-paywalled → `blocked`; original kept in
`access_note`), evidence_status mapping above, rule status `candidate_unverified` →
`draft` (rule node versions keep the original evidence status), vertical examples
`status: active` with original `evidence_status`/note in `example_json`, and a
placeholder `owner_statement` source row for `rule_sources` owner-directive references
(`source:owner-directive`) that are not in the extracted source documents.

**Deploy note:** the `BI_DB` binding and these endpoints are additive Worker code; a
Worker deploy that activates them is an owner-approved Host request and was not applied
by this change. Without `BI_DB` the endpoints return 503.

## Data model

Every finding is one documented rule/value with: `title`, `rule` (claim),
`whyItMatters` (importance), `exampleDifference` (how it changes output/quality/
speed/transparency/control), `productDomain`, `valueCategories`, `evidence[]`
(source type, URL, exact quote, location), `recommendation{action,what,why}`,
`impact` 1–5, `effort`, `confidence`, `sourceMaturity`, `risks`, `relatedFindings`,
`status`. Evidence is stored separately and returned with `get`.

## Deploy

```sh
# from cloudflare/findings
npx wrangler d1 migrations apply race-team-findings --remote
printf '%s' "$FINDINGS_TOKEN" | npx wrangler secret put FINDINGS_TOKEN
npx wrangler deploy
```

The D1 binding is `FINDINGS_DB`; the database name is `race-team-findings`.
Never store live credentials in this repository. The host reads
`~/.config/race-team/findings.env` (outside the repo) and the DSH credential store;
a git-ignored `.dev.vars` may be created only for local `wrangler dev`.

## REST examples

```sh
TOKEN=...; BASE=https://<worker-url>
curl -s -H "Authorization: Bearer $TOKEN" "$BASE/api/findings?domain=automations&value=leverage"
curl -s -X POST -H "Authorization: Bearer $TOKEN" -H 'content-type: application/json' \
  -d @seed/finding.json "$BASE/api/findings"
curl -s -X POST -H "Authorization: Bearer $TOKEN" -H 'content-type: application/json' \
  -d '{"findings":[...]}' "$BASE/api/import"
curl -s -X DELETE -H "Authorization: Bearer $TOKEN" "$BASE/api/findings/<id>"
```

## MCP client config

```json
{
  "mcpServers": {
    "race-team-findings": {
      "type": "http",
      "url": "https://<worker-url>/mcp",
      "headers": { "Authorization": "Bearer <FINDINGS_TOKEN>" }
    }
  }
}
```

The MCP endpoint accepts JSON-RPC over `POST /mcp` (`initialize`, `tools/list`,
`tools/call`). Health is unauthenticated at `/health`.
