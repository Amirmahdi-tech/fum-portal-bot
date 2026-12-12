-- Initial D1 schema for FUM Portal Bot (16 tables)

CREATE TABLE IF NOT EXISTS settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS encrypted_sessions (
  scope TEXT PRIMARY KEY,
  ciphertext TEXT NOT NULL,
  iv TEXT NOT NULL,
  updated_at INTEGER NOT NULL,
  last_ok_at INTEGER
);

CREATE TABLE IF NOT EXISTS sync_locks (
  lock_name TEXT PRIMARY KEY,
  owner_id TEXT NOT NULL,
  expires_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS job_schedule (
  job_key TEXT PRIMARY KEY,
  module TEXT NOT NULL,
  target_id TEXT,
  next_run_at INTEGER NOT NULL,
  last_run_at INTEGER,
  last_status TEXT,
  consecutive_failures INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS relay_state (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  last_heartbeat_at INTEGER,
  status TEXT NOT NULL DEFAULT 'UNKNOWN',
  offline_alert_sent_at INTEGER
);

CREATE TABLE IF NOT EXISTS relay_nonces (
  nonce TEXT PRIMARY KEY,
  expires_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS vu_courses (
  course_id TEXT PRIMARY KEY,
  url TEXT NOT NULL,
  title TEXT NOT NULL,
  is_muted INTEGER NOT NULL DEFAULT 0,
  initialized INTEGER NOT NULL DEFAULT 0,
  last_checked_at INTEGER
);

CREATE TABLE IF NOT EXISTS vu_items (
  cmid TEXT PRIMARY KEY,
  course_id TEXT NOT NULL,
  module_type TEXT NOT NULL,
  title TEXT NOT NULL,
  url TEXT NOT NULL,
  opens_at INTEGER,
  due_at INTEGER,
  submission_status TEXT NOT NULL DEFAULT 'unknown',
  content_hash TEXT NOT NULL,
  first_seen_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS pooya_term_state (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  current_parity TEXT,
  parity_week_start_iso TEXT,
  edu_year TEXT,
  semester TEXT,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS pooya_schedule (
  id TEXT PRIMARY KEY,
  pooya_key TEXT NOT NULL,
  course_name TEXT NOT NULL,
  day_of_week INTEGER NOT NULL,
  start_time TEXT NOT NULL,
  end_time TEXT NOT NULL,
  room TEXT,
  location_full TEXT,
  week_type TEXT NOT NULL,
  teacher TEXT
);

CREATE TABLE IF NOT EXISTS pooya_food_menu (
  jalali_date TEXT PRIMARY KEY,
  day_name TEXT,
  self_name TEXT NOT NULL,
  meal_type TEXT NOT NULL,
  items_json TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS pooya_food_reservations (
  jalali_date TEXT PRIMARY KEY,
  self_name TEXT NOT NULL,
  meal_type TEXT NOT NULL,
  food_name TEXT NOT NULL,
  status TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS pooya_grades (
  item_key TEXT PRIMARY KEY,
  course_name TEXT NOT NULL,
  instructor TEXT,
  title TEXT NOT NULL,
  category TEXT,
  max_grade TEXT,
  grade_value TEXT,
  row_hash TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS pooya_attendance (
  course_code TEXT PRIMARY KEY,
  course_name TEXT NOT NULL,
  total_sessions INTEGER NOT NULL DEFAULT 0,
  absences_count INTEGER NOT NULL DEFAULT 0,
  details_json TEXT NOT NULL,
  row_hash TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS sent_alerts (
  dedup_key TEXT PRIMARY KEY,
  category TEXT NOT NULL,
  sent_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS runtime_logs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  level TEXT NOT NULL,
  module TEXT NOT NULL,
  message TEXT NOT NULL,
  meta_json TEXT,
  created_at INTEGER NOT NULL
);

-- Useful query indexes
CREATE INDEX IF NOT EXISTS idx_job_schedule_next_run
  ON job_schedule (next_run_at);

CREATE INDEX IF NOT EXISTS idx_relay_nonces_expires
  ON relay_nonces (expires_at);

CREATE INDEX IF NOT EXISTS idx_vu_items_course
  ON vu_items (course_id);

CREATE INDEX IF NOT EXISTS idx_vu_items_due
  ON vu_items (due_at);

CREATE INDEX IF NOT EXISTS idx_pooya_schedule_day
  ON pooya_schedule (day_of_week, start_time);

CREATE INDEX IF NOT EXISTS idx_pooya_grades_course
  ON pooya_grades (course_name);

CREATE INDEX IF NOT EXISTS idx_sent_alerts_sent_at
  ON sent_alerts (sent_at);

CREATE INDEX IF NOT EXISTS idx_runtime_logs_created_at
  ON runtime_logs (created_at);

CREATE INDEX IF NOT EXISTS idx_runtime_logs_level_created
  ON runtime_logs (level, created_at);
