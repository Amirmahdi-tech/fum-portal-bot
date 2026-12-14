import { env } from "cloudflare:workers";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { BotRepository } from "../../src/db/repository";
import { SnapshotRepository } from "../../src/db/snapshots";
import { runScheduledTick } from "../../src/index";
import { executeDirectTick, ingestRelaySnapshot } from "../../src/scheduler/executor";
import { dispatchChanges } from "../../src/scheduler/outbox";
import { applyTestMigrations } from "./helpers/db";

const now = Date.parse("2026-12-14T07:30:00Z"); // Monday 11:00 Tehran
const min = 60_000;
const db = env.DB;
const repo = new BotRepository(db);
const snapshots = new SnapshotRepository(db);
const localEnv = { ...env, TG_BOT_TOKEN: "test", ALLOWED_CHAT_ID: "7" };
const count = () => db.prepare("SELECT COUNT(*) AS n FROM alert_outbox").first<number>("n");
const grade = (value: string, at = now) => ingestRelaySnapshot(repo, snapshots, {
  jobKey: "pooya:grades", module: "pooya_grades", ok: true, fetchedAt: at,
  data: [{
    itemKey: "exam", courseName: "Math", instructor: null, title: "Exam", category: null,
    gradeValue: value, maxGrade: "20", updatedAt: at, rowHash: value === "13.75" ? "a" : "b",
  }],
}, at);
const course = (gradeText: string | null, at: number) => {
  const item = { cmid: "41", url: "https://vu.um.ac.ir/mod/assign/view.php?id=41", title: "HW" };
  return ingestRelaySnapshot(repo, snapshots, {
    jobKey: "vu:course:8", module: "vu_course", targetId: "8", ok: true, fetchedAt: at,
    data: {
      courseId: "8", courseTitle: "Math",
      activities: [{ ...item, moduleType: "assign", inlineDueAt: null, inlineOpensAt: null, sectionName: "" }],
      submissions: gradeText === null ? [] : [
        { ...item, submissionStatus: "submitted", dueAt: null, dueText: "", gradeText },
      ],
    },
  }, at);
};

describe("Durable change alerts", () => {
  beforeAll(async () => applyTestMigrations(db));
  beforeEach(async () => {
    await db.batch([
      ...["settings", "alert_outbox", "sent_alerts", "sync_locks", "vu_items", "vu_courses", "pooya_grades",
        "runtime_logs", "sync_success", "job_schedule", "relay_state"].map(t => db.prepare("DELETE FROM " + t)),
      db.prepare("UPDATE portal_account SET version='0'"),
    ]);
    await repo.updateSettings({ transportMode: "PULL_RELAY" }, now);
  });

  it("recognizes an assignment grade even without a submission-status change, without exposing it", async () => {
    expect((await course("-", now)).alerts).toEqual([]);
    const published = await course("۱۸٫۵۰ / ۲۰", now + min);
    expect(published.alerts).toHaveLength(1);
    expect(published.alerts[0]?.text).toContain("نمره");
    expect(published.alerts[0]?.text).not.toMatch(/۱۸|18\.5/);
    expect((await course("18.5/20", now + 2 * min)).alerts).toEqual([]);
    expect((await course(null, now + 3 * min)).alerts).toEqual([]);
    expect((await course("-", now + 4 * min)).alerts).toEqual([]);
    expect((await course("18.5/20", now + 5 * min)).alerts).toEqual([]);
    const revised = await course("19.75 / 20", now + 6 * min);
    expect(revised.alerts).toHaveLength(1);
    expect(revised.alerts[0]?.dedupKey).not.toBe(published.alerts[0]?.dedupKey);
    expect(JSON.stringify(await db.prepare("SELECT * FROM vu_items").all())).not.toContain("19.75");
    expect(JSON.stringify(await db.prepare("SELECT * FROM alert_outbox").all())).not.toContain("19.75");
    expect(JSON.stringify(await repo.getRecentLogs())).not.toContain("19.75");
  });

  it("does not announce old grades when upgrading or bootstrapping an existing account", async () => {
    expect((await course("17/20", now)).alerts).toEqual([]);
    expect((await course("17/20", now + min)).alerts).toEqual([]);
    await db.prepare("UPDATE vu_items SET grade_hash=NULL").run();
    expect((await course("17/20", now + 2 * min)).alerts).toEqual([]);
    expect((await course("0/20", now + 3 * min)).alerts).toHaveLength(1);
  });

  it("does not advance the snapshot if staging fails or leave mail if a snapshot write fails", async () => {
    await grade("13.75");
    for (const [action, table] of [["INSERT", "alert_outbox"], ["UPDATE", "pooya_grades"]]) {
      await db.prepare(`CREATE TRIGGER simulate_fault BEFORE ${action} ON ${table}
        BEGIN SELECT RAISE(ABORT, 'simulated write fault'); END`).run();
      try {
        await expect(grade("19.75", now + min)).rejects.toThrow();
      } finally {
        await db.prepare("DROP TRIGGER simulate_fault").run();
      }
      expect((await snapshots.listPooyaGrades())[0]?.gradeValue).toBe("13.75");
      expect(await count()).toBe(0);
    }
    expect((await grade("19.75", now + min)).alerts).toHaveLength(1);
    expect(await count()).toBe(1);
  });

  it("retries a missed relay delivery on a later DIRECT tick without another portal fetch", async () => {
    await grade("13.75");
    const batch = await grade("19.75", now + min);
    expect(batch.alerts).toHaveLength(1);
    expect((await grade("19.75", now + 2 * min)).alerts).toEqual([]);
    const calls: string[] = [];
    await runScheduledTick(localEnv, {
      nowMs: now + 2 * min,
      fetchImpl: async (_input, init) => {
        calls.push(String(init?.body));
        return Response.json({ ok: false }, { status: 503 });
      },
    });
    expect(calls).toHaveLength(1);
    expect(calls[0]).not.toContain("19.75");
    expect(await count()).toBe(1);
    await repo.updateSettings({ transportMode: "DIRECT", circuitState: "OPEN" }, now + 3 * min);
    const direct = (at: number) => executeDirectTick({
      repo, snapshots, env: localEnv, nowMs: at,
      sendAlert: async alert => { calls.push(alert.text); },
      fetchImpl: async () => { throw new Error("unexpected portal fetch"); },
    });
    expect((await direct(now + 3 * min)).alertsEmitted).toBe(0);
    expect((await direct(now + 7 * min)).alertsEmitted).toBe(1);
    expect((await direct(now + 12 * min)).alertsEmitted).toBe(0);
    expect(calls).toHaveLength(2);
    expect(await repo.hasAlertDedup(batch.alerts[0]!.dedupKey)).toBe(true);
    expect(await count()).toBe(0);
  });

  it("does not double-send during overlap or after a recorded success followed by a crash", async () => {
    await grade("13.75");
    const batch = await grade("19.75", now + min);
    let calls = 0;
    const tick = () => runScheduledTick(localEnv, {
      nowMs: now + 2 * min,
      fetchImpl: async () => {
        calls++;
        return Response.json({ ok: true, result: { message_id: 1 } });
      },
    });
    await Promise.all([tick(), tick()]);
    expect(calls).toBe(1);
    expect(await count()).toBe(0);
    expect(await repo.hasAlertDedup(batch.alerts[0]!.dedupKey)).toBe(true);
    const another = await grade("13.75", now + 3 * min);
    await repo.claimAlertDedup(another.alerts[0]!.dedupKey, "pooya_grades", now + 3 * min);
    await runScheduledTick(localEnv, { nowMs: now + 4 * min, fetchImpl: async () => {
      calls++;
      return Response.json({ ok: true, result: { message_id: 2 } });
    } });
    expect(calls).toBe(1);
    expect(await count()).toBe(0);
  });

  it("stages before the matching write and stops after the bounded retry budget", async () => {
    await grade("13.75");
    await db.prepare(`CREATE TRIGGER require_staged BEFORE UPDATE ON pooya_grades
      WHEN NOT EXISTS (SELECT 1 FROM alert_outbox)
      BEGIN SELECT RAISE(ABORT, 'snapshot advanced first'); END`).run();
    try {
      await grade("19.75", now + min);
    } finally {
      await db.prepare("DROP TRIGGER require_staged").run();
    }
    const failed = async (at: number) => dispatchChanges(db, repo, async () => {
      throw new Error("never persist this");
    }, at);
    let next = now + 2 * min;
    await repo.updateSettings({ botState: "PAUSED" }, next);
    expect((await failed(next)).failed).toBe(0);
    await repo.updateSettings({ botState: "ACTIVE" }, next);
    for (const delay of [5, 10, 20, 40, 80, 160, 180]) {
      expect((await failed(next)).failed).toBe(1);
      next += delay * min;
      expect((await failed(next - 1)).failed).toBe(0);
    }
    expect((await failed(next)).failed).toBe(1);
    expect(await count()).toBe(0);
    const logs = await repo.getRecentLogs();
    expect(logs[0]?.metaJson).toContain('"exhausted":1');
    expect(JSON.stringify(logs)).not.toContain("never persist this");
  });

  it("ignores grade placeholders and keeps each VU source timestamp independent", async () => {
    await course("-", now);
    expect((await course("- / 20", now + min)).alerts).toEqual([]);
    expect((await course("هنوز نمره داده نشده", now + 2 * min)).alerts).toEqual([]);
    expect((await course("0 / 20", now + 3 * min)).alerts).toHaveLength(1);
    for (const [module, at] of [["vu_courses_sync", now + 4 * min], ["vu_action_events", now + 5 * min]] as const) {
      await ingestRelaySnapshot(repo, snapshots, { jobKey: module, module, ok: true, data: [], fetchedAt: at }, at);
    }
    await course("0/20", now + 6 * min);
    expect(await repo.lastSuccess()).toMatchObject({
      vu: now + 6 * min, vu_courses_sync: now + 4 * min, vu_action_events: now + 5 * min,
    });
  });

  it("discards superseded account messages, expired rows and muted course changes", async () => {
    await grade("13.75");
    await grade("19.75", now + min);
    let calls = 0;
    const tick = (at: number) => runScheduledTick(localEnv, { nowMs: at, fetchImpl: async () => {
      calls++;
      return Response.json({ ok: true, result: { message_id: 1 } });
    } });
    await db.prepare("UPDATE portal_account SET version='new'").run();
    await tick(now + 2 * min);
    expect(await count()).toBe(0);
    await course("-", now + 3 * min);
    await course("15/20", now + 4 * min);
    await snapshots.setVuCourseMuted("8", true);
    await tick(now + 5 * min);
    expect(await count()).toBe(0);
    await repo.updateSettings({ relayOfflineAlertHours: 100 }, now + 6 * min);
    await grade("13.75", now + 6 * min);
    await tick(now + 25 * 60 * min);
    expect(await count()).toBe(0);
    expect(calls).toBe(0);
  });
});
