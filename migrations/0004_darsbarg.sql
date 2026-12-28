-- The bot is single-owner. A new key invalidates the old key, not the backup.
CREATE TABLE planner_access (
  id INTEGER PRIMARY KEY CHECK(id=1),
  owner TEXT NOT NULL,
  account TEXT NOT NULL,
  token_hash TEXT NOT NULL,
  expires_at INTEGER NOT NULL
);
CREATE TABLE planner_backup (
  owner TEXT NOT NULL,
  account TEXT NOT NULL,
  revision INTEGER NOT NULL,
  saved_at INTEGER NOT NULL,
  ciphertext TEXT NOT NULL,
  iv TEXT NOT NULL,
  PRIMARY KEY(owner, account)
);
CREATE TRIGGER planner_reset AFTER UPDATE OF version ON portal_account
WHEN NEW.version <> OLD.version BEGIN
  DELETE FROM planner_access;
  DELETE FROM planner_backup;
END;
