import { normalizeFa, toEnglishDigits } from "../../lib/text";
import type { SubmissionStatus, VuItemRecord } from "../../types/domain";
import type { MoodleCalendarActionEvent } from "./client";
import {
  TRACKED_VU_MODULE_TYPES,
  type VuAssignSubmissionRow,
  type VuParsedActivity,
} from "./parser";

export interface VuDiffEvent {
  type: "new_file" | "new_deadline" | "deadline_changed" | "submission_changed" | "grade_changed";
  courseId: string;
  item: VuItemRecord;
  previousDueAt?: number | null;
  previousStatus?: SubmissionStatus;
}

export interface VuDiffResult {
  items: VuItemRecord[];
  events: VuDiffEvent[];
}

const DEADLINE_JITTER_TOLERANCE_MS = 60_000;
const DEADLINE_MODULE_TYPES = new Set(["assign", "quiz"]);

function computeItemHash(parts: readonly (string | number | null)[]): string {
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

// Keep an assignment fingerprint, never the grade text. A missing column or
// placeholder must not erase a published grade and cause a duplicate later.
function assignmentGradeHash(cmid: string, row?: VuAssignSubmissionRow, previous?: string) {
  if (typeof row?.gradeText !== "string") return previous;
  const value = toEnglishDigits(normalizeFa(row.gradeText))
    .replace(/٫/g, ".")
    .replace(/\s*\/\s*/g, "/")
    .replace(/\d+(?:\.\d+)?/g, part => String(Number(part)))
    .toLowerCase();
  if (!value || /^(?:[-–—]+(?:\/.*)?|n\/a|not (?:yet )?graded|بدون نمره|(?:هنوز )?نمره (?:داده|ثبت) نشده(?: است)?)$/.test(value)) {
    return previous ?? "";
  }
  return computeItemHash([cmid, value]);
}

function eventDuePriority(eventType: string): number {
  if (eventType === "due" || eventType === "close") return 3;
  if (eventType === "open" || eventType === "opens") return 0;
  return 1;
}

export function indexActionEventsByCmid(
  courseId: string,
  actionEvents: readonly MoodleCalendarActionEvent[],
) {
  const dueByCmid = new Map<string, MoodleCalendarActionEvent>();
  const opensByCmid = new Map<string, MoodleCalendarActionEvent>();

  for (const ev of actionEvents) {
    if (ev.courseId && ev.courseId !== courseId) continue;
    // A grading target belongs to the instructor, not to the student.
    if (ev.eventType === "gradingdue") continue;

    if (ev.eventType === "open" || ev.eventType === "opens") {
      if (!opensByCmid.has(ev.cmid)) {
        opensByCmid.set(ev.cmid, ev);
      }
      continue;
    }

    const existing = dueByCmid.get(ev.cmid);
    if (!existing || eventDuePriority(ev.eventType) >= eventDuePriority(existing.eventType)) {
      dueByCmid.set(ev.cmid, ev);
    }
  }

  return { dueByCmid, opensByCmid };
}

function hasMaterialDueChange(prevDueAt: number | null, nextDueAt: number | null): boolean {
  if (prevDueAt === null && nextDueAt === null) {
    return false;
  }
  if (prevDueAt === null || nextDueAt === null) {
    return true;
  }
  return Math.abs(nextDueAt - prevDueAt) >= DEADLINE_JITTER_TOLERANCE_MS;
}

/**
 * Merges parsed VU course activities with Moodle calendar action events and assignment
 * submission rows, preserving `firstSeenAt` and emitting baseline-safe diff events.
 * When `initialized === false` (baseline bootstrap), returns `{ items, events: [] }`.
 */
export function diffVuCourseItems(params: {
  courseId: string;
  prevItems: VuItemRecord[];
  activities: VuParsedActivity[];
  actionEvents: MoodleCalendarActionEvent[];
  submissions: VuAssignSubmissionRow[];
  initialized: boolean;
  nowMs?: number;
}): VuDiffResult {
  const nowMs = params.nowMs ?? Date.now();
  const prevByCmid = new Map<string, VuItemRecord>();
  for (const item of params.prevItems) {
    prevByCmid.set(item.cmid, item);
  }

  const { dueByCmid, opensByCmid } = indexActionEventsByCmid(
    params.courseId,
    params.actionEvents,
  );

  const submissionByCmid = new Map<string, VuAssignSubmissionRow>();
  for (const sub of params.submissions) {
    submissionByCmid.set(sub.cmid, sub);
  }

  const mergedItems: VuItemRecord[] = [];
  const seenCmids = new Set<string>();

  for (const act of params.activities) {
    if (!TRACKED_VU_MODULE_TYPES.has(act.moduleType)) continue;
    if (seenCmids.has(act.cmid)) continue;
    seenCmids.add(act.cmid);

    const prev = prevByCmid.get(act.cmid);
    const eventDueAt = dueByCmid.get(act.cmid)?.dueAt ?? null;
    const eventOpensAt = opensByCmid.get(act.cmid)?.dueAt ?? null;
    const sub = submissionByCmid.get(act.cmid);

    const dueAt =
      eventDueAt ?? sub?.dueAt ?? act.inlineDueAt ?? prev?.dueAt ?? null;
    const opensAt = act.inlineOpensAt ?? eventOpensAt ?? prev?.opensAt ?? null;
    const submissionStatus: SubmissionStatus =
      sub?.submissionStatus ?? prev?.submissionStatus ?? "unknown";

    const gradeHash = act.moduleType === "assign"
      ? assignmentGradeHash(act.cmid, sub, prev?.gradeHash)
      : undefined;
    const contentHash = computeItemHash([
      act.moduleType,
      act.title,
      act.url,
      opensAt,
      dueAt,
      submissionStatus,
    ]);

    mergedItems.push({
      cmid: act.cmid,
      courseId: params.courseId,
      moduleType: act.moduleType,
      title: act.title,
      url: act.url,
      opensAt,
      dueAt,
      submissionStatus,
      ...(gradeHash !== undefined && { gradeHash }),
      contentHash,
      firstSeenAt: prev ? prev.firstSeenAt : nowMs,
      updatedAt: nowMs,
    });
  }

  if (!params.initialized) {
    return { items: mergedItems, events: [] };
  }

  const events: VuDiffEvent[] = [];

  for (const item of mergedItems) {
    const prev = prevByCmid.get(item.cmid);
    if (!prev) {
      events.push({
        type: DEADLINE_MODULE_TYPES.has(item.moduleType) ? "new_deadline" : "new_file",
        courseId: params.courseId,
        item,
      });
      continue;
    }

    if (hasMaterialDueChange(prev.dueAt, item.dueAt)) {
      events.push({
        type: "deadline_changed",
        courseId: params.courseId,
        item,
        previousDueAt: prev.dueAt,
      });
    }

    if (prev.gradeHash !== undefined && item.gradeHash && prev.gradeHash !== item.gradeHash) {
      events.push({ type: "grade_changed", courseId: params.courseId, item });
    }

    if (prev.submissionStatus !== item.submissionStatus) {
      events.push({
        type: "submission_changed",
        courseId: params.courseId,
        item,
        previousStatus: prev.submissionStatus,
      });
    }
  }

  return { items: mergedItems, events };
}
