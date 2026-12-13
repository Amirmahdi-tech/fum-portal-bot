/// <reference types="vite/client" />
import { createExecutionContext, waitOnExecutionContext } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { runRelayCycle } from "../../relay/agent";
import { BotRepository } from "../../src/db/repository";
import { SnapshotRepository } from "../../src/db/snapshots";
import { handleFetchRequest, runScheduledTick } from "../../src/index";
import type { TelegramUpdate } from "../../src/telegram/api";
import pooyaAttendanceHtml from "../fixtures/pooya-attendance.html?raw";
import pooyaFoodMenuHtml from "../fixtures/pooya-food-menu.html?raw";
import pooyaFoodReservationsHtml from "../fixtures/pooya-food-reservations.html?raw";
import pooyaGradesHtml from "../fixtures/pooya-grades.html?raw";
import pooyaMainframeHtml from "../fixtures/pooya-mainframe.html?raw";
import pooyaScheduleHtml from "../fixtures/pooya-schedule.html?raw";
import vuActionEventsJson from "../fixtures/vu-action-events.json?raw";
import vuAssignIndexHtml from "../fixtures/vu-assign-index.html?raw";
import vuCourseHtml from "../fixtures/vu-course.html?raw";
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
const MIN_MS = 60_000;

function tehranMs(gy: number, gm: number, gd: number, hour: number, minute: number): number {
  return Date.UTC(gy, gm - 1, gd, hour, minute, 0) - TEHRAN_OFFSET_MS;
}

function makeBase64Key(fillByte = 0x33): string {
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

const DEFAULT_VU_DASHBOARD_HTML = `<!DOCTYPE html>
<html dir="rtl" lang="fa">
<head><meta charset="utf-8"><title>داشبورد VU</title></head>
<body>
  <script>
    M.cfg = {"sesskey":"vu_sesskey_e2e","wwwroot":"https://vu.um.ac.ir"};
  </script>
  <div class="dashboard-card-deck">
    <a href="https://vu.um.ac.ir/course/view.php?id=456">مبانی برنامه‌سازی</a>
  </div>
</body>
</html>`;

const OAUTH_LOGIN_FORM_HTML = `<!DOCTYPE html>
<html dir="rtl" lang="fa">
<head><meta charset="utf-8"><title>ورود یکپارچه دانشگاه فردوسی</title></head>
<body>
  <form id="login-form" method="post" action="/openapi-oauth/login">
    <input type="hidden" name="_csrf" value="csrf_e2e_token" />
    <input type="text" name="username" id="username" />
    <input type="password" name="password" id="password" />
    <button type="submit">ورود</button>
  </form>
  <script>
    function refreshCaptcha() {
      var dummy = '<input name="captcha" />';
      return dummy;
    }
  </script>
</body>
</html>`;

const OAUTH_CAPTCHA_HTML = `<!DOCTYPE html>
<html dir="rtl" lang="fa">
<head><meta charset="utf-8"><title>ورود یکپارچه</title></head>
<body>
  <form id="login-form" method="post" action="/openapi-oauth/login">
    <input type="hidden" name="_csrf" value="csrf_captcha_token" />
    <input type="text" name="username" />
    <input type="password" name="password" />
    <img id="captcha-img" src="/openapi-oauth/captcha?t=99" />
    <input type="text" name="captcha" id="captcha" />
    <button type="submit">ورود</button>
  </form>
</body>
</html>`;

interface TelegramCall {
  method: string;
  body: Record<string, unknown>;
}

interface PortalCall {
  url: string;
  method: string;
}

interface MockWorldState {
  pooyaMainframe: string;
  pooyaSchedule: string;
  pooyaFoodMenu: string;
  pooyaFoodReserve: string;
  pooyaGrades: string;
  pooyaAttendance: string;
  vuDashboard: string;
  vuCoursesPayload: string;
  vuActionEvents: string;
  vuCourseHtml: string;
  vuAssignIndexHtml: string;
  oauthCaptchaMode: boolean;
}

function createMockUniversityWorld(overrides?: Partial<MockWorldState>): {
  state: MockWorldState;
  fetchImpl: typeof fetch;
  portalCalls: PortalCall[];
  telegramCalls: TelegramCall[];
  sentMessages: Array<{ text: string; replyMarkup?: unknown }>;
  editedMessages: Array<{ messageId: number; text: string }>;
} {
  const state: MockWorldState = {
    pooyaMainframe: pooyaMainframeHtml,
    pooyaSchedule: pooyaScheduleHtml,
    pooyaFoodMenu: pooyaFoodMenuHtml,
    pooyaFoodReserve: pooyaFoodReservationsHtml,
    pooyaGrades: pooyaGradesHtml,
    pooyaAttendance: pooyaAttendanceHtml,
    vuDashboard: DEFAULT_VU_DASHBOARD_HTML,
    vuCoursesPayload: JSON.stringify([
      {
        error: false,
        data: {
          courses: [
            {
              id: 456,
              fullname: "مبانی برنامه‌سازی",
              viewurl: "https://vu.um.ac.ir/course/view.php?id=456",
            },
          ],
        },
      },
    ]),
    vuActionEvents: vuActionEventsJson,
    vuCourseHtml,
    vuAssignIndexHtml,
    oauthCaptchaMode: false,
    ...overrides,
  };

  const portalCalls: PortalCall[] = [];
  const telegramCalls: TelegramCall[] = [];
  const sentMessages: Array<{ text: string; replyMarkup?: unknown }> = [];
  const editedMessages: Array<{ messageId: number; text: string }> = [];
  let nextTgMsgId = 1000;

  const hasCookie = (headers: Headers, cookieName: string): boolean => {
    const cookieHeader = headers.get("Cookie") ?? "";
    return cookieHeader.includes(`${cookieName}=`);
  };

  const fetchImpl: typeof fetch = async (input, init) => {
    const urlStr =
      typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const method = (init?.method ?? (input instanceof Request ? input.method : "GET")).toUpperCase();
    const headers = new Headers(init?.headers);

    if (urlStr.startsWith("https://api.telegram.org/bot")) {
      const tgMethod = urlStr.split("/").pop() ?? "";
      const bodyStr = init?.body ? String(init.body) : "{}";
      const parsedBody = JSON.parse(bodyStr) as Record<string, unknown>;
      telegramCalls.push({ method: tgMethod, body: parsedBody });

      if (tgMethod === "sendMessage") {
        nextTgMsgId += 1;
        sentMessages.push({
          text: String(parsedBody.text ?? ""),
          replyMarkup: parsedBody.reply_markup,
        });
        return Response.json({ ok: true, result: { message_id: nextTgMsgId } });
      }
      if (tgMethod === "editMessageText") {
        editedMessages.push({
          messageId: Number(parsedBody.message_id ?? 0),
          text: String(parsedBody.text ?? ""),
        });
        return Response.json({ ok: true, result: true });
      }
      return Response.json({ ok: true, result: true });
    }

    portalCalls.push({ url: urlStr, method });
    const parsedUrl = new URL(urlStr);
    const host = parsedUrl.hostname.toLowerCase();
    const pathname = parsedUrl.pathname;

    // OAuth SSO Server
    if (host === "oauth.um.ac.ir") {
      if (state.oauthCaptchaMode) {
        return new Response(OAUTH_CAPTCHA_HTML, {
          status: 200,
          headers: { "content-type": "text/html; charset=utf-8" },
        });
      }

      if (method === "GET") {
        const target = parsedUrl.searchParams.get("target") ?? "pooya";
        if (hasCookie(headers, "UM_SSO")) {
          const dest =
            target === "vu"
              ? "https://vu.um.ac.ir/admin/oauth2callback.php?oauth_token=ok"
              : "https://pooya.um.ac.ir/gateway/PuyaMainFrame2.php?oauth_token=ok";
          return new Response(null, {
            status: 302,
            headers: { Location: dest },
          });
        }
        return new Response(
          OAUTH_LOGIN_FORM_HTML.replace(
            "/openapi-oauth/login",
            `/openapi-oauth/login?target=${target}`,
          ),
          {
            status: 200,
            headers: { "content-type": "text/html; charset=utf-8" },
          },
        );
      }

      if (method === "POST") {
        const target = parsedUrl.searchParams.get("target") ?? "pooya";
        const bodyText = init?.body ? String(init.body) : "";
        if (!bodyText.includes("username=") || !bodyText.includes("password=")) {
          return new Response(OAUTH_LOGIN_FORM_HTML, {
            status: 200,
            headers: { "content-type": "text/html; charset=utf-8" },
          });
        }

        const dest =
          target === "vu"
            ? "https://vu.um.ac.ir/admin/oauth2callback.php?oauth_token=ok"
            : "https://pooya.um.ac.ir/gateway/PuyaMainFrame2.php?oauth_token=ok";
        return new Response(null, {
          status: 302,
          headers: {
            Location: dest,
            "Set-Cookie": "UM_SSO=sso_valid_token; Domain=.um.ac.ir; Path=/; Secure",
          },
        });
      }
    }

    // Pooya Portal
    if (host === "pooya.um.ac.ir") {
      if (parsedUrl.searchParams.get("oauth_token") === "ok") {
        return new Response(null, {
          status: 302,
          headers: {
            Location: "https://pooya.um.ac.ir/gateway/PuyaMainFrame2.php",
            "Set-Cookie": "PHPSESSID=pooya_sess_ok; Domain=pooya.um.ac.ir; Path=/; Secure",
          },
        });
      }
      if (!hasCookie(headers, "PHPSESSID")) {
        return new Response(null, {
          status: 302,
          headers: {
            Location: "https://oauth.um.ac.ir/openapi-oauth/authorize?target=pooya",
          },
        });
      }

      if (pathname === "/gateway/PuyaMainFrame2.php" || pathname === "/") {
        return new Response(state.pooyaMainframe, {
          status: 200,
          headers: { "content-type": "text/html; charset=utf-8" },
        });
      }
      if (pathname.includes("ShowStSchedule.php")) {
        return new Response(state.pooyaSchedule, {
          status: 200,
          headers: { "content-type": "text/html; charset=utf-8" },
        });
      }
      if (pathname.includes("MealProgramPage.php")) {
        return new Response(state.pooyaFoodMenu, {
          status: 200,
          headers: { "content-type": "text/html; charset=utf-8" },
        });
      }
      if (pathname.includes("ViewReserves.php")) {
        return new Response(state.pooyaFoodReserve, {
          status: 200,
          headers: { "content-type": "text/html; charset=utf-8" },
        });
      }
      if (pathname.includes("GradeItems.php")) {
        return new Response(state.pooyaGrades, {
          status: 200,
          headers: { "content-type": "text/html; charset=utf-8" },
        });
      }
      if (pathname.includes("AbsReport.php")) {
        return new Response(state.pooyaAttendance, {
          status: 200,
          headers: { "content-type": "text/html; charset=utf-8" },
        });
      }
    }

    // VU Moodle LMS
    if (host === "vu.um.ac.ir") {
      if (pathname === "/admin/oauth2callback.php" && parsedUrl.searchParams.get("oauth_token") === "ok") {
        return new Response(null, {
          status: 302,
          headers: {
            Location: "https://vu.um.ac.ir/my/",
            "Set-Cookie": "MoodleSession=vu_sess_ok; Domain=vu.um.ac.ir; Path=/; Secure",
          },
        });
      }
      if (!hasCookie(headers, "MoodleSession")) {
        return new Response(null, {
          status: 302,
          headers: {
            Location: "https://oauth.um.ac.ir/openapi-oauth/authorize?target=vu",
          },
        });
      }

      if (pathname === "/my/" || pathname === "/login/index.php") {
        return new Response(state.vuDashboard, {
          status: 200,
          headers: { "content-type": "text/html; charset=utf-8" },
        });
      }
      if (pathname === "/lib/ajax/service.php") {
        const info = parsedUrl.searchParams.get("info") ?? "";
        if (info === "core_course_get_enrolled_courses_by_timeline_classification") {
          return new Response(state.vuCoursesPayload, {
            status: 200,
            headers: { "content-type": "application/json; charset=utf-8" },
          });
        }
        if (info === "core_calendar_get_action_events_by_timesort") {
          return new Response(state.vuActionEvents, {
            status: 200,
            headers: { "content-type": "application/json; charset=utf-8" },
          });
        }
      }
      if (pathname === "/course/view.php") {
        return new Response(state.vuCourseHtml, {
          status: 200,
          headers: { "content-type": "text/html; charset=utf-8" },
        });
      }
      if (pathname === "/mod/assign/index.php") {
        return new Response(state.vuAssignIndexHtml, {
          status: 200,
          headers: { "content-type": "text/html; charset=utf-8" },
        });
      }
    }

    return new Response("Not Found", { status: 404 });
  };

  return { state, fetchImpl, portalCalls, telegramCalls, sentMessages, editedMessages };
}

async function dispatchTelegramWebhook(
  mockEnv: Env,
  fetchImpl: typeof fetch,
  update: TelegramUpdate,
  nowMs: number,
): Promise<Response> {
  const ctx = createExecutionContext();
  const res = await handleFetchRequest(
    new Request("https://fum-bot.example.workers.dev/telegram/webhook", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Telegram-Bot-Api-Secret-Token": mockEnv.TG_WEBHOOK_SECRET,
      },
      body: JSON.stringify(update),
    }),
    mockEnv,
    ctx,
    { nowMs, fetchImpl },
  );
  await waitOnExecutionContext(ctx);
  return res;
}

let updateSeq = 1;

function makeMessageUpdate(text: string, chatId = 777001): TelegramUpdate {
  updateSeq += 1;
  return {
    update_id: updateSeq,
    message: {
      message_id: 100 + updateSeq,
      date: 1_765_000_000,
      chat: { id: chatId, type: "private" },
      from: { id: chatId, first_name: "Student" },
      text,
    },
  };
}

function makeCallbackUpdate(data: string, messageId = 500, chatId = 777001): TelegramUpdate {
  updateSeq += 1;
  return {
    update_id: updateSeq,
    callback_query: {
      id: `cb_${updateSeq}`,
      from: { id: chatId, first_name: "Student" },
      message: {
        message_id: messageId,
        date: 1_765_000_000,
        chat: { id: chatId, type: "private" },
      },
      data,
    },
  };
}

/**
 * Runs morning (07:35) + evening (20:35) ticks on Saturday 2026-12-12 (start of the week,
 * >48h before fixture deadlines) so all 7 D1 snapshots (`term`, `schedule`, `food`, `grades`,
 * `attendance`, `vu_courses`, `vu_items`) initialize cleanly with zero spam alerts.
 */
async function runFullBaselineSync(
  mockEnv: Env,
  fetchImpl: typeof fetch,
): Promise<void> {
  const satMorning = tehranMs(2026, 12, 12, 7, 35);
  await runScheduledTick(mockEnv, { nowMs: satMorning, fetchImpl, delayMs: 0 });

  const satEvening = tehranMs(2026, 12, 12, 20, 35);
  await runScheduledTick(mockEnv, { nowMs: satEvening, fetchImpl, delayMs: 0 });
}

describe("End-to-End Lifecycle Verification Suite (Miniflare D1)", () => {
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
      TG_BOT_TOKEN: "123456:E2E_BOT_TOKEN",
      TG_WEBHOOK_SECRET: "e2e-webhook-secret",
      ALLOWED_CHAT_ID: "777001",
      UM_USERNAME: "401123456",
      UM_PASSWORD: "E2ePassword!2026",
      SESSION_ENC_KEY: makeBase64Key(),
      RELAY_AUTH_SECRET: "e2e-relay-auth-secret",
    };
  });

  it("keeps grades available and explains expired dining access without wiping reservations", async () => {
    const world = createMockUniversityWorld();
    const menu = world.state.pooyaFoodMenu;
    world.state.pooyaFoodMenu = "<p>تاریخ اعتبار شما تا ۱۴۰۵-۰۹-۲۰ بوده است</p>";
    await runFullBaselineSync(mockEnv, world.fetchImpl);
    expect((await snapshots.listPooyaGrades()).length).toBeGreaterThan(0);
    expect((await repo.getSettings()).circuitState).toBe("CLOSED");
    expect((await repo.getSettings()).foodInitialized).toBe(false);
    const nowMs = tehranMs(2026, 12, 13, 7, 35);
    await dispatchTelegramWebhook(mockEnv, world.fetchImpl, makeMessageUpdate("/food"), nowMs);
    expect(world.sentMessages.at(-1)?.text).toContain("۱۴۰۵/۰۹/۲۰");
    world.state.pooyaFoodMenu = menu;
    await runScheduledTick(mockEnv, { nowMs, fetchImpl: world.fetchImpl, delayMs: 0 });
    expect((await repo.getSettings()).foodExpiredOn).toBeNull();
    const prior = await snapshots.listFoodReservations();
    expect(prior.length).toBeGreaterThan(0);
    world.state.pooyaFoodMenu = "تاریخ اعتبار شما تا ۱۴۰۵-۰۹-۲۰ بوده است";
    await runScheduledTick(mockEnv, { nowMs: nowMs + 86_400_000, fetchImpl: world.fetchImpl, delayMs: 0 });
    expect(await snapshots.listFoodReservations()).toEqual(prior);
  });

  it("Scenario 1: Initial Baseline Sync populates all D1 snapshots with ZERO spam alerts and answers Telegram commands", async () => {
    const world = createMockUniversityWorld();

    await runFullBaselineSync(mockEnv, world.fetchImpl);

    // Zero spam notifications emitted on initial baseline sync
    expect(world.sentMessages).toHaveLength(0);
    expect(world.telegramCalls).toHaveLength(0);

    // All D1 snapshots are populated and initialized
    const settings = await repo.getSettings();
    expect(settings.foodInitialized).toBe(true);
    expect(settings.gradesInitialized).toBe(true);
    expect(settings.attendanceInitialized).toBe(true);
    expect(settings.scheduleInitialized).toBe(true);

    const term = await snapshots.getPooyaTermState();
    expect(term?.currentParity).toBe("even");
    expect(term?.eduYear).toBe("1405-1404");

    expect(await snapshots.listPooyaSchedule()).toHaveLength(4);
    expect((await snapshots.listFoodMenu()).length).toBeGreaterThanOrEqual(4);
    expect((await snapshots.listFoodReservations()).length).toBeGreaterThanOrEqual(2);
    expect(await snapshots.listPooyaGrades()).toHaveLength(4);
    expect(await snapshots.listPooyaAttendance()).toHaveLength(3);

    const courses = await snapshots.listVuCourses(true);
    expect(courses).toHaveLength(1);
    expect(courses[0]?.initialized).toBe(true);
    expect((await snapshots.listVuItemsByCourse("456")).length).toBe(6);

    // All 6 student Telegram commands return formatted Persian responses immediately from D1
    const cmdNow = tehranMs(2026, 12, 14, 21, 0);
    const commands = ["/today", "/schedule", "/food", "/grades", "/attendance", "/deadlines"];
    for (const cmd of commands) {
      const res = await dispatchTelegramWebhook(mockEnv, world.fetchImpl, makeMessageUpdate(cmd), cmdNow);
      expect(res.status).toBe(200);
    }

    expect(world.sentMessages).toHaveLength(6);
    expect(world.sentMessages[0]?.text).toContain("مبانی برنامه‌سازی");
    expect(world.sentMessages[1]?.text).toContain("برنامه کلاسی هفته جاری");
    expect(world.sentMessages[2]?.text).toContain("سلف یاس");
    const gradeKeys = world.sentMessages[3]?.replyMarkup as {
      inline_keyboard: Array<Array<{ text: string; callback_data: string }>>;
    };
    const course = gradeKeys.inline_keyboard.flat().find((b) => b.text.includes("مبانی برنامه‌سازی"));
    expect(course?.callback_data).toMatch(/^cmd:grades:/);
    await dispatchTelegramWebhook(
      mockEnv,
      world.fetchImpl,
      makeCallbackUpdate(course!.callback_data),
      cmdNow,
    );
    expect(world.editedMessages.at(-1)?.text).toContain("مبانی برنامه‌سازی");
    expect(world.editedMessages.at(-1)?.text).toContain("۱۸.۵");
    expect(world.sentMessages[4]?.text).toContain("مبانی برنامه‌سازی");
    expect(world.sentMessages[5]?.text).toContain("آزمون میان‌ترم");
  });

  it("Scenario 2: Weekly Food Lifecycle (Tue 14:30 open -> no 15:00/16:05 dupes -> Wed 20:05 unreserved -> reserved day 07:50 & 11:35)", async () => {
    const currentWeekOnlyMenuHtml = `<!DOCTYPE html><html dir="rtl" lang="fa"><body>
      <table>
        <tr><th>تاریخ</th><th>روز</th><th>وعده</th><th>سلف / محل</th><th>برنامه غذا</th><th>قیمت</th></tr>
        <tr><td>۱۴۰۵/۰۹/۲۴</td><td>سه‌شنبه</td><td>ناهار</td><td>سلف یاس</td><td>قورمه‌سبزی با برنج</td><td>۱۵۰۰۰۰</td></tr>
      </table>
    </body></html>`;
    const currentWeekOnlyReserveHtml = `<!DOCTYPE html><html dir="rtl" lang="fa"><body>
      <table>
        <tr><th>تاریخ</th><th>وعده</th><th>سلف</th><th>غذا</th><th>وضعیت</th></tr>
        <tr><td>۱۴۰۵/۰۹/۲۴</td><td>ناهار</td><td>سلف یاس</td><td>قورمه‌سبزی با برنج</td><td>رزرو شده</td></tr>
      </table>
    </body></html>`;

    const world = createMockUniversityWorld({
      pooyaFoodMenu: currentWeekOnlyMenuHtml,
      pooyaFoodReserve: currentWeekOnlyReserveHtml,
    });
    await repo.updateSettings(
      {
        enabledModules: {
          vu: false,
          pooyaFood: true,
          pooyaSchedule: true,
          pooyaGrades: true,
          pooyaAttendance: true,
        },
      },
      tehranMs(2026, 12, 12, 7, 0),
    );

    await runFullBaselineSync(mockEnv, world.fetchImpl);
    expect(world.sentMessages).toHaveLength(0);

    // Tuesday 2026-12-15 (1405/09/24) 14:30 Tehran: next week (1405/09/28..1405/10/04) opens!
    world.state.pooyaFoodMenu = `<!DOCTYPE html><html dir="rtl" lang="fa"><body>
      <table>
        <tr><th>تاریخ</th><th>روز</th><th>وعده</th><th>سلف / محل</th><th>برنامه غذا</th><th>قیمت</th></tr>
        <tr><td>۱۴۰۵/۰۹/۲۴</td><td>سه‌شنبه</td><td>ناهار</td><td>سلف یاس</td><td>قورمه‌سبزی با برنج</td><td>۱۵۰۰۰۰</td></tr>
        <tr><td>۱۴۰۵/۰۹/۲۸</td><td>شنبه</td><td>ناهار</td><td>سلف یاس</td><td>جوجه کباب</td><td>۱۹۰۰۰۰</td></tr>
        <tr><td>۱۴۰۵/۰۹/۲۹</td><td>یکشنبه</td><td>ناهار</td><td>سلف یاس</td><td>چلوکباب کوبیده</td><td>۲۰۰۰۰۰</td></tr>
        <tr><td>۱۴۰۵/۰۹/۲۸</td><td>شنبه</td><td>ناهار</td><td>سلف فجر</td><td>ماکارونی</td><td>۱۲۰۰۰۰</td></tr>
        <tr><td>۱۴۰۵/۰۹/۲۸</td><td>شنبه</td><td>شام</td><td>سلف یاس</td><td>عدسی</td><td>۹۰۰۰۰</td></tr>
      </table>
    </body></html>`;

    const tue1430 = tehranMs(2026, 12, 15, 14, 30);
    await runScheduledTick(mockEnv, { nowMs: tue1430, fetchImpl: world.fetchImpl, delayMs: 0 });

    expect(world.sentMessages).toHaveLength(1);
    const tueAlert = world.sentMessages[0]!.text;
    expect(tueAlert).toContain("سلف یاس");
    expect(tueAlert).toContain("جوجه کباب");
    expect(tueAlert).toContain("چلوکباب کوبیده");
    expect(tueAlert).not.toContain("ماکارونی");
    expect(tueAlert).not.toContain("عدسی");

    // Tuesday 15:00 Tehran: planner sees next week's menu already in D1 and does NOT re-poll pooya_food
    world.portalCalls.length = 0;
    const tue1500 = tehranMs(2026, 12, 15, 15, 0);
    await runScheduledTick(mockEnv, { nowMs: tue1500, fetchImpl: world.fetchImpl, delayMs: 0 });
    expect(world.portalCalls.some((c) => c.url.includes("MealProgramPage.php"))).toBe(false);
    expect(world.sentMessages).toHaveLength(1);

    // Tuesday 16:05 Tehran: backup reminder is deduplicated by pooya:food:tue_open:1405/09/28
    const tue1605 = tehranMs(2026, 12, 15, 16, 5);
    const tueBackupRes = await runScheduledTick(mockEnv, {
      nowMs: tue1605,
      fetchImpl: world.fetchImpl,
      delayMs: 0,
    });
    expect(tueBackupRes.remindersSent).toBe(0);
    expect(world.sentMessages).toHaveLength(1);

    // Student reserves Saturday 1405/09/28 ONLY, leaving Sunday 1405/09/29 unreserved
    world.state.pooyaFoodReserve = `<!DOCTYPE html><html dir="rtl" lang="fa"><body>
      <table>
        <tr><th>تاریخ</th><th>وعده</th><th>سلف</th><th>غذا</th><th>وضعیت</th></tr>
        <tr><td>۱۴۰۵/۰۹/۲۸</td><td>ناهار</td><td>سلف یاس</td><td>جوجه کباب</td><td>رزرو شده</td></tr>
      </table>
    </body></html>`;

    // Wednesday 2026-12-16 07:35 Tehran morning window syncs updated reservation
    const wed0735 = tehranMs(2026, 12, 16, 7, 35);
    await runScheduledTick(mockEnv, { nowMs: wed0735, fetchImpl: world.fetchImpl, delayMs: 0 });

    // Wednesday 2026-12-16 20:05 Tehran: unreserved reminder flags 1405/09/29 only
    const wed2005 = tehranMs(2026, 12, 16, 20, 5);
    await runScheduledTick(mockEnv, { nowMs: wed2005, fetchImpl: world.fetchImpl, delayMs: 0 });

    expect(world.sentMessages).toHaveLength(2);
    const wedAlert = world.sentMessages[1]!.text;
    expect(wedAlert).toContain("رزرو نشده");
    expect(wedAlert).toContain("1405/09/29");
    expect(wedAlert).not.toContain("1405/09/28");

    // Reserved Saturday 2026-12-19 (1405/09/28): 07:50 morning briefing & 11:35 pre-lunch reminder
    const sat0750 = tehranMs(2026, 12, 19, 7, 50);
    await runScheduledTick(mockEnv, { nowMs: sat0750, fetchImpl: world.fetchImpl, delayMs: 0 });
    expect(world.sentMessages).toHaveLength(3);
    expect(world.sentMessages[2]!.text).toContain("سلف یاس");
    expect(world.sentMessages[2]!.text).toContain("جوجه کباب");

    const sat1135 = tehranMs(2026, 12, 19, 11, 35);
    await runScheduledTick(mockEnv, { nowMs: sat1135, fetchImpl: world.fetchImpl, delayMs: 0 });
    expect(world.sentMessages).toHaveLength(4);
    expect(world.sentMessages[3]!.text).toContain("یادآوری ناهار امروز");
    expect(world.sentMessages[3]!.text).toContain("سلف یاس");
    expect(world.sentMessages[3]!.text).toContain("جوجه کباب");
  });

  it("Scenario 3: Thursday evening flips current Even parity to next week's Odd-filtered schedule", async () => {
    const world = createMockUniversityWorld();

    await runFullBaselineSync(mockEnv, world.fetchImpl);
    expect(world.sentMessages).toHaveLength(0);

    // Thursday 2026-12-17 20:05 Tehran (same Iranian week as 2026-12-14 -> current = even, next = odd)
    const thu2005 = tehranMs(2026, 12, 17, 20, 5);
    await runScheduledTick(mockEnv, { nowMs: thu2005, fetchImpl: world.fetchImpl, delayMs: 0 });

    expect(world.sentMessages).toHaveLength(1);
    const weeklyMsg = world.sentMessages[0]!.text;
    expect(weeklyMsg).toContain("هفته فرد");
    expect(weeklyMsg).toContain("ریاضی عمومی 1");
    expect(weeklyMsg).toContain("شبکه‌های کامپیوتری");
    expect(weeklyMsg).not.toContain("مبانی برنامه‌سازی");
  });

  it("Scenario 4: VU new PDF + new assignment + 6h reminder + submitted silencing before 1h stage", async () => {
    const world = createMockUniversityWorld();

    await runFullBaselineSync(mockEnv, world.fetchImpl);
    expect(world.sentMessages).toHaveLength(0);

    // Pick t1 on Wednesday 2026-12-16 10:00 Tehran (1405/09/25, 10:00); assignment due at 15:30 (5.5h later)
    const t1 = tehranMs(2026, 12, 16, 10, 0);
    const dueAt = t1 + 5.5 * HOUR_MS; // 2026-12-16 15:30 Tehran = 1405/09/25, 15:30

    world.state.vuCourseHtml = vuCourseHtml.replace(
      "</ul>\n            </div>\n          </li>\n        </ul>",
      `                <li class="activity activity-wrapper modtype_resource" id="module-1010" data-id="1010">
                  <div class="activity-item" data-activityname="اسلاید جلسه دوم (PDF)">
                    <div class="activityname">
                      <a href="/mod/resource/view.php?id=1010" class="aalink">
                        <span class="instancename">اسلاید جلسه دوم (PDF)<span class="accesshide"> فایل</span></span>
                      </a>
                    </div>
                  </div>
                </li>
                <li class="activity activity-wrapper modtype_assign" id="module-1011" data-id="1011">
                  <div class="activity-item" data-activityname="تمرین چهارم">
                    <div class="activityname">
                      <a href="/mod/assign/view.php?id=1011" class="aalink">
                        <span class="instancename">تمرین چهارم<span class="accesshide"> تکلیف</span></span>
                      </a>
                    </div>
                    <div data-region="activity-dates" class="activity-dates">
                      <div><strong>مهلت تحویل:</strong> چهارشنبه ۲۵ آذر ۱۴۰۵، ۱۵:۳۰</div>
                    </div>
                  </div>
                </li>
              </ul>
            </div>
          </li>
        </ul>`,
    );

    world.state.vuAssignIndexHtml = vuAssignIndexHtml.replace(
      "</tbody>",
      `        <tr class="r1">
          <td class="cell c0"><a href="/mod/assign/view.php?id=1011">تمرین چهارم</a></td>
          <td class="cell c1">۱۴۰۵/۰۹/۲۵، ۱۵:۳۰</td>
          <td class="cell c2">هیچ تلاشی صورت نگرفته</td>
          <td class="cell c3">-</td>
        </tr>
      </tbody>`,
    );

    // Tick at t1: instant new_file + new_deadline alerts
    await runScheduledTick(mockEnv, { nowMs: t1, fetchImpl: world.fetchImpl, delayMs: 0 });

    const textsAtT1 = world.sentMessages.map((m) => m.text);
    expect(textsAtT1.some((t) => t.includes("اسلاید جلسه دوم (PDF)") && t.includes("فایل/محتوای جدید"))).toBe(true);
    expect(textsAtT1.some((t) => t.includes("تمرین چهارم") && t.includes("تکلیف یا آزمون جدید"))).toBe(true);

    // Tick 5 minutes later (~5.42h remaining): triggers 6h deadline reminder
    const t2 = t1 + 5 * MIN_MS;
    await runScheduledTick(mockEnv, { nowMs: t2, fetchImpl: world.fetchImpl, delayMs: 0 });
    expect(
      world.sentMessages.some(
        (m) => m.text.includes("تمرین چهارم") && m.text.includes("یادآوری مهلت تکلیف/آزمون (6 ساعت)"),
      ),
    ).toBe(true);

    // Student submits تمرین چهارم on VU
    world.state.vuAssignIndexHtml = world.state.vuAssignIndexHtml.replace(
      `<td class="cell c0"><a href="/mod/assign/view.php?id=1011">تمرین چهارم</a></td>\n          <td class="cell c1">۱۴۰۵/۰۹/۲۵، ۱۵:۳۰</td>\n          <td class="cell c2">هیچ تلاشی صورت نگرفته</td>`,
      `<td class="cell c0"><a href="/mod/assign/view.php?id=1011">تمرین چهارم</a></td>\n          <td class="cell c1">۱۴۰۵/۰۹/۲۵، ۱۵:۳۰</td>\n          <td class="cell c2 submissionstatussubmitted">تحویل داده شده برای نمره‌دهی</td>`,
    );

    // Next VU poll at t3 (t1 + 20m, > 5h before deadline) syncs "submitted" status
    const t3 = t1 + 20 * MIN_MS;
    await runScheduledTick(mockEnv, { nowMs: t3, fetchImpl: world.fetchImpl, delayMs: 0 });

    const itemsAfterSubmit = await snapshots.listVuItemsByCourse("456");
    expect(itemsAfterSubmit.find((i) => i.cmid === "1011")?.submissionStatus).toBe("submitted");

    // Advance to 0.5h before deadline (1h reminder window): reminder MUST be suppressed
    const t4 = dueAt - 0.5 * HOUR_MS;
    const countBeforeT4 = world.sentMessages.length;
    await runScheduledTick(mockEnv, { nowMs: t4, fetchImpl: world.fetchImpl, delayMs: 0 });

    const newMessagesAtT4 = world.sentMessages.slice(countBeforeT4);
    expect(newMessagesAtT4.some((m) => m.text.includes("یادآوری مهلت"))).toBe(false);
    expect(await repo.hasAlertDedup(`vu:deadline:1011:${dueAt}:1h`)).toBe(false);
  });

  it("Scenario 5: New grade & new absence reaching 2/3 emit instant grade + near-limit ⚠️ alerts", async () => {
    const world = createMockUniversityWorld();

    await runFullBaselineSync(mockEnv, world.fetchImpl);
    expect(world.sentMessages).toHaveLength(0);

    // Publish midterm grade (22.5/25) and increment شبکه‌های کامپیوتری absences to 2 of 3
    world.state.pooyaGrades = pooyaGradesHtml.replace(
      "<td>آزمون ميان‌ترم</td>\n            <td>امتحان</td>\n            <td>۲۵</td>\n            <td>-</td>",
      "<td>آزمون ميان‌ترم</td>\n            <td>امتحان</td>\n            <td>۲۵</td>\n            <td>۲۲.۵</td>",
    );
    world.state.pooyaAttendance = pooyaAttendanceHtml.replace(
      "<td>شبكه‌های كامپيوتری</td>\n            <td>۱۴</td>\n            <td>۱</td>\n            <td>۱</td>\n            <td>۱۴۰۵/۰۹/۱۲ (غیبت موجه)<br>۱۴۰۵/۰۹/۱۹ (حاضر)</td>",
      "<td>شبكه‌های كامپيوتری</td>\n            <td>۱۴</td>\n            <td>۲</td>\n            <td>۱</td>\n            <td>۱۴۰۵/۰۹/۱۲ (غیبت موجه)<br>۱۴۰۵/۰۹/۲۴ (غایب)</td>",
    );

    // Run Tuesday afternoon coalesced window (14:35 Tehran) -> runs attendance + grades
    const tue1435 = tehranMs(2026, 12, 15, 14, 35);
    await runScheduledTick(mockEnv, { nowMs: tue1435, fetchImpl: world.fetchImpl, delayMs: 0 });

    expect(
      world.sentMessages.some(
        (m) => m.text.includes("نمره جدید در پویا") && m.text.includes("شبکه‌های کامپیوتری") && m.text.includes("22.5"),
      ),
    ).toBe(true);
    expect(
      world.sentMessages.some(
        (m) =>
          m.text.includes("⚠️") &&
          m.text.includes("نزدیک به سقف مجاز غیبت") &&
          m.text.includes("شبکه‌های کامپیوتری") &&
          m.text.includes("2"),
      ),
    ).toBe(true);
  });

  it("Scenario 6: OAuth rendered CAPTCHA trips Circuit Breaker OPEN (0 next-tick requests) and adm:cb_reset recovers", async () => {
    const world = createMockUniversityWorld({ oauthCaptchaMode: true });

    // Disable VU so afternoon tick directly triggers Pooya OAuth -> CAPTCHA cleanly
    const t1 = tehranMs(2026, 12, 15, 14, 35);
    await repo.updateSettings(
      {
        enabledModules: {
          vu: false,
          pooyaFood: false,
          pooyaSchedule: false,
          pooyaGrades: true,
          pooyaAttendance: true,
        },
      },
      t1,
    );

    const tick1 = await runScheduledTick(mockEnv, { nowMs: t1, fetchImpl: world.fetchImpl, delayMs: 0 });
    expect(tick1.directSummary?.circuitOpened).toBe(true);

    const settingsOpen = await repo.getSettings();
    expect(settingsOpen.circuitState).toBe("OPEN");
    expect(settingsOpen.circuitReason).toContain("CAPTCHA");
    expect(world.sentMessages).toHaveLength(1);
    expect(world.sentMessages[0]!.text).toContain("مدارشکن حفاظتی فعال شد");

    // Next cron tick makes ZERO outbound portal HTTP requests while circuit is OPEN
    world.portalCalls.length = 0;
    const t2 = t1 + 5 * MIN_MS;
    const tick2 = await runScheduledTick(mockEnv, { nowMs: t2, fetchImpl: world.fetchImpl, delayMs: 0 });
    expect(tick2.directSummary?.jobsPlanned).toBe(0);
    expect(world.portalCalls).toHaveLength(0);

    // Admin clicks adm:cb_reset via Telegram webhook; portal CAPTCHA clears
    const resReset = await dispatchTelegramWebhook(
      mockEnv,
      world.fetchImpl,
      makeCallbackUpdate("adm:cb_reset", 555),
      t2 + MIN_MS,
    );
    expect(resReset.status).toBe(200);
    expect((await repo.getSettings()).circuitState).toBe("CLOSED");

    world.state.oauthCaptchaMode = false;
    // Run in the next coalesced window (evening 20:35 Tehran) so pooya_bundle runs again
    const t3 = tehranMs(2026, 12, 15, 20, 35);
    const tick3 = await runScheduledTick(mockEnv, { nowMs: t3, fetchImpl: world.fetchImpl, delayMs: 0 });
    expect(tick3.directSummary?.jobsExecuted).toBeGreaterThanOrEqual(1);
    expect(tick3.directSummary?.circuitOpened).toBe(false);
    expect(await snapshots.listPooyaGrades()).toHaveLength(4);
  });

  it("Scenario 7: Full Pull-Relay lifecycle (adm:set_transport:PULL_RELAY -> runRelayCycle <-> handleFetchRequest -> offline grace)", async () => {
    const world = createMockUniversityWorld();
    let currentNowMs = tehranMs(2026, 12, 15, 14, 35);

    // 1. Switch transport mode to PULL_RELAY via /admin callback webhook
    const switchRes = await dispatchTelegramWebhook(
      mockEnv,
      world.fetchImpl,
      makeCallbackUpdate("adm:set_transport:PULL_RELAY", 600),
      currentNowMs,
    );
    expect(switchRes.status).toBe(200);
    expect((await repo.getSettings()).transportMode).toBe("PULL_RELAY");

    // Wire Relay Agent's workerFetch straight into real Worker handleFetchRequest
    const workerFetch: typeof fetch = async (input, init) => {
      const urlStr = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const req = new Request(urlStr, init);
      const ctx = createExecutionContext();
      const response = await handleFetchRequest(req, mockEnv, ctx, {
        nowMs: currentNowMs,
        fetchImpl: world.fetchImpl,
      });
      await waitOnExecutionContext(ctx);
      return response;
    };

    const relayConfig = {
      workerBaseUrl: "https://fum-bot.example.workers.dev",
      relayAuthSecret: mockEnv.RELAY_AUTH_SECRET,
      umUsername: mockEnv.UM_USERNAME,
      umPassword: mockEnv.UM_PASSWORD,
      pollIntervalMs: 60_000,
      sessionFile: "/tmp/fum-e2e-relay-session.enc.json",
      delayMs: 0,
    };

    // 2. Cycle 1: baseline pull initializes Pooya & VU snapshots in D1 via signed GET + POST
    const cycle1 = await runRelayCycle(relayConfig, {
      workerFetch,
      portalFetch: world.fetchImpl,
      nowMs: () => currentNowMs,
    });
    expect(cycle1.ok).toBe(true);
    expect(cycle1.jobsFetched).toBeGreaterThanOrEqual(3);
    expect(cycle1.resultsPosted).toBe(cycle1.jobsFetched);
    expect((await repo.getSettings()).gradesInitialized).toBe(true);
    expect((await repo.getRelayState()).status).toBe("ONLINE");

    // Worker D1 holds zero encrypted_sessions or credentials from Pull-Relay
    const sessionStatuses = await repo.getSessionStatuses();
    expect(sessionStatuses.pooya.hasSession).toBe(false);
    expect(sessionStatuses.vu.hasSession).toBe(false);

    // 3. Publish a new grade on Pooya and queue immediate PULL_RELAY sync via /admin webhook
    world.state.pooyaGrades = pooyaGradesHtml.replace(
      "<td>ریاضی عمومی ۱</td>\n            <td>دکتر احمدی</td>\n            <td>کوئیز ۱</td>\n            <td>ارزیابی</td>\n            <td>۵</td>\n            <td>—</td>",
      "<td>ریاضی عمومی ۱</td>\n            <td>دکتر احمدی</td>\n            <td>کوئیز ۱</td>\n            <td>ارزیابی</td>\n            <td>۵</td>\n            <td>۴.۷۵</td>",
    );
    currentNowMs += 2 * MIN_MS;
    await dispatchTelegramWebhook(
      mockEnv,
      world.fetchImpl,
      makeCallbackUpdate("adm:sync:grades", 601),
      currentNowMs,
    );

    const msgsBeforeCycle2 = world.sentMessages.length;
    const cycle2 = await runRelayCycle(relayConfig, {
      workerFetch,
      portalFetch: world.fetchImpl,
      nowMs: () => currentNowMs,
    });
    expect(cycle2.ok).toBe(true);
    expect(cycle2.resultsPosted).toBeGreaterThanOrEqual(1);

    const cycle2Msgs = world.sentMessages.slice(msgsBeforeCycle2);
    expect(
      cycle2Msgs.some(
        (m) => m.text.includes("ریاضی عمومی 1") && m.text.includes("4.75"),
      ),
    ).toBe(true);

    // 4. Offline Relay grace period: < 6h stays silent and keeps Circuit Breaker CLOSED
    currentNowMs += 3 * HOUR_MS;
    world.portalCalls.length = 0;
    const graceTick = await runScheduledTick(mockEnv, {
      nowMs: currentNowMs,
      fetchImpl: world.fetchImpl,
    });
    expect(graceTick.relayOfflineNotified).toBe(false);
    expect(world.portalCalls).toHaveLength(0);
    expect((await repo.getSettings()).circuitState).toBe("CLOSED");

    // > 6h offline notifies once without opening Circuit Breaker
    currentNowMs += 4 * HOUR_MS;
    const offlineTick1 = await runScheduledTick(mockEnv, {
      nowMs: currentNowMs,
      fetchImpl: world.fetchImpl,
    });
    expect(offlineTick1.relayOfflineNotified).toBe(true);
    expect(world.portalCalls).toHaveLength(0);
    expect((await repo.getSettings()).circuitState).toBe("CLOSED");
    expect((await repo.getRelayState()).status).toBe("OFFLINE");

    const offlineTick2 = await runScheduledTick(mockEnv, {
      nowMs: currentNowMs + 5 * MIN_MS,
      fetchImpl: world.fetchImpl,
    });
    expect(offlineTick2.relayOfflineNotified).toBe(false);

    // 5. Relay reconnects -> status returns to ONLINE
    currentNowMs += 10 * MIN_MS;
    const cycle3 = await runRelayCycle(relayConfig, {
      workerFetch,
      portalFetch: world.fetchImpl,
      nowMs: () => currentNowMs,
    });
    expect(cycle3.ok).toBe(true);
    expect((await repo.getRelayState()).status).toBe("ONLINE");
    expect((await repo.getRelayState()).offlineAlertSentAt).toBeNull();
  });
});
