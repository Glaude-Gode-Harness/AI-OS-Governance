# Governance DB Seed Pack 0014

This pack makes Governance DB the authority for:

1. Capability Manifest records
2. Agent Memory config records
3. Design config records

## Files

- Migration: [0014_governance_config_records.sql](../cloudflare/findings/migrations/0014_governance_config_records.sql)
- Seed SQL: [0014-governance-config-records.seed.sql](./seeds/0014-governance-config-records.seed.sql)
- Seed JSON projection: [0014-governance-config-records.seed.json](./seeds/0014-governance-config-records.seed.json)

## Apply sequence (host-attended)

1. Apply migration 0014.
2. Apply seed SQL.
3. Run verification query:

```sql
SELECT record_family, scope, key_1, key_2, status, updated_at
FROM governance_config_authority_v
ORDER BY record_family, scope, key_1;
```

## Expected verification outcome

- record_family includes exactly:
  - `capability_manifest`
  - `agent_memory_config`
  - `design_config`
- Returned rows are `status='active'` for seeded records.

## Known limitation

This pack creates schema and initial baseline rows only. MCP read/write endpoints for these new tables still need implementation and parity verification.

## Gate note

If DB and file projection differ, DB is authoritative and drift must be reported.
