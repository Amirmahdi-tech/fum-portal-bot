import type { BotRepository } from "../db/repository";
import type { SnapshotRepository } from "../db/snapshots";
import { getTehranParts, isWithinQuietHours, type TehranDateParts } from "../lib/jalali";
import { detectNextWeekMenuOpened } from "../portal/pooya/food";
import type { BotSettings, PortalJob } from "../types/domain";
import { getNextWeekJalaliRange } from "./reminders";

export type PlannedJobModule =
  | "pooya_bundle"
  | "pooya_food"
  | "pooya_grades"
  | "pooya_attendance"
  | "pooya_schedule"
  | "vu_courses_sync"
  | "vu_action_events"
  | "vu_course";

export type PooyaSubTask = "term" | "schedule" | "grades" | "food" | "attendance";

export interface PlannedPortalJob {
  jobKey: string;
  module: PlannedJobModule;
  targetId: string | null;
  subTasks?: PooyaSubTask[];
  reason: string;
}

const MIN_MS = 60_000;
const HOUR_MS = 3_600_000;
const SEVEN_DAYS_MS = 7 * 86_400_000;
const COALESCED_WINDOW_MINUTES = 25;
const TUE_FOOD_PROBE_INTERVAL_MS = 30 * MIN_MS;
const EXAM_GRADES_INTERVAL_MS = 30 * MIN_MS;
const VU_COURSES_SYNC_INTERVAL_MS = 12 * HOUR_MS;
const MAX_VU_COURSES_PER_TICK = 2;
const MAX_JOBS_PER_NORMAL_TICK = 5;

function isMinuteInWindow(tehran: TehranDateParts, startMin: number, widthMin: number): boolean {
  const nowMin = tehran.hour * 60 + tehran.minute;
  return nowMin >= startMin && nowMin < startMin + widthMin;
}

function hasRunInCurrentWindow(
  job: PortalJob | undefined,
  tehran: TehranDateParts,
  startMin: number,
  widthMin: number,
  nowMs: number,
): boolean {
  if (!job?.lastRunAt) return false;
  if (nowMs - job.lastRunAt < widthMin * MIN_MS) {
    return true;
  }
  const lastTehran = getTehranParts(new Date(job.lastRunAt));
  return (
    lastTehran.isoDate === tehran.isoDate &&
    isMinuteInWindow(lastTehran, startMin, widthMin)
  );
}

function hasElapsed(lastRunAt: number | null | undefined, intervalMs: number, nowMs: number): boolean {
  if (lastRunAt === null || lastRunAt === undefined) return true;
  return nowMs - lastRunAt >= intervalMs;
}

// A queued VU read can outlive a transport change. Keep the normal batch
// limits and let the next result consume the queue marker.
function isVuReadDue(
  job: PortalJob | undefined,
  intervalMs: number,
  nowMs: number,
  lastCheckedAt?: number | null,
): boolean {
  if (job && (job.lastStatus === "queued" || job.lastStatus === "queued_manual")) {
    return job.nextRunAt <= nowMs;
  }
  const lastAttemptAt = Math.max(lastCheckedAt ?? 0, job?.lastRunAt ?? 0);
  return lastAttemptAt === 0 || nowMs - lastAttemptAt >= intervalMs;
}

function hasAnyPooyaModuleEnabled(settings: BotSettings): boolean {
  const m = settings.enabledModules;
  return m.pooyaFood || m.pooyaSchedule || m.pooyaGrades || m.pooyaAttendance;
}

async function planForcedJobs(
  snapshots: SnapshotRepository,
  settings: BotSettings,
  forceModule: PlannedJobModule,
): Promise<PlannedPortalJob[]> {
  if (forceModule === "pooya_bundle") {
    const subTasks: PooyaSubTask[] = [];
    if (hasAnyPooyaModuleEnabled(settings)) subTasks.push("term");
    if (settings.enabledModules.pooyaSchedule) subTasks.push("schedule");
    if (settings.enabledModules.pooyaGrades) subTasks.push("grades");
    if (settings.enabledModules.pooyaFood) subTasks.push("food");
    if (settings.enabledModules.pooyaAttendance) subTasks.push("attendance");
    return [
      {
        jobKey: "pooya:manual:bundle",
        module: "pooya_bundle",
        targetId: null,
        subTasks: subTasks.length > 0 ? subTasks : ["term", "schedule", "grades", "food", "attendance"],
        reason: "manual_force",
      },
    ];
  }

  if (forceModule === "vu_course") {
    const unmuted = await snapshots.listVuCourses(false);
    const ordered = unmuted
      .slice()
      .sort((a, b) => (a.lastCheckedAt ?? 0) - (b.lastCheckedAt ?? 0) || a.courseId.localeCompare(b.courseId))
      .slice(0, MAX_VU_COURSES_PER_TICK);
    return ordered.map((course) => ({
      jobKey: `vu:course:${course.courseId}`,
      module: "vu_course",
      targetId: course.courseId,
      reason: "manual_force",
    }));
  }

  const jobKey =
    forceModule === "vu_courses_sync"
      ? "vu:courses_sync"
      : forceModule === "vu_action_events"
        ? "vu:action_events"
        : forceModule === "pooya_grades"
          ? "pooya:grades"
          : `manual:${forceModule}`;

  return [
    {
      jobKey,
      module: forceModule,
      targetId: null,
      reason: "manual_force",
    },
  ];
}

/**
 * Plans anti-ban round-robin portal sync jobs for the current cron tick.
 * A manual request can override quiet hours and pause, never the circuit breaker.
 */
export async function planDuePortalJobs(
  repo: BotRepository,
  snapshots: SnapshotRepository,
  nowMs: number,
  opts?: { forceModule?: PlannedJobModule },
): Promise<PlannedPortalJob[]> {
  const settings = await repo.getSettings();

  if (settings.circuitState !== "CLOSED") return [];
  if (opts?.forceModule) {
    return planForcedJobs(snapshots, settings, opts.forceModule);
  }

  const tehran = getTehranParts(new Date(nowMs));
  if (
    settings.botState !== "ACTIVE" ||
    isWithinQuietHours(tehran, settings.quietHoursStart, settings.quietHoursEnd)
  ) {
    return [];
  }

  const [jobsList, termState, allVuCourses, foodMenu] = await Promise.all([
    repo.listJobs(),
    snapshots.getPooyaTermState(),
    settings.enabledModules.vu ? snapshots.listVuCourses(true) : Promise.resolve([]),
    settings.enabledModules.pooyaFood ? snapshots.listFoodMenu() : Promise.resolve([]),
  ]);

  const jobsByKey = new Map<string, PortalJob>();
  for (const job of jobsList) {
    jobsByKey.set(job.jobKey, job);
  }

  const planned: PlannedPortalJob[] = [];
  let bundleSubTasks: PooyaSubTask[] = [];

  // 1. Coalesced Pooya Windows (25 min wide, gated at most once per window)
  const morningStart = 7 * 60 + 30;
  const afternoonStart = 14 * 60 + 30;
  const eveningStart = 20 * 60 + 30;

  if (
    isMinuteInWindow(tehran, morningStart, COALESCED_WINDOW_MINUTES) &&
    !hasRunInCurrentWindow(
      jobsByKey.get("pooya:window:morning"),
      tehran,
      morningStart,
      COALESCED_WINDOW_MINUTES,
      nowMs,
    )
  ) {
    const subTasks: PooyaSubTask[] = [];
    if (
      hasAnyPooyaModuleEnabled(settings) &&
      (!termState || nowMs - termState.updatedAt > SEVEN_DAYS_MS)
    ) {
      subTasks.push("term");
    }
    if (settings.enabledModules.pooyaFood) subTasks.push("food");
    if (settings.enabledModules.pooyaGrades) subTasks.push("grades");

    if (subTasks.length > 0) {
      bundleSubTasks = subTasks;
      planned.push({
        jobKey: "pooya:window:morning",
        module: "pooya_bundle",
        targetId: null,
        subTasks,
        reason: "coalesced_morning_window",
      });
    }
  } else if (
    isMinuteInWindow(tehran, afternoonStart, COALESCED_WINDOW_MINUTES) &&
    !hasRunInCurrentWindow(
      jobsByKey.get("pooya:window:afternoon"),
      tehran,
      afternoonStart,
      COALESCED_WINDOW_MINUTES,
      nowMs,
    )
  ) {
    const subTasks: PooyaSubTask[] = [];
    if (settings.enabledModules.pooyaAttendance) subTasks.push("attendance");
    if (settings.enabledModules.pooyaGrades) subTasks.push("grades");

    if (subTasks.length > 0) {
      bundleSubTasks = subTasks;
      planned.push({
        jobKey: "pooya:window:afternoon",
        module: "pooya_bundle",
        targetId: null,
        subTasks,
        reason: "coalesced_afternoon_window",
      });
    }
  } else if (
    isMinuteInWindow(tehran, eveningStart, COALESCED_WINDOW_MINUTES) &&
    !hasRunInCurrentWindow(
      jobsByKey.get("pooya:window:evening"),
      tehran,
      eveningStart,
      COALESCED_WINDOW_MINUTES,
      nowMs,
    )
  ) {
    const subTasks: PooyaSubTask[] = [];
    if (settings.enabledModules.pooyaAttendance) subTasks.push("attendance");
    if (settings.enabledModules.pooyaGrades) subTasks.push("grades");
    if (settings.enabledModules.pooyaFood && (tehran.dayOfWeek === 3 || tehran.dayOfWeek === 4)) {
      subTasks.push("food");
    }
    if (
      settings.enabledModules.pooyaSchedule &&
      (tehran.dayOfWeek === 5 || !settings.scheduleInitialized)
    ) {
      subTasks.push("term", "schedule");
    }

    if (subTasks.length > 0) {
      bundleSubTasks = subTasks;
      planned.push({
        jobKey: "pooya:window:evening",
        module: "pooya_bundle",
        targetId: null,
        subTasks,
        reason: "coalesced_evening_window",
      });
    }
  }

  const bundleCoversFood = bundleSubTasks.includes("food");
  const bundleCoversGrades = bundleSubTasks.includes("grades");

  // 2. Tuesday Food-Open Probe (Tuesday 14:00..18:30 Tehran, stops as soon as next week's menu is in D1)
  const nowMin = tehran.hour * 60 + tehran.minute;
  if (
    tehran.dayOfWeek === 3 &&
    nowMin >= 14 * 60 &&
    nowMin <= 18 * 60 + 30 &&
    settings.enabledModules.pooyaFood &&
    !bundleCoversFood
  ) {
    const nextWeek = getNextWeekJalaliRange(nowMs);
    const nextWeekDays = detectNextWeekMenuOpened(
      foodMenu,
      nextWeek.startJalali,
      nextWeek.endJalali,
    );
    const tueFoodJob = jobsByKey.get("pooya:tue_food");
    if (
      nextWeekDays.length === 0 &&
      hasElapsed(tueFoodJob?.lastRunAt, TUE_FOOD_PROBE_INTERVAL_MS, nowMs)
    ) {
      planned.push({
        jobKey: "pooya:tue_food",
        module: "pooya_food",
        targetId: null,
        reason: "tuesday_food_open_probe",
      });
    }
  }

  // 3. Exam Mode: pooya_grades every 30 min outside coalesced windows
  if (settings.examMode && settings.enabledModules.pooyaGrades && !bundleCoversGrades) {
    const gradesJob = jobsByKey.get("pooya:grades");
    if (hasElapsed(gradesJob?.lastRunAt, EXAM_GRADES_INTERVAL_MS, nowMs)) {
      planned.push({
        jobKey: "pooya:grades",
        module: "pooya_grades",
        targetId: null,
        reason: "exam_mode_grades",
      });
    }
  }

  // 4. VU Round-Robin
  if (settings.enabledModules.vu) {
    const vuIntervalMs = Math.max(1, settings.vuIntervalMinutes) * MIN_MS;
    const coursesSyncJob = jobsByKey.get("vu:courses_sync");

    if (
      isVuReadDue(
        coursesSyncJob,
        allVuCourses.length === 0 ? vuIntervalMs : VU_COURSES_SYNC_INTERVAL_MS,
        nowMs,
      )
    ) {
      planned.push({
        jobKey: "vu:courses_sync",
        module: "vu_courses_sync",
        targetId: null,
        reason: allVuCourses.length === 0 ? "vu_courses_empty" : "vu_courses_periodic_sync",
      });
    }

    const actionEventsJob = jobsByKey.get("vu:action_events");
    if (isVuReadDue(actionEventsJob, vuIntervalMs, nowMs)) {
      planned.push({
        jobKey: "vu:action_events",
        module: "vu_action_events",
        targetId: null,
        reason: "vu_action_events_due",
      });
    }

    const dueCourses = allVuCourses
      .filter((course) => {
        if (course.isMuted) return false;
        const job = jobsByKey.get(`vu:course:${course.courseId}`);
        return isVuReadDue(job, vuIntervalMs, nowMs, course.lastCheckedAt);
      })
      .sort(
        (a, b) =>
          (a.lastCheckedAt ?? 0) - (b.lastCheckedAt ?? 0) ||
          a.courseId.localeCompare(b.courseId),
      )
      .slice(0, MAX_VU_COURSES_PER_TICK);

    for (const course of dueCourses) {
      planned.push({
        jobKey: `vu:course:${course.courseId}`,
        module: "vu_course",
        targetId: course.courseId,
        reason: "vu_course_round_robin",
      });
    }
  }

  // Both Telegram relay requests and manual D1 requests may survive a
  // switch to DIRECT. Consume one known, due queue key at a time.
  if (settings.transportMode === "DIRECT") {
    const modules = [
      ["pooya_schedule", settings.enabledModules.pooyaSchedule, "manual:pooya_schedule"],
      ["pooya_grades", settings.enabledModules.pooyaGrades, "pooya:grades"],
      ["pooya_grades", settings.enabledModules.pooyaGrades, "manual:pooya_grades"],
      ["pooya_food", settings.enabledModules.pooyaFood, "pooya:tue_food"],
      ["pooya_food", settings.enabledModules.pooyaFood, "manual:pooya_food"],
      ["pooya_attendance", settings.enabledModules.pooyaAttendance, "manual:pooya_attendance"],
    ] as const;
    for (const [module, enabled, jobKey] of modules) {
      const job = jobsByKey.get(jobKey);
      if (
        !enabled || job?.module !== module ||
        (job.lastStatus !== "queued_manual" && job.lastStatus !== "queued") ||
        job.nextRunAt > nowMs || planned.some(p => p.module === module) ||
        bundleSubTasks.some(task => module === `pooya_${task}`)
      ) continue;
      planned.unshift({ jobKey, module, targetId: null, reason: "manual_queued" });
      break;
    }
  }
  return planned.slice(0, MAX_JOBS_PER_NORMAL_TICK);
}
