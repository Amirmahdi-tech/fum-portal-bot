import { normalizeFa, toEnglishDigits } from "../../lib/text";
import type { PooyaGradeItem } from "../../types/domain";
import { PortalError } from "../errors";
import {
  extractHtmlTables,
  looksLikeMaintenanceOrErrorPage,
  type ParsedRow,
  type ParsedTable,
} from "../html-sax";

export const POOYA_GRADE_ITEMS_URL = "https://pooya.um.ac.ir/educ/stu_portal/GradeItems.php";

export interface GradeChange {
  type: "new" | "updated";
  item: PooyaGradeItem;
  previousGrade: string | null;
}

export interface GradeDiffResult {
  items: PooyaGradeItem[];
  changes: GradeChange[];
}

interface ColumnMap {
  course?: number;
  instructor?: number;
  title?: number;
  category?: number;
  maxGrade?: number;
  grade?: number;
}

function mapGradeColumns(row: ParsedRow): ColumnMap | null {
  const map: ColumnMap = {};
  let courseOrTitleCol = -1;
  let gradeOrMaxCol = -1;

  for (let i = 0; i < row.cells.length; i++) {
    const h = normalizeFa(toEnglishDigits(row.cells[i]!.text));
    if (!h || h.length > 50) continue;

    if (h.includes("درس") && map.course === undefined) {
      map.course = i;
      if (courseOrTitleCol === -1) courseOrTitleCol = i;
    } else if (h.includes("عنوان") && map.title === undefined) {
      map.title = i;
      if (courseOrTitleCol === -1) courseOrTitleCol = i;
    } else if (h.includes("استاد") && map.instructor === undefined) {
      map.instructor = i;
    } else if (h.includes("دسته") && map.category === undefined) {
      map.category = i;
    } else if (h.includes("بارم") && map.maxGrade === undefined) {
      map.maxGrade = i;
      if (gradeOrMaxCol === -1) gradeOrMaxCol = i;
    } else if (h.includes("نمره") && !h.includes("حداکثر") && map.grade === undefined) {
      map.grade = i;
      if (gradeOrMaxCol === -1) gradeOrMaxCol = i;
    }
  }

  if (
    courseOrTitleCol !== -1 &&
    gradeOrMaxCol !== -1 &&
    courseOrTitleCol !== gradeOrMaxCol
  ) {
    return map;
  }
  return null;
}

function findGradeTable(
  tables: ParsedTable[],
): { table: ParsedTable; headerRowIndex: number; columns: ColumnMap } | null {
  for (const table of tables) {
    for (let i = 0; i < table.rows.length; i++) {
      const row = table.rows[i]!;
      if (row.cells.length < 4) continue;
      const columns = mapGradeColumns(row);
      if (columns) {
        return { table, headerRowIndex: i, columns };
      }
    }
  }
  return null;
}

function normalizeNumericGrade(raw: string): string | null {
  const cleaned = normalizeFa(toEnglishDigits(raw)).replace(/\u066B/g, ".").trim();
  if (!cleaned || cleaned === "-" || cleaned === "—" || cleaned === "–") {
    return null;
  }
  return /^-?\d+(?:\.\d+)?$/.test(cleaned) ? cleaned : null;
}

function normalizeOptionalMaxGrade(raw: string): string | null {
  const cleaned = normalizeFa(toEnglishDigits(raw)).replace(/\u066B/g, ".").trim();
  if (!cleaned || cleaned === "-" || cleaned === "—" || cleaned === "–") {
    return null;
  }
  return cleaned;
}

/** Deterministic synchronous 64-bit FNV-1a hex hash across all grade item fields. */
function computeRowHash(parts: readonly (string | null)[]): string {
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

/**
 * Parses Pooya `GradeItems.php` continuous assessment gradebook table.
 * Returns `[]` when an authenticated table has headers and zero data rows,
 * and throws `PortalError("PARSE_MISMATCH")` when the gradebook table is missing.
 */
export function parsePooyaGrades(html: string, nowMs: number = Date.now()): PooyaGradeItem[] {
  if (looksLikeMaintenanceOrErrorPage(html)) {
    throw new PortalError("PARSE_MISMATCH", "Pooya gradebook table not found");
  }

  const tables = extractHtmlTables(html);
  const found = findGradeTable(tables);
  if (!found) {
    throw new PortalError("PARSE_MISMATCH", "Pooya gradebook table not found");
  }

  const { table, headerRowIndex, columns } = found;
  const items: PooyaGradeItem[] = [];

  const readCell = (row: ParsedRow, idx: number | undefined): string => {
    if (idx === undefined || idx < 0 || idx >= row.cells.length) return "";
    return normalizeFa(toEnglishDigits(row.cells[idx]!.text));
  };

  for (let rowIdx = headerRowIndex + 1; rowIdx < table.rows.length; rowIdx++) {
    const row = table.rows[rowIdx]!;
    if (row.cells.length < 5) continue;

    const courseName = readCell(row, columns.course);
    const title = readCell(row, columns.title);
    if (!courseName && !title) continue;

    const instructor = readCell(row, columns.instructor) || null;
    const category = readCell(row, columns.category) || null;
    const maxGrade = normalizeOptionalMaxGrade(readCell(row, columns.maxGrade));
    const gradeValue = normalizeNumericGrade(readCell(row, columns.grade));

    const itemKey = normalizeFa(toEnglishDigits(`${courseName}_${title}_${category ?? ""}`)).replace(
      /[\s\-_.]+/g,
      "_",
    );

    const rowHash = computeRowHash([
      itemKey,
      courseName,
      instructor,
      title,
      category,
      maxGrade,
      gradeValue,
    ]);

    items.push({
      itemKey,
      courseName,
      instructor,
      title,
      category,
      maxGrade,
      gradeValue,
      rowHash,
      updatedAt: nowMs,
    });
  }

  return items;
}

/**
 * Computes newly published and updated grade notifications between snapshots.
 * When `initialized === false` (baseline bootstrap), returns zero changes to prevent alert spam.
 */
export function diffPooyaGrades(
  prev: PooyaGradeItem[],
  next: PooyaGradeItem[],
  initialized: boolean,
): GradeDiffResult {
  if (!initialized) {
    return { items: next, changes: [] };
  }

  const prevByKey = new Map<string, PooyaGradeItem>();
  for (const item of prev) {
    prevByKey.set(item.itemKey, item);
  }

  const changes: GradeChange[] = [];
  for (const item of next) {
    if (item.gradeValue === null) continue;

    const previous = prevByKey.get(item.itemKey);
    if (!previous || previous.gradeValue === null) {
      changes.push({
        type: "new",
        item,
        previousGrade: null,
      });
    } else if (previous.gradeValue !== item.gradeValue) {
      changes.push({
        type: "updated",
        item,
        previousGrade: previous.gradeValue,
      });
    }
  }

  return { items: next, changes };
}
