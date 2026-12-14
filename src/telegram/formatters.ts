import { formatJalaliDate, formatJalaliDateTime, parseHhMmMinutes, toPersianDigits } from "../lib/jalali";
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

export function formatRemainingTimeFa(remainingMs: number): string {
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

export function formatSubmissionStatusFa(status: SubmissionStatus): string {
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
  const parityTag = slot.weekType === "even" ? " (زوج)" : slot.weekType === "odd" ? " (فرد)" : "";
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

export function quizStart(item: VuItemRecord): number | null {
  const { moduleType, opensAt, dueAt } = item;
  return moduleType === "quiz" && opensAt !== null && opensAt > 0 && dueAt !== null && opensAt < dueAt
    ? opensAt
    : null;
}

/** Use a known quiz window, otherwise reserve the hour before the deadline. */
export function buildGoogleCalendarUrl(params: {
  title: string;
  courseTitle: string;
  dueAt: number;
  startsAt?: number | null;
  url: string;
}): string {
  const startMs = params.startsAt ?? params.dueAt - HOUR_MS;
  const endMs = params.dueAt;
  const normalizedUrl = normalizeHttpUrl(params.url);
  const gcal = new URL("https://calendar.google.com/calendar/render");
  gcal.searchParams.set("action", "TEMPLATE");
  gcal.searchParams.set("text", `${params.title} (${params.courseTitle})`);
  gcal.searchParams.set("dates", `${formatGCalUtcTimestamp(startMs)}/${formatGCalUtcTimestamp(endMs)}`);
  gcal.searchParams.set(
    "details",
    normalizedUrl ? `درس: ${params.courseTitle}\nلینک VU: ${normalizedUrl}` : `درس: ${params.courseTitle}`,
  );
  if (normalizedUrl) {
    gcal.searchParams.set("location", normalizedUrl);
  }
  return gcal.toString();
}

/**
 * Builds the student main menu text and inline navigation keyboard.
 */
export function button(
  text: string,
  callback_data: string,
  style?: InlineKeyboardButton["style"],
): InlineKeyboardButton {
  return { text, callback_data, ...(style ? { style } : {}) };
}
export function alertKeyboard(category: string, dedupKey = ""): InlineKeyboardMarkup {
  const actions: Record<string, InlineKeyboardButton> = {
    pooya_grades: button("دیدن نمرات", "cmd:grades"),
    pooya_food: button("وضعیت غذا", "cmd:food"),
    pooya_attendance: button("غیبت‌ها", "cmd:attendance"),
    pooya_schedule: button("برنامهٔ هفته", "cmd:schedule:current"),
    weekly_schedule: button("هفتهٔ بعد", "cmd:schedule:next"),
    vu_course: button("تکالیف", "cmd:deadlines"),
    vu_deadline: button("دیدن مهلت‌ها", "cmd:deadlines"),
    vu_quiz_open: button("دیدن مهلت‌ها", "cmd:deadlines"),
    circuit_breaker: button("بررسی اتصال", "adm:transport"),
  };
  return {
    inline_keyboard: [
      [
        actions[dedupKey.startsWith("pooya:schedule:weekly:") ? "weekly_schedule" : category] ??
          button("امروز", "cmd:today"),
        button("خانه", "cmd:menu"),
      ],
    ],
  };
}

export function formatWelcomeMenu(summary?: string): { text: string; replyMarkup: InlineKeyboardMarkup } {
  return {
    text: summary ?? "<b>دستیار دانشگاه فردوسی</b>\nبه خونه خوش اومدی 👋",
    replyMarkup: {
      inline_keyboard: [
        [button("☀️ امروز", "cmd:today", "primary"), button("برنامهٔ هفته", "cmd:schedule:current")],
        [button("تغذیه", "cmd:food"), button("تکالیف و آزمون‌ها", "cmd:deadlines")],
        [button("نمرات", "cmd:grades"), button("حضور و غیاب", "cmd:attendance")],
        [button("⚙ مدیریت", "adm:home"), button("↻ تازه‌سازی", "cmd:menu")],
      ],
    },
  };
}
export function classHighlight(slots: ScheduleSlot[], minute: number): string {
  const slot = slots.find((s) => (parseHhMmMinutes(s.endTime) ?? 0) > minute);
  if (!slot) return slots.length ? "کلاس‌های امروز تموم شدن." : "امروز کلاس نداری.";
  const diff = (parseHhMmMinutes(slot.startTime) ?? minute) - minute;
  const room = slot.room || slot.locationFull;
  return [
    "<b>" + (diff > 0 ? "کلاس بعدی" : "کلاس الان") + " · " + toPersianDigits(slot.startTime) + "</b>",
    escapeTelegramHtml(slot.courseName) + (room ? " · " + escapeTelegramHtml(toPersianDigits(room)) : ""),
    diff > 0
      ? toPersianDigits(formatRemainingTimeFa(diff * 60000)) + " تا شروع"
      : "تا ساعت " + toPersianDigits(slot.endTime),
  ].join("\n");
}

/**
 * Formats today's RTL student briefing (classes, Yas Self lunch reservation, urgent 24h deadlines).
 */
export function formatTodayBrief(params: {
  nowMs: number;
  parity: Parity | null;
  todaySlots: ScheduleSlot[];
  highlight?: string;
  scheduleNote?: string;
  foodNote?: string;
  deadlineNote?: string;
  todayLunch: FoodReservationDay | null;
  urgentDeadlines: Array<VuItemRecord & { courseTitle: string }>;
}): string {
  const dateLabel = escapeTelegramHtml(formatJalaliDate(new Date(params.nowMs), true));
  const parityText = `هفته ${formatParityLabel(params.parity)}`;
  const lines: string[] = [
    `☀️ <b>خلاصه امروز — ${dateLabel}</b>`,
    `📆 وضعیت هفته: <b>${escapeTelegramHtml(parityText)}</b>`,
  ];

  if (params.highlight) lines.push("", params.highlight);
  lines.push("", "<b>کلاس‌های امروز</b>");
  if (params.scheduleNote) lines.push(params.scheduleNote);
  if (params.todaySlots.length > 0) {
    let end: number | null = null;
    for (const slot of params.todaySlots) {
      const gap = (parseHhMmMinutes(slot.startTime) ?? 0) - (end ?? 1440);
      if (gap > 0) lines.push("    " + toPersianDigits(gap) + " دقیقه فاصله");
      lines.push(formatScheduleSlotLine(slot));
      end = parseHhMmMinutes(slot.endTime);
    }
  } else if (!params.scheduleNote) {
    lines.push("• امروز کلاسی ثبت نشده است.");
  }

  lines.push("", "<b>🍽️ ناهار امروز (سلف یاس):</b>");
  if (params.foodNote) lines.push(params.foodNote);
  else if (params.todayLunch) {
    lines.push(
      `• <b>${escapeTelegramHtml(params.todayLunch.foodName)}</b> (${escapeTelegramHtml(params.todayLunch.selfName)}) — ${escapeTelegramHtml(params.todayLunch.status)}`,
    );
  } else {
    lines.push("• رزروی برای ناهار امروز ثبت نشده است.");
  }

  lines.push("", "<b>⏰ مهلت‌های فوری (۲۴ ساعت آینده):</b>");
  if (params.deadlineNote) lines.push(params.deadlineNote);
  if (params.urgentDeadlines.length > 0) {
    for (const item of params.urgentDeadlines) {
      const rem = item.dueAt !== null ? formatRemainingTimeFa(item.dueAt - params.nowMs) : "نامشخص";
      lines.push(
        `• 🔴 <b>${escapeTelegramHtml(item.title)}</b> (${escapeTelegramHtml(item.courseTitle)}) — ${escapeTelegramHtml(rem)}`,
      );
    }
  } else if (!params.deadlineNote) {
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
      : params.slots
          .slice()
          .sort((a, b) => a.dayOfWeek - b.dayOfWeek || a.startTime.localeCompare(b.startTime));

  const lines: string[] = [`📅 <b>برنامه کلاسی ${weekTitle} — ${escapeTelegramHtml(parityTitle)}</b>`];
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
  dates?: string[];
  nextWeekStartJalali: string;
  nextWeekEndJalali: string;
}): string {
  const lines: string[] = ["<b>سلف یاس · ناهار</b>"];
  const reservations = params.reservations.filter(
    (r) => !params.dates || params.dates.includes(r.jalaliDate),
  );
  const menu = params.menu.filter((d) => !params.dates || params.dates.includes(d.jalaliDate));

  lines.push("", "<b>رزروهای من</b>");
  if (reservations.length === 0) {
    lines.push("برای این روزها رزروی نداری.");
  } else {
    for (const res of reservations) {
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

  if (menu.length > 0) {
    lines.push("", "<b>منوی غذا</b>");
    for (const day of menu) {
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
      lines.push(`• ${escapeTelegramHtml(item.title)}${categoryPart}: <b>${grade}</b>${maxPart}`);
    }
  }

  return lines.join("\n");
}

/**
 * Formats Pooya attendance records with absence warning thresholds.
 */
export function formatAttendance(records: AttendanceCourseRecord[], warningThreshold: number): string {
  if (records.length === 0) {
    return "📋 <b>وضعیت حضور و غیاب</b>\n\nاطلاعاتی از حضور و غیاب در سامانه ثبت نشده است.";
  }

  const lines: string[] = ["📋 <b>وضعیت حضور و غیاب</b>"];
  for (const rec of [...records].sort((a, b) => b.absencesCount - a.absencesCount)) {
    const limit = Math.max(1, Math.min(20, Math.floor(warningThreshold)));
    const count = Math.max(0, Math.min(limit, Math.floor(rec.absencesCount)));
    let statusBadge = "✅ عادی";
    if (rec.absencesCount >= warningThreshold) {
      statusBadge = "🚨 حد مجاز پر/رد شده";
    } else if (rec.absencesCount > 0 && rec.absencesCount >= warningThreshold - 1) {
      statusBadge = "⚠️ نزدیک حد مجاز";
    }

    lines.push(
      "",
      `📚 <b>${escapeTelegramHtml(rec.courseName)}</b>`,
      "▰".repeat(count) + "▱".repeat(limit - count),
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

    const startsAt = quizStart(item);
    const dueLabel = item.dueAt !== null ? escapeTelegramHtml(formatJalaliDateTime(item.dueAt)) : "نامشخص";
    const remainingLabel =
      item.dueAt !== null ? escapeTelegramHtml(formatRemainingTimeFa(item.dueAt - nowMs)) : "نامشخص";
    const statusText = escapeTelegramHtml(formatSubmissionStatusFa(item.submissionStatus));

    lines.push(
      "",
      `${badge} <b>${escapeTelegramHtml(item.title)}</b>`,
      `• درس: ${escapeTelegramHtml(item.courseTitle)}`,
      ...(startsAt !== null ? ["• شروع آزمون: " + formatJalaliDateTime(startsAt)] : []),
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
            startsAt,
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
    const status =
      last === null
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
  panelUrl?: string;
  nowMs: number;
}): { text: string; replyMarkup: InlineKeyboardMarkup } {
  const { settings, sessions, relay, parity, errorCount, nowMs } = params;
  const connected = settings.circuitState === "CLOSED";
  const lines = [
    "<b>مدیریت دستیار</b>  ·  " + (settings.botState === "ACTIVE" ? "فعال" : "متوقف"),
    "هفتهٔ " + formatParityLabel(parity) + "  ·  حالت امتحان " + (settings.examMode ? "روشن" : "خاموش"),
    connected
      ? "اتصال " +
        { DIRECT: "مستقیم", PULL_RELAY: "از دستگاه", POOYA_RELAY: "ترکیبی" }[settings.transportMode]
      : "⚠️ بررسی خودکار متوقف شده. اتصال رو بررسی کن.",
    ...(settings.transportMode === "DIRECT"
      ? []
      : formatConnectionLines(settings, sessions, relay, nowMs).slice(
          0,
          settings.transportMode === "PULL_RELAY" ? 1 : 2,
        )),
    errorCount ? toPersianDigits(errorCount) + " هشدار یا خطا در گزارش‌های اخیر" : "",
  ].filter(Boolean);
  const web = (text: string, page: string, fallback: string): InlineKeyboardButton =>
    params.panelUrl?.startsWith("https://")
      ? { text, web_app: { url: params.panelUrl + "?tab=" + page } }
      : button(text, fallback);
  return {
    text: lines.join("\n"),
    replyMarkup: {
      inline_keyboard: [
        [web("حساب دانشگاه", "account", "adm:account"), web("گزارش فعالیت", "logs", "adm:logs")],
        [button("همگام‌سازی", "adm:sync_menu"), button("یادآورها", "adm:schedules")],
        [button("درس‌های VU", "adm:courses"), button("امکانات", "adm:modules")],
        [button("تنظیم اتصال", "adm:transport"), web("وضعیت اتصال", "status", "adm:health")],
        [
          button(settings.botState === "ACTIVE" ? "توقف ربات" : "فعال‌سازی", "adm:toggle_pause"),
          button("حالت امتحان", "adm:toggle_exam"),
        ],
        [button("خانه", "cmd:menu"), button("↻ تازه‌سازی", "adm:home")],
      ],
    },
  };
}
