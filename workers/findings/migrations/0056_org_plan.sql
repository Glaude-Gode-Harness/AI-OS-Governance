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
--
-- This revision fixes the two things review found in the first draft. Both are about where a
-- decision lives, so both are structural rather than cosmetic:
--
--   1. `env` is part of the key. Keyed by org alone, a plan row let a test-mode subscription —
--      a $0 checkout against the test endpoint — set the ceiling the live request path reads.
--      Test and live are different Stripe objects with different ids, so they are different
--      rows: `(org_id, env)` is the key, and the entitlement view is read per env. A write in
--      one mode can no longer raise the other's ceiling.
--
--   2. `stripe_status` is stored verbatim and interpreted in exactly one place, the view. The
--      first draft enumerated the statuses in a CHECK and left the handler to branch on them.
--      That keeps Stripe's state machine in two languages, and it fails the webhook at write
--      time on a status Stripe is free to add (`unpaid`, `paused`, `incomplete_expired`) —
--      where degrading to "not entitled" is the honest outcome. Entitlement is a projection of
--      a string Stripe owns; the mapping belongs in `org_entitlement_v`, where it can be read
--      and changed without a migration.
--
-- Not applied by this PR. The file was amended before it reached a database; if 0056 has been
-- applied somewhere, this edit does not reach it and a follow-up migration is required instead.
--
-- Replay-safe: CREATE ... IF NOT EXISTS throughout, and no seed rows.

-- ---------------------------------------------------------------------------
-- 1. org_plan: one row per org per mode.
-- ---------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS org_plan (
  org_id                 TEXT NOT NULL REFERENCES org(org_id),
  env                    TEXT NOT NULL CHECK (env IN ('test', 'live')),
  plan                   TEXT NOT NULL,
  -- Stripe's subscription status, exactly as delivered. Deliberately not a CHECK list: the
  -- values are Stripe's to add, and what each one entitles is decided in org_entitlement_v.
  -- The only thing rejected here is an empty string, which is not a status.
  stripe_status          TEXT NOT NULL CHECK (length(trim(stripe_status)) > 0),
  stripe_customer_id     TEXT UNIQUE,
  stripe_subscription_id TEXT UNIQUE,
  max_seats              INTEGER NOT NULL DEFAULT 1 CHECK (max_seats >= 0),
  current_period_end     TEXT,
  created_at             TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  -- Set by the writer on every change. Not a trigger: an AFTER UPDATE that touches its own table
  -- depends on recursive_triggers being off, which is a footgun for a row that changes rarely.
  updated_at             TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  -- The key, and therefore the uniqueness constraint: one plan row per org per mode.
  PRIMARY KEY (org_id, env)
);

-- stripe_customer_id and stripe_subscription_id are UNIQUE, so SQLite already indexes them for
-- the webhook's "which org, which mode" lookup; a second CREATE INDEX on either column would
-- only duplicate that index.
CREATE INDEX IF NOT EXISTS idx_org_plan_stripe_status ON org_plan (env, stripe_status);

-- ---------------------------------------------------------------------------
-- 2. org_plan_event: the receipt that makes a retried delivery a no-op.
-- ---------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS org_plan_event (
  event_id    TEXT PRIMARY KEY,
  -- Nullable, and not a foreign key, on purpose: a delivery for an org this database does not
  -- know is still recorded, so it is deduped and inspectable instead of dropped and retried
  -- forever.
  org_id      TEXT,
  -- The mode of the endpoint that received the delivery, not `livemode` from the payload. A
  -- secret pointed at the wrong mode then leaves a row that says so, instead of changing the
  -- other mode's plan and looking like a successful delivery.
  env         TEXT NOT NULL CHECK (env IN ('test', 'live')),
  event_type  TEXT NOT NULL,
  received_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);

CREATE INDEX IF NOT EXISTS idx_org_plan_event_org ON org_plan_event (org_id, env, received_at);

-- ---------------------------------------------------------------------------
-- 3. org_entitlement_v: what a plan entitles an org to, per mode.
--
-- One row per org per mode, including orgs with no plan row: those report entitled = 0 rather
-- than no row at all, so the ceiling check reads a row and never has to decide what a missing
-- row means.
--
-- Reads the config the request path actually reads (middleware_config_snapshot, at the current
-- version) rather than middleware_config, which no ceiling check consults. That override is
-- stored per org with no mode dimension (scope is 'org:<org_id>'), so both of an org's rows see
-- the same value. That is a real gap in a mode-scoped ceiling and it lives in the config path,
-- not here: this view reports the override rather than pretending to scope it.
--
-- Entitlement is decided here and nowhere else:
--   active, trialing           -> 1  paid and current, or in trial
--   anything else, no plan row -> 0  includes past_due: a failed card is not a payment, and
--                                    keeping access during dunning is a policy call, not a
--                                    default this migration should quietly take.
--
-- max_seats is what the plan row grants and is NULL when there is no plan row; `entitled` is the
-- decision, not max_seats. seats_used counts every acceptance seat the org has, which is what
-- the first draft counted — whether a revoked seat still holds a slot is a policy question for
-- the enforcement path, and is left as it was rather than changed here.
-- ---------------------------------------------------------------------------

CREATE VIEW IF NOT EXISTS org_entitlement_v AS
SELECT
  o.org_id,
  e.env,
  p.plan,
  p.stripe_status,
  CASE
    WHEN p.stripe_status IN ('active', 'trialing') THEN 1
    ELSE 0
  END AS entitled,
  p.max_seats,
  p.current_period_end,
  (SELECT COUNT(*) FROM acceptance_seat s WHERE s.org_id = o.org_id) AS seats_used,
  (SELECT value FROM middleware_config_snapshot
     WHERE key = 'org.max_containers' AND scope = 'org:' || o.org_id
     ORDER BY version DESC LIMIT 1) AS max_containers_override
FROM org o
CROSS JOIN (SELECT 'test' AS env UNION ALL SELECT 'live' AS env) e
LEFT JOIN org_plan p ON p.org_id = o.org_id AND p.env = e.env;

-- Assert after apply, on a fresh install (one org, org_default):
--   SELECT COUNT(*) FROM org_entitlement_v;                                  -- 2
--   SELECT env, plan, entitled FROM org_entitlement_v ORDER BY env;          -- live|NULL|0, test|NULL|0
-- And after one test-mode subscription lands, the live row must not move:
--   SELECT env, stripe_status, entitled FROM org_entitlement_v
--     WHERE org_id = 'org_default' ORDER BY env;                             -- live|NULL|0, test|active|1
