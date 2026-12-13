import { cleanText, normalizeFa, toEnglishDigits } from "../../lib/text";
import type { FoodMenuDay, FoodMenuItem, FoodReservationDay } from "../../types/domain";
import { PortalError } from "../errors";
import {
  extractHtmlTables,
  extractVisibleText,
  looksLikeMaintenanceOrErrorPage,
  type ParsedRow,
  type ParsedTable,
} from "../html-sax";

export const DEFAULT_POOYA_FOOD_MENU_URL =
  "https://pooya.um.ac.ir/nutrition/reserve/MealProgramPage.php";
export const DEFAULT_POOYA_FOOD_RESERVE_URL =
  "https://pooya.um.ac.ir/nutrition/report/ViewReserves.php";

export function diningExpiry(html: string): string | null {
  if (!html.includes("اعتبار")) return null;
  const text = normalizeFa(toEnglishDigits(extractVisibleText(html)));
  const match = text.match(/تاریخ\s*اعتبار\s*شما\s*تا\s*(1[34]\d{2}[-/]\d{1,2}[-/]\d{1,2})\s*بوده\s*است/);
  return match ? normalizeJalaliDateKey(match[1]!) : null;
}
export const TARGET_SELF_NAME = "سلف یاس";
export const TARGET_MEAL_TYPE = "ناهار";

const YAS_SELF_RE = /یاس/;
const LUNCH_MEAL_RE = /ناهار|نهار|lunch/i;
const NON_LUNCH_MEAL_RE = /صبحانه|شام|breakfast|dinner/i;
const CANCELLED_STATUS_RE =
  /لغو|حذف|باطل|ابطال|کنسل|نشده|ندارد|خالی|عدم|cancel|deleted|rejected|unreserved|none/i;
const EMPTY_VALUE_RE = /^(?:[-—–]+|ندارد|تعطیل|خالی)$/;

interface FoodMenuColumns {
  date?: number;
  dayName?: number;
  meal?: number;
  self?: number;
  food?: number;
  price?: number;
  extra?: number;
}

interface ReservationColumns {
  date?: number;
  meal?: number;
  self?: number;
  food?: number;
  status?: number;
}

function normalizeCellText(raw: string | null | undefined): string {
  if (!raw) return "";
  return normalizeFa(toEnglishDigits(cleanText(raw)));
}

function compareLex(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/** Checks whether a self/dining-hall label refers to Yas Self (سلف یاس). */
export function isYasSelf(raw: string | null | undefined): boolean {
  if (!raw) return false;
  return YAS_SELF_RE.test(normalizeCellText(raw));
}

/** Checks whether a meal label refers to lunch (ناهار / نهار / lunch). */
export function isLunchMeal(raw: string | null | undefined): boolean {
  if (!raw) return false;
  return LUNCH_MEAL_RE.test(normalizeCellText(raw));
}

/**
 * Extracts and normalizes a Jalali date into canonical `YYYY/MM/DD` (2-digit month & day),
 * e.g. `"۱۴۰۵/۹/۲۴"` -> `"1405/09/24"`. Returns `null` when no valid Jalali date is found.
 */
export function normalizeJalaliDateKey(raw: string): string | null {
  if (!raw) return null;
  const normalized = normalizeCellText(raw);

  let year: number | null = null;
  let month: number | null = null;
  let day: number | null = null;

  const ymdMatch = normalized.match(/\b(1[34]\d{2})\s*[\/\-]\s*(\d{1,2})\s*[\/\-]\s*(\d{1,2})\b/);
  if (ymdMatch) {
    year = Number.parseInt(ymdMatch[1]!, 10);
    month = Number.parseInt(ymdMatch[2]!, 10);
    day = Number.parseInt(ymdMatch[3]!, 10);
  } else {
    const dmyMatch = normalized.match(/\b(\d{1,2})\s*[\/\-]\s*(\d{1,2})\s*[\/\-]\s*(1[34]\d{2})\b/);
    if (dmyMatch) {
      day = Number.parseInt(dmyMatch[1]!, 10);
      month = Number.parseInt(dmyMatch[2]!, 10);
      year = Number.parseInt(dmyMatch[3]!, 10);
    }
  }

  if (year === null || month === null || day === null) {
    return null;
  }
  const maxDay = month <= 6 ? 31 : 30;
  if (month < 1 || month > 12 || day < 1 || day > maxDay) {
    return null;
  }

  return `${String(year).padStart(4, "0")}/${String(month).padStart(2, "0")}/${String(day).padStart(2, "0")}`;
}

/**
 * Expands `rowspan`/`colspan` data rows into normalized string arrays, skipping
 * full-width single-cell banner/summary rows while advancing active rowspans.
 */
export function expandTableDataRows(table: ParsedTable, headerRowIndex: number): string[][] {
  const output: string[][] = [];
  const activeRowspans = new Map<number, { remaining: number; text: string }>();

  const consumeRowspanAt = (col: number): string | null => {
    const entry = activeRowspans.get(col);
    if (!entry) return null;
    if (entry.remaining <= 1) {
      activeRowspans.delete(col);
    } else {
      entry.remaining -= 1;
    }
    return entry.text;
  };

  for (let r = headerRowIndex + 1; r < table.rows.length; r++) {
    const row = table.rows[r]!;
    if (row.cells.length === 0) continue;

    if (row.cells.length === 1 && row.cells[0]!.colspan > 1) {
      for (const colIdx of [...activeRowspans.keys()]) {
        consumeRowspanAt(colIdx);
      }
      continue;
    }

    const rowValues: string[] = [];
    let col = 0;

    for (const cell of row.cells) {
      while (activeRowspans.has(col)) {
        rowValues[col] = consumeRowspanAt(col)!;
        col += 1;
      }

      const text = normalizeCellText(cell.text);
      const colspan = Math.max(1, cell.colspan);
      const rowspan = Math.max(1, cell.rowspan);

      for (let c = 0; c < colspan; c++) {
        rowValues[col + c] = text;
        if (rowspan > 1) {
          activeRowspans.set(col + c, { remaining: rowspan - 1, text });
        }
      }
      col += colspan;
    }

    for (const colIdx of [...activeRowspans.keys()].sort((a, b) => a - b)) {
      if (colIdx >= col) {
        rowValues[colIdx] = consumeRowspanAt(colIdx)!;
      }
    }

    output.push(rowValues);
  }

  return output;
}

function mapFoodMenuColumns(row: ParsedRow): FoodMenuColumns | null {
  const map: FoodMenuColumns = {};

  for (let i = 0; i < row.cells.length; i++) {
    const h = normalizeCellText(row.cells[i]!.text);
    if (!h || h.length > 50) continue;

    if ((h.includes("تاریخ") || h.includes("date")) && map.date === undefined) {
      map.date = i;
    } else if ((h.includes("روز") || h.includes("day")) && map.dayName === undefined) {
      map.dayName = i;
    } else if (
      (h.includes("وعده") || h.includes("نوع غذا") || h.includes("meal")) &&
      map.meal === undefined
    ) {
      map.meal = i;
    } else if (
      (h.includes("سلف") ||
        h.includes("محل") ||
        h.includes("غذاخوری") ||
        h.includes("سالن") ||
        h.includes("self")) &&
      map.self === undefined
    ) {
      map.self = i;
    } else if (
      (h.includes("غذا") ||
        h.includes("برنامه") ||
        h.includes("منو") ||
        h.includes("food") ||
        h.includes("menu")) &&
      map.food === undefined
    ) {
      map.food = i;
    } else if (
      (h.includes("قیمت") ||
        h.includes("مبلغ") ||
        h.includes("هزینه") ||
        h.includes("بها") ||
        h.includes("price")) &&
      map.price === undefined
    ) {
      map.price = i;
    } else if (
      (h.includes("توضیح") || h.includes("دسر") || h.includes("مخلفات") || h.includes("extra")) &&
      map.extra === undefined
    ) {
      map.extra = i;
    }
  }

  if (
    map.date !== undefined &&
    map.food !== undefined &&
    map.date !== map.food &&
    (map.meal !== undefined ||
      map.self !== undefined ||
      map.price !== undefined ||
      map.dayName !== undefined)
  ) {
    return map;
  }
  return null;
}

function findFoodMenuTable(
  tables: ParsedTable[],
): { table: ParsedTable; headerRowIndex: number; columns: FoodMenuColumns } | null {
  for (const table of tables) {
    for (let i = 0; i < table.rows.length; i++) {
      const row = table.rows[i]!;
      if (row.cells.length < 3) continue;
      const columns = mapFoodMenuColumns(row);
      if (columns) {
        return { table, headerRowIndex: i, columns };
      }
    }
  }
  return null;
}

function mapReservationColumns(row: ParsedRow): ReservationColumns | null {
  const map: ReservationColumns = {};

  for (let i = 0; i < row.cells.length; i++) {
    const h = normalizeCellText(row.cells[i]!.text);
    if (!h || h.length > 50) continue;

    if ((h.includes("تاریخ") || h.includes("date")) && map.date === undefined) {
      map.date = i;
    } else if (
      (h.includes("وعده") || h.includes("نوع غذا") || h.includes("meal")) &&
      map.meal === undefined
    ) {
      map.meal = i;
    } else if (
      (h.includes("سلف") ||
        h.includes("محل") ||
        h.includes("غذاخوری") ||
        h.includes("سالن") ||
        h.includes("self")) &&
      map.self === undefined
    ) {
      map.self = i;
    } else if (
      (h.includes("غذا") || h.includes("نام غذا") || h.includes("food")) &&
      map.food === undefined
    ) {
      map.food = i;
    } else if (
      (h.includes("وضعیت") || h.includes("status") || h.includes("state")) &&
      map.status === undefined
    ) {
      map.status = i;
    }
  }

  if (
    map.date !== undefined &&
    map.food !== undefined &&
    map.date !== map.food &&
    (map.status !== undefined || map.self !== undefined || map.meal !== undefined)
  ) {
    return map;
  }
  return null;
}

function findReservationTable(
  tables: ParsedTable[],
): { table: ParsedTable; headerRowIndex: number; columns: ReservationColumns } | null {
  let best: {
    table: ParsedTable;
    headerRowIndex: number;
    columns: ReservationColumns;
    score: number;
  } | null = null;

  for (const table of tables) {
    for (let i = 0; i < table.rows.length; i++) {
      const row = table.rows[i]!;
      if (row.cells.length < 3) continue;
      const columns = mapReservationColumns(row);
      if (!columns) continue;

      const score =
        (columns.status !== undefined ? 2 : 0) +
        (columns.self !== undefined ? 2 : 0) +
        (columns.meal !== undefined ? 1 : 0);
      if (!best || score > best.score) {
        best = { table, headerRowIndex: i, columns, score };
      }
    }
  }

  return best ? { table: best.table, headerRowIndex: best.headerRowIndex, columns: best.columns } : null;
}

function extractJsonArray(raw: string, candidateKeys: readonly string[]): unknown[] | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }

  if (Array.isArray(parsed)) {
    return parsed;
  }
  if (parsed && typeof parsed === "object") {
    const obj = parsed as Record<string, unknown>;
    for (const key of candidateKeys) {
      if (Array.isArray(obj[key])) {
        return obj[key] as unknown[];
      }
    }
  }
  return null;
}

function pickRecordString(obj: Record<string, unknown>, keys: readonly string[]): string | null {
  for (const key of keys) {
    const val = obj[key];
    if (typeof val === "string") {
      const normalized = normalizeCellText(val);
      if (normalized) return normalized;
    } else if (typeof val === "number" && Number.isFinite(val)) {
      return String(val);
    }
  }
  return null;
}

function optionalField(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const cleaned = normalizeCellText(raw);
  if (!cleaned || EMPTY_VALUE_RE.test(cleaned)) return null;
  return cleaned;
}

interface MenuEntryInput {
  jalaliDate: string;
  dayName: string | null;
  mealRaw: string | null;
  hasMealInfo: boolean;
  selfRaw: string | null;
  hasSelfInfo: boolean;
  foodName: string;
  price: string | null;
  extra: string | null;
}

function buildFoodMenuDays(entries: readonly MenuEntryInput[], nowMs: number): FoodMenuDay[] {
  const byDate = new Map<
    string,
    { dayName: string | null; items: Map<string, FoodMenuItem> }
  >();

  for (const entry of entries) {
    if (entry.hasMealInfo) {
      if (!isLunchMeal(entry.mealRaw)) continue;
    } else if (NON_LUNCH_MEAL_RE.test(entry.foodName)) {
      continue;
    }
    if (entry.hasSelfInfo && !isYasSelf(entry.selfRaw)) continue;
    if (!entry.foodName || EMPTY_VALUE_RE.test(entry.foodName)) continue;

    let bucket = byDate.get(entry.jalaliDate);
    if (!bucket) {
      bucket = { dayName: entry.dayName, items: new Map() };
      byDate.set(entry.jalaliDate, bucket);
    } else if (!bucket.dayName && entry.dayName) {
      bucket.dayName = entry.dayName;
    }

    const dedupKey = `${entry.foodName}|${entry.price ?? ""}`;
    if (!bucket.items.has(dedupKey)) {
      bucket.items.set(dedupKey, {
        name: entry.foodName,
        price: entry.price,
        mealType: TARGET_MEAL_TYPE,
        selfName: TARGET_SELF_NAME,
        extra: entry.extra,
      });
    }
  }

  return [...byDate.entries()]
    .sort(([a], [b]) => compareLex(a, b))
    .map(([jalaliDate, bucket]) => ({
      jalaliDate,
      dayName: bucket.dayName,
      selfName: TARGET_SELF_NAME,
      mealType: TARGET_MEAL_TYPE,
      items: [...bucket.items.values()].sort(
        (a, b) => compareLex(a.name, b.name) || compareLex(a.price ?? "", b.price ?? ""),
      ),
      updatedAt: nowMs,
    }));
}

function parseFoodMenuJson(raw: string, nowMs: number): FoodMenuDay[] {
  const rows = extractJsonArray(raw, [
    "items",
    "data",
    "rows",
    "menu",
    "program",
    "days",
    "foodProgram",
  ]);
  if (!rows) {
    throw new PortalError("PARSE_MISMATCH", "Pooya food menu JSON structure not recognized");
  }
  if (rows.length === 0) {
    return [];
  }

  const dateKeys = ["jalaliDate", "date", "tarikh", "تاریخ"];
  const dayKeys = ["dayName", "day", "rooz", "روز"];
  const mealKeys = ["mealType", "meal", "vadeh", "وعده"];
  const selfKeys = ["selfName", "self", "diningHall", "location", "سلف", "محل"];
  const foodKeys = ["foodName", "food", "name", "title", "program", "ghaza", "غذا", "برنامه"];
  const priceKeys = ["price", "cost", "mablagh", "قیمت", "مبلغ"];
  const extraKeys = ["extra", "note", "description", "توضیح"];

  const entries: MenuEntryInput[] = [];
  let recognizedRowCount = 0;

  for (const item of rows) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const obj = item as Record<string, unknown>;

    const dateStr = pickRecordString(obj, dateKeys);
    const jalaliDate = dateStr ? normalizeJalaliDateKey(dateStr) : null;
    if (!jalaliDate) continue;

    const dayName = optionalField(pickRecordString(obj, dayKeys));
    const dayMeal = pickRecordString(obj, mealKeys);
    const daySelf = pickRecordString(obj, selfKeys);

    if (Array.isArray(obj.items)) {
      recognizedRowCount += 1;
      for (const sub of obj.items) {
        if (!sub || typeof sub !== "object" || Array.isArray(sub)) continue;
        const subObj = sub as Record<string, unknown>;
        const foodName = optionalField(pickRecordString(subObj, foodKeys));
        if (!foodName) continue;
        const mealRaw = pickRecordString(subObj, mealKeys) ?? dayMeal;
        const selfRaw = pickRecordString(subObj, selfKeys) ?? daySelf;
        entries.push({
          jalaliDate,
          dayName,
          mealRaw,
          hasMealInfo: true,
          selfRaw,
          hasSelfInfo: selfRaw !== null,
          foodName,
          price: optionalField(pickRecordString(subObj, priceKeys)),
          extra: optionalField(pickRecordString(subObj, extraKeys)),
        });
      }
      continue;
    }

    const foodName = optionalField(pickRecordString(obj, foodKeys));
    if (!foodName) continue;
    recognizedRowCount += 1;

    entries.push({
      jalaliDate,
      dayName,
      mealRaw: dayMeal,
      hasMealInfo: true,
      selfRaw: daySelf,
      hasSelfInfo: daySelf !== null,
      foodName,
      price: optionalField(pickRecordString(obj, priceKeys)),
      extra: optionalField(pickRecordString(obj, extraKeys)),
    });
  }

  if (recognizedRowCount === 0) {
    throw new PortalError("PARSE_MISMATCH", "Pooya food menu JSON contained no valid entries");
  }

  return buildFoodMenuDays(entries, nowMs);
}

/**
 * Parses Pooya weekly food program (HTML table or JSON) and strictly filters
 * to lunch (`TARGET_MEAL_TYPE`) at Yas Self (`TARGET_SELF_NAME`, or any row when
 * the menu table omits a self column).
 */
export function parsePooyaFoodMenu(raw: string, nowMs: number = Date.now()): FoodMenuDay[] {
  const trimmed = raw.trim();
  if (!trimmed) {
    throw new PortalError("PARSE_MISMATCH", "Pooya food menu payload is empty");
  }

  if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
    return parseFoodMenuJson(trimmed, nowMs);
  }

  if (looksLikeMaintenanceOrErrorPage(raw)) {
    throw new PortalError("PARSE_MISMATCH", "Pooya food menu table not found");
  }

  const tables = extractHtmlTables(raw);
  const found = findFoodMenuTable(tables);
  if (!found) {
    throw new PortalError("PARSE_MISMATCH", "Pooya food menu table not found");
  }

  const { table, headerRowIndex, columns } = found;
  const rows = expandTableDataRows(table, headerRowIndex);
  const entries: MenuEntryInput[] = [];

  for (const row of rows) {
    const dateRaw = row[columns.date!] ?? "";
    const jalaliDate = normalizeJalaliDateKey(dateRaw);
    if (!jalaliDate) continue;

    const foodName = optionalField(row[columns.food!]);
    if (!foodName) continue;

    const hasMealInfo = columns.meal !== undefined;
    const mealRaw = hasMealInfo ? (row[columns.meal!] ?? "") : null;
    const selfRaw =
      columns.self !== undefined ? (row[columns.self] ?? "") : null;

    entries.push({
      jalaliDate,
      dayName: columns.dayName !== undefined ? optionalField(row[columns.dayName]) : null,
      mealRaw,
      hasMealInfo,
      selfRaw,
      hasSelfInfo: columns.self !== undefined,
      foodName,
      price: columns.price !== undefined ? optionalField(row[columns.price]) : null,
      extra: columns.extra !== undefined ? optionalField(row[columns.extra]) : null,
    });
  }

  return buildFoodMenuDays(entries, nowMs);
}

export function isActiveReservationStatus(statusRaw: string | null, fallbackRowText?: string): boolean {
  if (statusRaw === null) {
    return fallbackRowText ? !CANCELLED_STATUS_RE.test(fallbackRowText) : false;
  }
  const normalized = normalizeCellText(statusRaw);
  if (!normalized || EMPTY_VALUE_RE.test(normalized)) return false;
  return !CANCELLED_STATUS_RE.test(normalized);
}

function parseFoodReservationsJson(raw: string, nowMs: number): FoodReservationDay[] {
  const rows = extractJsonArray(raw, [
    "reservations",
    "reserves",
    "items",
    "data",
    "rows",
  ]);
  if (!rows) {
    throw new PortalError("PARSE_MISMATCH", "Pooya food reservations JSON structure not recognized");
  }
  if (rows.length === 0) {
    return [];
  }

  const dateKeys = ["jalaliDate", "date", "tarikh", "تاریخ"];
  const mealKeys = ["mealType", "meal", "vadeh", "وعده"];
  const selfKeys = ["selfName", "self", "diningHall", "location", "سلف", "محل"];
  const foodKeys = ["foodName", "food", "name", "title", "ghaza", "غذا"];
  const statusKeys = ["status", "state", "وضعیت"];

  const results: FoodReservationDay[] = [];
  let recognizedRowCount = 0;

  for (const item of rows) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const obj = item as Record<string, unknown>;

    const dateStr = pickRecordString(obj, dateKeys);
    const jalaliDate = dateStr ? normalizeJalaliDateKey(dateStr) : null;
    const foodName = optionalField(pickRecordString(obj, foodKeys));
    if (!jalaliDate || !foodName) continue;

    recognizedRowCount += 1;
    const mealRaw = pickRecordString(obj, mealKeys);
    const selfRaw = pickRecordString(obj, selfKeys);
    const hasExplicitStatus = statusKeys.some(
      (key) => Object.prototype.hasOwnProperty.call(obj, key) && obj[key] !== undefined,
    );
    const statusRaw = hasExplicitStatus
      ? (pickRecordString(obj, statusKeys) ?? "")
      : "رزرو شده";

    if (!isLunchMeal(mealRaw)) continue;
    if (!isYasSelf(selfRaw)) continue;
    if (!isActiveReservationStatus(statusRaw)) continue;

    results.push({
      jalaliDate,
      selfName: TARGET_SELF_NAME,
      mealType: TARGET_MEAL_TYPE,
      foodName,
      status: statusRaw,
      updatedAt: nowMs,
    });
  }

  if (recognizedRowCount === 0) {
    throw new PortalError(
      "PARSE_MISMATCH",
      "Pooya food reservations JSON contained no valid entries",
    );
  }

  return results.sort(
    (a, b) => compareLex(a.jalaliDate, b.jalaliDate) || compareLex(a.foodName, b.foodName),
  );
}

/**
 * Parses Pooya student food reservations (HTML table or JSON) and strictly filters
 * to active lunch reservations at Yas Self (`TARGET_SELF_NAME`), excluding cancelled/deleted rows.
 */
export function parsePooyaFoodReservations(
  raw: string,
  nowMs: number = Date.now(),
): FoodReservationDay[] {
  const trimmed = raw.trim();
  if (!trimmed) {
    throw new PortalError("PARSE_MISMATCH", "Pooya food reservations payload is empty");
  }

  if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
    return parseFoodReservationsJson(trimmed, nowMs);
  }

  if (looksLikeMaintenanceOrErrorPage(raw)) {
    throw new PortalError("PARSE_MISMATCH", "Pooya food reservations table not found");
  }

  const tables = extractHtmlTables(raw);
  const found = findReservationTable(tables);
  if (!found) {
    throw new PortalError("PARSE_MISMATCH", "Pooya food reservations table not found");
  }

  const { table, headerRowIndex, columns } = found;
  const rows = expandTableDataRows(table, headerRowIndex);
  const results: FoodReservationDay[] = [];

  for (const row of rows) {
    const jalaliDate = normalizeJalaliDateKey(row[columns.date!] ?? "");
    if (!jalaliDate) continue;

    const foodName = optionalField(row[columns.food!]);
    if (!foodName) continue;

    const hasMealColumn = columns.meal !== undefined;
    const selfRaw = columns.self !== undefined ? (row[columns.self] ?? "") : "";
    const hasStatusColumn = columns.status !== undefined;
    const statusRaw = hasStatusColumn ? normalizeCellText(row[columns.status!]) : null;

    if (hasMealColumn) {
      if (!isLunchMeal(row[columns.meal!] ?? "")) continue;
    } else if (NON_LUNCH_MEAL_RE.test(foodName)) {
      continue;
    }
    if (!isYasSelf(selfRaw)) continue;
    if (!isActiveReservationStatus(statusRaw, hasStatusColumn ? undefined : row.join(" "))) {
      continue;
    }

    results.push({
      jalaliDate,
      selfName: TARGET_SELF_NAME,
      mealType: TARGET_MEAL_TYPE,
      foodName,
      status: statusRaw ?? "رزرو شده",
      updatedAt: nowMs,
    });
  }

  return results.sort(
    (a, b) => compareLex(a.jalaliDate, b.jalaliDate) || compareLex(a.foodName, b.foodName),
  );
}

/**
 * Returns Yas Self lunch menu days whose normalized Jalali date falls inside
 * `[nextWeekStartJalali, nextWeekEndJalali]` inclusive.
 */
export function detectNextWeekMenuOpened(
  menu: FoodMenuDay[],
  nextWeekStartJalali: string,
  nextWeekEndJalali: string,
): FoodMenuDay[] {
  const start = normalizeJalaliDateKey(nextWeekStartJalali) ?? nextWeekStartJalali;
  const end = normalizeJalaliDateKey(nextWeekEndJalali) ?? nextWeekEndJalali;

  return menu.filter(
    (day) => day.items.length > 0 && day.jalaliDate >= start && day.jalaliDate <= end,
  );
}

/**
 * Returns next-week Yas Self lunch menu days that do not yet have a matching
 * active Yas Self lunch reservation.
 */
export function findUnreservedNextWeekDays(
  menu: FoodMenuDay[],
  reservations: FoodReservationDay[],
  nextWeekStartJalali: string,
  nextWeekEndJalali: string,
): FoodMenuDay[] {
  const nextWeekDays = detectNextWeekMenuOpened(menu, nextWeekStartJalali, nextWeekEndJalali);
  const reservedDates = new Set<string>();

  for (const res of reservations) {
    if (!isYasSelf(res.selfName) || !isLunchMeal(res.mealType)) continue;
    if (!isActiveReservationStatus(res.status)) continue;
    const key = normalizeJalaliDateKey(res.jalaliDate);
    if (key) {
      reservedDates.add(key);
    }
  }

  return nextWeekDays.filter((day) => !reservedDates.has(day.jalaliDate));
}
