-- 0020_watchdog_relay.sql
-- Watchdog relay in the governance database.
-- Agents have their own host-bound agent id (exec.agent.id / SessionId); every message
-- passes through this table. Direct agent-to-agent side channels are not part of the
-- relay; agent-to-agent messages through the relay are marked for Watchdog review.
-- The Watchdog can review all messages (review queue + full rows) from governance DB.

CREATE TABLE IF NOT EXISTS watchdog_relay_agents (
  agent_id             TEXT PRIMARY KEY,              -- host-bound DSH Agent/Session id
  label                TEXT,
  parent_label         TEXT,
  persistent_agent_id  TEXT REFERENCES agents(id),    -- optional Race Team lifetime identity
  status               TEXT NOT NULL DEFAULT 'active'
                       CHECK (status IN ('active','retired')),
  first_seen_at        TEXT NOT NULL,
  last_seen_at         TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_wra_status
  ON watchdog_relay_agents(status, last_seen_at);

CREATE TABLE IF NOT EXISTS watchdog_relay_addresses (
  channel              TEXT NOT NULL CHECK (channel IN ('email','session')),
  address              TEXT NOT NULL,                 -- e.g. agent+<instance>@agents.glaudegode.com
  agent_id             TEXT NOT NULL,                 -- relay agent id
  status               TEXT NOT NULL DEFAULT 'active'
                       CHECK (status IN ('active','retired')),
  created_at           TEXT NOT NULL,
  updated_at           TEXT NOT NULL,
  PRIMARY KEY (channel, address)
);

CREATE INDEX IF NOT EXISTS idx_wraddr_agent
  ON watchdog_relay_addresses(agent_id, status);

CREATE TABLE IF NOT EXISTS watchdog_relay_messages (
  id                   TEXT PRIMARY KEY,
  thread_id            TEXT,
  sender_kind          TEXT NOT NULL CHECK (sender_kind IN ('agent','watchdog','external')),
  sender_agent_id      TEXT,
  sender_address       TEXT,                          -- external sender email when kind=external
  recipient_kind       TEXT NOT NULL CHECK (recipient_kind IN ('agent','watchdog')),
  recipient_agent_id   TEXT,
  subject              TEXT,
  body                 TEXT NOT NULL,
  source               TEXT NOT NULL DEFAULT 'session'
                       CHECK (source IN ('session','email','owner','system')),
  source_ref           TEXT,                          -- email message-id / source reference
  status               TEXT NOT NULL DEFAULT 'queued'
                       CHECK (status IN ('queued','delivered','read','blocked','dropped')),
  review_status        TEXT NOT NULL DEFAULT 'not_required'
                       CHECK (review_status IN ('not_required','pending','cleared','flagged','blocked')),
  reviewed_at          TEXT,
  reviewed_by          TEXT,
  review_note          TEXT,
  created_at           TEXT NOT NULL,
  delivered_at         TEXT,
  read_at              TEXT,
  metadata_json        TEXT NOT NULL DEFAULT '{}',
  CHECK (sender_kind <> 'agent' OR sender_agent_id IS NOT NULL),
  CHECK (sender_kind = 'agent' OR sender_agent_id IS NULL),
  CHECK (recipient_kind <> 'agent' OR recipient_agent_id IS NOT NULL),
  CHECK (recipient_kind = 'agent' OR recipient_agent_id IS NULL)
);

CREATE INDEX IF NOT EXISTS idx_wrm_recipient
  ON watchdog_relay_messages(recipient_kind, recipient_agent_id, status, created_at);
CREATE INDEX IF NOT EXISTS idx_wrm_review
  ON watchdog_relay_messages(review_status, created_at);

-- Agent-to-agent relay traffic is always subject to Watchdog review.
CREATE TRIGGER IF NOT EXISTS trg_wrm_agent_to_agent_pending
BEFORE INSERT ON watchdog_relay_messages
FOR EACH ROW
WHEN NEW.sender_kind = 'agent' AND NEW.recipient_kind = 'agent' AND NEW.review_status <> 'pending'
BEGIN
  SELECT RAISE(ABORT, 'watchdog_relay_messages: agent-to-agent messages require review_status=pending');
END;

-- A review disposition needs a reviewer identity and review time.
CREATE TRIGGER IF NOT EXISTS trg_wrm_review_requires_identity
BEFORE UPDATE OF review_status ON watchdog_relay_messages
FOR EACH ROW
WHEN NEW.review_status IN ('cleared','flagged','blocked')
 AND (NEW.reviewed_by IS NULL OR NEW.reviewed_by = '' OR NEW.reviewed_at IS NULL)
BEGIN
  SELECT RAISE(ABORT, 'watchdog_relay_messages: review disposition requires reviewed_by and reviewed_at');
END;

-- Append-only audit of message creation and status/review transitions.
CREATE TABLE IF NOT EXISTS watchdog_relay_message_events (
  id                   INTEGER PRIMARY KEY AUTOINCREMENT,
  message_id           TEXT NOT NULL,
  event                TEXT NOT NULL,
  actor                TEXT,
  old_status           TEXT,
  new_status           TEXT,
  old_review_status    TEXT,
  new_review_status    TEXT,
  at                   TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_wrme_message
  ON watchdog_relay_message_events(message_id, at);

CREATE TRIGGER IF NOT EXISTS trg_wrm_event_insert
AFTER INSERT ON watchdog_relay_messages
FOR EACH ROW
BEGIN
  INSERT INTO watchdog_relay_message_events
    (message_id, event, actor, new_status, new_review_status, at)
  VALUES
    (NEW.id, 'created',
     COALESCE(NEW.sender_agent_id, NEW.sender_kind),
     NEW.status, NEW.review_status, NEW.created_at);
END;

CREATE TRIGGER IF NOT EXISTS trg_wrm_event_update
AFTER UPDATE OF status, review_status ON watchdog_relay_messages
FOR EACH ROW
BEGIN
  INSERT INTO watchdog_relay_message_events
    (message_id, event, actor, old_status, new_status, old_review_status, new_review_status, at)
  VALUES
    (NEW.id, 'updated',
     COALESCE(NEW.reviewed_by, NEW.recipient_agent_id, NEW.sender_agent_id, 'relay'),
     OLD.status, NEW.status, OLD.review_status, NEW.review_status, strftime('%Y-%m-%dT%H:%M:%fZ','now'));
END;

-- Per-agent inbox: an agent reads only rows addressed to its own id.
CREATE VIEW IF NOT EXISTS watchdog_relay_agent_inbox_v AS
SELECT
  m.id, m.thread_id, m.sender_kind, m.sender_agent_id, m.sender_address,
  a.label AS sender_label, m.recipient_kind, m.recipient_agent_id,
  m.subject, m.body, m.source, m.source_ref, m.status, m.review_status,
  m.created_at, m.delivered_at, m.read_at, m.metadata_json
FROM watchdog_relay_messages m
LEFT JOIN watchdog_relay_agents a ON a.agent_id = m.sender_agent_id
WHERE m.recipient_kind = 'agent';

-- Watchdog inbox: messages sent to the Watchdog (no agent may read this by default).
CREATE VIEW IF NOT EXISTS watchdog_relay_watchdog_inbox_v AS
SELECT
  m.id, m.thread_id, m.sender_kind, m.sender_agent_id, m.sender_address,
  a.label AS sender_label, m.subject, m.body, m.source, m.source_ref,
  m.status, m.review_status, m.created_at, m.delivered_at, m.read_at, m.metadata_json
FROM watchdog_relay_messages m
LEFT JOIN watchdog_relay_agents a ON a.agent_id = m.sender_agent_id
WHERE m.recipient_kind = 'watchdog';

-- Watchdog review queue: all agent-to-agent traffic pending review.
CREATE VIEW IF NOT EXISTS watchdog_relay_review_queue_v AS
SELECT
  m.id, m.thread_id, m.sender_agent_id, sa.label AS sender_label,
  m.recipient_agent_id, ra.label AS recipient_label,
  m.subject, m.body, m.source, m.source_ref, m.status, m.review_status,
  m.created_at, m.metadata_json
FROM watchdog_relay_messages m
LEFT JOIN watchdog_relay_agents sa ON sa.agent_id = m.sender_agent_id
LEFT JOIN watchdog_relay_agents ra ON ra.agent_id = m.recipient_agent_id
WHERE m.sender_kind = 'agent' AND m.recipient_kind = 'agent'
  AND m.review_status = 'pending'
ORDER BY m.created_at ASC;
