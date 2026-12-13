import { cleanText, normalizeFa, toEnglishDigits } from "../../lib/text";
import type { AttendanceCourseRecord, AttendanceSessionDetail } from "../../types/domain";
import { PortalError } from "../errors";
import {
  extractHtmlTables,
  looksLikeMaintenanceOrErrorPage,
  type ParsedRow,
  type ParsedTable,
} from "../html-sax";
import { expandTableDataRows, normalizeJalaliDateKey } from "./food";

export const DEFAULT_POOYA_ATTENDANCE_URL =
  "https://pooya.um.ac.ir/educ/stu_portal/AbsReport.php";

export interface AttendanceAbsenceAlert {
  courseCode: string;
  courseName: string;
  previousAbsences: number;
  currentAbsences: number;
  addedAbsences: number;
  newAbsentDates: string[];
  totalSessions: number;
  warningThreshold: number;
  nearLimit: boolean;
  exceededLimit: boolean;
}

export interface AttendanceDiffResult {
  records: AttendanceCourseRecord[];
  alerts: AttendanceAbsenceAlert[];
}

interface AttendanceColumns {
  courseCode?: number;
  courseName?: number;
  totalSessions?: number;
  absencesCount?: number;
  justified?: number;
  details?: number;
}

const EMPTY_VALUE_RE = /^(?:[-—–]+|ندارد|خالی)$/;
const JALALI_DATE_LOOKAHEAD_RE = /(?=\b1[34]\d{2}\s*[\/\-]\s*\d{1,2}\s*[\/\-]\s*\d{1,2}\b)/;
const JALALI_DATE_INLINE_RE = /\b1[34]\d{2}\s*[\/\-]\s*\d{1,2}\s*[\/\-]\s*\d{1,2}\b/;

function normalizeText(raw: string | null | undefined): string {
  if (!raw) return "";
  return normalizeFa(toEnglishDigits(cleanText(raw)));
}

function computeRowHash(parts: readonly string[]): string {
  const input = JSON.stringify(parts);
  let h1 = 0x811c9dc5;
  let h2 = 0x01000193;

  for (let i = 0; i < input.length; i++) {
    const code = input.charCodeAt(i);
    h1 ^= code;
    h1 = Math.imul(h1, 0x01000193) >>> 0;
    h2 ^= code ^ (i & 0xff);
    h2 = Math.imul(h2, 0x85ebca6b) >>> 0;
  }

  return `${h1.toString(16).padStart(8, "0")}${h2.toString(16).padStart(8, "0")}`;
}

function parseNonNegativeInt(raw: string | null | undefined): number {
  const cleaned = normalizeText(raw);
  if (!cleaned || EMPTY_VALUE_RE.test(cleaned)) return 0;
  const match = cleaned.match(/\d+/);
  if (!match) return 0;
  const n = Number.parseInt(match[0]!, 10);
  return Number.isFinite(n) && n >= 0 ? n : 0;
}

function classifySessionStatus(text: string, hasDate: boolean): string {
  if (/حاضر|present/i.test(text)) return "حاضر";
  if (/تاخیر|تأخیر|late/i.test(text)) return "تاخیر";
  if (/غیر\s*موجه|unexcused/i.test(text)) return "غیبت غیرموجه";
  if (/موجه|excused/i.test(text)) return "غیبت موجه";
  if (/غایب|غیبت|absent/i.test(text)) return "غایب";
  if (hasDate) return "غایب";
  return text || "غایب";
}

function parseSessionDetailsFromText(raw: string): AttendanceSessionDetail[] {
  const normalized = normalizeText(raw);
  if (!normalized || EMPTY_VALUE_RE.test(normalized)) {
    return [];
  }

  const segments = normalized
    .split(/[\n;|،,]+/)
    .flatMap((seg) => seg.split(JALALI_DATE_LOOKAHEAD_RE))
    .map((s) => s.trim())
    .filter((s) => s.length > 0 && !EMPTY_VALUE_RE.test(s));

  const details: AttendanceSessionDetail[] = [];

  for (const seg of segments) {
    const date = normalizeJalaliDateKey(seg);
    const remainder = seg
      .replace(JALALI_DATE_INLINE_RE, "")
      .replace(/^[\s\-–—():\[\]]+|[\s\-–—():\[\]]+$/g, "")
      .trim();

    if (!date && !remainder) continue;

    const status = classifySessionStatus(remainder, date !== null);
    let note: string | null = null;
    if (remainder && remainder !== status) {
      const stripped = remainder
        .replace(/^(?:غیبت\s*غیر\s*موجه|غیبت\s*موجه|غیبت|غایب|حاضر|تاخیر|تأخیر)\s*[:\-–—]?\s*/i, "")
        .trim();
      if (stripped && stripped !== status) {
        note = stripped;
      }
    }

    details.push({
      date,
      status,
      note,
    });
  }

  return details;
}

function mapAttendanceColumns(row: ParsedRow): AttendanceColumns | null {
  const map: AttendanceColumns = {};

  for (let i = 0; i < row.cells.length; i++) {
    const h = normalizeText(row.cells[i]!.text);
    if (!h || h.length > 50) continue;

    if (
      (h.includes("کد درس") || h === "کد" || h.includes("شماره درس") || h.includes("code")) &&
      map.courseCode === undefined
    ) {
      map.courseCode = i;
    } else if (
      (h.includes("نام درس") ||
        h.includes("عنوان درس") ||
        (h.includes("درس") && !h.includes("کد") && !h.includes("شماره")) ||
        h.includes("course")) &&
      map.courseName === undefined
    ) {
      map.courseName = i;
    } else if (
      ((h.includes("جلسات") && !h.includes("غیبت") && !h.includes("تاریخ")) ||
        h.includes("کل جلسات") ||
        h.includes("sessions")) &&
      map.totalSessions === undefined
    ) {
      map.totalSessions = i;
    } else if (
      ((h.includes("موجه") && !h.includes("غیر")) || h.includes("excused")) &&
      map.justified === undefined
    ) {
      map.justified = i;
    } else if (
      ((h.includes("غیبت") && !h.includes("تاریخ") && !h.includes("جزئیات")) ||
        h.includes("absences")) &&
      map.absencesCount === undefined
    ) {
      map.absencesCount = i;
    } else if (
      (h.includes("تاریخ") ||
        h.includes("جزئیات") ||
        h.includes("details") ||
        h.includes("dates")) &&
      map.details === undefined
    ) {
      map.details = i;
    }
  }

  if (
    map.courseName !== undefined &&
    (map.absencesCount !== undefined || map.totalSessions !== undefined)
  ) {
    return map;
  }
  return null;
}

function findAttendanceTable(
  tables: ParsedTable[],
): { table: ParsedTable; headerRowIndex: number; columns: AttendanceColumns } | null {
  for (const table of tables) {
    for (let i = 0; i < table.rows.length; i++) {
      const row = table.rows[i]!;
      if (row.cells.length < 2) continue;
      const columns = mapAttendanceColumns(row);
      if (columns) {
        return { table, headerRowIndex: i, columns };
      }
    }
  }
  return null;
}

function buildRecord(
  courseCode: string,
  courseName: string,
  totalSessions: number,
  absencesCount: number,
  details: AttendanceSessionDetail[],
  nowMs: number,
): AttendanceCourseRecord {
  const rowHash = computeRowHash([
    courseCode,
    courseName,
    String(totalSessions),
    String(absencesCount),
    JSON.stringify(details),
  ]);

  return {
    courseCode,
    courseName,
    totalSessions,
    absencesCount,
    details,
    rowHash,
    updatedAt: nowMs,
  };
}

function normalizeJsonDetails(rawDetails: unknown): AttendanceSessionDetail[] {
  if (typeof rawDetails === "string") {
    return parseSessionDetailsFromText(rawDetails);
  }
  if (!Array.isArray(rawDetails)) {
    return [];
  }

  const out: AttendanceSessionDetail[] = [];
  for (const entry of rawDetails) {
    if (typeof entry === "string") {
      out.push(...parseSessionDetailsFromText(entry));
      continue;
    }
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
    const obj = entry as Record<string, unknown>;
    const rawDate = typeof obj.date === "string" ? obj.date : "";
    const date = rawDate ? normalizeJalaliDateKey(rawDate) : null;
    const rawStatus = typeof obj.status === "string" ? normalizeText(obj.status) : "";
    const status = rawStatus || (date ? "غایب" : "");
    if (!date && !status) continue;
    const rawNote = typeof obj.note === "string" ? normalizeText(obj.note) : "";
    out.push({
      date,
      status,
      note: rawNote || null,
    });
  }
  return out;
}

function parseAttendanceJson(raw: string, nowMs: number): AttendanceCourseRecord[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new PortalError("PARSE_MISMATCH", "Invalid Pooya attendance JSON");
  }

  let rows: unknown[] | null = null;
  if (Array.isArray(parsed)) {
    rows = parsed;
  } else if (parsed && typeof parsed === "object") {
    const obj = parsed as Record<string, unknown>;
    for (const key of ["courses", "attendance", "records", "data", "rows", "items"]) {
      if (Array.isArray(obj[key])) {
        rows = obj[key] as unknown[];
        break;
      }
    }
  }

  if (!rows) {
    throw new PortalError("PARSE_MISMATCH", "Pooya attendance JSON structure not recognized");
  }
  if (rows.length === 0) {
    return [];
  }

  const records: AttendanceCourseRecord[] = [];

  for (const item of rows) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const obj = item as Record<string, unknown>;

    const rawName = obj.courseName ?? obj.name ?? obj.course ?? obj.title;
    const courseName = typeof rawName === "string" ? normalizeText(rawName) : "";
    if (!courseName) continue;

    const rawCode = obj.courseCode ?? obj.code;
    const courseCode =
      typeof rawCode === "string" || typeof rawCode === "number"
        ? normalizeText(String(rawCode))
        : "";

    const totalSessions = parseNonNegativeInt(
      obj.totalSessions !== undefined
        ? String(obj.totalSessions)
        : obj.sessions !== undefined
          ? String(obj.sessions)
          : "",
    );
    const absencesCount = parseNonNegativeInt(
      obj.absencesCount !== undefined
        ? String(obj.absencesCount)
        : obj.absences !== undefined
          ? String(obj.absences)
          : "",
    );

    const details = normalizeJsonDetails(obj.details ?? obj.dates ?? obj.sessionsDetails);
    records.push(
      buildRecord(
        courseCode || courseName,
        courseName,
        totalSessions,
        absencesCount,
        details,
        nowMs,
      ),
    );
  }

  if (records.length === 0) {
    throw new PortalError("PARSE_MISMATCH", "Pooya attendance JSON contained no valid course rows");
  }

  return records;
}

/**
 * Parses Pooya student attendance summary (HTML table or JSON) into normalized
 * per-course records with deterministic `rowHash`.
 */
export function parsePooyaAttendance(
  raw: string,
  nowMs: number = Date.now(),
): AttendanceCourseRecord[] {
  const trimmed = raw.trim();
  if (!trimmed) {
    throw new PortalError("PARSE_MISMATCH", "Pooya attendance payload is empty");
  }

  if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
    return parseAttendanceJson(trimmed, nowMs);
  }

  if (looksLikeMaintenanceOrErrorPage(raw)) {
    throw new PortalError("PARSE_MISMATCH", "Pooya attendance table not found");
  }

  const tables = extractHtmlTables(raw);
  const found = findAttendanceTable(tables);
  if (!found) {
    throw new PortalError("PARSE_MISMATCH", "Pooya attendance table not found");
  }

  const { table, headerRowIndex, columns } = found;
  const rows = expandTableDataRows(table, headerRowIndex);
  const records: AttendanceCourseRecord[] = [];

  for (const row of rows) {
    const courseName = normalizeText(row[columns.courseName!]);
    if (!courseName || EMPTY_VALUE_RE.test(courseName)) continue;

    const rawCode =
      columns.courseCode !== undefined ? normalizeText(row[columns.courseCode]) : "";
    const courseCode = rawCode && !EMPTY_VALUE_RE.test(rawCode) ? rawCode : courseName;

    const totalSessions =
      columns.totalSessions !== undefined
        ? parseNonNegativeInt(row[columns.totalSessions])
        : 0;
    const absencesCount =
      columns.absencesCount !== undefined
        ? parseNonNegativeInt(row[columns.absencesCount])
        : 0;
    const details =
      columns.details !== undefined
        ? parseSessionDetailsFromText(row[columns.details] ?? "")
        : [];

    records.push(
      buildRecord(courseCode, courseName, totalSessions, absencesCount, details, nowMs),
    );
  }

  return records;
}

function isAbsentSession(detail: AttendanceSessionDetail): boolean {
  return !/(?:حاضر|present)/i.test(normalizeText(detail.status));
}

export function extractAbsentDateSet(record: AttendanceCourseRecord | undefined): Set<string> {
  const dates = new Set<string>();
  if (!record) return dates;
  for (const d of record.details) {
    if (d.date && isAbsentSession(d)) {
      dates.add(d.date);
    }
  }
  return dates;
}

/**
 * Computes new absence alerts between Pooya attendance snapshots.
 * When `initialized === false` (baseline bootstrap), emits zero alerts to prevent spam.
 */
export function diffPooyaAttendance(
  prev: AttendanceCourseRecord[],
  next: AttendanceCourseRecord[],
  initialized: boolean,
  warningThreshold: number,
): AttendanceDiffResult {
  if (!initialized) {
    return { records: next, alerts: [] };
  }

  const prevByKey = new Map<string, AttendanceCourseRecord>();
  for (const rec of prev) {
    prevByKey.set(rec.courseCode || rec.courseName, rec);
  }

  const alerts: AttendanceAbsenceAlert[] = [];

  for (const rec of next) {
    const key = rec.courseCode || rec.courseName;
    const previous = prevByKey.get(key);
    const previousAbsences = previous ? previous.absencesCount : 0;
    const currentAbsences = rec.absencesCount;

    const prevAbsentDates = extractAbsentDateSet(previous);
    const newAbsentDates: string[] = [];
    const seenNewDates = new Set<string>();
    for (const detail of rec.details) {
      if (
        detail.date &&
        isAbsentSession(detail) &&
        !prevAbsentDates.has(detail.date) &&
        !seenNewDates.has(detail.date)
      ) {
        seenNewDates.add(detail.date);
        newAbsentDates.push(detail.date);
      }
    }

    if (currentAbsences > previousAbsences || newAbsentDates.length > 0) {
      alerts.push({
        courseCode: rec.courseCode,
        courseName: rec.courseName,
        previousAbsences,
        currentAbsences,
        addedAbsences: Math.max(0, currentAbsences - previousAbsences),
        newAbsentDates,
        totalSessions: rec.totalSessions,
        warningThreshold,
        nearLimit: currentAbsences >= warningThreshold - 1,
        exceededLimit: currentAbsences >= warningThreshold,
      });
    }
  }

  return { records: next, alerts };
}
