import { normalizeFa, toEnglishDigits } from "../../lib/text";
import type {
  Parity,
  PooyaScheduleSnapshot,
  ScheduleSlot,
  WeekType,
} from "../../types/domain";
import { PortalError } from "../errors";
import {
  extractHtmlTables,
  looksLikeMaintenanceOrErrorPage,
  type ParsedCell,
  type ParsedRow,
  type ParsedTable,
} from "../html-sax";

export const POOYA_SCHEDULE_URL = "https://pooya.um.ac.ir/educ/educfac/ShowStSchedule.php";

const DAY_NAME_MAP: Readonly<Record<string, number>> = {
  شنبه: 0,
  یکشنبه: 1,
  دوشنبه: 2,
  سهشنبه: 3,
  چهارشنبه: 4,
  پنجشنبه: 5,
  جمعه: 6,
};

const SYLLABUS_ONCLICK_RE = /ShowCourseSyllabus\s*\(\s*["'](\d+)["']\s*,\s*["'](\d+)["']\s*\)/i;
const COURSE_CELL_RE =
  /^(.+?)\s*\((\d+)\)\s*[,،]\s*([^,،]*?)\s*[,،]\s*\(([^)]*)\)\s*(\*)?/;

function normalizeDayToken(raw: string): string {
  return normalizeFa(toEnglishDigits(raw)).replace(/[\s\u200C:：\-]+/g, "");
}

function parseDayOfWeek(cell: ParsedCell | undefined): number | null {
  if (!cell) return null;
  const token = normalizeDayToken(cell.text);
  return DAY_NAME_MAP[token] ?? null;
}

function formatHour(hour: number): string {
  return `${String(hour).padStart(2, "0")}:00`;
}

function parseHourMinutes(hhmm: string): number {
  const m = hhmm.match(/^(\d{1,2}):(\d{2})$/);
  if (!m) return 0;
  return Number.parseInt(m[1]!, 10) * 60 + Number.parseInt(m[2]!, 10);
}

function findScheduleTable(
  tables: ParsedTable[],
): { table: ParsedTable; headerRowIndex: number } | null {
  for (const table of tables) {
    let headerRowIndex = -1;
    let hasSaturdayRow = false;

    for (let i = 0; i < table.rows.length; i++) {
      const row = table.rows[i]!;
      if (
        headerRowIndex === -1 &&
        row.cells.length >= 2 &&
        row.cells.some((c) => c.tag === "th")
      ) {
        headerRowIndex = i;
      }
      if (parseDayOfWeek(row.cells[0]) === 0) {
        hasSaturdayRow = true;
      }
    }

    if (headerRowIndex !== -1 && hasSaturdayRow) {
      return { table, headerRowIndex };
    }
  }
  return null;
}

function extractHourHeaders(headerRow: ParsedRow): Array<number | undefined> {
  const hours: Array<number | undefined> = [];
  for (const th of headerRow.cells.slice(1)) {
    const normalized = normalizeFa(toEnglishDigits(th.text));
    const match = normalized.match(/\b(\d{1,2})(?::\d{2})?/);
    const parsedHour = match?.[1] ? Number.parseInt(match[1], 10) : undefined;
    const span = Math.max(1, th.colspan);
    for (let i = 0; i < span; i++) {
      hours.push(parsedHour !== undefined ? parsedHour + i : undefined);
    }
  }
  return hours;
}

function detectWeekType(cell: ParsedCell): WeekType {
  for (const rawFont of cell.fontTexts) {
    const normalized = normalizeFa(rawFont);
    if (normalized.includes("زوج")) return "even";
    if (normalized.includes("فرد")) return "odd";
  }
  return "all";
}

function extractLocationFull(cell: ParsedCell): string | null {
  for (const rawTitle of cell.spanTitles) {
    const cleaned = normalizeFa(toEnglishDigits(rawTitle)).replace(/\s*->\s*/g, " › ").trim();
    if (cleaned) return cleaned;
  }
  return null;
}

function extractPooyaKey(cell: ParsedCell): string | null {
  for (const onclick of cell.onclicks) {
    const match = onclick.match(SYLLABUS_ONCLICK_RE);
    if (match?.[1] && match[2]) {
      return `${match[1]}-${match[2]}`;
    }
  }
  return null;
}

function parseCourseFields(rawText: string): {
  courseName: string;
  courseCode: string | null;
  teacher: string | null;
  room: string | null;
} {
  const verified = rawText.match(COURSE_CELL_RE);
  if (verified) {
    const courseName = verified[1]!.trim();
    const courseCode = verified[2] ?? null;
    const teacher = verified[3]!.trim() || null;
    const room = verified[4]!.trim() || null;
    return { courseName, courseCode, teacher, room };
  }

  // Fallback for slightly varied Pooya cell text formats
  let remaining = rawText.replace(/\*+$/, "").trim();
  let room: string | null = null;
  const trailingRoom = remaining.match(/[,،]\s*\(([^)]*)\)\s*$/);
  if (trailingRoom) {
    room = trailingRoom[1]!.trim() || null;
    remaining = remaining.slice(0, trailingRoom.index).trim();
  }

  const parts = remaining.split(/[,،]/).map((p) => p.trim()).filter(Boolean);
  const firstPart = parts[0] ?? remaining;
  const codeMatch = firstPart.match(/^(.+?)\s*\((\d+)\)$/);
  const courseName = (codeMatch?.[1] ?? firstPart).trim();
  const courseCode = codeMatch?.[2] ?? null;
  const teacher = parts.length > 1 ? parts.slice(1).join("، ").trim() || null : null;

  return { courseName, courseCode, teacher, room };
}

/**
 * Parses Pooya `ShowStSchedule.php` weekly class schedule grid.
 * Handles `colspan` hour durations, `rowspan` overlapping slots, `<font>` week parity,
 * `<span title>` full locations, and `ShowCourseSyllabus` identifiers.
 */
export function parsePooyaSchedule(
  html: string,
  nowMs: number = Date.now(),
): PooyaScheduleSnapshot {
  if (looksLikeMaintenanceOrErrorPage(html)) {
    throw new PortalError("PARSE_MISMATCH", "Pooya schedule table not found");
  }

  const tables = extractHtmlTables(html);
  const found = findScheduleTable(tables);
  if (!found) {
    throw new PortalError("PARSE_MISMATCH", "Pooya schedule table not found");
  }

  const { table, headerRowIndex } = found;
  const headerRow = table.rows[headerRowIndex]!;
  const hours = extractHourHeaders(headerRow);
  const firstHour = hours.find((h) => h !== undefined) ?? 6;
  const hourAt = (col: number): number => hours[col] ?? firstHour + col;

  const slots: ScheduleSlot[] = [];
  let activeDay: number | null = null;
  let dayRowspanRemaining = 0;
  const colRowspans = new Map<number, number>();

  const decrementRowspans = (): void => {
    for (const [colIdx, rem] of colRowspans.entries()) {
      if (rem <= 1) {
        colRowspans.delete(colIdx);
      } else {
        colRowspans.set(colIdx, rem - 1);
      }
    }
  };

  for (let rowIdx = headerRowIndex + 1; rowIdx < table.rows.length; rowIdx++) {
    const row = table.rows[rowIdx]!;
    const explicitDay = parseDayOfWeek(row.cells[0]);
    let dataCells: ParsedCell[];

    if (explicitDay !== null) {
      activeDay = explicitDay;
      dayRowspanRemaining = Math.max(1, row.cells[0]!.rowspan);
      colRowspans.clear();
      dataCells = row.cells.slice(1);
    } else if (activeDay !== null && dayRowspanRemaining > 0) {
      dataCells = row.cells;
    } else {
      decrementRowspans();
      continue;
    }

    let col = 0;
    const advancePastOccupied = (): void => {
      while ((colRowspans.get(col) ?? 0) > 0) {
        col += 1;
      }
    };

    for (const cell of dataCells) {
      advancePastOccupied();

      const span = Math.max(1, cell.colspan);
      const rspan = Math.max(1, cell.rowspan);
      if (rspan > 1) {
        for (let offset = 0; offset < span; offset++) {
          colRowspans.set(col + offset, rspan);
        }
      }

      const rawCourseText = normalizeFa(toEnglishDigits(cell.textWithoutFontOrSpan || cell.text));
      if (rawCourseText) {
        const start = hourAt(col);
        const end = start + span;
        const startTime = formatHour(start);
        const endTime = formatHour(end);
        const weekType = detectWeekType(cell);
        const locationFull = extractLocationFull(cell);
        const parsed = parseCourseFields(rawCourseText);

        if (parsed.courseName) {
          const pooyaKey =
            extractPooyaKey(cell) ??
            parsed.courseCode ??
            `slot-${activeDay}-${start}`;
          const id = `${pooyaKey}_${activeDay}_${startTime}_${weekType}`;

          slots.push({
            id,
            pooyaKey,
            courseName: parsed.courseName,
            dayOfWeek: activeDay,
            startTime,
            endTime,
            room: parsed.room,
            locationFull,
            weekType,
            teacher: parsed.teacher,
          });
        }
      }

      col += span;
    }

    dayRowspanRemaining = Math.max(0, dayRowspanRemaining - 1);
    decrementRowspans();
  }

  return {
    term: null,
    slots,
    fetchedAt: nowMs,
  };
}

/** Filters schedule slots to `"all"` + matching `parity`, sorted by day, startTime, courseName. */
export function filterScheduleForParity(slots: ScheduleSlot[], parity: Parity): ScheduleSlot[] {
  return slots
    .filter((slot) => slot.weekType === "all" || slot.weekType === parity)
    .slice()
    .sort((a, b) => {
      if (a.dayOfWeek !== b.dayOfWeek) return a.dayOfWeek - b.dayOfWeek;
      const timeDiff = parseHourMinutes(a.startTime) - parseHourMinutes(b.startTime);
      if (timeDiff !== 0) return timeDiff;
      return a.courseName.localeCompare(b.courseName, "fa");
    });
}

/** Filters schedule slots for a single Iranian day of week (`0` = Saturday .. `6` = Friday) and parity. */
export function filterScheduleForDay(
  slots: ScheduleSlot[],
  dayOfWeek: number,
  parity: Parity,
): ScheduleSlot[] {
  return filterScheduleForParity(
    slots.filter((slot) => slot.dayOfWeek === dayOfWeek),
    parity,
  );
}
