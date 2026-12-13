import { env } from "cloudflare:workers";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { BotRepository, DEFAULT_BOT_SETTINGS } from "../../src/db/repository";
import { SnapshotRepository } from "../../src/db/snapshots";
import type {
  AttendanceCourseRecord,
  FoodMenuDay,
  FoodReservationDay,
  PooyaGradeItem,
  PooyaTermInfo,
  PortalJob,
  ScheduleSlot,
  StoredCookie,
  VuCourseSummary,
  VuItemRecord,
} from "../../src/types/domain";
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

function makeBase64Key(fillByte = 0x33): string {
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

describe("BotRepository & SnapshotRepository (D1)", () => {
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

  describe("BotSettings", () => {
    it("returns exact default BotSettings and merges partial updates cleanly", async () => {
      const defaults = await repo.getSettings();
      expect(defaults).toEqual(DEFAULT_BOT_SETTINGS);
      expect(defaults.botState).toBe("ACTIVE");
      expect(defaults.transportMode).toBe("DIRECT");
      expect(defaults.circuitState).toBe("CLOSED");
      expect(defaults.circuitOpenedAt).toBeNull();
      expect(defaults.circuitReason).toBeNull();
      expect(defaults.consecutiveAuthFailures).toBe(0);
      expect(defaults.consecutiveParseMismatches).toBe(0);
      expect(defaults.examMode).toBe(false);
      expect(defaults.vuIntervalMinutes).toBe(15);
      expect(defaults.quietHoursStart).toBe("00:30");
      expect(defaults.quietHoursEnd).toBe("07:00");
      expect(defaults.timezone).toBe("Asia/Tehran");
      expect(defaults.morningBriefTime).toBe("07:45");
      expect(defaults.tuesdayFoodRemindTime).toBe("16:00");
      expect(defaults.wednesdayFoodRemindTime).toBe("20:00");
      expect(defaults.preLunchRemindTime).toBe("11:30");
      expect(defaults.weeklyScheduleDay).toBe(5);
      expect(defaults.weeklyScheduleTime).toBe("20:00");
      expect(defaults.deadlineStagesHours).toEqual([48, 24, 6, 1]);
      expect(defaults.absenceWarningThreshold).toBe(3);
      expect(defaults.relayOfflineAlertHours).toBe(6);
      expect(defaults.foodAutoRemind).toBe(true);
      expect(defaults.parityOverride).toBeNull();
      expect(defaults.enabledModules).toEqual({
        vu: true,
        pooyaFood: true,
        pooyaSchedule: true,
        pooyaGrades: true,
        pooyaAttendance: true,
      });
      expect(defaults.pooyaFoodMenuUrl).toBeNull();
      expect(defaults.pooyaFoodReserveUrl).toBeNull();
      expect(defaults.pooyaAttendanceUrl).toBeNull();
      expect(defaults.adminPendingAction).toBeNull();
      expect(defaults.gradesInitialized).toBe(false);
      expect(defaults.attendanceInitialized).toBe(false);
      expect(defaults.foodInitialized).toBe(false);
      expect(defaults.scheduleInitialized).toBe(false);

      // Mutating returned nested objects must not affect defaults
      defaults.deadlineStagesHours.push(999);
      defaults.enabledModules.vu = false;
      expect(DEFAULT_BOT_SETTINGS.deadlineStagesHours).toEqual([48, 24, 6, 1]);
      expect(DEFAULT_BOT_SETTINGS.enabledModules.vu).toBe(true);

      const updated = await repo.updateSettings(
        {
          examMode: true,
          vuIntervalMinutes: 5,
          quietHoursStart: null,
          parityOverride: "even",
          enabledModules: {
            vu: true,
            pooyaFood: false,
            pooyaSchedule: true,
            pooyaGrades: true,
            pooyaAttendance: true,
          },
          adminPendingAction: {
            type: "awaiting_cookie",
            expiresAt: 1_700_000_999_000,
            meta: { scope: "pooya" },
          },
        },
        1_700_000_000_000,
      );

      expect(updated.examMode).toBe(true);
      expect(updated.vuIntervalMinutes).toBe(5);
      expect(updated.quietHoursStart).toBeNull();
      expect(updated.quietHoursEnd).toBe("07:00");
      expect(updated.parityOverride).toBe("even");
      expect(updated.enabledModules.pooyaFood).toBe(false);
      expect(updated.enabledModules.vu).toBe(true);
      expect(updated.adminPendingAction).toEqual({
        type: "awaiting_cookie",
        expiresAt: 1_700_000_999_000,
        meta: { scope: "pooya" },
      });

      const persistedRows = await env.DB.prepare("SELECT key FROM settings ORDER BY key ASC").all<{
        key: string;
      }>();
      expect(persistedRows.results.map((r) => r.key)).toEqual([
        "adminPendingAction",
        "enabledModules",
        "examMode",
        "parityOverride",
        "quietHoursStart",
        "vuIntervalMinutes",
      ]);

      // Empty update is safe and leaves settings intact
      const unchanged = await repo.updateSettings({});
      expect(unchanged).toEqual(updated);
    });

    it("ignores malformed JSON in settings rows safely", async () => {
      await env.DB.prepare("INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?)")
        .bind("vuIntervalMinutes", "{not-json", 1000)
        .run();

      const settings = await repo.getSettings();
      expect(settings.vuIntervalMinutes).toBe(15);
    });
  });

  describe("Encrypted sessions", () => {
    it("round-trips encrypted cookies without storing plaintext cookie data in D1", async () => {
      const encKey = makeBase64Key(0x21);
      const cookies: StoredCookie[] = [
        {
          name: "SUPER_SECRET_SESSION_COOKIE",
          value: "tok_999888777_plaintext_must_not_appear",
          domain: "pooya.um.ac.ir",
          path: "/",
          httpOnly: true,
          secure: true,
          sameSite: "Lax",
        },
      ];

      await repo.saveEncryptedSession("pooya", cookies, encKey, 5_000);

      const raw = await env.DB.prepare(
        "SELECT ciphertext, iv, updated_at, last_ok_at FROM encrypted_sessions WHERE scope = ?",
      )
        .bind("pooya")
        .first<{ ciphertext: string; iv: string; updated_at: number; last_ok_at: number | null }>();

      expect(raw).not.toBeNull();
      expect(raw!.updated_at).toBe(5_000);
      expect(raw!.ciphertext).not.toContain("tok_999888777_plaintext_must_not_appear");
      expect(raw!.ciphertext).not.toContain("SUPER_SECRET_SESSION_COOKIE");
      expect(raw!.ciphertext).not.toContain("pooya.um.ac.ir");
      expect(raw!.iv.length).toBeGreaterThan(0);

      const loaded = await repo.loadEncryptedSession("pooya", encKey);
      expect(loaded).not.toBeNull();
      expect(loaded!.cookies).toEqual(cookies);
      expect(loaded!.updatedAt).toBe(5_000);

      await repo.touchSessionOk("pooya", 9_000);
      const loadedAfterTouch = await repo.loadEncryptedSession("pooya", encKey);
      expect(loadedAfterTouch!.lastOkAt).toBe(9_000);
      expect(loadedAfterTouch!.updatedAt).toBe(5_000);

      const statuses = await repo.getSessionStatuses();
      expect(statuses).toEqual({
        pooya: { hasSession: true, lastOkAt: 9_000, updatedAt: 5_000 },
        vu: { hasSession: false, lastOkAt: null, updatedAt: null },
        oauth: { hasSession: false, lastOkAt: null, updatedAt: null },
      });

      await repo.saveEncryptedSession("vu", cookies, encKey, 6_000);
      await repo.clearSession("pooya");
      expect(await repo.loadEncryptedSession("pooya", encKey)).toBeNull();
      expect(await repo.loadEncryptedSession("vu", encKey)).not.toBeNull();

      await repo.clearSession();
      expect(await repo.loadEncryptedSession("vu", encKey)).toBeNull();

      // Wrong encryption key must fail decryption
      const otherKey = makeBase64Key(0x99);
      await repo.saveEncryptedSession("oauth", cookies, encKey, 7_000);
      await expect(repo.loadEncryptedSession("oauth", otherKey)).rejects.toThrow();
    });
  });

  describe("Atomic locks, alert dedup & relay nonces", () => {
    it("enforces atomic lock acquisition, TTL expiration, and owner-checked release", async () => {
      const acquired1 = await repo.acquireLock("sync:all", "worker-A", 90_000, 1_000);
      expect(acquired1).toBe(true);

      const acquired2 = await repo.acquireLock("sync:all", "worker-B", 90_000, 50_000);
      expect(acquired2).toBe(false);

      // Wrong owner must not release active lock
      await repo.releaseLock("sync:all", "worker-B");
      expect(await repo.acquireLock("sync:all", "worker-B", 90_000, 90_999)).toBe(false);

      // Exactly at expiration boundary (1_000 + 90_000 = 91_000), new owner succeeds
      const acquiredAfterExpiry = await repo.acquireLock("sync:all", "worker-B", 90_000, 91_000);
      expect(acquiredAfterExpiry).toBe(true);

      // Correct owner releases lock immediately
      await repo.releaseLock("sync:all", "worker-B");
      expect(await repo.acquireLock("sync:all", "worker-C", 90_000, 91_500)).toBe(true);
    });

    it("deduplicates alerts atomically and rejects replayed relay nonces", async () => {
      expect(await repo.hasAlertDedup("grade:123:v1")).toBe(false);
      expect(await repo.claimAlertDedup("grade:123:v1", "grades", 1_000)).toBe(true);
      expect(await repo.hasAlertDedup("grade:123:v1")).toBe(true);
      expect(await repo.claimAlertDedup("grade:123:v1", "grades", 2_000)).toBe(false);

      expect(await repo.consumeRelayNonce("nonce-1", 600_000, 10_000)).toBe(true);
      expect(await repo.consumeRelayNonce("nonce-1", 600_000, 20_000)).toBe(false);

      // Expired nonce is pruned and can be accepted after TTL elapsed
      expect(await repo.consumeRelayNonce("nonce-2", 600_000, 610_000)).toBe(true);
      const countRow = await env.DB.prepare(
        "SELECT COUNT(*) AS cnt FROM relay_nonces WHERE nonce = ?",
      )
        .bind("nonce-1")
        .first<{ cnt: number }>();
      expect(countRow?.cnt).toBe(0);
    });
  });

  describe("Runtime logs, relay state & job schedule", () => {
    it("prunes runtime_logs automatically to the newest 200 rows", async () => {
      for (let i = 1; i <= 205; i++) {
        await repo.appendLog("info", "vu", `log entry ${i}`, { seq: i }, 1_000 + i);
      }

      const countRow = await env.DB.prepare("SELECT COUNT(*) AS cnt FROM runtime_logs").first<{
        cnt: number;
      }>();
      expect(countRow?.cnt).toBe(200);

      const recentDefault = await repo.getRecentLogs();
      expect(recentDefault).toHaveLength(10);
      expect(recentDefault[0]?.message).toBe("log entry 205");
      expect(recentDefault[0]?.metaJson).toBe(JSON.stringify({ seq: 205 }));
      expect(recentDefault[9]?.message).toBe("log entry 196");

      const allRemaining = await repo.getRecentLogs(250);
      expect(allRemaining).toHaveLength(200);
      expect(allRemaining[199]?.message).toBe("log entry 6");
      expect(await repo.getRecentLogs(0)).toEqual([]);

      // Also keeps exact 200 rows when timestamps tie
      await repo.appendLog("warn", "pooya", "tied-1", undefined, 9_999);
      await repo.appendLog("error", "pooya", "tied-2", undefined, 9_999);
      const tiedLogs = await repo.getRecentLogs(2);
      expect(tiedLogs[0]?.message).toBe("tied-2");
      expect(tiedLogs[0]?.metaJson).toBeNull();
      expect(tiedLogs[1]?.message).toBe("tied-1");
      const countAfterTied = await env.DB.prepare("SELECT COUNT(*) AS cnt FROM runtime_logs").first<{
        cnt: number;
      }>();
      expect(countAfterTied?.cnt).toBe(200);
    });

    it("tracks relay heartbeat and offline notification transitions", async () => {
      expect(await repo.getRelayState()).toEqual({
        lastHeartbeatAt: null,
        status: "UNKNOWN",
        offlineAlertSentAt: null,
      });

      await repo.touchRelayHeartbeat(10_000);
      expect(await repo.getRelayState()).toEqual({
        lastHeartbeatAt: 10_000,
        status: "ONLINE",
        offlineAlertSentAt: null,
      });

      await repo.markRelayOfflineNotified(25_000);
      expect(await repo.getRelayState()).toEqual({
        lastHeartbeatAt: 10_000,
        status: "OFFLINE",
        offlineAlertSentAt: 25_000,
      });

      await repo.touchRelayHeartbeat(30_000);
      expect(await repo.getRelayState()).toEqual({
        lastHeartbeatAt: 30_000,
        status: "ONLINE",
        offlineAlertSentAt: null,
      });
    });

    it("manages job_schedule upsert and failure counter transitions", async () => {
      const job: PortalJob = {
        jobKey: "vu:course:101",
        module: "vu",
        targetId: "101",
        nextRunAt: 1_000,
        lastRunAt: null,
        lastStatus: null,
        consecutiveFailures: 0,
      };
      await repo.upsertJob(job);
      expect(await repo.getJob("vu:course:101")).toEqual(job);
      expect(await repo.listJobs()).toEqual([job]);

      await repo.markJobResult("vu:course:101", "vu", "101", 2_000, "timeout", true, 1_500);
      await repo.markJobResult("vu:course:101", "vu", "101", 3_000, "timeout", true, 2_500);
      let current = await repo.getJob("vu:course:101");
      expect(current?.consecutiveFailures).toBe(2);
      expect(current?.lastStatus).toBe("timeout");
      expect(current?.lastRunAt).toBe(2_500);
      expect(current?.nextRunAt).toBe(3_000);

      await repo.markJobResult("vu:course:101", "vu", "101", 4_000, "ok", false, 3_500);
      current = await repo.getJob("vu:course:101");
      expect(current?.consecutiveFailures).toBe(0);
      expect(current?.lastStatus).toBe("ok");

      expect(await repo.getJob("missing:job")).toBeNull();
      await repo.markJobResult("pooya:grades", "pooya", null, 5_000, "error", true, 4_500);
      expect((await repo.getJob("pooya:grades"))?.consecutiveFailures).toBe(1);
    });
  });

  describe("SnapshotRepository", () => {
    it("round-trips VU courses and items and joins upcoming deadlines excluding muted courses", async () => {
      const c1: VuCourseSummary = {
        courseId: "101",
        url: "https://vu.um.ac.ir/course/view.php?id=101",
        title: "Algorithms",
        isMuted: false,
        initialized: false,
        lastCheckedAt: null,
      };
      const c2: VuCourseSummary = {
        courseId: "102",
        url: "https://vu.um.ac.ir/course/view.php?id=102",
        title: "Old Seminar",
        isMuted: false,
        initialized: true,
        lastCheckedAt: 1_000,
      };

      await snapshots.upsertVuCourse(c1);
      await snapshots.upsertVuCourse(c2);
      await snapshots.setVuCourseMuted("102", true);
      await snapshots.markVuCourseChecked("101", true, 2_000);

      expect(await snapshots.listVuCourses(true)).toHaveLength(2);
      const unmuted = await snapshots.listVuCourses(false);
      expect(unmuted).toEqual([
        {
          ...c1,
          initialized: true,
          lastCheckedAt: 2_000,
        },
      ]);

      const items: VuItemRecord[] = [
        {
          cmid: "cm-past",
          courseId: "101",
          moduleType: "assign",
          title: "Past HW",
          url: "https://vu.um.ac.ir/mod/assign/view.php?id=1",
          opensAt: null,
          dueAt: 5_000,
          submissionStatus: "submitted",
          contentHash: "h1",
          firstSeenAt: 1_000,
          updatedAt: 1_000,
        },
        {
          cmid: "cm-soon",
          courseId: "101",
          moduleType: "assign",
          title: "HW 2",
          url: "https://vu.um.ac.ir/mod/assign/view.php?id=2",
          opensAt: 6_000,
          dueAt: 20_000,
          submissionStatus: "new",
          contentHash: "h2",
          firstSeenAt: 1_500,
          updatedAt: 1_500,
        },
        {
          cmid: "cm-muted",
          courseId: "102",
          moduleType: "quiz",
          title: "Muted Quiz",
          url: "https://vu.um.ac.ir/mod/quiz/view.php?id=3",
          opensAt: null,
          dueAt: 15_000,
          submissionStatus: "new",
          contentHash: "h3",
          firstSeenAt: 1_500,
          updatedAt: 1_500,
        },
      ];

      await snapshots.upsertVuItems(items);
      expect(await snapshots.listVuItemsByCourse("101")).toHaveLength(2);

      // Preserves firstSeenAt on update
      await snapshots.upsertVuItems([
        {
          ...items[1]!,
          title: "HW 2 Updated",
          firstSeenAt: 99_999,
          updatedAt: 8_000,
        },
      ]);
      const updatedItems = await snapshots.listVuItemsByCourse("101");
      const hw2 = updatedItems.find((i) => i.cmid === "cm-soon");
      expect(hw2?.title).toBe("HW 2 Updated");
      expect(hw2?.firstSeenAt).toBe(1_500);

      const upcoming = await snapshots.listUpcomingVuDeadlines(10_000);
      expect(upcoming).toEqual([
        {
          ...items[1]!,
          title: "HW 2 Updated",
          updatedAt: 8_000,
          courseTitle: "Algorithms",
        },
      ]);
    });

    it("round-trips Pooya term state, schedule replacement, food menu/reservations, grades, and attendance", async () => {
      expect(await snapshots.getPooyaTermState()).toBeNull();
      const term: PooyaTermInfo = {
        currentParity: "odd",
        parityWeekStartIso: "2026-12-12",
        eduYear: "1405-1406",
        semester: "1",
        updatedAt: 10_000,
      };
      await snapshots.savePooyaTermState(term);
      expect(await snapshots.getPooyaTermState()).toEqual(term);

      const slot1: ScheduleSlot = {
        id: "slot-1",
        pooyaKey: "cs101-sat",
        courseName: "Algorithms",
        dayOfWeek: 0,
        startTime: "08:00",
        endTime: "10:00",
        room: "204",
        locationFull: "Engineering Bldg Room 204",
        weekType: "all",
        teacher: "Dr. Ahmadi",
      };
      const slot2: ScheduleSlot = {
        id: "slot-2",
        pooyaKey: "cs102-mon",
        courseName: "OS",
        dayOfWeek: 2,
        startTime: "10:00",
        endTime: "12:00",
        room: null,
        locationFull: null,
        weekType: "even",
        teacher: null,
      };
      await snapshots.replacePooyaSchedule([slot1]);
      expect(await snapshots.listPooyaSchedule()).toEqual([slot1]);
      await snapshots.replacePooyaSchedule([slot2]);
      expect(await snapshots.listPooyaSchedule()).toEqual([slot2]);
      await snapshots.replacePooyaSchedule([]);
      expect(await snapshots.listPooyaSchedule()).toEqual([]);

      // Empty batch upserts are safe no-ops
      await snapshots.upsertVuItems([]);
      await snapshots.upsertFoodMenu([]);
      await snapshots.upsertFoodReservations([]);
      await snapshots.upsertPooyaGrades([]);
      await snapshots.upsertPooyaAttendance([]);

      const menuDays: FoodMenuDay[] = [
        {
          jalaliDate: "1405/09/23",
          dayName: "دوشنبه",
          selfName: "سلف مرکزی",
          mealType: "ناهار",
          items: [{ name: "چلوکباب", price: "25000", mealType: "ناهار" }],
          updatedAt: 1_000,
        },
        {
          jalaliDate: "1405/09/24",
          dayName: "سه‌شنبه",
          selfName: "سلف مرکزی",
          mealType: "ناهار",
          items: [{ name: "قورمه‌سبزی", price: "20000" }],
          updatedAt: 1_000,
        },
      ];
      await snapshots.upsertFoodMenu(menuDays);
      expect(await snapshots.listFoodMenu()).toEqual(menuDays);
      expect(await snapshots.listFoodMenu("1405/09/24")).toEqual([menuDays[1]]);

      const resDays: FoodReservationDay[] = [
        {
          jalaliDate: "1405/09/23",
          selfName: "سلف مرکزی",
          mealType: "ناهار",
          foodName: "چلوکباب",
          status: "رزرو شده",
          updatedAt: 1_000,
        },
        {
          jalaliDate: "1405/09/24",
          selfName: "سلف مرکزی",
          mealType: "ناهار",
          foodName: "قورمه‌سبزی",
          status: "رزرو نشده",
          updatedAt: 1_000,
        },
      ];
      await snapshots.upsertFoodReservations(resDays);
      expect(await snapshots.listFoodReservations()).toEqual(resDays);
      expect(await snapshots.listFoodReservations("1405/09/24")).toEqual([resDays[1]]);
      expect(await snapshots.getFoodReservationByDate("1405/09/23")).toEqual(resDays[0]);
      expect(await snapshots.getFoodReservationByDate("1405/09/30")).toBeNull();

      // replaceFoodReservationsFrom removes canceled rows >= fromJalaliDate while keeping older history
      const replacedResDay: FoodReservationDay = {
        jalaliDate: "1405/09/25",
        selfName: "سلف یاس",
        mealType: "ناهار",
        foodName: "زرشک‌پلو",
        status: "رزرو شده",
        updatedAt: 2_000,
      };
      await snapshots.replaceFoodReservationsFrom("1405/09/24", [replacedResDay]);
      expect(await snapshots.getFoodReservationByDate("1405/09/23")).toEqual(resDays[0]);
      expect(await snapshots.getFoodReservationByDate("1405/09/24")).toBeNull();
      expect(await snapshots.getFoodReservationByDate("1405/09/25")).toEqual(replacedResDay);

      const grades: PooyaGradeItem[] = [
        {
          itemKey: "cs101:midterm",
          courseName: "Algorithms",
          instructor: "Dr. Ahmadi",
          title: "Midterm",
          category: "Exam",
          maxGrade: "20",
          gradeValue: "18.5",
          rowHash: "gh1",
          updatedAt: 2_000,
        },
      ];
      await snapshots.upsertPooyaGrades(grades);
      expect(await snapshots.listPooyaGrades()).toEqual(grades);

      const attendance: AttendanceCourseRecord[] = [
        {
          courseCode: "CS101",
          courseName: "Algorithms",
          totalSessions: 12,
          absencesCount: 2,
          details: [
            { date: "1405/08/10", status: "absent", note: "sick" },
            { date: "1405/08/17", status: "absent", note: null },
          ],
          rowHash: "ah1",
          updatedAt: 3_000,
        },
      ];
      await snapshots.upsertPooyaAttendance(attendance);
      expect(await snapshots.listPooyaAttendance()).toEqual(attendance);
    });
  });
});
