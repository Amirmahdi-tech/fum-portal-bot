-- Durable notifications share a transaction with the snapshot that produced them.
-- NULL means this VU assignment has no grade baseline yet (including upgrades).
ALTER TABLE vu_items ADD COLUMN grade_hash TEXT;
CREATE INDEX idx_vu_quiz_open ON vu_items(opens_at)
  WHERE module_type = 'quiz' AND submission_status <> 'submitted';

CREATE TABLE alert_outbox (
  account_version TEXT NOT NULL,
  dedup_key TEXT NOT NULL,
  course_id TEXT,
  payload TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  next_attempt_at INTEGER NOT NULL DEFAULT 0,
  attempts INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (account_version, dedup_key)
);
CREATE INDEX alert_outbox_due ON alert_outbox(next_attempt_at, created_at);
