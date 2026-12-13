import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  deriveSessionKeyBase64,
  loadLocalCookieJar,
  type RelayAgentConfig,
  runRelayCycle,
  saveLocalCookieJar,
} from "../../relay/agent";
import { handleSpikeRequest, type SpikeProbeVerdict } from "../../scripts/spike-worker";
import { verifyRelaySignature } from "../../src/lib/crypto";
import { CookieJar } from "../../src/portal/cookie-jar";
import type { PooyaGradeItem, RelayResultPayload } from "../../src/types/domain";

const FIXTURES_DIR = path.resolve(process.cwd(), "tests/fixtures");

async function loadFixture(name: string): Promise<string> {
  return readFile(path.join(FIXTURES_DIR, name), "utf8");
}

function getHeaderCaseInsensitive(headers: HeadersInit | undefined, name: string): string {
  if (!headers) return "";
  const h = new Headers(headers);
  return h.get(name) ?? "";
}

describe("Pull-Relay Agent (relay/agent.ts)", () => {
  let tmpDir: string;
  let sessionFile: string;
  let baseConfig: RelayAgentConfig;

  beforeEach(async () => {
    tmpDir = await mkdtemp(path.join(os.tmpdir(), "fum-relay-test-"));
    sessionFile = path.join(tmpDir, "session.enc.json");
    baseConfig = {
      workerBaseUrl: "https://fum-bot.example.workers.dev",
      relayAuthSecret: "super-secret-relay-hmac-key",
      umUsername: "401123456",
      umPassword: "MyUltraSecretPassword!99",
      pollIntervalMs: 60_000,
      sessionFile,
      delayMs: 0,
    };
  });

  afterEach(async () => {
    await rm(tmpDir, { recursive: true, force: true });
  });

  it("never reuses local session cookies across a change of account version", async () => {
    const key = await deriveSessionKeyBase64(baseConfig.relayAuthSecret);
    const jar = new CookieJar([{ name: "sid", value: "test-cookie", domain: "pooya.um.ac.ir", path: "/" }]);
    await saveLocalCookieJar(sessionFile, jar, key);
    expect((await loadLocalCookieJar(sessionFile, key, "v1")).serialize()).toHaveLength(0);
    await saveLocalCookieJar(sessionFile, jar, key, "v1");
    expect((await loadLocalCookieJar(sessionFile, key, "v1")).serialize()).toHaveLength(1);
    expect((await loadLocalCookieJar(sessionFile, key, "v2")).serialize()).toHaveLength(0);
    expect((await loadLocalCookieJar(sessionFile, key)).serialize()).toHaveLength(0);
  });

  it("1. signs GET /api/relay/jobs with valid HMAC-SHA256 headers verified by verifyRelaySignature", async () => {
    const fixedNow = 1_765_000_000_000;
    const capturedRequests: Array<{ url: string; method: string; headers: Headers }> = [];

    const workerFetch: typeof fetch = async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const method = init?.method ?? "GET";
      const headers = new Headers(init?.headers);
      capturedRequests.push({ url, method, headers });
      return Response.json({
        ok: true,
        serverTime: fixedNow,
        jobs: [],
        vuCourses: [],
        customUrls: {
          pooyaFoodMenuUrl: null,
          pooyaFoodReserveUrl: null,
          pooyaAttendanceUrl: null,
        },
      });
    };

    const summary = await runRelayCycle(baseConfig, {
      workerFetch,
      nowMs: () => fixedNow,
    });

    expect(summary).toEqual({
      ok: true,
      jobsFetched: 0,
      jobsExecuted: 0,
      resultsPosted: 0,
      stoppedOnCircuitError: false,
    });

    expect(capturedRequests).toHaveLength(1);
    const req = capturedRequests[0]!;
    expect(req.url).toBe("https://fum-bot.example.workers.dev/api/relay/jobs");
    expect(req.method).toBe("GET");

    const ts = req.headers.get("X-Relay-Timestamp") ?? "";
    const nonce = req.headers.get("X-Relay-Nonce") ?? "";
    const sig = req.headers.get("X-Relay-Signature") ?? "";
    expect(ts).toBe(String(fixedNow));
    expect(nonce.length).toBeGreaterThan(8);

    const verified = await verifyRelaySignature(
      baseConfig.relayAuthSecret,
      ts,
      nonce,
      "",
      sig,
      fixedNow,
    );
    expect(verified).toEqual({ ok: true });
  });

  it("2. executes pooya_grades and vu_course sequentially, posts exact snapshot payloads, and leaks zero credentials or cookies", async () => {
    const [pooyaMainHtml, pooyaGradesHtml, vuCourseHtml, vuAssignHtml] = await Promise.all([
      loadFixture("pooya-mainframe.html"),
      loadFixture("pooya-grades.html"),
      loadFixture("vu-course.html"),
      loadFixture("vu-assign-index.html"),
    ]);

    const fixedNow = 1_765_000_100_000;
    const pooyaCookieSecret = "POOYA_SESS_SECRET_COOKIE_XYZ";
    const vuCookieSecret = "MOODLE_SESS_SECRET_COOKIE_ABC";
    const oauthCookieSecret = "OAUTH_SSO_SECRET_COOKIE_999";

    const postedBodies: string[] = [];
    const postedPayloads: RelayResultPayload[] = [];
    const portalVisitedUrls: string[] = [];

    const workerFetch: typeof fetch = async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const method = init?.method ?? "GET";
      const headers = new Headers(init?.headers);
      const rawBody = init?.body ? String(init.body) : "";

      const verify = await verifyRelaySignature(
        baseConfig.relayAuthSecret,
        headers.get("X-Relay-Timestamp") ?? "",
        headers.get("X-Relay-Nonce") ?? "",
        rawBody,
        headers.get("X-Relay-Signature") ?? "",
        fixedNow,
      );
      expect(verify.ok).toBe(true);

      if (method === "GET" && url.endsWith("/api/relay/jobs")) {
        return Response.json({
          ok: true,
          serverTime: fixedNow,
          jobs: [
            {
              jobKey: "pooya:grades",
              module: "pooya_grades",
              targetId: null,
              reason: "exam_mode_grades",
            },
            {
              jobKey: "vu:course:42",
              module: "vu_course",
              targetId: "42",
              reason: "vu_course_round_robin",
            },
          ],
          vuCourses: [
            {
              courseId: "42",
              url: "https://vu.um.ac.ir/course/view.php?id=42",
              title: "مبانی برنامه‌سازی",
              isMuted: false,
              initialized: false,
              lastCheckedAt: null,
            },
          ],
          customUrls: {
            pooyaFoodMenuUrl: null,
            pooyaFoodReserveUrl: null,
            pooyaAttendanceUrl: null,
          },
        });
      }

      if (method === "POST" && url.endsWith("/api/relay/results")) {
        postedBodies.push(rawBody);
        postedPayloads.push(JSON.parse(rawBody) as RelayResultPayload);
        return Response.json({
          ok: true,
          alertsSent: 0,
          alertsSkipped: 0,
          circuitOpened: false,
        });
      }

      return new Response("Not Found", { status: 404 });
    };

    let pooyaAuthed = false;
    let vuAuthed = false;

    const portalFetch: typeof fetch = async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const method = init?.method ?? "GET";
      portalVisitedUrls.push(`${method} ${url}`);

      if (url.startsWith("https://pooya.um.ac.ir/gateway/PuyaMainFrame2.php")) {
        if (!pooyaAuthed) {
          return new Response(
            `<form method="post" action="https://oauth.um.ac.ir/openapi-oauth/login">
              <input type="hidden" name="_csrf" value="csrf1" />
              <input type="text" name="username" />
              <input type="password" name="password" />
            </form>`,
            { status: 200, headers: { "Content-Type": "text/html" } },
          );
        }
        return new Response(pooyaMainHtml, {
          status: 200,
          headers: [
            ["Content-Type", "text/html"],
            ["Set-Cookie", `PHPSESSID=${pooyaCookieSecret}; Path=/; HttpOnly; Secure`],
          ],
        });
      }

      if (url === "https://oauth.um.ac.ir/openapi-oauth/login" && method === "POST") {
        const params = new URLSearchParams(init?.body ? String(init.body) : "");
        expect(params.get("username")).toBe(baseConfig.umUsername);
        expect(params.get("password")).toBe(baseConfig.umPassword);
        pooyaAuthed = true;
        return new Response("", {
          status: 302,
          headers: [
            ["Location", "https://pooya.um.ac.ir/gateway/PuyaMainFrame2.php?code=auth1"],
            ["Set-Cookie", `OAUTH_SSO=${oauthCookieSecret}; Domain=um.ac.ir; Path=/; HttpOnly; Secure`],
          ],
        });
      }

      if (url === "https://pooya.um.ac.ir/educ/stu_portal/GradeItems.php") {
        expect(getHeaderCaseInsensitive(init?.headers, "Cookie")).toContain(pooyaCookieSecret);
        return new Response(pooyaGradesHtml, {
          status: 200,
          headers: { "Content-Type": "text/html" },
        });
      }

      if (url === "https://vu.um.ac.ir/my/" || url === "https://vu.um.ac.ir/login/index.php") {
        if (!vuAuthed) {
          return new Response(
            `<a href="https://oauth.um.ac.ir/openapi-oauth/authorize?client=vu">ورود</a>`,
            { status: 200, headers: { "Content-Type": "text/html" } },
          );
        }
        return new Response(`<html><script>var M={"sesskey":"vu_sess_123"};</script></html>`, {
          status: 200,
          headers: [
            ["Content-Type", "text/html"],
            ["Set-Cookie", `MoodleSession=${vuCookieSecret}; Path=/; HttpOnly; Secure`],
          ],
        });
      }

      if (url.startsWith("https://oauth.um.ac.ir/openapi-oauth/authorize")) {
        expect(getHeaderCaseInsensitive(init?.headers, "Cookie")).toContain(oauthCookieSecret);
        vuAuthed = true;
        return new Response("", {
          status: 302,
          headers: [["Location", "https://vu.um.ac.ir/my/"]],
        });
      }

      if (url === "https://vu.um.ac.ir/course/view.php?id=42") {
        expect(getHeaderCaseInsensitive(init?.headers, "Cookie")).toContain(vuCookieSecret);
        return new Response(vuCourseHtml, {
          status: 200,
          headers: { "Content-Type": "text/html" },
        });
      }

      if (url === "https://vu.um.ac.ir/mod/assign/index.php?id=42") {
        expect(getHeaderCaseInsensitive(init?.headers, "Cookie")).toContain(vuCookieSecret);
        return new Response(vuAssignHtml, {
          status: 200,
          headers: { "Content-Type": "text/html" },
        });
      }

      return new Response("Not Found", { status: 404 });
    };

    const summary = await runRelayCycle(baseConfig, {
      workerFetch,
      portalFetch,
      nowMs: () => fixedNow,
    });

    expect(summary).toEqual({
      ok: true,
      jobsFetched: 2,
      jobsExecuted: 2,
      resultsPosted: 2,
      stoppedOnCircuitError: false,
    });

    expect(postedPayloads).toHaveLength(2);

    const gradesPayload = postedPayloads[0]!;
    expect(gradesPayload.error).toBeUndefined();
    expect(gradesPayload.jobKey).toBe("pooya:grades");
    expect(gradesPayload.module).toBe("pooya_grades");
    expect(gradesPayload.ok).toBe(true);
    expect(gradesPayload.cookies).toBeUndefined();
    const gradeItems = gradesPayload.data as PooyaGradeItem[];
    expect(Array.isArray(gradeItems)).toBe(true);
    expect(gradeItems).toHaveLength(4);
    expect(gradeItems[0]!.gradeValue).toBe("18.5");

    const vuPayload = postedPayloads[1]!;
    expect(vuPayload.jobKey).toBe("vu:course:42");
    expect(vuPayload.module).toBe("vu_course");
    expect(vuPayload.targetId).toBe("42");
    expect(vuPayload.ok).toBe(true);
    expect(vuPayload.cookies).toBeUndefined();
    const vuData = vuPayload.data as {
      courseId: string;
      courseTitle: string;
      activities: Array<{ cmid: string }>;
      actionEvents: unknown[];
      submissions: Array<{ cmid: string }>;
    };
    expect(vuData.courseId).toBe("42");
    expect(vuData.courseTitle).toBe("مبانی برنامه‌سازی");
    expect(vuData.activities.length).toBeGreaterThan(0);
    expect(vuData.submissions.length).toBe(3);
    expect(Array.isArray(vuData.actionEvents)).toBe(true);

    // Zero credentials or raw cookie values in any posted body
    for (const raw of postedBodies) {
      expect(raw).not.toContain(baseConfig.umPassword);
      expect(raw).not.toContain(baseConfig.umUsername);
      expect(raw).not.toContain(pooyaCookieSecret);
      expect(raw).not.toContain(vuCookieSecret);
      expect(raw).not.toContain(oauthCookieSecret);
      expect(raw).not.toContain('"cookies"');
    }

    // Sequential order: Pooya requests happen before VU requests
    const firstVuIdx = portalVisitedUrls.findIndex((entry) => entry.includes("vu.um.ac.ir"));
    const lastPooyaIdx = portalVisitedUrls.reduce(
      (acc, entry, idx) => (entry.includes("pooya.um.ac.ir") ? idx : acc),
      -1,
    );
    expect(lastPooyaIdx).toBeGreaterThan(-1);
    expect(firstVuIdx).toBeGreaterThan(lastPooyaIdx);
  });

  it("3. persists encrypted local cookie jar (no plaintext cookie) and reuses Pooya session on next cycle without re-logging in", async () => {
    const [pooyaMainHtml, pooyaGradesHtml] = await Promise.all([
      loadFixture("pooya-mainframe.html"),
      loadFixture("pooya-grades.html"),
    ]);
    const secretCookie = "POOYA_PERSISTED_SESSION_TOKEN_777";
    const fixedNow = 1_765_000_200_000;
    let oauthLoginPosts = 0;

    const workerFetch: typeof fetch = async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const method = init?.method ?? "GET";
      if (method === "GET" && url.endsWith("/api/relay/jobs")) {
        return Response.json({
          ok: true,
          serverTime: fixedNow,
          jobs: [{ jobKey: "pooya:grades", module: "pooya_grades", targetId: null, reason: "test" }],
          vuCourses: [],
          customUrls: { pooyaFoodMenuUrl: null, pooyaFoodReserveUrl: null, pooyaAttendanceUrl: null },
        });
      }
      return Response.json({ ok: true, alertsSent: 0, alertsSkipped: 0, circuitOpened: false });
    };

    const portalFetch: typeof fetch = async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const method = init?.method ?? "GET";
      const cookieHdr = getHeaderCaseInsensitive(init?.headers, "Cookie");

      if (url.startsWith("https://pooya.um.ac.ir/gateway/PuyaMainFrame2.php")) {
        if (cookieHdr.includes(secretCookie) || url.includes("code=ok")) {
          return new Response(pooyaMainHtml, {
            status: 200,
            headers: [
              ["Content-Type", "text/html"],
              ["Set-Cookie", `PHPSESSID=${secretCookie}; Path=/; HttpOnly; Secure`],
            ],
          });
        }
        return new Response(
          `<form method="post" action="https://oauth.um.ac.ir/openapi-oauth/login">
            <input type="text" name="username" />
            <input type="password" name="password" />
          </form>`,
          { status: 200, headers: { "Content-Type": "text/html" } },
        );
      }

      if (url === "https://oauth.um.ac.ir/openapi-oauth/login" && method === "POST") {
        oauthLoginPosts += 1;
        return new Response("", {
          status: 302,
          headers: [["Location", "https://pooya.um.ac.ir/gateway/PuyaMainFrame2.php?code=ok"]],
        });
      }

      if (url === "https://pooya.um.ac.ir/educ/stu_portal/GradeItems.php") {
        expect(cookieHdr).toContain(secretCookie);
        return new Response(pooyaGradesHtml, { status: 200, headers: { "Content-Type": "text/html" } });
      }

      return new Response("Not Found", { status: 404 });
    };

    // Cycle 1: logs in once and saves encrypted session file
    const c1 = await runRelayCycle(baseConfig, { workerFetch, portalFetch, nowMs: () => fixedNow });
    expect(c1.ok).toBe(true);
    expect(oauthLoginPosts).toBe(1);

    const rawFile = await readFile(sessionFile, "utf8");
    expect(rawFile).not.toContain(secretCookie);
    expect(rawFile).not.toContain("PHPSESSID");
    expect(rawFile).not.toContain(baseConfig.umPassword);

    // Cycle 2: reloads encrypted session file and reuses Pooya session without OAuth POST
    const c2 = await runRelayCycle(baseConfig, { workerFetch, portalFetch, nowMs: () => fixedNow + 60_000 });
    expect(c2.ok).toBe(true);
    expect(oauthLoginPosts).toBe(1);

    // Corrupt local cookie file gracefully falls back to empty jar
    await writeFile(sessionFile, "{corrupt-json", "utf8");
    const key = await deriveSessionKeyBase64(baseConfig.relayAuthSecret);
    const fallbackJar = await loadLocalCookieJar(sessionFile, key);
    expect(fallbackJar.size).toBe(0);

    // saveLocalCookieJar + loadLocalCookieJar roundtrip preserves cookies
    const freshJar = new CookieJar([
      { name: "SID", value: "abc", domain: "pooya.um.ac.ir", path: "/", secure: true },
    ]);
    await saveLocalCookieJar(sessionFile, freshJar, key);
    const loadedJar = await loadLocalCookieJar(sessionFile, key);
    expect(loadedJar.getCookieHeader("https://pooya.um.ac.ir/gateway/PuyaMainFrame2.php")).toBe("SID=abc");
  });

  it("4. on CAPTCHA during job 1 of 2, posts CAPTCHA failure, sets stoppedOnCircuitError=true, and makes 0 portal requests for job 2", async () => {
    const fixedNow = 1_765_000_300_000;
    const postedPayloads: RelayResultPayload[] = [];
    const portalUrls: string[] = [];

    const workerFetch: typeof fetch = async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const method = init?.method ?? "GET";
      if (method === "GET" && url.endsWith("/api/relay/jobs")) {
        return Response.json({
          ok: true,
          serverTime: fixedNow,
          jobs: [
            { jobKey: "pooya:grades", module: "pooya_grades", targetId: null, reason: "test" },
            { jobKey: "vu:course:99", module: "vu_course", targetId: "99", reason: "test" },
          ],
          vuCourses: [{ courseId: "99", url: "https://vu.um.ac.ir/course/view.php?id=99", title: "Test", isMuted: false, initialized: true, lastCheckedAt: null }],
          customUrls: { pooyaFoodMenuUrl: null, pooyaFoodReserveUrl: null, pooyaAttendanceUrl: null },
        });
      }
      const payload = JSON.parse(String(init?.body ?? "{}")) as RelayResultPayload;
      postedPayloads.push(payload);
      return Response.json({ ok: true, alertsSent: 1, alertsSkipped: 0, circuitOpened: true });
    };

    const portalFetch: typeof fetch = async (input) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      portalUrls.push(url);
      return new Response(
        `<form method="post" action="https://oauth.um.ac.ir/openapi-oauth/login">
          <img id="captcha-img" src="/openapi-oauth/captcha?t=1" />
          <input name="captcha" type="text" />
          <input type="text" name="username" />
          <input type="password" name="password" />
        </form>`,
        { status: 200, headers: { "Content-Type": "text/html" } },
      );
    };

    const summary = await runRelayCycle(baseConfig, {
      workerFetch,
      portalFetch,
      nowMs: () => fixedNow,
    });

    expect(summary).toEqual({
      ok: true,
      jobsFetched: 2,
      jobsExecuted: 1,
      resultsPosted: 1,
      stoppedOnCircuitError: true,
    });

    expect(postedPayloads).toHaveLength(1);
    expect(postedPayloads[0]!.ok).toBe(false);
    expect(postedPayloads[0]!.jobKey).toBe("pooya:grades");
    expect(postedPayloads[0]!.error).toMatch(/^CAPTCHA:/);
    expect(portalUrls.some((u) => u.includes("vu.um.ac.ir"))).toBe(false);
  });

  it("5. returns transientError cleanly without throwing when GET /api/relay/jobs fails or times out", async () => {
    const workerFetch: typeof fetch = async () => {
      throw new TypeError("fetch failed: ECONNREFUSED");
    };

    const summary = await runRelayCycle(baseConfig, {
      workerFetch,
      nowMs: () => 1_765_000_400_000,
    });

    expect(summary.ok).toBe(false);
    expect(summary.jobsFetched).toBe(0);
    expect(summary.jobsExecuted).toBe(0);
    expect(summary.resultsPosted).toBe(0);
    expect(summary.stoppedOnCircuitError).toBe(false);
    expect(summary.transientError).toMatch(/ECONNREFUSED|fetch failed/i);

    const serverErrorFetch: typeof fetch = async () => new Response("Bad Gateway", { status: 502 });
    const summary502 = await runRelayCycle(baseConfig, {
      workerFetch: serverErrorFetch,
      nowMs: () => 1_765_000_400_000,
    });
    expect(summary502.ok).toBe(false);
    expect(summary502.transientError).toMatch(/502/);
  });

  it("6. executes pooya_bundle (with custom URLs), vu_courses_sync, and vu_action_events with exact snapshot shapes", async () => {
    const [
      pooyaMainHtml,
      pooyaScheduleHtml,
      pooyaGradesHtml,
      pooyaFoodMenuHtml,
      pooyaFoodReserveHtml,
      pooyaAttendanceHtml,
      vuActionEventsJson,
    ] = await Promise.all([
      loadFixture("pooya-mainframe.html"),
      loadFixture("pooya-schedule.html"),
      loadFixture("pooya-grades.html"),
      loadFixture("pooya-food-menu.html"),
      loadFixture("pooya-food-reservations.html"),
      loadFixture("pooya-attendance.html"),
      loadFixture("vu-action-events.json"),
    ]);

    const fixedNow = 1_765_000_500_000;
    const key = await deriveSessionKeyBase64(baseConfig.relayAuthSecret);
    await saveLocalCookieJar(
      sessionFile,
      new CookieJar([
        { name: "PHPSESSID", value: "pooya_ok", domain: "pooya.um.ac.ir", path: "/", secure: true },
        { name: "MoodleSession", value: "vu_ok", domain: "vu.um.ac.ir", path: "/", secure: true },
      ]),
      key,
    );

    const postedPayloads: RelayResultPayload[] = [];
    const customMenuUrl = "https://pooya.um.ac.ir/food/CustomMenu.php";
    const customReserveUrl = "https://pooya.um.ac.ir/nutrition/ShowStudentReserves.php";
    const customAttendanceUrl = "https://pooya.um.ac.ir/educ/stu_portal/CustomAttendance.php";

    const workerFetch: typeof fetch = async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const method = init?.method ?? "GET";
      if (method === "GET" && url.endsWith("/api/relay/jobs")) {
        return Response.json({
          ok: true,
          serverTime: fixedNow,
          jobs: [
            {
              jobKey: "pooya:window:evening",
              module: "pooya_bundle",
              targetId: null,
              subTasks: ["term", "schedule", "grades", "food", "attendance"],
              reason: "coalesced_evening_window",
            },
            {
              jobKey: "vu:courses_sync",
              module: "vu_courses_sync",
              targetId: null,
              reason: "vu_courses_periodic_sync",
            },
            {
              jobKey: "vu:action_events",
              module: "vu_action_events",
              targetId: null,
              reason: "vu_action_events_due",
            },
          ],
          vuCourses: [],
          customUrls: {
            pooyaFoodMenuUrl: customMenuUrl,
            pooyaFoodReserveUrl: customReserveUrl,
            pooyaAttendanceUrl: customAttendanceUrl,
          },
        });
      }
      postedPayloads.push(JSON.parse(String(init?.body ?? "{}")) as RelayResultPayload);
      return Response.json({ ok: true, alertsSent: 0, alertsSkipped: 0, circuitOpened: false });
    };

    const portalFetch: typeof fetch = async (input) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url === "https://pooya.um.ac.ir/gateway/PuyaMainFrame2.php") {
        return new Response(pooyaMainHtml, { status: 200, headers: { "Content-Type": "text/html" } });
      }
      if (url === "https://pooya.um.ac.ir/educ/educfac/ShowStSchedule.php") {
        return new Response(pooyaScheduleHtml, { status: 200, headers: { "Content-Type": "text/html" } });
      }
      if (url === "https://pooya.um.ac.ir/educ/stu_portal/GradeItems.php") {
        return new Response(pooyaGradesHtml, { status: 200, headers: { "Content-Type": "text/html" } });
      }
      if (url === customMenuUrl) {
        return new Response(pooyaFoodMenuHtml, { status: 200, headers: { "Content-Type": "text/html" } });
      }
      if (url === customReserveUrl) {
        return new Response(pooyaFoodReserveHtml, { status: 200, headers: { "Content-Type": "text/html" } });
      }
      if (url === customAttendanceUrl) {
        return new Response(pooyaAttendanceHtml, { status: 200, headers: { "Content-Type": "text/html" } });
      }
      if (url === "https://vu.um.ac.ir/my/") {
        return new Response(`<html><script>var M={"sesskey":"sess_vu_1"};</script></html>`, {
          status: 200,
          headers: { "Content-Type": "text/html" },
        });
      }
      if (url.includes("core_course_get_enrolled_courses_by_timeline_classification")) {
        return Response.json([
          {
            error: false,
            data: {
              courses: [
                {
                  id: 456,
                  fullname: "مبانی برنامه‌سازی",
                  viewurl: "https://vu.um.ac.ir/course/view.php?id=456",
                },
              ],
            },
          },
        ]);
      }
      if (url.includes("core_calendar_get_action_events_by_timesort")) {
        return new Response(vuActionEventsJson, {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      return new Response("Not Found", { status: 404 });
    };

    const summary = await runRelayCycle(baseConfig, {
      workerFetch,
      portalFetch,
      nowMs: () => fixedNow,
    });

    expect(summary).toEqual({
      ok: true,
      jobsFetched: 3,
      jobsExecuted: 3,
      resultsPosted: 3,
      stoppedOnCircuitError: false,
    });
    expect(postedPayloads).toHaveLength(3);

    const bundle = postedPayloads[0]!.data as {
      term: { eduYear: string | null };
      schedule: { slots: unknown[] };
      grades: unknown[];
      food: { menu: unknown[]; reservations: unknown[] };
      attendance: unknown[];
    };
    expect(postedPayloads[0]!.ok).toBe(true);
    expect(bundle.term.eduYear).toBeTruthy();
    expect(bundle.schedule.slots.length).toBeGreaterThan(0);
    expect(bundle.grades).toHaveLength(4);
    expect(bundle.food.menu.length).toBeGreaterThan(0);
    expect(bundle.food.reservations.length).toBeGreaterThan(0);
    expect(bundle.attendance.length).toBeGreaterThan(0);

    expect(postedPayloads[1]!.ok).toBe(true);
    expect(Array.isArray(postedPayloads[1]!.data)).toBe(true);
    expect((postedPayloads[1]!.data as Array<{ courseId: string }>)[0]!.courseId).toBe("456");

    expect(postedPayloads[2]!.ok).toBe(true);
    expect(Array.isArray(postedPayloads[2]!.data)).toBe(true);
    expect((postedPayloads[2]!.data as Array<{ cmid: string }>).length).toBeGreaterThan(0);
  });

  it("7. spike-worker enforces X-Spike-Secret and returns DIRECT/PULL_RELAY verdicts in 1 shot", async () => {
    const spikeEnv = { SPIKE_SECRET: "spike-secret-123" };

    const unauthRes = await handleSpikeRequest(
      new Request("https://spike.example.workers.dev/probe", { method: "POST" }),
      spikeEnv,
    );
    expect(unauthRes.status).toBe(401);

    // Unauthenticated probe: both reachable -> DIRECT, at most 1 fetch each
    let pooyaHits = 0;
    let vuHits = 0;
    const okFetch: typeof fetch = async (input) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes("pooya.um.ac.ir")) {
        pooyaHits += 1;
        return new Response("<html><form><input name='username' /><input type='password' /></form></html>", {
          status: 200,
          headers: { "Content-Type": "text/html" },
        });
      }
      if (url.includes("vu.um.ac.ir")) {
        vuHits += 1;
        return new Response("<html><a href='https://oauth.um.ac.ir/openapi-oauth/authorize'>Login</a></html>", {
          status: 200,
          headers: { "Content-Type": "text/html" },
        });
      }
      return new Response("Not Found", { status: 404 });
    };

    const resOk = await handleSpikeRequest(
      new Request("https://spike.example.workers.dev/probe", {
        method: "POST",
        headers: { "X-Spike-Secret": "spike-secret-123" },
      }),
      spikeEnv,
      okFetch,
    );
    expect(resOk.status).toBe(200);
    const verdictOk = (await resOk.json()) as SpikeProbeVerdict;
    expect(verdictOk).toEqual({
      pooyaLoginPageStatus: 200,
      vuLoginPageStatus: 200,
      pooyaAuthOk: false,
      vuAuthOk: false,
      captchaTriggered: false,
      ipBlocked: false,
      recommendedMode: "DIRECT",
    });
    expect(pooyaHits).toBe(1);
    expect(vuHits).toBe(1);

    // Credentialed probe hitting 403 -> PULL_RELAY with zero retries
    let blockedHits = 0;
    const blockedFetch: typeof fetch = async () => {
      blockedHits += 1;
      return new Response("Forbidden", { status: 403 });
    };
    const resBlocked = await handleSpikeRequest(
      new Request("https://spike.example.workers.dev/probe", {
        method: "POST",
        headers: {
          "X-Spike-Secret": "spike-secret-123",
          "X-Test-User": "student1",
          "X-Test-Pass": "pass1",
        },
      }),
      spikeEnv,
      blockedFetch,
    );
    expect(resBlocked.status).toBe(200);
    const verdictBlocked = (await resBlocked.json()) as SpikeProbeVerdict;
    expect(verdictBlocked.ipBlocked).toBe(true);
    expect(verdictBlocked.recommendedMode).toBe("PULL_RELAY");
    expect(verdictBlocked.pooyaLoginPageStatus).toBe(403);
    expect(blockedHits).toBe(1);
  });

  it("8. manual pooya_schedule sync captures term parity from PuyaMainFrame2.php with zero extra HTTP calls, and sanitizes session key & multi-cookie leaks", async () => {
    const [pooyaMainHtml, pooyaScheduleHtml] = await Promise.all([
      loadFixture("pooya-mainframe.html"),
      loadFixture("pooya-schedule.html"),
    ]);
    const fixedNow = 1_765_000_600_000;
    const explicitKey = "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=";
    const cfgWithKey: RelayAgentConfig = {
      ...baseConfig,
      sessionEncKeyBase64: explicitKey,
    };

    await saveLocalCookieJar(
      sessionFile,
      new CookieJar([
        { name: "PHPSESSID", value: "pooya_sched_ok", domain: "pooya.um.ac.ir", path: "/", secure: true },
      ]),
      explicitKey,
    );

    const postedPayloads: RelayResultPayload[] = [];
    const portalUrls: string[] = [];

    const workerFetch: typeof fetch = async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const method = init?.method ?? "GET";
      if (method === "GET" && url.endsWith("/api/relay/jobs")) {
        return Response.json({
          ok: true,
          serverTime: fixedNow,
          jobs: [
            {
              jobKey: "manual:pooya_schedule",
              module: "pooya_schedule",
              targetId: null,
              reason: "manual_queued",
            },
          ],
          vuCourses: [],
          customUrls: { pooyaFoodMenuUrl: null, pooyaFoodReserveUrl: null, pooyaAttendanceUrl: null },
        });
      }
      postedPayloads.push(JSON.parse(String(init?.body ?? "{}")) as RelayResultPayload);
      return Response.json({ ok: true, alertsSent: 0, alertsSkipped: 0, circuitOpened: false });
    };

    const portalFetch: typeof fetch = async (input) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      portalUrls.push(url);
      if (url === "https://pooya.um.ac.ir/gateway/PuyaMainFrame2.php") {
        return new Response(pooyaMainHtml, { status: 200, headers: { "Content-Type": "text/html" } });
      }
      if (url === "https://pooya.um.ac.ir/educ/educfac/ShowStSchedule.php") {
        return new Response(pooyaScheduleHtml, { status: 200, headers: { "Content-Type": "text/html" } });
      }
      return new Response("Not Found", { status: 404 });
    };

    const summary = await runRelayCycle(cfgWithKey, {
      workerFetch,
      portalFetch,
      nowMs: () => fixedNow,
    });
    expect(summary.ok).toBe(true);
    expect(portalUrls).toEqual([
      "https://pooya.um.ac.ir/gateway/PuyaMainFrame2.php",
      "https://pooya.um.ac.ir/educ/educfac/ShowStSchedule.php",
    ]);
    expect(postedPayloads).toHaveLength(1);
    const schedData = postedPayloads[0]!.data as {
      term: { currentParity: string | null; eduYear: string | null } | null;
      slots: unknown[];
    };
    expect(schedData.term).not.toBeNull();
    expect(schedData.term?.currentParity).toBe("even");
    expect(schedData.slots.length).toBeGreaterThan(0);

    // Error leaking sessionEncKeyBase64 and multi-cookie header is scrubbed completely
    const leakyWorkerFetch: typeof fetch = async () => {
      throw new Error(
        `Relay failed with key=${explicitKey} Cookie: A=1; MoodleSession=SECRET; PHPSESSID=XYZ`,
      );
    };
    const errSummary = await runRelayCycle(cfgWithKey, {
      workerFetch: leakyWorkerFetch,
      nowMs: () => fixedNow,
    });
    expect(errSummary.ok).toBe(false);
    expect(errSummary.transientError).toBeDefined();
    expect(errSummary.transientError).not.toContain(explicitKey);
    expect(errSummary.transientError).not.toContain("MoodleSession");
    expect(errSummary.transientError).not.toContain("SECRET");
    expect(errSummary.transientError).not.toContain("PHPSESSID");
    expect(errSummary.transientError).not.toContain("XYZ");
  });
});
