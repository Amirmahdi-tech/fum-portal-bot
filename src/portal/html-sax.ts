import { Parser } from "htmlparser2";
import { normalizeFa, toEnglishDigits } from "../lib/text";

export interface ParsedCell {
  tag: "td" | "th";
  colspan: number;
  rowspan: number;
  text: string;
  fontTexts: string[];
  spanTitles: string[];
  onclicks: string[];
  links: Array<{ href: string; text: string }>;
  classes: string[];
  textWithoutFontOrSpan: string;
}

export interface ParsedRow {
  cells: ParsedCell[];
  isHeaderRow: boolean;
  text: string;
}

export interface ParsedTable {
  rows: ParsedRow[];
  text: string;
  classes: string[];
}

interface CellState {
  tag: "td" | "th";
  colspan: number;
  rowspan: number;
  classes: string[];
  textParts: string[];
  textWithoutFontOrSpanParts: string[];
  fontTexts: string[];
  fontDepth: number;
  currentFontParts: string[];
  spanDepth: number;
  spanTitles: string[];
  onclicks: string[];
  links: Array<{ href: string; text: string }>;
  currentLink: { href: string; textParts: string[] } | null;
}

interface RowState {
  cells: ParsedCell[];
  currentCell: CellState | null;
}

interface TableState {
  classes: string[];
  rows: ParsedRow[];
  currentRow: RowState | null;
  result: ParsedTable;
}

const BLOCK_CLOSE_TAGS = new Set([
  "p",
  "div",
  "li",
  "tr",
  "td",
  "th",
  "h1",
  "h2",
  "h3",
  "h4",
  "h5",
  "h6",
  "section",
  "article",
  "header",
  "footer",
  "option",
  "blockquote",
  "pre",
  "table",
]);

const CELL_BREAK_OPEN_TAGS = new Set(["br", "hr"]);
const CELL_BREAK_CLOSE_TAGS = new Set(["p", "div", "li", "h1", "h2", "h3", "h4", "h5", "h6"]);

const MAINTENANCE_PATTERNS: readonly RegExp[] = [
  /در\s*حال\s*به[\s\u200C]*روز[\s\u200C]*رسانی/,
  /در\s*حال\s*بروز[\s\u200C]*رسانی/,
  /خطای\s*سیستم/,
  /خطای\s*سرور/,
  /عدم\s*دسترسی/,
  /سرویس\s*در\s*دسترس\s*نیست/,
  /503\s*service/i,
  /\b(?:under|system|site|server|scheduled|down\s+for)\s+maintenance\b/i,
  /\bmaintenance\s+(?:mode|in\s+progress|page)\b/i,
];

function collapseWhitespace(s: string): string {
  return s.replace(/[\s\u00A0]+/g, " ").trim();
}

function parsePositiveIntAttr(raw: string | undefined, fallback = 1): number {
  if (!raw) return fallback;
  const n = Number.parseInt(raw.trim(), 10);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

function parseClassList(raw: string | undefined): string[] {
  if (!raw) return [];
  return raw
    .trim()
    .split(/\s+/)
    .filter((token) => token.length > 0);
}

function finalizeCell(cell: CellState): ParsedCell {
  if (cell.currentFontParts.length > 0) {
    const fontText = collapseWhitespace(cell.currentFontParts.join(""));
    if (fontText) {
      cell.fontTexts.push(fontText);
    }
    cell.currentFontParts = [];
  }
  if (cell.currentLink) {
    cell.links.push({
      href: cell.currentLink.href,
      text: collapseWhitespace(cell.currentLink.textParts.join("")),
    });
    cell.currentLink = null;
  }

  return {
    tag: cell.tag,
    colspan: cell.colspan,
    rowspan: cell.rowspan,
    text: collapseWhitespace(cell.textParts.join("")),
    fontTexts: cell.fontTexts,
    spanTitles: cell.spanTitles,
    onclicks: cell.onclicks,
    links: cell.links,
    classes: cell.classes,
    textWithoutFontOrSpan: collapseWhitespace(cell.textWithoutFontOrSpanParts.join("")),
  };
}

function finalizeRow(row: RowState): ParsedRow {
  if (row.currentCell) {
    row.cells.push(finalizeCell(row.currentCell));
    row.currentCell = null;
  }
  const isHeaderRow = row.cells.length > 0 && row.cells.every((c) => c.tag === "th");
  const text = collapseWhitespace(
    row.cells
      .map((c) => c.text)
      .filter((t) => t.length > 0)
      .join(" "),
  );
  return {
    cells: row.cells,
    isHeaderRow,
    text,
  };
}

function finalizeTable(table: TableState): void {
  if (table.currentRow) {
    table.rows.push(finalizeRow(table.currentRow));
    table.currentRow = null;
  }
  table.result.rows = table.rows;
  table.result.text = collapseWhitespace(
    table.rows
      .map((r) => r.text)
      .filter((t) => t.length > 0)
      .join(" "),
  );
  table.result.classes = table.classes;
}

function appendSpaceToCell(cell: CellState): void {
  cell.textParts.push(" ");
  if (cell.fontDepth === 0 && cell.spanDepth === 0) {
    cell.textWithoutFontOrSpanParts.push(" ");
  }
  if (cell.fontDepth > 0) {
    cell.currentFontParts.push(" ");
  }
  if (cell.currentLink) {
    cell.currentLink.textParts.push(" ");
  }
}

/**
 * Single-pass streaming `htmlparser2` table extractor.
 * Uses an explicit table stack so nested tables never corrupt outer rows or cells,
 * ignores `<script>`/`<style>` blocks, and extracts Pooya cell metadata.
 */
export function extractHtmlTables(html: string): ParsedTable[] {
  const allTables: ParsedTable[] = [];
  const tableStack: TableState[] = [];
  let skipDepth = 0;

  const parser = new Parser(
    {
      onopentag(name, attribs) {
        const tag = name.toLowerCase();
        if (tag === "script" || tag === "style") {
          skipDepth += 1;
          return;
        }
        if (skipDepth > 0) return;

        if (tag === "table") {
          const result: ParsedTable = { rows: [], text: "", classes: [] };
          allTables.push(result);
          tableStack.push({
            classes: parseClassList(attribs.class),
            rows: [],
            currentRow: null,
            result,
          });
          return;
        }

        const topTable = tableStack[tableStack.length - 1];
        if (!topTable) return;

        if (tag === "tr") {
          if (topTable.currentRow) {
            topTable.rows.push(finalizeRow(topTable.currentRow));
          }
          topTable.currentRow = { cells: [], currentCell: null };
          return;
        }

        if (tag === "td" || tag === "th") {
          if (!topTable.currentRow) {
            topTable.currentRow = { cells: [], currentCell: null };
          }
          if (topTable.currentRow.currentCell) {
            topTable.currentRow.cells.push(finalizeCell(topTable.currentRow.currentCell));
          }
          const onclicks: string[] = [];
          const onclick = attribs.onclick ? collapseWhitespace(attribs.onclick) : "";
          if (onclick) {
            onclicks.push(onclick);
          }
          topTable.currentRow.currentCell = {
            tag,
            colspan: parsePositiveIntAttr(attribs.colspan, 1),
            rowspan: parsePositiveIntAttr(attribs.rowspan, 1),
            classes: parseClassList(attribs.class),
            textParts: [],
            textWithoutFontOrSpanParts: [],
            fontTexts: [],
            fontDepth: 0,
            currentFontParts: [],
            spanDepth: 0,
            spanTitles: [],
            onclicks,
            links: [],
            currentLink: null,
          };
          return;
        }

        const cell = topTable.currentRow?.currentCell;
        if (!cell) return;

        const descOnclick = attribs.onclick ? collapseWhitespace(attribs.onclick) : "";
        if (descOnclick) {
          cell.onclicks.push(descOnclick);
        }

        if (tag === "font") {
          cell.fontDepth += 1;
        } else if (tag === "span") {
          cell.spanDepth += 1;
          const title = attribs.title ? collapseWhitespace(attribs.title) : "";
          if (title) {
            cell.spanTitles.push(title);
          }
        } else if (tag === "a" && attribs.href !== undefined && !cell.currentLink) {
          cell.currentLink = {
            href: collapseWhitespace(attribs.href),
            textParts: [],
          };
        } else if (CELL_BREAK_OPEN_TAGS.has(tag)) {
          appendSpaceToCell(cell);
        }
      },
      ontext(data) {
        if (skipDepth > 0) return;
        const cell = tableStack[tableStack.length - 1]?.currentRow?.currentCell;
        if (!cell) return;

        cell.textParts.push(data);
        if (cell.fontDepth === 0 && cell.spanDepth === 0) {
          cell.textWithoutFontOrSpanParts.push(data);
        }
        if (cell.fontDepth > 0) {
          cell.currentFontParts.push(data);
        }
        if (cell.currentLink) {
          cell.currentLink.textParts.push(data);
        }
      },
      onclosetag(name) {
        const tag = name.toLowerCase();
        if (tag === "script" || tag === "style") {
          skipDepth = Math.max(0, skipDepth - 1);
          return;
        }
        if (skipDepth > 0) return;

        const topTable = tableStack[tableStack.length - 1];
        if (!topTable) return;

        if (tag === "table") {
          finalizeTable(topTable);
          tableStack.pop();
          return;
        }

        if (tag === "tr") {
          if (topTable.currentRow) {
            topTable.rows.push(finalizeRow(topTable.currentRow));
            topTable.currentRow = null;
          }
          return;
        }

        if (tag === "td" || tag === "th") {
          if (topTable.currentRow?.currentCell) {
            topTable.currentRow.cells.push(finalizeCell(topTable.currentRow.currentCell));
            topTable.currentRow.currentCell = null;
          }
          return;
        }

        const cell = topTable.currentRow?.currentCell;
        if (!cell) return;

        if (tag === "font" && cell.fontDepth > 0) {
          cell.fontDepth -= 1;
          if (cell.fontDepth === 0) {
            const fontText = collapseWhitespace(cell.currentFontParts.join(""));
            if (fontText) {
              cell.fontTexts.push(fontText);
            }
            cell.currentFontParts = [];
          }
        } else if (tag === "span" && cell.spanDepth > 0) {
          cell.spanDepth -= 1;
        } else if (tag === "a" && cell.currentLink) {
          cell.links.push({
            href: cell.currentLink.href,
            text: collapseWhitespace(cell.currentLink.textParts.join("")),
          });
          cell.currentLink = null;
        } else if (CELL_BREAK_CLOSE_TAGS.has(tag)) {
          appendSpaceToCell(cell);
        }
      },
    },
    { decodeEntities: true },
  );

  parser.write(html);
  parser.end();

  while (tableStack.length > 0) {
    const remaining = tableStack.pop()!;
    finalizeTable(remaining);
  }

  return allTables;
}

/** Single-pass `htmlparser2` visible text extractor skipping `<script>` and `<style>`. */
export function extractVisibleText(html: string): string {
  const parts: string[] = [];
  let skipDepth = 0;

  const parser = new Parser(
    {
      onopentag(name) {
        const tag = name.toLowerCase();
        if (tag === "script" || tag === "style") {
          skipDepth += 1;
          return;
        }
        if (skipDepth === 0 && CELL_BREAK_OPEN_TAGS.has(tag)) {
          parts.push(" ");
        }
      },
      ontext(data) {
        if (skipDepth === 0) {
          parts.push(data);
        }
      },
      onclosetag(name) {
        const tag = name.toLowerCase();
        if (tag === "script" || tag === "style") {
          skipDepth = Math.max(0, skipDepth - 1);
          return;
        }
        if (skipDepth === 0 && BLOCK_CLOSE_TAGS.has(tag)) {
          parts.push(" ");
        }
      },
    },
    { decodeEntities: true },
  );

  parser.write(html);
  parser.end();

  return collapseWhitespace(parts.join(""));
}

/** Extracts `<input type="hidden" name="..." value="...">` pairs (e.g. `EduYear`, `semester`). */
export function extractHiddenInputs(html: string): Record<string, string> {
  const result: Record<string, string> = {};
  let skipDepth = 0;

  const parser = new Parser(
    {
      onopentag(name, attribs) {
        const tag = name.toLowerCase();
        if (tag === "script" || tag === "style") {
          skipDepth += 1;
          return;
        }
        if (skipDepth > 0 || tag !== "input") return;

        const inputType = (attribs.type ?? "").trim().toLowerCase();
        const inputName = attribs.name?.trim();
        if (inputType === "hidden" && inputName) {
          result[inputName] = attribs.value ?? "";
        }
      },
      onclosetag(name) {
        const tag = name.toLowerCase();
        if (tag === "script" || tag === "style") {
          skipDepth = Math.max(0, skipDepth - 1);
        }
      },
    },
    { decodeEntities: true },
  );

  parser.write(html);
  parser.end();

  return result;
}

/** Detects FUM/Pooya maintenance and server error pages across Persian/Arabic/English variants. */
export function looksLikeMaintenanceOrErrorPage(html: string): boolean {
  const normalized = normalizeFa(toEnglishDigits(extractVisibleText(html)));
  if (!normalized) return false;
  if (MAINTENANCE_PATTERNS.some((pattern) => pattern.test(normalized))) {
    return true;
  }
  return normalized.length < 500 && /\bmaintenance\b/i.test(normalized);
}
