import { createExecutionContext, waitOnExecutionContext } from "cloudflare:test";
import { env, exports } from "cloudflare:workers";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { BotRepository } from "../../src/db/repository";
import { SnapshotRepository } from "../../src/db/snapshots";
import { handleFetchRequest, runScheduledTick } from "../../src/index";
import { signRelayPayload } from "../../src/lib/crypto";
import type { PooyaGradeItem, RelayResultPayload } from "../../src/types/domain";
import { applyTestMigrations } from "./helpers/db";

const ALL_TABLES = [
  "settings",
  "encrypted_sessions",
  "sync_locks",
  "job_schedule",
  "relay_state",
  "relay_nonces",
  "vu_courses",
  "vu_items",
  "pooya_term_state",
  "pooya_schedule",
  "pooya_food_menu",
  "pooya_food_reservations",
  "pooya_grades",
  "pooya_attendance",
  "sent_alerts",
  "runtime_logs",
] as const;

const TEHRAN_OFFSET_MS = (3 * 60 + 30) * 60 * 1000;
const HOUR_MS = 3_600_000;

function tehranMs(gy: number, gm: number, gd: number, hour: number, minute: number): number {
  return Date.UTC(gy, gm - 1, gd, hour, minute, 0) - TEHRAN_OFFSET_MS;
}

function makeBase64Key(fillByte = 0x61): string {
  const bytes = new Uint8Array(32);
  for (let i = 0; i < 32; i++) {
    bytes[i] = (fillByte + i) & 0xff;
  }
  let bin = "";
  for (const b of bytes) {
    bin += String.fromCharCode(b);
  }
  return btoa(bin);
}

async function clearAllTables(db: D1Database): Promise<void> {
  await db.batch(ALL_TABLES.map((table) => db.prepare(`DELETE FROM ${table}`)));
}

interface CapturedFetchCall {
  url: string;
  method: string;
  body: string | null;
}

function createMockFetch(): {
  fetchImpl: typeof fetch;
  calls: CapturedFetchCall[];
  telegramCalls: Array<{ method: string; body: Record<string, unknown> }>;
} {
  const calls: CapturedFetchCall[] = [];
  const telegramCalls: Array<{ method: string; body: Record<string, unknown> }> = [];
  let nextMsgId = 500;

  const fetchImpl: typeof fetch = async (input, init) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const method = init?.method ?? (input instanceof Request ? input.method : "GET");
    const bodyStr = init?.body ? String(init.body) : null;
    calls.push({ url, method, body: bodyStr });

    if (url.startsWith("https://api.telegram.org/bot")) {
      const tgMethod = url.split("/").pop() ?? "";
      const parsedBody = bodyStr ? (JSON.parse(bodyStr) as Record<string, unknown>) : {};
      telegramCalls.push({ method: tgMethod, body: parsedBody });
      if (tgMethod === "sendMessage") {
        nextMsgId += 1;
        return Response.json({ ok: true, result: { message_id: nextMsgId } });
      }
      return Response.json({ ok: true, result: true });
    }

    return new Response("Not Found", { status: 404 });
  };

  return { fetchImpl, calls, telegramCalls };
}

async function buildSignedRelayHeaders(
  secret: string,
  timestampMs: number,
  nonce: string,
  rawBody: string,
): Promise<Headers> {
  const ts = String(timestampMs);
  const sig = await signRelayPayload(secret, ts, nonce, rawBody);
  const headers = new Headers({
    "X-Relay-Timestamp": ts,
    "X-Relay-Nonce": nonce,
    "X-Relay-Signature": sig,
  });
  if (rawBody.length > 0) {
    headers.set("Content-Type", "application/json");
  }
  return headers;
}

describe("Worker Entrypoint, Security Middleware & Pull-Relay API (Miniflare D1)", () => {
  let repo: BotRepository;
  let snapshots: SnapshotRepository;
  let mockEnv: Env;

  beforeAll(async () => {
    await applyTestMigrations(env.DB);
  });

  beforeEach(async () => {
    await clearAllTables(env.DB);
    repo = new BotRepository(env.DB);
    snapshots = new SnapshotRepository(env.DB);
    mockEnv = {
      ...env,
      TG_BOT_TOKEN: "123456:TEST_BOT_TOKEN_SECRET",
      TG_WEBHOOK_SECRET: "tg-webhook-secret-value",
      ALLOWED_CHAT_ID: "777001",
      UM_USERNAME: "student",
      UM_PASSWORD: "password123",
      SESSION_ENC_KEY: makeBase64Key(),
      RELAY_AUTH_SECRET: "relay-hmac-secret-value",
    };
  });

  it("1. preserves /health 200 and /unknown 404 on default export fetch", async () => {
    const healthRes = await exports.default.fetch("http://localhost/health");
    expect(healthRes.status).toBe(200);
    await expect(healthRes.json()).resolves.toEqual({ ok: true });

    const unknownRes = await exports.default.fetch("http://localhost/nonexistent-path");
    expect(unknownRes.status).toBe(404);
    await expect(unknownRes.json()).resolves.toEqual({ error: "Not found" });
  });

  it("2. rejects POST /telegram/webhook with missing, wrong, or unconfigured secret token (401)", async () => {
    const payload = JSON.stringify({
      update_id: 1,
      message: {
        message_id: 1,
        date: 1_765_000_000,
        chat: { id: 777001, type: "private" },
        text: "/start",
      },
    });

    const mock = createMockFetch();

    // Missing header
    const ctx1 = createExecutionContext();
    const res1 = await handleFetchRequest(
      new Request("https://bot.example.com/telegram/webhook", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: payload,
      }),
      mockEnv,
      ctx1,
      { fetchImpl: mock.fetchImpl },
    );
    await waitOnExecutionContext(ctx1);
    expect(res1.status).toBe(401);

    // Wrong header
    const ctx2 = createExecutionContext();
    const res2 = await handleFetchRequest(
      new Request("https://bot.example.com/telegram/webhook", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Telegram-Bot-Api-Secret-Token": "wrong-secret",
        },
        body: payload,
      }),
      mockEnv,
      ctx2,
      { fetchImpl: mock.fetchImpl },
    );
    await waitOnExecutionContext(ctx2);
    expect(res2.status).toBe(401);

    // Empty env secret
    const ctx3 = createExecutionContext();
    const res3 = await handleFetchRequest(
      new Request("https://bot.example.com/telegram/webhook", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Telegram-Bot-Api-Secret-Token": "tg-webhook-secret-value",
        },
        body: payload,
      }),
      { ...mockEnv, TG_WEBHOOK_SECRET: "" },
      ctx3,
      { fetchImpl: mock.fetchImpl },
    );
    await waitOnExecutionContext(ctx3);
    expect(res3.status).toBe(401);
    expect(mock.calls).toHaveLength(0);
  });

  it("3. silently drops unauthorized chat.id (999999) with HTTP 200, ZERO Telegram API calls, and ZERO D1 writes", async () => {
    const mock = createMockFetch();
    const ctx = createExecutionContext();

    const update = {
      update_id: 42,
      message: {
        message_id: 99,
        date: 1_765_000_000,
        chat: { id: 999999, type: "private" },
        from: { id: 999999, first_name: "Attacker" },
        text: "/admin",
      },
    };

    const res = await handleFetchRequest(
      new Request("https://bot.example.com/telegram/webhook", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Telegram-Bot-Api-Secret-Token": mockEnv.TG_WEBHOOK_SECRET,
        },
        body: JSON.stringify(update),
      }),
      mockEnv,
      ctx,
      { fetchImpl: mock.fetchImpl },
    );
    await waitOnExecutionContext(ctx);

    expect(res.status).toBe(200);
    await expect(res.json()).resolves.toEqual({ ok: true });

    // Unauthorized callback_query also dropped silently
    const ctxCb = createExecutionContext();
    const resCb = await handleFetchRequest(
      new Request("https://bot.example.com/telegram/webhook", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Telegram-Bot-Api-Secret-Token": mockEnv.TG_WEBHOOK_SECRET,
        },
        body: JSON.stringify({
          update_id: 43,
          callback_query: {
            id: "cb-unauth",
            from: { id: 999999, first_name: "Attacker" },
            message: {
              message_id: 99,
              date: 1_765_000_000,
              chat: { id: 999999, type: "private" },
            },
            data: "adm:home",
          },
        }),
      }),
      mockEnv,
      ctxCb,
      { fetchImpl: mock.fetchImpl },
    );
    await waitOnExecutionContext(ctxCb);
    expect(resCb.status).toBe(200);

    // ZERO outbound API calls
    expect(mock.calls).toHaveLength(0);
    expect(mock.telegramCalls).toHaveLength(0);

    // ZERO D1 writes
    const settingsCount = await env.DB.prepare("SELECT COUNT(*) AS cnt FROM settings").first<{ cnt: number }>();
    const logsCount = await env.DB.prepare("SELECT COUNT(*) AS cnt FROM runtime_logs").first<{ cnt: number }>();
    const alertsCount = await env.DB.prepare("SELECT COUNT(*) AS cnt FROM sent_alerts").first<{ cnt: number }>();
    expect(settingsCount?.cnt).toBe(0);
    expect(logsCount?.cnt).toBe(0);
    expect(alertsCount?.cnt).toBe(0);
  });

  it("4. processes authorized /start via ctx.waitUntil and enforces Telegram body size & JSON bounds", async () => {
    const mock = createMockFetch();

    // Oversized body (> 256 KB) -> 413
    const hugeBody = "x".repeat(256 * 1024 + 10);
    const ctxLarge = createExecutionContext();
    const resLarge = await handleFetchRequest(
      new Request("https://bot.example.com/telegram/webhook", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Telegram-Bot-Api-Secret-Token": mockEnv.TG_WEBHOOK_SECRET,
        },
        body: hugeBody,
      }),
      mockEnv,
      ctxLarge,
      { fetchImpl: mock.fetchImpl },
    );
    await waitOnExecutionContext(ctxLarge);
    expect(resLarge.status).toBe(413);

    // Malformed JSON -> 400
    const ctxBadJson = createExecutionContext();
    const resBadJson = await handleFetchRequest(
      new Request("https://bot.example.com/telegram/webhook", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Telegram-Bot-Api-Secret-Token": mockEnv.TG_WEBHOOK_SECRET,
        },
        body: "{bad json",
      }),
      mockEnv,
      ctxBadJson,
      { fetchImpl: mock.fetchImpl },
    );
    await waitOnExecutionContext(ctxBadJson);
    expect(resBadJson.status).toBe(400);

    // Valid authorized /start
    const ctx = createExecutionContext();
    const res = await handleFetchRequest(
      new Request("https://bot.example.com/telegram/webhook", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Telegram-Bot-Api-Secret-Token": mockEnv.TG_WEBHOOK_SECRET,
        },
        body: JSON.stringify({
          update_id: 100,
          message: {
            message_id: 10,
            date: 1_765_000_000,
            chat: { id: 777001, type: "private" },
            from: { id: 777001, first_name: "Student" },
            text: "/start",
          },
        }),
      }),
      mockEnv,
      ctx,
      { fetchImpl: mock.fetchImpl },
    );
    expect(res.status).toBe(200);
    await expect(res.json()).resolves.toEqual({ ok: true });

    await waitOnExecutionContext(ctx);
    expect(mock.telegramCalls).toHaveLength(1);
    expect(mock.telegramCalls[0]?.method).toBe("sendMessage");
    expect(String(mock.telegramCalls[0]?.body.chat_id)).toBe("777001");
    expect(String(mock.telegramCalls[0]?.body.text)).toContain("دستیار هوشمند دانشگاه فردوسی مشهد");
  });

  it("5. enforces Pull-Relay HMAC, timestamp skew, nonce anti-replay, and returns due + queued jobs on GET /api/relay/jobs", async () => {
    const nowMs = tehranMs(2026, 12, 14, 10, 0);

    // Setup unmuted + muted courses, custom URLs, and a manual queued job
    await repo.updateSettings(
      {
        transportMode: "PULL_RELAY",
        pooyaFoodMenuUrl: "https://pooya.um.ac.ir/custom-menu",
        pooyaFoodReserveUrl: "https://pooya.um.ac.ir/custom-reserve",
        pooyaAttendanceUrl: "https://pooya.um.ac.ir/custom-att",
      },
      nowMs,
    );
    await snapshots.upsertVuCourse({
      courseId: "101",
      url: "https://vu.um.ac.ir/course/view.php?id=101",
      title: "الگوریتم",
      isMuted: false,
      initialized: true,
      lastCheckedAt: nowMs - 2 * HOUR_MS,
    });
    await snapshots.upsertVuCourse({
      courseId: "202",
      url: "https://vu.um.ac.ir/course/view.php?id=202",
      title: "درس بی‌صدا",
      isMuted: true,
      initialized: true,
      lastCheckedAt: nowMs - 2 * HOUR_MS,
    });
    await repo.upsertJob({
      jobKey: "manual:pooya_schedule",
      module: "pooya_schedule",
      targetId: null,
      nextRunAt: nowMs - 1000,
      lastRunAt: null,
      lastStatus: "queued",
      consecutiveFailures: 0,
    });

    // Missing RELAY_AUTH_SECRET -> 503
    const ctx503 = createExecutionContext();
    const res503 = await handleFetchRequest(
      new Request("https://bot.example.com/api/relay/jobs"),
      { ...mockEnv, RELAY_AUTH_SECRET: "" },
      ctx503,
      { nowMs },
    );
    await waitOnExecutionContext(ctx503);
    expect(res503.status).toBe(503);

    // Expired timestamp (> 5 min) -> 401
    const expiredHeaders = await buildSignedRelayHeaders(
      mockEnv.RELAY_AUTH_SECRET,
      nowMs - 301_000,
      "nonce-expired",
      "",
    );
    const ctxExpired = createExecutionContext();
    const resExpired = await handleFetchRequest(
      new Request("https://bot.example.com/api/relay/jobs", { headers: expiredHeaders }),
      mockEnv,
      ctxExpired,
      { nowMs },
    );
    await waitOnExecutionContext(ctxExpired);
    expect(resExpired.status).toBe(401);

    // Valid request -> 200 + touches relay heartbeat
    const validHeaders = await buildSignedRelayHeaders(
      mockEnv.RELAY_AUTH_SECRET,
      nowMs,
      "nonce-unique-1",
      "",
    );
    const ctxValid = createExecutionContext();
    const resValid = await handleFetchRequest(
      new Request("https://bot.example.com/api/relay/jobs", { headers: validHeaders }),
      mockEnv,
      ctxValid,
      { nowMs },
    );
    await waitOnExecutionContext(ctxValid);
    expect(resValid.status).toBe(200);

    const body = (await resValid.json()) as {
      ok: boolean;
      serverTime: number;
      jobs: Array<{ jobKey: string; module: string }>;
      vuCourses: Array<{ courseId: string }>;
      customUrls: {
        pooyaFoodMenuUrl: string | null;
        pooyaFoodReserveUrl: string | null;
        pooyaAttendanceUrl: string | null;
      };
    };

    expect(body.ok).toBe(true);
    expect(body.serverTime).toBe(nowMs);
    expect(body.jobs.some((j) => j.jobKey === "manual:pooya_schedule")).toBe(true);
    expect(body.jobs.some((j) => j.jobKey === "vu:course:101")).toBe(true);
    expect(body.vuCourses.map((c) => c.courseId)).toEqual(["101"]);
    expect(body.customUrls).toEqual({
      pooyaFoodMenuUrl: "https://pooya.um.ac.ir/custom-menu",
      pooyaFoodReserveUrl: "https://pooya.um.ac.ir/custom-reserve",
      pooyaAttendanceUrl: "https://pooya.um.ac.ir/custom-att",
    });

    const relayState = await repo.getRelayState();
    expect(relayState.status).toBe("ONLINE");
    expect(relayState.lastHeartbeatAt).toBe(nowMs);

    // Replay same nonce -> 401 NONCE_REPLAYED
    const replayHeaders = await buildSignedRelayHeaders(
      mockEnv.RELAY_AUTH_SECRET,
      nowMs,
      "nonce-unique-1",
      "",
    );
    const ctxReplay = createExecutionContext();
    const resReplay = await handleFetchRequest(
      new Request("https://bot.example.com/api/relay/jobs", { headers: replayHeaders }),
      mockEnv,
      ctxReplay,
      { nowMs },
    );
    await waitOnExecutionContext(ctxReplay);
    expect(resReplay.status).toBe(401);
    await expect(resReplay.json()).resolves.toEqual({ error: "NONCE_REPLAYED" });
  });

  it("6. ingests POST /api/relay/results, persists Pooya grade, sends 1 Telegram alert, and deduplicates repeat payload", async () => {
    const nowMs = tehranMs(2026, 12, 14, 11, 0);
    const mock = createMockFetch();

    // Baseline grades already initialized
    await repo.updateSettings({ transportMode: "PULL_RELAY", gradesInitialized: true }, nowMs);

    const gradeItem: PooyaGradeItem = {
      itemKey: "cs101:midterm",
      courseName: "هوش مصنوعی",
      instructor: "دکتر رضایی",
      title: "میان‌ترم",
      category: "exam",
      maxGrade: "20",
      gradeValue: "18.5",
      rowHash: "hash-midterm-18.5",
      updatedAt: nowMs,
    };

    const payload: RelayResultPayload = {
      jobKey: "pooya:grades",
      module: "pooya_grades",
      targetId: null,
      ok: true,
      fetchedAt: nowMs,
      data: [gradeItem],
    };

    const rawBody1 = JSON.stringify(payload);
    const headers1 = await buildSignedRelayHeaders(
      mockEnv.RELAY_AUTH_SECRET,
      nowMs,
      "relay-result-nonce-1",
      rawBody1,
    );

    const ctx1 = createExecutionContext();
    const res1 = await handleFetchRequest(
      new Request("https://bot.example.com/api/relay/results", {
        method: "POST",
        headers: headers1,
        body: rawBody1,
      }),
      mockEnv,
      ctx1,
      { nowMs, fetchImpl: mock.fetchImpl },
    );
    await waitOnExecutionContext(ctx1);

    expect(res1.status).toBe(200);
    await expect(res1.json()).resolves.toEqual({
      ok: true,
      alertsSent: 1,
      alertsSkipped: 0,
      circuitOpened: false,
    });

    const savedGrades = await snapshots.listPooyaGrades();
    expect(savedGrades).toHaveLength(1);
    expect(savedGrades[0]?.gradeValue).toBe("18.5");
    expect(mock.telegramCalls).toHaveLength(1);
    expect(String(mock.telegramCalls[0]?.body.text)).toContain("هوش مصنوعی");
    expect(String(mock.telegramCalls[0]?.body.text)).toContain("18.5");

    // Re-send same grade with fresh nonce -> no duplicate alert
    const headers2 = await buildSignedRelayHeaders(
      mockEnv.RELAY_AUTH_SECRET,
      nowMs + 5000,
      "relay-result-nonce-2",
      rawBody1,
    );

    const ctx2 = createExecutionContext();
    const res2 = await handleFetchRequest(
      new Request("https://bot.example.com/api/relay/results", {
        method: "POST",
        headers: headers2,
        body: rawBody1,
      }),
      mockEnv,
      ctx2,
      { nowMs: nowMs + 5000, fetchImpl: mock.fetchImpl },
    );
    await waitOnExecutionContext(ctx2);

    expect(res2.status).toBe(200);
    await expect(res2.json()).resolves.toEqual({
      ok: true,
      alertsSent: 0,
      alertsSkipped: 0,
      circuitOpened: false,
    });
    expect(mock.telegramCalls).toHaveLength(1);
  });

  it("routes only Pooya to the relay while keeping VU on the Worker", async () => {
    const nowMs = tehranMs(2026, 12, 14, 14, 35);
    await repo.updateSettings({ transportMode: "POOYA_RELAY" }, nowMs);
    await snapshots.upsertVuCourse({ courseId: "101", title: "Example",
      url: "https://vu.um.ac.ir/course/view.php?id=101", isMuted: false, initialized: false,
      lastCheckedAt: nowMs });
    const headers = await buildSignedRelayHeaders(mockEnv.RELAY_AUTH_SECRET, nowMs, "only-pooya", "");
    const response = await handleFetchRequest(
      new Request("https://bot.example.com/api/relay/jobs", { headers }),
      mockEnv, createExecutionContext(), { nowMs },
    );
    const payload = await response.json<{ jobs: { module: string }[]; vuCourses: unknown[] }>();
    expect(payload.jobs.map(j => j.module)).toEqual(["pooya_bundle"]);
    expect(payload.vuCourses).toEqual([]);
    const otherDevice = await buildSignedRelayHeaders(mockEnv.RELAY_AUTH_SECRET, nowMs, "second-device", "");
    const otherResponse = await handleFetchRequest(
      new Request("https://bot.example.com/api/relay/jobs", { headers: otherDevice }),
      mockEnv, createExecutionContext(), { nowMs },
    );
    expect((await otherResponse.json<{jobs: unknown[]}>()).jobs).toEqual([]);
    const hosts = new Set<string>();
    await runScheduledTick(mockEnv, { nowMs, delayMs: 0, fetchImpl: async input => {
      hosts.add(new URL(String(input)).hostname);
      return new Response(null, { status: 522 });
    } });
    expect([...hosts]).toEqual(["vu.um.ac.ir"]);
    expect((await repo.getSettings()).circuitState).toBe("CLOSED");
  });

  it("warns once after the grace period when relay never connected", async () => {
    const start = tehranMs(2026, 12, 14, 8, 0);
    await repo.updateSettings({ transportMode: "PULL_RELAY" }, start);
    const mock = createMockFetch();
    const tick = (hours: number) => runScheduledTick(mockEnv, {
      nowMs: start + hours * HOUR_MS, fetchImpl: mock.fetchImpl,
    });
    expect((await tick(1)).relayOfflineNotified).toBe(false);
    expect((await tick(7)).relayOfflineNotified).toBe(true);
    expect((await tick(8)).relayOfflineNotified).toBe(false);
  });

  it("7. runScheduledTick in PULL_RELAY sends reminders, notifies ONCE when relay offline > 6h without tripping CircuitBreaker", async () => {
    const nowMs = tehranMs(2026, 12, 14, 12, 0);
    const mock = createMockFetch();

    await repo.updateSettings(
      {
        transportMode: "PULL_RELAY",
        relayOfflineAlertHours: 6,
      },
      nowMs - 8 * HOUR_MS,
    );

    // Stale relay heartbeat (> 6h)
    await repo.touchRelayHeartbeat(nowMs - 7 * HOUR_MS);

    // Also add a due VU deadline reminder to verify local reminders still run in PULL_RELAY
    await snapshots.upsertVuCourse({
      courseId: "301",
      url: "https://vu.um.ac.ir/course/view.php?id=301",
      title: "پایگاه داده",
      isMuted: false,
      initialized: true,
      lastCheckedAt: nowMs - 8 * HOUR_MS,
    });
    await snapshots.upsertVuItems([
      {
        cmid: "9001",
        courseId: "301",
        moduleType: "assign",
        title: "پروژه SQL",
        url: "https://vu.um.ac.ir/mod/assign/view.php?id=9001",
        opensAt: null,
        dueAt: nowMs + 5 * HOUR_MS,
        submissionStatus: "new",
        contentHash: "h9001",
        firstSeenAt: nowMs - 8 * HOUR_MS,
        updatedAt: nowMs - 8 * HOUR_MS,
      },
    ]);

    const tick1 = await runScheduledTick(mockEnv, { nowMs, fetchImpl: mock.fetchImpl });
    expect(tick1.remindersSent).toBe(1);
    expect(tick1.relayOfflineNotified).toBe(true);
    expect(tick1.directSummary).toBeUndefined();

    // Only Telegram calls (1 reminder + 1 offline notice), zero UM portal HTTP calls
    expect(mock.calls.every((c) => c.url.startsWith("https://api.telegram.org/bot"))).toBe(true);
    expect(mock.telegramCalls).toHaveLength(2);
    expect(String(mock.telegramCalls[1]?.body.text)).toContain("رابط آی‌پی ایران");

    const settingsAfter = await repo.getSettings();
    expect(settingsAfter.circuitState).toBe("CLOSED");

    const relayAfter = await repo.getRelayState();
    expect(relayAfter.status).toBe("OFFLINE");
    expect(relayAfter.offlineAlertSentAt).toBe(nowMs);

    // 2nd tick -> does NOT resend offline notice or duplicate reminder
    const tick2 = await runScheduledTick(mockEnv, {
      nowMs: nowMs + 5 * 60_000,
      fetchImpl: mock.fetchImpl,
    });
    expect(tick2.remindersSent).toBe(0);
    expect(tick2.relayOfflineNotified).toBe(false);
    expect(mock.telegramCalls).toHaveLength(2);
  });

  it("8. runScheduledTick in DIRECT mode executes reminders and due portal jobs cleanly", async () => {
    const nowMs = tehranMs(2026, 12, 14, 15, 0);
    await repo.updateSettings(
      {
        transportMode: "DIRECT",
        gradesInitialized: true,
        enabledModules: {
          vu: false,
          pooyaFood: false,
          pooyaSchedule: false,
          pooyaGrades: true,
          pooyaAttendance: false,
        },
      },
      nowMs,
    );

    // Seed valid Pooya cookie so no OAuth redirect is needed
    await repo.saveEncryptedSession(
      "pooya",
      [
        {
          name: "PHPSESSID",
          value: "valid-sess",
          domain: "pooya.um.ac.ir",
          path: "/",
          expiresAt: nowMs + HOUR_MS,
        },
      ],
      mockEnv.SESSION_ENC_KEY,
      nowMs,
    );

    // Exam mode grades polling every 30 min outside coalesced windows
    await repo.updateSettings({ examMode: true }, nowMs);

    const fetchedUrls: string[] = [];
    const tgMessages: string[] = [];
    const fetchImpl: typeof fetch = async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      fetchedUrls.push(url);

      if (url.startsWith("https://api.telegram.org/bot")) {
        const body = init?.body ? (JSON.parse(String(init.body)) as { text?: string }) : {};
        if (body.text) tgMessages.push(body.text);
        return Response.json({ ok: true, result: { message_id: 700 } });
      }

      if (url.includes("PuyaMainFrame2.php")) {
        return new Response("<html><body>سال تحصیلی 1405-1406 نیمسال اول هفته زوج</body></html>", {
          status: 200,
          headers: { "content-type": "text/html; charset=utf-8" },
        });
      }

      if (url.includes("GradeItems.php")) {
        return new Response(
          `<html><body><table>
            <tr><th>درس</th><th>استاد</th><th>عنوان</th><th>دسته</th><th>بارم</th><th>نمره</th></tr>
            <tr><td>ساختمان داده</td><td>دکتر علوی</td><td>پایان ترم</td><td>آزمون</td><td>20</td><td>19.25</td></tr>
          </table></body></html>`,
          { status: 200, headers: { "content-type": "text/html; charset=utf-8" } },
        );
      }

      return new Response("Not Found", { status: 404 });
    };

    const tick = await runScheduledTick(mockEnv, {
      nowMs,
      fetchImpl,
      delayMs: 0,
    });

    expect(tick.relayOfflineNotified).toBe(false);
    expect(tick.directSummary).toBeDefined();
    expect(tick.directSummary?.lockAcquired).toBe(true);
    expect(tick.directSummary?.jobsPlanned).toBe(1);
    expect(tick.directSummary?.jobsExecuted).toBe(1);
    expect(tick.directSummary?.alertsEmitted).toBe(1);
    expect(tick.directSummary?.circuitOpened).toBe(false);

    expect(fetchedUrls.some((u) => u.includes("GradeItems.php"))).toBe(true);
    expect(tgMessages).toHaveLength(1);
    expect(tgMessages[0]).toContain("ساختمان داده");
    expect(tgMessages[0]).toContain("19.25");
  });

  it("9. enforces POST /api/relay/results 2MB body cap (413), payload validation (400), and resets OFFLINE status on reconnect", async () => {
    const nowMs = tehranMs(2026, 12, 14, 16, 0);

    // Put relay into OFFLINE state
    await repo.touchRelayHeartbeat(nowMs - 8 * HOUR_MS);
    await repo.markRelayOfflineNotified(nowMs - HOUR_MS);
    expect((await repo.getRelayState()).status).toBe("OFFLINE");

    // Oversized body (> 2 MB) -> 413
    const hugeBody = "a".repeat(2 * 1024 * 1024 + 50);
    const ctx413 = createExecutionContext();
    const res413 = await handleFetchRequest(
      new Request("https://bot.example.com/api/relay/results", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: hugeBody,
      }),
      mockEnv,
      ctx413,
      { nowMs },
    );
    await waitOnExecutionContext(ctx413);
    expect(res413.status).toBe(413);

    // Malformed payload (missing required fields, valid HMAC) -> 400
    const badPayload = JSON.stringify({ jobKey: "x" });
    const badHeaders = await buildSignedRelayHeaders(
      mockEnv.RELAY_AUTH_SECRET,
      nowMs,
      "nonce-bad-payload",
      badPayload,
    );
    const ctx400 = createExecutionContext();
    const res400 = await handleFetchRequest(
      new Request("https://bot.example.com/api/relay/results", {
        method: "POST",
        headers: badHeaders,
        body: badPayload,
      }),
      mockEnv,
      ctx400,
      { nowMs },
    );
    await waitOnExecutionContext(ctx400);
    expect(res400.status).toBe(400);

    // Valid authenticated request resets OFFLINE -> ONLINE and clears offlineAlertSentAt
    const relayAfter = await repo.getRelayState();
    expect(relayAfter.status).toBe("ONLINE");
    expect(relayAfter.offlineAlertSentAt).toBeNull();
  });

  it("10. blocks queued manual jobs on GET /api/relay/jobs when circuit is OPEN or transportMode is DIRECT, and rejects unknown POST /api/relay/results module with 400", async () => {
    const nowMs = tehranMs(2026, 12, 14, 17, 0);

    await repo.upsertJob({
      jobKey: "manual:pooya_grades",
      module: "pooya_grades",
      targetId: null,
      nextRunAt: nowMs - 1000,
      lastRunAt: null,
      lastStatus: "queued",
      consecutiveFailures: 0,
    });
    await snapshots.upsertVuCourse({
      courseId: "404",
      url: "https://vu.um.ac.ir/course/view.php?id=404",
      title: "سیستم عامل",
      isMuted: false,
      initialized: true,
      lastCheckedAt: nowMs - 2 * HOUR_MS,
    });

    // Case A: PULL_RELAY with circuitState === "OPEN" -> returns empty jobs & vuCourses
    await repo.updateSettings(
      {
        transportMode: "PULL_RELAY",
        circuitState: "OPEN",
        circuitReason: "CAPTCHA: blocked",
        pooyaFoodMenuUrl: "https://pooya.um.ac.ir/nutrition/CustomMenu.php",
      },
      nowMs,
    );

    const openHeaders = await buildSignedRelayHeaders(
      mockEnv.RELAY_AUTH_SECRET,
      nowMs,
      "nonce-circuit-open",
      "",
    );
    const ctxOpen = createExecutionContext();
    const resOpen = await handleFetchRequest(
      new Request("https://bot.example.com/api/relay/jobs", { headers: openHeaders }),
      mockEnv,
      ctxOpen,
      { nowMs },
    );
    await waitOnExecutionContext(ctxOpen);
    expect(resOpen.status).toBe(200);
    await expect(resOpen.json()).resolves.toEqual({
      ok: true,
      serverTime: nowMs,
      jobs: [],
      vuCourses: [],
      customUrls: {
        pooyaFoodMenuUrl: "https://pooya.um.ac.ir/nutrition/CustomMenu.php",
        pooyaFoodReserveUrl: null,
        pooyaAttendanceUrl: null,
      },
    });

    // Case B: transportMode === "DIRECT" with circuitState === "CLOSED" -> returns empty jobs & vuCourses
    await repo.updateSettings(
      {
        transportMode: "DIRECT",
        circuitState: "CLOSED",
        circuitReason: null,
      },
      nowMs,
    );

    const directHeaders = await buildSignedRelayHeaders(
      mockEnv.RELAY_AUTH_SECRET,
      nowMs,
      "nonce-direct-mode",
      "",
    );
    const ctxDirect = createExecutionContext();
    const resDirect = await handleFetchRequest(
      new Request("https://bot.example.com/api/relay/jobs", { headers: directHeaders }),
      mockEnv,
      ctxDirect,
      { nowMs },
    );
    await waitOnExecutionContext(ctxDirect);
    expect(resDirect.status).toBe(200);
    await expect(resDirect.json()).resolves.toEqual({
      ok: true,
      serverTime: nowMs,
      jobs: [],
      vuCourses: [],
      customUrls: {
        pooyaFoodMenuUrl: "https://pooya.um.ac.ir/nutrition/CustomMenu.php",
        pooyaFoodReserveUrl: null,
        pooyaAttendanceUrl: null,
      },
    });

    // Case C: unknown snapshot module on POST /api/relay/results returns HTTP 400 (not 500)
    const unknownModuleBody = JSON.stringify({
      jobKey: "manual:unknown",
      module: "pooya_nonexistent_module",
      targetId: null,
      ok: true,
      fetchedAt: nowMs,
      data: {},
    });
    const unknownModHeaders = await buildSignedRelayHeaders(
      mockEnv.RELAY_AUTH_SECRET,
      nowMs,
      "nonce-unknown-module",
      unknownModuleBody,
    );
    const ctxUnknown = createExecutionContext();
    const resUnknown = await handleFetchRequest(
      new Request("https://bot.example.com/api/relay/results", {
        method: "POST",
        headers: unknownModHeaders,
        body: unknownModuleBody,
      }),
      mockEnv,
      ctxUnknown,
      { nowMs },
    );
    await waitOnExecutionContext(ctxUnknown);
    expect(resUnknown.status).toBe(400);
    await expect(resUnknown.json()).resolves.toEqual({ error: "Invalid relay result payload" });
  });
});
