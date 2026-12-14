import { directCredentials, pendingChange, readAccount } from "../panel/account";
import type { BotRepository } from "../db/repository";
import { usesRelay } from "../types/domain";
import type { SnapshotRepository } from "../db/snapshots";
import { formatJalaliDateTime, getTehranParts } from "../lib/jalali";
import { escapeTelegramHtml } from "../lib/text";
import { buildPooyaCustomReadOnlyRules } from "../portal/allowlist";
import { hasCaptcha, isOAuthOrLoginPage, UmAuthClient } from "../portal/auth";
import { CircuitBreaker, type CircuitFailureOutcome, PortalError } from "../portal/circuit-breaker";
import { CookieJar } from "../portal/cookie-jar";
import { PortalHttpClient, type PortalResponse } from "../portal/http";
import { DEFAULT_POOYA_ATTENDANCE_URL, diffPooyaAttendance, parsePooyaAttendance } from "../portal/pooya/attendance";
import {
  DEFAULT_POOYA_FOOD_MENU_URL,
  diningExpiry,
  DEFAULT_POOYA_FOOD_RESERVE_URL,
  detectNextWeekMenuOpened,
  parsePooyaFoodMenu,
  parsePooyaFoodReservations,
} from "../portal/pooya/food";
import { diffPooyaGrades, parsePooyaGrades, POOYA_GRADE_ITEMS_URL } from "../portal/pooya/grades";
import { parsePooyaSchedule, POOYA_SCHEDULE_URL } from "../portal/pooya/schedule";
import { parsePooyaTermInfo, POOYA_MAIN_FRAME_URL } from "../portal/pooya/term";
import {
  fetchVuActionEvents,
  fetchVuAssignIndex,
  fetchVuCoursePage,
  fetchVuCourses,
  type MoodleCalendarActionEvent,
} from "../portal/vu/client";
import { diffVuCourseItems, indexActionEventsByCmid } from "../portal/vu/diff";
import {
  parseVuAssignIndex,
  parseVuCourseActivities,
  type VuAssignSubmissionRow,
  type VuParsedActivity,
} from "../portal/vu/parser";
import type {
  AttendanceCourseRecord,
  FoodMenuDay,
  FoodReservationDay,
  PendingAlert,
  PooyaGradeItem,
  PooyaScheduleSnapshot,
  PooyaTermInfo,
  RelayResultPayload,
  ScheduleSlot,
  SessionScope,
  StoredCookie,
  VuCourseSummary,
  VuItemRecord,
} from "../types/domain";
import { dispatchChanges } from "./outbox";
import { type PlannedJobModule, type PlannedPortalJob, planDuePortalJobs } from "./planner";
import {
  buildTuesdayFoodOpenAlert,
  collectDueReminders,
  dispatchPendingAlerts,
  getNextWeekJalaliRange,
} from "./reminders";

const LOCK_NAME = "portal_sync";
const LOCK_TTL_MS = 90_000;
const MATERIAL_DUE_DELTA_MS = 60_000;

export interface TickSummary {
  remindersSent: number;
  jobsPlanned: number;
  jobsExecuted: number;
  failureCodes: CircuitFailureOutcome["code"][];
  alertsEmitted: number;
  lockAcquired: boolean;
  circuitOpened: boolean;
}

interface PooyaBundleData {
  term?: PooyaTermInfo;
  schedule?: PooyaScheduleSnapshot | ScheduleSlot[];
  grades?: PooyaGradeItem[];
  food?: {
    expiredOn?: string;
    menu?: FoodMenuDay[];
    reservations?: FoodReservationDay[];
  };
  attendance?: AttendanceCourseRecord[];
}

interface VuCourseData {
  courseId?: string;
  courseTitle?: string;
  activities?: VuParsedActivity[];
  actionEvents?: MoodleCalendarActionEvent[];
  submissions?: VuAssignSubmissionRow[];
  items?: VuItemRecord[];
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function buildCircuitOpenedAlert(outcome: CircuitFailureOutcome, nowMs: number): PendingAlert {
  return {
    dedupKey: `circuit:open:${nowMs}:${outcome.code}`,
    category: "circuit_breaker",
    urgent: true,
    parseMode: "HTML",
    createdAt: nowMs,
    text: [
      "🚨 <b>مدارشکن حفاظتی فعال شد (Circuit Breaker OPEN)</b>",
      `کد خطا: <code>${escapeTelegramHtml(outcome.code)}</code>`,
      `جزئیات: ${escapeTelegramHtml(outcome.reason)}`,
      "بررسی خودکار پورتال‌ها متوقف شد. پس از رفع مشکل از دستور /reset_circuit استفاده کنید.",
    ].join("\n"),
  };
}

function buildRelayPortalError(payload: RelayResultPayload): PortalError {
  const raw = payload.error?.trim() || "Relay job failed";
  if (/captcha/i.test(raw)) {
    return new PortalError("CAPTCHA", raw);
  }
  if (/forbidden_write/i.test(raw)) {
    return new PortalError("FORBIDDEN_WRITE", raw);
  }
  if (/http_blocked|\b403\b|\b429\b/i.test(raw)) {
    return new PortalError("HTTP_BLOCKED", raw);
  }
  if (payload.sessionExpired || /auth_failed|unauthorized|session\s*expired/i.test(raw)) {
    return new PortalError("AUTH_FAILED", raw);
  }
  if (/parse_mismatch/i.test(raw)) {
    return new PortalError("PARSE_MISMATCH", raw);
  }
  if (/timeout/i.test(raw)) {
    return new PortalError("TIMEOUT", raw);
  }
  return new PortalError("NETWORK", raw);
}

function assertAuthenticatedPooyaResponse(res: PortalResponse, context: string): void {
  if (hasCaptcha(res.text)) {
    throw new PortalError("CAPTCHA", `CAPTCHA detected while ${context}`, {
      statusCode: res.status,
      url: res.url,
    });
  }
  if (res.status === 401 || isOAuthOrLoginPage(res.url, res.text)) {
    throw new PortalError("AUTH_FAILED", `Pooya session expired while ${context}`, {
      statusCode: res.status,
      url: res.url,
    });
  }
}

function serializeScheduleSlots(slots: ScheduleSlot[]): string {
  return slots
    .map(
      (s) =>
        `${s.id}|${s.courseName}|${s.dayOfWeek}|${s.startTime}|${s.endTime}|${s.room ?? ""}|${s.weekType}|${s.locationFull ?? ""}|${s.teacher ?? ""}`,
    )
    .sort()
    .join("\n");
}

function scheduleChanged(prev: ScheduleSlot[], next: ScheduleSlot[]): boolean {
  if (prev.length !== next.length) return true;
  return serializeScheduleSlots(prev) !== serializeScheduleSlots(next);
}

function computeSimpleHash(input: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < input.length; i++) {
    h ^= input.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h.toString(16).padStart(8, "0");
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

async function applyPooyaTermSnapshot(
  snapshots: SnapshotRepository,
  data: unknown,
): Promise<PendingAlert[]> {
  const term = isRecord(data) && isRecord(data.term) ? (data.term as unknown as PooyaTermInfo) : (data as PooyaTermInfo);
  if (term && typeof term === "object") {
    await snapshots.savePooyaTermState(term);
  }
  return [];
}

async function applyPooyaScheduleSnapshot(
  repo: BotRepository,
  snapshots: SnapshotRepository,
  data: unknown,
  nowMs: number,
): Promise<PendingAlert[]> {
  let term: PooyaTermInfo | null = null;
  let slots: ScheduleSlot[] = [];

  if (Array.isArray(data)) {
    slots = data as ScheduleSlot[];
  } else if (isRecord(data)) {
    if (isRecord(data.term)) {
      term = data.term as unknown as PooyaTermInfo;
    }
    if (Array.isArray(data.slots)) {
      slots = data.slots as ScheduleSlot[];
    }
  }

  const [prevSlots, settings] = await Promise.all([
    snapshots.listPooyaSchedule(),
    repo.getSettings(),
  ]);

  if (term) {
    await snapshots.savePooyaTermState(term);
  }
  const alerts: PendingAlert[] = [];
  if (settings.scheduleInitialized && scheduleChanged(prevSlots, slots)) {
    const hash = computeSimpleHash(serializeScheduleSlots(slots));
    alerts.push({
      dedupKey: `pooya:schedule:updated:${hash}:${slots.length}`,
      category: "pooya_schedule",
      parseMode: "HTML",
      createdAt: nowMs,
      text: `📅 <b>به‌روزرسانی برنامه کلاسی پویا</b>\nبرنامه هفتگی با ${slots.length} جلسه کلاسی به‌روزرسانی شد.`,
    });
  }
  await snapshots.replacePooyaSchedule(slots, alerts);
  if (!settings.scheduleInitialized) {
    await repo.updateSettings({ scheduleInitialized: true }, nowMs);
  }
  return alerts;
}

async function applyPooyaGradesSnapshot(
  repo: BotRepository,
  snapshots: SnapshotRepository,
  data: unknown,
  nowMs: number,
): Promise<PendingAlert[]> {
  const incoming: PooyaGradeItem[] = Array.isArray(data)
    ? (data as PooyaGradeItem[])
    : isRecord(data) && Array.isArray(data.items)
      ? (data.items as PooyaGradeItem[])
      : [];

  const [prev, settings] = await Promise.all([
    snapshots.listPooyaGrades(),
    repo.getSettings(),
  ]);

  const { items, changes } = diffPooyaGrades(prev, incoming, settings.gradesInitialized);
  const alerts = changes.map((change) => {
    const maxPart = change.item.maxGrade ? ` از ${escapeTelegramHtml(change.item.maxGrade)}` : "";
    const prevPart =
      change.type === "updated" && change.previousGrade !== null
        ? `\nنمره قبلی: <s>${escapeTelegramHtml(change.previousGrade)}</s>`
        : "";
    const heading = change.type === "updated" ? "📝 <b>تغییر نمره در پویا</b>" : "🎓 <b>نمره جدید در پویا</b>";

    return {
      dedupKey: `pooya:grade:${change.item.itemKey}:${change.item.rowHash}`,
      category: "pooya_grades",
      parseMode: "HTML" as const,
      createdAt: nowMs,
      text: [
        heading,
        `📚 درس: <b>${escapeTelegramHtml(change.item.courseName)}</b>`,
        `📌 عنوان: <b>${escapeTelegramHtml(change.item.title)}</b>`,
        `✅ نمره: <b>${escapeTelegramHtml(change.item.gradeValue ?? "-")}</b>${maxPart}${prevPart}`,
      ].join("\n"),
    };
  });
  // Retain the existing immediate notification, but do not store another
  // copy of the actual scores in a retry payload.
  await snapshots.upsertPooyaGrades(items, alerts.map((alert, index) => ({
    ...alert,
    text: `🎓 <b>به‌روزرسانی نمره در پویا</b>\n📚 درس: ${escapeTelegramHtml(changes[index]!.item.courseName)}\n📌 عنوان: ${escapeTelegramHtml(changes[index]!.item.title)}`,
  })));
  if (!settings.gradesInitialized) {
    await repo.updateSettings({ gradesInitialized: true }, nowMs);
  }
  return alerts;
}

async function applyPooyaFoodSnapshot(
  repo: BotRepository,
  snapshots: SnapshotRepository,
  data: unknown,
  nowMs: number,
): Promise<PendingAlert[]> {
  const payload = isRecord(data) ? data : {};
  if (typeof payload.expiredOn === "string" && /^1[34]\d{2}\/\d{2}\/\d{2}$/.test(payload.expiredOn)) {
    if ((await repo.getSettings()).foodExpiredOn !== payload.expiredOn) {
      await repo.updateSettings({ foodExpiredOn: payload.expiredOn }, nowMs);
      await repo.appendLog("warn", "pooya_food", "Dining access expired", undefined, nowMs);
    }
    return [];
  }
  const menu = Array.isArray(payload.menu) ? (payload.menu as FoodMenuDay[]) : [];
  const hasReservationsField = Array.isArray(payload.reservations);
  const reservations = hasReservationsField
    ? (payload.reservations as FoodReservationDay[])
    : [];

  const [prevMenu, settings] = await Promise.all([
    snapshots.listFoodMenu(),
    repo.getSettings(),
  ]);

  const alerts: PendingAlert[] = [];
  if (settings.foodInitialized && !settings.foodExpiredOn && settings.foodAutoRemind) {
    const nextWeek = getNextWeekJalaliRange(nowMs);
    const prevOpened = detectNextWeekMenuOpened(prevMenu, nextWeek.startJalali, nextWeek.endJalali);
    const nextOpened = detectNextWeekMenuOpened(menu, nextWeek.startJalali, nextWeek.endJalali);
    if (prevOpened.length === 0 && nextOpened.length > 0) {
      alerts.push(buildTuesdayFoodOpenAlert(nextOpened, nextWeek.startJalali, nowMs));
    }
  }
  await snapshots.upsertFoodMenu(menu, alerts);
  if (hasReservationsField) {
    const todayJalali = getTehranParts(new Date(nowMs)).jalaliDateStr;
    await snapshots.replaceFoodReservationsFrom(todayJalali, reservations);
  }

  if (!settings.foodInitialized || settings.foodExpiredOn) {
    await repo.updateSettings({ foodInitialized: true, foodExpiredOn: null }, nowMs);
  }
  return alerts;
}

async function applyPooyaAttendanceSnapshot(
  repo: BotRepository,
  snapshots: SnapshotRepository,
  data: unknown,
  nowMs: number,
): Promise<PendingAlert[]> {
  const incoming: AttendanceCourseRecord[] = Array.isArray(data)
    ? (data as AttendanceCourseRecord[])
    : isRecord(data) && Array.isArray(data.records)
      ? (data.records as AttendanceCourseRecord[])
      : [];

  const [prev, settings] = await Promise.all([
    snapshots.listPooyaAttendance(),
    repo.getSettings(),
  ]);

  const { records, alerts } = diffPooyaAttendance(
    prev,
    incoming,
    settings.attendanceInitialized,
    settings.absenceWarningThreshold,
  );
  const notifications = alerts.map((alert) => {
    const statusLine = alert.exceededLimit
      ? "🚨 <b>هشدار: تعداد غیبت‌ها به سقف مجاز رسید یا از آن گذشت!</b>"
      : alert.nearLimit
        ? "⚠️ <b>اخطار: نزدیک به سقف مجاز غیبت!</b>"
        : "📋 <b>ثبت غیبت جدید در پویا</b>";
    const datesLine =
      alert.newAbsentDates.length > 0
        ? `\nتاریخ‌های جدید: ${alert.newAbsentDates.map((d) => `<code>${escapeTelegramHtml(d)}</code>`).join("، ")}`
        : "";

    return {
      dedupKey: `pooya:attendance:${alert.courseCode}:${alert.currentAbsences}:${alert.newAbsentDates.join(",")}`,
      category: "pooya_attendance",
      urgent: alert.nearLimit || alert.exceededLimit,
      parseMode: "HTML" as const,
      createdAt: nowMs,
      text: [
        statusLine,
        `📚 درس: <b>${escapeTelegramHtml(alert.courseName)}</b>`,
        `📊 غیبت‌ها: ${alert.previousAbsences} ← <b>${alert.currentAbsences}</b> (حد هشدار: ${alert.warningThreshold})${datesLine}`,
      ].join("\n"),
    };
  });
  await snapshots.upsertPooyaAttendance(records, notifications);
  if (!settings.attendanceInitialized) {
    await repo.updateSettings({ attendanceInitialized: true }, nowMs);
  }
  return notifications;
}

async function applyVuCoursesSyncSnapshot(
  snapshots: SnapshotRepository,
  data: unknown,
): Promise<PendingAlert[]> {
  const incoming: VuCourseSummary[] = Array.isArray(data)
    ? (data as VuCourseSummary[])
    : isRecord(data) && Array.isArray(data.courses)
      ? (data.courses as VuCourseSummary[])
      : [];

  const existing = await snapshots.listVuCourses(true);
  const byId = new Map<string, VuCourseSummary>();
  for (const c of existing) {
    byId.set(c.courseId, c);
  }

  for (const course of incoming) {
    const prev = byId.get(course.courseId);
    await snapshots.upsertVuCourse({
      courseId: course.courseId,
      url: course.url,
      title: course.title,
      isMuted: prev ? prev.isMuted : course.isMuted,
      initialized: prev ? prev.initialized : course.initialized,
      lastCheckedAt: prev ? prev.lastCheckedAt : course.lastCheckedAt,
    });
  }

  return [];
}

async function applyVuActionEventsSnapshot(
  snapshots: SnapshotRepository,
  data: unknown,
  nowMs: number,
): Promise<PendingAlert[]> {
  const events: MoodleCalendarActionEvent[] = Array.isArray(data)
    ? (data as MoodleCalendarActionEvent[])
    : isRecord(data) && Array.isArray(data.events)
      ? (data.events as MoodleCalendarActionEvent[])
      : [];

  if (events.length === 0) return [];

  const courses = await snapshots.listVuCourses(true);
  const courseById = new Map<string, VuCourseSummary>();
  for (const c of courses) {
    courseById.set(c.courseId, c);
  }

  const eventsByCourse = new Map<string, MoodleCalendarActionEvent[]>();
  for (const ev of events) {
    if (!ev.courseId) continue;
    const course = courseById.get(ev.courseId);
    if (!course || course.isMuted) continue;
    const list = eventsByCourse.get(ev.courseId) ?? [];
    list.push(ev);
    eventsByCourse.set(ev.courseId, list);
  }

  const alerts: PendingAlert[] = [];
  for (const [courseId, courseEvents] of eventsByCourse) {
    const course = courseById.get(courseId)!;
    const existingItems = await snapshots.listVuItemsByCourse(courseId);
    const byCmid = new Map<string, VuItemRecord>();
    for (const item of existingItems) {
      byCmid.set(item.cmid, item);
    }

    const alertStart = alerts.length;
    const toUpsert: VuItemRecord[] = [];
    // Match the course diff and process deadlines first, so a matching opening
    // cannot turn one new activity into multiple deadline notifications.
    const { dueByCmid, opensByCmid } = indexActionEventsByCmid(courseId, courseEvents);
    for (const ev of [...dueByCmid.values(), ...opensByCmid.values()]) {
      const prev = byCmid.get(ev.cmid);
      const isOpen = ev.eventType === "open" || ev.eventType === "opens";

      if (!prev) {
        const record: VuItemRecord = {
          cmid: ev.cmid,
          courseId,
          moduleType: ev.moduleType,
          title: ev.title || `Activity ${ev.cmid}`,
          url: ev.url,
          opensAt: isOpen ? ev.dueAt : null,
          dueAt: isOpen ? null : ev.dueAt,
          submissionStatus: "new",
          contentHash: computeSimpleHash(`${ev.cmid}|${ev.dueAt}|${ev.eventType}`),
          firstSeenAt: nowMs,
          updatedAt: nowMs,
        };
        byCmid.set(ev.cmid, record);
        toUpsert.push(record);

        if (course.initialized && !isOpen) {
          alerts.push({
            dedupKey: `vu:event:new_deadline:${ev.cmid}:${record.contentHash}`,
            category: "vu_course",
            parseMode: "HTML",
            createdAt: nowMs,
            text: [
              "🆕 <b>مهلت جدید در VU</b>",
              `📚 درس: <b>${escapeTelegramHtml(course.title)}</b>`,
              `📝 عنوان: <b>${escapeTelegramHtml(record.title)}</b>`,
              `📅 مهلت: ${escapeTelegramHtml(formatJalaliDateTime(ev.dueAt))}`,
              `🔗 <a href="${escapeTelegramHtml(record.url)}">مشاهده در VU</a>`,
            ].join("\n"),
          });
        }
        continue;
      }

      if (isOpen) {
        if (prev.opensAt !== ev.dueAt) {
          const updated = { ...prev, opensAt: ev.dueAt, updatedAt: nowMs };
          byCmid.set(ev.cmid, updated);
          toUpsert.push(updated);
        }
        continue;
      }

      const changedDue =
        prev.dueAt === null || Math.abs(ev.dueAt - prev.dueAt) >= MATERIAL_DUE_DELTA_MS;
      if (changedDue) {
        const updated: VuItemRecord = {
          ...prev,
          dueAt: ev.dueAt,
          contentHash: computeSimpleHash(`${ev.cmid}|${ev.dueAt}|${prev.submissionStatus}`),
          updatedAt: nowMs,
        };
        byCmid.set(ev.cmid, updated);
        toUpsert.push(updated);

        if (course.initialized) {
          alerts.push({
            dedupKey: `vu:event:deadline_changed:${ev.cmid}:${ev.dueAt}`,
            category: "vu_course",
            parseMode: "HTML",
            createdAt: nowMs,
            text: [
              "🕒 <b>تغییر مهلت تکلیف/آزمون در VU</b>",
              `📚 درس: <b>${escapeTelegramHtml(course.title)}</b>`,
              `📝 عنوان: <b>${escapeTelegramHtml(updated.title)}</b>`,
              `📅 مهلت جدید: ${escapeTelegramHtml(formatJalaliDateTime(ev.dueAt))}`,
              `🔗 <a href="${escapeTelegramHtml(updated.url)}">مشاهده در VU</a>`,
            ].join("\n"),
          });
        }
      }
    }

    if (toUpsert.length > 0) {
      await snapshots.upsertVuItems(toUpsert, alerts.slice(alertStart));
    }
  }

  return alerts;
}

async function applyVuCourseSnapshot(
  snapshots: SnapshotRepository,
  targetId: string | null | undefined,
  data: unknown,
  nowMs: number,
): Promise<PendingAlert[]> {
  const payload = isRecord(data) ? (data as VuCourseData) : {};
  const courseId = targetId ?? payload.courseId;
  if (!courseId) {
    throw new PortalError("PARSE_MISMATCH", "VU course snapshot missing courseId");
  }

  const courses = await snapshots.listVuCourses(true);
  const course = courses.find((c) => c.courseId === courseId);
  const courseTitle = course?.title ?? payload.courseTitle ?? `Course ${courseId}`;
  const prevItems = await snapshots.listVuItemsByCourse(courseId);

  let activities: VuParsedActivity[] = Array.isArray(payload.activities) ? payload.activities : [];
  let submissions: VuAssignSubmissionRow[] = Array.isArray(payload.submissions)
    ? payload.submissions
    : [];
  const actionEvents: MoodleCalendarActionEvent[] = Array.isArray(payload.actionEvents)
    ? payload.actionEvents
    : [];

  // Normalize pre-built VuItemRecord[] into diffVuCourseItems inputs so diff logic stays unified.
  if (activities.length === 0 && Array.isArray(payload.items)) {
    activities = payload.items.map((item) => ({
      cmid: item.cmid,
      moduleType: item.moduleType,
      title: item.title,
      url: item.url,
      sectionName: "",
      inlineDueAt: item.dueAt,
      inlineOpensAt: item.opensAt,
    }));
    submissions = payload.items.map((item) => ({
      cmid: item.cmid,
      url: item.url,
      title: item.title,
      dueText: "",
      dueAt: item.dueAt,
      submissionStatus: item.submissionStatus,
      gradeText: "",
    }));
  }

  const diff = diffVuCourseItems({
    courseId,
    prevItems,
    activities,
    actionEvents,
    submissions,
    initialized: course?.initialized ?? false,
    nowMs,
  });

  const alerts = (course?.isMuted ? [] : diff.events).map((ev) => {
    const dueLine =
      ev.item.dueAt !== null
        ? `\n📅 مهلت: ${escapeTelegramHtml(formatJalaliDateTime(ev.item.dueAt))}`
        : "";
    let title = "📌 <b>به‌روزرسانی در VU</b>";
    let dedupKey = `vu:event:${ev.type}:${ev.item.cmid}:${ev.item.contentHash}`;

    if (ev.type === "new_file") {
      title = "📄 <b>فایل/محتوای جدید در VU</b>";
    } else if (ev.type === "new_deadline") {
      title = "🆕 <b>تکلیف یا آزمون جدید در VU</b>";
    } else if (ev.type === "deadline_changed") {
      title = "🕒 <b>تغییر مهلت تکلیف/آزمون در VU</b>";
      dedupKey = `vu:event:deadline_changed:${ev.item.cmid}:${ev.item.dueAt ?? "null"}`;
    } else if (ev.type === "grade_changed") {
      title = "🎓 <b>ثبت یا تغییر نمرهٔ تکلیف در VU</b>";
      dedupKey = `vu:event:grade_changed:${ev.item.cmid}:${ev.item.updatedAt}`;
    } else if (ev.type === "submission_changed") {
      title = "✅ <b>تغییر وضعیت تحویل در VU</b>";
    }

    return {
      dedupKey,
      category: "vu_course",
      parseMode: "HTML" as const,
      createdAt: nowMs,
      text: [
        title,
        `📚 درس: <b>${escapeTelegramHtml(courseTitle)}</b>`,
        `📝 عنوان: <b>${escapeTelegramHtml(ev.item.title)}</b>${dueLine}`,
        `🔗 <a href="${escapeTelegramHtml(ev.item.url)}">مشاهده در VU</a>`,
      ].join("\n"),
    };
  });

  await snapshots.upsertVuItems(diff.items, alerts);
  if (course) {
    await snapshots.markVuCourseChecked(courseId, true, nowMs);
  } else {
    await snapshots.upsertVuCourse({
      courseId,
      url: `https://vu.um.ac.ir/course/view.php?id=${encodeURIComponent(courseId)}`,
      title: courseTitle,
      isMuted: false,
      initialized: true,
      lastCheckedAt: nowMs,
    });
  }
  return alerts;
}

async function applyModuleSnapshot(
  repo: BotRepository,
  snapshots: SnapshotRepository,
  params: {
    module: string;
    targetId?: string | null;
    data: unknown;
    nowMs: number;
  },
): Promise<PendingAlert[]> {
  const { module, targetId, data, nowMs } = params;

  switch (module) {
    case "pooya_term":
      return applyPooyaTermSnapshot(snapshots, data);
    case "pooya_schedule":
      return applyPooyaScheduleSnapshot(repo, snapshots, data, nowMs);
    case "pooya_grades":
      return applyPooyaGradesSnapshot(repo, snapshots, data, nowMs);
    case "pooya_food":
      return applyPooyaFoodSnapshot(repo, snapshots, data, nowMs);
    case "pooya_attendance":
      return applyPooyaAttendanceSnapshot(repo, snapshots, data, nowMs);
    case "pooya_bundle": {
      const bundle = isRecord(data) ? (data as PooyaBundleData) : {};
      const alerts: PendingAlert[] = [];
      if (bundle.term !== undefined) {
        alerts.push(...(await applyPooyaTermSnapshot(snapshots, bundle.term)));
      }
      if (bundle.schedule !== undefined) {
        alerts.push(...(await applyPooyaScheduleSnapshot(repo, snapshots, bundle.schedule, nowMs)));
      }
      if (bundle.grades !== undefined) {
        alerts.push(...(await applyPooyaGradesSnapshot(repo, snapshots, bundle.grades, nowMs)));
      }
      if (bundle.food !== undefined) {
        alerts.push(...(await applyPooyaFoodSnapshot(repo, snapshots, bundle.food, nowMs)));
      }
      if (bundle.attendance !== undefined) {
        alerts.push(...(await applyPooyaAttendanceSnapshot(repo, snapshots, bundle.attendance, nowMs)));
      }
      return alerts;
    }
    case "vu_courses":
    case "vu_courses_sync":
      return applyVuCoursesSyncSnapshot(snapshots, data);
    case "vu_action_events":
      return applyVuActionEventsSnapshot(snapshots, data, nowMs);
    case "vu_course":
      return applyVuCourseSnapshot(snapshots, targetId, data, nowMs);
    default:
      throw new PortalError("PARSE_MISMATCH", `Unknown portal snapshot module: ${module}`);
  }
}

async function recordJobSuccess(
  repo: BotRepository,
  params: {
    jobKey: string;
    module: string;
    targetId: string | null;
    data: unknown;
    subTasks?: readonly string[];
    nowMs: number;
  },
): Promise<void> {
  const { jobKey, module, targetId, data, subTasks, nowMs } = params;
  await repo.markJobResult(jobKey, module, targetId, nowMs + 15 * 60_000, "ok", false, nowMs);

  const sections =
    module === "pooya_bundle"
      ? Object.keys(isRecord(data) ? data : {}).map((k) => "pooya_" + k)
      : [module.startsWith("vu_") ? "vu" : module];
  if (module === "vu_action_events") sections.push("vu_action_events");
  if (module === "vu_courses" || module === "vu_courses_sync") sections.push("vu_courses_sync");
  await repo.noteSuccess(sections, nowMs);
  if (module !== "pooya_bundle") return;

  const bundle = isRecord(data) ? (data as PooyaBundleData) : undefined;
  if (subTasks?.includes("grades") || bundle?.grades !== undefined) {
    await repo.markJobResult(
      "pooya:grades",
      "pooya_grades",
      null,
      nowMs + 30 * 60_000,
      "ok",
      false,
      nowMs,
    );
  }
  if (subTasks?.includes("food") || bundle?.food !== undefined) {
    await repo.markJobResult(
      "pooya:tue_food",
      "pooya_food",
      null,
      nowMs + 30 * 60_000,
      "ok",
      false,
      nowMs,
    );
  }
}

/**
 * Ingests a snapshot or failure payload pushed by the Pull Relay, sharing the exact
 * D1 persistence, diffing, initialization-flag, and CircuitBreaker pipeline as direct ticks.
 */
export async function ingestRelaySnapshot(
  repo: BotRepository,
  snapshots: SnapshotRepository,
  payload: RelayResultPayload,
  nowMs: number = Date.now(),
): Promise<{ alerts: PendingAlert[]; circuitOpened: boolean }> {
  await repo.touchRelayHeartbeat(nowMs);
  const breaker = new CircuitBreaker(repo);
  const effectiveNow = payload.fetchedAt || nowMs;

  if (!payload.ok) {
    const portalErr = buildRelayPortalError(payload);
    const outcome = await breaker.recordFailure(payload.module, portalErr, effectiveNow);
    await repo.markJobResult(
      payload.jobKey,
      payload.module,
      payload.targetId ?? null,
      effectiveNow + 15 * 60_000,
      outcome.code,
      true,
      effectiveNow,
    );
    const alerts = outcome.opened ? [buildCircuitOpenedAlert(outcome, effectiveNow)] : [];
    return { alerts, circuitOpened: outcome.opened };
  }

  const alerts = await applyModuleSnapshot(repo, snapshots, {
    module: payload.module,
    targetId: payload.targetId ?? null,
    data: payload.data,
    nowMs: effectiveNow,
  });

  await breaker.recordSuccess(payload.module, effectiveNow);
  await recordJobSuccess(repo, {
    jobKey: payload.jobKey,
    module: payload.module,
    targetId: payload.targetId ?? null,
    data: payload.data,
    nowMs: effectiveNow,
  });

  return { alerts, circuitOpened: false };
}

async function loadCombinedCookieJar(
  repo: BotRepository,
  encKey: string | undefined,
  nowMs: number,
): Promise<{ jar: CookieJar; priorLastOkAt: Record<SessionScope, number | null> }> {
  const priorLastOkAt: Record<SessionScope, number | null> = {
    pooya: null,
    vu: null,
    oauth: null,
  };
  if (!encKey || !encKey.trim()) {
    return { jar: new CookieJar(), priorLastOkAt };
  }
  const merged: StoredCookie[] = [];
  for (const scope of ["oauth", "pooya", "vu"] as const) {
    try {
      const loaded = await repo.loadEncryptedSession(scope, encKey);
      if (loaded) {
        priorLastOkAt[scope] = loaded.lastOkAt;
        if (loaded.cookies) {
          merged.push(...loaded.cookies);
        }
      }
    } catch {
      // Corrupt or rotated key session is skipped cleanly so fresh OAuth can recover
    }
  }
  return { jar: CookieJar.deserialize(merged, nowMs), priorLastOkAt };
}

async function saveCombinedCookieJar(
  repo: BotRepository,
  jar: CookieJar,
  encKey: string | undefined,
  nowMs: number,
  verifiedScopes: ReadonlySet<SessionScope>,
  priorLastOkAt: Record<SessionScope, number | null>,
): Promise<void> {
  if (!encKey || !encKey.trim()) return;
  const all = jar.serialize(nowMs);
  if (all.length === 0) return;

  const grouped: Record<SessionScope, StoredCookie[]> = {
    pooya: [],
    vu: [],
    oauth: [],
  };
  for (const cookie of all) {
    const domain = cookie.domain.toLowerCase();
    if (domain === "pooya.um.ac.ir" || domain.endsWith(".pooya.um.ac.ir")) {
      grouped.pooya.push(cookie);
    } else if (domain === "vu.um.ac.ir" || domain.endsWith(".vu.um.ac.ir")) {
      grouped.vu.push(cookie);
    } else {
      grouped.oauth.push(cookie);
    }
  }

  for (const scope of ["pooya", "vu", "oauth"] as const) {
    if (grouped[scope].length > 0) {
      const nextLastOkAt = verifiedScopes.has(scope) ? nowMs : priorLastOkAt[scope];
      await repo.saveEncryptedSession(scope, grouped[scope], encKey, nowMs, nextLastOkAt);
    }
  }
}

/**
 * Executes one scheduled or manual DIRECT mode tick:
 * 1) Always evaluates and dispatches local D1 reminders (unless `forceModule` is set),
 * 2) Plans due portal jobs,
 * 3) Acquires D1 Single-Flight Lock (`portal_sync`) and executes jobs sequentially,
 * 4) Routes errors through `CircuitBreaker` and always releases the lock in `finally`.
 */
export async function executeDirectTick(params: {
  env: Env;
  repo: BotRepository;
  snapshots: SnapshotRepository;
  nowMs?: number;
  fetchImpl?: typeof fetch;
  delayMs?: number;
  sendAlert: (alert: PendingAlert) => Promise<void>;
  forceModule?: PlannedJobModule;
}): Promise<TickSummary> {
  const nowMs = params.nowMs ?? Date.now();
  let remindersSent = 0;
  let alertsEmitted = 0;

  if (!params.forceModule) {
    alertsEmitted += (await dispatchChanges(params.env.DB, params.repo, params.sendAlert, nowMs)).sent;
    const dueReminders = await collectDueReminders(params.repo, params.snapshots, nowMs);
    if (dueReminders.length > 0) {
      const dispatchRes = await dispatchPendingAlerts(
        params.repo,
        dueReminders,
        params.sendAlert,
        nowMs,
      );
      remindersSent = dispatchRes.sent;
      alertsEmitted += dispatchRes.sent;
    }
  }

  const { transportMode } = await params.repo.getSettings();
  const dueJobs = await planDuePortalJobs(params.repo, params.snapshots, nowMs, {
    forceModule: params.forceModule,
  });
  const plannedJobs = dueJobs.filter(job => !usesRelay(transportMode, job.module));

  if (plannedJobs.length === 0) {
    return {
      remindersSent,
      jobsPlanned: 0,
      jobsExecuted: 0,
      failureCodes: [],
      alertsEmitted,
      lockAcquired: false,
      circuitOpened: false,
    };
  }

  const ownerId = crypto.randomUUID();
  const lockAcquired = await params.repo.acquireLock(LOCK_NAME, ownerId, LOCK_TTL_MS, nowMs);
  if (!lockAcquired) {
    return {
      remindersSent,
      jobsPlanned: plannedJobs.length,
      jobsExecuted: 0,
      failureCodes: [],
      alertsEmitted,
      lockAcquired: false,
      circuitOpened: false,
    };
  }

  let jobsExecuted = 0;
  const failureCodes: TickSummary["failureCodes"] = [];
  let circuitOpened = false;

  try {
    const settings = await params.repo.getSettings();
    const account = await readAccount(params.env.DB);
    if (
      settings.circuitState !== "CLOSED" ||
      settings.transportMode !== transportMode ||
      (account.version !== "0" && !account.direct_secret) ||
      (await pendingChange(params.env.DB, nowMs))
    ) {
      return {
        remindersSent,
        jobsPlanned: plannedJobs.length,
        jobsExecuted,
        failureCodes,
        alertsEmitted,
        lockAcquired: true,
        circuitOpened: settings.circuitState === "OPEN",
      };
    }
    const { jar, priorLastOkAt } = await loadCombinedCookieJar(
      params.repo,
      params.env.SESSION_ENC_KEY,
      nowMs,
    );
    const verifiedScopes = new Set<SessionScope>();
    const extraReadOnlyRules = buildPooyaCustomReadOnlyRules({
      pooyaFoodMenuUrl: settings.pooyaFoodMenuUrl,
      pooyaFoodReserveUrl: settings.pooyaFoodReserveUrl,
      pooyaAttendanceUrl: settings.pooyaAttendanceUrl,
    });

    const http = new PortalHttpClient(jar, {
      fetchImpl: params.fetchImpl,
      extraReadOnlyRules,
    });
    const auth = new UmAuthClient(http, await directCredentials(params.env, account));
    const breaker = new CircuitBreaker(params.repo);
    const delayMs = params.delayMs ?? (params.fetchImpl ? 0 : 1000);

    let pooyaMainPage: PortalResponse | null = null;
    let vuSession: { sesskey: string; dashboardHtml: string } | null = null;
    let tickActionEvents: MoodleCalendarActionEvent[] | null = null;

    const ensurePooya = async (): Promise<PortalResponse> => {
      if (!pooyaMainPage) {
        const res = await auth.ensurePooyaSession();
        pooyaMainPage = res.page;
      }
      return pooyaMainPage;
    };

    const ensureVu = async (): Promise<{ sesskey: string; dashboardHtml: string }> => {
      if (!vuSession) {
        const res = await auth.ensureVuSession();
        vuSession = { sesskey: res.sesskey, dashboardHtml: res.page.text };
      }
      return vuSession;
    };

    const fetchFoodData = async (): Promise<NonNullable<PooyaBundleData["food"]>> => {
      const menuUrl = settings.pooyaFoodMenuUrl ?? DEFAULT_POOYA_FOOD_MENU_URL;
      const reserveUrl = settings.pooyaFoodReserveUrl ?? DEFAULT_POOYA_FOOD_RESERVE_URL;
      const menuRes = await http.get(menuUrl, POOYA_MAIN_FRAME_URL);
      assertAuthenticatedPooyaResponse(menuRes, "fetching Pooya food menu");
      const menuExpiry = diningExpiry(menuRes.text);
      if (menuExpiry) return { expiredOn: menuExpiry };
      const reserveRes = await http.get(reserveUrl, menuUrl);
      assertAuthenticatedPooyaResponse(reserveRes, "fetching Pooya food reservations");
      const reserveExpiry = diningExpiry(reserveRes.text);
      if (reserveExpiry) return { expiredOn: reserveExpiry };
      return {
        menu: parsePooyaFoodMenu(menuRes.text, nowMs),
        reservations: parsePooyaFoodReservations(reserveRes.text, nowMs),
      };
    };

    const fetchGradesData = async (): Promise<PooyaGradeItem[]> => {
      const res = await http.get(POOYA_GRADE_ITEMS_URL, POOYA_MAIN_FRAME_URL);
      assertAuthenticatedPooyaResponse(res, "fetching Pooya grades");
      return parsePooyaGrades(res.text, nowMs);
    };

    const fetchAttendanceData = async (): Promise<AttendanceCourseRecord[]> => {
      const attUrl = settings.pooyaAttendanceUrl ?? DEFAULT_POOYA_ATTENDANCE_URL;
      const res = await http.get(attUrl, POOYA_MAIN_FRAME_URL);
      assertAuthenticatedPooyaResponse(res, "fetching Pooya attendance");
      return parsePooyaAttendance(res.text, nowMs);
    };

    const fetchScheduleData = async (): Promise<PooyaScheduleSnapshot> => {
      const res = await http.get(POOYA_SCHEDULE_URL, POOYA_MAIN_FRAME_URL);
      assertAuthenticatedPooyaResponse(res, "fetching Pooya schedule");
      return parsePooyaSchedule(res.text, nowMs);
    };

    const runDirectJob = async (job: PlannedPortalJob): Promise<unknown> => {
      switch (job.module) {
        case "pooya_bundle": {
          const mainPage = await ensurePooya();
          const subTasks = job.subTasks ?? ["term", "grades"];
          const bundle: PooyaBundleData = {};

          if (subTasks.includes("term")) {
            let termPage = mainPage;
            if (!mainPage.url.includes("PuyaMainFrame2.php")) {
              termPage = await http.get(POOYA_MAIN_FRAME_URL);
              assertAuthenticatedPooyaResponse(termPage, "fetching Pooya main frame");
            }
            bundle.term = parsePooyaTermInfo(termPage.text, nowMs);
          }
          if (subTasks.includes("schedule")) {
            bundle.schedule = await fetchScheduleData();
          }
          if (subTasks.includes("grades")) {
            bundle.grades = await fetchGradesData();
          }
          if (subTasks.includes("food")) {
            bundle.food = await fetchFoodData();
          }
          if (subTasks.includes("attendance")) {
            bundle.attendance = await fetchAttendanceData();
          }
          return bundle;
        }
        case "pooya_food": {
          await ensurePooya();
          return fetchFoodData();
        }
        case "pooya_grades": {
          await ensurePooya();
          return fetchGradesData();
        }
        case "pooya_attendance": {
          await ensurePooya();
          return fetchAttendanceData();
        }
        case "pooya_schedule": {
          const mainPage = await ensurePooya();
          const snapshot = await fetchScheduleData();
          if (mainPage.url.includes("PuyaMainFrame2.php")) {
            try {
              snapshot.term = parsePooyaTermInfo(mainPage.text, nowMs);
            } catch {
              // Best-effort parity capture from already-fetched main frame
            }
          }
          return snapshot;
        }
        case "vu_courses_sync": {
          const vu = await ensureVu();
          return fetchVuCourses(http, vu.sesskey, vu.dashboardHtml, nowMs);
        }
        case "vu_action_events": {
          const vu = await ensureVu();
          const events = await fetchVuActionEvents(http, vu.sesskey, Math.floor(nowMs / 1000));
          tickActionEvents = events;
          return events;
        }
        case "vu_course": {
          const vu = await ensureVu();
          const courseId = job.targetId;
          if (!courseId) {
            throw new PortalError("PARSE_MISMATCH", "vu_course job missing targetId");
          }
          const courses = await params.snapshots.listVuCourses(true);
          const course = courses.find((c) => c.courseId === courseId);
          const courseUrl =
            course?.url ?? `https://vu.um.ac.ir/course/view.php?id=${encodeURIComponent(courseId)}`;

          const courseHtml = await fetchVuCoursePage(http, courseUrl);
          const activities = parseVuCourseActivities(courseHtml, courseUrl);
          let submissions: VuAssignSubmissionRow[] = [];
          if (activities.some((a) => a.moduleType === "assign")) {
            const assignHtml = await fetchVuAssignIndex(http, courseId);
            submissions = parseVuAssignIndex(
              assignHtml,
              `https://vu.um.ac.ir/mod/assign/index.php?id=${encodeURIComponent(courseId)}`,
            );
          }

          return {
            courseId,
            courseTitle: course?.title,
            activities,
            actionEvents: tickActionEvents ?? [],
            submissions,
          } satisfies VuCourseData;
        }
      }
    };

    for (let i = 0; i < plannedJobs.length; i++) {
      const job = plannedJobs[i]!;
      if (i > 0 && delayMs > 0) {
        await sleep(delayMs);
      }

      try {
        const data = await runDirectJob(job);
        if ((await readAccount(params.env.DB)).version !== account.version) break;
        const jobAlerts = await applyModuleSnapshot(params.repo, params.snapshots, {
          module: job.module,
          targetId: job.targetId,
          data,
          nowMs,
        });

        if (jobAlerts.length > 0) {
          const dispatchRes = await dispatchChanges(
            params.env.DB, params.repo, params.sendAlert, nowMs, jobAlerts,
          );
          alertsEmitted += dispatchRes.sent;
        }

        await breaker.recordSuccess(job.module, nowMs);
        if (job.module.startsWith("pooya_")) {
          verifiedScopes.add("pooya");
          verifiedScopes.add("oauth");
        } else if (job.module.startsWith("vu_")) {
          verifiedScopes.add("vu");
          verifiedScopes.add("oauth");
        }
        await recordJobSuccess(params.repo, {
          jobKey: job.jobKey,
          module: job.module,
          targetId: job.targetId,
          data,
          subTasks: job.subTasks,
          nowMs,
        });

        jobsExecuted += 1;
      } catch (err) {
        const outcome = await breaker.recordFailure(job.module, err, nowMs);
        failureCodes.push(outcome.code);
        await params.repo.markJobResult(
          job.jobKey,
          job.module,
          job.targetId,
          nowMs + 15 * 60_000,
          outcome.code,
          true,
          nowMs,
        );
        jobsExecuted += 1;

        if (outcome.opened) {
          circuitOpened = true;
          const adminAlert = buildCircuitOpenedAlert(outcome, nowMs);
          const dispatchRes = await dispatchPendingAlerts(
            params.repo,
            [adminAlert],
            params.sendAlert,
            nowMs,
          );
          alertsEmitted += dispatchRes.sent;
          break;
        }
      }
    }

    if ((await readAccount(params.env.DB)).version === account.version)
      await saveCombinedCookieJar(
        params.repo,
        jar,
        params.env.SESSION_ENC_KEY,
        nowMs,
        verifiedScopes,
        priorLastOkAt,
      );
  } finally {
    await params.repo.releaseLock(LOCK_NAME, ownerId);
  }

  return {
    remindersSent,
    jobsPlanned: plannedJobs.length,
    jobsExecuted,
    failureCodes,
    alertsEmitted,
    lockAcquired: true,
    circuitOpened,
  };
}
