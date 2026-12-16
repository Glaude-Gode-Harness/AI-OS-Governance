-- BI read principal seed for the W7 read API (BI-SCHEMA-DESIGN.md §3).
-- Applied only through an owner-approved Watchdog apply_migration request against
-- platform-economics-bi; idempotent (INSERT OR IGNORE). No schema objects are added or
-- changed (expected schema objects remain 33 tables / 4 views / 14 triggers).
-- Initial grant: global '*' bi.read (any scope). Narrow it by replacing the
-- principal_roles row with vertical/product/profile scope grants if the owner prefers.

INSERT OR IGNORE INTO principals (id, principal_kind, subject, display_name, status, created_at, updated_at)
VALUES ('principal:bi-reader', 'service', 'bi-reader', 'BI read service principal (chat agent)', 'active', '2026-12-16T00:00:00.000Z', '2026-12-16T00:00:00.000Z');

INSERT OR IGNORE INTO roles (id, name, description, status)
VALUES ('role:bi.reader', 'bi.reader', 'BI read-only role (bi.read)', 'active');

INSERT OR IGNORE INTO role_permissions (role_id, permission)
VALUES ('role:bi.reader', 'bi.read');

INSERT OR IGNORE INTO principal_roles (principal_id, role_id, scope_type, scope_id, granted_by, granted_at, expires_at)
VALUES ('principal:bi-reader', 'role:bi.reader', 'global', '*', 'rt/owner', '2026-12-16T00:00:00.000Z', NULL);
