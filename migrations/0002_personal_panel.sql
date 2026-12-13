-- Only encrypted credentials are persisted. Version 0 uses the existing env configuration.
CREATE TABLE portal_account (
  id INTEGER PRIMARY KEY CHECK(id = 1),
  version TEXT NOT NULL DEFAULT '0',
  direct_secret TEXT,
  device_id TEXT,
  updated_at INTEGER
);
INSERT INTO portal_account(id) VALUES(1);
CREATE TABLE panel_sessions (
  launch_hash TEXT PRIMARY KEY, token_hash TEXT NOT NULL UNIQUE,
  owner TEXT NOT NULL, expires_at INTEGER NOT NULL
);
CREATE TABLE relay_devices (
  fingerprint TEXT PRIMARY KEY, public_key TEXT NOT NULL, expires_at INTEGER,
  paired INTEGER NOT NULL DEFAULT 0
);
CREATE UNIQUE INDEX one_paired_device ON relay_devices(paired) WHERE paired=1;
CREATE TABLE account_change (
  id INTEGER PRIMARY KEY CHECK(id = 1), version TEXT NOT NULL,
  mode TEXT NOT NULL, direct_secret TEXT, device_id TEXT, envelope TEXT,
  changed INTEGER NOT NULL, confirmed INTEGER NOT NULL, expires_at INTEGER NOT NULL
);
CREATE TABLE sync_success (section TEXT PRIMARY KEY, checked_at INTEGER NOT NULL);
ALTER TABLE runtime_logs ADD COLUMN category TEXT NOT NULL DEFAULT 'system';
UPDATE runtime_logs SET category='settings' WHERE module='admin';
CREATE INDEX log_category ON runtime_logs(category,created_at DESC,id DESC);
