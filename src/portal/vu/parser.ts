import { Parser } from "htmlparser2";
import { parsePersianDateTime } from "../../lib/jalali";
import { cleanText, normalizeFa, toEnglishDigits } from "../../lib/text";
import type { SubmissionStatus } from "../../types/domain";
import { PortalError } from "../errors";
import {
  extractHtmlTables,
  extractVisibleText,
  looksLikeMaintenanceOrErrorPage,
  type ParsedCell,
  type ParsedRow,
  type ParsedTable,
} from "../html-sax";

export const TRACKED_VU_MODULE_TYPES = new Set<string>([
  "assign",
  "quiz",
  "resource",
  "folder",
  "url",
  "page",
]);

export interface VuParsedActivity {
  cmid: string;
  moduleType: string;
  title: string;
  url: string;
  sectionName: string;
  inlineDueAt: number | null;
  inlineOpensAt: number | null;
}

export interface VuAssignSubmissionRow {
  cmid: string;
  url: string;
  title: string;
  dueText: string;
  dueAt: number | null;
  submissionStatus: SubmissionStatus;
  gradeText: string;
}

export interface VuActivityDates {
  opensAt: number | null;
  dueAt: number | null;
}

const DEFAULT_VU_BASE_URL = "https://vu.um.ac.ir/";

const BLOCK_BREAK_TAGS = new Set([
  "div",
  "p",
  "li",
  "tr",
  "dd",
  "dt",
  "br",
  "hr",
  "h1",
  "h2",
  "h3",
  "h4",
  "h5",
  "h6",
]);

const OPEN_LABEL_RE =
  /^(?:باز\s*شد(?:ه)?|باز\s*می[\s\u200C]*شود|شروع\s*آزمون|زمان\s*شروع|تاریخ\s*شروع|opens?|opened?)$/i;
const DUE_LABEL_RE =
  /^(?:مهلت(?:\s*(?:تحویل|ارسال))?|بسته\s*می[\s\u200C]*شود|بسته\s*شد|پایان\s*آزمون|زمان\s*پایان|تاریخ\s*پایان|due|closes?|closed?)$/i;
const DATE_LABEL_SCAN_RE =
  /(باز\s*شد(?:ه)?|باز\s*می[\s\u200C]*شود|شروع\s*آزمون|زمان\s*شروع|تاریخ\s*شروع|opens?|opened?|مهلت(?:\s*(?:تحویل|ارسال))?|بسته\s*می[\s\u200C]*شود|بسته\s*شد|پایان\s*آزمون|زمان\s*پایان|تاریخ\s*پایان|due|closes?|closed?)\s*:\s*/gi;

function parseClassList(raw: string | undefined): string[] {
  if (!raw) return [];
  return raw
    .trim()
    .split(/\s+/)
    .filter((token) => token.length > 0);
}

function hasClass(classes: readonly string[], target: string): boolean {
  const lower = target.toLowerCase();
  return classes.some((cls) => cls.toLowerCase() === lower);
}

function normalizeText(raw: string): string {
  return normalizeFa(toEnglishDigits(cleanText(raw)));
}

function resolveUrl(href: string, baseUrl: string): string | null {
  const trimmed = href.trim();
  if (!trimmed || trimmed.startsWith("#") || /^javascript:/i.test(trimmed)) {
    return null;
  }
  try {
    return new URL(trimmed, baseUrl).toString();
  } catch {
    return null;
  }
}

/** Extracts Moodle numeric `id` query parameter (`cmid` or `courseId`) from a URL. */
export function extractCmidFromUrl(url: string): string | null {
  if (!url) return null;
  try {
    const parsed = new URL(url, DEFAULT_VU_BASE_URL);
    const id = parsed.searchParams.get("id")?.trim();
    if (id && /^\d+$/.test(id)) {
      return id;
    }
  } catch {
    // Fall back to query regex below
  }
  const match = url.match(/[?&]id=(\d+)(?:&|#|$)/);
  return match?.[1] ?? null;
}

function extractDatesFromText(rawText: string): VuActivityDates {
  const normalized = normalizeFa(toEnglishDigits(rawText));
  if (!normalized) {
    return { opensAt: null, dueAt: null };
  }

  let opensAt: number | null = null;
  let dueAt: number | null = null;

  const lines = normalized
    .split(/\r?\n+/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);

  for (const line of lines) {
    const matches = Array.from(line.matchAll(DATE_LABEL_SCAN_RE));
    for (let i = 0; i < matches.length; i++) {
      const m = matches[i]!;
      const label = (m[1] ?? "").trim();
      const valueStart = (m.index ?? 0) + m[0].length;
      const valueEnd = i + 1 < matches.length ? (matches[i + 1]!.index ?? line.length) : line.length;
      const value = line.slice(valueStart, valueEnd).trim();
      if (!value) continue;

      const parsedMs = parsePersianDateTime(value);
      if (parsedMs === null) continue;

      if (OPEN_LABEL_RE.test(label) && opensAt === null) {
        opensAt = parsedMs;
      } else if (DUE_LABEL_RE.test(label) && dueAt === null) {
        dueAt = parsedMs;
      }
    }
  }

  return { opensAt, dueAt };
}

/**
 * Fallback dashboard course extractor for `<a href*="/course/view.php?id=">`,
 * excluding Moodle site course `id=1` and deduplicating by `courseId`.
 */
export function parseVuDashboardCourseLinks(
  html: string,
  pageUrl: string,
): Array<{ courseId: string; title: string; url: string }> {
  const byId = new Map<string, { courseId: string; title: string; url: string }>();
  let skipDepth = 0;
  let activeLink: { courseId: string; url: string; fallbackTitle: string; parts: string[] } | null =
    null;

  const parser = new Parser(
    {
      onopentag(name, attribs) {
        const tag = name.toLowerCase();
        if (tag === "script" || tag === "style") {
          skipDepth += 1;
          return;
        }
        if (skipDepth > 0) return;

        if (tag === "a" && attribs.href && !activeLink) {
          const resolved = resolveUrl(attribs.href, pageUrl);
          if (!resolved) return;
          try {
            const parsed = new URL(resolved);
            if (!parsed.pathname.endsWith("/course/view.php")) return;
            const courseId = parsed.searchParams.get("id")?.trim();
            if (!courseId || !/^\d+$/.test(courseId) || courseId === "1") return;
            parsed.hash = "";
            activeLink = {
              courseId,
              url: parsed.toString(),
              fallbackTitle: attribs.title ?? attribs["aria-label"] ?? "",
              parts: [],
            };
          } catch {
            // Ignore malformed URL
          }
        }
      },
      ontext(data) {
        if (skipDepth === 0 && activeLink) {
          activeLink.parts.push(data);
        }
      },
      onclosetag(name) {
        const tag = name.toLowerCase();
        if (tag === "script" || tag === "style") {
          skipDepth = Math.max(0, skipDepth - 1);
          return;
        }
        if (skipDepth > 0) return;

        if (tag === "a" && activeLink) {
          const rawTitle = activeLink.parts.join(" ").trim() || activeLink.fallbackTitle;
          const title = normalizeText(rawTitle);
          const existing = byId.get(activeLink.courseId);
          if (!existing || (!existing.title && title)) {
            byId.set(activeLink.courseId, {
              courseId: activeLink.courseId,
              title,
              url: activeLink.url,
            });
          }
          activeLink = null;
        }
      },
    },
    { decodeEntities: true },
  );

  parser.write(html);
  parser.end();

  return Array.from(byId.values());
}

interface ActivityState {
  liDepth: number;
  cmid: string | null;
  moduleType: string | null;
  activityNameAttr: string;
  sectionName: string;
  instanceNameTagStack: string[];
  instanceNameParts: string[];
  accessHideTagStack: string[];
  datesRegionTagStack: string[];
  dateTextParts: string[];
  links: Array<{ href: string; isModuleLink: boolean; textParts: string[] }>;
  currentLink: { href: string; isModuleLink: boolean; textParts: string[] } | null;
}

function pushToRegionStack(stack: string[], tag: string, matched: boolean): void {
  if (matched || stack.length > 0) {
    stack.push(tag);
  }
}

function popFromRegionStack(stack: string[], tag: string): boolean {
  if (stack.length === 0) return false;
  const idx = stack.lastIndexOf(tag);
  if (idx !== -1) {
    stack.length = idx;
    return true;
  }
  return false;
}

function extractModuleTypeFromClasses(classes: readonly string[]): string | null {
  for (const cls of classes) {
    const match = cls.match(/^modtype[_-](\w+)$/i);
    if (match?.[1]) {
      return match[1].toLowerCase();
    }
  }
  return null;
}

function extractModuleTypeFromUrl(url: string): string | null {
  const match = url.match(/\/mod\/([a-z0-9_]+)\//i);
  return match?.[1] ? match[1].toLowerCase() : null;
}

/**
 * Single-pass `htmlparser2` SAX parser for Moodle 4.x `vu.um.ac.ir` course pages.
 * Tracks section headings, extracts activities matching `TRACKED_VU_MODULE_TYPES`
 * (excluding `modtype_forum`, labels, etc.), and throws `PortalError("PARSE_MISMATCH")`
 * on maintenance/error pages or missing Moodle course containers.
 */
export function parseVuCourseActivities(html: string, courseUrl: string): VuParsedActivity[] {
  if (looksLikeMaintenanceOrErrorPage(html)) {
    throw new PortalError("PARSE_MISMATCH", "VU course page appears to be maintenance or error", {
      url: courseUrl,
    });
  }

  let hasCourseContainer = false;
  let skipDepth = 0;
  let currentSectionName = "";
  let sectionTitleTag: string | null = null;
  let sectionTitleDepth = 0;
  let sectionTitleParts: string[] = [];
  let currentActivity: ActivityState | null = null;
  const activitiesByCmid = new Map<string, VuParsedActivity>();

  const finalizeActivity = (act: ActivityState): void => {
    const primaryLink =
      act.links.find((l) => l.isModuleLink) ?? act.links[0] ?? null;

    const resolvedUrl = primaryLink ? resolveUrl(primaryLink.href, courseUrl) : null;
    const moduleType =
      act.moduleType ?? (resolvedUrl ? extractModuleTypeFromUrl(resolvedUrl) : null);

    if (!moduleType || !TRACKED_VU_MODULE_TYPES.has(moduleType)) {
      return;
    }
    if (resolvedUrl && /\/mod\/forum\//i.test(resolvedUrl)) {
      return;
    }

    const cmid = act.cmid ?? (resolvedUrl ? extractCmidFromUrl(resolvedUrl) : null);
    if (!cmid) {
      return;
    }

    let finalUrl = resolvedUrl;
    if (!finalUrl) {
      try {
        const origin = new URL(courseUrl, DEFAULT_VU_BASE_URL).origin;
        finalUrl = `${origin}/mod/${moduleType}/view.php?id=${cmid}`;
      } catch {
        return;
      }
    }

    const title = normalizeText(
      act.activityNameAttr ||
        act.instanceNameParts.join("") ||
        (primaryLink ? primaryLink.textParts.join("") : ""),
    );
    if (!title) {
      return;
    }

    const dates = extractDatesFromText(act.dateTextParts.join(""));

    if (!activitiesByCmid.has(cmid)) {
      activitiesByCmid.set(cmid, {
        cmid,
        moduleType,
        title,
        url: finalUrl,
        sectionName: act.sectionName,
        inlineDueAt: dates.dueAt,
        inlineOpensAt: dates.opensAt,
      });
    }
  };

  const parser = new Parser(
    {
      onopentag(name, attribs) {
        const tag = name.toLowerCase();
        if (tag === "script" || tag === "style") {
          skipDepth += 1;
          return;
        }
        if (skipDepth > 0) return;

        const classes = parseClassList(attribs.class);

        if (
          attribs.id === "region-main" ||
          hasClass(classes, "course-content") ||
          (tag === "ul" && attribs["data-for"] === "cmlist") ||
          (tag === "section" && hasClass(classes, "main")) ||
          (tag === "li" &&
            (hasClass(classes, "activity") ||
              classes.some((c) => /^modtype[_-]\w+/i.test(c))))
        ) {
          hasCourseContainer = true;
        }

        if (currentActivity) {
          if (tag === "li") {
            currentActivity.liDepth += 1;
          }
          pushToRegionStack(
            currentActivity.accessHideTagStack,
            tag,
            hasClass(classes, "accesshide") ||
              hasClass(classes, "sr-only") ||
              hasClass(classes, "visually-hidden"),
          );
          if (attribs["data-activityname"] && !currentActivity.activityNameAttr) {
            currentActivity.activityNameAttr = attribs["data-activityname"];
          }
          pushToRegionStack(
            currentActivity.instanceNameTagStack,
            tag,
            hasClass(classes, "instancename") || hasClass(classes, "activityname"),
          );
          const inDatesBefore = currentActivity.datesRegionTagStack.length > 0;
          pushToRegionStack(
            currentActivity.datesRegionTagStack,
            tag,
            attribs["data-region"] === "activity-dates" || hasClass(classes, "activity-dates"),
          );
          if (inDatesBefore && BLOCK_BREAK_TAGS.has(tag)) {
            currentActivity.dateTextParts.push("\n");
          }
          if (tag === "a" && attribs.href && !currentActivity.currentLink) {
            currentActivity.currentLink = {
              href: attribs.href,
              isModuleLink: /\/mod\/[a-z0-9_]+\//i.test(attribs.href),
              textParts: [],
            };
          }
          return;
        }

        if (
          tag === "li" &&
          (hasClass(classes, "activity") || classes.some((c) => /^modtype[_-]\w+/i.test(c)))
        ) {
          const attrId = attribs["data-id"]?.trim();
          const idMatch = attribs.id?.match(/^module-(\d+)$/i);
          const cmid =
            attrId && /^\d+$/.test(attrId) ? attrId : (idMatch?.[1] ?? null);

          currentActivity = {
            liDepth: 1,
            cmid,
            moduleType: extractModuleTypeFromClasses(classes),
            activityNameAttr: "",
            sectionName: currentSectionName,
            instanceNameTagStack: [],
            instanceNameParts: [],
            accessHideTagStack: [],
            datesRegionTagStack: [],
            dateTextParts: [],
            links: [],
            currentLink: null,
          };
          return;
        }

        if (tag === "li" && hasClass(classes, "section")) {
          const fallbackSection = attribs["data-sectionname"] ?? attribs["aria-label"] ?? "";
          if (fallbackSection) {
            currentSectionName = normalizeText(fallbackSection);
          }
        }

        if (sectionTitleTag !== null) {
          if (tag === sectionTitleTag) {
            sectionTitleDepth += 1;
          }
        } else if (hasClass(classes, "sectionname") || tag === "h3") {
          sectionTitleTag = tag;
          sectionTitleDepth = 1;
          sectionTitleParts = [];
        }
      },
      ontext(data) {
        if (skipDepth > 0) return;

        if (currentActivity) {
          if (currentActivity.datesRegionTagStack.length > 0) {
            currentActivity.dateTextParts.push(data);
          }
          if (currentActivity.accessHideTagStack.length === 0) {
            if (currentActivity.instanceNameTagStack.length > 0) {
              currentActivity.instanceNameParts.push(data);
            }
            if (currentActivity.currentLink) {
              currentActivity.currentLink.textParts.push(data);
            }
          }
          return;
        }

        if (sectionTitleTag !== null) {
          sectionTitleParts.push(data);
        }
      },
      onclosetag(name) {
        const tag = name.toLowerCase();
        if (tag === "script" || tag === "style") {
          skipDepth = Math.max(0, skipDepth - 1);
          return;
        }
        if (skipDepth > 0) return;

        if (currentActivity) {
          if (
            currentActivity.datesRegionTagStack.length > 0 &&
            BLOCK_BREAK_TAGS.has(tag)
          ) {
            currentActivity.dateTextParts.push("\n");
          }
          if (tag === "a" && currentActivity.currentLink) {
            currentActivity.links.push(currentActivity.currentLink);
            currentActivity.currentLink = null;
          }
          popFromRegionStack(currentActivity.datesRegionTagStack, tag);
          popFromRegionStack(currentActivity.accessHideTagStack, tag);
          popFromRegionStack(currentActivity.instanceNameTagStack, tag);

          if (tag === "li") {
            currentActivity.liDepth -= 1;
            if (currentActivity.liDepth === 0) {
              finalizeActivity(currentActivity);
              currentActivity = null;
            }
          }
          return;
        }

        if (sectionTitleTag !== null && tag === sectionTitleTag) {
          sectionTitleDepth -= 1;
          if (sectionTitleDepth === 0) {
            const nameText = normalizeText(sectionTitleParts.join(""));
            if (nameText) {
              currentSectionName = nameText;
            }
            sectionTitleTag = null;
            sectionTitleParts = [];
          }
        }
      },
    },
    { decodeEntities: true },
  );

  parser.write(html);
  parser.end();

  if (!hasCourseContainer) {
    throw new PortalError("PARSE_MISMATCH", "Moodle course container not found", {
      url: courseUrl,
    });
  }

  return Array.from(activitiesByCmid.values());
}

interface AssignColumns {
  title: number;
  due?: number;
  submission?: number;
  grade?: number;
}

function mapAssignIndexColumns(row: ParsedRow): AssignColumns | null {
  let title = -1;
  let due = -1;
  let submission = -1;
  let grade = -1;

  for (let i = 0; i < row.cells.length; i++) {
    const h = normalizeText(row.cells[i]!.text).toLowerCase();
    if (!h || h.length > 60) continue;

    // Match "due" FIRST because Persian "مهلت تحویل" contains "تحویل"!
    if (due === -1 && /due|مهلت|بسته|close|پایان/.test(h)) {
      due = i;
    } else if (title === -1 && /^(?:نام|name|assignment|تکلیف|عنوان)$/.test(h)) {
      title = i;
    } else if (title === -1 && /name|assignment|تکلیف|تکالیف|عنوان/.test(h)) {
      title = i;
    } else if (grade === -1 && /grade|نمره/.test(h)) {
      grade = i;
    }
  }

  for (let i = 0; i < row.cells.length; i++) {
    if (i === due || i === title || i === grade) continue;
    const h = normalizeText(row.cells[i]!.text).toLowerCase();
    if (!h || h.length > 60) continue;

    if (/submission|ارسال|وضعیت/.test(h)) {
      submission = i;
      break;
    }
  }

  if (submission === -1) {
    for (let i = 0; i < row.cells.length; i++) {
      if (i === due || i === title || i === grade) continue;
      const h = normalizeText(row.cells[i]!.text).toLowerCase();
      if (!h || h.length > 60) continue;
      if (/تحویل/.test(h)) {
        submission = i;
        break;
      }
    }
  }

  if (title === -1 || (due === -1 && submission === -1)) {
    return null;
  }

  return {
    title,
    due: due === -1 ? undefined : due,
    submission: submission === -1 ? undefined : submission,
    grade: grade === -1 ? undefined : grade,
  };
}

function findAssignIndexTable(
  tables: ParsedTable[],
): { table: ParsedTable; headerRowIndex: number; columns: AssignColumns } | null {
  const ordered = [
    ...tables.filter((t) => hasClass(t.classes, "generaltable")),
    ...tables.filter((t) => !hasClass(t.classes, "generaltable")),
  ];

  for (const table of ordered) {
    for (let i = 0; i < table.rows.length; i++) {
      const row = table.rows[i]!;
      if (row.cells.length < 2) continue;
      const columns = mapAssignIndexColumns(row);
      if (columns) {
        return { table, headerRowIndex: i, columns };
      }
    }
  }
  return null;
}

function classifySubmission(cell: ParsedCell | undefined): SubmissionStatus {
  if (!cell) return "unknown";

  if (hasClass(cell.classes, "submissionstatussubmitted")) {
    return "submitted";
  }
  if (hasClass(cell.classes, "submissionstatusdraft")) {
    return "draft";
  }

  const normalized = normalizeText(cell.text).toLowerCase();
  if (!normalized) return "unknown";

  if (/draft|پیش[\s\u200C]*نویس/.test(normalized)) {
    return "draft";
  }
  if (
    /no\s*submission|no\s*attempt|not\s*submitted|nothing|نشده|نگرفته|ندارد|بدون|هیچ|reopened|بازگشایی/.test(
      normalized,
    )
  ) {
    return "new";
  }
  if (/submitted|ارسال|تحویل/.test(normalized)) {
    return "submitted";
  }
  return "unknown";
}

function hasValidNoAssignmentsMessage(html: string): boolean {
  const visible = normalizeText(extractVisibleText(html)).toLowerCase();
  return (
    visible.includes("هیچ تکلیفی") ||
    visible.includes("تکلیفی وجود ندارد") ||
    /there\s+are\s+no\s+assignments/.test(visible)
  );
}

/**
 * Parses `/mod/assign/index.php?id=<courseId>` (`table.generaltable`).
 * Safeguards `"مهلت تحویل"` vs `"وضعیت تحویل"` column disambiguation and classifies
 * submission status via CSS classes and Persian/English text patterns.
 */
export function parseVuAssignIndex(html: string, pageUrl: string): VuAssignSubmissionRow[] {
  if (looksLikeMaintenanceOrErrorPage(html)) {
    throw new PortalError("PARSE_MISMATCH", "VU assign index appears to be maintenance or error", {
      url: pageUrl,
    });
  }

  const tables = extractHtmlTables(html);
  const found = findAssignIndexTable(tables);
  if (!found) {
    if (hasValidNoAssignmentsMessage(html)) {
      return [];
    }
    throw new PortalError("PARSE_MISMATCH", "VU assign index table not found", {
      url: pageUrl,
    });
  }

  const { table, headerRowIndex, columns } = found;
  const rows: VuAssignSubmissionRow[] = [];

  for (let i = headerRowIndex + 1; i < table.rows.length; i++) {
    const row = table.rows[i]!;
    if (row.cells.length < 2) continue;

    const titleCell = row.cells[columns.title];
    if (!titleCell) continue;

    const assignLink =
      titleCell.links.find((l) => /\/mod\/assign\/view\.php/i.test(l.href)) ??
      titleCell.links[0];
    if (!assignLink) continue;

    const url = resolveUrl(assignLink.href, pageUrl);
    if (!url) continue;

    const cmid = extractCmidFromUrl(url);
    if (!cmid) continue;

    const title = normalizeText(assignLink.text || titleCell.text);
    if (!title) continue;

    const dueText =
      columns.due !== undefined && row.cells[columns.due]
        ? normalizeText(row.cells[columns.due]!.text)
        : "";
    const dueAt =
      dueText && dueText !== "-" && dueText !== "—" && dueText !== "–"
        ? parsePersianDateTime(dueText)
        : null;

    const submissionStatus =
      columns.submission !== undefined
        ? classifySubmission(row.cells[columns.submission])
        : "unknown";

    const gradeText =
      columns.grade !== undefined && row.cells[columns.grade]
        ? normalizeText(row.cells[columns.grade]!.text)
        : "";

    rows.push({
      cmid,
      url,
      title,
      dueText,
      dueAt,
      submissionStatus,
      gradeText,
    });
  }

  return rows;
}

/**
 * Extracts open and due/close timestamps from `[data-region="activity-dates"]`
 * or visible activity page text using `parsePersianDateTime`.
 */
export function parseVuActivityDates(html: string): VuActivityDates {
  let skipDepth = 0;
  let regionTagStack: string[] = [];
  const regionParts: string[] = [];

  const parser = new Parser(
    {
      onopentag(name, attribs) {
        const tag = name.toLowerCase();
        if (tag === "script" || tag === "style") {
          skipDepth += 1;
          return;
        }
        if (skipDepth > 0) return;

        const classes = parseClassList(attribs.class);
        if (
          attribs["data-region"] === "activity-dates" ||
          hasClass(classes, "activity-dates")
        ) {
          regionTagStack.push(tag);
        } else if (regionTagStack.length > 0) {
          regionTagStack.push(tag);
          if (BLOCK_BREAK_TAGS.has(tag)) {
            regionParts.push("\n");
          }
        }
      },
      ontext(data) {
        if (skipDepth === 0 && regionTagStack.length > 0) {
          regionParts.push(data);
        }
      },
      onclosetag(name) {
        const tag = name.toLowerCase();
        if (tag === "script" || tag === "style") {
          skipDepth = Math.max(0, skipDepth - 1);
          return;
        }
        if (skipDepth > 0) return;

        if (regionTagStack.length > 0) {
          if (BLOCK_BREAK_TAGS.has(tag)) {
            regionParts.push("\n");
          }
          const idx = regionTagStack.lastIndexOf(tag);
          if (idx !== -1) {
            regionTagStack.length = idx;
          }
        }
      },
    },
    { decodeEntities: true },
  );

  parser.write(html);
  parser.end();

  if (regionParts.length > 0) {
    const fromRegion = extractDatesFromText(regionParts.join(""));
    if (fromRegion.opensAt !== null || fromRegion.dueAt !== null) {
      return fromRegion;
    }
  }

  return extractDatesFromText(extractVisibleText(html));
}
