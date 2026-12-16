# Race Team findings service

A Cloudflare Worker + D1 database for structured research findings. It exposes:

- REST: add / list / get / update / delete / classify / stats / import.
- MCP (stateless streamable HTTP): `add_finding`, `list_findings`, `get_finding`,
  `update_finding`, `delete_finding`, `classify_finding`, `finding_stats`,
  `import_findings`, `list_domains`.
- Auth: `Authorization: Bearer <FINDINGS_TOKEN>`.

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
