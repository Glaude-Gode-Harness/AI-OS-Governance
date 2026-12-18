-- 0030_watchdog_relay_poll_index.sql
-- The relay poll selects queued agent messages ordered by created_at:
--   WHERE status = 'queued' AND recipient_kind = 'agent' ORDER BY created_at LIMIT 50
-- idx_wrm_recipient starts with recipient_kind and cannot satisfy this poll without
-- reading all agent rows. This index is poll-shaped; idx_wrm_recipient is left intact.
CREATE INDEX IF NOT EXISTS idx_wrm_poll
  ON watchdog_relay_messages(status, recipient_kind, created_at);
