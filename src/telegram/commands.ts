import type { BotRepository } from "../db/repository";
import type { SnapshotRepository } from "../db/snapshots";
import {
  flipParity,
  formatJalaliDate,
  formatJalaliDateTime,
  getTehranParts,
  toPersianDigits as fa,
} from "../lib/jalali";
import { escapeTelegramHtml as html } from "../lib/text";
import { filterScheduleForDay } from "../portal/pooya/schedule";
import { vuCoverage } from "../portal/vu/coverage";
import { getNextWeekJalaliRange, resolveCurrentParity } from "../scheduler/reminders";
import type { InlineKeyboardButton, InlineKeyboardMarkup, TelegramClient } from "./api";
import {
  button,
  classHighlight,
  formatAttendance,
  formatDeadlines,
  formatFoodStatus,
  formatGrades,
  formatTodayBrief,
  formatWeeklySchedule,
  formatWelcomeMenu,
  formatParityLabel,
  formatRemainingTimeFa,
  PERSIAN_WEEKDAYS,
} from "./formatters";

const cancelled = /لغو|حذف|باطل|ابطال|کنسل|نشده|ندارد|خالی|عدم|cancel|deleted|rejected|unreserved|none/i;
const home = button("خانه", "cmd:menu");
type Rows = InlineKeyboardButton[][];
const aliases: Record<string, string> = {
  "/start": "menu",
  "/menu": "menu",
  "/help": "help",
  "/today": "today",
  "/food": "food",
  "/grades": "grades",
  "/attendance": "attendance",
  "/schedule": "schedule:current",
  "/deadlines": "deadlines",
};

function pageOf<T>(list: T[], page: number, size: number, route: string) {
  const total = Math.ceil(list.length / size);
  const current = Math.min(page, Math.max(0, total - 1));
  const rows: Rows =
    total > 1
      ? [
          [
            ...(current > 0 ? [button("قبلی", route + ":p" + (current - 1))] : []),
            button(fa(current + 1) + " از " + fa(total), route + ":p" + current),
            ...(current + 1 < total ? [button("بعدی", route + ":p" + (current + 1))] : []),
          ],
        ]
      : [];
  return { items: list.slice(current * size, (current + 1) * size), rows };
}

export async function handleStudentCommand(
  command: string,
  chatId: string | number,
  repo: BotRepository,
  snapshots: SnapshotRepository,
  tg: TelegramClient,
  nowMs = Date.now(),
  editMessageId?: number,
  firstName?: string,
  panelUrl?: string,
): Promise<boolean> {
  const raw = command.trim();
  const token = raw.startsWith("/")
    ? aliases[raw.split(/[\s@]/)[0]!.toLowerCase()]
    : raw.startsWith("cmd:")
      ? raw.slice(4)
      : undefined;
  if (!token) return false;
  const page = Number(/:p(\d+)$/.exec(token)?.[1] ?? 0);
  const route = token.replace(/:p\d+$/, "");
  const [view, sub, day] = route.split(":");
  const tehran = getTehranParts(new Date(nowMs));

  async function reply(text: string, rows: Rows = [], back?: InlineKeyboardButton, root = false) {
    const replyMarkup: InlineKeyboardMarkup = {
      inline_keyboard: root ? rows : [...rows, [...(back ? [back] : []), home]],
    };
    const opts = { parseMode: "HTML" as const, replyMarkup, disableWebPagePreview: true };
    // Preserve hrefs, IDs and callback data when localizing visible digits.
    text = text.replace(/<[^>]*>|&#[0-9]+;|[0-9]+/g, (v) =>
      v.startsWith("<") || v.startsWith("&") ? v : fa(v),
    );
    if (editMessageId !== undefined) await tg.editMessageText(chatId, editMessageId, text, opts);
    else await tg.sendMessage(chatId, text, opts);
    return true;
  }
  if (view === "help")
    return reply(
      [
        "<b>راهنمای دستیار دانشگاه فردوسی</b>",
        "",
        "/today  امروز و کارهای فوری",
        "/schedule  برنامهٔ کلاس‌ها",
        "/food  ناهار و رزروها",
        "/grades  نمرات",
        "/attendance  حضور و غیاب",
        "/deadlines  تکالیف و آزمون‌ها",
        "/admin  حساب، گزارش‌ها و تنظیمات",
        "/cancel  لغو ورودی در انتظار",
        "/menu  خانه",
        "",
        "برای تغییر رمز از «حساب دانشگاه» استفاده کن. رمزت رو توی چت نفرست.",
      ].join("\n"),
    );
  const [settings, sync] = await Promise.all([repo.getSettings(), repo.lastSuccess()]);
  const stale = (section: string) =>
    sync[section] && nowMs - sync[section]! > 86400000
      ? "\n\nاطلاعات قبلی · " + formatJalaliDateTime(sync[section]!)
      : "";
  const missing = (label: string, section: string) =>
    reply("<b>" + label + "</b>\nهنوز اطلاعات این بخش دریافت نشده.", [
      [button("همگام‌سازی", "adm:sync:" + section)],
    ]);
  switch (view) {
    case "menu":
    case "today": {
      const [term, slots, res, upcoming, courses] = await Promise.all([
        snapshots.getPooyaTermState(),
        snapshots.listPooyaSchedule(),
        snapshots.getFoodReservationByDate(tehran.jalaliDateStr),
        settings.enabledModules.vu ? snapshots.listUpcomingVuDeadlines(nowMs) : [],
        settings.enabledModules.vu ? snapshots.listVuCourses(false) : [],
      ]);
      const parity = resolveCurrentParity(settings, term, nowMs);
      const classes = parity
        ? filterScheduleForDay(slots, tehran.dayOfWeek, parity)
        : slots
            .filter((s) => s.dayOfWeek === tehran.dayOfWeek && s.weekType === "all")
            .sort((a, b) => a.startTime.localeCompare(b.startTime));
      const lunch = !settings.foodExpiredOn && res && !cancelled.test(res.status) ? res : null;
      const todo = upcoming.filter((i) => i.dueAt! > nowMs && i.submissionStatus !== "submitted");
      const unknownClasses = !settings.enabledModules.pooyaSchedule
        ? "برنامهٔ کلاس‌ها خاموشه."
        : !settings.scheduleInitialized && !slots.length && !sync.pooya_schedule
          ? "برنامه هنوز دریافت نشده."
          : "";
      const unknownFood = !settings.enabledModules.pooyaFood
        ? "بررسی تغذیه خاموشه."
        : settings.foodExpiredOn
          ? "اعتبار تغذیه تموم شده."
          : !res && !settings.foodInitialized && !sync.pooya_food
            ? "ناهار هنوز بررسی نشده."
            : "";
      const coverage = vuCoverage(settings, courses, sync, nowMs);
      const vuNote = coverage.partial ? coverage.text : "";
      const unsure = !parity && slots.some((s) => s.weekType !== "all" && s.dayOfWeek === tehran.dayOfWeek);
      const minute = tehran.hour * 60 + tehran.minute;
      const highlight = classHighlight(classes, minute);
      if (view === "today") {
        const urgent = todo.filter((i) => i.dueAt! <= nowMs + 86400000);
        const p = pageOf(urgent, page, 5, "cmd:today");
        const text = formatTodayBrief({
          nowMs,
          parity,
          highlight: classes.length && !unknownClasses ? highlight : undefined,
          todaySlots: unknownClasses ? [] : classes,
          todayLunch: unknownFood ? null : lunch,
          urgentDeadlines: p.items,
          scheduleNote:
            unknownClasses || (unsure ? "زوج و فرد مشخص نیست. فقط کلاس‌های ثابت نمایش داده می‌شن." : ""),
          foodNote: unknownFood,
          deadlineNote: vuNote,
        });
        return reply(text + stale("pooya_schedule"), [
          ...p.rows,
          [button("برنامه هفته", "cmd:schedule:current"), button("همهٔ تکالیف", "cmd:deadlines")],
        ]);
      }
      const summary =
        unknownClasses || (unsure && !classes.length ? "هفتهٔ زوج یا فرد رو مشخص کن." : highlight);
      const next = todo[0];
      const latest = Math.max(0, ...Object.values(sync));
      const text = [
        firstName ? "سلام " + html(firstName.slice(0, 30)) + " 👋" : "سلام 👋",
        "<b>" + formatJalaliDate(new Date(nowMs), true) + "</b> · هفتهٔ " + formatParityLabel(parity),
        "",
        summary + (unsure && classes.length ? "\nفقط کلاس‌های ثابت" : ""),
        "",
        "🍽 " +
          (unknownFood ||
            (lunch ? "ناهار · " + html(lunch.foodName) + "، رزرو شده" : "برای امروز ناهار رزرو نکردی.")),
        "⏳ " +
          (next
            ? html(next.title.slice(0, 85)) + " · " + formatRemainingTimeFa(next.dueAt! - nowMs) + " فرصت داری"
            : vuNote || "در فهرست فعلی کار تحویل‌نشده‌ای نیست."),
        ...(next && vuNote ? [vuNote] : []),
        "",
        settings.botState === "PAUSED"
          ? "بررسی خودکار خاموشه."
          : settings.circuitState === "OPEN"
            ? "اتصال به دانشگاه نیاز به بررسی داره."
            : latest
              ? "آخرین دریافت ربات · " +
                (nowMs - latest < 60000
                  ? "همین الان"
                  : nowMs - latest < 3600000
                    ? Math.floor((nowMs - latest) / 60000) + " دقیقه پیش"
                    : formatJalaliDateTime(latest))
              : "برای شروع از مدیریت، همگام‌سازی رو بزن.",
        ...[
          ["pooya_schedule", "کلاس"],
          ["pooya_food", "غذا"],
        ].flatMap(([key, label]) => (stale(key!) ? [label + " · " + stale(key!).trim()] : [])),
      ].join("\n");
      const menu = formatWelcomeMenu(text);
      if (panelUrl?.startsWith("https://")) {
        menu.replyMarkup.inline_keyboard.unshift([
          { text: "باز کردن مینی‌اپ", style: "primary", web_app: { url: panelUrl + "?tab=student" } },
        ]);
      }
      return reply(menu.text, menu.replyMarkup.inline_keyboard, undefined, true);
    }
    case "schedule": {
      const [term, slots] = await Promise.all([snapshots.getPooyaTermState(), snapshots.listPooyaSchedule()]);
      if (!slots.length && !settings.scheduleInitialized && !sync.pooya_schedule)
        return missing("برنامهٔ کلاس‌ها", "schedule");
      const mode = sub === "next" ? "next" : "current";
      const current = resolveCurrentParity(settings, term, nowMs);
      const parity = mode === "next" && current ? flipParity(current) : current;
      const chosen = day === undefined ? slots : slots.filter((s) => s.dayOfWeek === Number(day));
      const filtered = chosen
        .filter((s) => !parity || s.weekType === "all" || s.weekType === parity)
        .sort((a, b) => a.dayOfWeek - b.dayOfWeek || a.startTime.localeCompare(b.startTime));
      const p = pageOf(filtered, page, 10, "cmd:" + route);
      const data = formatWeeklySchedule({ slots: p.items, mode, parity });
      const days = PERSIAN_WEEKDAYS.map((d, i) =>
        button(d, "cmd:schedule:" + mode + ":" + i, Number(day) === i ? "primary" : undefined),
      );
      const toggle = button(
        mode === "next" ? "هفته جاری" : "هفته آینده",
        "cmd:schedule:" + (mode === "next" ? "current" : "next"),
      );
      const text =
        day !== undefined && !filtered.length
          ? "<b>" + PERSIAN_WEEKDAYS[Number(day)] + "</b>\nبرای این روز کلاسی ثبت نشده."
          : data.text;
      return reply(text + stale("pooya_schedule"), [
        ...p.rows,
        days.slice(0, 3),
        days.slice(3),
        [button("کل هفته", "cmd:schedule:" + mode), toggle],
      ]);
    }
    case "food": {
      if (settings.foodExpiredOn)
        return reply(
          "اعتبار تغذیه در " + html(settings.foodExpiredOn) + " تموم شده. بعد از تمدید دوباره همگام کن.",
          [[button("همگام‌سازی غذا", "adm:sync:food")]],
        );
      const [menu, reservations] = await Promise.all([
        snapshots.listFoodMenu(tehran.jalaliDateStr),
        snapshots.listFoodReservations(tehran.jalaliDateStr),
      ]);
      if (!menu.length && !reservations.length && !settings.foodInitialized && !sync.pooya_food)
        return missing("سلف یاس", "food");
      const week = getNextWeekJalaliRange(nowMs);
      const active = reservations.filter((r) => !cancelled.test(r.status));
      const today = active.find((r) => r.jalaliDate === tehran.jalaliDateStr);
      const allDates = [...new Set([...menu, ...active].map((r) => r.jalaliDate))].sort();
      const p = pageOf(allDates, page, 5, "cmd:food");
      const text = formatFoodStatus({
        menu,
        reservations: active,
        nextWeekStartJalali: week.startJalali,
        nextWeekEndJalali: week.endJalali,
        dates: p.items,
      });
      return reply(
        "<b>ناهار امروز</b> · " +
          (today ? html(today.foodName) + "، رزرو شده" : "رزرو نداری") +
          "\n\n" +
          text +
          stale("pooya_food"),
        p.rows,
      );
    }
    case "grades": {
      const all = await snapshots.listPooyaGrades();
      if (!all.length && !settings.gradesInitialized && !sync.pooya_grades) return missing("نمرات", "grades");
      const courses = [...new Set(all.map((i) => i.courseName))].sort((a, b) => a.localeCompare(b, "fa"));
      if (sub === undefined && courses.length > 1) {
        const p = pageOf(courses, page, 7, "cmd:grades");
        return reply("<b>نمرات</b>\nدرس رو انتخاب کن." + stale("pooya_grades"), [
          ...p.items.map((name) => [button(name.slice(0, 34), "cmd:grades:" + courses.indexOf(name))]),
          ...p.rows,
        ]);
      }
      const p = pageOf(
        sub ? all.filter((i) => i.courseName === courses[Number(sub)]) : all,
        page,
        10,
        "cmd:" + route,
      );
      return reply(
        formatGrades(p.items) + stale("pooya_grades"),
        p.rows,
        sub ? button("درس‌ها", "cmd:grades") : undefined,
      );
    }
    case "attendance": {
      const all = await snapshots.listPooyaAttendance();
      if (!all.length && !settings.attendanceInitialized && !sync.pooya_attendance)
        return missing("حضور و غیاب", "attendance");
      const p = pageOf(
        all.sort((a, b) => b.absencesCount - a.absencesCount),
        page,
        6,
        "cmd:attendance",
      );
      return reply(
        formatAttendance(p.items, settings.absenceWarningThreshold) + stale("pooya_attendance"),
        p.rows,
      );
    }
    case "deadlines": {
      if (!settings.enabledModules.vu) return reply(vuCoverage(settings, [], sync, nowMs).text);
      const [list, courses] = await Promise.all([
        snapshots.listUpcomingVuDeadlines(nowMs),
        snapshots.listVuCourses(false),
      ]);
      const coverage = vuCoverage(settings, courses, sync, nowMs);
      const done = sub === "done";
      const filtered = list.filter((i) => (i.submissionStatus === "submitted") === done);
      const p = pageOf(filtered, page, 4, "cmd:" + route);
      const data = formatDeadlines(p.items, nowMs);
      const tabs = [
        button("در انتظار", "cmd:deadlines", done ? undefined : "primary"),
        button("تحویل شده", "cmd:deadlines:done", done ? "primary" : undefined),
      ];
      return reply(
        (filtered.length
          ? data.text
          : done
            ? "در فهرست فعلی تکلیف تحویل‌شده‌ای با مهلت آینده نیست."
            : "در فهرست فعلی کار تحویل‌نشده‌ای نیست.") + "\n\n" + coverage.text,
        [
          tabs,
          ...(data.replyMarkup?.inline_keyboard.slice(0, -1) ?? []),
          ...p.rows,
          ...(!list.length && coverage.partial ? [[button("همگام‌سازی", "adm:sync:vu")]] : []),
        ],
      );
    }
    default:
      return false;
  }
}
