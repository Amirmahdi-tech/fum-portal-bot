import { DELIVERY_LOCK } from "../db/outbox";
import type { BotRepository } from "../db/repository";
import { getTehranParts, isWithinQuietHours } from "../lib/jalali";
import type { BotSettings, PendingAlert } from "../types/domain";
import { dispatchPendingAlerts } from "./reminders";

const MINUTE = 60_000;
const MAX_AGE = 24 * 60 * MINUTE;
const MAX_ATTEMPTS = 8;
const BATCH_SIZE = 8;

interface Row {
  account_version: string;
  dedup_key: string;
  payload: string;
  attempts: number;
}

function enabled(category: string, settings: BotSettings): boolean {
  const modules = settings.enabledModules;
  switch (category) {
    case "pooya_grades": return modules.pooyaGrades;
    case "pooya_attendance": return modules.pooyaAttendance;
    case "pooya_schedule": return modules.pooyaSchedule;
    case "pooya_food": return modules.pooyaFood && settings.foodAutoRemind && !settings.foodExpiredOn;
    case "vu_course": return modules.vu;
    default: return false;
  }
}

/**
 * Fresh jobs send only their own staged alerts. A later cron can also drain the
 * queue without a portal request. A crash after Telegram accepts a message but
 * before D1 records its receipt can still result in a repeated delivery.
 */
export async function dispatchChanges(
  db: D1Database,
  repo: BotRepository,
  send: (alert: PendingAlert) => Promise<void>,
  now: number,
  fresh?: readonly PendingAlert[],
) {
  const stats = { sent: 0, skipped: 0, failed: 0 };
  if (fresh ? !fresh.length : !(await db.prepare("SELECT 1 FROM alert_outbox LIMIT 1").first())) return stats;
  const owner = crypto.randomUUID();
  // Account activation uses the same lease, including during scheduled retries.
  if (!(await repo.acquireLock(DELIVERY_LOCK, owner, 180_000, now))) return stats;
  try {
    const supplied = new Map(fresh?.map(a => [a.dedupKey, a]));
    const keys = fresh ? JSON.stringify([...supplied.keys()]) : null;
    const [, due] = await db.batch<Row>([
      db.prepare(`DELETE FROM alert_outbox WHERE
        account_version <> (SELECT version FROM portal_account WHERE id = 1)
        OR course_id IN (SELECT course_id FROM vu_courses WHERE is_muted = 1)
        OR EXISTS (SELECT 1 FROM sent_alerts s WHERE s.dedup_key = alert_outbox.dedup_key)
        OR created_at <= ? OR created_at > ?`).bind(now - MAX_AGE, now + 5 * MINUTE),
      db.prepare(`SELECT account_version, dedup_key, payload, attempts FROM alert_outbox
        WHERE account_version = (SELECT version FROM portal_account WHERE id = 1)
          AND next_attempt_at <= ? AND (? IS NULL OR dedup_key IN (SELECT value FROM json_each(?)))
        ORDER BY next_attempt_at, created_at, rowid LIMIT ?`).bind(now, keys, keys, BATCH_SIZE),
    ]);
    if (!due.results.length) return stats;
    const settings = await repo.getSettings();
    if (!fresh && (settings.botState !== "ACTIVE" ||
        isWithinQuietHours(getTehranParts(new Date(now)), settings.quietHoursStart, settings.quietHoursEnd))) {
      return stats;
    }

    let exhausted = 0;
    for (const row of due.results) {
      const alert = supplied.get(row.dedup_key) ?? (JSON.parse(row.payload) as PendingAlert);
      const remove = db.prepare("DELETE FROM alert_outbox WHERE account_version = ? AND dedup_key = ?")
        .bind(row.account_version, row.dedup_key);
      if (!enabled(alert.category, settings)) {
        await remove.run();
        stats.skipped++;
        continue;
      }
      const result = await dispatchPendingAlerts(repo, [alert], send, now);
      stats.sent += result.sent;
      stats.skipped += result.skipped;
      stats.failed += result.failed;
      if (result.sent || (result.skipped && await repo.hasAlertDedup(row.dedup_key))) {
        await remove.run();
      } else if (result.failed) {
        const attempts = row.attempts + 1;
        if (attempts >= MAX_ATTEMPTS) {
          await remove.run();
          exhausted++;
          continue;
        }
        const delay = Math.min(180, 5 * 2 ** row.attempts) * MINUTE;
        await db.prepare(`UPDATE alert_outbox SET attempts = ?, next_attempt_at = ?
          WHERE account_version = ? AND dedup_key = ?`)
          .bind(attempts, now + delay, row.account_version, row.dedup_key).run();
      }
      // A busy per-message lock is neither success nor a failed attempt.
    }
    if (stats.failed) {
      await repo.appendLog("warn", "alert_outbox", "ارسال اعلان تغییر ناموفق بود",
        { failed: stats.failed, exhausted }, now);
    }
    return stats;
  } finally {
    await repo.releaseLock(DELIVERY_LOCK, owner);
  }
}
