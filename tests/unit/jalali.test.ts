import { describe, expect, it } from "vitest";
import {
  diffCalendarDaysIso,
  flipParity,
  formatJalaliDate,
  formatJalaliDateTime,
  getTehranParts,
  gregorianToJalali,
  isWithinQuietHours,
  jalaliToGregorian,
  parityForDate,
  parsePersianDateTime,
  startOfIranianWeekIso,
} from "../../src/lib/jalali";

describe("Jalali <-> Gregorian conversion & leap years", () => {
  it("converts key Gregorian dates to Jalali including 1403/1404/1405/1408 boundaries", () => {
    expect(gregorianToJalali(2026, 3, 21)).toEqual({ jy: 1405, jm: 1, jd: 1 });
    expect(gregorianToJalali(2026, 3, 20)).toEqual({ jy: 1404, jm: 12, jd: 29 });
    expect(gregorianToJalali(2025, 3, 20)).toEqual({ jy: 1403, jm: 12, jd: 30 });
    expect(gregorianToJalali(2025, 3, 21)).toEqual({ jy: 1404, jm: 1, jd: 1 });
    expect(gregorianToJalali(2024, 3, 20)).toEqual({ jy: 1403, jm: 1, jd: 1 });
    expect(gregorianToJalali(2026, 12, 15)).toEqual({ jy: 1405, jm: 9, jd: 24 });
    expect(gregorianToJalali(2030, 3, 20)).toEqual({ jy: 1408, jm: 12, jd: 30 });
    expect(gregorianToJalali(2030, 3, 21)).toEqual({ jy: 1409, jm: 1, jd: 1 });
  });

  it("converts Jalali dates back to Gregorian accurately across leap and non-leap years", () => {
    expect(jalaliToGregorian(1405, 1, 1)).toEqual({ gy: 2026, gm: 3, gd: 21 });
    expect(jalaliToGregorian(1404, 12, 29)).toEqual({ gy: 2026, gm: 3, gd: 20 });
    expect(jalaliToGregorian(1403, 12, 30)).toEqual({ gy: 2025, gm: 3, gd: 20 });
    expect(jalaliToGregorian(1404, 1, 1)).toEqual({ gy: 2025, gm: 3, gd: 21 });
    expect(jalaliToGregorian(1405, 9, 24)).toEqual({ gy: 2026, gm: 12, gd: 15 });
    expect(jalaliToGregorian(1408, 12, 30)).toEqual({ gy: 2030, gm: 3, gd: 20 });
  });

  it("round-trips every day from 2023-01-01 to 2031-12-31 against Intl Persian calendar", () => {
    const icuFmt = new Intl.DateTimeFormat("en-US-u-ca-persian", {
      timeZone: "UTC",
      year: "numeric",
      month: "numeric",
      day: "numeric",
    });

    const start = Date.UTC(2023, 0, 1);
    const end = Date.UTC(2031, 11, 31);
    for (let ms = start; ms <= end; ms += 86_400_000) {
      const d = new Date(ms);
      const gy = d.getUTCFullYear();
      const gm = d.getUTCMonth() + 1;
      const gd = d.getUTCDate();

      const jalali = gregorianToJalali(gy, gm, gd);
      expect(jalaliToGregorian(jalali.jy, jalali.jm, jalali.jd)).toEqual({ gy, gm, gd });

      const parts = icuFmt.formatToParts(d);
      const jyIcu = Number(parts.find((p) => p.type === "year")?.value);
      const jmIcu = Number(parts.find((p) => p.type === "month")?.value);
      const jdIcu = Number(parts.find((p) => p.type === "day")?.value);
      expect(jalali).toEqual({ jy: jyIcu, jm: jmIcu, jd: jdIcu });
    }
  });
});

describe("Tehran wall-clock parts & Iranian week parity", () => {
  it("extracts Asia/Tehran parts with Iranian dayOfWeek (0 = Saturday .. 6 = Friday)", () => {
    // 2026-03-20T21:00:00Z is 2026-03-21 00:30:00 +03:30 (Saturday, 1405/01/01)
    const nowruzMorning = getTehranParts(new Date("2026-03-20T21:00:00.000Z"));
    expect(nowruzMorning).toEqual({
      gy: 2026,
      gm: 3,
      gd: 21,
      hour: 0,
      minute: 30,
      second: 0,
      dayOfWeek: 0,
      isoDate: "2026-03-21",
      jalali: { jy: 1405, jm: 1, jd: 1 },
      jalaliDateStr: "1405/01/01",
    });

    // Exact midnight in Tehran: 2026-12-12T20:30:00Z -> 2026-12-13 00:00:00 (Sunday)
    const midnight = getTehranParts(new Date("2026-12-12T20:30:00.000Z"));
    expect(midnight.hour).toBe(0);
    expect(midnight.minute).toBe(0);
    expect(midnight.dayOfWeek).toBe(1);
    expect(midnight.isoDate).toBe("2026-12-13");
    expect(midnight.jalaliDateStr).toBe("1405/09/22");

    // Friday in Tehran: 2026-12-18T12:00:00Z -> dayOfWeek 6
    const friday = getTehranParts(new Date("2026-12-18T12:00:00.000Z"));
    expect(friday.dayOfWeek).toBe(6);
  });

  it("computes Saturday startOfIranianWeekIso and DST-immune diffCalendarDaysIso", () => {
    // Friday 2026-03-27 in Tehran belongs to week starting Saturday 2026-03-21
    expect(startOfIranianWeekIso(new Date("2026-03-27T18:00:00.000Z"))).toBe("2026-03-21");
    // Saturday 2026-03-28 starts the next week
    expect(startOfIranianWeekIso(new Date("2026-03-27T21:00:00.000Z"))).toBe("2026-03-28");

    expect(diffCalendarDaysIso("2026-03-14", "2026-03-21")).toBe(7);
    expect(diffCalendarDaysIso("2026-03-21", "2026-03-14")).toBe(-7);
    expect(diffCalendarDaysIso("2025-03-15", "2026-03-21")).toBe(371);
  });

  it("computes parityForDate accurately across leap Esfand 29/30 -> Farvardin 1 without DST drift", () => {
    expect(flipParity("even")).toBe("odd");
    expect(flipParity("odd")).toBe("even");
    expect(parityForDate(null, new Date())).toBeNull();
    expect(parityForDate(undefined, new Date())).toBeNull();

    // Reference week starting Saturday 2025-03-15 (1403-12-25) is "even"
    const leapBoundaryRef = { parity: "even" as const, weekStartIso: "2025-03-15" };

    // 1403-12-29 (Wednesday 2025-03-19) -> same week -> even
    expect(parityForDate(leapBoundaryRef, new Date("2025-03-19T10:00:00.000Z"))).toBe("even");
    // 1403-12-30 leap day (Thursday 2025-03-20) -> same week -> even
    expect(parityForDate(leapBoundaryRef, new Date("2025-03-20T10:00:00.000Z"))).toBe("even");
    // 1404-01-01 (Friday 2025-03-21) -> still same Iranian week -> even
    expect(parityForDate(leapBoundaryRef, new Date("2025-03-21T10:00:00.000Z"))).toBe("even");
    // 1404-01-02 (Saturday 2025-03-22) -> new Iranian week -> odd
    expect(parityForDate(leapBoundaryRef, new Date("2025-03-22T10:00:00.000Z"))).toBe("odd");
    // 2 weeks after reference (Saturday 2025-03-29) -> even
    expect(parityForDate(leapBoundaryRef, new Date("2025-03-29T10:00:00.000Z"))).toBe("even");
    // 1 week prior (Saturday 2025-03-08) -> odd (handles negative diff cleanly)
    expect(parityForDate(leapBoundaryRef, new Date("2025-03-08T10:00:00.000Z"))).toBe("odd");

    // Non-leap 1404-12-29 (Friday 2026-03-20) -> 1405-01-01 (Saturday 2026-03-21) flips cleanly
    const nextYearRef = { parity: "odd" as const, weekStartIso: "2026-03-14" };
    expect(parityForDate(nextYearRef, new Date("2026-03-20T12:00:00.000Z"))).toBe("odd");
    expect(parityForDate(nextYearRef, new Date("2026-03-21T00:00:00.000Z"))).toBe("even");
  });
});

describe("Persian date/time parsing & formatting", () => {
  it("parses Moodle & Pooya Persian date/time strings into exact UTC epoch ms (UTC+03:30)", () => {
    expect(parsePersianDateTime("دوشنبه، ۲۴ آذر ۱۴۰۵، ۲۳:۵۹")).toBe(
      Date.parse("2026-12-15T20:29:00.000Z"),
    );
    expect(parsePersianDateTime("1405/09/24 14:30")).toBe(
      Date.parse("2026-12-15T11:00:00.000Z"),
    );
    expect(parsePersianDateTime("۲۴ آذر ۱۴۰۵")).toBe(
      Date.parse("2026-12-14T20:30:00.000Z"),
    );
    expect(parsePersianDateTime("1403/12/30 12:00")).toBe(
      Date.parse("2025-03-20T08:30:00.000Z"),
    );
    expect(parsePersianDateTime("۳ اردی‌بهشت ۱۴۰۵ ساعت ۰۸:۰۵:۳۰")).toBe(
      Date.parse("2026-04-23T04:35:30.000Z"),
    );
    expect(parsePersianDateTime("1405-1-1 9:15 ب.ظ")).toBe(
      Date.parse("2026-03-21T17:45:00.000Z"),
    );
    expect(parsePersianDateTime("1405/09/24 (14:30)")).toBe(
      Date.parse("2026-12-15T11:00:00.000Z"),
    );
  });

  it("returns null for invalid or non-existent Persian date/time strings", () => {
    expect(parsePersianDateTime("")).toBeNull();
    expect(parsePersianDateTime("نامشخص")).toBeNull();
    expect(parsePersianDateTime("1405/13/01 10:00")).toBeNull();
    expect(parsePersianDateTime("1405/12/30 10:00")).toBeNull(); // 1405 is not leap
    expect(parsePersianDateTime("1405/01/01 25:00")).toBeNull();
  });

  it("formats Jalali date and date-time in Persian with Tehran timezone", () => {
    const monAzar23 = new Date("2026-12-14T10:00:00.000Z");
    expect(formatJalaliDate(monAzar23, true)).toBe("دوشنبه ۲۳ آذر ۱۴۰۵");
    expect(formatJalaliDate(monAzar23, false)).toBe("۲۳ آذر ۱۴۰۵");
    expect(formatJalaliDate(monAzar23)).toBe("۲۳ آذر ۱۴۰۵");

    const epochMs = Date.parse("2026-12-15T20:29:00.000Z");
    expect(formatJalaliDateTime(epochMs)).toBe("۲۴ آذر ۱۴۰۵، ۲۳:۵۹");

    const morningMs = Date.parse("2026-03-21T03:35:00.000Z"); // 07:05 Tehran
    expect(formatJalaliDateTime(morningMs)).toBe("۱ فروردین ۱۴۰۵، ۰۷:۰۵");
  });
});

describe("isWithinQuietHours", () => {
  const partsAt = (hour: number, minute: number) => ({
    gy: 2026,
    gm: 12,
    gd: 14,
    hour,
    minute,
    second: 0,
    dayOfWeek: 2,
    isoDate: "2026-12-14",
    jalali: { jy: 1405, jm: 9, jd: 23 },
    jalaliDateStr: "1405/09/23",
  });

  it("handles same-day quiet ranges like 00:30 to 07:00 and 13:00 to 15:00", () => {
    expect(isWithinQuietHours(partsAt(0, 29), "00:30", "07:00")).toBe(false);
    expect(isWithinQuietHours(partsAt(0, 30), "00:30", "07:00")).toBe(true);
    expect(isWithinQuietHours(partsAt(3, 15), "00:30", "07:00")).toBe(true);
    expect(isWithinQuietHours(partsAt(6, 59), "00:30", "07:00")).toBe(true);
    expect(isWithinQuietHours(partsAt(7, 0), "00:30", "07:00")).toBe(false);

    expect(isWithinQuietHours(partsAt(12, 59), "13:00", "15:00")).toBe(false);
    expect(isWithinQuietHours(partsAt(13, 0), "13:00", "15:00")).toBe(true);
    expect(isWithinQuietHours(partsAt(15, 0), "13:00", "15:00")).toBe(false);
  });

  it("handles overnight quiet ranges like 23:00 to 07:00 and null boundaries", () => {
    expect(isWithinQuietHours(partsAt(22, 59), "23:00", "07:00")).toBe(false);
    expect(isWithinQuietHours(partsAt(23, 0), "23:00", "07:00")).toBe(true);
    expect(isWithinQuietHours(partsAt(0, 0), "23:00", "07:00")).toBe(true);
    expect(isWithinQuietHours(partsAt(6, 59), "23:00", "07:00")).toBe(true);
    expect(isWithinQuietHours(partsAt(7, 0), "23:00", "07:00")).toBe(false);

    expect(isWithinQuietHours(partsAt(2, 0), null, "07:00")).toBe(false);
    expect(isWithinQuietHours(partsAt(2, 0), "00:30", null)).toBe(false);
  });
});
