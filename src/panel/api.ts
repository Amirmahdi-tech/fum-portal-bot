import { plannerKey } from "./planner";
import { BotRepository } from "../db/repository";
import { sanitizeErrorMessage } from "../lib/text";
import type { RuntimeLogRow } from "../types/domain";
import {
  changeAccount,
  directCredentials,
  manageChange,
  pairedDevice,
  PanelError,
  pendingChange,
  readAccount,
} from "./account";
import { openPanel, panelOwner } from "./session";
import { studentView } from "./student";

const messages: Record<string, string> = {
  AUTH_FAILED: "اطلاعات ورود را بررسی کن.",
  CAPTCHA: "دانشگاه کپچا خواسته. ورود خودکار متوقف شد.",
  NETWORK: "ارتباط با دانشگاه را بررسی کن.",
  HTTP_BLOCKED: "مسیر اتصال را بررسی کن.",
  TIMEOUT: "دانشگاه به‌موقع پاسخ نداد.",
  PARSE_MISMATCH: "ساختار صفحهٔ دانشگاه تغییر کرده است.",
  FAILED: "اطلاعات ورود و اتصال دستگاه را بررسی کن.",
  CONFIRM: "در صورت تغییر حساب، پاک شدن داده‌های قبلی را تأیید کن.",
};
export function safeLog(row: RuntimeLogRow) {
  let code: string | undefined;
  try {
    code = JSON.parse(row.metaJson ?? "{}")?.code;
  } catch {
    /* legacy metadata */
  }
  const message = sanitizeErrorMessage(row.message);
  const title = /circuit opened/i.test(message)
    ? "همگام‌سازی برای محافظت از حساب متوقف شد"
    : /circuit breaker reset|circuit reset/i.test(message)
      ? "بررسی خودکار دوباره فعال شد"
      : /parse mismatch/i.test(message)
        ? "خواندن اطلاعات دانشگاه ناموفق بود"
        : /portal check warning/i.test(message)
          ? "مشکل در بررسی دانشگاه"
          : /dining access expired/i.test(message)
            ? "اعتبار تغذیه تمام شده"
            : /[آ-ی]/.test(message)
              ? message.slice(0, 170)
              : "رویداد قبلی سیستم";
  return {
    id: row.id,
    level: row.level,
    category: row.category,
    at: row.createdAt,
    title,
    hint: code && Object.hasOwn(messages, code) ? messages[code] : null,
  };
}
export function panelJSON(data: unknown, status = 200) {
  return Response.json(data, {
    status,
    headers: { "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" },
  });
}
export function panelFailure(error: unknown) {
  return error instanceof PanelError
    ? panelJSON({ error: error.code }, error.status)
    : panelJSON({ error: "UNAVAILABLE" }, 503);
}
export async function adminApi(
  request: Request,
  env: Env,
  raw: string,
  now: number,
  fetchImpl?: typeof fetch,
) {
  const url = new URL(request.url);
  const path = url.pathname.slice("/api/admin/".length);
  if (
    url.protocol !== "https:" ||
    request.method !== "POST" ||
    request.headers.get("origin") !== url.origin ||
    !/^application\/json\b/i.test(request.headers.get("content-type") ?? "")
  )
    return panelJSON({ error: "FORBIDDEN" }, 403);
  let body;
  try {
    body = JSON.parse(raw);
  } catch {
    return panelJSON({ error: "INVALID" }, 400);
  }
  if (!body || typeof body !== "object" || Array.isArray(body)) return panelJSON({ error: "INVALID" }, 400);
  if (path === "session") {
    const session = await openPanel(env, body.initData, now);
    return session ? panelJSON(session) : panelJSON({ error: "REOPEN" }, 401);
  }
  if (!(await panelOwner(request, env, now))) return panelJSON({ error: "REOPEN" }, 401);
  const db = env.DB;
  const repo = new BotRepository(db);
  switch (path) {
    case "planner-key":
      if(body.action!=="issue" && body.action!=="revoke") return panelJSON({},400);
      return panelJSON(await plannerKey(env,now,body.action==="revoke"));
    case "student":
      return panelJSON(await studentView(repo, db, now));
    case "status": {
      const [settings, account, pending, device, relay, success, sessions, events] = await Promise.all([
        repo.getSettings(),
        readAccount(db),
        pendingChange(db, now),
        pairedDevice(db),
        repo.getRelayState(),
        repo.lastSuccess(),
        repo.getSessionStatuses(),
        repo.getRecentLogs(1, "account"),
      ]);
      const direct = settings.transportMode !== "PULL_RELAY" ? await directCredentials(env, account) : null;
      return panelJSON({
        mode: settings.transportMode,
        version: account.version,
        updated: account.updated_at,
        active: settings.botState === "ACTIVE",
        blocked: settings.circuitState === "OPEN",
        device: device && { id: device.fingerprint, key: device.public_key },
        linked: account.version === "0" || (!!device && device.fingerprint === account.device_id),
        username: direct ? "••••" + (direct.username.length > 3 ? direct.username.slice(-3) : "") : null,
        configured: !!direct,
        pending: pending && { version: pending.version, expires: pending.expires_at },
        lastEvent: events[0] ? safeLog(events[0]) : null,
        heartbeat: relay.lastHeartbeatAt,
        offline:
          !relay.lastHeartbeatAt || now - relay.lastHeartbeatAt > settings.relayOfflineAlertHours * 3600000,
        sessions: { pooya: sessions.pooya.lastOkAt, vu: sessions.vu.lastOkAt },
        success,
      });
    }
    case "logs": {
      const filter = body.filter ?? "all";
      const offset = body.offset ?? 0;
      if (
        !["all", "errors", "account", "sync", "settings"].includes(filter) ||
        !Number.isInteger(offset) ||
        offset < 0 ||
        offset > 500
      )
        return panelJSON({ error: "INVALID" }, 400);
      const events = await repo.getRecentLogs(16, filter, offset);
      return panelJSON({ events: events.slice(0, 15).map(safeLog), more: events.length > 15 });
    }
    case "account":
      return panelJSON(await changeAccount(env, repo, body, now, fetchImpl));
    case "cancel":
    case "pair":
      return panelJSON(await manageChange(env, repo, path, body, now));
    default:
      return panelJSON({ error: "NOT_FOUND" }, 404);
  }
}
