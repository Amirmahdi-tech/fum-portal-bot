import { createExecutionContext } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { createHmac } from "node:crypto";
import { beforeAll, beforeEach, describe, it, expect } from "vitest";
import { applyTestMigrations } from "./helpers/db";
import { handleFetchRequest } from "../../src";
import { BotRepository } from "../../src/db/repository";
import { SnapshotRepository } from "../../src/db/snapshots";
import { cleanupPanel, directCredentials, readAccount, pendingChange } from "../../src/panel/account";
import { digest } from "../../src/panel/shared";
import { signRelayPayload } from "../../src/lib/crypto";
import { VU_DASHBOARD_URL } from "../../src/portal/auth";

const base = "https://bot.example";
const start = Date.UTC(2026, 11, 13, 9);
let runtime: Env, repo: BotRepository, now: number, token: string, posts: number;
const login = "https://oauth.um.ac.ir/openapi-oauth/login";
const form =
  '<form method="post" action="/openapi-oauth/login"><input type="text" name="username"><input type="password" name="password"></form>';

function signedData(id = 123, stamp = now) {
  const fields = {
    auth_date: String(Math.floor(stamp / 1000)),
    query_id: crypto.randomUUID(),
    user: JSON.stringify({ id, first_name: "Test" }),
  };
  const check = Object.entries(fields)
    .map(([k, v]) => k + "=" + v)
    .join("\n");
  const key = createHmac("sha256", "WebAppData").update(runtime.TG_BOT_TOKEN).digest();
  const hash = createHmac("sha256", key).update(check).digest("hex");
  return new URLSearchParams({ ...fields, hash }).toString();
}

async function post(path: string, payload: unknown, origin = base) {
  const data = JSON.stringify(payload);
  const headers = new Headers({
    "content-type": "application/json",
    origin,
    authorization: "Bearer " + token,
  });
  if (path.startsWith("relay/")) {
    const nonce = crypto.randomUUID();
    headers.set("X-Relay-Timestamp", String(now));
    headers.set("X-Relay-Nonce", nonce);
    headers.set(
      "X-Relay-Signature",
      await signRelayPayload(runtime.RELAY_AUTH_SECRET, String(now), nonce, data),
    );
  }
  let authed = false;
  const fetchImpl: typeof fetch = async (url, init) => {
    if (String(url) === VU_DASHBOARD_URL)
      return authed
        ? new Response('{"sesskey":"good"}')
        : new Response(null, { status: 302, headers: { location: login } });
    if (String(url) === login) {
      if (init?.method === "POST") {
        posts++;
        if (new URLSearchParams(String(init.body)).get("password") === "only-test-value") {
          authed = true;
          return new Response(null, { status: 302, headers: { location: VU_DASHBOARD_URL } });
        }
      }
      return new Response(form);
    }
    throw Error("unexpected request");
  };
  const res = await handleFetchRequest(
    new Request(base + "/api/" + path, { method: "POST", headers, body: data }),
    runtime,
    createExecutionContext(),
    { nowMs: now, fetchImpl },
  );
  return { status: res.status, body: await res.json<Record<string, unknown>>() };
}
async function enter() {
  const response = await post("admin/session", { initData: signedData() });
  expect(response.status).toBe(200);
  token = String(response.body.token);
}
function change(username = "existing", password = "only-test-value") {
  return { mode: "DIRECT", previous: "0", version: crypto.randomUUID(), credentials: { username, password } };
}

describe("personal panel", () => {
  beforeAll(() => applyTestMigrations(env.DB));
  beforeEach(async () => {
    now = start;
    token = "";
    posts = 0;
    runtime = {
      ...env,
      ALLOWED_CHAT_ID: "123",
      TG_BOT_TOKEN: "123:fake",
      SESSION_ENC_KEY: btoa("z".repeat(32)),
      UM_USERNAME: "existing",
      UM_PASSWORD: "previous",
      RELAY_AUTH_SECRET: "test-only-relay",
    };
    repo = new BotRepository(env.DB);
    await env.DB.batch(
      [
        "settings",
        "sync_locks",
        "panel_sessions",
        "account_change",
        "relay_devices",
        "runtime_logs",
        "encrypted_sessions",
        "sync_success",
      ].map((t) => env.DB.prepare("DELETE FROM " + t)),
    );
    await env.DB.prepare(
      "UPDATE portal_account SET version='0',device_id=NULL,direct_secret=NULL,updated_at=NULL",
    ).run();
  });
  it("isolates the planner grant, versioned backups and account resets", async () => {
    expect((await post("admin/planner-key", { action: "issue" })).status).toBe(401);
    await enter();
    const issue = async () => String((await post("admin/planner-key", { action: "issue" })).body.token);
    const key = await issue();
    const call = (secret: string, path = "", payload?: unknown, rev = 0) =>
      handleFetchRequest(
        new Request(base + "/api/planner" + path, {
          method: payload ? "PUT" : "GET",
          headers: { authorization: "Bearer " + secret, "If-Match": JSON.stringify(String(rev)) },
          body: payload ? JSON.stringify(payload) : undefined,
        }),
        runtime,
        createExecutionContext(),
        { nowMs: now },
      );
    expect((await call(token)).status).toBe(401);
    await new SnapshotRepository(env.DB).replacePooyaSchedule([
      {
        id: "7_2_09:00_odd",
        pooyaKey: "7",
        courseName: "math",
        dayOfWeek: 2,
        startTime: "09:00",
        endTime: "10:30",
        teacher: null,
        room: null,
        locationFull: null,
        weekType: "odd",
      },
    ]);
    const data = await (await call(key)).json<Record<string, unknown>>();
    expect(data.classes).toMatchObject([{ courseName: "math", weekType: "odd" }]);
    expect(data).not.toHaveProperty("grades");
    expect(JSON.stringify(data)).not.toContain("existing");
    const doc = { format: "darsbarg-1", plan: { tasks: [], campus: { note: "private sample" } } };
    expect((await call(key, "/backup", doc)).status).toBe(200);
    expect((await call(key, "/backup", doc)).status).toBe(409);
    expect((await call(key, "/backup", doc, 1)).status).toBe(200);
    expect(await (await call(key, "/backup")).json()).toMatchObject({ revision: 2, data: doc });
    expect(await env.DB.prepare("SELECT ciphertext FROM planner_backup").first("ciphertext")).not.toContain(
      "private sample",
    );
    const second = await issue();
    expect((await call(key)).status).toBe(401);
    await post("admin/planner-key", { action: "revoke" });
    expect((await call(second)).status).toBe(401);
    const third = await issue();
    now += 31 * 86400000;
    expect((await call(third)).status).toBe(401);
    await env.DB.prepare("UPDATE portal_account SET version='change'").run();
    expect(await env.DB.prepare("SELECT * FROM planner_backup").first()).toBeNull();
  });
  it("rejects other users, forged, stale, cross-origin and replayed launches, and expired access", async () => {
    expect((await post("admin/student", {})).status).toBe(401);
    expect((await post("admin/status", {})).status).toBe(401);
    for (const initData of [
      signedData(999),
      signedData(123, now - 310000),
      signedData() + "&user=bad",
      signedData().replace("Test", "bad"),
    ]) {
      expect((await post("admin/session", { initData })).status).toBe(401);
    }
    const initData = signedData();
    expect((await post("admin/session", { initData }, "https://example.invalid")).status).toBe(403);
    const result = await post("admin/session", { initData });
    expect(result.body.firstName).toBe("Test");
    token = String(result.body.token);
    expect((await post("admin/session", { initData })).status).toBe(401);
    const response = await post("admin/status", {});
    expect(response.status).toBe(200);
    expect(JSON.stringify(response)).not.toContain("existing");
    now += 600001;
    expect((await post("admin/student", {})).status).toBe(401);
    expect((await post("admin/logs", {})).status).toBe(401);
  });
  it("serves only owner-facing snapshots, respecting Tehran parity, canceled meals and active modules", async () => {
    now = Date.UTC(2026, 11, 14, 5, 55);
    await enter();
    const store = new SnapshotRepository(env.DB);
    const slot = {
      id: "n",
      pooyaKey: "sensitive-key",
      courseName: "شبکه",
      dayOfWeek: 2,
      startTime: "10:00",
      endTime: "12:00",
      room: "204",
      teacher: null,
      locationFull: null,
    };
    await store.replacePooyaSchedule([
      { ...slot, weekType: "even" },
      { ...slot, id: "a", courseName: "ریاضی", weekType: "all" },
    ]);
    const meal = { selfName: "یاس", mealType: "ناهار", foodName: "آش", updatedAt: now };
    await store.upsertFoodReservations([
      { ...meal, jalaliDate: "1405/09/23", status: "لغو" },
      { ...meal, jalaliDate: "1405/09/24", status: "رزرو" },
    ]);
    await store.upsertVuCourse({
      courseId: "1",
      title: "شبکه",
      url: "https://vu.um.ac.ir/",
      isMuted: false,
      initialized: true,
      lastCheckedAt: now,
    });
    await store.upsertVuItems(
      ["https://vu.um.ac.ir/mod/assign/view.php?id=4&other=private", "https://example.org/"].map(
        (url, i) => ({
          courseId: "1",
          cmid: String(i + 1),
          url,
          title: "تمرین",
          moduleType: "assign",
          opensAt: null,
          dueAt: now + 60000 + i,
          submissionStatus: "draft" as const,
          firstSeenAt: now,
          updatedAt: now,
          contentHash: "sensitive-key",
        }),
      ),
    );
    await store.upsertPooyaGrades([
      {
        itemKey: "g",
        courseName: "شبکه",
        instructor: null,
        title: "تمرین",
        category: null,
        maxGrade: "20",
        gradeValue: "18",
        rowHash: "sensitive-key",
        updatedAt: now,
      },
    ]);
    await store.upsertPooyaAttendance([
      {
        courseName: "شبکه",
        courseCode: "a",
        totalSessions: 12,
        absencesCount: 2,
        details: [],
        rowHash: "sensitive-key",
        updatedAt: now,
      },
    ]);
    const result = await post("admin/student", {});
    expect(result.status).toBe(200);
    type View = Awaited<ReturnType<typeof import("../../src/panel/student").studentView>>;
    const data = result.body as View;
    expect(data.today).toBe(2);
    expect(data.minute).toBe(565);
    expect(data.days[2]?.slots.map((s) => s.name)).toEqual(["ریاضی"]);
    expect(data.notes.week).toContain("ثابت");
    expect(data.days[2]?.meal).toBeNull();
    expect(data.days[3]?.meal?.reserved).toBe("آش");
    expect(data.tasks[0]?.url).toBe("https://vu.um.ac.ir/mod/assign/view.php?id=4");
    expect(data.tasks[1]?.url).toBeNull();
    expect(data.grades[0]?.grades).toEqual([["تمرین", "۱۸ از ۲۰"]]);
    expect(data.attendance[0]?.count).toBe(2);
    expect(JSON.stringify(data)).not.toMatch(/sensitive-key|previous|existing|private|example\.org/);
    const { enabledModules } = await repo.getSettings();
    await repo.updateSettings(
      {
        parityOverride: "even",
        enabledModules: { ...enabledModules, vu: false },
        foodExpiredOn: "1405/09/23",
      },
      now,
    );
    const changed = (await post("admin/student", {})).body as View;
    expect(changed.days[2]?.slots).toHaveLength(2);
    expect(changed.days[9]?.slots).toHaveLength(1);
    expect(changed.tasks).toHaveLength(0);
    expect(changed.days[3]?.meal).toBeNull();
    expect(posts).toBe(0);
  });
  it("protects the old credentials after one rejected submission and throttles immediate retries", async () => {
    await enter();
    const result = await post("admin/account", change("existing", "wrong-test"));
    expect(result.body.error).toBe("AUTH_FAILED");
    expect((await post("admin/account", change())).status).toBe(429);
    expect(posts).toBe(1);
    expect((await readAccount(env.DB)).version).toBe("0");
    expect(JSON.stringify(await repo.getRecentLogs())).not.toContain("wrong-test");
  });
  it("rotates encrypted credentials without touching grades for the same username and resets only after confirmation", async () => {
    await enter();
    await repo.updateSettings({ gradesInitialized: true, classReminderMinutes: 45 });
    await repo.noteSuccess(["pooya_grades"], now);
    await repo.saveEncryptedSession("pooya", [], runtime.SESSION_ENC_KEY, now);
    const request = change();
    const result = await post("admin/account", request);
    expect(result.body).toEqual({ state: "active" });
    const account = await readAccount(env.DB);
    expect(account.version).toBe(request.version);
    expect(await directCredentials(runtime, account)).toEqual(request.credentials);
    expect((await repo.getSettings()).gradesInitialized).toBe(true);
    expect(await repo.loadEncryptedSession("pooya", runtime.SESSION_ENC_KEY)).toBeNull();
    const status = await post("admin/status", {});
    const logs = await post("admin/logs", { filter: "account" });
    for (const secret of Object.values(request.credentials))
      expect(JSON.stringify([account, status, logs])).not.toContain(secret);
    now += 61000;
    const next = { ...change("other"), previous: account.version };
    expect((await post("admin/account", next)).body.error).toBe("CONFIRM");
    expect(posts).toBe(1);
    expect((await post("admin/account", { ...next, confirm: true })).body.state).toBe("active");
    expect(await repo.getSettings()).toMatchObject({ classReminderMinutes: 45, gradesInitialized: false });
    expect(await repo.lastSuccess()).toEqual({});
    expect(
      (
        await post("relay/results", {
          module: "pooya_grades",
          jobKey: "g",
          ok: true,
          fetchedAt: now,
          accountVersion: account.version,
        })
      ).status,
    ).toBe(409);
  });
  it.each(["PULL_RELAY", "POOYA_RELAY"])(
    "holds the old version until paired device verification in %s",
    async (mode) => {
      await enter();
      await repo.updateSettings({ transportMode: mode as "PULL_RELAY" | "POOYA_RELAY" });
      const keys = (await crypto.subtle.generateKey(
        { name: "RSA-OAEP", hash: "SHA-256", modulusLength: 3072, publicExponent: new Uint8Array([1, 0, 1]) },
        true,
        ["encrypt", "decrypt"],
      )) as CryptoKeyPair;
      const publicKey = Buffer.from(
        (await crypto.subtle.exportKey("spki", keys.publicKey)) as ArrayBuffer,
      ).toString("base64");
      const deviceId = await digest(publicKey);
      const register = await post("relay/account", { action: "register", publicKey });
      expect(register.status).toBe(200);
      expect((await post("admin/pair", { code: deviceId.slice(0, 12) })).status).toBe(200);
      const proof = crypto.randomUUID();
      const commitment = Buffer.from(await digest(proof), "hex").toString("base64");
      const request = {
        ...change(),
        mode,
        deviceId,
        credentials: mode === "PULL_RELAY" ? undefined : change().credentials,
        envelope: { commitment, key: "A".repeat(512), iv: "A".repeat(16), ciphertext: "AAAA" },
      };
      expect((await post("admin/account", request)).body.state).toBe("waiting");
      expect(posts).toBe(mode === "PULL_RELAY" ? 0 : 1);
      expect((await readAccount(env.DB)).version).toBe("0");
      const ack = {
        action: "verified",
        proof,
        version: request.version,
        deviceId,
        changed: false,
        status: "ok",
      };
      expect((await post("relay/account", { ...ack, deviceId: "another" })).status).toBe(409);
      expect((await post("relay/account", { ...ack, proof: crypto.randomUUID() })).status).toBe(403);
      expect((await post("relay/account", ack)).body.active).toBe(true);
      expect((await readAccount(env.DB)).version).toBe(request.version);
      expect(await pendingChange(env.DB, now)).toBeNull();
      expect((await post("relay/account", ack)).status).toBe(409);
      now += 61000;
      const again = { ...request, previous: request.version, version: crypto.randomUUID() };
      expect((await post("admin/account", again)).body.state).toBe("waiting");
      expect((await post("admin/cancel", { version: again.version })).status).toBe(200);
      expect((await post("relay/account", { ...ack, version: again.version })).status).toBe(409);
    },
  );
  it("filters event categories, never returns metadata and expires 30-day history", async () => {
    await enter();
    await repo.appendLog("info", "admin", "تغییر تنظیمات", { hidden: "must-not-leak" }, now);
    await repo.appendLog("error", "relay", "خطای دستگاه", { hidden: "must-not-leak" }, now, "sync");
    const logs = await post("admin/logs", { filter: "errors" });
    expect(logs.body.events).toHaveLength(1);
    expect(JSON.stringify(logs)).not.toContain("must-not-leak");
    expect((await post("admin/logs", { filter: "settings" })).body.events).toHaveLength(1);
    await cleanupPanel(env.DB, now + 31 * 86400000);
    expect(await repo.getRecentLogs()).toEqual([]);
  });
});
