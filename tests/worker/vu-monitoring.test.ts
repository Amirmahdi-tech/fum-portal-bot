import { env } from "cloudflare:workers";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { BotRepository } from "../../src/db/repository";
import { SnapshotRepository } from "../../src/db/snapshots";
import { formatJalaliDateTime } from "../../src/lib/jalali";
import { studentView } from "../../src/panel/student";
import { ingestRelaySnapshot } from "../../src/scheduler/executor";
import { collectDueReminders, dispatchPendingAlerts } from "../../src/scheduler/reminders";
import { TelegramClient } from "../../src/telegram/api";
import { handleStudentCommand } from "../../src/telegram/commands";
import { formatDeadlines } from "../../src/telegram/formatters";
import type { VuItemRecord } from "../../src/types/domain";
import { applyTestMigrations } from "./helpers/db";

const minute = 60_000;
const now = Date.UTC(2026, 11, 14, 6, 15); // 09:45 Tehran
const opensAt = now + 15 * minute;
const quiz: VuItemRecord = {
  cmid: "42",
  courseId: "1",
  moduleType: "quiz",
  title: "آزمون <الف>",
  url: "https://vu.um.ac.ir/mod/quiz/view.php?id=42",
  opensAt,
  dueAt: opensAt + 20 * minute,
  submissionStatus: "new",
  contentHash: "sample",
  firstSeenAt: now,
  updatedAt: now,
};

describe("VU coverage and quiz openings (local D1 only)", () => {
  const repo = new BotRepository(env.DB);
  const snapshots = new SnapshotRepository(env.DB);

  async function course(courseId: string, lastCheckedAt: number | null, isMuted = false) {
    await snapshots.upsertVuCourse({
      courseId,
      title: "ریاضی & جبر",
      url: "https://vu.um.ac.ir/course/view.php?id=" + courseId,
      initialized: lastCheckedAt !== null,
      lastCheckedAt,
      isMuted,
    });
  }

  async function message(command: string) {
    let text = "";
    const tg = new TelegramClient("synthetic", async (_, init) => {
      text = JSON.parse(String(init?.body)).text;
      return Response.json({ ok: true, result: { message_id: 1 } });
    });
    await handleStudentCommand(command, 1, repo, snapshots, tg, now);
    return text;
  }

  beforeAll(async () => {
    await applyTestMigrations(env.DB);
  });

  beforeEach(async () => {
    const tables = ["vu_items", "vu_courses", "sent_alerts", "settings", "sync_success", "job_schedule"];
    await env.DB.batch(tables.map((table) => env.DB.prepare("DELETE FROM " + table)));
    await course("1", now - 5 * minute);
  });

  it("separates a partial course scan, the calendar and the roster even after a recent generic sync", async () => {
    await course("2", null);
    await course("3", now - 16 * minute);
    await course("4", now, true);
    await repo.noteSuccess(["vu"], now);
    const panel = await studentView(repo, env.DB, now);
    expect(panel.notes.todo).toContain("۱ از ۳ درس فعال");
    expect(panel.notes.todo).toContain("تقویم: زمان بررسی ثبت نشده");
    expect(panel.notes.todo).not.toContain("ریاضی");
    const empty = await message("/deadlines");
    expect(empty).toContain(panel.notes.todo);
    expect(empty).not.toContain("کار تحویل‌نشده‌ای در پیش نیست");
    await snapshots.upsertVuItems([quiz]);
    for (const command of ["/deadlines", "/today", "/menu"]) {
      const text = await message(command);
      expect(text).toContain("۱ از ۳ درس فعال");
      expect(text).toContain("آزمون &lt;الف&gt;");
    }
    expect(await message("/deadlines")).toContain("شروع آزمون: " + formatJalaliDateTime(opensAt));
    expect((await studentView(repo, env.DB, now)).tasks[0]?.opens).toBe(formatJalaliDateTime(opensAt));
  });

  it("uses each successful source's own fetch time, not the last successful VU job", async () => {
    const calendar = now - 65 * minute;
    const roster = now - 8 * minute;
    for (const [jobKey, module, fetchedAt] of [
      ["vu:action_events", "vu_action_events", calendar],
      ["vu:courses_sync", "vu_courses_sync", roster],
    ] as const) {
      await ingestRelaySnapshot(repo, snapshots, { jobKey, module, ok: true, fetchedAt, data: [] }, now);
    }
    await repo.noteSuccess(["vu"], now);
    const status = (await studentView(repo, env.DB, now)).notes.todo;
    expect(status).toContain("۱ از ۱ درس فعال");
    expect(status).toContain("تقویم: " + formatJalaliDateTime(calendar));
    expect(status).toContain("فهرست درس‌ها: " + formatJalaliDateTime(roster));
    expect(await message("/deadlines")).toContain(status);
  });

  it("uses the selected review interval, rejects future checks and hides disabled VU data", async () => {
    await repo.updateSettings({ vuIntervalMinutes: 30 }, now);
    await course("2", now - 30 * minute);
    await course("3", now + minute);
    expect((await studentView(repo, env.DB, now)).notes.todo).toContain("۲ از ۳ درس فعال");
    await snapshots.upsertVuItems([quiz]);
    const { enabledModules } = await repo.getSettings();
    await repo.updateSettings({ enabledModules: { ...enabledModules, vu: false } }, now);
    expect((await studentView(repo, env.DB, now)).notes.todo).toContain("خاموش");
    expect(await message("/deadlines")).toContain("خاموش");
    expect(await message("/deadlines")).not.toContain("آزمون &lt;الف&gt;");
    expect(await collectDueReminders(repo, snapshots, now)).toEqual([]);
  });

  it("shares the actual quiz window with Calendar but keeps the one-hour assignment fallback", async () => {
    const assignment = { ...quiz, moduleType: "assign", cmid: "43" };
    await snapshots.upsertVuItems([quiz, assignment]);
    const panel = await studentView(repo, env.DB, now);
    const tg = formatDeadlines(await snapshots.listUpcomingVuDeadlines(now), now);
    const dates = (url: string) => new URL(url).searchParams.get("dates");
    const expected = ["20261214T063000Z/20261214T065000Z", "20261214T055000Z/20261214T065000Z"];
    expect(panel.tasks.map((task) => dates(task.calendar))).toEqual(expected);
    const buttons = tg.replyMarkup!.inline_keyboard.flat().filter((b) => b.url?.includes("calendar.google"));
    expect(buttons.map((b) => dates(b.url!))).toEqual(expected);
  });

  it("prefers one start alert with both times, retries failures, and only re-arms on a new opening", async () => {
    await snapshots.upsertVuItems([quiz]);
    const before = await collectDueReminders(repo, snapshots, now - 1);
    expect(before.map((a) => a.category)).toEqual(["vu_deadline"]);
    const first = await collectDueReminders(repo, snapshots, now);
    expect(first.map((a) => a.dedupKey)).toEqual(["vu:quiz_open:42:" + opensAt]);
    expect(first[0]?.text).toContain("۱۵ دقیقه");
    expect(first[0]?.text).toContain("۱۰:۰۰");
    expect(first[0]?.text).toContain("۱۰:۲۰");
    expect(first[0]?.text).toContain("آزمون &lt;الف&gt;");
    expect(first[0]?.text).toContain("ریاضی &amp; جبر");
    expect(first[0]?.text).toContain(quiz.url);
    const failure = await dispatchPendingAlerts(repo, first, async () => { throw Error("offline"); }, now);
    expect(failure.failed).toBe(1);
    const retry = await collectDueReminders(repo, snapshots, now + 5 * minute);
    expect(retry[0]?.text).toContain("۱۰ دقیقه");
    await dispatchPendingAlerts(repo, retry, async () => {}, now + 5 * minute);
    await snapshots.upsertVuItems([{ ...quiz, dueAt: opensAt + 40 * minute }]);
    expect(await collectDueReminders(repo, snapshots, now + 10 * minute)).toEqual([]);
    await snapshots.upsertVuItems([{ ...quiz, opensAt: opensAt + 5 * minute }]);
    const rescheduled = await collectDueReminders(repo, snapshots, now + 10 * minute);
    expect(rescheduled.map((a) => a.dedupKey)).toEqual(["vu:quiz_open:42:" + (opensAt + 5 * minute)]);
  });

  it("handles an opening without a close; excludes muted, submitted, invalid and non-quiz items", async () => {
    await course("2", now, true);
    await snapshots.upsertVuItems([
      { ...quiz, dueAt: null },
      { ...quiz, cmid: "43", courseId: "2" },
      { ...quiz, cmid: "44", submissionStatus: "submitted" },
      { ...quiz, cmid: "45", dueAt: opensAt },
      { ...quiz, cmid: "46", dueAt: now - minute },
      { ...quiz, cmid: "47", moduleType: "assign" },
      { ...quiz, cmid: "48", opensAt: null },
    ]);
    const openings = async (time: number) =>
      (await collectDueReminders(repo, snapshots, time)).filter((a) => a.category === "vu_quiz_open");
    const alerts = await openings(now);
    expect(alerts.map((a) => a.dedupKey)).toEqual(["vu:quiz_open:42:" + opensAt]);
    expect(alerts[0]?.text).not.toContain("پایان:");
    expect(await openings(opensAt)).toEqual([]);
    await repo.updateSettings({ botState: "PAUSED" }, now);
    expect(await openings(now)).toEqual([]);
  });
});
