import { cleanText, normalizeFa, toEnglishDigits } from "../../lib/text";
import type { VuCourseSummary } from "../../types/domain";
import { isOAuthOrLoginPage, VU_ORIGIN } from "../auth";
import { isPortalError, PortalError } from "../errors";
import type { PortalHttpClient, PortalResponse } from "../http";
import {
  extractCmidFromUrl,
  parseVuDashboardCourseLinks,
  TRACKED_VU_MODULE_TYPES,
} from "./parser";

export interface MoodleCalendarActionEvent {
  eventId: string;
  cmid: string;
  courseId: string;
  courseName: string;
  moduleType: string;
  title: string;
  url: string;
  dueAt: number;
  eventType: string;
}

interface MoodleAjaxItem {
  error?: boolean;
  exception?: {
    errorcode?: string;
    message?: string;
  };
  data?: Record<string, unknown>;
}

const AUTH_AJAX_ERROR_CODES = new Set([
  "servicerequireslogin",
  "requireloginerror",
  "invalidsesskey",
  "accessexception",
]);

function normalizeText(raw: string): string {
  return normalizeFa(toEnglishDigits(cleanText(raw)));
}

function assertAuthenticatedVuResponse(res: PortalResponse, context: string): void {
  if (res.status === 401 || isOAuthOrLoginPage(res.url, res.text)) {
    throw new PortalError("AUTH_FAILED", `VU session expired while ${context}`, {
      statusCode: res.status,
      url: res.url,
    });
  }
}

function parseMoodleAjaxEnvelope(res: PortalResponse, context: string): MoodleAjaxItem {
  assertAuthenticatedVuResponse(res, context);

  let parsed: unknown;
  try {
    parsed = JSON.parse(res.text);
  } catch (err) {
    throw new PortalError("PARSE_MISMATCH", `Invalid JSON from VU AJAX (${context})`, {
      statusCode: res.status,
      url: res.url,
      cause: err,
    });
  }

  if (!Array.isArray(parsed) || parsed.length === 0 || typeof parsed[0] !== "object" || !parsed[0]) {
    throw new PortalError("PARSE_MISMATCH", `Unexpected VU AJAX array shape (${context})`, {
      statusCode: res.status,
      url: res.url,
    });
  }

  const item = parsed[0] as MoodleAjaxItem;
  if (item.error) {
    const code = String(item.exception?.errorcode ?? "").toLowerCase();
    const message = item.exception?.message ?? "Moodle AJAX error";
    if (AUTH_AJAX_ERROR_CODES.has(code)) {
      throw new PortalError("AUTH_FAILED", `VU AJAX auth error (${code}): ${message}`, {
        statusCode: res.status,
        url: res.url,
      });
    }
    throw new PortalError("PARSE_MISMATCH", `VU AJAX error (${code || "unknown"}): ${message}`, {
      statusCode: res.status,
      url: res.url,
    });
  }

  return item;
}

function resolveVuUrl(rawUrl: string, fallbackPath: string): string {
  const trimmed = rawUrl.trim();
  if (!trimmed) return `${VU_ORIGIN}${fallbackPath}`;
  try {
    return new URL(trimmed, VU_ORIGIN).toString();
  } catch {
    return `${VU_ORIGIN}${fallbackPath}`;
  }
}

function extractModuleTypeFromUrl(url: string): string {
  const match = url.match(/\/mod\/([a-z0-9_]+)\//i);
  return match?.[1] ? match[1].toLowerCase() : "";
}

function normalizeEpochMs(rawSecondsOrMs: unknown): number | null {
  const num = typeof rawSecondsOrMs === "number" ? rawSecondsOrMs : Number(rawSecondsOrMs);
  if (!Number.isFinite(num) || num <= 0) return null;
  return num < 1_000_000_000_000 ? Math.round(num * 1000) : Math.round(num);
}

/**
 * Fetches enrolled in-progress courses via Moodle's read-only AJAX endpoint,
 * falling back to dashboard HTML course link extraction when AJAX returns 0 courses
 * or fails with a non-auth error.
 */
export async function fetchVuCourses(
  http: PortalHttpClient,
  sesskey: string,
  dashboardHtml: string,
  _nowMs: number = Date.now(),
): Promise<VuCourseSummary[]> {
  const methodname = "core_course_get_enrolled_courses_by_timeline_classification";
  const ajaxUrl = `${VU_ORIGIN}/lib/ajax/service.php?sesskey=${encodeURIComponent(sesskey)}&info=${methodname}`;
  const payload = [
    {
      index: 0,
      methodname,
      args: {
        offset: 0,
        limit: 0,
        classification: "inprogress",
        sort: "fullname",
        customfieldname: "",
        customfieldvalue: "",
      },
    },
  ];

  try {
    const res = await http.postJson(ajaxUrl, payload, `${VU_ORIGIN}/my/`);
    const envelope = parseMoodleAjaxEnvelope(res, "fetching enrolled courses");
    const rawCourses = envelope.data?.courses;

    if (Array.isArray(rawCourses) && rawCourses.length > 0) {
      const byId = new Map<string, VuCourseSummary>();
      for (const entry of rawCourses) {
        if (typeof entry !== "object" || entry === null) continue;
        const c = entry as Record<string, unknown>;
        const courseId = c.id !== undefined && c.id !== null ? String(c.id).trim() : "";
        if (!courseId || courseId === "1") continue;

        const title = normalizeText(
          String(c.fullname ?? c.displayname ?? c.shortname ?? `Course ${courseId}`),
        );
        const url = resolveVuUrl(
          typeof c.viewurl === "string" ? c.viewurl : "",
          `/course/view.php?id=${courseId}`,
        );

        if (!byId.has(courseId)) {
          byId.set(courseId, {
            courseId,
            url,
            title: title || `Course ${courseId}`,
            isMuted: false,
            initialized: false,
            lastCheckedAt: null,
          });
        }
      }

      if (byId.size > 0) {
        return Array.from(byId.values());
      }
    }
  } catch (err) {
    if (
      isPortalError(err) &&
      (err.code === "AUTH_FAILED" ||
        err.code === "CAPTCHA" ||
        err.code === "FORBIDDEN_WRITE" ||
        err.code === "HTTP_BLOCKED")
    ) {
      throw err;
    }
  }

  return parseVuDashboardCourseLinks(dashboardHtml, `${VU_ORIGIN}/my/`).map((link) => ({
    courseId: link.courseId,
    url: link.url,
    title: link.title || `Course ${link.courseId}`,
    isMuted: false,
    initialized: false,
    lastCheckedAt: null,
  }));
}

/**
 * Fetches upcoming/recent calendar action events via `core_calendar_get_action_events_by_timesort`
 * and normalizes UNIX timestamps (seconds -> ms) and `cmid` values.
 */
export async function fetchVuActionEvents(
  http: PortalHttpClient,
  sesskey: string,
  nowSec: number = Math.floor(Date.now() / 1000),
): Promise<MoodleCalendarActionEvent[]> {
  const methodname = "core_calendar_get_action_events_by_timesort";
  const ajaxUrl = `${VU_ORIGIN}/lib/ajax/service.php?sesskey=${encodeURIComponent(sesskey)}&info=${methodname}`;
  const payload = [
    {
      index: 0,
      methodname,
      args: {
        timesortfrom: nowSec - 30 * 86400,
        limittonum: 50,
        limittononsuspendedevents: true,
      },
    },
  ];

  const res = await http.postJson(ajaxUrl, payload, `${VU_ORIGIN}/my/`);
  const envelope = parseMoodleAjaxEnvelope(res, "fetching calendar action events");
  const rawEvents = envelope.data?.events;
  if (!Array.isArray(rawEvents)) {
    throw new PortalError("PARSE_MISMATCH", "VU action events payload missing events array", {
      statusCode: res.status,
      url: res.url,
    });
  }

  const normalized: MoodleCalendarActionEvent[] = [];

  for (const entry of rawEvents) {
    if (typeof entry !== "object" || entry === null) continue;
    const ev = entry as Record<string, unknown>;
    const actionObj =
      typeof ev.action === "object" && ev.action !== null
        ? (ev.action as Record<string, unknown>)
        : null;

    const rawUrl =
      typeof ev.url === "string"
        ? ev.url
        : typeof actionObj?.url === "string"
          ? actionObj.url
          : "";
    const resolvedUrl = rawUrl ? resolveVuUrl(rawUrl, "") : "";

    const rawModuleType =
      typeof ev.modulename === "string"
        ? ev.modulename.trim().toLowerCase()
        : extractModuleTypeFromUrl(resolvedUrl);

    if (
      rawModuleType === "forum" ||
      (rawModuleType && !TRACKED_VU_MODULE_TYPES.has(rawModuleType)) ||
      /\/mod\/forum\//i.test(resolvedUrl)
    ) {
      continue;
    }

    const rawCmidField =
      ev.cmid !== undefined && ev.cmid !== null ? String(ev.cmid).trim() : "";
    const cmidFromField = /^[1-9]\d*$/.test(rawCmidField) ? rawCmidField : null;
    const cmidFromUrl = resolvedUrl ? extractCmidFromUrl(resolvedUrl) : null;
    const rawInstanceField =
      ev.instance !== undefined && ev.instance !== null ? String(ev.instance).trim() : "";
    const cmidFromInstance = /^[1-9]\d*$/.test(rawInstanceField) ? rawInstanceField : null;

    const cmid = cmidFromField ?? cmidFromUrl ?? cmidFromInstance;
    if (!cmid) continue;

    const dueAt = normalizeEpochMs(ev.timesort ?? ev.timestart);
    if (dueAt === null) continue;

    const courseObj =
      typeof ev.course === "object" && ev.course !== null
        ? (ev.course as Record<string, unknown>)
        : null;
    const courseId =
      courseObj?.id !== undefined && courseObj.id !== null
        ? String(courseObj.id).trim()
        : ev.courseid !== undefined && ev.courseid !== null
          ? String(ev.courseid).trim()
          : "";
    const courseName = normalizeText(
      String(courseObj?.fullname ?? courseObj?.shortname ?? ""),
    );

    const moduleType = rawModuleType || "assign";
    const finalUrl =
      resolvedUrl || `${VU_ORIGIN}/mod/${moduleType}/view.php?id=${encodeURIComponent(cmid)}`;
    const title = normalizeText(String(ev.activityname ?? ev.name ?? ""));
    const eventId =
      ev.id !== undefined && ev.id !== null ? String(ev.id).trim() : cmid;
    const eventType =
      typeof ev.eventtype === "string" && ev.eventtype.trim()
        ? ev.eventtype.trim().toLowerCase()
        : "due";

    normalized.push({
      eventId,
      cmid,
      courseId,
      courseName,
      moduleType,
      title,
      url: finalUrl,
      dueAt,
      eventType,
    });
  }

  return normalized;
}

/** Fetches a VU course page HTML and throws `PortalError("AUTH_FAILED")` on login redirect. */
export async function fetchVuCoursePage(
  http: PortalHttpClient,
  courseUrl: string,
): Promise<string> {
  const res = await http.get(courseUrl, `${VU_ORIGIN}/my/`);
  assertAuthenticatedVuResponse(res, "fetching course page");
  return res.text;
}

/** Fetches a VU course assignment index page (`/mod/assign/index.php?id=<courseId>`). */
export async function fetchVuAssignIndex(
  http: PortalHttpClient,
  courseId: string,
): Promise<string> {
  const id = encodeURIComponent(courseId);
  const res = await http.get(
    `${VU_ORIGIN}/mod/assign/index.php?id=${id}`,
    `${VU_ORIGIN}/course/view.php?id=${id}`,
  );
  assertAuthenticatedVuResponse(res, "fetching assign index");
  return res.text;
}

/** Fetches a single VU activity view page (`/mod/<type>/view.php?id=<cmid>`) for fallback date parsing. */
export async function fetchVuActivityPage(
  http: PortalHttpClient,
  activityUrl: string,
): Promise<string> {
  const res = await http.get(activityUrl, `${VU_ORIGIN}/my/`);
  assertAuthenticatedVuResponse(res, "fetching activity page");
  return res.text;
}
