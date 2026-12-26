-- 0056: org_plan — the record a paid plan actually is.
--
-- Billing had nowhere to store which plan an org is on. `acceptance_seat` has no limit column, so
-- "a paying org gets more seats" had nothing to raise; `middleware_config` can carry a per-org
-- override but only for keys declared scope 'per_org' (`org.max_containers` alone). A Stripe
-- subscription therefore had no durable home, and the webhook that would carry it had nowhere to
-- write.
--
-- Both tables are additive. Neither changes a ceiling on its own. Raising one still goes through
-- the four-statement batch `handleAdminConfigPost` writes: a `middleware_config_version` row, the
-- `middleware_config` rows, a **full** `middleware_config_snapshot` copy, and the audit row.
-- Omitting the snapshot copy reverts the override silently, so a webhook must reuse that path
-- rather than write `middleware_config` directly.
--
-- `org_plan_event` exists for one reason: Stripe retries. Without a unique key on the event id, a
-- retried delivery applies the same upgrade twice. The webhook inserts the event id in the same
-- dbBatch as the plan write, so a replay is a no-op instead of a second config version.

CREATE TABLE IF NOT EXISTS org_plan (
  org_id                 TEXT PRIMARY KEY REFERENCES org(org_id),
  plan                   TEXT NOT NULL,
  status                 TEXT NOT NULL CHECK (status IN ('trialing','active','past_due','canceled','incomplete')),
  stripe_customer_id     TEXT UNIQUE,
  stripe_subscription_id TEXT UNIQUE,
  max_seats              INTEGER NOT NULL DEFAULT 1 CHECK (max_seats >= 0),
  current_period_end     TEXT,
  created_at             TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  -- Set by the writer on every change. Not a trigger: an AFTER UPDATE that touches its own table
  -- depends on recursive_triggers being off, which is a footgun for a row that changes rarely.
  updated_at             TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);

CREATE INDEX IF NOT EXISTS idx_org_plan_customer     ON org_plan(stripe_customer_id);
CREATE INDEX IF NOT EXISTS idx_org_plan_subscription ON org_plan(stripe_subscription_id);
CREATE INDEX IF NOT EXISTS idx_org_plan_status       ON org_plan(status);

CREATE TABLE IF NOT EXISTS org_plan_event (
  event_id    TEXT PRIMARY KEY,
  org_id      TEXT,
  event_type  TEXT NOT NULL,
  received_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);

CREATE INDEX IF NOT EXISTS idx_org_plan_event_org ON org_plan_event(org_id, received_at);

-- What a plan entitles an org to, as one row. Reads the config the request path actually reads
-- (middleware_config_snapshot, at the current version) rather than middleware_config, which no
-- ceiling check consults.
CREATE VIEW IF NOT EXISTS org_entitlement_v AS
SELECT
  o.org_id,
  p.plan,
  p.status,
  p.max_seats,
  p.current_period_end,
  (SELECT COUNT(*) FROM acceptance_seat s WHERE s.org_id = o.org_id) AS seats_used,
  (SELECT value FROM middleware_config_snapshot
     WHERE key = 'org.max_containers' AND scope = 'org:' || o.org_id
     ORDER BY version DESC LIMIT 1) AS max_containers_override
FROM org o
LEFT JOIN org_plan p ON p.org_id = o.org_id;
