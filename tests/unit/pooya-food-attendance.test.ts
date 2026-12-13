import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { isPortalError } from "../../src/portal/errors";
import {
  DEFAULT_POOYA_ATTENDANCE_URL,
  diffPooyaAttendance,
  parsePooyaAttendance,
} from "../../src/portal/pooya/attendance";
import {
  DEFAULT_POOYA_FOOD_MENU_URL,
  DEFAULT_POOYA_FOOD_RESERVE_URL,
  detectNextWeekMenuOpened,
  findUnreservedNextWeekDays,
  isLunchMeal,
  isYasSelf,
  normalizeJalaliDateKey,
  parsePooyaFoodMenu,
  parsePooyaFoodReservations,
  TARGET_MEAL_TYPE,
  TARGET_SELF_NAME,
} from "../../src/portal/pooya/food";

function loadFixture(name: string): string {
  return readFileSync(resolve(process.cwd(), "tests/fixtures", name), "utf8");
}

function expectParseMismatch(fn: () => unknown): void {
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

describe("Pooya dining (Yas Self lunch) helpers and parsers", () => {
  it("exposes expected default URLs and target constants", () => {
    expect(DEFAULT_POOYA_FOOD_MENU_URL).toBe(
      "https://pooya.um.ac.ir/nutrition/reserve/MealProgramPage.php",
    );
    expect(DEFAULT_POOYA_FOOD_RESERVE_URL).toBe(
      "https://pooya.um.ac.ir/nutrition/report/ViewReserves.php",
    );
    expect(TARGET_SELF_NAME).toBe("سلف یاس");
    expect(TARGET_MEAL_TYPE).toBe("ناهار");
  });

  it("normalizes Yas Self, lunch meal variants, and Jalali date keys", () => {
    expect(isYasSelf("سلف ياس")).toBe(true);
    expect(isYasSelf("سلف یاس (دانشکده مهندسی)")).toBe(true);
    expect(isYasSelf("سلف فجر")).toBe(false);
    expect(isYasSelf(null)).toBe(false);
    expect(isYasSelf(undefined)).toBe(false);

    expect(isLunchMeal("ناهار")).toBe(true);
    expect(isLunchMeal("نهار")).toBe(true);
    expect(isLunchMeal("Lunch")).toBe(true);
    expect(isLunchMeal("صبحانه")).toBe(false);
    expect(isLunchMeal("شام")).toBe(false);
    expect(isLunchMeal(null)).toBe(false);

    expect(normalizeJalaliDateKey("۱۴۰۵/۹/۲۴")).toBe("1405/09/24");
    expect(normalizeJalaliDateKey("1405-10-1")).toBe("1405/10/01");
    expect(normalizeJalaliDateKey("۲۴/۹/۱۴۰۵")).toBe("1405/09/24");
    expect(normalizeJalaliDateKey("invalid")).toBeNull();
  });

  it("strictly filters food menu HTML to Yas Self lunch and merges options per day deterministically", () => {
    const nowMs = 1_700_000_000_000;
    const html = loadFixture("pooya-food-menu.html");
    const menu = parsePooyaFoodMenu(html, nowMs);

    expect(menu.map((d) => d.jalaliDate)).toEqual([
      "1405/09/24",
      "1405/09/25",
      "1405/10/01",
      "1405/10/03",
    ]);

    expect(menu[0]).toEqual({
      jalaliDate: "1405/09/24",
      dayName: "شنبه",
      selfName: "سلف یاس",
      mealType: "ناهار",
      items: [
        {
          name: "قورمه‌سبزی با برنج",
          price: "150000",
          mealType: "ناهار",
          selfName: "سلف یاس",
          extra: null,
        },
        {
          name: "چلوکباب کوبیده",
          price: "200000",
          mealType: "ناهار",
          selfName: "سلف یاس",
          extra: null,
        },
      ],
      updatedAt: nowMs,
    });

    expect(menu[1]).toMatchObject({
      jalaliDate: "1405/09/25",
      dayName: "یکشنبه",
      selfName: "سلف یاس",
      mealType: "ناهار",
    });
    expect(menu[1]!.items.map((i) => i.name)).toEqual(["خورشت قیمه"]);
  });

  it("treats food menu table with no self column as valid for Yas Self", () => {
    const html = `
      <table>
        <tr><th>تاریخ</th><th>روز</th><th>وعده</th><th>غذا</th><th>قیمت</th></tr>
        <tr><td>۱۴۰۵/۹/۲۴</td><td>شنبه</td><td>صبحانه</td><td>تخم‌مرغ</td><td>۵۰۰۰۰</td></tr>
        <tr><td>۱۴۰۵/۹/۲۴</td><td>شنبه</td><td>ناهار</td><td>زرشک‌پلو</td><td>۱۸۰۰۰۰</td></tr>
      </table>
    `;
    const menu = parsePooyaFoodMenu(html, 5000);
    expect(menu).toHaveLength(1);
    expect(menu[0]).toMatchObject({
      jalaliDate: "1405/09/24",
      selfName: "سلف یاس",
      mealType: "ناهار",
      updatedAt: 5000,
    });
    expect(menu[0]!.items[0]!.name).toBe("زرشک‌پلو");
  });

  it("accepts plain lunch dish names and rejects breakfast/dinner rows when food menu HTML has no meal (وعده) column", () => {
    const html = `
      <table>
        <tr><th>تاریخ</th><th>روز</th><th>سلف</th><th>غذا</th><th>قیمت</th></tr>
        <tr><td>۱۴۰۵/۹/۲۴</td><td>شنبه</td><td>سلف یاس</td><td>قورمه‌سبزی</td><td>۱۵۰۰۰۰</td></tr>
        <tr><td>۱۴۰۵/۹/۲۴</td><td>شنبه</td><td>سلف یاس</td><td>صبحانه پنیر و گردو</td><td>۵۰۰۰۰</td></tr>
        <tr><td>۱۴۰۵/۹/۲۴</td><td>شنبه</td><td>سلف یاس</td><td>شام عدسی</td><td>۹۰۰۰۰</td></tr>
        <tr><td>۱۴۰۵/۹/۲۴</td><td>شنبه</td><td>سلف یاس</td><td>Breakfast Omelet</td><td>۵۰۰۰۰</td></tr>
        <tr><td>۱۴۰۵/۹/۲۴</td><td>شنبه</td><td>سلف یاس</td><td>Dinner Soup</td><td>۸۰۰۰۰</td></tr>
      </table>
    `;
    const menu = parsePooyaFoodMenu(html, 7000);
    expect(menu).toHaveLength(1);
    expect(menu[0]).toMatchObject({
      jalaliDate: "1405/09/24",
      selfName: "سلف یاس",
      mealType: "ناهار",
      updatedAt: 7000,
    });
    expect(menu[0]!.items.map((i) => i.name)).toEqual(["قورمه‌سبزی"]);
  });

  it("supports JSON payloads for food menu and reservations", () => {
    const menuJson = JSON.stringify({
      items: [
        {
          date: "۱۴۰۵/۱۰/۱",
          dayName: "شنبه",
          mealType: "ناهار",
          selfName: "سلف ياس",
          foodName: "جوجه کباب",
          price: "۱۹۰۰۰۰",
        },
        {
          date: "۱۴۰۵/۱۰/۱",
          dayName: "شنبه",
          mealType: "ناهار",
          selfName: "سلف فجر",
          foodName: "ماکارونی",
          price: "۱۲۰۰۰۰",
        },
        {
          date: "۱۴۰۵/۱۰/۱",
          dayName: "شنبه",
          mealType: "شام",
          selfName: "سلف یاس",
          foodName: "عدسی",
          price: "۹۰۰۰۰",
        },
      ],
    });
    const menu = parsePooyaFoodMenu(menuJson, 2000);
    expect(menu).toHaveLength(1);
    expect(menu[0]!.items.map((i) => i.name)).toEqual(["جوجه کباب"]);

    const resJson = JSON.stringify([
      {
        jalaliDate: "۱۴۰۵/۱۰/۱",
        meal: "ناهار",
        self: "سلف ياس",
        food: "جوجه کباب",
        status: "رزرو شده",
      },
      {
        jalaliDate: "۱۴۰۵/۱۰/۲",
        meal: "ناهار",
        self: "سلف یاس",
        food: "قیمه",
        status: "لغو شده",
      },
    ]);
    const reservations = parsePooyaFoodReservations(resJson, 3000);
    expect(reservations).toEqual([
      {
        jalaliDate: "1405/10/01",
        selfName: "سلف یاس",
        mealType: "ناهار",
        foodName: "جوجه کباب",
        status: "رزرو شده",
        updatedAt: 3000,
      },
    ]);
  });

  it("strictly filters reservations to active Yas Self lunch and excludes cancelled/deleted rows", () => {
    const nowMs = 9_000;
    const html = loadFixture("pooya-food-reservations.html");
    const reservations = parsePooyaFoodReservations(html, nowMs);

    expect(reservations).toEqual([
      {
        jalaliDate: "1405/09/24",
        selfName: "سلف یاس",
        mealType: "ناهار",
        foodName: "چلوکباب کوبیده",
        status: "رزرو شده",
        updatedAt: nowMs,
      },
      {
        jalaliDate: "1405/10/01",
        selfName: "سلف یاس",
        mealType: "ناهار",
        foodName: "جوجه کباب",
        status: "تایید شده",
        updatedAt: nowMs,
      },
    ]);
  });

  it("detects when next week menu is open and finds unreserved next week days", () => {
    const menu = parsePooyaFoodMenu(loadFixture("pooya-food-menu.html"), 1000);
    const reservations = parsePooyaFoodReservations(
      loadFixture("pooya-food-reservations.html"),
      1000,
    );

    const opened = detectNextWeekMenuOpened(menu, "۱۴۰۵/۱۰/۱", "1405/10/07");
    expect(opened.map((d) => d.jalaliDate)).toEqual(["1405/10/01", "1405/10/03"]);

    const closed = detectNextWeekMenuOpened(menu, "1405/10/08", "1405/10/14");
    expect(closed).toEqual([]);

    const unreserved = findUnreservedNextWeekDays(
      menu,
      reservations,
      "1405/10/01",
      "1405/10/07",
    );
    expect(unreserved.map((d) => d.jalaliDate)).toEqual(["1405/10/03"]);
  });

  it("enforces PARSE_MISMATCH sanity guards and accepts valid empty reservation table", () => {
    const maintenanceHtml = loadFixture("pooya-maintenance.html");
    expectParseMismatch(() => parsePooyaFoodMenu(maintenanceHtml));
    expectParseMismatch(() => parsePooyaFoodReservations(maintenanceHtml));
    expectParseMismatch(() => parsePooyaFoodMenu("<html><body><p>برنامه ای نیست</p></body></html>"));
    expectParseMismatch(() =>
      parsePooyaFoodReservations("<html><body><table><tr><th>عنوان</th></tr></table></body></html>"),
    );
    expectParseMismatch(() => parsePooyaFoodMenu('{"error":"unexpected"}'));
    expectParseMismatch(() => parsePooyaFoodReservations("{bad-json"));

    const emptyReservationsTable = `
      <table>
        <tr><th>تاریخ</th><th>وعده</th><th>سلف</th><th>غذا</th><th>وضعیت</th></tr>
      </table>
    `;
    expect(parsePooyaFoodReservations(emptyReservationsTable, 1000)).toEqual([]);
  });

  it("excludes empty, dash, and holiday status cells in HTML and explicit empty/null status in JSON", () => {
    const html = `
      <table>
        <tr><th>تاریخ</th><th>وعده</th><th>سلف</th><th>غذا</th><th>وضعیت</th></tr>
        <tr><td>۱۴۰۵/۱۰/۱</td><td>ناهار</td><td>سلف یاس</td><td>جوجه کباب</td><td>رزرو شده</td></tr>
        <tr><td>۱۴۰۵/۱۰/۲</td><td>ناهار</td><td>سلف یاس</td><td>قیمه</td><td>-</td></tr>
        <tr><td>۱۴۰۵/۱۰/۳</td><td>ناهار</td><td>سلف یاس</td><td>فسنجان</td><td></td></tr>
        <tr><td>۱۴۰۵/۱۰/۴</td><td>ناهار</td><td>سلف یاس</td><td>کباب</td><td>تعطیل</td></tr>
        <tr><td>۱۴۰۵/۱۰/۵</td><td>ناهار</td><td>سلف یاس</td><td>عدس‌پلو</td><td>ندارد</td></tr>
      </table>
    `;
    const htmlReservations = parsePooyaFoodReservations(html, 5000);
    expect(htmlReservations.map((r) => r.jalaliDate)).toEqual(["1405/10/01"]);

    const menu = parsePooyaFoodMenu(loadFixture("pooya-food-menu.html"), 5000);
    const unreserved = findUnreservedNextWeekDays(
      menu,
      htmlReservations,
      "1405/10/01",
      "1405/10/07",
    );
    expect(unreserved.map((d) => d.jalaliDate)).toEqual(["1405/10/03"]);

    const json = JSON.stringify([
      {
        jalaliDate: "۱۴۰۵/۱۰/۱",
        meal: "ناهار",
        self: "سلف یاس",
        food: "جوجه کباب",
        status: "رزرو شده",
      },
      {
        jalaliDate: "۱۴۰۵/۱۰/۲",
        meal: "ناهار",
        self: "سلف یاس",
        food: "قیمه",
        status: "",
      },
      {
        jalaliDate: "۱۴۰۵/۱۰/۳",
        meal: "ناهار",
        self: "سلف یاس",
        food: "فسنجان",
        status: null,
      },
      {
        jalaliDate: "۱۴۰۵/۱۰/۴",
        meal: "ناهار",
        self: "سلف یاس",
        food: "زرشک‌پلو",
        status: "-",
      },
      {
        jalaliDate: "۱۴۰۵/۱۰/۵",
        meal: "ناهار",
        self: "سلف یاس",
        food: "ماکارونی",
        status: "تعطیل",
      },
    ]);
    const jsonReservations = parsePooyaFoodReservations(json, 6000);
    expect(jsonReservations.map((r) => r.jalaliDate)).toEqual(["1405/10/01"]);
    expect(
      findUnreservedNextWeekDays(menu, jsonReservations, "1405/10/01", "1405/10/07").map(
        (d) => d.jalaliDate,
      ),
    ).toEqual(["1405/10/03"]);
  });
});

describe("Pooya attendance parser & diff engine", () => {
  it("exposes expected default attendance URL", () => {
    expect(DEFAULT_POOYA_ATTENDANCE_URL).toBe(
      "https://pooya.um.ac.ir/educ/stu_portal/AbsReport.php",
    );
  });

  it("parses attendance HTML table, normalizes digits, parses session details, and computes rowHash", () => {
    const nowMs = 1_700_000_000_000;
    const html = loadFixture("pooya-attendance.html");
    const records = parsePooyaAttendance(html, nowMs);

    expect(records).toHaveLength(3);

    expect(records[0]).toMatchObject({
      courseCode: "40123-1",
      courseName: "مبانی برنامه‌سازی",
      totalSessions: 16,
      absencesCount: 2,
      updatedAt: nowMs,
    });
    expect(records[0]!.details).toEqual([
      { date: "1405/09/10", status: "غایب", note: null },
      { date: "1405/09/17", status: "غیبت غیرموجه", note: null },
    ]);
    expect(records[0]!.rowHash).toMatch(/^[0-9a-f]{16}$/);

    expect(records[1]).toMatchObject({
      courseCode: "40305-1",
      courseName: "شبکه‌های کامپیوتری",
      totalSessions: 14,
      absencesCount: 1,
    });
    expect(records[1]!.details).toEqual([
      { date: "1405/09/12", status: "غیبت موجه", note: null },
      { date: "1405/09/19", status: "حاضر", note: null },
    ]);

    expect(records[2]).toMatchObject({
      courseCode: "40210-2",
      courseName: "ریاضی عمومی 1",
      totalSessions: 20,
      absencesCount: 0,
      details: [],
    });
  });

  it("supports attendance JSON payloads and valid empty header-only tables", () => {
    const json = JSON.stringify({
      courses: [
        {
          courseCode: "۴۰۱۲۳-۱",
          courseName: "مبانی برنامه‌سازي",
          totalSessions: "۱۶",
          absencesCount: "۱",
          details: [{ date: "۱۴۰۵/۹/۱۰", status: "غایب" }],
        },
      ],
    });
    const parsed = parsePooyaAttendance(json, 4000);
    expect(parsed).toHaveLength(1);
    expect(parsed[0]).toMatchObject({
      courseCode: "40123-1",
      courseName: "مبانی برنامه‌سازی",
      totalSessions: 16,
      absencesCount: 1,
      details: [{ date: "1405/09/10", status: "غایب", note: null }],
      updatedAt: 4000,
    });

    const emptyTable = `
      <table>
        <tr><th>کد درس</th><th>نام درس</th><th>تعداد جلسات</th><th>تعداد غیبت</th></tr>
      </table>
    `;
    expect(parsePooyaAttendance(emptyTable, 1000)).toEqual([]);
  });

  it("suppresses alerts during baseline bootstrap (initialized=false) and alerts on new absences or new absent dates", () => {
    const base = parsePooyaAttendance(loadFixture("pooya-attendance.html"), 1000);

    // Baseline bootstrap: zero spam
    const bootstrap = diffPooyaAttendance([], base, false, 3);
    expect(bootstrap.records).toEqual(base);
    expect(bootstrap.alerts).toEqual([]);

    // Next poll:
    // - Course 0 (40123-1): absences 2 -> 3 (exceededLimit=true, nearLimit=true), new date 1405/09/24
    // - Course 1 (40305-1): absences stays 1 -> 1, but new absent date 1405/09/26 appears in details
    // - Course 2 (40210-2): unchanged 0 -> 0
    const next = base.map((rec) => {
      if (rec.courseCode === "40123-1") {
        return {
          ...rec,
          absencesCount: 3,
          details: [
            ...rec.details,
            { date: "1405/09/24", status: "غایب", note: null },
          ],
        };
      }
      if (rec.courseCode === "40305-1") {
        return {
          ...rec,
          details: [
            ...rec.details,
            { date: "1405/09/26", status: "غیبت موجه", note: null },
          ],
        };
      }
      return rec;
    });

    const diff = diffPooyaAttendance(base, next, true, 3);
    expect(diff.alerts).toEqual([
      {
        courseCode: "40123-1",
        courseName: "مبانی برنامه‌سازی",
        previousAbsences: 2,
        currentAbsences: 3,
        addedAbsences: 1,
        newAbsentDates: ["1405/09/24"],
        totalSessions: 16,
        warningThreshold: 3,
        nearLimit: true,
        exceededLimit: true,
      },
      {
        courseCode: "40305-1",
        courseName: "شبکه‌های کامپیوتری",
        previousAbsences: 1,
        currentAbsences: 1,
        addedAbsences: 0,
        newAbsentDates: ["1405/09/26"],
        totalSessions: 14,
        warningThreshold: 3,
        nearLimit: false,
        exceededLimit: false,
      },
    ]);

    // Near limit check (warningThreshold=3 -> currentAbsences=2 sets nearLimit=true, exceededLimit=false)
    const course2Only = [
      {
        ...base[2]!,
        absencesCount: 2,
        details: [
          { date: "1405/09/20", status: "غایب", note: null },
          { date: "1405/09/27", status: "غایب", note: null },
        ],
      },
    ];
    const nearDiff = diffPooyaAttendance([base[2]!], course2Only, true, 3);
    expect(nearDiff.alerts[0]).toMatchObject({
      courseCode: "40210-2",
      previousAbsences: 0,
      currentAbsences: 2,
      addedAbsences: 2,
      nearLimit: true,
      exceededLimit: false,
    });
  });

  it("throws PARSE_MISMATCH on maintenance pages or missing attendance table/JSON", () => {
    expectParseMismatch(() => parsePooyaAttendance(loadFixture("pooya-maintenance.html")));
    expectParseMismatch(() =>
      parsePooyaAttendance("<html><body><div>صفحه اصلی</div></body></html>"),
    );
    expectParseMismatch(() => parsePooyaAttendance('{"status":"ok"}'));
  });
});
