-- 0047_model_price_rates.sql — the owner-supplied rates (owner message 2026-12-24) for the five unpriced families (652 of 1,790 usage_event rows).
-- The join picks the latest effective_from <= occurred_at. Base rows effective_from = 2026-11-30 (the first usage_event, the 0045 convention) so the existing events price; promo/standard switch for mai-code-2 / mai-code-2-flash at 2027-05-17T00:00:00.000Z.
-- Caveats: deepseek-v4-pro rates are the Singapore/Global scope (US is $2.40/$4.80; usage_event carries no routing scope yet). Where the owner gave no separate cache-write rate, cache-write = input; the standard mai cache-read is derived at the 5% promo ratio — owner can correct with a new effective_from row. claude-fable-5.1 cache-write 12.50 is the owner-given rate.
INSERT OR IGNORE INTO model_price (
  provider, model, effective_from,
  input_usd_per_million, output_usd_per_million, cache_read_usd_per_million, cache_write_usd_per_million,
  source, note, created_at, updated_at
) VALUES
('deepseek-account','deepseek-v4-pro','2026-11-30T00:00:00.000Z', 1.65, 3.30, 0.138, 1.65,
 'owner-supplied 2026-12-24','Singapore/Global scope; US is $2.40/$4.80 (no routing-scope column yet); cache-write not supplied — set = input.', strftime('%Y-%m-%dT%H:%M:%fZ','now'), strftime('%Y-%m-%dT%H:%M:%fZ','now')),
('github-copilot-models','mai-code-2','2026-11-30T00:00:00.000Z', 0.50, 2.50, 0.025, 0.50,
 'owner-supplied 2026-12-24','Launch promo through 2027-05-17; standard rate $1.00/$5.00 after; cache-write not supplied — set = input.', strftime('%Y-%m-%dT%H:%M:%fZ','now'), strftime('%Y-%m-%dT%H:%M:%fZ','now')),
('github-copilot-models','mai-code-2','2027-05-17T00:00:00.000Z', 1.00, 5.00, 0.05, 1.00,
 'owner-supplied 2026-12-24','Standard rate after the promo; standard cache-read derived at the 5% promo ratio — owner to confirm.', strftime('%Y-%m-%dT%H:%M:%fZ','now'), strftime('%Y-%m-%dT%H:%M:%fZ','now')),
('github-copilot-models','gpt-5.3-codex','2026-11-30T00:00:00.000Z', 1.75, 14.00, 0.175, 1.75,
 'owner-supplied 2026-12-24','OpenAI official API rate; cache-write not supplied — set = input.', strftime('%Y-%m-%dT%H:%M:%fZ','now'), strftime('%Y-%m-%dT%H:%M:%fZ','now')),
('github-copilot','claude-fable-5.1','2026-11-30T00:00:00.000Z', 10.00, 50.00, 0.25, 12.50,
 'owner-supplied 2026-12-24','Anthropic rate; cache-write 12.50 (separate from input).', strftime('%Y-%m-%dT%H:%M:%fZ','now'), strftime('%Y-%m-%dT%H:%M:%fZ','now')),
('github-copilot-models','mai-code-2-flash','2026-11-30T00:00:00.000Z', 0.05, 0.25, 0.005, 0.05,
 'owner-supplied 2026-12-24','Launch promo through 2027-05-17; standard $0.10/$0.50 after; cache-write not supplied — set = input.', strftime('%Y-%m-%dT%H:%M:%fZ','now'), strftime('%Y-%m-%dT%H:%M:%fZ','now')),
('github-copilot-models','mai-code-2-flash','2027-05-17T00:00:00.000Z', 0.10, 0.50, 0.01, 0.10,
 'owner-supplied 2026-12-24','Standard rate after the promo; standard cache-read derived at the 5% promo ratio — owner to confirm.', strftime('%Y-%m-%dT%H:%M:%fZ','now'), strftime('%Y-%m-%dT%H:%M:%fZ','now'));
