import { describe, expect, it } from "vitest";
import {
  buildGoogleCalendarUrl,
  formatAdminDashboard,
  formatAttendance,
  formatDeadlines,
  formatFoodStatus,
  formatGrades,
  formatTodayBrief,
  formatWeeklySchedule,
  formatWelcomeMenu,
} from "../../src/telegram/formatters";
import { DEFAULT_BOT_SETTINGS } from "../../src/db/repository";
import type {
  AttendanceCourseRecord,
  FoodMenuDay,
  FoodReservationDay,
  PooyaGradeItem,
  ScheduleSlot,
  VuItemRecord,
} from "../../src/types/domain";

const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;

describe("Telegram formatters", () => {
  it("buildGoogleCalendarUrl outputs valid calendar.google.com/calendar/render URL with UTC -1h..dueAt and encoded fields", () => {
    const dueAt = Date.UTC(2026, 11, 20, 18, 30, 0);
    const urlStr = buildGoogleCalendarUrl({
      title: "تمرین سری ۱ & ۲",
      courseTitle: "ساختمان داده",
      dueAt,
      url: "https://vu.um.ac.ir/mod/assign/view.php?id=5501",
    });

    const parsed = new URL(urlStr);
    expect(parsed.origin).toBe("https://calendar.google.com");
    expect(parsed.pathname).toBe("/calendar/render");
    expect(parsed.searchParams.get("action")).toBe("TEMPLATE");
    expect(parsed.searchParams.get("dates")).toBe("20261220T173000Z/20261220T183000Z");
    expect(parsed.searchParams.get("text")).toContain("تمرین سری ۱ & ۲");
    expect(parsed.searchParams.get("text")).toContain("ساختمان داده");
    expect(parsed.searchParams.get("details")).toContain(
      "https://vu.um.ac.ir/mod/assign/view.php?id=5501",
    );
  });

  it("formatWelcomeMenu returns RTL menu text and student inline buttons", () => {
    const menu = formatWelcomeMenu();
    expect(menu.text).toContain("دانشگاه فردوسی");
    const callbacks = menu.replyMarkup.inline_keyboard.flat().map((b) => b.callback_data);
    expect(callbacks).toContain("cmd:today");
    expect(callbacks).toContain("cmd:schedule:current");
    expect(callbacks).toContain("cmd:food");
    expect(callbacks).toContain("cmd:grades");
    expect(callbacks).toContain("cmd:attendance");
    expect(callbacks).toContain("cmd:deadlines");
  });

  it("formatWeeklySchedule escapes <script> HTML in course names and includes cmd:schedule:next toggle", () => {
    const slots: ScheduleSlot[] = [
      {
        id: "101_0_08:00_even",
        pooyaKey: "101",
        courseName: '<script>alert("xss")</script> الگوریتم',
        dayOfWeek: 0,
        startTime: "08:00",
        endTime: "10:00",
        room: "۲۰۱ <A>",
        locationFull: "دانشکده مهندسی",
        weekType: "even",
        teacher: "دکتر <امینی>",
      },
      {
        id: "102_0_10:00_odd",
        pooyaKey: "102",
        courseName: "فیزیک فرد",
        dayOfWeek: 0,
        startTime: "10:00",
        endTime: "12:00",
        room: "۱۰۵",
        locationFull: null,
        weekType: "odd",
        teacher: null,
      },
    ];

    const res = formatWeeklySchedule({
      slots,
      parity: "even",
      mode: "current",
      headerNote: "یادداشت <تست>",
    });

    expect(res.text).not.toContain("<script>");
    expect(res.text).toContain("&lt;script&gt;alert(&quot;xss&quot;)&lt;/script&gt;");
    expect(res.text).toContain("&lt;A&gt;");
    expect(res.text).toContain("&lt;امینی&gt;");
    expect(res.text).toContain("یادداشت &lt;تست&gt;");
    expect(res.text).toContain("زوج");
    expect(res.text).not.toContain("فیزیک فرد");

    const callbacks = res.replyMarkup.inline_keyboard.flat().map((b) => b.callback_data);
    expect(callbacks).toContain("cmd:schedule:next");

    const nextRes = formatWeeklySchedule({
      slots,
      parity: "odd",
      mode: "next",
    });
    expect(nextRes.text).toContain("فیزیک فرد");
    expect(nextRes.text).not.toContain("الگوریتم");
    const nextCallbacks = nextRes.replyMarkup.inline_keyboard.flat().map((b) => b.callback_data);
    expect(nextCallbacks).toContain("cmd:schedule:current");
  });

  it("formatAttendance renders ⚠️ when absencesCount === 2 (threshold=3) and 🚨 when absencesCount >= 3", () => {
    const records: AttendanceCourseRecord[] = [
      {
        courseCode: "C1",
        courseName: "ریاضی عمومی <۱>",
        totalSessions: 12,
        absencesCount: 1,
        details: [],
        rowHash: "h1",
        updatedAt: 1000,
      },
      {
        courseCode: "C2",
        courseName: "ساختمان داده",
        totalSessions: 14,
        absencesCount: 2,
        details: [{ date: "1405/09/10", status: "غیبت" }],
        rowHash: "h2",
        updatedAt: 1000,
      },
      {
        courseCode: "C3",
        courseName: "سیستم عامل",
        totalSessions: 16,
        absencesCount: 3,
        details: [],
        rowHash: "h3",
        updatedAt: 1000,
      },
    ];

    const text = formatAttendance(records, 3);
    expect(text).toContain("ریاضی عمومی &lt;۱&gt;");
    expect(text).toContain("1/3");
    expect(text).toContain("2/3");
    expect(text).toContain("⚠️ نزدیک حد مجاز");
    expect(text).toContain("3/3");
    expect(text).toContain("🚨 حد مجاز پر/رد شده");
  });

  it("formatDeadlines renders 🔴, 🟡, 🟢, and ✅ badges accurately with buttons", () => {
    const nowMs = Date.UTC(2026, 11, 14, 10, 0, 0);
    const items: Array<VuItemRecord & { courseTitle: string }> = [
      {
        cmid: "1",
        courseId: "10",
        courseTitle: "شبکه",
        moduleType: "assign",
        title: "تکلیف فوری <1>",
        url: "https://vu.um.ac.ir/mod/assign/view.php?id=1",
        opensAt: null,
        dueAt: nowMs + 6 * HOUR_MS,
        submissionStatus: "new",
        contentHash: "a",
        firstSeenAt: nowMs - DAY_MS,
        updatedAt: nowMs,
      },
      {
        cmid: "2",
        courseId: "10",
        courseTitle: "شبکه",
        moduleType: "quiz",
        title: "آزمون میان‌ترم",
        url: "https://vu.um.ac.ir/mod/quiz/view.php?id=2",
        opensAt: null,
        dueAt: nowMs + 2 * DAY_MS,
        submissionStatus: "draft",
        contentHash: "b",
        firstSeenAt: nowMs - DAY_MS,
        updatedAt: nowMs,
      },
      {
        cmid: "3",
        courseId: "11",
        courseTitle: "هوش مصنوعی",
        moduleType: "assign",
        title: "پروژه پایانی",
        url: "https://vu.um.ac.ir/mod/assign/view.php?id=3",
        opensAt: null,
        dueAt: nowMs + 5 * DAY_MS,
        submissionStatus: "new",
        contentHash: "c",
        firstSeenAt: nowMs - DAY_MS,
        updatedAt: nowMs,
      },
      {
        cmid: "4",
        courseId: "11",
        courseTitle: "هوش مصنوعی",
        moduleType: "assign",
        title: "تمرین تحویل‌داده",
        url: "https://vu.um.ac.ir/mod/assign/view.php?id=4",
        opensAt: null,
        dueAt: nowMs + 3 * HOUR_MS,
        submissionStatus: "submitted",
        contentHash: "d",
        firstSeenAt: nowMs - DAY_MS,
        updatedAt: nowMs,
      },
    ];

    const res = formatDeadlines(items, nowMs);
    expect(res.text).toContain("🔴");
    expect(res.text).toContain("🟡");
    expect(res.text).toContain("🟢");
    expect(res.text).toContain("✅ تحویل شده");
    expect(res.text).toContain("تکلیف فوری &lt;1&gt;");
    expect(res.replyMarkup).toBeDefined();

    const urls = res.replyMarkup!.inline_keyboard
      .flat()
      .map((b) => b.url)
      .filter((u): u is string => Boolean(u));
    expect(urls.some((u) => u.startsWith("https://vu.um.ac.ir/mod/assign/view.php?id=1"))).toBe(
      true,
    );
    expect(urls.some((u) => u.startsWith("https://calendar.google.com/calendar/render"))).toBe(
      true,
    );
  });

  it("formatFoodStatus, formatGrades, formatTodayBrief, and formatAdminDashboard escape HTML cleanly", () => {
    const nowMs = Date.UTC(2026, 11, 14, 8, 0, 0);
    const menu: FoodMenuDay[] = [
      {
        jalaliDate: "1405/09/28",
        dayName: "شنبه",
        selfName: "سلف یاس",
        mealType: "ناهار",
        items: [{ name: "قورمه‌سبزی <ویژه>" }],
        updatedAt: nowMs,
      },
    ];
    const reservations: FoodReservationDay[] = [
      {
        jalaliDate: "1405/09/23",
        selfName: "سلف یاس",
        mealType: "ناهار",
        foodName: "چلوکباب <ممتاز>",
        status: "رزرو شده",
        updatedAt: nowMs,
      },
    ];

    const foodText = formatFoodStatus({
      menu,
      reservations,
      nextWeekStartJalali: "1405/09/28",
      nextWeekEndJalali: "1405/10/04",
    });
    expect(foodText).toContain("سلف یاس");
    expect(foodText).toContain("قورمه‌سبزی &lt;ویژه&gt;");
    expect(foodText).toContain("چلوکباب &lt;ممتاز&gt;");
    expect(foodText).toContain("1405/09/28");

    const grades: PooyaGradeItem[] = [
      {
        itemKey: "g1",
        courseName: "کامپایلر",
        instructor: "استاد <الف>",
        title: "کوییز ۱",
        category: "کوییز",
        maxGrade: "20",
        gradeValue: "18.5",
        rowHash: "rh",
        updatedAt: nowMs,
      },
    ];
    const gradesText = formatGrades(grades);
    expect(gradesText).toContain("کامپایلر");
    expect(gradesText).toContain("استاد &lt;الف&gt;");
    expect(gradesText).toContain("18.5");

    const briefText = formatTodayBrief({
      nowMs,
      parity: "even",
      todaySlots: [],
      todayLunch: reservations[0]!,
      urgentDeadlines: [],
    });
    expect(briefText).toContain("چلوکباب &lt;ممتاز&gt;");
    expect(briefText).toContain("زوج");

    const admin = formatAdminDashboard({
      settings: { ...DEFAULT_BOT_SETTINGS, examMode: true },
      sessions: {
        pooya: { hasSession: true, lastOkAt: nowMs, updatedAt: nowMs },
        vu: { hasSession: false, lastOkAt: null, updatedAt: null },
        oauth: { hasSession: false, lastOkAt: null, updatedAt: null },
      },
      relay: { lastHeartbeatAt: null, status: "UNKNOWN", offlineAlertSentAt: null },
      parity: "even",
      errorCount: 2,
      nowMs,
    });
    expect(admin.text).toContain("فعال");
    expect(admin.text).toContain("اتصال مستقیم");
    expect(admin.text).toContain("روشن");
    const adminCallbacks = admin.replyMarkup.inline_keyboard.flat().map((b) => b.callback_data);
    expect(adminCallbacks).toContain("adm:toggle_pause");
    expect(adminCallbacks).toContain("adm:toggle_exam");
    expect(adminCallbacks).toContain("adm:transport");
  });

  it("formatAttendance renders standard Pooya 'غایب' absence dates and omits 'حاضر' sessions", () => {
    const records: AttendanceCourseRecord[] = [
      {
        courseCode: "C4",
        courseName: "مبانی برنامه‌سازی",
        totalSessions: 16,
        absencesCount: 2,
        details: [
          { date: "1405/09/10", status: "غایب", note: null },
          { date: "1405/09/17", status: "غیبت غیرموجه", note: null },
          { date: "1405/09/24", status: "حاضر", note: null },
        ],
        rowHash: "h4",
        updatedAt: 1000,
      },
    ];

    const text = formatAttendance(records, 3);
    expect(text).toContain("1405/09/10");
    expect(text).toContain("1405/09/17");
    expect(text).not.toContain("1405/09/24");
  });

  it("formatDeadlines and buildGoogleCalendarUrl normalize trimmed HTTP(S) URLs and reject invalid/non-HTTP URLs", () => {
    const nowMs = Date.UTC(2026, 11, 14, 10, 0, 0);
    const items: Array<VuItemRecord & { courseTitle: string }> = [
      {
        cmid: "10",
        courseId: "1",
        courseTitle: "الگوریتم",
        moduleType: "assign",
        title: "تمرین لینک با فاصله",
        url: "  https://vu.um.ac.ir/mod/assign/view.php?id=10  ",
        opensAt: null,
        dueAt: nowMs + 5 * HOUR_MS,
        submissionStatus: "new",
        contentHash: "h10",
        firstSeenAt: nowMs - DAY_MS,
        updatedAt: nowMs,
      },
      {
        cmid: "11",
        courseId: "1",
        courseTitle: "الگوریتم",
        moduleType: "assign",
        title: "تمرین لینک نامعتبر",
        url: "https://",
        opensAt: null,
        dueAt: nowMs + 6 * HOUR_MS,
        submissionStatus: "new",
        contentHash: "h11",
        firstSeenAt: nowMs - DAY_MS,
        updatedAt: nowMs,
      },
      {
        cmid: "12",
        courseId: "1",
        courseTitle: "الگوریتم",
        moduleType: "assign",
        title: "تمرین لینک جاوااسکریپت",
        url: "javascript:alert(1)",
        opensAt: null,
        dueAt: nowMs + 7 * HOUR_MS,
        submissionStatus: "new",
        contentHash: "h12",
        firstSeenAt: nowMs - DAY_MS,
        updatedAt: nowMs,
      },
    ];

    const res = formatDeadlines(items, nowMs);
    const urlButtons = res.replyMarkup!.inline_keyboard
      .flat()
      .map((b) => b.url)
      .filter((u): u is string => Boolean(u));

    // Only item 10 gets inline buttons (direct VU link + Google Calendar link), trimmed & normalized
    expect(urlButtons).toHaveLength(2);
    expect(urlButtons[0]).toBe("https://vu.um.ac.ir/mod/assign/view.php?id=10");
    const gcalParsed = new URL(urlButtons[1]!);
    expect(gcalParsed.searchParams.get("location")).toBe("https://vu.um.ac.ir/mod/assign/view.php?id=10");
    expect(gcalParsed.searchParams.get("details")).toContain("https://vu.um.ac.ir/mod/assign/view.php?id=10");

    // Invalid URLs must not produce anchor tags or location params
    expect(res.text).not.toContain('href="https://"');
    expect(res.text).not.toContain("javascript:alert");
    const gcalBad = new URL(
      buildGoogleCalendarUrl({
        title: "تست",
        courseTitle: "الگوریتم",
        dueAt: nowMs + HOUR_MS,
        url: "javascript:alert(1)",
      }),
    );
    expect(gcalBad.searchParams.get("location")).toBeNull();
    expect(gcalBad.searchParams.get("details")).not.toContain("javascript:");
  });
});
