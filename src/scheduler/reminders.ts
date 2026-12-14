import type { BotRepository } from "../db/repository";
import type { SnapshotRepository } from "../db/snapshots";
import {
  flipParity,
  parseHhMmMinutes,
  toPersianDigits,
  isWithinQuietHours,
  formatJalaliDate,
  formatJalaliDateTime,
  getTehranParts,
  gregorianToJalali,
  parityForDate,
  type TehranDateParts,
} from "../lib/jalali";
import { escapeTelegramHtml } from "../lib/text";
import { detectNextWeekMenuOpened, findUnreservedNextWeekDays } from "../portal/pooya/food";
import { filterScheduleForDay, filterScheduleForParity } from "../portal/pooya/schedule";
import type {
  BotSettings,
  FoodMenuDay,
  FoodReservationDay,
  Parity,
  PendingAlert,
  PooyaTermInfo,
  ScheduleSlot,
  VuItemRecord,
} from "../types/domain";

const HOUR_MS = 3_600_000;
const CANCELLED_FOOD_RE =
  /لغو|حذف|باطل|ابطال|کنسل|نشده|ندارد|خالی|عدم|cancel|deleted|rejected|unreserved|none/i;

const PERSIAN_WEEKDAYS = ["شنبه", "یکشنبه", "دوشنبه", "سه‌شنبه", "چهارشنبه", "پنجشنبه", "جمعه"] as const;

function pad2(n: number): string {
  return String(n).padStart(2, "0");
}

function pad4(n: number): string {
  return String(n).padStart(4, "0");
}

function isWithinTimeWindow(
  tehran: TehranDateParts,
  targetHhMm: string | null,
  windowMinutes: number,
): boolean {
  const targetMin = parseHhMmMinutes(targetHhMm);
  if (targetMin === null) return false;
  const nowMin = tehran.hour * 60 + tehran.minute;
  return nowMin >= targetMin && nowMin < targetMin + windowMinutes;
}

function formatRemainingTimeFa(remainingMs: number): string {
  const totalMinutes = Math.max(1, Math.round(remainingMs / 60_000));
  if (totalMinutes < 60) {
    return `${totalMinutes} دقیقه`;
  }
  const hours = Math.floor(totalMinutes / 60);
  const minutes = totalMinutes % 60;
  return minutes > 0 ? `${hours} ساعت و ${minutes} دقیقه` : `${hours} ساعت`;
}

function formatSubmissionStatusFa(status: VuItemRecord["submissionStatus"]): string {
  switch (status) {
    case "submitted":
      return "ارسال‌شده";
    case "draft":
      return "پیش‌نویس (نهایی نشده)";
    case "new":
      return "ارسال‌نشده";
    default:
      return "نامشخص";
  }
}

function isActiveReservation(res: FoodReservationDay | null): res is FoodReservationDay {
  return res !== null && !CANCELLED_FOOD_RE.test(res.status);
}

/**
 * Computes the upcoming Iranian week (Saturday..Friday) in Jalali `"YYYY/MM/DD"`
 * and its Saturday ISO date using DST-free `Date.UTC` calendar arithmetic.
 */
export function getNextWeekJalaliRange(nowMs: number): {
  startJalali: string;
  endJalali: string;
  startIso: string;
} {
  const tehran = getTehranParts(new Date(nowMs));
  const daysUntilNextSat = 7 - tehran.dayOfWeek;

  const satUtc = new Date(Date.UTC(tehran.gy, tehran.gm - 1, tehran.gd + daysUntilNextSat));
  const friUtc = new Date(Date.UTC(satUtc.getUTCFullYear(), satUtc.getUTCMonth(), satUtc.getUTCDate() + 6));

  const satJalali = gregorianToJalali(satUtc.getUTCFullYear(), satUtc.getUTCMonth() + 1, satUtc.getUTCDate());
  const friJalali = gregorianToJalali(friUtc.getUTCFullYear(), friUtc.getUTCMonth() + 1, friUtc.getUTCDate());

  return {
    startJalali: `${pad4(satJalali.jy)}/${pad2(satJalali.jm)}/${pad2(satJalali.jd)}`,
    endJalali: `${pad4(friJalali.jy)}/${pad2(friJalali.jm)}/${pad2(friJalali.jd)}`,
    startIso: `${pad4(satUtc.getUTCFullYear())}-${pad2(satUtc.getUTCMonth() + 1)}-${pad2(satUtc.getUTCDate())}`,
  };
}

/**
 * Resolves current academic week parity (`"even"` | `"odd"`) from manual override
 * or anchored Pooya term state using DST-free week arithmetic.
 */
export function resolveCurrentParity(
  settings: BotSettings,
  termState: PooyaTermInfo | null,
  nowMs: number,
): Parity | null {
  if (settings.parityOverride) {
    return settings.parityOverride;
  }
  if (!termState?.currentParity || !termState.parityWeekStartIso) {
    return null;
  }
  return parityForDate(
    { parity: termState.currentParity, weekStartIso: termState.parityWeekStartIso },
    new Date(nowMs),
  );
}

function formatSlotLine(slot: ScheduleSlot): string {
  const roomPart = slot.room ? ` — کلاس ${escapeTelegramHtml(slot.room)}` : "";
  const parityPart = slot.weekType === "even" ? " (زوج)" : slot.weekType === "odd" ? " (فرد)" : "";
  return `• <b>${escapeTelegramHtml(slot.courseName)}</b>${parityPart}: ${escapeTelegramHtml(slot.startTime)} تا ${escapeTelegramHtml(slot.endTime)}${roomPart}`;
}

function formatFoodMenuDaysLines(days: readonly FoodMenuDay[]): string[] {
  return days.map((day) => {
    const label = day.dayName ? `${day.dayName} (${day.jalaliDate})` : day.jalaliDate;
    const dishes = day.items.map((item) => escapeTelegramHtml(item.name)).join(" / ");
    return `• <b>${escapeTelegramHtml(label)}</b>: ${dishes}`;
  });
}

/**
 * Only a visible menu shares the opening key with instant polling. An empty
 * backup reminder must not suppress the menu if it appears later.
 */
export function buildTuesdayFoodOpenAlert(
  menuDays: readonly FoodMenuDay[],
  nextWeekStartJalali: string,
  nowMs: number,
): PendingAlert {
  const lines = [
    "🍽️ <b>یادآوری رزرو غذای هفته آینده (سلف یاس)</b>",
    menuDays.length > 0
      ? `منوی ناهار هفته آینده از تاریخ <code>${escapeTelegramHtml(nextWeekStartJalali)}</code> دریافت شد.`
      : "هنوز منوی هفتهٔ آینده در اطلاعات ربات دیده نمی‌شود.",
  ];
  if (menuDays.length > 0) {
    lines.push("", "<b>برنامه ناهار سلف یاس:</b>", ...formatFoodMenuDaysLines(menuDays));
  } else {
    lines.push("لطفاً در سامانه پویا وضعیت رزرو غذای هفته آینده را بررسی کنید.");
  }
  return {
    dedupKey: `pooya:food:${menuDays.length > 0 ? "tue_open" : "tue_check"}:${nextWeekStartJalali}`,
    category: "pooya_food",
    text: lines.join("\n"),
    parseMode: "HTML",
    createdAt: nowMs,
  };
}

const QUIZ_LEAD_MS = 15 * 60_000;

function buildQuizOpeningAlert(item: VuItemRecord & { courseTitle: string }, nowMs: number): PendingAlert {
  const opensAt = item.opensAt!;
  const lines = [
    "⏰ <b>" + toPersianDigits(formatRemainingTimeFa(opensAt - nowMs)) + " تا شروع آزمون</b>",
    "📚 درس: <b>" + escapeTelegramHtml(item.courseTitle) + "</b>",
    "📝 آزمون: <b>" + escapeTelegramHtml(item.title) + "</b>",
    "شروع: " + formatJalaliDateTime(opensAt),
  ];
  if (item.dueAt !== null) lines.push("پایان: " + formatJalaliDateTime(item.dueAt));
  if (/^\d+$/.test(item.cmid)) {
    lines.push('🔗 <a href="https://vu.um.ac.ir/mod/quiz/view.php?id=' + item.cmid + '">مشاهده در VU</a>');
  }
  return {
    dedupKey: `vu:quiz_open:${item.cmid}:${opensAt}`,
    category: "vu_quiz_open",
    urgent: true,
    parseMode: "HTML",
    createdAt: nowMs,
    text: lines.join("\n"),
  };
}

function buildVuDeadlineAlerts(
  deadlines: Array<VuItemRecord & { courseTitle: string }>,
  deadlineStagesHours: readonly number[],
  nowMs: number,
): PendingAlert[] {
  const stages = Array.from(new Set(deadlineStagesHours.filter((h) => Number.isFinite(h) && h > 0))).sort(
    (a, b) => b - a,
  );
  if (stages.length === 0) return [];

  const alerts: PendingAlert[] = [];
  for (const item of deadlines) {
    if (item.dueAt === null || item.dueAt <= nowMs) continue;
    if (item.submissionStatus === "submitted") continue;

    const remainingMs = item.dueAt - nowMs;
    const remainingHours = remainingMs / HOUR_MS;

    let matchedStage: number | null = null;
    for (let i = 0; i < stages.length; i++) {
      const stageH = stages[i]!;
      const lowerBound = i + 1 < stages.length ? stages[i + 1]! : 0;
      if (remainingHours > lowerBound && remainingHours <= stageH) {
        matchedStage = stageH;
        break;
      }
    }
    if (matchedStage === null) continue;

    const lines = [
      `⏰ <b>یادآوری مهلت تکلیف/آزمون (${matchedStage} ساعت)</b>`,
      `📚 درس: <b>${escapeTelegramHtml(item.courseTitle)}</b>`,
      `📝 عنوان: <b>${escapeTelegramHtml(item.title)}</b>`,
      `⏳ زمان باقی‌مانده: ${escapeTelegramHtml(formatRemainingTimeFa(remainingMs))}`,
      `📅 مهلت: ${escapeTelegramHtml(formatJalaliDateTime(item.dueAt))}`,
      `📌 وضعیت: ${escapeTelegramHtml(formatSubmissionStatusFa(item.submissionStatus))}`,
      `🔗 <a href="${escapeTelegramHtml(item.url)}">مشاهده در VU</a>`,
    ];

    alerts.push({
      dedupKey: `vu:deadline:${item.cmid}:${item.dueAt}:${matchedStage}h`,
      category: "vu_deadline",
      text: lines.join("\n"),
      urgent: matchedStage <= 6,
      parseMode: "HTML",
      createdAt: nowMs,
    });
  }
  return alerts;
}

function buildMorningBriefingAlert(params: {
  tehran: TehranDateParts;
  nowMs: number;
  todayClasses: ScheduleSlot[];
  parity: Parity | null;
  todayMeal: FoodReservationDay | null;
  urgentDeadlines: Array<VuItemRecord & { courseTitle: string }>;
}): PendingAlert | null {
  const { tehran, nowMs, todayClasses, parity, todayMeal, urgentDeadlines } = params;
  if (todayClasses.length === 0 && !todayMeal && urgentDeadlines.length === 0) {
    return null;
  }

  const parityLabel = parity === "even" ? " (هفته زوج)" : parity === "odd" ? " (هفته فرد)" : "";
  const lines: string[] = [
    `☀️ <b>خلاصه روزانه — ${escapeTelegramHtml(formatJalaliDate(new Date(nowMs), true))}</b>${parityLabel}`,
  ];

  if (todayClasses.length > 0) {
    lines.push("", "<b>کلاس‌های امروز:</b>", ...todayClasses.map(formatSlotLine));
  }

  if (todayMeal) {
    lines.push(
      "",
      `🍽️ <b>ناهار رزروشده (${escapeTelegramHtml(todayMeal.selfName)}):</b> ${escapeTelegramHtml(todayMeal.foodName)}`,
    );
  }

  if (urgentDeadlines.length > 0) {
    lines.push("", "<b>مهلت‌های ۲۴ ساعت آینده (VU):</b>");
    for (const item of urgentDeadlines) {
      const rem = item.dueAt !== null ? formatRemainingTimeFa(item.dueAt - nowMs) : "";
      lines.push(
        `• <b>${escapeTelegramHtml(item.title)}</b> (${escapeTelegramHtml(item.courseTitle)}) — ${escapeTelegramHtml(rem)}`,
      );
    }
  }

  return {
    dedupKey: `brief:morning:${tehran.jalaliDateStr}`,
    category: "morning_brief",
    text: lines.join("\n"),
    parseMode: "HTML",
    createdAt: nowMs,
  };
}

function buildWeeklyScheduleAlert(
  slots: ScheduleSlot[],
  nextParity: Parity,
  nextWeekStartJalali: string,
  nowMs: number,
): PendingAlert {
  const parityTitle = nextParity === "even" ? "هفته زوج" : "هفته فرد";
  const filtered = filterScheduleForParity(slots, nextParity);
  const lines: string[] = [
    `📅 <b>برنامه کلاسی هفته آینده — ${parityTitle}</b>`,
    `شروع هفته: <code>${escapeTelegramHtml(nextWeekStartJalali)}</code>`,
  ];

  if (filtered.length === 0) {
    lines.push("", "کلاسی برای هفته آینده ثبت نشده است.");
  } else {
    let currentDay = -1;
    for (const slot of filtered) {
      if (slot.dayOfWeek !== currentDay) {
        currentDay = slot.dayOfWeek;
        const dayName = PERSIAN_WEEKDAYS[currentDay] ?? `روز ${currentDay}`;
        lines.push("", `<b>${dayName}:</b>`);
      }
      lines.push(formatSlotLine(slot));
    }
  }

  return {
    dedupKey: `pooya:schedule:weekly:${nextWeekStartJalali}`,
    category: "pooya_schedule",
    text: lines.join("\n"),
    parseMode: "HTML",
    createdAt: nowMs,
  };
}

/**
 * Evaluates all due local D1 reminders without making any outbound UM HTTP requests,
 * filtering out alerts whose `dedupKey` is already recorded in `sent_alerts`.
 */
export async function collectDueReminders(
  repo: BotRepository,
  snapshots: SnapshotRepository,
  nowMs: number,
): Promise<PendingAlert[]> {
  const settings = await repo.getSettings();
  const tehran = getTehranParts(new Date(nowMs));
  const nextWeek = getNextWeekJalaliRange(nowMs);
  const candidates: PendingAlert[] = [];

  const upcomingDeadlines = settings.enabledModules.vu ? await snapshots.listUpcomingVuDeadlines(nowMs) : [];

  // 1. An opening can be known before a closing time exists. While a quiz
  // is about to open, one alert with both times replaces competing due alerts.
  if (settings.enabledModules.vu) {
    const opening =
      settings.botState === "ACTIVE"
        ? await snapshots.listUpcomingVuQuizOpenings(nowMs, nowMs + QUIZ_LEAD_MS)
        : [];
    const openingIds = new Set(opening.map((item) => item.cmid));
    candidates.push(...opening.map((item) => buildQuizOpeningAlert(item, nowMs)));
    candidates.push(
      ...buildVuDeadlineAlerts(
        upcomingDeadlines.filter((item) => !openingIds.has(item.cmid)),
        settings.deadlineStagesHours,
        nowMs,
      ),
    );
  }

  const inMorningWindow = isWithinTimeWindow(tehran, settings.morningBriefTime, 20);
  const inPreLunchWindow = isWithinTimeWindow(tehran, settings.preLunchRemindTime, 20);
  const inTueFoodWindow =
    tehran.dayOfWeek === 3 && isWithinTimeWindow(tehran, settings.tuesdayFoodRemindTime, 30);
  const inWedFoodWindow =
    tehran.dayOfWeek === 4 && isWithinTimeWindow(tehran, settings.wednesdayFoodRemindTime, 30);
  const inWeeklyScheduleWindow =
    tehran.dayOfWeek === settings.weeklyScheduleDay &&
    isWithinTimeWindow(tehran, settings.weeklyScheduleTime, 30);

  const lead = settings.classReminderMinutes;
  const checkClasses =
    lead !== null &&
    settings.botState === "ACTIVE" &&
    settings.enabledModules.pooyaSchedule &&
    !isWithinQuietHours(tehran, settings.quietHoursStart, settings.quietHoursEnd);
  const needsTermOrSchedule = inMorningWindow || inWeeklyScheduleWindow || checkClasses;
  const termState = needsTermOrSchedule ? await snapshots.getPooyaTermState() : null;
  const scheduleSlots =
    needsTermOrSchedule && settings.enabledModules.pooyaSchedule ? await snapshots.listPooyaSchedule() : [];

  const todayReservation =
    (inMorningWindow || inPreLunchWindow) && settings.enabledModules.pooyaFood && !settings.foodExpiredOn
      ? await snapshots.getFoodReservationByDate(tehran.jalaliDateStr)
      : null;
  const activeTodayMeal = isActiveReservation(todayReservation) ? todayReservation : null;

  if (checkClasses) {
    const minute = tehran.hour * 60 + tehran.minute;
    const parity = resolveCurrentParity(settings, termState, nowMs);
    const classes =
      parity === null
        ? scheduleSlots.filter((s) => s.dayOfWeek === tehran.dayOfWeek && s.weekType === "all")
        : filterScheduleForDay(scheduleSlots, tehran.dayOfWeek, parity);
    for (const slot of classes) {
      const remaining = (parseHhMmMinutes(slot.startTime) ?? -1) - minute;
      if (remaining <= 0 || remaining > lead) continue;
      const room = slot.room ?? slot.locationFull;
      candidates.push({
        dedupKey: "class:" + tehran.isoDate + ":" + slot.id,
        category: "class",
        createdAt: nowMs,
        parseMode: "HTML",
        text: [
          "⏰ <b>" + escapeTelegramHtml(slot.courseName) + "</b>",
          toPersianDigits(remaining) + " دقیقه تا شروع · " + toPersianDigits(slot.startTime),
          room && "کلاس " + escapeTelegramHtml(toPersianDigits(room)),
          slot.teacher && "استاد " + escapeTelegramHtml(slot.teacher),
        ]
          .filter(Boolean)
          .join("\n"),
      });
    }
  }

  // 2. Daily Morning Briefing
  if (inMorningWindow) {
    const parity = resolveCurrentParity(settings, termState, nowMs);
    const todayClasses = settings.enabledModules.pooyaSchedule
      ? parity !== null
        ? filterScheduleForDay(scheduleSlots, tehran.dayOfWeek, parity)
        : scheduleSlots.filter((slot) => slot.dayOfWeek === tehran.dayOfWeek && slot.weekType === "all")
      : [];
    const urgentDeadlines = upcomingDeadlines.filter(
      (d) =>
        d.dueAt !== null &&
        d.dueAt > nowMs &&
        d.dueAt <= nowMs + 24 * HOUR_MS &&
        d.submissionStatus !== "submitted",
    );

    const brief = buildMorningBriefingAlert({
      tehran,
      nowMs,
      todayClasses,
      parity,
      todayMeal: activeTodayMeal,
      urgentDeadlines,
    });
    if (brief) {
      candidates.push(brief);
    }
  }

  // 3. Daily Pre-Lunch Reserved Food Reminder
  if (inPreLunchWindow && settings.foodAutoRemind && settings.enabledModules.pooyaFood && activeTodayMeal) {
    candidates.push({
      dedupKey: `pooya:food:prelunch:${tehran.jalaliDateStr}`,
      category: "pooya_food",
      text: [
        "🍽️ <b>یادآوری ناهار امروز</b>",
        `غذا: <b>${escapeTelegramHtml(activeTodayMeal.foodName)}</b>`,
        `سلف: ${escapeTelegramHtml(activeTodayMeal.selfName)}`,
        `تاریخ: <code>${escapeTelegramHtml(activeTodayMeal.jalaliDate)}</code>`,
      ].join("\n"),
      parseMode: "HTML",
      createdAt: nowMs,
    });
  }

  // 4 & 5. Tuesday backup food-open & Wednesday unreserved-days reminders
  if (
    (inTueFoodWindow || inWedFoodWindow) &&
    settings.foodAutoRemind &&
    settings.enabledModules.pooyaFood &&
    !settings.foodExpiredOn
  ) {
    const menu = await snapshots.listFoodMenu(nextWeek.startJalali);
    if (inTueFoodWindow) {
      const nextWeekMenu = detectNextWeekMenuOpened(menu, nextWeek.startJalali, nextWeek.endJalali);
      candidates.push(buildTuesdayFoodOpenAlert(nextWeekMenu, nextWeek.startJalali, nowMs));
    }
    if (inWedFoodWindow) {
      const reservations = await snapshots.listFoodReservations(nextWeek.startJalali);
      const unreserved = findUnreservedNextWeekDays(
        menu,
        reservations,
        nextWeek.startJalali,
        nextWeek.endJalali,
      );
      if (unreserved.length > 0) {
        candidates.push({
          dedupKey: `pooya:food:wed_unreserved:${nextWeek.startJalali}`,
          category: "pooya_food",
          text: [
            "⚠️ <b>یادآوری روزهای رزرو نشده هفته آینده (سلف یاس)</b>",
            `برای روزهای زیر در هفته منتهی به <code>${escapeTelegramHtml(nextWeek.endJalali)}</code> هنوز رزروی ثبت نشده است:`,
            ...formatFoodMenuDaysLines(unreserved),
          ].join("\n"),
          parseMode: "HTML",
          createdAt: nowMs,
        });
      }
    }
  }

  // 6. Thursday Evening Next-Week Flipped-Parity Schedule
  if (inWeeklyScheduleWindow && settings.enabledModules.pooyaSchedule && scheduleSlots.length > 0) {
    const currentParity = resolveCurrentParity(settings, termState, nowMs);
    if (currentParity !== null) {
      const nextParity = flipParity(currentParity);
      candidates.push(buildWeeklyScheduleAlert(scheduleSlots, nextParity, nextWeek.startJalali, nowMs));
    }
  }

  const due: PendingAlert[] = [];
  const seenKeys = new Set<string>();
  for (const alert of candidates) {
    if (seenKeys.has(alert.dedupKey)) continue;
    seenKeys.add(alert.dedupKey);
    if (!(await repo.hasAlertDedup(alert.dedupKey))) {
      due.push(alert);
    }
  }

  return due;
}

/**
 * Dispatches pending alerts sequentially, claiming deduplication keys ONLY after
 * `sendFn` succeeds so transient Telegram failures retry on subsequent ticks.
 */
export async function dispatchPendingAlerts(
  repo: BotRepository,
  alerts: PendingAlert[],
  sendFn: (alert: PendingAlert) => Promise<void>,
  nowMs: number = Date.now(),
): Promise<{ sent: number; skipped: number; failed: number }> {
  let sent = 0;
  let skipped = 0;
  let failed = 0;

  for (const alert of alerts) {
    if (await repo.hasAlertDedup(alert.dedupKey)) {
      skipped += 1;
      continue;
    }

    // Any two overlapping ticks can see the same alert before Telegram replies.
    const owner = crypto.randomUUID();
    const lock = "send:" + alert.dedupKey;
    if (!(await repo.acquireLock(lock, owner, 90_000, nowMs))) {
      skipped += 1;
      continue;
    }
    try {
      if (await repo.hasAlertDedup(alert.dedupKey)) {
        skipped += 1;
        continue;
      }
      await sendFn(alert);
      await repo.claimAlertDedup(alert.dedupKey, alert.category, nowMs);
      sent += 1;
    } catch {
      failed += 1;
    } finally {
      await repo.releaseLock(lock, owner);
    }
  }

  return { sent, skipped, failed };
}
