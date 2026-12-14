import type { PendingAlert } from "../types/domain";

export const DELIVERY_LOCK = "alert_outbox";

// Deliberately return statements, not promises: callers prepend them to their
// snapshot's D1 batch. A failed enqueue must roll back the baseline as well.
export function stageAlerts(
  db: D1Database,
  alerts: readonly PendingAlert[],
  courseId: string | null = null,
): D1PreparedStatement[] {
  return alerts.map(alert => db.prepare(
    `INSERT INTO alert_outbox (account_version, dedup_key, course_id, payload, created_at)
     SELECT version, ?, ?, ?, ? FROM portal_account
     WHERE id = 1 AND NOT EXISTS (SELECT 1 FROM sent_alerts WHERE dedup_key = ?)
     ON CONFLICT(account_version, dedup_key) DO NOTHING`,
  ).bind(alert.dedupKey, courseId, JSON.stringify(alert), alert.createdAt, alert.dedupKey));
}
