import { formatJalaliDateTime, toPersianDigits as fa } from "../../lib/jalali";
import type { BotSettings, VuCourseSummary } from "../../types/domain";

// A single course read is not a calendar refresh (and vice versa). Report the
// observed rolling window, not a promise that every course fits into one tick.
export function vuCoverage(
  settings: BotSettings,
  courses: readonly VuCourseSummary[],
  sync: Record<string, number>,
  now: number,
) {
  if (!settings.enabledModules.vu) {
    return { text: "بررسی تکالیف و آزمون‌های VU خاموش است.", partial: true };
  }

  const minutes = Math.max(1, settings.vuIntervalMinutes);
  const valid = (time: number | null | undefined): time is number =>
    time != null && time > 0 && time <= now;
  const recent = (time: number | null | undefined) => valid(time) && now - time <= minutes * 60_000;
  const stamp = (time: number | undefined) =>
    valid(time) ? formatJalaliDateTime(time) : "زمان بررسی ثبت نشده";
  const active = courses.filter((course) => !course.isMuted);
  const checked = active.filter((course) => course.initialized && recent(course.lastCheckedAt)).length;
  const count = active.length
    ? "در " + fa(minutes) + " دقیقهٔ اخیر، " + fa(checked) + " از " + fa(active.length) + " درس فعال بررسی شد"
    : "درسی برای بررسی فعال نیست";
  const text = [
    count,
    "تقویم: " + stamp(sync.vu_action_events),
    "فهرست درس‌ها: " + stamp(sync.vu_courses_sync),
  ].join(" · ");
  return {
    text,
    partial: !active.length || checked < active.length || !recent(sync.vu_action_events),
  };
}
