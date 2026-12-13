import { decryptJson, encryptJson } from "../lib/crypto";
import type {
  AdminPendingAction,
  BotSettings,
  EnabledModules,
  ModuleName,
  LogCategory,
  PortalJob,
  RelayState,
  RuntimeLogRow,
  SessionScope,
  StoredCookie,
} from "../types/domain";

const MAX_RUNTIME_LOGS = 500;
export const LOG_AGE_MS = 30 * 86_400_000;
export const CLASS_TIMES = [10, 15, 30, 45, 60];
const SESSION_SCOPES: readonly SessionScope[] = ["pooya", "vu", "oauth"];
const MODULE_NAMES: readonly ModuleName[] = [
  "vu",
  "pooyaFood",
  "pooyaSchedule",
  "pooyaGrades",
  "pooyaAttendance",
];

export const DEFAULT_BOT_SETTINGS: BotSettings = Object.freeze({
  botState: "ACTIVE",
  transportMode: "DIRECT",
  circuitState: "CLOSED",
  circuitOpenedAt: null,
  circuitReason: null,
  consecutiveAuthFailures: 0,
  consecutiveParseMismatches: 0,
  examMode: false,
  vuIntervalMinutes: 15,
  quietHoursStart: "00:30",
  quietHoursEnd: "07:00",
  timezone: "Asia/Tehran",
  classReminderMinutes: 15,
  morningBriefTime: "07:45",
  nightBriefTime: "21:00",
  tuesdayFoodRemindTime: "16:00",
  wednesdayFoodRemindTime: "20:00",
  preLunchRemindTime: "11:30",
  weeklyScheduleDay: 5,
  weeklyScheduleTime: "20:00",
  deadlineStagesHours: Object.freeze([48, 24, 6, 1]) as number[],
  absenceWarningThreshold: 3,
  relayOfflineAlertHours: 6,
  foodAutoRemind: true,
  parityOverride: null,
  enabledModules: Object.freeze({
    vu: true,
    pooyaFood: true,
    pooyaSchedule: true,
    pooyaGrades: true,
    pooyaAttendance: true,
  }),
  pooyaFoodMenuUrl: null,
  pooyaFoodReserveUrl: null,
  pooyaAttendanceUrl: null,
  adminPendingAction: null,
  gradesInitialized: false,
  attendanceInitialized: false,
  foodInitialized: false,
  foodExpiredOn: null,
  scheduleInitialized: false,
});

interface SettingRow {
  key: string;
  value: string;
}

interface EncryptedSessionRow {
  ciphertext: string;
  iv: string;
  updated_at: number;
  last_ok_at: number | null;
}

interface SessionStatusRow {
  scope: string;
  last_ok_at: number | null;
  updated_at: number;
}

interface RelayStateRow {
  last_heartbeat_at: number | null;
  status: string;
  offline_alert_sent_at: number | null;
}

interface JobScheduleRow {
  job_key: string;
  module: string;
  target_id: string | null;
  next_run_at: number;
  last_run_at: number | null;
  last_status: string | null;
  consecutive_failures: number;
}

interface RuntimeLogDbRow {
  category: LogCategory;
  id: number;
  level: string;
  module: string;
  message: string;
  meta_json: string | null;
  created_at: number;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function cloneDefaultSettings(): BotSettings {
  return {
    ...DEFAULT_BOT_SETTINGS,
    deadlineStagesHours: [...DEFAULT_BOT_SETTINGS.deadlineStagesHours],
    enabledModules: { ...DEFAULT_BOT_SETTINGS.enabledModules },
    adminPendingAction: null,
  };
}

function parseAdminPendingAction(raw: unknown): AdminPendingAction | null | undefined {
  if (raw === null) return null;
  if (!isPlainRecord(raw)) return undefined;
  if (typeof raw.type !== "string" || typeof raw.expiresAt !== "number" || !Number.isFinite(raw.expiresAt)) {
    return undefined;
  }
  const action: AdminPendingAction = {
    type: raw.type,
    expiresAt: raw.expiresAt,
  };
  if (isPlainRecord(raw.meta)) {
    const meta: Record<string, string> = {};
    for (const [k, v] of Object.entries(raw.meta)) {
      if (typeof v === "string") {
        meta[k] = v;
      }
    }
    action.meta = meta;
  }
  return action;
}

function parseEnabledModules(raw: unknown): EnabledModules | undefined {
  if (!isPlainRecord(raw)) return undefined;
  const merged: EnabledModules = { ...DEFAULT_BOT_SETTINGS.enabledModules };
  for (const mod of MODULE_NAMES) {
    if (typeof raw[mod] === "boolean") {
      merged[mod] = raw[mod];
    }
  }
  return merged;
}

type SettingParser<K extends keyof BotSettings> = (raw: unknown) => BotSettings[K] | undefined;

const isFiniteNumber = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);
const isString = (v: unknown): v is string => typeof v === "string";
const isNullableString = (v: unknown): v is string | null => v === null || typeof v === "string";
const isBoolean = (v: unknown): v is boolean => typeof v === "boolean";

const SETTING_PARSERS: { [K in keyof BotSettings]: SettingParser<K> } = {
  botState: (v) => (v === "ACTIVE" || v === "PAUSED" ? v : undefined),
  transportMode: (v) => (v === "DIRECT" || v === "PULL_RELAY" || v === "POOYA_RELAY" ? v : undefined),
  circuitState: (v) => (v === "CLOSED" || v === "OPEN" ? v : undefined),
  circuitOpenedAt: (v) => (v === null || isFiniteNumber(v) ? v : undefined),
  circuitReason: (v) => (isNullableString(v) ? v : undefined),
  consecutiveAuthFailures: (v) => (isFiniteNumber(v) ? v : undefined),
  consecutiveParseMismatches: (v) => (isFiniteNumber(v) ? v : undefined),
  examMode: (v) => (isBoolean(v) ? v : undefined),
  vuIntervalMinutes: (v) => (isFiniteNumber(v) ? v : undefined),
  quietHoursStart: (v) => (isNullableString(v) ? v : undefined),
  quietHoursEnd: (v) => (isNullableString(v) ? v : undefined),
  timezone: (v) => (isString(v) ? v : undefined),
  classReminderMinutes: (v) => (v === null || (isFiniteNumber(v) && CLASS_TIMES.includes(v)) ? v : undefined),
  morningBriefTime: (v) => (isString(v) ? v : undefined),
  nightBriefTime: (v) => (isString(v) ? v : undefined),
  tuesdayFoodRemindTime: (v) => (isString(v) ? v : undefined),
  wednesdayFoodRemindTime: (v) => (isString(v) ? v : undefined),
  preLunchRemindTime: (v) => (isNullableString(v) ? v : undefined),
  weeklyScheduleDay: (v) => (isFiniteNumber(v) ? v : undefined),
  weeklyScheduleTime: (v) => (isString(v) ? v : undefined),
  deadlineStagesHours: (v) => (Array.isArray(v) && v.every(isFiniteNumber) ? [...v] : undefined),
  absenceWarningThreshold: (v) => (isFiniteNumber(v) ? v : undefined),
  relayOfflineAlertHours: (v) => (isFiniteNumber(v) ? v : undefined),
  foodAutoRemind: (v) => (isBoolean(v) ? v : undefined),
  parityOverride: (v) => (v === null || v === "even" || v === "odd" ? v : undefined),
  enabledModules: parseEnabledModules,
  pooyaFoodMenuUrl: (v) => (isNullableString(v) ? v : undefined),
  pooyaFoodReserveUrl: (v) => (isNullableString(v) ? v : undefined),
  pooyaAttendanceUrl: (v) => (isNullableString(v) ? v : undefined),
  adminPendingAction: parseAdminPendingAction,
  gradesInitialized: (v) => (isBoolean(v) ? v : undefined),
  attendanceInitialized: (v) => (isBoolean(v) ? v : undefined),
  foodInitialized: (v) => (isBoolean(v) ? v : undefined),
  foodExpiredOn: (v) => (isNullableString(v) ? v : undefined),
  scheduleInitialized: (v) => (isBoolean(v) ? v : undefined),
};

function applySettingValue<K extends keyof BotSettings>(
  target: BotSettings,
  key: K,
  rawJson: string,
): void {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawJson);
  } catch {
    return;
  }
  const validated = SETTING_PARSERS[key](parsed);
  if (validated !== undefined) {
    target[key] = validated;
  }
}

function mapJobRow(row: JobScheduleRow): PortalJob {
  return {
    jobKey: row.job_key,
    module: row.module,
    targetId: row.target_id,
    nextRunAt: row.next_run_at,
    lastRunAt: row.last_run_at,
    lastStatus: row.last_status,
    consecutiveFailures: row.consecutive_failures,
  };
}

/**
 * Typed D1 repository for bot configuration, AES-GCM encrypted cookie sessions,
 * atomic distributed locks, alert deduplication, relay nonces/state, jobs, and logs.
 */
export class BotRepository {
  constructor(private readonly db: D1Database) {}

  async getSettings(): Promise<BotSettings> {
    const merged = cloneDefaultSettings();
    const res = await this.db.prepare("SELECT key, value FROM settings").all<SettingRow>();
    for (const row of res.results) {
      if (Object.hasOwn(SETTING_PARSERS, row.key)) {
        applySettingValue(merged, row.key as keyof BotSettings, row.value);
      }
    }
    return merged;
  }

  async updateSettings(patch: Partial<BotSettings>, nowMs: number = Date.now()): Promise<BotSettings> {
    const statements: D1PreparedStatement[] = [];
    for (const [key, value] of Object.entries(patch)) {
      if (!Object.hasOwn(SETTING_PARSERS, key) || value === undefined) {
        continue;
      }
      statements.push(
        this.db
          .prepare(
            `INSERT INTO settings (key, value, updated_at)
             VALUES (?, ?, ?)
             ON CONFLICT(key) DO UPDATE SET
               value = excluded.value,
               updated_at = excluded.updated_at`,
          )
          .bind(key, JSON.stringify(value), nowMs),
      );
    }

    if (statements.length > 0) {
      await this.db.batch(statements);
    }
    return this.getSettings();
  }

  async saveEncryptedSession(
    scope: SessionScope,
    cookies: StoredCookie[],
    encKey: string,
    nowMs: number = Date.now(),
    lastOkAt: number | null = nowMs,
  ): Promise<void> {
    const { ciphertext, iv } = await encryptJson(cookies, encKey);
    await this.db
      .prepare(
        `INSERT INTO encrypted_sessions (scope, ciphertext, iv, updated_at, last_ok_at)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(scope) DO UPDATE SET
           ciphertext = excluded.ciphertext,
           iv = excluded.iv,
           updated_at = excluded.updated_at,
           last_ok_at = excluded.last_ok_at`,
      )
      .bind(scope, ciphertext, iv, nowMs, lastOkAt)
      .run();
  }

  async loadEncryptedSession(
    scope: SessionScope,
    encKey: string,
  ): Promise<{ cookies: StoredCookie[]; lastOkAt: number | null; updatedAt: number } | null> {
    const row = await this.db
      .prepare("SELECT ciphertext, iv, updated_at, last_ok_at FROM encrypted_sessions WHERE scope = ?")
      .bind(scope)
      .first<EncryptedSessionRow>();

    if (!row) {
      return null;
    }

    const cookies = await decryptJson<StoredCookie[]>(row.ciphertext, row.iv, encKey);
    return {
      cookies,
      lastOkAt: row.last_ok_at,
      updatedAt: row.updated_at,
    };
  }

  async touchSessionOk(scope: SessionScope, nowMs: number = Date.now()): Promise<void> {
    await this.db
      .prepare("UPDATE encrypted_sessions SET last_ok_at = ? WHERE scope = ?")
      .bind(nowMs, scope)
      .run();
  }

  async getSessionStatuses(): Promise<
    Record<SessionScope, { hasSession: boolean; lastOkAt: number | null; updatedAt: number | null }>
  > {
    const statuses: Record<
      SessionScope,
      { hasSession: boolean; lastOkAt: number | null; updatedAt: number | null }
    > = {
      pooya: { hasSession: false, lastOkAt: null, updatedAt: null },
      vu: { hasSession: false, lastOkAt: null, updatedAt: null },
      oauth: { hasSession: false, lastOkAt: null, updatedAt: null },
    };

    const res = await this.db
      .prepare("SELECT scope, last_ok_at, updated_at FROM encrypted_sessions")
      .all<SessionStatusRow>();

    for (const row of res.results) {
      if (SESSION_SCOPES.includes(row.scope as SessionScope)) {
        const scope = row.scope as SessionScope;
        statuses[scope] = {
          hasSession: true,
          lastOkAt: row.last_ok_at,
          updatedAt: row.updated_at,
        };
      }
    }
    return statuses;
  }

  async clearSession(scope?: SessionScope): Promise<void> {
    if (scope !== undefined) {
      await this.db.prepare("DELETE FROM encrypted_sessions WHERE scope = ?").bind(scope).run();
      return;
    }
    await this.db.prepare("DELETE FROM encrypted_sessions").run();
  }

  async acquireLock(
    name: string,
    ownerId: string,
    ttlMs: number = 90_000,
    nowMs: number = Date.now(),
  ): Promise<boolean> {
    if (!Number.isFinite(ttlMs) || ttlMs < 0) {
      throw new RangeError(`Lock ttlMs must be a non-negative finite number, got ${ttlMs}`);
    }
    const res = await this.db
      .prepare(
        `INSERT INTO sync_locks (lock_name, owner_id, expires_at)
         VALUES (?, ?, ?)
         ON CONFLICT(lock_name) DO UPDATE SET
           owner_id = excluded.owner_id,
           expires_at = excluded.expires_at
         WHERE sync_locks.expires_at <= ?`,
      )
      .bind(name, ownerId, nowMs + ttlMs, nowMs)
      .run();

    return (res.meta.changes ?? 0) === 1;
  }

  async releaseLock(name: string, ownerId: string): Promise<void> {
    await this.db
      .prepare("DELETE FROM sync_locks WHERE lock_name = ? AND owner_id = ?")
      .bind(name, ownerId)
      .run();
  }

  async claimAlertDedup(dedupKey: string, category: string, nowMs: number = Date.now()): Promise<boolean> {
    const res = await this.db
      .prepare(
        `INSERT OR IGNORE INTO sent_alerts (dedup_key, category, sent_at)
         VALUES (?, ?, ?)`,
      )
      .bind(dedupKey, category, nowMs)
      .run();

    return (res.meta.changes ?? 0) === 1;
  }

  async hasAlertDedup(dedupKey: string): Promise<boolean> {
    const row = await this.db
      .prepare("SELECT 1 AS found FROM sent_alerts WHERE dedup_key = ? LIMIT 1")
      .bind(dedupKey)
      .first<{ found: number }>();

    return row !== null;
  }

  async consumeRelayNonce(
    nonce: string,
    ttlMs: number = 600_000,
    nowMs: number = Date.now(),
  ): Promise<boolean> {
    if (!nonce || !nonce.trim()) {
      return false;
    }
    if (!Number.isFinite(ttlMs) || ttlMs < 0) {
      throw new RangeError(`Nonce ttlMs must be a non-negative finite number, got ${ttlMs}`);
    }

    const deleteExpired = this.db.prepare("DELETE FROM relay_nonces WHERE expires_at <= ?").bind(nowMs);
    const insertNonce = this.db
      .prepare("INSERT OR IGNORE INTO relay_nonces (nonce, expires_at) VALUES (?, ?)")
      .bind(nonce, nowMs + ttlMs);

    const [, insertRes] = await this.db.batch([deleteExpired, insertNonce]);
    return (insertRes?.meta.changes ?? 0) === 1;
  }

  async appendLog(
    level: "info" | "warn" | "error",
    module: string,
    message: string,
    meta?: Record<string, unknown>,
    nowMs: number = Date.now(),
    category: LogCategory = module === "admin" ? "settings" : "system",
  ): Promise<void> {
    const metaJson = meta !== undefined ? JSON.stringify(meta) : null;
    const insertStmt = this.db
      .prepare(
        `INSERT INTO runtime_logs (level, module, message, meta_json, created_at, category)
         VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .bind(level, module, message, metaJson, nowMs, category);

    // Keep only the latest MAX_RUNTIME_LOGS rows atomically with insertion.
    const pruneStmt = this.db
      .prepare(
        `DELETE FROM runtime_logs
         WHERE created_at < ? OR id NOT IN (
           SELECT id FROM runtime_logs
           ORDER BY created_at DESC, id DESC
           LIMIT ?
         )`,
      )
      .bind(nowMs - LOG_AGE_MS, MAX_RUNTIME_LOGS);

    await this.db.batch([insertStmt, pruneStmt]);
  }

  async getRecentLogs(
    limit = 10,
    filter: LogCategory | "errors" | "all" = "all",
    offset = 0,
  ): Promise<RuntimeLogRow[]> {
    const safeLimit = Math.max(0, Math.floor(limit));
    if (safeLimit === 0) {
      return [];
    }
    const res = await this.db
      .prepare(
        `SELECT id, level, module, message, meta_json, created_at, category
         FROM runtime_logs
         WHERE (? = 'all' OR category = ? OR (? = 'errors' AND level IN ('warn','error')))
         ORDER BY created_at DESC, id DESC
         LIMIT ? OFFSET ?`,
      )
      .bind(filter, filter, filter, safeLimit, offset)
      .all<RuntimeLogDbRow>();

    return res.results.map((row) => ({
      id: row.id,
      level: row.level,
      module: row.module,
      message: row.message,
      category: row.category,
      metaJson: row.meta_json,
      createdAt: row.created_at,
    }));
  }

  async lastSuccess(): Promise<Record<string, number>> {
    const rows = await this.db
      .prepare("SELECT section, checked_at FROM sync_success")
      .all<{ section: string; checked_at: number }>();
    return Object.fromEntries(rows.results.map((r) => [r.section, r.checked_at]));
  }

  async noteSuccess(sections: string[], time: number): Promise<void> {
    if (sections.length)
      await this.db.batch(
        sections.map((section) =>
          this.db
            .prepare(
              "INSERT INTO sync_success VALUES(?, ?) ON CONFLICT(section) DO UPDATE SET checked_at=max(checked_at,excluded.checked_at)",
            )
            .bind(section, time),
        ),
      );
  }

  async getTransportChangedAt(): Promise<number | null> {
    return this.db
      .prepare("SELECT updated_at FROM settings WHERE key = 'transportMode'")
      .first<number>("updated_at");
  }

  async getRelayState(): Promise<RelayState> {
    const row = await this.db
      .prepare("SELECT last_heartbeat_at, status, offline_alert_sent_at FROM relay_state WHERE id = 1")
      .first<RelayStateRow>();

    if (!row) {
      return {
        lastHeartbeatAt: null,
        status: "UNKNOWN",
        offlineAlertSentAt: null,
      };
    }

    const status =
      row.status === "ONLINE" || row.status === "OFFLINE" || row.status === "UNKNOWN"
        ? row.status
        : "UNKNOWN";

    return {
      lastHeartbeatAt: row.last_heartbeat_at,
      status,
      offlineAlertSentAt: row.offline_alert_sent_at,
    };
  }

  async touchRelayHeartbeat(nowMs: number = Date.now()): Promise<void> {
    await this.db
      .prepare(
        `INSERT INTO relay_state (id, last_heartbeat_at, status, offline_alert_sent_at)
         VALUES (1, ?, 'ONLINE', NULL)
         ON CONFLICT(id) DO UPDATE SET
           last_heartbeat_at = excluded.last_heartbeat_at,
           status = 'ONLINE',
           offline_alert_sent_at = NULL`,
      )
      .bind(nowMs)
      .run();
  }

  async markRelayOfflineNotified(nowMs: number): Promise<void> {
    await this.db
      .prepare(
        `INSERT INTO relay_state (id, last_heartbeat_at, status, offline_alert_sent_at)
         VALUES (1, NULL, 'OFFLINE', ?)
         ON CONFLICT(id) DO UPDATE SET
           status = 'OFFLINE',
           offline_alert_sent_at = excluded.offline_alert_sent_at`,
      )
      .bind(nowMs)
      .run();
  }

  async listJobs(): Promise<PortalJob[]> {
    const res = await this.db
      .prepare(
        `SELECT job_key, module, target_id, next_run_at, last_run_at, last_status, consecutive_failures
         FROM job_schedule
         ORDER BY next_run_at ASC, job_key ASC`,
      )
      .all<JobScheduleRow>();

    return res.results.map(mapJobRow);
  }

  async getJob(jobKey: string): Promise<PortalJob | null> {
    const row = await this.db
      .prepare(
        `SELECT job_key, module, target_id, next_run_at, last_run_at, last_status, consecutive_failures
         FROM job_schedule
         WHERE job_key = ?`,
      )
      .bind(jobKey)
      .first<JobScheduleRow>();

    return row ? mapJobRow(row) : null;
  }

  async upsertJob(job: PortalJob): Promise<void> {
    await this.db
      .prepare(
        `INSERT INTO job_schedule (
           job_key, module, target_id, next_run_at, last_run_at, last_status, consecutive_failures
         )
         VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(job_key) DO UPDATE SET
           module = excluded.module,
           target_id = excluded.target_id,
           next_run_at = excluded.next_run_at,
           last_run_at = excluded.last_run_at,
           last_status = excluded.last_status,
           consecutive_failures = excluded.consecutive_failures`,
      )
      .bind(
        job.jobKey,
        job.module,
        job.targetId,
        job.nextRunAt,
        job.lastRunAt,
        job.lastStatus,
        job.consecutiveFailures,
      )
      .run();
  }

  async markJobResult(
    jobKey: string,
    module: string,
    targetId: string | null,
    nextRunAt: number,
    status: string,
    failed: boolean,
    nowMs: number = Date.now(),
  ): Promise<void> {
    const failedFlag = failed ? 1 : 0;
    await this.db
      .prepare(
        `INSERT INTO job_schedule (
           job_key, module, target_id, next_run_at, last_run_at, last_status, consecutive_failures
         )
         VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(job_key) DO UPDATE SET
           module = excluded.module,
           target_id = excluded.target_id,
           next_run_at = excluded.next_run_at,
           last_run_at = excluded.last_run_at,
           last_status = excluded.last_status,
           consecutive_failures = CASE
             WHEN ? = 1 THEN job_schedule.consecutive_failures + 1
             ELSE 0
           END`,
      )
      .bind(jobKey, module, targetId, nextRunAt, nowMs, status, failedFlag, failedFlag)
      .run();
  }
}
