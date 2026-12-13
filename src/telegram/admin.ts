import type { BotRepository } from "../db/repository";
import type { SnapshotRepository } from "../db/snapshots";
import { formatJalaliDateTime } from "../lib/jalali";
import { escapeTelegramHtml, sanitizeErrorMessage, toEnglishDigits } from "../lib/text";
import { CircuitBreaker } from "../portal/circuit-breaker";
import { CookieJar } from "../portal/cookie-jar";
import { extractCmidFromUrl } from "../portal/vu/parser";
import { executeDirectTick } from "../scheduler/executor";
import type { PlannedJobModule } from "../scheduler/planner";
import { resolveCurrentParity } from "../scheduler/reminders";
import { usesRelay, type BotSettings, type ModuleName, type SessionScope } from "../types/domain";
import type { InlineKeyboardButton, InlineKeyboardMarkup, TelegramClient, TelegramUpdate } from "./api";
import { handleStudentCommand } from "./commands";
import { formatAdminDashboard, formatConnectionLines, PERSIAN_WEEKDAYS } from "./formatters";

const PENDING_ACTION_TTL_MS = 600_000;
const VALID_VU_INTERVALS = new Set([10, 15, 30]);
const VALID_ABSENCE_LIMITS = new Set([2, 3, 4]);

const MODULE_LABELS: ReadonlyArray<{ key: ModuleName; label: string }> = [
  { key: "vu", label: "سامانه VU (درس‌ها و تکالیف)" },
  { key: "pooyaFood", label: "تغذیه پویا (سلف یاس)" },
  { key: "pooyaSchedule", label: "برنامه کلاسی پویا" },
  { key: "pooyaGrades", label: "نمرات پویا" },
  { key: "pooyaAttendance", label: "حضور و غیاب پویا" },
];

const CANCEL_ACTION_MARKUP: InlineKeyboardMarkup = {
  inline_keyboard: [[{ text: "❌ لغو عملیات", callback_data: "adm:cancel_action" }]],
};

function normalizeSlashCommand(raw: string): string {
  const firstWord = raw.trim().split(/\s+/)[0] ?? "";
  return (firstWord.split("@")[0] ?? firstWord).toLowerCase();
}

async function buildAdminDashboardPayload(
  repo: BotRepository,
  snapshots: SnapshotRepository,
  nowMs: number,
): Promise<{ text: string; replyMarkup: InlineKeyboardMarkup }> {
  const [settings, sessions, relay, termState, logs] = await Promise.all([
    repo.getSettings(),
    repo.getSessionStatuses(),
    repo.getRelayState(),
    snapshots.getPooyaTermState(),
    repo.getRecentLogs(50),
  ]);
  const parity = resolveCurrentParity(settings, termState, nowMs);
  const errorCount = logs.filter((l) => l.level === "error" || l.level === "warn").length;

  return formatAdminDashboard({
    settings,
    sessions,
    relay,
    parity,
    errorCount,
    nowMs,
  });
}

function renderSyncMenu(settings: BotSettings): { text: string; replyMarkup: InlineKeyboardMarkup } {
  const modeDesc =
    settings.transportMode === "DIRECT"
      ? "حالت فعلی: <code>DIRECT</code> (اجرای مستقیم و فوری روی Worker)"
      : settings.transportMode === "POOYA_RELAY"
        ? "پویا از طریق رله و VU مستقیم از Cloudflare همگام می‌شود."
        : "حالت فعلی: <code>PULL_RELAY</code> (زمان‌بندی فوری برای دریافت توسط رله کششی)";

  return {
    text: [
      "🔄 <b>همگام‌سازی دستی پورتال‌ها</b>",
      modeDesc,
      "",
      "بخش مورد نظر برای همگام‌سازی فوری را انتخاب کنید:",
    ].join("\n"),
    replyMarkup: {
      inline_keyboard: [
        [
          { text: "📚 سامانه VU", callback_data: "adm:sync:vu" },
          { text: "🍽️ تغذیه (سلف یاس)", callback_data: "adm:sync:food" },
        ],
        [
          { text: "🎓 نمرات پویا", callback_data: "adm:sync:grades" },
          { text: "📋 حضور و غیاب", callback_data: "adm:sync:attendance" },
        ],
        [{ text: "📅 برنامه کلاسی", callback_data: "adm:sync:schedule" }],
        [{ text: "🔙 بازگشت به پنل", callback_data: "adm:home" }],
      ],
    },
  };
}

function renderModulesView(settings: BotSettings): { text: string; replyMarkup: InlineKeyboardMarkup } {
  const lines: string[] = ["🧩 <b>مدیریت ماژول‌های ربات</b>", ""];
  const rows: InlineKeyboardButton[][] = [];

  for (const mod of MODULE_LABELS) {
    const enabled = settings.enabledModules[mod.key];
    const icon = enabled ? "✅" : "❌";
    lines.push(`${icon} ${mod.label}`);
    rows.push([
      {
        text: `${icon} ${mod.label}`,
        callback_data: `adm:mod_toggle:${mod.key}`,
      },
    ]);
  }
  rows.push([{ text: "🔙 بازگشت به پنل", callback_data: "adm:home" }]);

  return {
    text: lines.join("\n"),
    replyMarkup: { inline_keyboard: rows },
  };
}

async function renderCoursesView(
  snapshots: SnapshotRepository,
): Promise<{ text: string; replyMarkup: InlineKeyboardMarkup }> {
  const courses = await snapshots.listVuCourses(true);
  const lines: string[] = ["📚 <b>مدیریت درس‌های سامانه VU</b>", ""];
  const rows: InlineKeyboardButton[][] = [];

  if (courses.length === 0) {
    lines.push("هنوز درسی در سامانه VU ثبت نشده است.");
  } else {
    for (const course of courses) {
      const icon = course.isMuted ? "🔇" : "🔔";
      const statusText = course.isMuted ? "بی‌صدا" : "فعال";
      lines.push(
        `${icon} <b>${escapeTelegramHtml(course.title)}</b> (شناسه: <code>${escapeTelegramHtml(course.courseId)}</code>) — ${statusText}`,
      );
      rows.push([
        {
          text: `${icon} ${course.title.slice(0, 26)}`,
          callback_data: `adm:course_mute:${course.courseId}`,
        },
      ]);
    }
  }

  rows.push([{ text: "➕ افزودن دستی درس VU", callback_data: "adm:course_add" }]);
  rows.push([{ text: "🔙 بازگشت به پنل", callback_data: "adm:home" }]);

  return {
    text: lines.join("\n"),
    replyMarkup: { inline_keyboard: rows },
  };
}

function renderSchedulesView(settings: BotSettings): { text: string; replyMarkup: InlineKeyboardMarkup } {
  const dayLabel = PERSIAN_WEEKDAYS[settings.weeklyScheduleDay] ?? `روز ${settings.weeklyScheduleDay}`;
  const quietLabel =
    settings.quietHoursStart && settings.quietHoursEnd
      ? `${settings.quietHoursStart} تا ${settings.quietHoursEnd}`
      : "خاموش";
  const parityModeLabel =
    settings.parityOverride === "even"
      ? "ثابت: زوج"
      : settings.parityOverride === "odd"
        ? "ثابت: فرد"
        : "خودکار (از پویا)";

  const text = [
    "⏰ <b>تنظیمات زمان‌بندی و یادآورها</b>",
    "",
    `• بازه بررسی VU: هر <b>${settings.vuIntervalMinutes}</b> دقیقه`,
    `• یادآور رزرو غذا: <b>${settings.foodAutoRemind ? "روشن ✅" : "خاموش ❌"}</b>`,
    `• یادآور پیش از ناهار (۱۱:۳۰): <b>${settings.preLunchRemindTime ? "روشن ✅" : "خاموش ❌"}</b>`,
    `• روز ارسال برنامه هفته آینده: <b>${escapeTelegramHtml(dayLabel)}</b>`,
    `• آستانه هشدار غیبت: <b>${settings.absenceWarningThreshold}</b> جلسه`,
    `• ساعات سکوت (Quiet Hours): <code>${escapeTelegramHtml(quietLabel)}</code>`,
    `• زوج/فرد هفته: <b>${parityModeLabel}</b>`,
  ].join("\n");

  const replyMarkup: InlineKeyboardMarkup = {
    inline_keyboard: [
      [
        { text: settings.vuIntervalMinutes === 10 ? "• ۱۰د •" : "۱۰د", callback_data: "adm:set_vu_interval:10" },
        { text: settings.vuIntervalMinutes === 15 ? "• ۱۵د •" : "۱۵د", callback_data: "adm:set_vu_interval:15" },
        { text: settings.vuIntervalMinutes === 30 ? "• ۳۰د •" : "۳۰د", callback_data: "adm:set_vu_interval:30" },
      ],
      [
        {
          text: settings.foodAutoRemind ? "🍽️ یادآور غذا: روشن" : "🍽️ یادآور غذا: خاموش",
          callback_data: "adm:toggle_food_remind",
        },
        {
          text: settings.preLunchRemindTime ? "🕦 یادآور ناهار: روشن" : "🕦 یادآور ناهار: خاموش",
          callback_data: "adm:toggle_prelunch",
        },
      ],
      [
        {
          text: `📅 روز برنامه هفتگی: ${dayLabel}`,
          callback_data: "adm:toggle_weekly_day",
        },
        { text: "🌙 تنظیم ساعات سکوت", callback_data: "adm:set_quiet_hours" },
      ],
      [
        { text: settings.absenceWarningThreshold === 2 ? "• غیبت ۲ •" : "غیبت ۲", callback_data: "adm:set_absence_limit:2" },
        { text: settings.absenceWarningThreshold === 3 ? "• غیبت ۳ •" : "غیبت ۳", callback_data: "adm:set_absence_limit:3" },
        { text: settings.absenceWarningThreshold === 4 ? "• غیبت ۴ •" : "غیبت ۴", callback_data: "adm:set_absence_limit:4" },
      ],
      [
        { text: settings.parityOverride === null ? "• خودکار •" : "خودکار", callback_data: "adm:set_parity:auto" },
        { text: settings.parityOverride === "even" ? "• زوج •" : "زوج", callback_data: "adm:set_parity:even" },
        { text: settings.parityOverride === "odd" ? "• فرد •" : "فرد", callback_data: "adm:set_parity:odd" },
      ],
      [{ text: "🔙 بازگشت به پنل", callback_data: "adm:home" }],
    ],
  };

  return { text, replyMarkup };
}

async function renderTransportView(
  repo: BotRepository,
  nowMs: number,
): Promise<{ text: string; replyMarkup: InlineKeyboardMarkup }> {
  const [settings, sessions, relay] = await Promise.all([
    repo.getSettings(),
    repo.getSessionStatuses(),
    repo.getRelayState(),
  ]);

  const lines: string[] = [
    "🌐 <b>تنظیمات ارتباط، مدارشکن و نشست‌ها</b>",
    "",
    `• روش ارتباط فعلی: <code>${escapeTelegramHtml(settings.transportMode)}</code>`,
    `• وضعیت مدارشکن: <b>${settings.circuitState}</b>${settings.circuitReason ? ` (<code>${escapeTelegramHtml(settings.circuitReason)}</code>)` : ""}`,
    ...formatConnectionLines(settings, sessions, relay, nowMs),
  ];

  return {
    text: lines.join("\n"),
    replyMarkup: {
      inline_keyboard: [
        [
          {
            text: settings.transportMode === "DIRECT" ? "• DIRECT •" : "DIRECT",
            callback_data: "adm:set_transport:DIRECT",
          },
          {
            text: settings.transportMode === "PULL_RELAY" ? "• PULL_RELAY •" : "PULL_RELAY",
            callback_data: "adm:set_transport:PULL_RELAY",
          },
        ],
        [{
          text: (settings.transportMode === "POOYA_RELAY" ? "✓ " : "") + "پویا با رله، VU مستقیم",
          callback_data: "adm:set_transport:POOYA_RELAY",
        }],
        ...(settings.transportMode === "PULL_RELAY" ? [] : [[
          ...(settings.transportMode === "DIRECT"
            ? [{ text: "🍪 تزریق کوکی پویا", callback_data: "adm:cookie_inject:pooya" }]
            : []),
          { text: "🍪 تزریق کوکی VU", callback_data: "adm:cookie_inject:vu" },
        ]]),
        [
          { text: "🔓 ریست مدارشکن", callback_data: "adm:cb_reset" },
          { text: "🗑️ پاک‌سازی نشست‌ها", callback_data: "adm:session_clear" },
        ],
        [{ text: "🔙 بازگشت به پنل", callback_data: "adm:home" }],
      ],
    },
  };
}

async function renderLogsView(
  repo: BotRepository,
): Promise<{ text: string; replyMarkup: InlineKeyboardMarkup }> {
  const logs = await repo.getRecentLogs(10);
  const lines: string[] = ["📜 <b>۱۰ گزارش اخیر سیستم (Runtime Logs)</b>", ""];

  if (logs.length === 0) {
    lines.push("گزارشی در پایگاه داده ثبت نشده است.");
  } else {
    for (const row of logs) {
      const timeStr = escapeTelegramHtml(formatJalaliDateTime(row.createdAt));
      const icon = row.level === "error" ? "🔴" : row.level === "warn" ? "🟡" : "🔵";
      lines.push(
        `${icon} [<code>${escapeTelegramHtml(row.module)}</code>] ${timeStr}\n   ${escapeTelegramHtml(row.message)}`,
      );
    }
  }

  return {
    text: lines.join("\n"),
    replyMarkup: {
      inline_keyboard: [
        [
          { text: "🔄 بروزرسانی", callback_data: "adm:logs" },
          { text: "🔙 بازگشت به پنل", callback_data: "adm:home" },
        ],
      ],
    },
  };
}

async function renderHealthView(
  repo: BotRepository,
  snapshots: SnapshotRepository,
  nowMs: number,
): Promise<{ text: string; replyMarkup: InlineKeyboardMarkup }> {
  const [settings, sessions, relay, courses, slots, menu, reservations, grades, attendance, jobs] =
    await Promise.all([
      repo.getSettings(),
      repo.getSessionStatuses(),
      repo.getRelayState(),
      snapshots.listVuCourses(true),
      snapshots.listPooyaSchedule(),
      snapshots.listFoodMenu(),
      snapshots.listFoodReservations(),
      snapshots.listPooyaGrades(),
      snapshots.listPooyaAttendance(),
      repo.listJobs(),
    ]);

  const text = [
    "🩺 <b>وضعیت سلامت سیستم و پایگاه‌داده (D1)</b>",
    "",
    `• وضعیت ربات: <b>${escapeTelegramHtml(settings.botState)}</b> | ارتباط: <code>${escapeTelegramHtml(settings.transportMode)}</code>`,
    `• مدارشکن: <b>${escapeTelegramHtml(settings.circuitState)}</b> (خطای احراز: ${settings.consecutiveAuthFailures}، خطای ساختار: ${settings.consecutiveParseMismatches})`,
    ...formatConnectionLines(settings, sessions, relay, nowMs),
    "",
    "<b>📦 آمار رکوردهای D1:</b>",
    `• درس‌های VU: <b>${courses.length}</b>`,
    `• اسلات‌های برنامه کلاسی: <b>${slots.length}</b>`,
    `• روزهای منوی سلف یاس: <b>${menu.length}</b> (رزروها: <b>${reservations.length}</b>)`,
    `• نمرات ثبت‌شده: <b>${grades.length}</b>`,
    `• دروس حضور و غیاب: <b>${attendance.length}</b>`,
    `• وظایف زمان‌بندی‌شده: <b>${jobs.length}</b>`,
  ].join("\n");

  return {
    text,
    replyMarkup: {
      inline_keyboard: [
        [
          { text: "🔄 بروزرسانی", callback_data: "adm:health" },
          { text: "🔙 بازگشت به پنل", callback_data: "adm:home" },
        ],
      ],
    },
  };
}

async function editAdminPanel(
  tg: TelegramClient,
  chatId: string | number,
  messageId: number,
  view: { text: string; replyMarkup: InlineKeyboardMarkup },
): Promise<void> {
  await tg.editMessageText(chatId, messageId, view.text, {
    parseMode: "HTML",
    replyMarkup: view.replyMarkup,
    disableWebPagePreview: true,
  });
}

async function handleManualSyncCallback(
  target: string,
  chatId: string | number,
  messageId: number,
  callbackId: string,
  env: Env,
  repo: BotRepository,
  snapshots: SnapshotRepository,
  tg: TelegramClient,
  nowMs: number,
  fetchImpl?: typeof fetch,
): Promise<boolean> {
  const settings = await repo.getSettings();
  if (settings.circuitState === "OPEN") {
    await tg.answerCallbackQuery(callbackId, "مدارشکن باز است. ابتدا علت توقف را در بخش ارتباط بررسی کنید.");
    return true;
  }
  const courses = target === "vu" ? await snapshots.listVuCourses(false) : [];

  let forceModule: PlannedJobModule | null = null;
  let targetLabel = "";
  switch (target) {
    case "vu":
      forceModule = courses.length > 0 ? "vu_course" : "vu_courses_sync";
      targetLabel = "سامانه VU";
      break;
    case "food":
      forceModule = "pooya_food";
      targetLabel = "تغذیه پویا";
      break;
    case "grades":
      forceModule = "pooya_grades";
      targetLabel = "نمرات پویا";
      break;
    case "attendance":
      forceModule = "pooya_attendance";
      targetLabel = "حضور و غیاب پویا";
      break;
    case "schedule":
      forceModule = "pooya_schedule";
      targetLabel = "برنامه کلاسی پویا";
      break;
    default:
      await tg.answerCallbackQuery(callbackId, "ماژول همگام‌سازی نامعتبر است");
      return false;
  }

  if (usesRelay(settings.transportMode, forceModule)) {
    const jobsToQueue: Array<{ jobKey: string; module: string; targetId: string | null }> =
      target === "vu"
        ? [
            { jobKey: "vu:courses_sync", module: "vu_courses_sync", targetId: null },
            { jobKey: "vu:action_events", module: "vu_action_events", targetId: null },
            ...courses.map((c) => ({
              jobKey: `vu:course:${c.courseId}`,
              module: "vu_course",
              targetId: c.courseId,
            })),
          ]
        : [
            {
              jobKey:
                forceModule === "pooya_grades"
                  ? "pooya:grades"
                  : forceModule === "pooya_food"
                    ? "pooya:tue_food"
                    : `manual:${forceModule}`,
              module: forceModule,
              targetId: null,
            },
          ];

    for (const item of jobsToQueue) {
      const existing = await repo.getJob(item.jobKey);
      await repo.upsertJob({
        jobKey: item.jobKey,
        module: item.module,
        targetId: item.targetId,
        nextRunAt: nowMs,
        lastRunAt: existing?.lastRunAt ?? null,
        lastStatus: "queued",
        consecutiveFailures: existing?.consecutiveFailures ?? 0,
      });
    }

    await repo.appendLog("info", "admin", `Queued immediate PULL_RELAY sync for ${target}`, { target }, nowMs);
    await editAdminPanel(tg, chatId, messageId, {
      text: [
        `⏳ <b>همگام‌سازی ${escapeTelegramHtml(targetLabel)} در صف رله کششی قرار گرفت</b>`,
        `تعداد وظیفه ثبت‌شده برای اجرای فوری: <b>${jobsToQueue.length}</b>`,
        "در اولین اتصال بعدی رله محلی (Pull Relay)، همگام‌سازی انجام و نتیجه اطلاع‌رسانی می‌شود.",
      ].join("\n"),
      replyMarkup: {
        inline_keyboard: [
          [
            { text: "🔄 بازگشت به منوی همگام‌سازی", callback_data: "adm:sync_menu" },
            { text: "🔙 پنل مدیریت", callback_data: "adm:home" },
          ],
        ],
      },
    });
    await tg.answerCallbackQuery(callbackId, "در صف رله قرار گرفت");
    return true;
  }

  await tg.answerCallbackQuery(callbackId, `در حال همگام‌سازی ${targetLabel}...`);

  try {
    const summary = await executeDirectTick({
      env,
      repo,
      snapshots,
      nowMs,
      fetchImpl,
      forceModule,
      sendAlert: async (alert) => {
        await tg.sendMessage(chatId, alert.text, {
          parseMode: alert.parseMode === "HTML" ? "HTML" : undefined,
          disableWebPagePreview: true,
        });
      },
    });

    const failed = summary.failureCodes.length;
    const succeeded = summary.jobsExecuted - failed;
    const badge = !summary.jobsExecuted ? "⏸️" : !failed ? "✅" : succeeded ? "⚠️" : "❌";
    await editAdminPanel(tg, chatId, messageId, {
      text: [
        `${badge} <b>نتیجه همگام‌سازی مستقیم (${escapeTelegramHtml(targetLabel)})</b>`,
        `• وظایف برنامه‌ریزی‌شده: <b>${summary.jobsPlanned}</b>`,
        `• وظایف اجراشده: <b>${summary.jobsExecuted}</b>`,
        `• موفق: <b>${succeeded}</b> | ناموفق: <b>${failed}</b>`,
        failed ? `• خطا: <code>${summary.failureCodes.join(", ")}</code>` : "",
        !summary.jobsExecuted ? "هیچ عملیاتی انجام نشد. وضعیت ربات و همگام‌سازی جاری را بررسی کنید." : "",
        `• اعلان‌های ارسال‌شده: <b>${summary.alertsEmitted}</b>`,
        summary.circuitOpened ? "🚨 <b>توجه: مدارشکن در حین اجرا باز (OPEN) شد.</b>" : "",
      ]
        .filter(Boolean)
        .join("\n"),
      replyMarkup: {
        inline_keyboard: [
          [
            { text: "🔄 بازگشت به منوی همگام‌سازی", callback_data: "adm:sync_menu" },
            { text: "🔙 پنل مدیریت", callback_data: "adm:home" },
          ],
        ],
      },
    });
  } catch (err) {
    const rawErrMsg = err instanceof Error ? err.message : String(err);
    const errMsg = sanitizeErrorMessage(rawErrMsg, [
      env.TG_BOT_TOKEN,
      env.TG_WEBHOOK_SECRET,
      env.UM_USERNAME,
      env.UM_PASSWORD,
      env.SESSION_ENC_KEY,
      env.RELAY_AUTH_SECRET,
    ]);
    await repo.appendLog("error", "admin", `Manual sync ${target} failed`, { error: errMsg }, nowMs);
    await editAdminPanel(tg, chatId, messageId, {
      text: `❌ <b>خطا در همگام‌سازی ${escapeTelegramHtml(targetLabel)}:</b>\n<code>${escapeTelegramHtml(errMsg)}</code>`,
      replyMarkup: {
        inline_keyboard: [
          [
            { text: "🔄 بازگشت به منوی همگام‌سازی", callback_data: "adm:sync_menu" },
            { text: "🔙 پنل مدیریت", callback_data: "adm:home" },
          ],
        ],
      },
    });
  }
  return true;
}

/**
 * Handles inline `/admin` callback queries (`adm:*`).
 */
export async function handleAdminCallback(
  data: string,
  chatId: string | number,
  messageId: number,
  callbackId: string,
  env: Env,
  repo: BotRepository,
  snapshots: SnapshotRepository,
  tg: TelegramClient,
  opts?: { nowMs?: number; fetchImpl?: typeof fetch },
): Promise<boolean> {
  if (!data.startsWith("adm:")) {
    return false;
  }

  const nowMs = opts?.nowMs ?? Date.now();

  if (data === "adm:home") {
    const view = await buildAdminDashboardPayload(repo, snapshots, nowMs);
    await editAdminPanel(tg, chatId, messageId, view);
    await tg.answerCallbackQuery(callbackId);
    return true;
  }

  if (data === "adm:toggle_pause") {
    const current = await repo.getSettings();
    const nextState = current.botState === "ACTIVE" ? "PAUSED" : "ACTIVE";
    await repo.updateSettings({ botState: nextState }, nowMs);
    await repo.appendLog("info", "admin", `Bot state switched to ${nextState}`, undefined, nowMs);
    const view = await buildAdminDashboardPayload(repo, snapshots, nowMs);
    await editAdminPanel(tg, chatId, messageId, view);
    await tg.answerCallbackQuery(
      callbackId,
      nextState === "PAUSED" ? "ربات متوقف شد" : "ربات فعال شد",
    );
    return true;
  }

  if (data === "adm:toggle_exam") {
    const current = await repo.getSettings();
    const nextExam = !current.examMode;
    await repo.updateSettings({ examMode: nextExam }, nowMs);
    await repo.appendLog(
      "info",
      "admin",
      `Exam mode ${nextExam ? "enabled" : "disabled"}`,
      undefined,
      nowMs,
    );
    const view = await buildAdminDashboardPayload(repo, snapshots, nowMs);
    await editAdminPanel(tg, chatId, messageId, view);
    await tg.answerCallbackQuery(callbackId, nextExam ? "حالت امتحان روشن شد" : "حالت امتحان خاموش شد");
    return true;
  }

  if (data === "adm:sync_menu") {
    const settings = await repo.getSettings();
    await editAdminPanel(tg, chatId, messageId, renderSyncMenu(settings));
    await tg.answerCallbackQuery(callbackId);
    return true;
  }

  if (data.startsWith("adm:sync:")) {
    const target = data.slice("adm:sync:".length);
    return handleManualSyncCallback(
      target,
      chatId,
      messageId,
      callbackId,
      env,
      repo,
      snapshots,
      tg,
      nowMs,
      opts?.fetchImpl,
    );
  }

  if (data === "adm:modules") {
    const settings = await repo.getSettings();
    await editAdminPanel(tg, chatId, messageId, renderModulesView(settings));
    await tg.answerCallbackQuery(callbackId);
    return true;
  }

  if (data.startsWith("adm:mod_toggle:")) {
    const modKey = data.slice("adm:mod_toggle:".length) as ModuleName;
    if (!MODULE_LABELS.some((m) => m.key === modKey)) {
      await tg.answerCallbackQuery(callbackId, "ماژول نامعتبر است");
      return false;
    }
    const settings = await repo.getSettings();
    const nextEnabled = !settings.enabledModules[modKey];
    const updated = await repo.updateSettings(
      {
        enabledModules: {
          ...settings.enabledModules,
          [modKey]: nextEnabled,
        },
      },
      nowMs,
    );
    await repo.appendLog("info", "admin", `Module ${modKey} set to ${nextEnabled}`, undefined, nowMs);
    await editAdminPanel(tg, chatId, messageId, renderModulesView(updated));
    await tg.answerCallbackQuery(callbackId, nextEnabled ? "ماژول فعال شد" : "ماژول غیرفعال شد");
    return true;
  }

  if (data === "adm:courses") {
    const view = await renderCoursesView(snapshots);
    await editAdminPanel(tg, chatId, messageId, view);
    await tg.answerCallbackQuery(callbackId);
    return true;
  }

  if (data.startsWith("adm:course_mute:")) {
    const courseId = data.slice("adm:course_mute:".length);
    const courses = await snapshots.listVuCourses(true);
    const target = courses.find((c) => c.courseId === courseId);
    if (!target) {
      await tg.answerCallbackQuery(callbackId, "درس پیدا نشد");
      return false;
    }
    const nextMuted = !target.isMuted;
    await snapshots.setVuCourseMuted(courseId, nextMuted);
    await repo.appendLog(
      "info",
      "admin",
      `VU course ${courseId} muted=${nextMuted}`,
      { courseId, nextMuted },
      nowMs,
    );
    const view = await renderCoursesView(snapshots);
    await editAdminPanel(tg, chatId, messageId, view);
    await tg.answerCallbackQuery(callbackId, nextMuted ? "درس بی‌صدا شد" : "درس فعال شد");
    return true;
  }

  if (data === "adm:course_add") {
    await repo.updateSettings(
      {
        adminPendingAction: {
          type: "add_vu_course",
          expiresAt: nowMs + PENDING_ACTION_TTL_MS,
        },
      },
      nowMs,
    );
    await editAdminPanel(tg, chatId, messageId, {
      text: [
        "➕ <b>افزودن درس جدید در VU</b>",
        "",
        "لطفاً لینک کامل درس در سامانه VU را ارسال کنید:",
        "<code>https://vu.um.ac.ir/course/view.php?id=12345</code>",
        "",
        "⏳ مهلت ارسال: ۱۰ دقیقه",
      ].join("\n"),
      replyMarkup: CANCEL_ACTION_MARKUP,
    });
    await tg.answerCallbackQuery(callbackId);
    return true;
  }

  if (data === "adm:schedules") {
    const settings = await repo.getSettings();
    await editAdminPanel(tg, chatId, messageId, renderSchedulesView(settings));
    await tg.answerCallbackQuery(callbackId);
    return true;
  }

  if (data.startsWith("adm:set_vu_interval:")) {
    const val = Number.parseInt(data.slice("adm:set_vu_interval:".length), 10);
    if (!VALID_VU_INTERVALS.has(val)) {
      await tg.answerCallbackQuery(callbackId, "مقدار نامعتبر");
      return false;
    }
    const updated = await repo.updateSettings({ vuIntervalMinutes: val }, nowMs);
    await editAdminPanel(tg, chatId, messageId, renderSchedulesView(updated));
    await tg.answerCallbackQuery(callbackId, `بازه VU روی ${val} دقیقه تنظیم شد`);
    return true;
  }

  if (data === "adm:toggle_food_remind") {
    const current = await repo.getSettings();
    const updated = await repo.updateSettings({ foodAutoRemind: !current.foodAutoRemind }, nowMs);
    await editAdminPanel(tg, chatId, messageId, renderSchedulesView(updated));
    await tg.answerCallbackQuery(callbackId);
    return true;
  }

  if (data === "adm:toggle_prelunch") {
    const current = await repo.getSettings();
    const nextVal = current.preLunchRemindTime ? null : "11:30";
    const updated = await repo.updateSettings({ preLunchRemindTime: nextVal }, nowMs);
    await editAdminPanel(tg, chatId, messageId, renderSchedulesView(updated));
    await tg.answerCallbackQuery(callbackId);
    return true;
  }

  if (data === "adm:toggle_weekly_day") {
    const current = await repo.getSettings();
    const nextDay = current.weeklyScheduleDay === 5 ? 6 : 5;
    const updated = await repo.updateSettings({ weeklyScheduleDay: nextDay }, nowMs);
    await editAdminPanel(tg, chatId, messageId, renderSchedulesView(updated));
    await tg.answerCallbackQuery(callbackId);
    return true;
  }

  if (data.startsWith("adm:set_absence_limit:")) {
    const val = Number.parseInt(data.slice("adm:set_absence_limit:".length), 10);
    if (!VALID_ABSENCE_LIMITS.has(val)) {
      await tg.answerCallbackQuery(callbackId, "مقدار نامعتبر");
      return false;
    }
    const updated = await repo.updateSettings({ absenceWarningThreshold: val }, nowMs);
    await editAdminPanel(tg, chatId, messageId, renderSchedulesView(updated));
    await tg.answerCallbackQuery(callbackId, `حد هشدار غیبت روی ${val} تنظیم شد`);
    return true;
  }

  if (data === "adm:set_quiet_hours") {
    await repo.updateSettings(
      {
        adminPendingAction: {
          type: "set_quiet_hours",
          expiresAt: nowMs + PENDING_ACTION_TTL_MS,
        },
      },
      nowMs,
    );
    await editAdminPanel(tg, chatId, messageId, {
      text: [
        "🌙 <b>تنظیم ساعات سکوت (Quiet Hours)</b>",
        "",
        "بازه زمانی را به صورت <code>HH:MM-HH:MM</code> ارسال کنید (مثال: <code>00:30-07:00</code> یا <code>23:30-07:00</code>).",
        "برای غیرفعال‌سازی عبارت <code>off</code> یا <code>خاموش</code> را بفرستید.",
      ].join("\n"),
      replyMarkup: CANCEL_ACTION_MARKUP,
    });
    await tg.answerCallbackQuery(callbackId);
    return true;
  }

  if (data.startsWith("adm:set_parity:")) {
    const val = data.slice("adm:set_parity:".length);
    if (val !== "auto" && val !== "even" && val !== "odd") {
      await tg.answerCallbackQuery(callbackId, "مقدار نامعتبر");
      return false;
    }
    const updated = await repo.updateSettings(
      { parityOverride: val === "auto" ? null : val },
      nowMs,
    );
    await editAdminPanel(tg, chatId, messageId, renderSchedulesView(updated));
    await tg.answerCallbackQuery(callbackId);
    return true;
  }

  if (data === "adm:transport") {
    await editAdminPanel(tg, chatId, messageId, await renderTransportView(repo, nowMs));
    await tg.answerCallbackQuery(callbackId);
    return true;
  }

  if (data.startsWith("adm:set_transport:")) {
    const mode = data.slice("adm:set_transport:".length);
    if (mode !== "DIRECT" && mode !== "PULL_RELAY" && mode !== "POOYA_RELAY") {
      await tg.answerCallbackQuery(callbackId, "حالت ارتباط نامعتبر");
      return false;
    }
    await repo.updateSettings({ transportMode: mode }, nowMs);
    await repo.appendLog("info", "admin", `Transport mode switched to ${mode}`, undefined, nowMs);
    await editAdminPanel(tg, chatId, messageId, await renderTransportView(repo, nowMs));
    await tg.answerCallbackQuery(callbackId, `حالت ارتباط روی ${mode} قرار گرفت`);
    return true;
  }

  if (data === "adm:cb_reset") {
    await new CircuitBreaker(repo).reset(nowMs);
    await editAdminPanel(tg, chatId, messageId, await renderTransportView(repo, nowMs));
    await tg.answerCallbackQuery(callbackId, "مدارشکن ریست شد");
    return true;
  }

  if (data === "adm:session_clear") {
    await repo.clearSession();
    await repo.appendLog("info", "admin", "All encrypted sessions cleared", undefined, nowMs);
    await editAdminPanel(tg, chatId, messageId, await renderTransportView(repo, nowMs));
    await tg.answerCallbackQuery(callbackId, "تمام نشست‌ها پاک شدند");
    return true;
  }

  if (data === "adm:cookie_inject:pooya" || data === "adm:cookie_inject:vu") {
    const scope: SessionScope = data === "adm:cookie_inject:pooya" ? "pooya" : "vu";
    const settings = await repo.getSettings();
    if (usesRelay(settings.transportMode, scope + "_session")) {
      await tg.answerCallbackQuery(callbackId, "نشست این سامانه روی دستگاه رله است. کوکی ارسال نکنید.");
      return true;
    }
    await repo.updateSettings(
      {
        adminPendingAction: {
          type: "cookie_inject",
          expiresAt: nowMs + PENDING_ACTION_TTL_MS,
          meta: { scope },
        },
      },
      nowMs,
    );

    const domainLabel = scope === "pooya" ? "پویا (pooya.um.ac.ir)" : "VU (vu.um.ac.ir)";
    const ipBindingWarning =
      "\n\n⚠️ <b>هشدار حالت DIRECT (IP-Binding)</b>\nآی‌پی Worker با مرورگر شما متفاوت است و ممکن است دانشگاه نشست را رد کند.";

    await editAdminPanel(tg, chatId, messageId, {
      text: [
        `🍪 <b>تزریق دستی کوکی برای ${escapeTelegramHtml(domainLabel)}</b>`,
        "",
        "رشته هدر <code>Cookie</code> مرورگر خود را به شکل <code>NAME=VALUE; ...</code> ارسال کنید.",
        "🔒 کوکی‌ها پس از دریافت با کلید رمزنگاری AES-GCM ذخیره می‌شوند و در گزارش‌ها ثبت نخواهند شد." +
          ipBindingWarning,
      ].join("\n"),
      replyMarkup: CANCEL_ACTION_MARKUP,
    });
    await tg.answerCallbackQuery(callbackId);
    return true;
  }

  if (data === "adm:logs") {
    await editAdminPanel(tg, chatId, messageId, await renderLogsView(repo));
    await tg.answerCallbackQuery(callbackId);
    return true;
  }

  if (data === "adm:health") {
    await editAdminPanel(tg, chatId, messageId, await renderHealthView(repo, snapshots, nowMs));
    await tg.answerCallbackQuery(callbackId);
    return true;
  }

  if (data === "adm:cancel_action") {
    await repo.updateSettings({ adminPendingAction: null }, nowMs);
    const view = await buildAdminDashboardPayload(repo, snapshots, nowMs);
    await editAdminPanel(tg, chatId, messageId, view);
    await tg.answerCallbackQuery(callbackId, "عملیات لغو شد");
    return true;
  }

  await tg.answerCallbackQuery(callbackId, "دستور مدیریت ناشناخته");
  return false;
}

/**
 * Processes follow-up text input for active non-expired `settings.adminPendingAction`.
 */
export async function handlePendingAdminInput(
  text: string,
  chatId: string | number,
  env: Env,
  repo: BotRepository,
  snapshots: SnapshotRepository,
  tg: TelegramClient,
  nowMs: number = Date.now(),
): Promise<boolean> {
  const settings = await repo.getSettings();
  const pending = settings.adminPendingAction;
  if (!pending) {
    return false;
  }

  if (pending.expiresAt <= nowMs) {
    await repo.updateSettings({ adminPendingAction: null }, nowMs);
    return false;
  }

  const trimmed = text.trim();

  switch (pending.type) {
    case "add_vu_course": {
      let parsed: URL | null = null;
      try {
        parsed = new URL(trimmed);
      } catch {
        parsed = null;
      }

      const courseId =
        parsed &&
        parsed.protocol === "https:" &&
        parsed.hostname.toLowerCase() === "vu.um.ac.ir" &&
        parsed.pathname === "/course/view.php"
          ? extractCmidFromUrl(trimmed)
          : null;

      if (!courseId) {
        await tg.sendMessage(
          chatId,
          "❌ لینک واردشده معتبر نیست.\nلطفاً لینک کامل درس را به شکل <code>https://vu.um.ac.ir/course/view.php?id=12345</code> ارسال کنید.",
          { parseMode: "HTML", replyMarkup: CANCEL_ACTION_MARKUP },
        );
        return true;
      }

      const existing = (await snapshots.listVuCourses(true)).find(
        (c) => c.courseId === courseId,
      );
      const canonicalUrl = `https://vu.um.ac.ir/course/view.php?id=${courseId}`;
      await snapshots.upsertVuCourse({
        courseId,
        url: canonicalUrl,
        title: existing?.title ?? `درس VU #${courseId}`,
        isMuted: existing?.isMuted ?? false,
        initialized: existing?.initialized ?? false,
        lastCheckedAt: existing?.lastCheckedAt ?? null,
      });
      await repo.updateSettings({ adminPendingAction: null }, nowMs);
      await repo.appendLog("info", "admin", `Upserted VU course ${courseId}`, { courseId }, nowMs);
      await tg.sendMessage(
        chatId,
        `✅ درس با شناسه <code>${escapeTelegramHtml(courseId)}</code> با موفقیت ثبت شد.`,
        {
          parseMode: "HTML",
          replyMarkup: {
            inline_keyboard: [[{ text: "📚 مشاهده درس‌های VU", callback_data: "adm:courses" }]],
          },
        },
      );
      return true;
    }

    case "set_quiet_hours": {
      const normalized = toEnglishDigits(trimmed);
      if (/^(?:off|خاموش)$/i.test(normalized)) {
        await repo.updateSettings(
          { quietHoursStart: null, quietHoursEnd: null, adminPendingAction: null },
          nowMs,
        );
        await repo.appendLog("info", "admin", "Quiet hours disabled", undefined, nowMs);
        await tg.sendMessage(chatId, "✅ ساعات سکوت غیرفعال شد.", {
          parseMode: "HTML",
          replyMarkup: {
            inline_keyboard: [[{ text: "⏰ بازگشت به تنظیمات", callback_data: "adm:schedules" }]],
          },
        });
        return true;
      }

      const match = normalized.match(/^(\d{1,2}):(\d{2})\s*[-–—]\s*(\d{1,2}):(\d{2})$/);
      if (!match) {
        await tg.sendMessage(
          chatId,
          "❌ فرمت نامعتبر است. مثال صحیح: <code>00:30-07:00</code> یا <code>off</code>",
          { parseMode: "HTML", replyMarkup: CANCEL_ACTION_MARKUP },
        );
        return true;
      }

      const sh = Number.parseInt(match[1]!, 10);
      const sm = Number.parseInt(match[2]!, 10);
      const eh = Number.parseInt(match[3]!, 10);
      const em = Number.parseInt(match[4]!, 10);

      if (
        sh < 0 ||
        sh > 23 ||
        sm < 0 ||
        sm > 59 ||
        eh < 0 ||
        eh > 23 ||
        em < 0 ||
        em > 59 ||
        (sh === eh && sm === em)
      ) {
        await tg.sendMessage(
          chatId,
          "❌ ساعت باید بین 00:00 تا 23:59 باشد و زمان شروع و پایان متفاوت باشند.",
          { parseMode: "HTML", replyMarkup: CANCEL_ACTION_MARKUP },
        );
        return true;
      }

      const startStr = `${String(sh).padStart(2, "0")}:${String(sm).padStart(2, "0")}`;
      const endStr = `${String(eh).padStart(2, "0")}:${String(em).padStart(2, "0")}`;

      await repo.updateSettings(
        { quietHoursStart: startStr, quietHoursEnd: endStr, adminPendingAction: null },
        nowMs,
      );
      await repo.appendLog(
        "info",
        "admin",
        `Quiet hours set to ${startStr}-${endStr}`,
        undefined,
        nowMs,
      );
      await tg.sendMessage(
        chatId,
        `✅ ساعات سکوت روی <code>${escapeTelegramHtml(startStr)} تا ${escapeTelegramHtml(endStr)}</code> تنظیم شد.`,
        {
          parseMode: "HTML",
          replyMarkup: {
            inline_keyboard: [[{ text: "⏰ بازگشت به تنظیمات", callback_data: "adm:schedules" }]],
          },
        },
      );
      return true;
    }

    case "cookie_inject": {
      const scopeRaw = pending.meta?.scope;
      const scope: SessionScope | null =
        scopeRaw === "pooya" || scopeRaw === "vu" ? scopeRaw : null;
      if (!scope || usesRelay(settings.transportMode, scope + "_session")) {
        await repo.updateSettings({ adminPendingAction: null }, nowMs);
        return true;
      }

      const domain = scope === "pooya" ? "pooya.um.ac.ir" : "vu.um.ac.ir";
      const cookies = CookieJar.fromRawCookieHeader(trimmed, domain);
      if (cookies.length === 0) {
        await tg.sendMessage(
          chatId,
          "❌ هیچ کوکی معتبری در متن ارسالی یافت نشد. لطفاً فرمت <code>NAME=VALUE; ...</code> را ارسال کنید.",
          { parseMode: "HTML", replyMarkup: CANCEL_ACTION_MARKUP },
        );
        return true;
      }

      await repo.saveEncryptedSession(scope, cookies, env.SESSION_ENC_KEY, nowMs, null);
      await repo.updateSettings({ adminPendingAction: null }, nowMs);
      await repo.appendLog(
        "info",
        "admin",
        `Encrypted session cookies stored for ${scope}`,
        { scope, cookieCount: cookies.length },
        nowMs,
      );

      await tg.sendMessage(
        chatId,
        `✅ تعداد <b>${cookies.length}</b> کوکی برای <code>${scope}</code> رمزنگاری و ذخیره شد.`,
        {
          parseMode: "HTML",
          replyMarkup: {
            inline_keyboard: [[{ text: "🌐 مدیریت نشست‌ها", callback_data: "adm:transport" }]],
          },
        },
      );
      return true;
    }

    default:
      await repo.updateSettings({ adminPendingAction: null }, nowMs);
      return false;
  }
}

/**
 * Top-level Telegram update dispatcher for messages and inline callback queries.
 */
export async function handleTelegramUpdate(
  update: TelegramUpdate,
  env: Env,
  repo: BotRepository,
  snapshots: SnapshotRepository,
  tg: TelegramClient,
  opts?: { nowMs?: number; fetchImpl?: typeof fetch },
): Promise<void> {
  const nowMs = opts?.nowMs ?? Date.now();

  if (update.callback_query) {
    const cb = update.callback_query;
    const chatId = cb.message?.chat.id ?? cb.from.id;
    const messageId = cb.message?.message_id;
    const data = cb.data ?? "";

    if (data.startsWith("adm:") && messageId !== undefined) {
      await handleAdminCallback(data, chatId, messageId, cb.id, env, repo, snapshots, tg, opts);
      return;
    }

    if (data.startsWith("cmd:")) {
      const handled = await handleStudentCommand(
        data,
        chatId,
        repo,
        snapshots,
        tg,
        nowMs,
        messageId,
      );
      await tg.answerCallbackQuery(cb.id, handled ? undefined : "دستور نامعتبر است");
      return;
    }

    await tg.answerCallbackQuery(cb.id);
    return;
  }

  const msg = update.message;
  if (!msg?.text) {
    return;
  }

  const chatId = msg.chat.id;
  const text = msg.text.trim();
  if (!text) {
    return;
  }

  if (text.startsWith("/")) {
    const cmd = normalizeSlashCommand(text);
    if (cmd === "/admin") {
      const view = await buildAdminDashboardPayload(repo, snapshots, nowMs);
      await tg.sendMessage(chatId, view.text, {
        parseMode: "HTML",
        replyMarkup: view.replyMarkup,
        disableWebPagePreview: true,
      });
      return;
    }

    if (cmd === "/cancel") {
      await repo.updateSettings({ adminPendingAction: null }, nowMs);
      await tg.sendMessage(chatId, "✅ عملیات در انتظار لغو شد.", {
        parseMode: "HTML",
        replyMarkup: {
          inline_keyboard: [[{ text: "🏠 منوی اصلی", callback_data: "cmd:menu" }]],
        },
      });
      return;
    }

    if (cmd === "/reset_circuit") {
      await new CircuitBreaker(repo).reset(nowMs);
      await tg.sendMessage(chatId, "🔓 مدارشکن حفاظتی با موفقیت به حالت CLOSED ریست شد.", {
        parseMode: "HTML",
      });
      return;
    }

    const handledStudent = await handleStudentCommand(text, chatId, repo, snapshots, tg, nowMs);
    if (handledStudent) {
      return;
    }
  } else {
    const handledPending = await handlePendingAdminInput(
      text,
      chatId,
      env,
      repo,
      snapshots,
      tg,
      nowMs,
    );
    if (handledPending) {
      return;
    }
  }

  await tg.sendMessage(
    chatId,
    "دستور یا پیام شما شناخته نشد. برای مشاهده منوی اصلی از /menu یا دکمه زیر استفاده کنید:",
    {
      parseMode: "HTML",
      replyMarkup: {
        inline_keyboard: [[{ text: "🏠 منوی اصلی", callback_data: "cmd:menu" }]],
      },
    },
  );
}
