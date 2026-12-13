import type { Parity, ParityRef } from "../types/domain";
import { normalizeFa, toEnglishDigits } from "./text";

export interface JalaliDate {
  jy: number;
  jm: number;
  jd: number;
}

export interface TehranDateParts {
  gy: number;
  gm: number;
  gd: number;
  hour: number;
  minute: number;
  second: number;
  /** Iranian weekday: 0 = Saturday, 1 = Sunday, ..., 6 = Friday. */
  dayOfWeek: number;
  isoDate: string;
  jalali: JalaliDate;
  jalaliDateStr: string;
}

const TEHRAN_UTC_OFFSET_MS = (3 * 60 + 30) * 60 * 1000;
const MS_PER_DAY = 86_400_000;

const PERSIAN_WEEKDAYS = [
  "شنبه",
  "یکشنبه",
  "دوشنبه",
  "سه‌شنبه",
  "چهارشنبه",
  "پنجشنبه",
  "جمعه",
] as const;

const PERSIAN_MONTHS = [
  "فروردین",
  "اردیبهشت",
  "خرداد",
  "تیر",
  "مرداد",
  "شهریور",
  "مهر",
  "آبان",
  "آذر",
  "دی",
  "بهمن",
  "اسفند",
] as const;

const PERSIAN_MONTH_MAP: Readonly<Record<string, number>> = {
  فروردین: 1,
  اردیبهشت: 2,
  خرداد: 3,
  تیر: 4,
  مرداد: 5,
  امرداد: 5,
  شهریور: 6,
  مهر: 7,
  آبان: 8,
  آذر: 9,
  دی: 10,
  بهمن: 11,
  اسفند: 12,
};

// Borkowski break points for exact Iranian Solar Hijri leap calculation (-61..3177).
const JALALI_BREAKS = [
  -61, 9, 38, 199, 426, 686, 756, 818, 1111, 1181, 1210, 1635, 2060, 2097, 2192, 2262, 2324, 2394,
  2456, 3178,
] as const;

const TEHRAN_FORMATTER = new Intl.DateTimeFormat("en-US", {
  timeZone: "Asia/Tehran",
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
  hour: "2-digit",
  minute: "2-digit",
  second: "2-digit",
  hourCycle: "h23",
});

function div(a: number, b: number): number {
  return Math.trunc(a / b);
}

function mod(a: number, b: number): number {
  return a - Math.trunc(a / b) * b;
}

export function toPersianDigits(value: number | string): string {
  return String(value).replace(/\d/g, (d) => String.fromCharCode(0x06f0 + Number(d)));
}

function pad2(n: number): string {
  return String(n).padStart(2, "0");
}

function pad4(n: number): string {
  return String(n).padStart(4, "0");
}

function jalCal(jy: number): { leap: number; gy: number; march: number } {
  const minYear = JALALI_BREAKS[0];
  const maxYear = JALALI_BREAKS[JALALI_BREAKS.length - 1];
  if (jy < minYear || jy >= maxYear) {
    throw new RangeError(`Jalali year out of supported range (${minYear}..${maxYear - 1}): ${jy}`);
  }

  const gy = jy + 621;
  let leapJ = -14;
  let jp: number = JALALI_BREAKS[0];
  let jump = 0;

  for (let i = 1; i < JALALI_BREAKS.length; i++) {
    const jm = JALALI_BREAKS[i]!;
    jump = jm - jp;
    if (jy < jm) break;
    leapJ += div(jump, 33) * 8 + div(mod(jump, 33), 4);
    jp = jm;
  }

  let n = jy - jp;
  leapJ += div(n, 33) * 8 + div(mod(n, 33) + 3, 4);
  if (mod(jump, 33) === 4 && jump - n === 4) {
    leapJ += 1;
  }

  const leapG = div(gy, 4) - div((div(gy, 100) + 1) * 3, 4) - 150;
  const march = 20 + leapJ - leapG;

  if (jump - n < 6) {
    n = n - jump + div(jump + 4, 33) * 33;
  }
  let leap = mod(mod(n + 1, 33) - 1, 4);
  if (leap === -1) {
    leap = 4;
  }

  return { leap, gy, march };
}

function isJalaliLeapYear(jy: number): boolean {
  return jalCal(jy).leap === 0;
}

function jalaliMonthLength(jy: number, jm: number): number {
  if (jm <= 6) return 31;
  if (jm <= 11) return 30;
  return isJalaliLeapYear(jy) ? 30 : 29;
}

function g2d(gy: number, gm: number, gd: number): number {
  let d =
    div((gy + div(gm - 8, 6) + 100100) * 1461, 4) +
    div(153 * mod(gm + 9, 12) + 2, 5) +
    gd -
    34840408;
  d = d - div(div(gy + 100100 + div(gm - 8, 6), 100) * 3, 4) + 752;
  return d;
}

function d2g(jdn: number): { gy: number; gm: number; gd: number } {
  let j = 4 * jdn + 139361631;
  j += div(div(4 * jdn + 183187720, 146097) * 3, 4) * 4 - 3908;
  const i = div(mod(j, 1461), 4) * 5 + 308;
  const gd = div(mod(i, 153), 5) + 1;
  const gm = mod(div(i, 153), 12) + 1;
  const gy = div(j, 1461) - 100100 + div(8 - gm, 6);
  return { gy, gm, gd };
}

function j2d(jy: number, jm: number, jd: number): number {
  const { gy, march } = jalCal(jy);
  return g2d(gy, 3, march) + (jm - 1) * 31 - div(jm, 7) * (jm - 7) + jd - 1;
}

function d2j(jdn: number): JalaliDate {
  const gy = d2g(jdn).gy;
  let jy = gy - 621;
  const r = jalCal(jy);
  const jdn1f = g2d(gy, 3, r.march);
  let k = jdn - jdn1f;

  if (k >= 0) {
    if (k <= 185) {
      const jm = 1 + div(k, 31);
      const jd = mod(k, 31) + 1;
      return { jy, jm, jd };
    }
    k -= 186;
  } else {
    jy -= 1;
    k += 179;
    if (r.leap === 1) k += 1;
  }

  const jm = 7 + div(k, 30);
  const jd = mod(k, 30) + 1;
  return { jy, jm, jd };
}

/** Converts a Gregorian calendar date to Jalali (Iranian Solar Hijri). */
export function gregorianToJalali(gy: number, gm: number, gd: number): JalaliDate {
  return d2j(g2d(gy, gm, gd));
}

/** Converts a Jalali (Iranian Solar Hijri) date to Gregorian. */
export function jalaliToGregorian(
  jy: number,
  jm: number,
  jd: number,
): { gy: number; gm: number; gd: number } {
  return d2g(j2d(jy, jm, jd));
}

/** Extracts Asia/Tehran wall-clock parts and Iranian week metadata for an instant. */
export function getTehranParts(date: Date = new Date()): TehranDateParts {
  const parts = TEHRAN_FORMATTER.formatToParts(date);
  const lookup: Record<string, number> = {};
  for (const part of parts) {
    if (part.type !== "literal") {
      lookup[part.type] = Number.parseInt(part.value, 10);
    }
  }

  const gy = lookup.year!;
  const gm = lookup.month!;
  const gd = lookup.day!;
  const hour = lookup.hour! % 24;
  const minute = lookup.minute!;
  const second = lookup.second!;

  const utcDay = new Date(Date.UTC(gy, gm - 1, gd)).getUTCDay();
  const dayOfWeek = (utcDay + 1) % 7;
  const isoDate = `${pad4(gy)}-${pad2(gm)}-${pad2(gd)}`;
  const jalali = gregorianToJalali(gy, gm, gd);
  const jalaliDateStr = `${pad4(jalali.jy)}/${pad2(jalali.jm)}/${pad2(jalali.jd)}`;

  return {
    gy,
    gm,
    gd,
    hour,
    minute,
    second,
    dayOfWeek,
    isoDate,
    jalali,
    jalaliDateStr,
  };
}

/** Returns "YYYY-MM-DD" of the Saturday starting the Tehran Iranian calendar week containing date. */
export function startOfIranianWeekIso(date: Date = new Date()): string {
  const parts = getTehranParts(date);
  const sat = new Date(Date.UTC(parts.gy, parts.gm - 1, parts.gd - parts.dayOfWeek));
  return `${pad4(sat.getUTCFullYear())}-${pad2(sat.getUTCMonth() + 1)}-${pad2(sat.getUTCDate())}`;
}

function parseIsoUtcMs(iso: string): number {
  const match = iso.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!match) {
    throw new RangeError(`Invalid ISO date string: ${iso}`);
  }
  const y = Number(match[1]);
  const m = Number(match[2]);
  const d = Number(match[3]);
  const ms = Date.UTC(y, m - 1, d);
  const check = new Date(ms);
  if (
    check.getUTCFullYear() !== y ||
    check.getUTCMonth() !== m - 1 ||
    check.getUTCDate() !== d
  ) {
    throw new RangeError(`Invalid calendar ISO date: ${iso}`);
  }
  return ms;
}

/** Computes DST-immune calendar-day difference (isoB - isoA) using Date.UTC. */
export function diffCalendarDaysIso(isoA: string, isoB: string): number {
  return Math.round((parseIsoUtcMs(isoB) - parseIsoUtcMs(isoA)) / MS_PER_DAY);
}

/** Flips Iranian academic week parity between "even" and "odd". */
export function flipParity(p: Parity): Parity {
  return p === "even" ? "odd" : "even";
}

/**
 * Resolves week parity ("even" | "odd") for the Tehran week containing date
 * relative to an anchored Saturday ParityRef, immune to DST and year rollover.
 */
export function parityForDate(
  ref: ParityRef | null | undefined,
  date: Date = new Date(),
): Parity | null {
  if (!ref || !ref.weekStartIso) {
    return null;
  }
  const days = diffCalendarDaysIso(ref.weekStartIso, startOfIranianWeekIso(date));
  const weeks = Math.round(days / 7);
  return weeks % 2 === 0 ? ref.parity : flipParity(ref.parity);
}

/**
 * Parses Jalali/Persian Moodle and Pooya date/time strings into UTC epoch ms,
 * interpreting wall-clock time as Asia/Tehran (fixed UTC+03:30 since 2023).
 */
export function parsePersianDateTime(raw: string): number | null {
  if (!raw || !raw.trim()) {
    return null;
  }

  let normalized = normalizeFa(toEnglishDigits(raw));

  let hour = 0;
  let minute = 0;
  let second = 0;

  const timeRegex =
    /(?:^|[\s،,\-T(\[])(?:ساعت\s*)?(\d{1,2}):(\d{2})(?::(\d{2}))?(?:\s*(ق\.?\s*ظ\.?|ب\.?\s*ظ\.?|am|pm))?(?=$|[\s،,.\-\])؛;])/i;
  const timeMatch = normalized.match(timeRegex);
  if (timeMatch) {
    hour = Number.parseInt(timeMatch[1]!, 10);
    minute = Number.parseInt(timeMatch[2]!, 10);
    second = timeMatch[3] ? Number.parseInt(timeMatch[3], 10) : 0;
    const meridiem = timeMatch[4]?.replace(/[\s.]+/g, "").toLowerCase();

    if (meridiem) {
      if (hour < 1 || hour > 12) return null;
      if ((meridiem === "بظ" || meridiem === "pm") && hour < 12) {
        hour += 12;
      } else if ((meridiem === "قظ" || meridiem === "am") && hour === 12) {
        hour = 0;
      }
    }

    if (hour < 0 || hour > 23 || minute < 0 || minute > 59 || second < 0 || second > 59) {
      return null;
    }

    normalized = normalized.replace(timeMatch[0], " ");
  }

  let jy: number | null = null;
  let jm: number | null = null;
  let jd: number | null = null;

  const ymdMatch = normalized.match(/\b(1[34]\d{2})\s*[\/\-]\s*(\d{1,2})\s*[\/\-]\s*(\d{1,2})\b/);
  if (ymdMatch) {
    jy = Number.parseInt(ymdMatch[1]!, 10);
    jm = Number.parseInt(ymdMatch[2]!, 10);
    jd = Number.parseInt(ymdMatch[3]!, 10);
  } else {
    const namedMonthMatch = normalized.match(
      /\b(\d{1,2})\s+(فروردین|اردی[\s\u200C]?بهشت|خرداد|تیر|ا?مرداد|شهریور|مهر|آبان|آذر|دی|بهمن|اسفند)\s+(1[34]\d{2})\b/,
    );
    if (namedMonthMatch) {
      jd = Number.parseInt(namedMonthMatch[1]!, 10);
      const monthToken = namedMonthMatch[2]!.replace(/[\s\u200C]/g, "");
      jm = PERSIAN_MONTH_MAP[monthToken] ?? null;
      jy = Number.parseInt(namedMonthMatch[3]!, 10);
    } else {
      const dmyMatch = normalized.match(
        /\b(\d{1,2})\s*[\/\-]\s*(\d{1,2})\s*[\/\-]\s*(1[34]\d{2})\b/,
      );
      if (dmyMatch) {
        jd = Number.parseInt(dmyMatch[1]!, 10);
        jm = Number.parseInt(dmyMatch[2]!, 10);
        jy = Number.parseInt(dmyMatch[3]!, 10);
      }
    }
  }

  if (jy === null || jm === null || jd === null) {
    return null;
  }
  if (jm < 1 || jm > 12 || jd < 1 || jd > jalaliMonthLength(jy, jm)) {
    return null;
  }

  const { gy, gm, gd } = jalaliToGregorian(jy, jm, jd);
  return Date.UTC(gy, gm - 1, gd, hour, minute, second) - TEHRAN_UTC_OFFSET_MS;
}

function formatJalaliDateFromParts(parts: TehranDateParts, includeWeekday: boolean): string {
  const day = toPersianDigits(parts.jalali.jd);
  const month = PERSIAN_MONTHS[parts.jalali.jm - 1]!;
  const year = toPersianDigits(parts.jalali.jy);
  if (includeWeekday) {
    const weekday = PERSIAN_WEEKDAYS[parts.dayOfWeek]!;
    return `${weekday} ${day} ${month} ${year}`;
  }
  return `${day} ${month} ${year}`;
}

/** Formats a Date as Persian Jalali date (e.g. "دوشنبه ۲۳ آذر ۱۴۰۵" or "۲۳ آذر ۱۴۰۵"). */
export function formatJalaliDate(date: Date, includeWeekday = false): string {
  return formatJalaliDateFromParts(getTehranParts(date), includeWeekday);
}

/** Formats an epoch ms timestamp as Tehran Jalali date & time (e.g. "۲۴ آذر ۱۴۰۵، ۲۳:۵۹"). */
export function formatJalaliDateTime(epochMs: number): string {
  const parts = getTehranParts(new Date(epochMs));
  const dateText = formatJalaliDateFromParts(parts, false);
  const hh = toPersianDigits(pad2(parts.hour));
  const mm = toPersianDigits(pad2(parts.minute));
  return `${dateText}، ${hh}:${mm}`;
}

export function parseHhMmMinutes(raw: string | null): number | null {
  if (!raw) return null;
  const match = toEnglishDigits(raw.trim()).match(/^(\d{1,2}):(\d{2})$/);
  if (!match) return null;
  const h = Number.parseInt(match[1]!, 10);
  const m = Number.parseInt(match[2]!, 10);
  if (h < 0 || h > 23 || m < 0 || m > 59) return null;
  return h * 60 + m;
}

/**
 * Checks whether tehranParts falls within [startHHMM, endHHMM), supporting both
 * same-day windows ("00:30".."07:00") and overnight windows ("23:00".."07:00").
 */
export function isWithinQuietHours(
  tehranParts: TehranDateParts,
  startHHMM: string | null,
  endHHMM: string | null,
): boolean {
  const startMin = parseHhMmMinutes(startHHMM);
  const endMin = parseHhMmMinutes(endHHMM);
  if (startMin === null || endMin === null || startMin === endMin) {
    return false;
  }

  const nowMin = tehranParts.hour * 60 + tehranParts.minute;
  if (startMin < endMin) {
    return nowMin >= startMin && nowMin < endMin;
  }
  return nowMin >= startMin || nowMin < endMin;
}
