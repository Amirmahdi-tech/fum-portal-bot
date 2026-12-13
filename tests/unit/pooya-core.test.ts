import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { startOfIranianWeekIso } from "../../src/lib/jalali";
import { decodeBody } from "../../src/lib/text";
import { isPortalError } from "../../src/portal/errors";
import {
  extractHiddenInputs,
  extractHtmlTables,
  extractVisibleText,
  looksLikeMaintenanceOrErrorPage,
} from "../../src/portal/html-sax";
import {
  diffPooyaGrades,
  parsePooyaGrades,
  POOYA_GRADE_ITEMS_URL,
} from "../../src/portal/pooya/grades";
import {
  filterScheduleForDay,
  filterScheduleForParity,
  parsePooyaSchedule,
  POOYA_SCHEDULE_URL,
} from "../../src/portal/pooya/schedule";
import { parsePooyaTermInfo, POOYA_MAIN_FRAME_URL } from "../../src/portal/pooya/term";

function loadFixture(name: string): string {
  return readFileSync(resolve(process.cwd(), "tests/fixtures", name), "utf8");
}

function encodeWindows1256(str: string): Uint8Array {
  // Helper for tests: maps ASCII + standard Arabic/Persian characters used in CP1256
  const cp1256Map = new Map<number, number>([
    [0x200c, 0x9d], // ZWNJ
    [0x060c, 0xa1], // ،
    [0x067e, 0x81], // پ
    [0x0686, 0x8d], // چ
    [0x0698, 0x8e], // ژ
    [0x06af, 0x90], // گ
    [0x06a9, 0x98], // ک
    [0x0621, 0xc1],
    [0x0622, 0xc2],
    [0x0623, 0xc3],
    [0x0624, 0xc4],
    [0x0625, 0xc5],
    [0x0626, 0xc6],
    [0x0627, 0xc7], // ا
    [0x0628, 0xc8], // ب
    [0x0629, 0xc9],
    [0x062a, 0xca], // ت
    [0x062b, 0xcb],
    [0x062c, 0xcc], // ج
    [0x062d, 0xcd], // ح
    [0x062e, 0xce],
    [0x062f, 0xcf], // د
    [0x0630, 0xd0],
    [0x0631, 0xd1], // ر
    [0x0632, 0xd2], // ز
    [0x0633, 0xd3], // س
    [0x0634, 0xd4],
    [0x0635, 0xd5], // ص
    [0x0636, 0xd6],
    [0x0637, 0xd8],
    [0x0638, 0xd9],
    [0x0639, 0xda],
    [0x063a, 0xdb],
    [0x0641, 0xdd], // ف
    [0x0642, 0xde],
    [0x0643, 0xdf], // ك
    [0x0644, 0xe1], // ل
    [0x0645, 0xe3], // م
    [0x0646, 0xe4], // ن
    [0x0647, 0xe5], // ه
    [0x0648, 0xe6], // و
    [0x0649, 0xec], // ى
    [0x064a, 0xed], // ي
    [0x06cc, 0xed], // Persian ی -> CP1256 0xED (as legacy Pooya emits)
  ]);

  const out = new Uint8Array(str.length);
  for (let i = 0; i < str.length; i++) {
    const cp = str.charCodeAt(i);
    if (cp < 0x80) {
      out[i] = cp;
    } else if (cp >= 0x06f0 && cp <= 0x06f9) {
      // Persian digits -> ASCII digits in legacy CP1256 or Unicode entity; map to ASCII digit bytes
      out[i] = 0x30 + (cp - 0x06f0);
    } else {
      const mapped = cp1256Map.get(cp);
      if (mapped === undefined) {
        throw new Error(`Unmapped char in test CP1256 encoder: U+${cp.toString(16)}`);
      }
      out[i] = mapped;
    }
  }
  return out;
}

describe("html-sax streaming HTML helper", () => {
  it("handles nested tables safely via stack without corrupting outer rows/cells", () => {
    const html = `
      <table class="outer">
        <tr>
          <td class="cell-a">
            قبل
            <table class="inner">
              <tr><th>ستون ۱</th><th>ستون ۲</th></tr>
              <tr><td colspan="2" onclick="fn(1)"><font>زوج</font><span title="A -> B">!</span>متن داخلی</td></tr>
            </table>
            بعد
          </td>
          <td class="cell-b"><a href="/x">لینک</a></td>
        </tr>
      </table>
    `;

    const tables = extractHtmlTables(html);
    expect(tables).toHaveLength(2);

    const outer = tables[0]!;
    const inner = tables[1]!;

    expect(outer.classes).toEqual(["outer"]);
    expect(outer.rows).toHaveLength(1);
    expect(outer.rows[0]!.cells).toHaveLength(2);
    expect(outer.rows[0]!.cells[0]!.text).toBe("قبل بعد");
    expect(outer.rows[0]!.cells[1]!.links).toEqual([{ href: "/x", text: "لینک" }]);

    expect(inner.classes).toEqual(["inner"]);
    expect(inner.rows).toHaveLength(2);
    expect(inner.rows[0]!.isHeaderRow).toBe(true);
    expect(inner.rows[1]!.isHeaderRow).toBe(false);
    const innerCell = inner.rows[1]!.cells[0]!;
    expect(innerCell.colspan).toBe(2);
    expect(innerCell.fontTexts).toEqual(["زوج"]);
    expect(innerCell.spanTitles).toEqual(["A -> B"]);
    expect(innerCell.onclicks).toEqual(["fn(1)"]);
    expect(innerCell.textWithoutFontOrSpan).toBe("متن داخلی");
  });

  it("extracts visible text while skipping script and style blocks", () => {
    const html = `
      <html>
        <head>
          <style>.hidden { color: red; }</style>
          <script>var secret = "سال تحصیلی 1399-1400";</script>
        </head>
        <body>
          <div>سلام</div><div>دنیا</div>
        </body>
      </html>
    `;
    expect(extractVisibleText(html)).toBe("سلام دنیا");
  });

  it("extracts hidden form inputs such as EduYear and semester from ShowStSchedule.php", () => {
    const html = loadFixture("pooya-schedule.html");
    expect(extractHiddenInputs(html)).toEqual({
      EduYear: "1404",
      semester: "2",
    });
  });

  it("detects FUM/Pooya maintenance and error pages across Arabic/Persian variants", () => {
    expect(looksLikeMaintenanceOrErrorPage(loadFixture("pooya-maintenance.html"))).toBe(true);
    expect(looksLikeMaintenanceOrErrorPage("<html><body>در حال به‌روزرسانی</body></html>")).toBe(true);
    expect(looksLikeMaintenanceOrErrorPage("<html><body>خطای سيستم</body></html>")).toBe(true);
    expect(looksLikeMaintenanceOrErrorPage("<html><body>عدم دسترسى</body></html>")).toBe(true);
    expect(looksLikeMaintenanceOrErrorPage("<html><body>503 Service Unavailable</body></html>")).toBe(
      true,
    );
    expect(looksLikeMaintenanceOrErrorPage("<html><body>Maintenance</body></html>")).toBe(true);
    expect(looksLikeMaintenanceOrErrorPage(loadFixture("pooya-schedule.html"))).toBe(false);

    const longCoursePage =
      "<html><body><table><tr><th>نام درس</th><th>نمره</th></tr>" +
      `<tr><td>Software Maintenance (${"x".repeat(520)})</td><td>19</td></tr>` +
      "</table></body></html>";
    expect(looksLikeMaintenanceOrErrorPage(longCoursePage)).toBe(false);
  });
});

describe("Pooya term/parity parser", () => {
  it("exposes verified Pooya main frame URL", () => {
    expect(POOYA_MAIN_FRAME_URL).toBe("https://pooya.um.ac.ir/gateway/PuyaMainFrame2.php");
  });

  it("parses Pooya mainframe fixture and ignores script dummy values", () => {
    const nowMs = Date.UTC(2026, 2, 16, 8, 0, 0); // Monday in Tehran week starting 2026-03-14
    const html = loadFixture("pooya-mainframe.html");
    const term = parsePooyaTermInfo(html, nowMs);

    expect(term).toEqual({
      currentParity: "even",
      parityWeekStartIso: startOfIranianWeekIso(new Date(nowMs)),
      eduYear: "1405-1404",
      semester: "دوم",
      updatedAt: nowMs,
    });
  });

  it("Review Focus #1: decodes raw windows-1256 bytes with Arabic ي/ك and Persian digits", () => {
    const nowMs = Date.UTC(2026, 2, 16, 10, 0, 0);
    const snippet =
      '<html><head><meta charset="windows-1256"></head><body>' +
      "سال تحصيلی: ۱۴۰۵-۱۴۰۴ نيمسال دوم (هفته زوج)" +
      "</body></html>";
    const bytes = encodeWindows1256(snippet);
    const decoded = decodeBody(bytes.buffer as ArrayBuffer, "text/html; charset=windows-1256");
    const term = parsePooyaTermInfo(decoded, nowMs);

    expect(term.currentParity).toBe("even");
    expect(term.eduYear).toBe("1405-1404");
    expect(term.semester).toBe("دوم");
    expect(term.parityWeekStartIso).toBe(startOfIranianWeekIso(new Date(nowMs)));
  });

  it("handles odd week parity and missing parity with valid eduYear", () => {
    const nowMs = Date.UTC(2026, 2, 16, 10, 0, 0);
    const oddTerm = parsePooyaTermInfo(
      "<div>سال تحصیلی: 1404 - 1405 نیمسال اول (هفته فرد)</div>",
      nowMs,
    );
    expect(oddTerm.currentParity).toBe("odd");
    expect(oddTerm.eduYear).toBe("1404-1405");
    expect(oddTerm.semester).toBe("اول");

    const noParityTerm = parsePooyaTermInfo("<div>سال تحصیلی: 1404-1405 نیمسال تابستان</div>", nowMs);
    expect(noParityTerm.currentParity).toBeNull();
    expect(noParityTerm.parityWeekStartIso).toBeNull();
    expect(noParityTerm.eduYear).toBe("1404-1405");
    expect(noParityTerm.semester).toBe("تابستان");
  });

  it("throws PARSE_MISMATCH when neither eduYear nor parity is present", () => {
    expect(() => parsePooyaTermInfo("<html><body>خوش آمدید</body></html>")).toThrowError();
    try {
      parsePooyaTermInfo("<html><body>خوش آمدید</body></html>");
    } catch (err) {
      expect(isPortalError(err)).toBe(true);
      if (isPortalError(err)) {
        expect(err.code).toBe("PARSE_MISMATCH");
      }
    }
  });
});

describe("Pooya weekly schedule parser", () => {
  it("exposes verified Pooya schedule URL", () => {
    expect(POOYA_SCHEDULE_URL).toBe("https://pooya.um.ac.ir/educ/educfac/ShowStSchedule.php");
  });

  it("parses colspan, week parity fonts, span title locations, onclick keys, and Arabic variants", () => {
    const nowMs = 1_700_000_000_000;
    const html = loadFixture("pooya-schedule.html");
    const snapshot = parsePooyaSchedule(html, nowMs);

    expect(snapshot.fetchedAt).toBe(nowMs);
    expect(snapshot.slots).toHaveLength(4);

    expect(snapshot.slots[0]).toEqual({
      id: "40123-1_0_08:00_even",
      pooyaKey: "40123-1",
      courseName: "مبانی برنامه‌سازی",
      dayOfWeek: 0,
      startTime: "08:00",
      endTime: "10:00",
      room: "کلاس 204",
      locationFull: "مهندسی › کلاس 204",
      weekType: "even",
      teacher: "دکتر رضایی",
    });

    expect(snapshot.slots[1]).toEqual({
      id: "40210-2_0_10:00_odd",
      pooyaKey: "40210-2",
      courseName: "ریاضی عمومی 1",
      dayOfWeek: 0,
      startTime: "10:00",
      endTime: "12:00",
      room: "تالار 1",
      locationFull: "علوم پایه › تالار 1",
      weekType: "odd",
      teacher: "دکتر احمدی",
    });

    expect(snapshot.slots[2]).toEqual({
      id: "40305-1_1_10:00_all",
      pooyaKey: "40305-1",
      courseName: "شبکه‌های کامپیوتری",
      dayOfWeek: 1,
      startTime: "10:00",
      endTime: "12:00",
      room: "آزمایشگاه شبکه",
      locationFull: "مهندسی › آزمایشگاه شبکه",
      weekType: "all",
      teacher: "مهندس کریمی",
    });

    expect(snapshot.slots[3]!.dayOfWeek).toBe(2);
    expect(snapshot.slots[3]!.startTime).toBe("08:00");
    expect(snapshot.slots[3]!.endTime).toBe("10:00");
    expect(snapshot.slots[3]!.weekType).toBe("even");
  });

  it("filters schedule by parity and day, sorted by dayOfWeek, startTime, courseName", () => {
    const html = loadFixture("pooya-schedule.html");
    const { slots } = parsePooyaSchedule(html, 1000);

    const oddSlots = filterScheduleForParity(slots, "odd");
    expect(oddSlots.map((s) => s.id)).toEqual([
      "40210-2_0_10:00_odd",
      "40305-1_1_10:00_all",
    ]);

    const evenSlots = filterScheduleForParity(slots, "even");
    expect(evenSlots.map((s) => s.id)).toEqual([
      "40123-1_0_08:00_even",
      "40305-1_1_10:00_all",
      "40123-1_2_08:00_even",
    ]);

    expect(filterScheduleForDay(slots, 0, "odd").map((s) => s.id)).toEqual([
      "40210-2_0_10:00_odd",
    ]);
  });

  it("handles rowspan-stacked even/odd classes on the same day without shifting columns", () => {
    const html = `
      <table>
        <tr><th>روز</th><th>8-9</th><th>9-10</th><th>10-11</th></tr>
        <tr>
          <th rowspan="2">شنبه</th>
          <td rowspan="2" onclick='ShowCourseSyllabus("1001","1")'>الگوریتم (1001), دکتر الف, (کلاس 1)</td>
          <td colspan="2" onclick='ShowCourseSyllabus("1002","1")'><font>زوج</font>آز اول (1002), مهندس ب, (آز 1)</td>
        </tr>
        <tr>
          <td colspan="2" onclick='ShowCourseSyllabus("1003","1")'><font>فرد</font>آز دوم (1003), مهندس ج, (آز 2)</td>
        </tr>
      </table>
    `;
    const snapshot = parsePooyaSchedule(html, 5000);
    expect(snapshot.slots).toHaveLength(3);
    expect(snapshot.slots[0]).toMatchObject({
      pooyaKey: "1001-1",
      dayOfWeek: 0,
      startTime: "08:00",
      endTime: "09:00",
      weekType: "all",
    });
    expect(snapshot.slots[1]).toMatchObject({
      pooyaKey: "1002-1",
      dayOfWeek: 0,
      startTime: "09:00",
      endTime: "11:00",
      weekType: "even",
    });
    expect(snapshot.slots[2]).toMatchObject({
      pooyaKey: "1003-1",
      dayOfWeek: 0,
      startTime: "09:00",
      endTime: "11:00",
      weekType: "odd",
    });
  });

  it("throws PARSE_MISMATCH when schedule table with شنبه is absent", () => {
    try {
      parsePooyaSchedule("<html><body><table><tr><th>عنوان</th></tr></table></body></html>");
      expect.unreachable("Expected PARSE_MISMATCH");
    } catch (err) {
      expect(isPortalError(err)).toBe(true);
      if (isPortalError(err)) {
        expect(err.code).toBe("PARSE_MISMATCH");
      }
    }
  });
});

describe("Pooya gradebook parser & diff engine", () => {
  it("exposes verified Pooya grade items URL", () => {
    expect(POOYA_GRADE_ITEMS_URL).toBe("https://pooya.um.ac.ir/educ/stu_portal/GradeItems.php");
  });

  it("parses grade items, normalizes digits/Arabic chars, and treats empty/dash/text grades as null", () => {
    const nowMs = 1_700_000_000_000;
    const html = loadFixture("pooya-grades.html");
    const items = parsePooyaGrades(html, nowMs);

    expect(items).toHaveLength(4);
    expect(items[0]).toMatchObject({
      courseName: "مبانی برنامه‌سازی",
      instructor: "دکتر رضایی",
      title: "تمرین اول",
      category: "تکلیف",
      maxGrade: "20",
      gradeValue: "18.5",
      updatedAt: nowMs,
    });
    expect(items[0]!.itemKey).toBe("مبانی_برنامه‌سازی_تمرین_اول_تکلیف");
    expect(items[0]!.rowHash).toMatch(/^[0-9a-f]+$/);

    expect(items[1]).toMatchObject({
      courseName: "شبکه‌های کامپیوتری",
      title: "آزمون میان‌ترم",
      maxGrade: "25",
      gradeValue: null,
    });
    expect(items[2]!.gradeValue).toBeNull();
    expect(items[3]!.gradeValue).toBeNull();
  });

  it("returns empty array for valid authenticated gradebook table with 0 data rows", () => {
    const html = `
      <table>
        <tr><th>ردیف</th><th>درس</th><th>استاد</th><th>عنوان</th><th>دسته</th><th>بارم</th><th>نمره</th></tr>
      </table>
    `;
    expect(parsePooyaGrades(html, 1000)).toEqual([]);
  });

  it("throws PARSE_MISMATCH when no gradebook table header is found", () => {
    try {
      parsePooyaGrades("<html><body><p>خطا در صفحه</p></body></html>");
      expect.unreachable("Expected PARSE_MISMATCH");
    } catch (err) {
      expect(isPortalError(err)).toBe(true);
      if (isPortalError(err)) {
        expect(err.code).toBe("PARSE_MISMATCH");
      }
    }
  });

  it("supports baseline bootstrap (initialized=false) and detects new and updated grades", () => {
    const base = parsePooyaGrades(loadFixture("pooya-grades.html"), 1000);

    // Baseline bootstrap emits zero changes
    const bootstrap = diffPooyaGrades([], base, false);
    expect(bootstrap.items).toHaveLength(4);
    expect(bootstrap.changes).toEqual([]);

    // Next poll: item[1] goes from null -> "22.5", item[0] updates "18.5" -> "19.25", item[2] stays null
    const next = base.map((item, idx) => {
      if (idx === 0) return { ...item, gradeValue: "19.25" };
      if (idx === 1) return { ...item, gradeValue: "22.5" };
      return item;
    });

    const diff = diffPooyaGrades(base, next, true);
    expect(diff.changes).toHaveLength(2);
    expect(diff.changes[0]).toEqual({
      type: "updated",
      item: next[0],
      previousGrade: "18.5",
    });
    expect(diff.changes[1]).toEqual({
      type: "new",
      item: next[1],
      previousGrade: null,
    });
  });
});

describe("Review Focus #3: HTTP 200 Maintenance Page guard", () => {
  it("throws PortalError(PARSE_MISMATCH) across term, schedule, and grade parsers", () => {
    const maintenanceHtml = loadFixture("pooya-maintenance.html");

    const calls = [
      () => parsePooyaTermInfo(maintenanceHtml),
      () => parsePooyaSchedule(maintenanceHtml),
      () => parsePooyaGrades(maintenanceHtml),
    ];

    for (const fn of calls) {
      let caught: unknown;
      try {
        fn();
      } catch (err) {
        caught = err;
      }
      expect(isPortalError(caught)).toBe(true);
      if (isPortalError(caught)) {
        expect(caught.code).toBe("PARSE_MISMATCH");
      }
    }
  });
});
