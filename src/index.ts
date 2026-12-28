import { plannerApi } from "./panel/planner";
import { adminApi, panelFailure, panelJSON } from "./panel/api";
import {
  cleanupPanel,
  deviceAction,
  pendingChange,
  readAccount,
  pairedDevice,
  withRelayLock,
} from "./panel/account";
import { alertKeyboard } from "./telegram/formatters";
import { BotRepository } from "./db/repository";
import { SnapshotRepository } from "./db/snapshots";
import { timingSafeEqualStr, verifyRelaySignature } from "./lib/crypto";
import { sanitizeErrorMessage } from "./lib/text";
import { dispatchChanges } from "./scheduler/outbox";
import { executeDirectTick, ingestRelaySnapshot } from "./scheduler/executor";
import { type PlannedJobModule, type PlannedPortalJob, planDuePortalJobs } from "./scheduler/planner";
import { collectDueReminders, dispatchPendingAlerts } from "./scheduler/reminders";
import { handleTelegramUpdate } from "./telegram/admin";
import { TelegramClient, type TelegramUpdate } from "./telegram/api";
import { usesRelay, type PendingAlert, type RelayResultPayload } from "./types/domain";

const MAX_TELEGRAM_BODY_BYTES = 256 * 1024;
const MAX_RELAY_BODY_BYTES = 2 * 1024 * 1024;
const RELAY_NONCE_TTL_MS = 600_000;
const HOUR_MS = 3_600_000;
const UTF8_DECODER = new TextDecoder("utf-8", { fatal: true, ignoreBOM: false });
const ALLOWED_RELAY_RESULT_MODULES = new Set<string>([
  "pooya_bundle",
  "pooya_term",
  "pooya_schedule",
  "pooya_grades",
  "pooya_food",
  "pooya_attendance",
  "vu_courses_sync",
  "vu_action_events",
  "vu_course",
]);

function getEnvSecrets(env: Env): Array<string | undefined> {
  return [
    env.TG_BOT_TOKEN,
    env.TG_WEBHOOK_SECRET,
    env.UM_USERNAME,
    env.UM_PASSWORD,
    env.SESSION_ENC_KEY,
    env.RELAY_AUTH_SECRET,
  ];
}

export interface WorkerRuntimeOptions {
  nowMs?: number;
  fetchImpl?: typeof fetch;
  delayMs?: number;
}

export interface ScheduledTickResult {
  remindersSent: number;
  relayOfflineNotified: boolean;
  directSummary?: {
    jobsPlanned: number;
    jobsExecuted: number;
    jobsFailed: number;
    alertsEmitted: number;
    lockAcquired: boolean;
    circuitOpened: boolean;
  };
}

type BoundedBodyResult = { ok: true; text: string } | { ok: false; status: 400 | 413; error: string };

type RelayAuthResult = { ok: true; repo: BotRepository; rawBody: string } | { ok: false; response: Response };

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Streams `request.body` with a strict byte ceiling so oversized payloads fail
 * fast with HTTP 413 instead of buffering unbounded bodies into Worker memory.
 */
async function readBoundedBody(request: Request, maxBytes: number): Promise<BoundedBodyResult> {
  const contentLengthHeader = request.headers.get("content-length");
  if (contentLengthHeader !== null) {
    const parsedLength = Number(contentLengthHeader);
    if (Number.isFinite(parsedLength) && parsedLength > maxBytes) {
      return { ok: false, status: 413, error: "Payload too large" };
    }
  }

  if (!request.body) {
    return { ok: true, text: "" };
  }

  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;

      totalBytes += value.byteLength;
      if (totalBytes > maxBytes) {
        await reader.cancel();
        return { ok: false, status: 413, error: "Payload too large" };
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }

  if (totalBytes === 0) {
    return { ok: true, text: "" };
  }

  const combined = new Uint8Array(totalBytes);
  let offset = 0;
  for (const chunk of chunks) {
    combined.set(chunk, offset);
    offset += chunk.byteLength;
  }

  try {
    return { ok: true, text: UTF8_DECODER.decode(combined) };
  } catch {
    return { ok: false, status: 400, error: "Invalid UTF-8 body" };
  }
}

function parseRelayResultPayload(rawBody: string): RelayResultPayload | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawBody);
  } catch {
    return null;
  }

  if (!isPlainObject(parsed)) {
    return null;
  }

  if (
    typeof parsed.jobKey !== "string" ||
    parsed.jobKey.trim().length === 0 ||
    typeof parsed.module !== "string" ||
    !ALLOWED_RELAY_RESULT_MODULES.has(parsed.module) ||
    typeof parsed.ok !== "boolean" ||
    typeof parsed.fetchedAt !== "number" ||
    !Number.isFinite(parsed.fetchedAt)
  ) {
    return null;
  }

  if (parsed.targetId !== undefined && parsed.targetId !== null && typeof parsed.targetId !== "string") {
    return null;
  }
  if (parsed.error !== undefined && typeof parsed.error !== "string") {
    return null;
  }
  if (parsed.sessionExpired !== undefined && typeof parsed.sessionExpired !== "boolean") {
    return null;
  }

  return parsed as unknown as RelayResultPayload;
}

async function authenticateRelayRequest(
  request: Request,
  env: Env,
  maxBodyBytes: number,
  nowMs: number,
): Promise<RelayAuthResult> {
  const secret = env.RELAY_AUTH_SECRET ?? "";
  if (!secret.trim()) {
    return {
      ok: false,
      response: Response.json({ error: "Relay authentication not configured" }, { status: 503 }),
    };
  }

  const bodyRes = await readBoundedBody(request, maxBodyBytes);
  if (!bodyRes.ok) {
    return {
      ok: false,
      response: Response.json({ error: bodyRes.error }, { status: bodyRes.status }),
    };
  }

  const timestamp = request.headers.get("X-Relay-Timestamp") ?? "";
  const nonce = request.headers.get("X-Relay-Nonce") ?? "";
  const signature = request.headers.get("X-Relay-Signature") ?? "";

  const verify = await verifyRelaySignature(secret, timestamp, nonce, bodyRes.text, signature, nowMs);
  if (!verify.ok) {
    return {
      ok: false,
      response: Response.json({ error: verify.reason ?? "UNAUTHORIZED" }, { status: 401 }),
    };
  }

  const repo = new BotRepository(env.DB);
  const nonceFresh = await repo.consumeRelayNonce(nonce, RELAY_NONCE_TTL_MS, nowMs);
  if (!nonceFresh) {
    return {
      ok: false,
      response: Response.json({ error: "NONCE_REPLAYED" }, { status: 401 }),
    };
  }

  const relay = await repo.getRelayState();
  await repo.touchRelayHeartbeat(nowMs);
  if (relay.status === "OFFLINE")
    await repo.appendLog("info", "relay", "دستگاه رله دوباره وصل شد", undefined, nowMs);
  return { ok: true, repo, rawBody: bodyRes.text };
}

async function handleTelegramWebhook(
  request: Request,
  env: Env,
  ctx: ExecutionContext,
  opts?: WorkerRuntimeOptions,
): Promise<Response> {
  const secretHeader = request.headers.get("X-Telegram-Bot-Api-Secret-Token") ?? "";
  const expectedSecret = env.TG_WEBHOOK_SECRET ?? "";
  if (!expectedSecret || !secretHeader || !(await timingSafeEqualStr(secretHeader, expectedSecret))) {
    return Response.json({ error: "Unauthorized" }, { status: 401 });
  }

  const bodyRes = await readBoundedBody(request, MAX_TELEGRAM_BODY_BYTES);
  if (!bodyRes.ok) {
    return Response.json({ error: bodyRes.error }, { status: bodyRes.status });
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(bodyRes.text);
  } catch {
    return Response.json({ error: "Invalid JSON payload" }, { status: 400 });
  }

  if (!isPlainObject(parsed)) {
    return Response.json({ error: "Invalid JSON payload" }, { status: 400 });
  }
  const update = parsed as unknown as TelegramUpdate;

  const chatId = update.message?.chat?.id ?? update.callback_query?.message?.chat?.id;
  const allowedChatId = String(env.ALLOWED_CHAT_ID ?? "").trim();
  const isAuthorized =
    !(update.message && update.callback_query) &&
    (update.message?.chat?.type ?? update.callback_query?.message?.chat?.type) === "private" &&
    String(update.callback_query?.from?.id ?? update.message?.from?.id ?? chatId) === allowedChatId &&
    chatId !== undefined &&
    chatId !== null &&
    allowedChatId.length > 0 &&
    (await timingSafeEqualStr(String(chatId), allowedChatId));

  // Unauthorized chats receive a silent 200 OK with zero D1 writes and zero Telegram API calls.
  if (!isAuthorized) {
    console.log(
      JSON.stringify({
        level: "warn",
        message: "telegram webhook dropped for unauthorized chat",
      }),
    );
    return Response.json({ ok: true });
  }

  const repo = new BotRepository(env.DB);
  const snapshots = new SnapshotRepository(env.DB);
  const tg = new TelegramClient(env.TG_BOT_TOKEN, opts?.fetchImpl);

  ctx.waitUntil(
    handleTelegramUpdate(update, env, repo, snapshots, tg, {
      nowMs: opts?.nowMs,
      panelUrl: new URL("/admin/", request.url).href,
      fetchImpl: opts?.fetchImpl,
    }).catch((error) => {
      const rawMessage = error instanceof Error ? error.message : String(error);
      const message = sanitizeErrorMessage(rawMessage, getEnvSecrets(env));
      console.error(
        JSON.stringify({
          level: "error",
          message: "telegram update processing failed",
          error: message,
        }),
      );
    }),
  );

  return Response.json({ ok: true });
}

async function handleRelayGetJobs(request: Request, env: Env, nowMs: number): Promise<Response> {
  const auth = await authenticateRelayRequest(request, env, 0, nowMs);
  if (!auth.ok) {
    return auth.response;
  }

  const { repo } = auth;
  const settings = await repo.getSettings();
  const [account, pending, device] = await Promise.all([
    readAccount(env.DB),
    pendingChange(env.DB, nowMs),
    pairedDevice(env.DB),
  ]);
  const control = {
    version: account.version,
    deviceId: account.device_id,
    ...(pending && pending.mode === settings.transportMode
      ? {
          pending: {
            deviceId: pending.device_id,
            version: pending.version,
            envelope: JSON.parse(pending.envelope!),
            confirmed: !!pending.confirmed,
          },
        }
      : {}),
  };
  if (
    pending ||
    (account.version !== "0" &&
      (!account.device_id ||
        device?.fingerprint !== account.device_id ||
        request.headers.get("X-Relay-Device") !== account.device_id))
  ) {
    return panelJSON({ ok: true, jobs: [], control, serverTime: nowMs });
  }
  const customUrls = {
    pooyaFoodMenuUrl: settings.pooyaFoodMenuUrl,
    pooyaFoodReserveUrl: settings.pooyaFoodReserveUrl,
    pooyaAttendanceUrl: settings.pooyaAttendanceUrl,
  };

  if (settings.transportMode === "DIRECT" || settings.circuitState !== "CLOSED") {
    return Response.json({
      ok: true,
      serverTime: nowMs,
      jobs: [],
      ...(account.version !== "0" ? { control } : {}),
      vuCourses: [],
      customUrls,
    });
  }

  const snapshots = new SnapshotRepository(env.DB);
  const [plannedJobs, storedJobs, vuCourses] = await Promise.all([
    planDuePortalJobs(repo, snapshots, nowMs),
    repo.listJobs(),
    settings.transportMode === "PULL_RELAY" ? snapshots.listVuCourses(false) : [],
  ]);

  const jobs: PlannedPortalJob[] = [...plannedJobs];
  const seenKeys = new Set(jobs.map((job) => job.jobKey));

  for (const job of storedJobs) {
    if (
      (job.lastStatus === "queued" || job.lastStatus === "queued_manual") &&
      job.nextRunAt <= nowMs &&
      !seenKeys.has(job.jobKey)
    ) {
      seenKeys.add(job.jobKey);
      jobs.push({
        jobKey: job.jobKey,
        module: job.module as PlannedJobModule,
        targetId: job.targetId,
        reason: "manual_queued",
      });
    }
  }

  const relayJobs = jobs.filter((job) => usesRelay(settings.transportMode, job.module));
  // One batch per lease even when the phone and laptop poll simultaneously.
  // A disconnected device cannot hold the queue indefinitely.
  const claimed =
    relayJobs.length > 0 && (await repo.acquireLock("relay_batch", crypto.randomUUID(), 120_000, nowMs));
  return Response.json({
    ok: true,
    serverTime: nowMs,
    ...(account.version !== "0" || device ? { control } : {}),
    jobs: claimed ? relayJobs : [],
    vuCourses,
    customUrls,
  });
}

async function handleRelayPostResults(
  request: Request,
  env: Env,
  opts?: WorkerRuntimeOptions,
): Promise<Response> {
  const nowMs = opts?.nowMs ?? Date.now();
  const auth = await authenticateRelayRequest(request, env, MAX_RELAY_BODY_BYTES, nowMs);
  if (!auth.ok) {
    return auth.response;
  }

  const payload = parseRelayResultPayload(auth.rawBody);
  if (!payload) {
    return Response.json({ error: "Invalid relay result payload" }, { status: 400 });
  }
  return withRelayLock(auth.repo, nowMs, async () => {
    const account = await readAccount(env.DB);
    if (
      (payload.accountVersion ?? "0") !== account.version ||
      (account.version !== "0" &&
        (!account.device_id ||
          account.device_id !== payload.deviceId ||
          account.device_id !== (await pairedDevice(env.DB))?.fingerprint))
    ) {
      return Response.json({ error: "Stale result" }, { status: 409 });
    }
    const manual = (await auth.repo.getJob(payload.jobKey))?.lastStatus?.startsWith("queued");
    const settings = await auth.repo.getSettings();
    if (!usesRelay(settings.transportMode, payload.module) || settings.circuitState !== "CLOSED") {
      return Response.json({ error: "Relay module inactive" }, { status: 409 });
    }

    const snapshots = new SnapshotRepository(env.DB);
    const { alerts, circuitOpened } = await ingestRelaySnapshot(auth.repo, snapshots, payload, nowMs);

    if (manual)
      await auth.repo.appendLog(
        payload.ok ? "info" : "error",
        payload.module,
        payload.ok ? "همگام‌سازی دستی دستگاه انجام شد" : "همگام‌سازی دستی دستگاه ناموفق بود",
        undefined,
        nowMs,
        "sync",
      );
    const tg = new TelegramClient(env.TG_BOT_TOKEN, opts?.fetchImpl);
    const send = (alert: PendingAlert) =>
      tg
        .sendMessage(env.ALLOWED_CHAT_ID, alert.text, {
          parseMode: alert.parseMode === "HTML" ? "HTML" : undefined,
          replyMarkup: alertKeyboard(alert.category, alert.dedupKey),
          disableWebPagePreview: true,
        })
        .then(() => undefined);
    const dispatchStats = payload.ok
      ? await dispatchChanges(env.DB, auth.repo, send, nowMs, alerts)
      : await dispatchPendingAlerts(auth.repo, alerts, send, nowMs);

    return Response.json({
      ok: true,
      alertsSent: dispatchStats.sent,
      alertsSkipped: dispatchStats.skipped,
      circuitOpened,
    });
  }).catch(panelFailure);
}

/**
 * Main HTTP router for health checks, Telegram webhook ingestion, and Pull-Relay API.
 */
export async function handleFetchRequest(
  request: Request,
  env: Env,
  ctx: ExecutionContext,
  opts?: WorkerRuntimeOptions,
): Promise<Response> {
  let pathname = "unknown";
  try {
    const url = new URL(request.url);
    pathname = url.pathname;
    const nowMs = opts?.nowMs ?? Date.now();

    console.log(
      JSON.stringify({
        level: "info",
        message: "incoming request",
        method: request.method,
        path: pathname,
      }),
    );

    if (pathname === "/api/planner" || pathname === "/api/planner/backup") {
      return plannerApi(request, env, nowMs, readBoundedBody).catch(panelFailure);
    }
    if (pathname.startsWith("/api/admin/")) {
      const body = await readBoundedBody(request, 16_384);
      if (!body.ok) return panelJSON({ error: "INVALID" }, body.status);
      return adminApi(request, env, body.text, nowMs, opts?.fetchImpl).catch(panelFailure);
    }
    if (pathname === "/api/relay/account" && request.method === "POST") {
      const auth = await authenticateRelayRequest(request, env, 8192, nowMs);
      if (!auth.ok) return auth.response;
      try {
        const data = JSON.parse(auth.rawBody);
        if (!isPlainObject(data)) return panelJSON({ error: "INVALID" }, 400);
        return panelJSON(await deviceAction(env, auth.repo, data, nowMs));
      } catch (error) {
        return panelFailure(error);
      }
    }
    if (request.method === "GET" && pathname === "/health") {
      return Response.json({ ok: true });
    }

    if (request.method === "POST" && pathname === "/telegram/webhook") {
      return await handleTelegramWebhook(request, env, ctx, opts);
    }

    if (request.method === "GET" && pathname === "/api/relay/jobs") {
      return await handleRelayGetJobs(request, env, nowMs);
    }

    if (request.method === "POST" && pathname === "/api/relay/results") {
      return await handleRelayPostResults(request, env, opts);
    }

    return Response.json({ error: "Not found" }, { status: 404 });
  } catch (error) {
    const rawMessage = error instanceof Error ? error.message : String(error);
    const message = sanitizeErrorMessage(rawMessage, getEnvSecrets(env));
    console.error(
      JSON.stringify({
        level: "error",
        message: "unhandled fetch error",
        error: message,
        path: pathname,
      }),
    );
    return Response.json({ error: "Internal server error" }, { status: 500 });
  }
}

/**
 * Executes one 5-minute scheduled tick in either `PULL_RELAY` or `DIRECT` mode,
 * always evaluating local D1 reminders first.
 */
export async function runScheduledTick(env: Env, opts?: WorkerRuntimeOptions): Promise<ScheduledTickResult> {
  const nowMs = opts?.nowMs ?? Date.now();
  const repo = new BotRepository(env.DB);
  const snapshots = new SnapshotRepository(env.DB);
  const settings = await repo.getSettings();
  const tg = new TelegramClient(env.TG_BOT_TOKEN, opts?.fetchImpl);

  await cleanupPanel(env.DB, nowMs);
  const sendAlert = async (alert: PendingAlert): Promise<void> => {
    await tg.sendMessage(env.ALLOWED_CHAT_ID, alert.text, {
      parseMode: alert.parseMode === "HTML" ? "HTML" : undefined,
      replyMarkup: alertKeyboard(alert.category, alert.dedupKey),
      disableWebPagePreview: true,
    });
  };

  let relayRemindersSent = 0;
  if (settings.transportMode === "PULL_RELAY") {
    await dispatchChanges(env.DB, repo, sendAlert, nowMs);
    const dueReminders = await collectDueReminders(repo, snapshots, nowMs);
    if (dueReminders.length) {
      relayRemindersSent = (await dispatchPendingAlerts(repo, dueReminders, sendAlert, nowMs)).sent;
    }
  }

  let relayOfflineNotified = false;
  if (settings.transportMode !== "DIRECT") {
    const relay = await repo.getRelayState();
    const offlineThresholdMs = settings.relayOfflineAlertHours * HOUR_MS;

    const referenceTime = relay.lastHeartbeatAt ?? (await repo.getTransportChangedAt());
    if (
      referenceTime !== null &&
      nowMs - referenceTime > offlineThresholdMs &&
      relay.offlineAlertSentAt === null
    ) {
      const offlineMsg =
        relay.lastHeartbeatAt === null
          ? "⚠️ رله هنوز متصل نشده است. برای دریافت اطلاعات تازه، رله را روی گوشی یا لپ‌تاپ اجرا کنید یا اتصال مستقیم را انتخاب کنید."
          : `⚠️ بیش از ${settings.relayOfflineAlertHours} ساعت از آخرین اتصال رابط آی‌پی ایران می‌گذرد. یادآوری‌ها با اطلاعات قبلی ادامه دارند.`;
      const suffix = settings.transportMode === "POOYA_RELAY" ? "\nارتباط VU همچنان مستقیم است." : "";
      try {
        await tg.sendMessage(env.ALLOWED_CHAT_ID, offlineMsg + suffix, {
          parseMode: "HTML",
          disableWebPagePreview: true,
        });
        await repo.markRelayOfflineNotified(nowMs);
        await repo.appendLog("warn", "relay", "ارتباط دستگاه رله قطع شده", undefined, nowMs);
        relayOfflineNotified = true;
      } catch {
        await repo.appendLog("warn", "relay", "Failed to send offline notice", undefined, nowMs);
      }
    }
  }

  if (settings.transportMode === "PULL_RELAY") {
    console.log(
      JSON.stringify({
        level: "info",
        message: "scheduled tick completed",
        transportMode: settings.transportMode,
        remindersSent: relayRemindersSent,
        relayOfflineNotified,
      }),
    );

    return {
      remindersSent: relayRemindersSent,
      relayOfflineNotified,
    };
  }

  const summary = await executeDirectTick({
    env,
    repo,
    snapshots,
    nowMs,
    fetchImpl: opts?.fetchImpl,
    delayMs: opts?.delayMs,
    sendAlert,
  });

  const directSummary = {
    jobsPlanned: summary.jobsPlanned,
    jobsExecuted: summary.jobsExecuted,
    jobsFailed: summary.failureCodes.length,
    alertsEmitted: summary.alertsEmitted,
    lockAcquired: summary.lockAcquired,
    circuitOpened: summary.circuitOpened,
  };

  console.log(
    JSON.stringify({
      level: "info",
      message: "scheduled tick completed",
      transportMode: settings.transportMode,
      remindersSent: summary.remindersSent,
      relayOfflineNotified,
      directSummary,
    }),
  );

  return {
    remindersSent: summary.remindersSent,
    relayOfflineNotified,
    directSummary,
  };
}

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    return handleFetchRequest(request, env, ctx);
  },

  async scheduled(controller: ScheduledController, env: Env, ctx: ExecutionContext): Promise<void> {
    ctx.waitUntil(
      runScheduledTick(env).catch((error) => {
        const rawMessage = error instanceof Error ? error.message : String(error);
        const message = sanitizeErrorMessage(rawMessage, getEnvSecrets(env));
        console.error(
          JSON.stringify({
            level: "error",
            message: "unhandled scheduled error",
            error: message,
            cron: controller.cron,
          }),
        );
      }),
    );
  },
} satisfies ExportedHandler<Env>;