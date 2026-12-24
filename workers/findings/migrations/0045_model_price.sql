-- 0045_model_price.sql
-- Target: race-team-findings (fdfa0143-9dff-4868-b8aa-b65d7da51023)
-- Ledger: 44 -> 45
--
-- Why: usage_event is append-only (0042's triggers), so price cannot be backfilled
-- into events. The price list was a board_automation_config blob
-- (usage_model_prices) keyed by model or provider/model and applied to every event
-- regardless of date; five model families had no price and deepseek-flash was the
-- only priced model.
--
-- 0045 creates model_price, keyed by (provider, model, effective_from). The usage
-- reads (GET /api/pm/usage and the bootstrap per-project summaries) join the latest
-- effective_from <= usage_event.occurred_at at read time. A rate change is a new row
-- with a new effective_from; history re-prices without touching usage_event. No row
-- (or none effective at occurred_at) leaves the event unpriced — cost null, never
-- zero-filled; the panel keeps refusing a partial number until every event is priced.
--
-- Seed: the existing DeepSeek V4.1 Flash list price from usage_pricing_note
-- (asOf 2026-12-07, https://api-docs.deepseek.com/quick_start/pricing/): input 0.30,
-- output 1.20, cache read 0.006, cache write 0.30 USD per 1M tokens; peak rates,
-- off-peak half. effective_from = 2026-11-30T00:00:00.000Z (the first usage_event)
-- because no earlier rate change is recorded; the row covers the 1,138 deepseek-flash
-- events (deepseek-official 171, deepseek-account 967).
--
-- Pending: the five unpriced families (deepseek-v4-pro, mai-code-2, mai-code-2-flash,
-- gpt-5.3-codex, claude-fable-5.1) have no rows here; their 652 events stay unpriced
-- and 0k has no savings number until the rates are added as new rows.
--
-- The legacy board_automation_config.usage_model_prices key is superseded by this
-- table (left in place, unread by the Worker).
--
-- Replay-safe: CREATE TABLE IF NOT EXISTS + INSERT OR IGNORE.

CREATE TABLE IF NOT EXISTS model_price (
  provider TEXT NOT NULL,
  model TEXT NOT NULL,
  effective_from TEXT NOT NULL,
  input_usd_per_million REAL NOT NULL CHECK (input_usd_per_million >= 0),
  output_usd_per_million REAL NOT NULL CHECK (output_usd_per_million >= 0),
  cache_read_usd_per_million REAL NOT NULL CHECK (cache_read_usd_per_million >= 0),
  cache_write_usd_per_million REAL NOT NULL CHECK (cache_write_usd_per_million >= 0),
  source TEXT NOT NULL,
  note TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (provider, model, effective_from)
);

CREATE INDEX IF NOT EXISTS idx_model_price_lookup ON model_price(provider, model, effective_from);

INSERT OR IGNORE INTO model_price (
  provider, model, effective_from,
  input_usd_per_million, output_usd_per_million, cache_read_usd_per_million, cache_write_usd_per_million,
  source, note, created_at, updated_at
) VALUES
(
  'deepseek-official', 'deepseek-flash', '2026-11-30T00:00:00.000Z',
  0.3, 1.2, 0.006, 0.3,
  'https://api-docs.deepseek.com/quick_start/pricing/',
  'DeepSeek V4.1 Flash published list price (peak; off-peak half), asOf 2026-12-07 (usage_pricing_note). effective_from set to the first usage_event because no earlier rate change is recorded.',
  strftime('%Y-%m-%dT%H:%M:%fZ','now'), strftime('%Y-%m-%dT%H:%M:%fZ','now')
),
(
  'deepseek-account', 'deepseek-flash', '2026-11-30T00:00:00.000Z',
  0.3, 1.2, 0.006, 0.3,
  'https://api-docs.deepseek.com/quick_start/pricing/',
  'DeepSeek V4.1 Flash published list price (peak; off-peak half), asOf 2026-12-07 (usage_pricing_note). effective_from set to the first usage_event because no earlier rate change is recorded.',
  strftime('%Y-%m-%dT%H:%M:%fZ','now'), strftime('%Y-%m-%dT%H:%M:%fZ','now')
);

-- Assert after apply:
--   model_price rows = 2 (deepseek-official/deepseek-flash, deepseek-account/deepseek-flash)
--   deepseek-flash events (1,138) price via the join; the five unpriced families (652)
--   stay unpriced; the spend stays unavailable until their rates are added.
