-- 0029_board_automation_activation.sql
-- P2 activation only (P2-owned; apply AFTER P3 0028 via a host/Watchdog receipt,
-- and only after the P2 live gate). Enables the Host board automation for the
-- pilot project only (D6); D2 WIP 5/25 stays scoped to the pilot project
-- (board-plan-p2-wip-scope-20261216) and D3 timing defaults are unchanged.
-- 0027 remains the schema migration; this file changes config data only.

INSERT INTO board_automation_config (key, value_json, updated_at)
VALUES ('enabled', '1', strftime('%Y-%m-%dT%H:%M:%fZ','now'))
ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at;

INSERT INTO board_automation_config (key, value_json, updated_at)
VALUES ('pilot_project_id', '"proj-race-team"', strftime('%Y-%m-%dT%H:%M:%fZ','now'))
ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at;
