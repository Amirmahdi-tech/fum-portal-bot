import { env } from "cloudflare:workers";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { BotRepository } from "../../src/db/repository";
import { SnapshotRepository } from "../../src/db/snapshots";
import { TelegramClient, type TelegramUpdate } from "../../src/telegram/api";
import { handleTelegramUpdate } from "../../src/telegram/admin";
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

function tehranMs(gy: number, gm: number, gd: number, hour: number, minute: number): number {
  return Date.UTC(gy, gm - 1, gd, hour, minute, 0) - TEHRAN_OFFSET_MS;
}

function makeBase64Key(fillByte = 0x51): string {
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

interface CapturedTgCall {
  method: string;
  body: Record<string, unknown>;
}

function createMockTelegramClient(): { tg: TelegramClient; calls: CapturedTgCall[] } {
  const calls: CapturedTgCall[] = [];
  let nextMsgId = 100;

  const fetchImpl: typeof fetch = async (input, init) => {
    const urlStr = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const method = urlStr.split("/").pop() ?? "";
    const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
    calls.push({ method, body });

    if (method === "sendMessage") {
      nextMsgId += 1;
      return Response.json({ ok: true, result: { message_id: nextMsgId } });
    }
    return Response.json({ ok: true, result: true });
  };

  return {
    tg: new TelegramClient("123456:TEST_BOT_TOKEN_SECRET", fetchImpl),
    calls,
  };
}

function makeMessageUpdate(text: string, chatId = 777001, updateId = 1): TelegramUpdate {
  return {
    update_id: updateId,
    message: {
      message_id: 10,
      date: 1_765_000_000,
      chat: { id: chatId, type: "private" },
      from: { id: chatId, first_name: "Student" },
      text,
    },
  };
}

function makeCallbackUpdate(
  data: string,
  messageId = 55,
  chatId = 777001,
  callbackId = "cb-1",
): TelegramUpdate {
  return {
    update_id: 2,
    callback_query: {
      id: callbackId,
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

async function clearAllTables(db: D1Database): Promise<void> {
  await db.batch(ALL_TABLES.map((table) => db.prepare(`DELETE FROM ${table}`)));
}

describe("Telegram bot commands, admin panel & callbacks (Miniflare D1)", () => {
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
      TG_WEBHOOK_SECRET: "webhook-secret",
      ALLOWED_CHAT_ID: "777001",
      UM_USERNAME: "student",
      UM_PASSWORD: "pw",
      SESSION_ENC_KEY: makeBase64Key(),
      RELAY_AUTH_SECRET: "relay-secret",
    };
  });

  it("1. /start sends main welcome menu with inline buttons", async () => {
    const { tg, calls } = createMockTelegramClient();
    await handleTelegramUpdate(makeMessageUpdate("/start"), mockEnv, repo, snapshots, tg, {panelUrl:"https://bot.example/admin/"});

    expect(calls).toHaveLength(1);
    expect(calls[0]?.method).toBe("sendMessage");
    const markup = calls[0]?.body.reply_markup as {
      inline_keyboard: Array<Array<{ callback_data?: string }>>;
    };
    const callbacks = markup.inline_keyboard.flat().map((b) => b.callback_data);
    expect(markup.inline_keyboard[0]?.[0]).toMatchObject({web_app:{url:"https://bot.example/admin/?tab=student"}});
    expect(callbacks).toContain("cmd:today");
    expect(callbacks).toContain("cmd:schedule:current");
    expect(callbacks).toContain("cmd:food");
    expect(callbacks).toContain("cmd:deadlines");
  });

  it("shows the next class, lunch, deadline and a personal greeting, with editable navigation", async () => {
    const nowMs = tehranMs(2026, 12, 14, 9, 40);
    const { tg, calls } = createMockTelegramClient();
    await snapshots.replacePooyaSchedule([
      {
        id: "s",
        pooyaKey: "s",
        room: "204",
        courseName: "مبانی",
        weekType: "all",
        locationFull: null,
        teacher: null,
        dayOfWeek: 2,
        startTime: "10:00",
        endTime: "11:00",
      },
    ]);
    await snapshots.upsertFoodReservations([
      {
        jalaliDate: "1405/09/23",
        foodName: "آش",
        mealType: "ناهار",
        status: "رزرو",
        selfName: "یاس",
        updatedAt: nowMs,
      },
    ]);
    await snapshots.upsertVuCourse({
      courseId: "1",
      title: "تست",
      url: "https://vu.um.ac.ir/",
      isMuted: false,
      initialized: true,
      lastCheckedAt: nowMs,
    });
    await snapshots.upsertVuItems(
      Array.from({ length: 6 }, (_, i) => ({
        cmid: String(i),
        courseId: "1",
        title: "تمرین " + i,
        url: "https://vu.um.ac.ir/mod/assign/view.php?id=" + i,
        moduleType: "assign",
        opensAt: null,
        dueAt: nowMs + 600000 + i * 60000,
        submissionStatus: i === 0 ? ("submitted" as const) : ("new" as const),
        firstSeenAt: nowMs,
        updatedAt: nowMs,
        contentHash: "h",
      })),
    );
    await handleTelegramUpdate(makeMessageUpdate("/start"), mockEnv, repo, snapshots, tg, { nowMs });
    const text = String(calls[0]?.body.text);
    expect(text).toContain("سلام Student");
    expect(text).toContain("۲۰ دقیقه");
    expect(text).toContain("۲۰۴");
    expect(text).toContain("آش");
    expect(text).toContain("تمرین ۱");
    expect(text).not.toContain("تمرین ۰");
    expect(text).not.toContain("/schedule");
    await handleTelegramUpdate(makeCallbackUpdate("cmd:deadlines:p1"), mockEnv, repo, snapshots, tg, {
      nowMs,
    });
    expect(calls[1]?.body.text).toContain("تمرین ۵");
    expect(calls[1]?.body.message_id).toBe(55);
    await handleTelegramUpdate(makeCallbackUpdate("cmd:deadlines:done"), mockEnv, repo, snapshots, tg, {
      nowMs,
    });
    expect(calls[3]?.body.text).toContain("تمرین ۰");
    expect(calls[3]?.body.text).not.toContain("تمرین ۱");
    await handleTelegramUpdate(makeCallbackUpdate("cmd:schedule:current:2"), mockEnv, repo, snapshots, tg, {
      nowMs,
    });
    expect(calls[5]?.body.text).toContain("مبانی");
  });

  it("opens HTTPS mini app tabs and persists the class reminder selector", async () => {
    const { tg, calls } = createMockTelegramClient();
    const opts = { panelUrl: "https://bot.example/admin/" };
    await handleTelegramUpdate(makeCallbackUpdate("adm:home"), mockEnv, repo, snapshots, tg, opts);
    const markup = JSON.stringify(calls[0]?.body.reply_markup);
    for (const tab of ["account", "logs", "status"]) expect(markup).toContain(opts.panelUrl + "?tab=" + tab);
    for (const lead of [10, 15, 30, 45, 60, 0]) {
      await handleTelegramUpdate(makeCallbackUpdate("adm:class:" + lead), mockEnv, repo, snapshots, tg, opts);
      expect((await repo.getSettings()).classReminderMinutes).toBe(lead || null);
    }
  });

  it("2. /schedule displays current week parity (زوج) and cmd:schedule:next edits message to flipped parity (فرد)", async () => {
    // 2026-12-14 is in the same week starting Saturday 2026-12-12
    const nowMs = tehranMs(2026, 12, 14, 10, 0);
    await snapshots.savePooyaTermState({
      currentParity: "even",
      parityWeekStartIso: "2026-12-12",
      eduYear: "1405-1406",
      semester: "1",
      updatedAt: nowMs,
    });
    await snapshots.replacePooyaSchedule([
      {
        id: "even-1",
        pooyaKey: "1001",
        courseName: "هوش مصنوعی زوج",
        dayOfWeek: 0,
        startTime: "08:00",
        endTime: "10:00",
        room: "۳۰۱",
        locationFull: null,
        weekType: "even",
        teacher: null,
      },
      {
        id: "odd-1",
        pooyaKey: "1002",
        courseName: "شبکه فرد",
        dayOfWeek: 1,
        startTime: "10:00",
        endTime: "12:00",
        room: "۲۰۲",
        locationFull: null,
        weekType: "odd",
        teacher: null,
      },
    ]);

    const { tg, calls } = createMockTelegramClient();
    await handleTelegramUpdate(makeMessageUpdate("/schedule"), mockEnv, repo, snapshots, tg, {
      nowMs,
    });

    expect(calls[0]?.method).toBe("sendMessage");
    const currentText = String(calls[0]?.body.text);
    expect(currentText).toContain("زوج");
    expect(currentText).toContain("هوش مصنوعی زوج");
    expect(currentText).not.toContain("شبکه فرد");

    await handleTelegramUpdate(
      makeCallbackUpdate("cmd:schedule:next", 101),
      mockEnv,
      repo,
      snapshots,
      tg,
      { nowMs },
    );

    const editCall = calls.find((c) => c.method === "editMessageText");
    expect(editCall).toBeDefined();
    expect(editCall?.body.message_id).toBe(101);
    const nextText = String(editCall?.body.text);
    expect(nextText).toContain("فرد");
    expect(nextText).toContain("شبکه فرد");
    expect(nextText).not.toContain("هوش مصنوعی زوج");
  });

  it("3. /admin displays live bot state, transport mode, session statuses, parity, and exam mode", async () => {
    const nowMs = tehranMs(2026, 12, 14, 11, 0);
    await repo.saveEncryptedSession(
      "pooya",
      [{ name: "PHPSESSID", value: "abc", domain: "pooya.um.ac.ir", path: "/" }],
      mockEnv.SESSION_ENC_KEY,
      nowMs,
      nowMs,
    );
    await snapshots.savePooyaTermState({
      currentParity: "odd",
      parityWeekStartIso: "2026-12-12",
      eduYear: "1405-1406",
      semester: "1",
      updatedAt: nowMs,
    });

    const { tg, calls } = createMockTelegramClient();
    await handleTelegramUpdate(makeMessageUpdate("/admin"), mockEnv, repo, snapshots, tg, {
      nowMs,
    });

    expect(calls[0]?.method).toBe("sendMessage");
    const text = String(calls[0]?.body.text);
    expect(text).toContain("فعال");
    expect(text).toContain("اتصال مستقیم");
    expect(text).toContain("فرد");
    await handleTelegramUpdate(makeCallbackUpdate("adm:transport"), mockEnv, repo, snapshots, tg, { nowMs });
    const details = String(calls.find((c) => c.method === "editMessageText")?.body.text);
    expect(details).toContain("pooya");
    expect(details).toContain("آخرین تأیید");
    expect(details).toContain("بدون نشست");
    expect(text).toContain("خاموش");
  });

  it("4. admin inline toggles persist examMode, botState, circuitState, and transportMode in D1", async () => {
    const nowMs = tehranMs(2026, 12, 14, 12, 0);
    await repo.updateSettings(
      {
        circuitState: "OPEN",
        circuitReason: "AUTH_FAILED: expired",
        circuitOpenedAt: nowMs - 60_000,
      },
      nowMs,
    );

    const { tg } = createMockTelegramClient();

    await handleTelegramUpdate(makeCallbackUpdate("adm:toggle_exam", 55), mockEnv, repo, snapshots, tg, {
      nowMs,
    });
    expect((await repo.getSettings()).examMode).toBe(true);

    await handleTelegramUpdate(makeCallbackUpdate("adm:toggle_pause", 55), mockEnv, repo, snapshots, tg, {
      nowMs,
    });
    expect((await repo.getSettings()).botState).toBe("PAUSED");

    await handleTelegramUpdate(makeCallbackUpdate("adm:cb_reset", 55), mockEnv, repo, snapshots, tg, {
      nowMs,
    });
    const afterReset = await repo.getSettings();
    expect(afterReset.circuitState).toBe("CLOSED");
    expect(afterReset.circuitReason).toBeNull();

    await handleTelegramUpdate(
      makeCallbackUpdate("adm:set_transport:PULL_RELAY", 55),
      mockEnv,
      repo,
      snapshots,
      tg,
      { nowMs },
    );
    expect((await repo.getSettings()).transportMode).toBe("PULL_RELAY");
  });

  it("5. adm:cookie_inject:pooya in DIRECT mode warns about IP-binding and encrypts cookies without logging secret", async () => {
    const nowMs = tehranMs(2026, 12, 14, 13, 0);
    const { tg, calls } = createMockTelegramClient();

    await handleTelegramUpdate(
      makeCallbackUpdate("adm:cookie_inject:pooya", 55),
      mockEnv,
      repo,
      snapshots,
      tg,
      { nowMs },
    );

    const promptCall = calls.find((c) => c.method === "editMessageText");
    expect(promptCall).toBeDefined();
    expect(String(promptCall?.body.text)).toMatch(/IP|آی‌پی/);

    const pendingSettings = await repo.getSettings();
    expect(pendingSettings.adminPendingAction?.type).toBe("cookie_inject");
    expect(pendingSettings.adminPendingAction?.meta?.scope).toBe("pooya");

    await handleTelegramUpdate(
      makeMessageUpdate("PHPSESSID=secret123; UM_SSO=xyz"),
      mockEnv,
      repo,
      snapshots,
      tg,
      { nowMs: nowMs + 5000 },
    );

    const afterInject = await repo.getSettings();
    expect(afterInject.adminPendingAction).toBeNull();

    const loaded = await repo.loadEncryptedSession("pooya", mockEnv.SESSION_ENC_KEY);
    expect(loaded).not.toBeNull();
    expect(loaded?.lastOkAt).toBeNull();
    await handleTelegramUpdate(makeCallbackUpdate("adm:transport"), mockEnv, repo, snapshots, tg, { nowMs });
    expect(calls.filter((c) => c.method === "editMessageText").at(-1)?.body.text).toContain("تأیید نشده");
    expect(loaded?.cookies).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ name: "PHPSESSID", value: "secret123", domain: "pooya.um.ac.ir" }),
        expect.objectContaining({ name: "UM_SSO", value: "xyz", domain: "pooya.um.ac.ir" }),
      ]),
    );

    const logs = await repo.getRecentLogs(20);
    const logsSerialized = JSON.stringify(logs);
    expect(logsSerialized).not.toContain("secret123");
    expect(logsSerialized).not.toContain("UM_SSO=xyz");
    const sentTexts = calls.map((c) => JSON.stringify(c.body)).join("\n");
    expect(sentTexts).not.toContain("secret123");
  });

  it("6. adm:course_add followed by VU course URL upserts course 9988 into vu_courses", async () => {
    const nowMs = tehranMs(2026, 12, 14, 14, 0);
    const { tg } = createMockTelegramClient();

    await handleTelegramUpdate(makeCallbackUpdate("adm:course_add", 55), mockEnv, repo, snapshots, tg, {
      nowMs,
    });
    expect((await repo.getSettings()).adminPendingAction?.type).toBe("add_vu_course");

    await handleTelegramUpdate(
      makeMessageUpdate("https://vu.um.ac.ir/course/view.php?id=9988"),
      mockEnv,
      repo,
      snapshots,
      tg,
      { nowMs: nowMs + 5000 },
    );

    expect((await repo.getSettings()).adminPendingAction).toBeNull();
    const courses = await snapshots.listVuCourses(true);
    expect(courses.some((c) => c.courseId === "9988")).toBe(true);
  });

  it("7. TelegramClient splits >4096 char messages with reply_markup on last chunk, ignores not-modified 400, and hides token on errors", async () => {
    const calls: CapturedTgCall[] = [];
    const fetchImpl: typeof fetch = async (input, init) => {
      const urlStr = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const method = urlStr.split("/").pop() ?? "";
      const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
      calls.push({ method, body });

      if (method === "editMessageText" && body.text === "SAME") {
        return Response.json(
          { ok: false, error_code: 400, description: "Bad Request: message is not modified" },
          { status: 400 },
        );
      }
      if (method === "answerCallbackQuery") {
        return Response.json(
          { ok: false, error_code: 500, description: "Internal error" },
          { status: 500 },
        );
      }
      return Response.json({ ok: true, result: { message_id: calls.length } });
    };

    const client = new TelegramClient("999:SUPER_SECRET_BOT_TOKEN", fetchImpl);
    const longText = `${"الف ".repeat(1100)}\n\n${"ب ".repeat(1100)}`;
    const markup = { inline_keyboard: [[{ text: "منو", callback_data: "cmd:menu" }]] };

    const ids = await client.sendMessage(12345, longText, {
      parseMode: "HTML",
      replyMarkup: markup,
    });
    expect(ids.length).toBeGreaterThanOrEqual(2);
    expect(calls[0]?.body.reply_markup).toBeUndefined();
    expect(calls[ids.length - 1]?.body.reply_markup).toEqual(markup);

    await expect(client.editMessageText(12345, 1, "SAME")).resolves.toBeUndefined();

    let thrownMsg = "";
    try {
      await client.answerCallbackQuery("cb-err");
    } catch (e) {
      thrownMsg = e instanceof Error ? e.message : String(e);
    }
    expect(thrownMsg).toContain("answerCallbackQuery failed");
    expect(thrownMsg).not.toContain("SUPER_SECRET_BOT_TOKEN");
  });

  it("8. handles /today, /food, /grades, /attendance, /deadlines, and unknown text fallback", async () => {
    const nowMs = tehranMs(2026, 12, 14, 9, 0);
    await snapshots.savePooyaTermState({
      currentParity: "even",
      parityWeekStartIso: "2026-12-12",
      eduYear: "1405-1406",
      semester: "1",
      updatedAt: nowMs,
    });
    await snapshots.upsertFoodReservations([
      {
        jalaliDate: "1405/09/23",
        selfName: "سلف یاس",
        mealType: "ناهار",
        foodName: "زرشک‌پلو با مرغ",
        status: "رزرو شده",
        updatedAt: nowMs,
      },
    ]);
    await snapshots.upsertPooyaGrades([
      {
        itemKey: "k1",
        courseName: "هوش مصنوعی",
        instructor: null,
        title: "کوییز ۱",
        category: null,
        maxGrade: "20",
        gradeValue: "19",
        rowHash: "rh1",
        updatedAt: nowMs,
      },
    ]);
    await snapshots.upsertPooyaAttendance([
      {
        courseCode: "401",
        courseName: "نظریه زبان‌ها",
        totalSessions: 10,
        absencesCount: 2,
        details: [],
        rowHash: "ah1",
        updatedAt: nowMs,
      },
    ]);
    await snapshots.upsertVuCourse({
      courseId: "700",
      url: "https://vu.um.ac.ir/course/view.php?id=700",
      title: "پایگاه داده",
      isMuted: false,
      initialized: true,
      lastCheckedAt: nowMs,
    });
    await snapshots.upsertVuItems([
      {
        cmid: "7001",
        courseId: "700",
        moduleType: "assign",
        title: "تمرین SQL",
        url: "https://vu.um.ac.ir/mod/assign/view.php?id=7001",
        opensAt: null,
        dueAt: nowMs + 10 * 3_600_000,
        submissionStatus: "new",
        contentHash: "ch1",
        firstSeenAt: nowMs,
        updatedAt: nowMs,
      },
    ]);

    const { tg, calls } = createMockTelegramClient();
    for (const cmd of ["/today", "/food", "/grades", "/attendance", "/deadlines", "سلام ربات"]) {
      await handleTelegramUpdate(makeMessageUpdate(cmd), mockEnv, repo, snapshots, tg, { nowMs });
    }

    expect(calls).toHaveLength(6);
    expect(String(calls[0]?.body.text)).toContain("زرشک‌پلو با مرغ");
    expect(String(calls[0]?.body.text)).toContain("تمرین SQL");
    expect(String(calls[1]?.body.text)).toContain("سلف یاس");
    expect(String(calls[2]?.body.text)).toContain("۱۹");
    expect(String(calls[3]?.body.text)).toContain("⚠️ نزدیک حد مجاز");
    expect(String(calls[4]?.body.text)).toContain("🔴");
    expect(String(calls[5]?.body.text)).toContain("شناخته نشد");
  });

  it("9. handles admin modules, courses mute, schedules/quiet-hours, logs, health, and PULL_RELAY immediate sync", async () => {
    const nowMs = tehranMs(2026, 12, 14, 15, 0);
    await snapshots.upsertVuCourse({
      courseId: "55",
      url: "https://vu.um.ac.ir/course/view.php?id=55",
      title: "مباحث ویژه <HTML>",
      isMuted: false,
      initialized: true,
      lastCheckedAt: nowMs,
    });
    await repo.appendLog("error", "test-mod", "خطای <script>تست</script>", undefined, nowMs);

    const { tg, calls } = createMockTelegramClient();

    await handleTelegramUpdate(makeCallbackUpdate("adm:mod_toggle:pooyaFood", 55), mockEnv, repo, snapshots, tg, { nowMs });
    expect((await repo.getSettings()).enabledModules.pooyaFood).toBe(false);

    await handleTelegramUpdate(makeCallbackUpdate("adm:course_mute:55", 55), mockEnv, repo, snapshots, tg, { nowMs });
    expect((await snapshots.listVuCourses(true)).find((c) => c.courseId === "55")?.isMuted).toBe(true);

    await handleTelegramUpdate(makeCallbackUpdate("adm:set_vu_interval:30", 55), mockEnv, repo, snapshots, tg, { nowMs });
    await handleTelegramUpdate(makeCallbackUpdate("adm:toggle_food_remind", 55), mockEnv, repo, snapshots, tg, { nowMs });
    await handleTelegramUpdate(makeCallbackUpdate("adm:toggle_prelunch", 55), mockEnv, repo, snapshots, tg, { nowMs });
    await handleTelegramUpdate(makeCallbackUpdate("adm:toggle_weekly_day", 55), mockEnv, repo, snapshots, tg, { nowMs });
    await handleTelegramUpdate(makeCallbackUpdate("adm:set_absence_limit:4", 55), mockEnv, repo, snapshots, tg, { nowMs });
    await handleTelegramUpdate(makeCallbackUpdate("adm:set_parity:even", 55), mockEnv, repo, snapshots, tg, { nowMs });

    const schedSettings = await repo.getSettings();
    expect(schedSettings.vuIntervalMinutes).toBe(30);
    expect(schedSettings.foodAutoRemind).toBe(false);
    expect(schedSettings.preLunchRemindTime).toBeNull();
    expect(schedSettings.weeklyScheduleDay).toBe(6);
    expect(schedSettings.absenceWarningThreshold).toBe(4);
    expect(schedSettings.parityOverride).toBe("even");

    await handleTelegramUpdate(makeCallbackUpdate("adm:set_quiet_hours", 55), mockEnv, repo, snapshots, tg, { nowMs });
    await handleTelegramUpdate(makeMessageUpdate("23:30-06:45"), mockEnv, repo, snapshots, tg, { nowMs: nowMs + 1000 });
    const qhSettings = await repo.getSettings();
    expect(qhSettings.quietHoursStart).toBe("23:30");
    expect(qhSettings.quietHoursEnd).toBe("06:45");
    expect(qhSettings.adminPendingAction).toBeNull();

    await handleTelegramUpdate(makeCallbackUpdate("adm:set_transport:PULL_RELAY", 55), mockEnv, repo, snapshots, tg, { nowMs });
    await handleTelegramUpdate(makeCallbackUpdate("adm:sync:food", 55), mockEnv, repo, snapshots, tg, { nowMs });
    const queuedJob = await repo.getJob("pooya:tue_food");
    expect(queuedJob).not.toBeNull();
    expect(queuedJob?.nextRunAt).toBe(nowMs);
    expect(queuedJob?.lastStatus).toBe("queued");

    await handleTelegramUpdate(makeCallbackUpdate("adm:logs", 55), mockEnv, repo, snapshots, tg, { nowMs });
    const logsEdit = calls.filter((c) => c.method === "editMessageText").pop();
    expect(String(logsEdit?.body.text)).toContain("&lt;script&gt;تست&lt;/script&gt;");

    await handleTelegramUpdate(makeCallbackUpdate("adm:health", 55), mockEnv, repo, snapshots, tg, { nowMs });
    const healthEdit = calls.filter((c) => c.method === "editMessageText").pop();
    expect(String(healthEdit?.body.text)).toContain("درس‌های VU: <b>1</b>");
  });

  it.each(["DIRECT", "PULL_RELAY"] as const)("blocks manual sync with an open circuit in %s", async (transportMode) => {
    await repo.updateSettings({ circuitState: "OPEN", transportMode });
    const { tg, calls } = createMockTelegramClient();
    await handleTelegramUpdate(makeCallbackUpdate("adm:sync:vu"), mockEnv, repo, snapshots, tg);
    expect(await repo.listJobs()).toEqual([]);
    expect(calls[0]?.body.text).toContain("مدارشکن باز است");
  });

  it("does not report a failed portal request as a successful sync", async () => {
    const { tg, calls } = createMockTelegramClient();
    await handleTelegramUpdate(makeCallbackUpdate("adm:sync:grades"), mockEnv, repo, snapshots, tg, {
      fetchImpl: async () => { throw new Error("network down"); },
    });
    const text = String(calls.find(c => c.method === "editMessageText")?.body.text);
    expect(text).toContain("موفق: <b>0</b>");
    expect(text).toContain("ناموفق: <b>1</b>");
    expect(text).toContain("NETWORK");
    expect(text).not.toContain("✅");
  });

  it("selects Pooya-only relay, queues schedule and keeps the VU session visible", async () => {
    const { tg, calls } = createMockTelegramClient();
    await handleTelegramUpdate(makeCallbackUpdate("adm:set_transport:POOYA_RELAY"), mockEnv, repo, snapshots, tg);
    expect((await repo.getSettings()).transportMode).toBe("POOYA_RELAY");
    const panel = String(calls.find(c => c.method === "editMessageText")?.body.text);
    expect(panel).toContain("هنوز متصل نشده");
    expect(panel).toContain("<code>vu</code>");
    expect(panel).not.toContain("<code>pooya</code>");
    await handleTelegramUpdate(makeCallbackUpdate("adm:sync:schedule"), mockEnv, repo, snapshots, tg);
    expect((await repo.getJob("manual:pooya_schedule"))?.lastStatus).toBe("queued");
    await handleTelegramUpdate(makeCallbackUpdate("adm:cookie_inject:pooya"), mockEnv, repo, snapshots, tg);
    expect((await repo.getSettings()).adminPendingAction).toBeNull();
  });

  it("shows relay state instead of Worker cookies when no relay has connected", async () => {
    await repo.updateSettings({ transportMode: "PULL_RELAY" });
    const { tg, calls } = createMockTelegramClient();
    await handleTelegramUpdate(makeMessageUpdate("/admin"), mockEnv, repo, snapshots, tg);
    expect(calls[0]?.body.text).toContain("هنوز متصل نشده");
    expect(calls[0]?.body.text).not.toContain("بدون نشست");
  });

  it("10. adm:sync:grades in DIRECT mode invokes executeDirectTick and persists fetched grades", async () => {
    const nowMs = tehranMs(2026, 12, 14, 16, 0);
    await repo.saveEncryptedSession(
      "pooya",
      [{ name: "PHPSESSID", value: "live", domain: "pooya.um.ac.ir", path: "/" }],
      mockEnv.SESSION_ENC_KEY,
      nowMs,
      nowMs,
    );

    const portalFetch: typeof fetch = async (input) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes("PuyaMainFrame2.php")) {
        return new Response(
          `<html><body><a href="/educ/educfac/ShowStSchedule.php">برنامه</a><span>(هفته زوج)</span></body></html>`,
          {
            status: 200,
            headers: { "content-type": "text/html; charset=utf-8" },
          },
        );
      }
      if (url.includes("GradeItems.php")) {
        return new Response(
          `<html><body><table class="grade-items">
            <tr><th>ردیف</th><th>نام درس</th><th>عنوان</th><th>بارم</th><th>نمره</th></tr>
            <tr><td>۱</td><td>معماری کامپیوتر</td><td>آزمون ۱</td><td>20</td><td>17.5</td></tr>
          </table></body></html>`,
          { status: 200, headers: { "content-type": "text/html; charset=utf-8" } },
        );
      }
      return new Response("Not found", { status: 404 });
    };

    const { tg, calls } = createMockTelegramClient();
    await handleTelegramUpdate(makeCallbackUpdate("adm:sync:grades", 55), mockEnv, repo, snapshots, tg, {
      nowMs,
      fetchImpl: portalFetch,
    });

    const edit = calls.filter((c) => c.method === "editMessageText").pop();
    expect(String(edit?.body.text)).toContain("وظایف اجراشده: <b>1</b>");
    expect(String(edit?.body.text)).toContain("موفق: <b>1</b>");
    const grades = await snapshots.listPooyaGrades();
    expect(grades.some((g) => g.courseName.includes("معماری کامپیوتر") && g.gradeValue === "17.5")).toBe(
      true,
    );
  });

  it("11. TelegramClient scrubs bot token and cookies from rejected fetchImpl network errors and API descriptions without attaching raw cause", async () => {
    const secretToken = "123456:ABC_SECRET";
    const leakyNetworkFetch: typeof fetch = async () => {
      throw new TypeError(
        `fetch failed for https://api.telegram.org/bot${secretToken}/sendMessage Cookie: A=1; MoodleSession=SECRET; PHPSESSID=XYZ`,
      );
    };

    const client = new TelegramClient(secretToken, leakyNetworkFetch);
    let caught: unknown;
    try {
      await client.sendMessage(777001, "test");
    } catch (err) {
      caught = err;
    }

    expect(caught).toBeInstanceOf(Error);
    const errObj = caught as Error & { cause?: unknown };
    expect(errObj.message).toContain("Telegram API sendMessage network error");
    expect(errObj.message).not.toContain(secretToken);
    expect(errObj.message).not.toContain("MoodleSession");
    expect(errObj.message).not.toContain("PHPSESSID");
    expect(errObj.cause).toBeUndefined();

    const leakyDescFetch: typeof fetch = async () =>
      Response.json(
        {
          ok: false,
          error_code: 401,
          description: `Unauthorized for bot${secretToken} token=${secretToken}`,
        },
        { status: 401 },
      );
    const descClient = new TelegramClient(secretToken, leakyDescFetch);
    let descErrMsg = "";
    try {
      await descClient.sendMessage(777001, "test");
    } catch (err) {
      descErrMsg = err instanceof Error ? err.message : String(err);
    }
    expect(descErrMsg).toContain("Telegram API sendMessage failed");
    expect(descErrMsg).not.toContain(secretToken);
  });
});
