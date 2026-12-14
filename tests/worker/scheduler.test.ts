import { env } from "cloudflare:workers";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { BotRepository } from "../../src/db/repository";
import { SnapshotRepository } from "../../src/db/snapshots";
import type {
  FoodMenuDay,
  FoodReservationDay,
  PendingAlert,
  PooyaGradeItem,
  RelayResultPayload,
  ScheduleSlot,
  VuCourseSummary,
  VuItemRecord,
} from "../../src/types/domain";
import { executeDirectTick, ingestRelaySnapshot } from "../../src/scheduler/executor";
import { planDuePortalJobs } from "../../src/scheduler/planner";
import {
  collectDueReminders,
  dispatchPendingAlerts,
  getNextWeekJalaliRange,
  resolveCurrentParity,
} from "../../src/scheduler/reminders";
import { applyTestMigrations } from "./helpers/db";

const ALL_TABLES = [
  "settings",
  "encrypted_sessions",
  "sync_locks",
  "job_schedule",
  "relay_state",
  "relay_nonces",
  "vu_courses",
  "vu_items",
  "pooya_term_state",
  "pooya_schedule",
  "pooya_food_menu",
  "pooya_food_reservations",
  "pooya_grades",
  "pooya_attendance",
  "sent_alerts",
  "runtime_logs",
] as const;

const TEHRAN_OFFSET_MS = (3 * 60 + 30) * 60 * 1000;
const HOUR_MS = 3_600_000;
const MIN_MS = 60_000;

/** Converts an Asia/Tehran wall-clock timestamp to UTC epoch ms (DST-free since 2023). */
function tehranMs(gy: number, gm: number, gd: number, hour: number, minute: number): number {
  return Date.UTC(gy, gm - 1, gd, hour, minute, 0) - TEHRAN_OFFSET_MS;
}

function makeBase64Key(fillByte = 0x42): string {
  const bytes = new Uint8Array(32);
  for (let i = 0; i < 32; i++) {
    bytes[i] = (fillByte + i) & 0xff;
  }
  let bin = "";
  for (const b of bytes) {
    bin += String.fromCharCode(b);
  }
  return btoa(bin);
}

async function clearAllTables(db: D1Database): Promise<void> {
  await db.batch(ALL_TABLES.map((table) => db.prepare(`DELETE FROM ${table}`)));
}

describe("Scheduler: Reminders, Planner & Executor (Miniflare D1)", () => {
  let repo: BotRepository;
  let snapshots: SnapshotRepository;

  beforeAll(async () => {
    await applyTestMigrations(env.DB);
  });

  beforeEach(async () => {
    await clearAllTables(env.DB);
    repo = new BotRepository(env.DB);
    snapshots = new SnapshotRepository(env.DB);
  });

  it("does not send a deadline twice while another tick is waiting on Telegram", async () => {
    const now = tehranMs(2026, 12, 14, 10, 0);
    const batch: PendingAlert[] = [
      { dedupKey: "vu:deadline:42:1:6h", category: "vu_deadline", text: "deadline", createdAt: now },
    ];
    let started!: () => void;
    let resume!: () => void;
    const sending = new Promise<void>((resolve) => { started = resolve; });
    const blocked = new Promise<void>((resolve) => { resume = resolve; });
    const first = dispatchPendingAlerts(repo, batch, async () => {
      started();
      await blocked;
    }, now);
    await sending;
    const second = await dispatchPendingAlerts(repo, batch, async () => {}, now + 1);
    resume();
    expect(await first).toEqual({ sent: 1, skipped: 0, failed: 0 });
    expect(second).toEqual({ sent: 0, skipped: 1, failed: 0 });
  });

  it("keeps a late Tuesday menu opening eligible after the empty-menu reminder", async () => {
    const now = tehranMs(2026, 12, 15, 16, 5);
    await repo.updateSettings({ foodInitialized: true }, now);
    const backup = (await collectDueReminders(repo, snapshots, now)).filter(a => a.category === "pooya_food");
    expect(backup).toHaveLength(1);
    await dispatchPendingAlerts(repo, backup, async () => {}, now);
    expect(await collectDueReminders(repo, snapshots, now + 5 * MIN_MS)).toHaveLength(0);

    const later = now + 30 * MIN_MS;
    const menu: FoodMenuDay[] = [{
      jalaliDate: "1405/09/28", dayName: "شنبه", selfName: "سلف یاس", mealType: "ناهار",
      items: [{ name: "جوجه کباب" }], updatedAt: later,
    }];
    const { alerts } = await ingestRelaySnapshot(repo, snapshots, {
      jobKey: "pooya:tue_food", module: "pooya_food", ok: true, fetchedAt: later, data: { menu },
    }, later);
    expect(alerts[0]?.text).toContain("جوجه کباب");
    expect((await dispatchPendingAlerts(repo, alerts, async () => {}, later)).sent).toBe(1);
    expect(backup[0]?.text).not.toContain("باز شده");
  });

  it("chooses the actual VU deadline once, independently of the order of related calendar events", async () => {
    const now = tehranMs(2026, 12, 14, 10, 0);
    await snapshots.upsertVuCourse({
      courseId: "8", url: "https://vu.um.ac.ir/course/view.php?id=8", title: "Math",
      isMuted: false, initialized: true, lastCheckedAt: now,
    });
    const event = {
      eventId: "1", cmid: "42", courseId: "8", courseName: "Math", moduleType: "assign",
      title: "HW1", url: "https://vu.um.ac.ir/mod/assign/view.php?id=42",
      dueAt: now + 4 * HOUR_MS, eventType: "due",
    };
    const events = [
      { ...event, eventId: "2", eventType: "open", dueAt: now - HOUR_MS },
      event,
      { ...event, eventId: "3", eventType: "gradingdue", dueAt: now + 72 * HOUR_MS },
    ];
    const sync = (data: typeof events, fetchedAt: number) => ingestRelaySnapshot(repo, snapshots, {
      jobKey: "vu:action_events", module: "vu_action_events", ok: true, fetchedAt, data,
    }, fetchedAt);

    const first = await sync(events, now);
    expect(await snapshots.listVuItemsByCourse("8")).toMatchObject([
      { cmid: "42", opensAt: now - HOUR_MS, dueAt: event.dueAt },
    ]);
    expect(first.alerts).toHaveLength(1);
    const again = await sync([...events].reverse(), now + MIN_MS);
    expect(again.alerts).toHaveLength(0);
  });

  it("does not treat an instructor grading date alone as a student submission deadline", async () => {
    const now = tehranMs(2026, 12, 14, 10, 0);
    await snapshots.upsertVuCourse({
      courseId: "8", url: "https://vu.um.ac.ir/course/view.php?id=8", title: "Math",
      isMuted: false, initialized: true, lastCheckedAt: now,
    });
    const grading = {
      eventId: "3", cmid: "42", courseId: "8", courseName: "Math", moduleType: "assign",
      title: "HW1", url: "https://vu.um.ac.ir/mod/assign/view.php?id=42",
      dueAt: now + 72 * HOUR_MS, eventType: "gradingdue",
    };
    const result = await ingestRelaySnapshot(repo, snapshots, {
      jobKey: "vu:action_events", module: "vu_action_events", ok: true, fetchedAt: now, data: [grading],
    }, now);
    expect(result.alerts).toHaveLength(0);
    expect(await snapshots.listUpcomingVuDeadlines(now)).toHaveLength(0);
  });

  it.each([
    ["manual:pooya_schedule", "pooya_schedule"],
    ["manual:pooya_attendance", "pooya_attendance"],
    ["pooya:grades", "pooya_grades"],
    ["pooya:tue_food", "pooya_food"],
  ] as const)("honors a Telegram-queued %s once after switching to DIRECT", async (jobKey, module) => {
    const now = tehranMs(2026, 12, 14, 13, 0);
    await repo.updateSettings({ transportMode: "PULL_RELAY" }, now);
    await repo.upsertJob({
      jobKey, module, targetId: null, nextRunAt: now, lastRunAt: now - MIN_MS,
      lastStatus: "queued", consecutiveFailures: 0,
    });
    const matching = async (at: number) => (await planDuePortalJobs(repo, snapshots, at))
      .filter(j => j.jobKey === jobKey && j.module === module);
    expect(await matching(now)).toHaveLength(0);
    await repo.updateSettings({ transportMode: "DIRECT" }, now);
    expect(await matching(now - 1)).toHaveLength(0);
    expect(await matching(now)).toHaveLength(1);
    await repo.markJobResult(jobKey, module, null, now + 30 * MIN_MS, "ok", false, now);
    expect(await matching(now + MIN_MS)).toHaveLength(0);
  });

  it("detects teacher and building changes even when room numbers match", async () => {
    const now = tehranMs(2026, 12, 14, 14, 0);
    const slot: ScheduleSlot = {
      id: "101_0_08:00_all", pooyaKey: "101", courseName: "Math", dayOfWeek: 0,
      startTime: "08:00", endTime: "10:00", room: "204", locationFull: "Building A, 204",
      weekType: "all", teacher: "First",
    };
    const sync = (next: ScheduleSlot, fetchedAt: number) => ingestRelaySnapshot(repo, snapshots, {
      jobKey: "manual:pooya_schedule", module: "pooya_schedule", ok: true, fetchedAt, data: [next],
    }, fetchedAt);
    expect((await sync(slot, now)).alerts).toHaveLength(0);
    const moved = { ...slot, locationFull: "Building B, 204" };
    const changed = { ...moved, teacher: "Second" };
    expect((await sync(moved, now + MIN_MS)).alerts).toHaveLength(1);
    expect((await sync(changed, now + 2 * MIN_MS)).alerts).toHaveLength(1);
    expect((await sync(changed, now + 3 * MIN_MS)).alerts).toHaveLength(0);
  });

  it("sends a class reminder once before a matching class and respects pause, quiet hours and parity", async () => {
    const now = tehranMs(2026, 12, 14, 9, 45);
    await snapshots.replacePooyaSchedule([
      {
        id: "a",
        pooyaKey: "a",
        courseName: "ریاضی",
        weekType: "even",
        dayOfWeek: 2,
        startTime: "10:00",
        endTime: "12:00",
        room: "204",
        teacher: "نوری",
        locationFull: null,
      },
    ]);
    const alerts = async (time = now) =>
      (await collectDueReminders(repo, snapshots, time)).filter((a) => a.category === "class");
    expect(await alerts()).toHaveLength(0);
    await repo.updateSettings({ parityOverride: "odd" });
    expect(await alerts()).toHaveLength(0);
    await repo.updateSettings({ parityOverride: "even", botState: "PAUSED" });
    expect(await alerts()).toHaveLength(0);
    await repo.updateSettings({ botState: "ACTIVE", quietHoursStart: "09:00", quietHoursEnd: "09:50" });
    expect(await alerts()).toHaveLength(0);
    await repo.updateSettings({ quietHoursStart: null, quietHoursEnd: null, classReminderMinutes: null });
    expect(await alerts()).toHaveLength(0);
    await repo.updateSettings({ classReminderMinutes: 15 });
    expect(await alerts(now - MIN_MS)).toHaveLength(0);
    expect(await alerts(now + 15 * MIN_MS)).toHaveLength(0);
    const batch = await alerts();
    expect(batch).toHaveLength(1);
    expect(batch[0]?.text).toContain("۲۰۴");
    const results = await Promise.all(
      [0, 1].map(() => dispatchPendingAlerts(repo, batch, async () => {}, now)),
    );
    expect(results.reduce((sum, r) => sum + r.sent, 0)).toBe(1);
    expect(await alerts(now + 5 * MIN_MS)).toHaveLength(0);
  });

  it("1. skips portal polling during Quiet Hours (02:00 Tehran) while collectDueReminders still runs", async () => {
    // 2026-12-14 is Monday 1405/09/23, 02:00 Tehran (inside 00:30..07:00 quiet hours)
    const nowMs = tehranMs(2026, 12, 14, 2, 0);

    await snapshots.upsertVuCourse({
      courseId: "101",
      url: "https://vu.um.ac.ir/course/view.php?id=101",
      title: "ساختمان داده",
      isMuted: false,
      initialized: true,
      lastCheckedAt: nowMs - 2 * HOUR_MS,
    });
    await snapshots.upsertVuItems([
      {
        cmid: "5001",
        courseId: "101",
        moduleType: "assign",
        title: "تمرین اول",
        url: "https://vu.um.ac.ir/mod/assign/view.php?id=5001",
        opensAt: null,
        dueAt: nowMs + 5 * HOUR_MS,
        submissionStatus: "new",
        contentHash: "h1",
        firstSeenAt: nowMs - HOUR_MS,
        updatedAt: nowMs - HOUR_MS,
      },
    ]);

    const planned = await planDuePortalJobs(repo, snapshots, nowMs);
    expect(planned).toEqual([]);

    const reminders = await collectDueReminders(repo, snapshots, nowMs);
    expect(reminders).toHaveLength(1);
    expect(reminders[0]?.dedupKey).toBe(`vu:deadline:5001:${nowMs + 5 * HOUR_MS}:6h`);
  });

  it("2. handles Tuesday food-open probe stop-on-open and deduplicates Tuesday 16:00 backup alert", async () => {
    // 2026-12-15 is Tuesday 1405/09/24; next week is Saturday 1405/09/28 .. Friday 1405/10/04
    const tue1430 = tehranMs(2026, 12, 15, 14, 30);
    const nextWeek = getNextWeekJalaliRange(tue1430);
    expect(nextWeek).toEqual({
      startJalali: "1405/09/28",
      endJalali: "1405/10/04",
      startIso: "2026-12-19",
    });

    // At 14:30 Tuesday with no next-week menu yet, pooya_food probe must be scheduled
    const jobsAt1430 = await planDuePortalJobs(repo, snapshots, tue1430);
    expect(jobsAt1430.some((j) => j.module === "pooya_food" && j.jobKey === "pooya:tue_food")).toBe(
      true,
    );

    // Save next week's Yas lunch menu (simulating instant polling detecting the menu)
    const nextWeekMenu: FoodMenuDay[] = [
      {
        jalaliDate: "1405/09/28",
        dayName: "شنبه",
        selfName: "سلف یاس",
        mealType: "ناهار",
        items: [{ name: "چلوکباب کوبیده", price: "25000" }],
        updatedAt: tue1430,
      },
    ];
    await snapshots.upsertFoodMenu(nextWeekMenu);

    // At 15:00 Tuesday, planner sees next week's menu in D1 and stops polling pooya_food
    const tue1500 = tehranMs(2026, 12, 15, 15, 0);
    const jobsAt1500 = await planDuePortalJobs(repo, snapshots, tue1500);
    expect(jobsAt1500.some((j) => j.module === "pooya_food")).toBe(false);

    // At 16:05 Tuesday, if instant polling did NOT claim the alert yet, backup reminder fires
    const tue1605 = tehranMs(2026, 12, 15, 16, 5);
    const remindersBeforeClaim = await collectDueReminders(repo, snapshots, tue1605);
    const openAlert = remindersBeforeClaim.find(
      (a) => a.dedupKey === "pooya:food:tue_open:1405/09/28",
    );
    expect(openAlert).toBeDefined();
    expect(openAlert?.text).toContain("چلوکباب کوبیده");

    // Claiming the shared dedupKey (as Tuesday 14:30 instant polling does) prevents 16:05 duplicate
    await repo.claimAlertDedup("pooya:food:tue_open:1405/09/28", "pooya_food", tue1430);
    const remindersAfterClaim = await collectDueReminders(repo, snapshots, tue1605);
    expect(
      remindersAfterClaim.some((a) => a.dedupKey === "pooya:food:tue_open:1405/09/28"),
    ).toBe(false);
  });

  it("3. emits Wednesday unreserved-days alert and Thursday pre-lunch reserved meal reminder", async () => {
    // 2026-12-16 is Wednesday 1405/09/25; next week is 1405/09/28 .. 1405/10/04
    const wed2005 = tehranMs(2026, 12, 16, 20, 5);

    const menu: FoodMenuDay[] = [
      {
        jalaliDate: "1405/09/28",
        dayName: "شنبه",
        selfName: "سلف یاس",
        mealType: "ناهار",
        items: [{ name: "عدس‌پلو" }],
        updatedAt: wed2005,
      },
      {
        jalaliDate: "1405/09/29",
        dayName: "یکشنبه",
        selfName: "سلف یاس",
        mealType: "ناهار",
        items: [{ name: "قورمه‌سبزی" }],
        updatedAt: wed2005,
      },
      {
        jalaliDate: "1405/09/30",
        dayName: "دوشنبه",
        selfName: "سلف یاس",
        mealType: "ناهار",
        items: [{ name: "زرشک‌پلو با مرغ" }],
        updatedAt: wed2005,
      },
    ];
    const reservations: FoodReservationDay[] = [
      {
        jalaliDate: "1405/09/28",
        selfName: "سلف یاس",
        mealType: "ناهار",
        foodName: "عدس‌پلو",
        status: "رزرو شده",
        updatedAt: wed2005,
      },
      // Thursday today's reservation for pre-lunch test:
      {
        jalaliDate: "1405/09/26",
        selfName: "سلف یاس",
        mealType: "ناهار",
        foodName: "خورشت قیمه",
        status: "رزرو شده",
        updatedAt: wed2005,
      },
    ];
    await snapshots.upsertFoodMenu(menu);
    await snapshots.upsertFoodReservations(reservations);

    const wedReminders = await collectDueReminders(repo, snapshots, wed2005);
    const wedAlert = wedReminders.find(
      (a) => a.dedupKey === "pooya:food:wed_unreserved:1405/09/28",
    );
    expect(wedAlert).toBeDefined();
    expect(wedAlert?.text).toContain("قورمه‌سبزی");
    expect(wedAlert?.text).toContain("زرشک‌پلو با مرغ");
    expect(wedAlert?.text).not.toContain("عدس‌پلو");

    // 2026-12-17 is Thursday 1405/09/26 at 11:35 Tehran
    const thu1135 = tehranMs(2026, 12, 17, 11, 35);
    const thuReminders = await collectDueReminders(repo, snapshots, thu1135);
    const preLunchAlert = thuReminders.find(
      (a) => a.dedupKey === "pooya:food:prelunch:1405/09/26",
    );
    expect(preLunchAlert).toBeDefined();
    expect(preLunchAlert?.text).toContain("خورشت قیمه");
    expect(preLunchAlert?.text).toContain("سلف یاس");
  });

  it("4. Review Focus #2: flips parity DST-free across Esfand -> Farvardin Nowruz rollover", async () => {
    // 2026-03-19 is Thursday, Esfand 28 1404; week started Sat 2026-03-14 (even).
    // Next week starts Sat 2026-03-21 (1405/01/01, Farvardin 1 1405) and must be ODD!
    const thu2005 = tehranMs(2026, 3, 19, 20, 5);
    const nextWeek = getNextWeekJalaliRange(thu2005);
    expect(nextWeek).toEqual({
      startJalali: "1405/01/01",
      endJalali: "1405/01/07",
      startIso: "2026-03-21",
    });

    await snapshots.savePooyaTermState({
      currentParity: "even",
      parityWeekStartIso: "2026-03-14",
      eduYear: "1404-1405",
      semester: "دوم",
      updatedAt: thu2005 - 2 * 86_400_000,
    });

    const slots: ScheduleSlot[] = [
      {
        id: "all-1",
        pooyaKey: "101",
        courseName: "هوش مصنوعی",
        dayOfWeek: 0,
        startTime: "08:00",
        endTime: "10:00",
        room: "102",
        locationFull: "دانشکده مهندسی",
        weekType: "all",
        teacher: "دکتر رضایی",
      },
      {
        id: "odd-1",
        pooyaKey: "102",
        courseName: "آزمایشگاه شبکه",
        dayOfWeek: 2,
        startTime: "10:00",
        endTime: "12:00",
        room: "204",
        locationFull: null,
        weekType: "odd",
        teacher: "دکتر کریمی",
      },
      {
        id: "even-1",
        pooyaKey: "103",
        courseName: "کارگاه کامپایلر",
        dayOfWeek: 3,
        startTime: "14:00",
        endTime: "16:00",
        room: "301",
        locationFull: null,
        weekType: "even",
        teacher: "دکتر حسینی",
      },
    ];
    await snapshots.replacePooyaSchedule(slots);

    const settings = await repo.getSettings();
    const termState = await snapshots.getPooyaTermState();
    expect(resolveCurrentParity(settings, termState, thu2005)).toBe("even");

    const alerts = await collectDueReminders(repo, snapshots, thu2005);
    const weeklyAlert = alerts.find(
      (a) => a.dedupKey === "pooya:schedule:weekly:1405/01/01",
    );
    expect(weeklyAlert).toBeDefined();
    expect(weeklyAlert?.text).toContain("هفته فرد");
    expect(weeklyAlert?.text).toContain("هوش مصنوعی");
    expect(weeklyAlert?.text).toContain("آزمایشگاه شبکه");
    expect(weeklyAlert?.text).not.toContain("کارگاه کامپایلر");
  });

  it("5. Review Focus #5: fires tightest VU deadline stage once, silences submitted items, and re-arms on deadline extension", async () => {
    const baseNow = tehranMs(2026, 12, 14, 10, 0);
    const originalDueAt = baseNow + 5.5 * HOUR_MS;

    await snapshots.upsertVuCourse({
      courseId: "201",
      url: "https://vu.um.ac.ir/course/view.php?id=201",
      title: "سیستم‌های عامل",
      isMuted: false,
      initialized: true,
      lastCheckedAt: baseNow,
    });

    const item: VuItemRecord = {
      cmid: "9001",
      courseId: "201",
      moduleType: "assign",
      title: "پروژه شل",
      url: "https://vu.um.ac.ir/mod/assign/view.php?id=9001",
      opensAt: null,
      dueAt: originalDueAt,
      submissionStatus: "new",
      contentHash: "hash-new",
      firstSeenAt: baseNow - HOUR_MS,
      updatedAt: baseNow,
    };
    await snapshots.upsertVuItems([item]);

    // At 5.5h remaining -> fires ONLY 6h stage (never 48h or 24h)
    const sentAlerts: PendingAlert[] = [];
    const alerts1 = await collectDueReminders(repo, snapshots, baseNow);
    expect(alerts1.map((a) => a.dedupKey)).toEqual([`vu:deadline:9001:${originalDueAt}:6h`]);
    await dispatchPendingAlerts(
      repo,
      alerts1,
      async (a) => {
        sentAlerts.push(a);
      },
      baseNow,
    );
    expect(sentAlerts).toHaveLength(1);

    // 2nd tick 30 min later (5.0h remaining) -> deduped
    const alerts2 = await collectDueReminders(repo, snapshots, baseNow + 30 * MIN_MS);
    expect(alerts2).toEqual([]);

    // Flipping submissionStatus to "submitted" suppresses 1h reminder at 0.8h remaining
    await snapshots.upsertVuItems([
      {
        ...item,
        submissionStatus: "submitted",
        contentHash: "hash-sub",
        updatedAt: baseNow + HOUR_MS,
      },
    ]);
    const at08h = originalDueAt - Math.round(0.8 * HOUR_MS);
    const alertsSubmitted = await collectDueReminders(repo, snapshots, at08h);
    expect(alertsSubmitted.filter((a) => a.category === "vu_deadline")).toEqual([]);

    // Extending dueAt by +72h on an unsubmitted assignment re-arms 48h reminder via new dedupKey
    const extendedDueAt = originalDueAt + 72 * HOUR_MS;
    await snapshots.upsertVuItems([
      {
        ...item,
        dueAt: extendedDueAt,
        submissionStatus: "new",
        contentHash: "hash-ext",
        updatedAt: at08h,
      },
    ]);
    const at47hBeforeNewDue = extendedDueAt - 47 * HOUR_MS;
    const alertsExtended = await collectDueReminders(repo, snapshots, at47hBeforeNewDue);
    expect(alertsExtended.map((a) => a.dedupKey)).toEqual([
      `vu:deadline:9001:${extendedDueAt}:48h`,
    ]);
  });

  it("6. caps VU round-robin to at most 2 unmuted courses ordered by oldest lastCheckedAt", async () => {
    // 10:00 Tehran (outside quiet hours and outside Pooya coalesced windows)
    const nowMs = tehranMs(2026, 12, 14, 10, 0);

    const courses: VuCourseSummary[] = [
      {
        courseId: "c1",
        url: "https://vu.um.ac.ir/course/view.php?id=c1",
        title: "Course 1",
        isMuted: false,
        initialized: true,
        lastCheckedAt: nowMs - 20 * MIN_MS,
      },
      {
        courseId: "c2",
        url: "https://vu.um.ac.ir/course/view.php?id=c2",
        title: "Course 2",
        isMuted: false,
        initialized: false,
        lastCheckedAt: null, // Oldest (never checked)
      },
      {
        courseId: "c3",
        url: "https://vu.um.ac.ir/course/view.php?id=c3",
        title: "Course 3",
        isMuted: true, // Muted -> must be skipped
        initialized: false,
        lastCheckedAt: null,
      },
      {
        courseId: "c4",
        url: "https://vu.um.ac.ir/course/view.php?id=c4",
        title: "Course 4",
        isMuted: false,
        initialized: true,
        lastCheckedAt: nowMs - 60 * MIN_MS, // 2nd oldest
      },
      {
        courseId: "c5",
        url: "https://vu.um.ac.ir/course/view.php?id=c5",
        title: "Course 5",
        isMuted: false,
        initialized: true,
        lastCheckedAt: nowMs - 30 * MIN_MS,
      },
      {
        courseId: "c6",
        url: "https://vu.um.ac.ir/course/view.php?id=c6",
        title: "Course 6",
        isMuted: false,
        initialized: true,
        lastCheckedAt: nowMs - 45 * MIN_MS,
      },
    ];
    for (const c of courses) {
      await snapshots.upsertVuCourse(c);
    }

    const jobs = await planDuePortalJobs(repo, snapshots, nowMs);
    const vuCourseJobs = jobs.filter((j) => j.module === "vu_course");
    expect(vuCourseJobs).toHaveLength(2);
    expect(vuCourseJobs.map((j) => j.targetId)).toEqual(["c2", "c4"]);
  });

  it("7. schedules pooya_grades every 30 min outside coalesced windows when examMode is enabled", async () => {
    const t1000 = tehranMs(2026, 12, 14, 10, 0);
    await repo.updateSettings({ examMode: true }, t1000);

    const jobs1 = await planDuePortalJobs(repo, snapshots, t1000);
    expect(jobs1.some((j) => j.module === "pooya_grades")).toBe(true);

    // Mark pooya:grades as run at 10:00
    await repo.markJobResult("pooya:grades", "pooya_grades", null, t1000 + 30 * MIN_MS, "ok", false, t1000);

    // 15 minutes later -> cooldown not elapsed yet
    const t1015 = t1000 + 15 * MIN_MS;
    const jobs2 = await planDuePortalJobs(repo, snapshots, t1015);
    expect(jobs2.some((j) => j.module === "pooya_grades")).toBe(false);

    // 30 minutes later -> scheduled again
    const t1030 = t1000 + 30 * MIN_MS;
    const jobs3 = await planDuePortalJobs(repo, snapshots, t1030);
    expect(jobs3.some((j) => j.module === "pooya_grades")).toBe(true);
  });

  it("8. handles ingestRelaySnapshot baseline/diff/CAPTCHA and executeDirectTick Single-Flight Lock", async () => {
    const t1 = tehranMs(2026, 12, 14, 10, 0);

    // Baseline grade sync via ingestRelaySnapshot -> suppresses spam
    const g1: PooyaGradeItem = {
      itemKey: "algo_midterm",
      courseName: "الگوریتم",
      instructor: "دکتر علوی",
      title: "میان‌ترم",
      category: "آزمون",
      maxGrade: "20",
      gradeValue: "17.5",
      rowHash: "rh1",
      updatedAt: t1,
    };
    const baselinePayload: RelayResultPayload = {
      jobKey: "pooya:grades",
      module: "pooya_grades",
      ok: true,
      fetchedAt: t1,
      data: [g1],
    };

    const res1 = await ingestRelaySnapshot(repo, snapshots, baselinePayload, t1);
    expect(res1.circuitOpened).toBe(false);
    expect(res1.alerts).toEqual([]);
    expect((await repo.getSettings()).gradesInitialized).toBe(true);
    expect(await snapshots.listPooyaGrades()).toHaveLength(1);
    expect((await repo.getRelayState()).status).toBe("ONLINE");

    // 2nd sync with a new grade -> emits 1 grade alert
    const t2 = t1 + 10 * MIN_MS;
    const g2: PooyaGradeItem = {
      itemKey: "algo_quiz1",
      courseName: "الگوریتم",
      instructor: "دکتر علوی",
      title: "کوییز ۱",
      category: "کوییز",
      maxGrade: "5",
      gradeValue: "4.5",
      rowHash: "rh2",
      updatedAt: t2,
    };
    const res2 = await ingestRelaySnapshot(
      repo,
      snapshots,
      {
        jobKey: "pooya:grades",
        module: "pooya_grades",
        ok: true,
        fetchedAt: t2,
        data: [g1, g2],
      },
      t2,
    );
    expect(res2.circuitOpened).toBe(false);
    expect(res2.alerts).toHaveLength(1);
    expect(res2.alerts[0]?.text).toContain("کوییز ۱");
    expect(res2.alerts[0]?.text).toContain("4.5");

    // CAPTCHA failure opens Circuit Breaker immediately and emits 1 admin alert
    const t3 = t2 + 5 * MIN_MS;
    const resErr = await ingestRelaySnapshot(
      repo,
      snapshots,
      {
        jobKey: "pooya:grades",
        module: "pooya_grades",
        ok: false,
        fetchedAt: t3,
        error: "CAPTCHA detected on OAuth login page",
      },
      t3,
    );
    expect(resErr.circuitOpened).toBe(true);
    expect(resErr.alerts).toHaveLength(1);
    expect(resErr.alerts[0]?.urgent).toBe(true);
    expect((await repo.getSettings()).circuitState).toBe("OPEN");

    // Reset circuit for executeDirectTick test
    await repo.updateSettings(
      {
        circuitState: "CLOSED",
        circuitOpenedAt: null,
        circuitReason: null,
        consecutiveAuthFailures: 0,
        examMode: true,
        enabledModules: {
          vu: false,
          pooyaFood: false,
          pooyaSchedule: false,
          pooyaGrades: true,
          pooyaAttendance: false,
        },
      },
      t3,
    );

    const mockEnv = {
      DB: env.DB,
      DEFAULT_TIMEZONE: "Asia/Tehran" as const,
      DEFAULT_TRANSPORT_MODE: "DIRECT" as const,
      TG_BOT_TOKEN: "tg-token",
      TG_WEBHOOK_SECRET: "tg-secret",
      ALLOWED_CHAT_ID: "12345",
      UM_USERNAME: "student1",
      UM_PASSWORD: "secret",
      SESSION_ENC_KEY: makeBase64Key(0x55),
      RELAY_AUTH_SECRET: "relay-secret",
    };

    // Lock held by another owner prevents overlapping direct tick
    const t4 = t3 + 35 * MIN_MS;
    await repo.acquireLock("portal_sync", "other-worker", 90_000, t4);
    const lockedSummary = await executeDirectTick({
      env: mockEnv,
      repo,
      snapshots,
      nowMs: t4,
      fetchImpl: async () => new Response("unexpected", { status: 500 }),
      sendAlert: async () => {},
    });
    expect(lockedSummary.lockAcquired).toBe(false);
    expect(lockedSummary.jobsExecuted).toBe(0);
    await repo.releaseLock("portal_sync", "other-worker");

    // Direct tick with mocked fetchImpl fetches grades, diffs, emits alert, and releases lock in finally
    const gradeHtml = `<html><body>
      <table>
        <tr><th>درس</th><th>استاد</th><th>عنوان</th><th>دسته</th><th>بارم</th><th>نمره</th></tr>
        <tr><td>الگوریتم</td><td>دکتر علوی</td><td>کوییز ۲</td><td>کوییز</td><td>5</td><td>5</td></tr>
      </table>
    </body></html>`;

    const mockFetch: typeof fetch = async (input) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes("PuyaMainFrame2.php")) {
        return new Response("<html><body>سال تحصیلی 1405-1406 نیمسال اول هفته زوج</body></html>", {
          status: 200,
          headers: {
            "content-type": "text/html; charset=utf-8",
            "set-cookie": "PHPSESSID=direct_sess_1; Path=/; HttpOnly; Secure",
          },
        });
      }
      if (url.includes("GradeItems.php")) {
        return new Response(gradeHtml, {
          status: 200,
          headers: { "content-type": "text/html; charset=utf-8" },
        });
      }
      return new Response("Not Found", { status: 404 });
    };

    const directAlerts: PendingAlert[] = [];
    const directSummary = await executeDirectTick({
      env: mockEnv,
      repo,
      snapshots,
      nowMs: t4,
      fetchImpl: mockFetch,
      sendAlert: async (alert) => {
        directAlerts.push(alert);
      },
    });

    expect(directSummary.lockAcquired).toBe(true);
    expect(directSummary.jobsPlanned).toBe(1);
    expect(directSummary.jobsExecuted).toBe(1);
    expect(directSummary.alertsEmitted).toBe(1);
    expect(directSummary.circuitOpened).toBe(false);
    expect(directAlerts).toHaveLength(1);
    expect(directAlerts[0]?.text).toContain("کوییز 2");

    // Lock must be released in finally so another owner can immediately acquire it
    expect(await repo.acquireLock("portal_sync", "next-worker", 90_000, t4 + 100)).toBe(true);
  });

  it("9. emits morning briefing with classes/lunch/deadlines, skips empty briefing, and retries failed Telegram sends", async () => {
    // Monday 2026-12-14 (1405/09/23) at 07:50 Tehran
    const mon0750 = tehranMs(2026, 12, 14, 7, 50);

    // Empty state -> morning briefing must be skipped (not emitted)
    expect(await collectDueReminders(repo, snapshots, mon0750)).toEqual([]);

    // Populate Monday class (dayOfWeek=2), today's meal, and <24h VU deadline
    await snapshots.savePooyaTermState({
      currentParity: "odd",
      parityWeekStartIso: "2026-12-12",
      eduYear: "1405-1406",
      semester: "اول",
      updatedAt: mon0750,
    });
    await snapshots.replacePooyaSchedule([
      {
        id: "mon-odd",
        pooyaKey: "cs301",
        courseName: "کامپایلر",
        dayOfWeek: 2,
        startTime: "10:00",
        endTime: "12:00",
        room: "105",
        locationFull: null,
        weekType: "odd",
        teacher: "دکتر شریفی",
      },
    ]);
    await snapshots.upsertFoodReservations([
      {
        jalaliDate: "1405/09/23",
        selfName: "سلف یاس",
        mealType: "ناهار",
        foodName: "لوبیاپلو",
        status: "رزرو شده",
        updatedAt: mon0750,
      },
    ]);

    const due = await collectDueReminders(repo, snapshots, mon0750);
    const brief = due.find((a) => a.dedupKey === "brief:morning:1405/09/23");
    expect(brief).toBeDefined();
    expect(brief?.text).toContain("کامپایلر");
    expect(brief?.text).toContain("لوبیاپلو");

    // Failed sendFn must NOT claim dedupKey so next tick retries cleanly
    const failedDispatch = await dispatchPendingAlerts(
      repo,
      due,
      async () => {
        throw new Error("Telegram 502");
      },
      mon0750,
    );
    expect(failedDispatch).toEqual({ sent: 0, skipped: 0, failed: 1 });
    expect(await repo.hasAlertDedup("brief:morning:1405/09/23")).toBe(false);

    // Next tick succeeds and claims dedupKey
    const retryDue = await collectDueReminders(repo, snapshots, mon0750 + 5 * MIN_MS);
    expect(retryDue).toHaveLength(1);
    const okDispatch = await dispatchPendingAlerts(repo, retryDue, async () => {}, mon0750 + 5 * MIN_MS);
    expect(okDispatch).toEqual({ sent: 1, skipped: 0, failed: 0 });
    expect(await repo.hasAlertDedup("brief:morning:1405/09/23")).toBe(true);
  });

  it("10. coalesces Pooya morning window at most once per window and executes VU course diff in executeDirectTick", async () => {
    // 2026-12-14 07:35 Tehran (inside 07:30..07:55 morning window)
    const mon0735 = tehranMs(2026, 12, 14, 7, 35);
    const jobs1 = await planDuePortalJobs(repo, snapshots, mon0735);
    const morningBundle = jobs1.find((j) => j.jobKey === "pooya:window:morning");
    expect(morningBundle).toBeDefined();
    expect(morningBundle?.module).toBe("pooya_bundle");
    expect(morningBundle?.subTasks).toEqual(["term", "food", "grades"]);

    await repo.markJobResult("pooya:window:morning", "pooya_bundle", null, mon0735 + HOUR_MS, "ok", false, mon0735);
    const mon0750 = tehranMs(2026, 12, 14, 7, 50);
    const jobs2 = await planDuePortalJobs(repo, snapshots, mon0750);
    expect(jobs2.some((j) => j.jobKey === "pooya:window:morning")).toBe(false);

    // Test direct VU course sync via forceModule: "vu_course"
    await snapshots.upsertVuCourse({
      courseId: "777",
      url: "https://vu.um.ac.ir/course/view.php?id=777",
      title: "مهندسی نرم‌افزار",
      isMuted: false,
      initialized: true,
      lastCheckedAt: mon0735 - HOUR_MS,
    });

    const courseHtml = `<html><body><div id="region-main">
      <ul data-for="cmlist">
        <li class="activity modtype_assign" data-id="8801">
          <a href="https://vu.um.ac.ir/mod/assign/view.php?id=8801"><span class="instancename">تمرین طراحی</span></a>
        </li>
      </ul>
    </div></body></html>`;
    const assignHtml = `<html><body><table class="generaltable">
      <tr><th>تکلیف</th><th>مهلت تحویل</th><th>وضعیت تحویل</th></tr>
      <tr>
        <td><a href="https://vu.um.ac.ir/mod/assign/view.php?id=8801">تمرین طراحی</a></td>
        <td>1405/09/29 23:59</td>
        <td class="submissionstatus">تحویل داده نشده</td>
      </tr>
    </table></body></html>`;

    const vuMockFetch: typeof fetch = async (input) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes("/my/")) {
        return new Response('<html><script>M.cfg={"sesskey":"sk_777"};</script></html>', {
          status: 200,
          headers: { "content-type": "text/html; charset=utf-8" },
        });
      }
      if (url.includes("/course/view.php")) {
        return new Response(courseHtml, {
          status: 200,
          headers: { "content-type": "text/html; charset=utf-8" },
        });
      }
      if (url.includes("/mod/assign/index.php")) {
        return new Response(assignHtml, {
          status: 200,
          headers: { "content-type": "text/html; charset=utf-8" },
        });
      }
      return new Response("Not Found", { status: 404 });
    };

    const vuAlerts: PendingAlert[] = [];
    const vuSummary = await executeDirectTick({
      env: {
        DB: env.DB,
        DEFAULT_TIMEZONE: "Asia/Tehran",
        DEFAULT_TRANSPORT_MODE: "DIRECT",
        TG_BOT_TOKEN: "t",
        TG_WEBHOOK_SECRET: "s",
        ALLOWED_CHAT_ID: "1",
        UM_USERNAME: "u",
        UM_PASSWORD: "p",
        SESSION_ENC_KEY: makeBase64Key(0x77),
        RELAY_AUTH_SECRET: "r",
      },
      repo,
      snapshots,
      nowMs: mon0750,
      fetchImpl: vuMockFetch,
      forceModule: "vu_course",
      sendAlert: async (a) => {
        vuAlerts.push(a);
      },
    });

    expect(vuSummary.lockAcquired).toBe(true);
    expect(vuSummary.jobsExecuted).toBe(1);
    expect(vuSummary.alertsEmitted).toBe(1);
    expect(vuAlerts[0]?.text).toContain("تمرین طراحی");
    const items = await snapshots.listVuItemsByCourse("777");
    expect(items).toHaveLength(1);
    expect(items[0]?.submissionStatus).toBe("new");
  });

  it("honors explicit VU course requests after switching to a Pooya-only relay", async () => {
    const now = tehranMs(2026, 12, 14, 10, 0);
    await repo.updateSettings({ transportMode: "POOYA_RELAY" }, now);
    for (const [jobKey, module] of [
      ["vu:courses_sync", "vu_courses_sync"], ["vu:action_events", "vu_action_events"],
    ] as const) {
      await repo.upsertJob({
        jobKey, module, targetId: null, nextRunAt: now, lastRunAt: now - MIN_MS,
        lastStatus: "queued", consecutiveFailures: 0,
      });
    }
    for (const id of ["1", "2", "3", "4"]) {
      await snapshots.upsertVuCourse({
        courseId: id, title: "Course " + id, url: "https://vu.um.ac.ir/course/view.php?id=" + id,
        initialized: true, lastCheckedAt: now - MIN_MS, isMuted: id === "3",
      });
      await repo.upsertJob({
        jobKey: "vu:course:" + id, module: "vu_course", targetId: id,
        nextRunAt: id === "4" ? now + MIN_MS : now, lastRunAt: now - MIN_MS,
        lastStatus: id === "1" ? "queued" : "queued_manual", consecutiveFailures: 0,
      });
    }
    const planned = await planDuePortalJobs(repo, snapshots, now);
    expect(planned.map(j => j.jobKey)).toEqual(expect.arrayContaining(["vu:courses_sync", "vu:action_events"]));
    expect(planned.filter(j => j.module === "vu_course").map(j => j.targetId)).toEqual(["1", "2"]);
    await repo.markJobResult("vu:course:1", "vu_course", "1", now + 15 * MIN_MS, "ok", false, now);
    const again = await planDuePortalJobs(repo, snapshots, now + 1000);
    expect(again.some(j => j.jobKey === "vu:course:1")).toBe(false);
  });

  it("11. enforces anti-ban cooldowns for empty vu_courses_sync and failed vu_course retries", async () => {
    const t0 = tehranMs(2026, 12, 14, 10, 0);
    await repo.updateSettings({ vuIntervalMinutes: 15 }, t0);

    // Empty vu_courses: initial run schedules vu:courses_sync immediately
    const initialJobs = await planDuePortalJobs(repo, snapshots, t0);
    expect(initialJobs.some((j) => j.jobKey === "vu:courses_sync")).toBe(true);

    // After a run returning 0 courses (or failing), 5 min later must NOT loop immediately
    await repo.markJobResult("vu:courses_sync", "vu_courses_sync", null, t0 + 15 * MIN_MS, "ok", false, t0);
    const after5Min = await planDuePortalJobs(repo, snapshots, t0 + 5 * MIN_MS);
    expect(after5Min.some((j) => j.jobKey === "vu:courses_sync")).toBe(false);

    // After vuIntervalMs (15 min) elapses, vu:courses_sync is scheduled again
    const after15Min = await planDuePortalJobs(repo, snapshots, t0 + 15 * MIN_MS);
    expect(after15Min.some((j) => j.jobKey === "vu:courses_sync")).toBe(true);

    // Add a VU course with lastCheckedAt=null; simulate a failed vu_course attempt
    await snapshots.upsertVuCourse({
      courseId: "c-fail",
      url: "https://vu.um.ac.ir/course/view.php?id=c-fail",
      title: "درس خطادار",
      isMuted: false,
      initialized: false,
      lastCheckedAt: null,
    });
    const tFail = t0 + 20 * MIN_MS;
    await repo.markJobResult("vu:course:c-fail", "vu_course", "c-fail", tFail + 15 * MIN_MS, "NETWORK", true, tFail);

    // 5 min after failure -> suppressed by job lastRunAt cooldown even though course.lastCheckedAt is null
    const courseCooldownJobs = await planDuePortalJobs(repo, snapshots, tFail + 5 * MIN_MS);
    expect(courseCooldownJobs.some((j) => j.jobKey === "vu:course:c-fail")).toBe(false);

    // 15 min after failure -> eligible again
    const courseRetryJobs = await planDuePortalJobs(repo, snapshots, tFail + 15 * MIN_MS);
    expect(courseRetryJobs.some((j) => j.jobKey === "vu:course:c-fail")).toBe(true);
  });

  it("12. removes canceled future Pooya food reservations from D1 so Wednesday unreserved reminder and morning briefing stay accurate", async () => {
    // Wednesday 2026-12-16 (1405/09/25); next week is Saturday 1405/09/28 .. Friday 1405/10/04
    const wed1000 = tehranMs(2026, 12, 16, 10, 0);
    const sat0750 = tehranMs(2026, 12, 19, 7, 50);

    // Seed a past reservation (< today) that must stay intact and a next-week menu
    await snapshots.upsertFoodReservations([
      {
        jalaliDate: "1405/09/20",
        selfName: "سلف یاس",
        mealType: "ناهار",
        foodName: "غذای گذشته",
        status: "رزرو شده",
        updatedAt: wed1000 - 5 * 86_400_000,
      },
    ]);

    const menu: FoodMenuDay[] = [
      {
        jalaliDate: "1405/09/28",
        dayName: "شنبه",
        selfName: "سلف یاس",
        mealType: "ناهار",
        items: [{ name: "قورمه‌سبزی" }],
        updatedAt: wed1000,
      },
    ];

    // Step 1: Student reserves Saturday 1405/09/28
    await ingestRelaySnapshot(
      repo,
      snapshots,
      {
        jobKey: "pooya:window:morning",
        module: "pooya_food",
        ok: true,
        fetchedAt: wed1000,
        data: {
          menu,
          reservations: [
            {
              jalaliDate: "1405/09/28",
              selfName: "سلف یاس",
              mealType: "ناهار",
              foodName: "قورمه‌سبزی",
              status: "رزرو شده",
              updatedAt: wed1000,
            },
          ],
        },
      },
      wed1000,
    );
    expect(await snapshots.getFoodReservationByDate("1405/09/28")).not.toBeNull();

    // Step 2: Student cancels 1405/09/28 -> next Pooya sync returns empty reservations list
    const wed1800 = tehranMs(2026, 12, 16, 18, 0);
    await ingestRelaySnapshot(
      repo,
      snapshots,
      {
        jobKey: "pooya:window:evening",
        module: "pooya_food",
        ok: true,
        fetchedAt: wed1800,
        data: {
          menu,
          reservations: [],
        },
      },
      wed1800,
    );

    // Canceled future reservation removed while historical past reservation preserved
    expect(await snapshots.getFoodReservationByDate("1405/09/28")).toBeNull();
    expect(await snapshots.getFoodReservationByDate("1405/09/20")).not.toBeNull();

    // Wednesday 20:05 unreserved reminder now flags Saturday 1405/09/28
    const wed2005 = tehranMs(2026, 12, 16, 20, 5);
    const wedReminders = await collectDueReminders(repo, snapshots, wed2005);
    const unreservedAlert = wedReminders.find(
      (a) => a.dedupKey === "pooya:food:wed_unreserved:1405/09/28",
    );
    expect(unreservedAlert).toBeDefined();
    expect(unreservedAlert?.text).toContain("قورمه‌سبزی");

    // Saturday 07:50 morning briefing must NOT treat 1405/09/28 as reserved
    const satReminders = await collectDueReminders(repo, snapshots, sat0750);
    expect(satReminders.some((a) => a.dedupKey === "brief:morning:1405/09/28")).toBe(false);
  });

  it("consumes a due manual Pooya request once in DIRECT and respects an open circuit", async () => {
    const nowMs = tehranMs(2026, 12, 14, 13, 0);
    const key = "manual:pooya_schedule";
    await repo.upsertJob({ jobKey: key, module: "pooya_schedule", targetId: null, nextRunAt: nowMs,
      lastRunAt: null, lastStatus: "queued_manual", consecutiveFailures: 0 });
    const jobs = async (time: number) => (await planDuePortalJobs(repo, snapshots, time))
      .filter(job => job.jobKey === key);
    expect(await jobs(nowMs - 1)).toHaveLength(0);
    await repo.updateSettings({ circuitState: "OPEN" });
    expect(await jobs(nowMs)).toHaveLength(0);
    expect(await planDuePortalJobs(repo, snapshots, nowMs, { forceModule: "pooya_schedule" })).toEqual([]);
    await repo.updateSettings({ circuitState: "CLOSED" });
    expect(await jobs(nowMs)).toHaveLength(1);
    await repo.markJobResult(key, "pooya_schedule", null, nowMs, "NETWORK", true, nowMs);
    expect(await jobs(nowMs + 1)).toHaveLength(0);
  });

  it("13. preserves per-scope lastOkAt for untouched and AUTH_FAILED scopes in executeDirectTick", async () => {
    const encKey = makeBase64Key(0x66);
    // HTTP cookie expiry uses the wall clock, even when the tick receives nowMs.
    const t0 = Date.now();
    const t1 = t0 + HOUR_MS;
    const t2 = t1 + HOUR_MS;

    await repo.saveEncryptedSession(
      "pooya",
      [{ name: "PHPSESSID", value: "p1", domain: "pooya.um.ac.ir", path: "/", expiresAt: t2 + HOUR_MS }],
      encKey,
      t0,
      t0,
    );
    await repo.saveEncryptedSession(
      "vu",
      [{ name: "MoodleSession", value: "v1", domain: "vu.um.ac.ir", path: "/", expiresAt: t2 + HOUR_MS }],
      encKey,
      t0,
      t0,
    );
    await repo.saveEncryptedSession(
      "oauth",
      [{ name: "UM_SSO", value: "o1", domain: "oauth.um.ac.ir", path: "/", expiresAt: t2 + HOUR_MS }],
      encKey,
      t0,
      t0,
    );

    const mockEnv = {
      DB: env.DB,
      DEFAULT_TIMEZONE: "Asia/Tehran" as const,
      DEFAULT_TRANSPORT_MODE: "DIRECT" as const,
      TG_BOT_TOKEN: "123:tok",
      TG_WEBHOOK_SECRET: "wh-sec",
      ALLOWED_CHAT_ID: "12345",
      UM_USERNAME: "student1",
      UM_PASSWORD: "secret",
      SESSION_ENC_KEY: encKey,
      RELAY_AUTH_SECRET: "relay-secret",
    };

    // Tick 1: Pooya grades succeeds while VU is untouched
    const okPooyaFetch: typeof fetch = async (input) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes("PuyaMainFrame2.php")) {
        return new Response("<html><body>سال تحصیلی 1405-1406 نیمسال اول هفته زوج</body></html>", {
          status: 200,
          headers: { "content-type": "text/html; charset=utf-8" },
        });
      }
      if (url.includes("GradeItems.php")) {
        return new Response(
          `<html><body><table>
            <tr><th>درس</th><th>استاد</th><th>عنوان</th><th>دسته</th><th>بارم</th><th>نمره</th></tr>
            <tr><td>الگوریتم</td><td>دکتر علوی</td><td>کوییز ۱</td><td>کوییز</td><td>5</td><td>5</td></tr>
          </table></body></html>`,
          { status: 200, headers: { "content-type": "text/html; charset=utf-8" } },
        );
      }
      return new Response("Not Found", { status: 404 });
    };

    const res1 = await executeDirectTick({
      env: mockEnv,
      repo,
      snapshots,
      nowMs: t1,
      fetchImpl: okPooyaFetch,
      forceModule: "pooya_grades",
      sendAlert: async () => {},
    });
    expect(res1.circuitOpened).toBe(false);

    const statusesAfterOk = await repo.getSessionStatuses();
    expect(statusesAfterOk.pooya.lastOkAt).toBe(t1);
    expect(statusesAfterOk.oauth.lastOkAt).toBe(t1);
    expect(statusesAfterOk.vu.lastOkAt).toBe(t0);

    // Tick 2: Pooya fails with AUTH_FAILED (401) -> neither pooya, oauth, nor vu lastOkAt is bumped to t2
    const authFailFetch: typeof fetch = async (input) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes("PuyaMainFrame2.php")) {
        return new Response("<html><body>سال تحصیلی 1405-1406 نیمسال اول هفته زوج</body></html>", {
          status: 200,
          headers: { "content-type": "text/html; charset=utf-8" },
        });
      }
      if (url.includes("GradeItems.php")) {
        return new Response("Unauthorized", { status: 401 });
      }
      return new Response("Not Found", { status: 404 });
    };

    const res2 = await executeDirectTick({
      env: mockEnv,
      repo,
      snapshots,
      nowMs: t2,
      fetchImpl: authFailFetch,
      forceModule: "pooya_grades",
      sendAlert: async () => {},
    });
    expect(res2.circuitOpened).toBe(true);

    const statusesAfterFail = await repo.getSessionStatuses();
    expect(statusesAfterFail.pooya.lastOkAt).toBe(t1);
    expect(statusesAfterFail.oauth.lastOkAt).toBe(t1);
    expect(statusesAfterFail.vu.lastOkAt).toBe(t0);
  });

  it("14. manual pooya_schedule sync populates pooya_term_state with zero extra requests, and repeat room/endTime edits generate distinct schedule dedupKeys", async () => {
    const nowMs = tehranMs(2026, 12, 14, 14, 0);
    const encKey = makeBase64Key(0x71);
    const requestedUrls: string[] = [];

    const mockFetch: typeof fetch = async (input) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      requestedUrls.push(url);
      if (url.includes("PuyaMainFrame2.php")) {
        return new Response(
          "<html><body>سال تحصیلی ۱۴۰۵-۱۴۰۴ نیمسال اول (هفته زوج)</body></html>",
          { status: 200, headers: { "content-type": "text/html; charset=utf-8" } },
        );
      }
      if (url.includes("ShowStSchedule.php")) {
        return new Response(
          `<html><body><table>
            <tr><th>روز</th><th>8</th><th>9</th><th>10</th></tr>
            <tr>
              <td>شنبه</td>
              <td colspan="2"><a onclick="ShowCourseSyllabus('101','1')">الگوریتم (101), کلاس 204, (دکتر علوی)</a></td>
              <td></td>
            </tr>
          </table></body></html>`,
          { status: 200, headers: { "content-type": "text/html; charset=utf-8" } },
        );
      }
      return new Response("Not Found", { status: 404 });
    };

    const summary = await executeDirectTick({
      env: {
        DB: env.DB,
        DEFAULT_TIMEZONE: "Asia/Tehran",
        DEFAULT_TRANSPORT_MODE: "DIRECT",
        TG_BOT_TOKEN: "123:tok",
        TG_WEBHOOK_SECRET: "wh-sec",
        ALLOWED_CHAT_ID: "12345",
        UM_USERNAME: "student1",
        UM_PASSWORD: "secret",
        SESSION_ENC_KEY: encKey,
        RELAY_AUTH_SECRET: "relay-secret",
      },
      repo,
      snapshots,
      nowMs,
      fetchImpl: mockFetch,
      forceModule: "pooya_schedule",
      sendAlert: async () => {},
    });

    expect(summary.jobsExecuted).toBe(1);
    expect(requestedUrls).toEqual([
      "https://pooya.um.ac.ir/gateway/PuyaMainFrame2.php",
      "https://pooya.um.ac.ir/educ/educfac/ShowStSchedule.php",
    ]);

    const termState = await snapshots.getPooyaTermState();
    expect(termState).not.toBeNull();
    expect(termState?.currentParity).toBe("even");
    expect((await snapshots.listPooyaSchedule()).length).toBe(1);

    // Repeat room / endTime edits on the SAME slot id must produce distinct dedupKeys
    const baseSlot: ScheduleSlot = {
      id: "101_0_08:00_all",
      pooyaKey: "101",
      courseName: "الگوریتم",
      dayOfWeek: 0,
      startTime: "08:00",
      endTime: "10:00",
      room: "204",
      locationFull: null,
      weekType: "all",
      teacher: "دکتر علوی",
    };

    const edit1 = await ingestRelaySnapshot(
      repo,
      snapshots,
      {
        jobKey: "manual:pooya_schedule",
        module: "pooya_schedule",
        ok: true,
        fetchedAt: nowMs + 10_000,
        data: [{ ...baseSlot, room: "305" }],
      },
      nowMs + 10_000,
    );
    const edit2 = await ingestRelaySnapshot(
      repo,
      snapshots,
      {
        jobKey: "manual:pooya_schedule",
        module: "pooya_schedule",
        ok: true,
        fetchedAt: nowMs + 20_000,
        data: [{ ...baseSlot, room: "305", endTime: "11:00" }],
      },
      nowMs + 20_000,
    );

    expect(edit1.alerts).toHaveLength(1);
    expect(edit2.alerts).toHaveLength(1);
    expect(edit1.alerts[0]!.dedupKey).not.toBe(edit2.alerts[0]!.dedupKey);
  });
});
