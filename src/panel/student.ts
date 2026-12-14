import type { BotRepository } from "../db/repository";
import { SnapshotRepository } from "../db/snapshots";
import {
  flipParity,
  formatJalaliDate,
  formatJalaliDateTime,
  getTehranParts,
  parseHhMmMinutes,
  toPersianDigits as fa,
} from "../lib/jalali";
import { extractAbsentDateSet } from "../portal/pooya/attendance";
import { isActiveReservationStatus } from "../portal/pooya/food";
import { filterScheduleForDay } from "../portal/pooya/schedule";
import { vuCoverage } from "../portal/vu/coverage";
import { resolveCurrentParity } from "../scheduler/reminders";
import {
  buildGoogleCalendarUrl,
  formatParityLabel,
  formatRemainingTimeFa,
  formatSubmissionStatusFa,
  quizStart,
  PERSIAN_WEEKDAYS,
} from "../telegram/formatters";

const DAY = 86_400_000;

function activityUrl(raw: string) {
  try {
    const url = new URL(raw);
    if (
      url.origin !== "https://vu.um.ac.ir" ||
      url.username ||
      url.password ||
      !/^\/mod\/[a-z0-9_]+\/view\.php$/i.test(url.pathname)
    )
      return null;
    const id = url.searchParams.get("id");
    if (!id || !/^\d+$/.test(id)) return null;
    return url.origin + url.pathname + "?id=" + id;
  } catch {
    return null;
  }
}

// Read only the existing D1 snapshots. Never trigger a portal login on page load.
export async function studentView(repo: BotRepository, db: D1Database, now: number) {
  const snapshots = new SnapshotRepository(db);
  const local = getTehranParts(new Date(now));
  const [settings, sync, term, schedule, menu, reservations, items, grades, attendance, courses] = await Promise.all([
    repo.getSettings(),
    repo.lastSuccess(),
    snapshots.getPooyaTermState(),
    snapshots.listPooyaSchedule(),
    snapshots.listFoodMenu(local.jalaliDateStr),
    snapshots.listFoodReservations(local.jalaliDateStr),
    snapshots.listUpcomingVuDeadlines(now),
    snapshots.listPooyaGrades(),
    snapshots.listPooyaAttendance(),
    snapshots.listVuCourses(false),
  ]);
  const active = settings.enabledModules;
  const coverage = vuCoverage(settings, courses, sync, now);
  const parity = resolveCurrentParity(settings, term, now);
  const today = local.dayOfWeek;
  const days = Array.from({ length: 14 }, (_, index) => {
    const day = index % 7;
    const at = new Date(now + (index - today) * DAY);
    const info = getTehranParts(at);
    const key = info.jalaliDateStr;
    const date = formatJalaliDate(at).split(" ").slice(0, 2).join(" ");
    const type = index >= 7 && parity ? flipParity(parity) : parity;
    const matching = type
      ? filterScheduleForDay(schedule, day, type)
      : schedule
          .filter((s) => s.weekType === "all" && s.dayOfWeek === day)
          .sort((a, b) => a.startTime.localeCompare(b.startTime));
    const slots = active.pooyaSchedule
      ? matching.map((s) => ({
          name: s.courseName,
          teacher: s.teacher,
          place: fa(
            s.locationFull || (s.room && /^\d+$/.test(s.room) ? "کلاس " + s.room : s.room || "مکان نامشخص"),
          ),
          start: fa(s.startTime),
          end: fa(s.endTime),
          from: parseHhMmMinutes(s.startTime),
          until: parseHhMmMinutes(s.endTime) ?? 1440,
        }))
      : [];
    const options = menu.filter((m) => m.jalaliDate === key).flatMap((m) => m.items.map((i) => i.name));
    const reserved =
      reservations.find((r) => r.jalaliDate === key && isActiveReservationStatus(r.status))?.foodName || null;
    return {
      date,
      weekday: PERSIAN_WEEKDAYS[day]!,
      parity: formatParityLabel(type),
      slots,
      meal:
        active.pooyaFood && !settings.foodExpiredOn && (options.length || reserved)
          ? { options, reserved }
          : null,
    };
  });
  const tasks = active.vu
    ? items
        .filter((i) => i.dueAt! > now)
        .map((i) => {
          const dueAt = i.dueAt!;
          const startsAt = quizStart(i);
          const due = getTehranParts(new Date(dueAt));
          const url = activityUrl(i.url);
          return {
            name: i.title,
            course: i.courseTitle,
            type: i.moduleType === "quiz" ? "آزمون" : "تکلیف",
            status: formatSubmissionStatusFa(i.submissionStatus),
            done: i.submissionStatus === "submitted",
            today: local.isoDate === due.isoDate,
            minute: due.hour * 60 + due.minute,
            date: formatJalaliDate(new Date(dueAt)).split(" ").slice(0, 2).join(" "),
            opens: startsAt !== null ? formatJalaliDateTime(startsAt) : null,
            deadline: formatJalaliDateTime(dueAt),
            time: formatJalaliDateTime(dueAt).split("، ")[1],
            remaining: fa(formatRemainingTimeFa(dueAt - now)),
            urgent: dueAt - now <= DAY,
            url,
            calendar: buildGoogleCalendarUrl({
              title: i.title,
              courseTitle: i.courseTitle,
              startsAt,
              dueAt,
              url: url || "",
            }),
          };
        })
    : [];
  const grouped = new Map<string, { name: string; teacher: string | null; grades: string[][] }>();
  if (active.pooyaGrades)
    for (const g of grades) {
      const course = grouped.get(g.courseName) ?? {
        name: g.courseName,
        teacher: g.instructor,
        grades: [] as string[][],
      };
      course.grades.push([
        g.title,
        g.gradeValue === null ? "ثبت نشده" : fa(g.gradeValue + (g.maxGrade ? " از " + g.maxGrade : "")),
      ]);
      grouped.set(g.courseName, course);
    }
  const records = active.pooyaAttendance
    ? attendance
        .map((c) => ({
          name: c.courseName,
          total: c.totalSessions,
          count: c.absencesCount,
          dates: [...extractAbsentDateSet(c)].map((d) => fa(d)),
        }))
        .sort((a, b) => b.count - a.count)
    : [];
  function state(enabled: boolean, initialized: boolean, section: string) {
    if (!enabled) return "بررسی این بخش در تنظیمات ربات خاموش است.";
    if (!initialized && !sync[section]) return "هنوز اطلاعاتی دریافت نشده. از مدیریت چت، همگام‌سازی را بزن.";
    if (sync[section] && now - sync[section]! > DAY)
      return "اطلاعات قبلی، آخرین دریافت " + formatJalaliDateTime(sync[section]!);
    return "";
  }
  const notes = {
    week: state(active.pooyaSchedule, settings.scheduleInitialized || !!schedule.length, "pooya_schedule"),
    food: settings.foodExpiredOn
      ? "اعتبار تغذیه تمام شده. پس از تمدید دوباره همگام کن."
      : state(
          active.pooyaFood,
          settings.foodInitialized || !!(menu.length || reservations.length),
          "pooya_food",
        ),
    todo: coverage.text,
    todoWarning: coverage.partial ? coverage.text : "",
    grades: state(active.pooyaGrades, settings.gradesInitialized || !!grades.length, "pooya_grades"),
    attendance: state(
      active.pooyaAttendance,
      settings.attendanceInitialized || !!attendance.length,
      "pooya_attendance",
    ),
  };
  if (!parity && active.pooyaSchedule && schedule.some((s) => s.weekType !== "all"))
    notes.week += " هفتهٔ زوج یا فرد مشخص نیست. فقط کلاس‌های ثابت نمایش داده می‌شوند.";
  const latest = Math.max(0, ...Object.values(sync));
  return {
    today,
    minute: local.hour * 60 + local.minute,
    date: formatJalaliDate(new Date(now), true),
    days,
    tasks,
    grades: [...grouped.values()],
    attendance: records,
    limit: settings.absenceWarningThreshold,
    notes,
    latest: latest ? formatJalaliDateTime(latest) : null,
    warning:
      settings.botState === "PAUSED"
        ? "بررسی خودکار متوقف است."
        : settings.circuitState === "OPEN"
          ? "اتصال دانشگاه نیاز به بررسی دارد."
          : "",
  };
}
