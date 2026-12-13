import { formatJalaliDate, formatJalaliDateTime } from "../lib/jalali";
import { escapeTelegramHtml } from "../lib/text";
import { detectNextWeekMenuOpened, findUnreservedNextWeekDays } from "../portal/pooya/food";
import { filterScheduleForParity } from "../portal/pooya/schedule";
import type {
  AttendanceCourseRecord,
  BotSettings,
  FoodMenuDay,
  FoodReservationDay,
  Parity,
  PooyaGradeItem,
  RelayState,
  ScheduleSlot,
  SessionScope,
  SubmissionStatus,
  VuItemRecord,
} from "../types/domain";
import type { InlineKeyboardButton, InlineKeyboardMarkup } from "./api";

const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;
const MAX_DEADLINE_BUTTON_ROWS = 5;

export const PERSIAN_WEEKDAYS = [
  "شنبه",
  "یکشنبه",
  "دوشنبه",
  "سه‌شنبه",
  "چهارشنبه",
  "پنجشنبه",
  "جمعه",
] as const;

export function formatParityLabel(parity: Parity | null): string {
  if (parity === "even") return "زوج";
  if (parity === "odd") return "فرد";
  return "نامشخص";
}

function formatGCalUtcTimestamp(epochMs: number): string {
  return new Date(epochMs)
    .toISOString()
    .replace(/[-:]/g, "")
    .replace(/\.\d{3}Z$/, "Z");
}

function formatRemainingTimeFa(remainingMs: number): string {
  if (remainingMs <= 0) {
    return "مهلت گذشته است";
  }
  const totalMinutes = Math.max(1, Math.round(remainingMs / 60_000));
  if (totalMinutes < 60) {
    return `${totalMinutes} دقیقه`;
  }
  const totalHours = Math.floor(totalMinutes / 60);
  const minutes = totalMinutes % 60;
  if (totalHours >= 24) {
    const days = Math.floor(totalHours / 24);
    const hours = totalHours % 24;
    return hours > 0 ? `${days} روز و ${hours} ساعت` : `${days} روز`;
  }
  return minutes > 0 ? `${totalHours} ساعت و ${minutes} دقیقه` : `${totalHours} ساعت`;
}

function formatSubmissionStatusFa(status: SubmissionStatus): string {
  switch (status) {
    case "submitted":
      return "تحویل شده";
    case "draft":
      return "پیش‌نویس (نهایی نشده)";
    case "new":
      return "تحویل نشده";
    default:
      return "نامشخص";
  }
}

function formatScheduleSlotLine(slot: ScheduleSlot): string {
  const parityTag =
    slot.weekType === "even" ? " (زوج)" : slot.weekType === "odd" ? " (فرد)" : "";
  const roomPart = slot.room ? ` — کلاس ${escapeTelegramHtml(slot.room)}` : "";
  const teacherPart = slot.teacher ? ` | استاد ${escapeTelegramHtml(slot.teacher)}` : "";
  return `• <b>${escapeTelegramHtml(slot.courseName)}</b>${parityTag}: ${escapeTelegramHtml(slot.startTime)} تا ${escapeTelegramHtml(slot.endTime)}${roomPart}${teacherPart}`;
}

function truncateButtonLabel(text: string, maxLen = 22): string {
  const trimmed = text.trim();
  if (trimmed.length <= maxLen) return trimmed;
  return `${trimmed.slice(0, maxLen - 1)}…`;
}

function normalizeHttpUrl(url: string): string | null {
  const trimmed = url.trim();
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      return null;
    }
    return parsed.toString();
  } catch {
    return null;
  }
}

/**
 * Builds a Google Calendar event template URL spanning `[dueAt - 1h, dueAt]` in UTC.
 */
export function buildGoogleCalendarUrl(params: {
  title: string;
  courseTitle: string;
  dueAt: number;
  url: string;
}): string {
  const startMs = params.dueAt - HOUR_MS;
  const endMs = params.dueAt;
  const normalizedUrl = normalizeHttpUrl(params.url);
  const gcal = new URL("https://calendar.google.com/calendar/render");
  gcal.searchParams.set("action", "TEMPLATE");
  gcal.searchParams.set("text", `${params.title} (${params.courseTitle})`);
  gcal.searchParams.set(
    "dates",
    `${formatGCalUtcTimestamp(startMs)}/${formatGCalUtcTimestamp(endMs)}`,
  );
  gcal.searchParams.set(
    "details",
    normalizedUrl
      ? `درس: ${params.courseTitle}\nلینک VU: ${normalizedUrl}`
      : `درس: ${params.courseTitle}`,
  );
  if (normalizedUrl) {
    gcal.searchParams.set("location", normalizedUrl);
  }
  return gcal.toString();
}

/**
 * Builds the student main menu text and inline navigation keyboard.
 */
export function formatWelcomeMenu(): { text: string; replyMarkup: InlineKeyboardMarkup } {
  const text = [
    "🎓 <b>دستیار هوشمند دانشگاه فردوسی مشهد (پویا + VU)</b>",
    "",
    "برای مشاهده اطلاعات هر بخش، از دکمه‌های زیر یا دستورات متنی استفاده کنید:",
    "• /today — خلاصه امروز (کلاس‌ها، ناهار، مهلت‌ها)",
    "• /schedule — برنامه کلاسی هفتگی (با تغییر هفته زوج/فرد)",
    "• /food — وضعیت رزرو و منوی سلف یاس",
    "• /grades — آخرین نمرات ثبت‌شده در پویا",
    "• /attendance — وضعیت حضور و غیاب",
    "• /deadlines — مهلت تکالیف و آزمون‌های VU",
    "• /admin — پنل تنظیمات و مدیریت ربات",
  ].join("\n");

  const replyMarkup: InlineKeyboardMarkup = {
    inline_keyboard: [
      [
        { text: "☀️ امروز", callback_data: "cmd:today" },
        { text: "📅 برنامه هفتگی", callback_data: "cmd:schedule:current" },
      ],
      [
        { text: "🍽️ غذای سلف یاس", callback_data: "cmd:food" },
        { text: "🎓 نمرات", callback_data: "cmd:grades" },
      ],
      [
        { text: "📋 حضور و غیاب", callback_data: "cmd:attendance" },
        { text: "⏰ مهلت‌های VU", callback_data: "cmd:deadlines" },
      ],
    ],
  };

  return { text, replyMarkup };
}

/**
 * Formats today's RTL student briefing (classes, Yas Self lunch reservation, urgent 24h deadlines).
 */
export function formatTodayBrief(params: {
  nowMs: number;
  parity: Parity | null;
  todaySlots: ScheduleSlot[];
  todayLunch: FoodReservationDay | null;
  urgentDeadlines: Array<VuItemRecord & { courseTitle: string }>;
}): string {
  const dateLabel = escapeTelegramHtml(formatJalaliDate(new Date(params.nowMs), true));
  const parityText = `هفته ${formatParityLabel(params.parity)}`;
  const lines: string[] = [
    `☀️ <b>خلاصه امروز — ${dateLabel}</b>`,
    `📆 وضعیت هفته: <b>${escapeTelegramHtml(parityText)}</b>`,
  ];

  lines.push("", "<b>📚 کلاس‌های امروز:</b>");
  if (params.todaySlots.length > 0) {
    for (const slot of params.todaySlots) {
      lines.push(formatScheduleSlotLine(slot));
    }
  } else {
    lines.push("• امروز کلاسی ثبت نشده است.");
  }

  lines.push("", "<b>🍽️ ناهار امروز (سلف یاس):</b>");
  if (params.todayLunch) {
    lines.push(
      `• <b>${escapeTelegramHtml(params.todayLunch.foodName)}</b> (${escapeTelegramHtml(params.todayLunch.selfName)}) — ${escapeTelegramHtml(params.todayLunch.status)}`,
    );
  } else {
    lines.push("• رزروی برای ناهار امروز ثبت نشده است.");
  }

  lines.push("", "<b>⏰ مهلت‌های فوری (۲۴ ساعت آینده):</b>");
  if (params.urgentDeadlines.length > 0) {
    for (const item of params.urgentDeadlines) {
      const rem = item.dueAt !== null ? formatRemainingTimeFa(item.dueAt - params.nowMs) : "نامشخص";
      lines.push(
        `• 🔴 <b>${escapeTelegramHtml(item.title)}</b> (${escapeTelegramHtml(item.courseTitle)}) — ${escapeTelegramHtml(rem)}`,
      );
    }
  } else {
    lines.push("• مهلت فوری در ۲۴ ساعت آینده وجود ندارد.");
  }

  return lines.join("\n");
}

/**
 * Formats the weekly class schedule filtered by parity with an inline current/next week toggle.
 */
export function formatWeeklySchedule(params: {
  slots: ScheduleSlot[];
  parity: Parity | null;
  mode: "current" | "next";
  headerNote?: string;
}): { text: string; replyMarkup: InlineKeyboardMarkup } {
  const weekTitle = params.mode === "current" ? "هفته جاری" : "هفته آینده";
  const parityTitle = `هفته ${formatParityLabel(params.parity)}`;
  const filteredSlots =
    params.parity !== null
      ? filterScheduleForParity(params.slots, params.parity)
      : params.slots.slice().sort((a, b) => a.dayOfWeek - b.dayOfWeek || a.startTime.localeCompare(b.startTime));

  const lines: string[] = [
    `📅 <b>برنامه کلاسی ${weekTitle} — ${escapeTelegramHtml(parityTitle)}</b>`,
  ];
  if (params.headerNote) {
    lines.push(`ℹ️ ${escapeTelegramHtml(params.headerNote)}`);
  }
  if (params.parity === null) {
    lines.push("⚠️ زوج/فرد بودن هفته هنوز از پویا تشخیص داده نشده است (نمایش تمام کلاس‌ها).");
  }

  if (filteredSlots.length === 0) {
    lines.push("", "کلاسی برای این هفته ثبت نشده است.");
  } else {
    let currentDay = -1;
    for (const slot of filteredSlots) {
      if (slot.dayOfWeek !== currentDay) {
        currentDay = slot.dayOfWeek;
        const dayName = PERSIAN_WEEKDAYS[currentDay] ?? `روز ${currentDay}`;
        lines.push("", `<b>${dayName}:</b>`);
      }
      lines.push(formatScheduleSlotLine(slot));
    }
  }

  const toggleBtn: InlineKeyboardButton =
    params.mode === "current"
      ? { text: "⏭️ مشاهده هفته آینده", callback_data: "cmd:schedule:next" }
      : { text: "⏮️ بازگشت به هفته جاری", callback_data: "cmd:schedule:current" };

  return {
    text: lines.join("\n"),
    replyMarkup: {
      inline_keyboard: [[toggleBtn], [{ text: "🏠 منوی اصلی", callback_data: "cmd:menu" }]],
    },
  };
}

/**
 * Formats Yas Self lunch reservations, weekly menu, and unreserved next-week days.
 */
export function formatFoodStatus(params: {
  menu: FoodMenuDay[];
  reservations: FoodReservationDay[];
  nextWeekStartJalali: string;
  nextWeekEndJalali: string;
}): string {
  const lines: string[] = ["🍽️ <b>وضعیت تغذیه — سلف یاس (ناهار)</b>"];

  lines.push("", "<b>✅ رزروهای ثبت‌شده:</b>");
  if (params.reservations.length === 0) {
    lines.push("• رزرو فعالی در سامانه ثبت نشده است.");
  } else {
    for (const res of params.reservations) {
      lines.push(
        `• <code>${escapeTelegramHtml(res.jalaliDate)}</code>: <b>${escapeTelegramHtml(res.foodName)}</b> (${escapeTelegramHtml(res.selfName)} — ${escapeTelegramHtml(res.status)})`,
      );
    }
  }

  const nextWeekMenu = detectNextWeekMenuOpened(
    params.menu,
    params.nextWeekStartJalali,
    params.nextWeekEndJalali,
  );
  const unreservedNextWeek = findUnreservedNextWeekDays(
    params.menu,
    params.reservations,
    params.nextWeekStartJalali,
    params.nextWeekEndJalali,
  );

  lines.push(
    "",
    `<b>📆 وضعیت رزرو هفته آینده (<code>${escapeTelegramHtml(params.nextWeekStartJalali)}</code> تا <code>${escapeTelegramHtml(params.nextWeekEndJalali)}</code>):</b>`,
  );
  if (nextWeekMenu.length === 0) {
    lines.push("• منوی ناهار هفته آینده هنوز منتشر نشده است.");
  } else if (unreservedNextWeek.length === 0) {
    lines.push("• ✅ تمام روزهای دارای منوی هفته آینده رزرو شده‌اند.");
  } else {
    lines.push("⚠️ روزهای رزرو نشده هفته آینده:");
    for (const day of unreservedNextWeek) {
      const label = day.dayName ? `${day.dayName} (${day.jalaliDate})` : day.jalaliDate;
      const foods = day.items.map((item) => escapeTelegramHtml(item.name)).join(" / ");
      lines.push(`• <b>${escapeTelegramHtml(label)}</b>: ${foods}`);
    }
  }

  if (params.menu.length > 0) {
    lines.push("", "<b>📋 منوی ثبت‌شده سلف یاس:</b>");
    for (const day of params.menu) {
      const label = day.dayName ? `${day.dayName} (${day.jalaliDate})` : day.jalaliDate;
      const dishes =
        day.items.length > 0
          ? day.items
              .map((item) => {
                const pricePart = item.price ? ` (${escapeTelegramHtml(item.price)})` : "";
                return `${escapeTelegramHtml(item.name)}${pricePart}`;
              })
              .join(" / ")
          : "نامشخص";
      lines.push(`• <b>${escapeTelegramHtml(label)}</b>: ${dishes}`);
    }
  }

  return lines.join("\n");
}

/**
 * Formats Pooya grades grouped by course.
 */
export function formatGrades(items: PooyaGradeItem[]): string {
  if (items.length === 0) {
    return "🎓 <b>نمرات سامانه پویا</b>\n\nهنوز نمره‌ای در سامانه ثبت یا دریافت نشده است.";
  }

  const byCourse = new Map<string, PooyaGradeItem[]>();
  for (const item of items) {
    const list = byCourse.get(item.courseName) ?? [];
    list.push(item);
    byCourse.set(item.courseName, list);
  }

  const lines: string[] = ["🎓 <b>نمرات سامانه پویا</b>"];
  for (const [courseName, courseItems] of byCourse) {
    const instructor = courseItems.find((i) => i.instructor)?.instructor;
    const instructorPart = instructor ? ` (${escapeTelegramHtml(instructor)})` : "";
    lines.push("", `📚 <b>${escapeTelegramHtml(courseName)}</b>${instructorPart}`);

    for (const item of courseItems) {
      const grade = item.gradeValue ? escapeTelegramHtml(item.gradeValue) : "ثبت‌نشده";
      const maxPart = item.maxGrade ? ` از ${escapeTelegramHtml(item.maxGrade)}` : "";
      const categoryPart = item.category ? ` [${escapeTelegramHtml(item.category)}]` : "";
      lines.push(
        `• ${escapeTelegramHtml(item.title)}${categoryPart}: <b>${grade}</b>${maxPart}`,
      );
    }
  }

  return lines.join("\n");
}

/**
 * Formats Pooya attendance records with absence warning thresholds.
 */
export function formatAttendance(
  records: AttendanceCourseRecord[],
  warningThreshold: number,
): string {
  if (records.length === 0) {
    return "📋 <b>وضعیت حضور و غیاب</b>\n\nاطلاعاتی از حضور و غیاب در سامانه ثبت نشده است.";
  }

  const lines: string[] = ["📋 <b>وضعیت حضور و غیاب</b>"];
  for (const rec of records) {
    let statusBadge = "✅ عادی";
    if (rec.absencesCount >= warningThreshold) {
      statusBadge = "🚨 حد مجاز پر/رد شده";
    } else if (rec.absencesCount > 0 && rec.absencesCount >= warningThreshold - 1) {
      statusBadge = "⚠️ نزدیک حد مجاز";
    }

    lines.push(
      "",
      `📚 <b>${escapeTelegramHtml(rec.courseName)}</b>`,
      `• غیبت: <b>${rec.absencesCount}/${warningThreshold}</b> (کل جلسات: ${rec.totalSessions}) — ${statusBadge}`,
    );

    const absentDates = rec.details
      .filter((d) => d.date && /غایب|غايب|غیبت|غيبت|absent/i.test(d.status))
      .map((d) => `<code>${escapeTelegramHtml(d.date!)}</code>`);
    if (absentDates.length > 0) {
      lines.push(`• تاریخ‌های غیبت: ${absentDates.join("، ")}`);
    }
  }

  return lines.join("\n");
}

/**
 * Formats upcoming VU deadlines with urgency badges and direct/Google Calendar inline buttons.
 */
export function formatDeadlines(
  items: Array<VuItemRecord & { courseTitle: string }>,
  nowMs: number,
): { text: string; replyMarkup?: InlineKeyboardMarkup } {
  if (items.length === 0) {
    return {
      text: "⏰ <b>مهلت‌های سامانه VU</b>\n\n🎉 در حال حاضر تکلیف یا آزمون پیش‌رویی ثبت نشده است.",
    };
  }

  const lines: string[] = ["⏰ <b>مهلت تکالیف و آزمون‌های VU</b>"];
  const keyboard: InlineKeyboardButton[][] = [];

  for (let i = 0; i < items.length; i++) {
    const item = items[i]!;
    let badge = "🟢";
    if (item.submissionStatus === "submitted") {
      badge = "✅ تحویل شده";
    } else if (item.dueAt !== null) {
      const remaining = item.dueAt - nowMs;
      if (remaining < DAY_MS) {
        badge = "🔴";
      } else if (remaining <= 3 * DAY_MS) {
        badge = "🟡";
      }
    }

    const dueLabel =
      item.dueAt !== null ? escapeTelegramHtml(formatJalaliDateTime(item.dueAt)) : "نامشخص";
    const remainingLabel =
      item.dueAt !== null ? escapeTelegramHtml(formatRemainingTimeFa(item.dueAt - nowMs)) : "نامشخص";
    const statusText = escapeTelegramHtml(formatSubmissionStatusFa(item.submissionStatus));

    lines.push(
      "",
      `${badge} <b>${escapeTelegramHtml(item.title)}</b>`,
      `• درس: ${escapeTelegramHtml(item.courseTitle)}`,
      `• مهلت: ${dueLabel} (${remainingLabel})`,
      `• وضعیت: ${statusText}`,
    );
    const normalizedUrl = normalizeHttpUrl(item.url);
    if (normalizedUrl) {
      lines.push(`• لینک: <a href="${escapeTelegramHtml(normalizedUrl)}">مشاهده در VU</a>`);
    }

    if (keyboard.length < MAX_DEADLINE_BUTTON_ROWS && normalizedUrl) {
      const row: InlineKeyboardButton[] = [
        { text: `🔗 ${truncateButtonLabel(item.title, 20)}`, url: normalizedUrl },
      ];
      if (item.dueAt !== null) {
        row.push({
          text: "📅 تقویم گوگل",
          url: buildGoogleCalendarUrl({
            title: item.title,
            courseTitle: item.courseTitle,
            dueAt: item.dueAt,
            url: normalizedUrl,
          }),
        });
      }
      keyboard.push(row);
    }
  }

  keyboard.push([{ text: "🏠 منوی اصلی", callback_data: "cmd:menu" }]);

  return {
    text: lines.join("\n"),
    replyMarkup: { inline_keyboard: keyboard },
  };
}

function formatSessionLine(
  scope: SessionScope,
  status: { hasSession: boolean; lastOkAt: number | null; updatedAt: number | null },
): string {
  if (!status.hasSession) {
    return `• <code>${scope}</code>: ❌ بدون نشست`;
  }
  if (status.lastOkAt === null) return `• <code>${scope}</code>: ذخیره شده، تأیید نشده`;
  return `• <code>${scope}</code>: آخرین تأیید ${escapeTelegramHtml(formatJalaliDateTime(status.lastOkAt))}`;
}

export function formatConnectionLines(
  settings: BotSettings,
  sessions: Record<SessionScope, { hasSession: boolean; lastOkAt: number | null; updatedAt: number | null }>,
  relay: RelayState,
  nowMs: number,
): string[] {
  if (settings.transportMode !== "DIRECT") {
    const last = relay.lastHeartbeatAt;
    const status = last === null
      ? "⚠️ رله هنوز متصل نشده است. همگام‌سازی در انتظار دستگاه شماست."
      : `• رله: ${nowMs - last > settings.relayOfflineAlertHours * HOUR_MS ? "آفلاین" : "آخرین ارتباط"} (${escapeTelegramHtml(formatJalaliDateTime(last))})`;
    if (settings.transportMode === "POOYA_RELAY") {
      return [
        "نشست پویا روی دستگاه رله است. VU مستقیم از Cloudflare بررسی می‌شود.",
        status,
        formatSessionLine("vu", sessions.vu),
        formatSessionLine("oauth", sessions.oauth),
      ];
    }
    return [status, "نشست‌های دانشگاه روی دستگاه رله نگهداری می‌شوند."];
  }
  return [
    "<b>🔐 وضعیت نشست‌ها (Sessions):</b>",
    formatSessionLine("pooya", sessions.pooya),
    formatSessionLine("vu", sessions.vu),
    formatSessionLine("oauth", sessions.oauth),
  ];
}

/**
 * Formats the main `/admin` dashboard with live bot status, sessions, relay, and inline controls.
 */
export function formatAdminDashboard(params: {
  settings: BotSettings;
  sessions: Record<SessionScope, { hasSession: boolean; lastOkAt: number | null; updatedAt: number | null }>;
  relay: RelayState;
  parity: Parity | null;
  errorCount: number;
  nowMs: number;
}): { text: string; replyMarkup: InlineKeyboardMarkup } {
  const { settings, sessions, relay, parity, errorCount, nowMs } = params;
  const botBadge = settings.botState === "ACTIVE" ? "🟢 فعال (ACTIVE)" : "⏸️ متوقف (PAUSED)";
  const circuitBadge =
    settings.circuitState === "CLOSED" ? "🟢 بسته (CLOSED)" : "🚨 باز (OPEN)";
  const examLabel = settings.examMode ? "🎓 روشن" : "خاموش";
  const paritySuffix = settings.parityOverride ? " (دستی)" : " (خودکار)";
  const quietText =
    settings.quietHoursStart && settings.quietHoursEnd
      ? `${escapeTelegramHtml(settings.quietHoursStart)} تا ${escapeTelegramHtml(settings.quietHoursEnd)}`
      : "خاموش";

  const lines: string[] = [
    "⚙️ <b>پنل مدیریت ربات دانشگاه فردوسی</b>",
    `🕒 زمان گزارش: ${escapeTelegramHtml(formatJalaliDateTime(nowMs))}`,
    "",
    `• وضعیت ربات: <b>${botBadge}</b>`,
    `• روش ارتباط: <code>${escapeTelegramHtml(settings.transportMode)}</code>`,
    `• مدارشکن: <b>${circuitBadge}</b>`,
  ];

  if (settings.circuitState === "OPEN" && settings.circuitReason) {
    lines.push(`• علت توقف مدارشکن: <code>${escapeTelegramHtml(settings.circuitReason)}</code>`);
  }

  lines.push(
    `• حالت امتحان: <b>${examLabel}</b>`,
    `• هفته تحصیلی: <b>${escapeTelegramHtml(formatParityLabel(parity))}</b>${paritySuffix}`,
    `• ساعات سکوت: <code>${quietText}</code>`,
    `• تعداد خطاهای اخیر: <b>${errorCount}</b>`,
    "",
    ...formatConnectionLines(settings, sessions, relay, nowMs),
  );

  const replyMarkup: InlineKeyboardMarkup = {
    inline_keyboard: [
      [
        {
          text: settings.botState === "ACTIVE" ? "⏸️ توقف ربات" : "▶️ فعال‌سازی ربات",
          callback_data: "adm:toggle_pause",
        },
        {
          text: settings.examMode ? "🎓 حالت امتحان: روشن" : "🎓 حالت امتحان: خاموش",
          callback_data: "adm:toggle_exam",
        },
      ],
      [
        { text: "🔄 همگام‌سازی فوری", callback_data: "adm:sync_menu" },
        { text: "🧩 ماژول‌ها", callback_data: "adm:modules" },
      ],
      [
        { text: "📚 درس‌های VU", callback_data: "adm:courses" },
        { text: "⏰ زمان‌بندی و تنظیمات", callback_data: "adm:schedules" },
      ],
      [
        { text: "🌐 ارتباط و نشست‌ها", callback_data: "adm:transport" },
        { text: "🩺 سلامت سیستم", callback_data: "adm:health" },
      ],
      [
        { text: "📜 گزارش خطاها", callback_data: "adm:logs" },
        { text: "🔄 بروزرسانی پنل", callback_data: "adm:home" },
      ],
    ],
  };

  return { text: lines.join("\n"), replyMarkup };
}
