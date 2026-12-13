import { loadAccount, provisionDevice, reconcileAccount } from "./account";
import type { AccountControl } from "../src/panel/shared";
import { realpathSync } from "node:fs";
import { chmod, mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { decryptJson, encryptJson, signRelayPayload } from "../src/lib/crypto";
import { sanitizeErrorMessage } from "../src/lib/text";
import { buildPooyaCustomReadOnlyRules } from "../src/portal/allowlist";
import { hasCaptcha, isOAuthOrLoginPage, UmAuthClient } from "../src/portal/auth";
import { CookieJar } from "../src/portal/cookie-jar";
import { isPortalError, PortalError } from "../src/portal/errors";
import { PortalHttpClient, type PortalResponse } from "../src/portal/http";
import { DEFAULT_POOYA_ATTENDANCE_URL, parsePooyaAttendance } from "../src/portal/pooya/attendance";
import {
  DEFAULT_POOYA_FOOD_MENU_URL,
  diningExpiry,
  DEFAULT_POOYA_FOOD_RESERVE_URL,
  parsePooyaFoodMenu,
  parsePooyaFoodReservations,
} from "../src/portal/pooya/food";
import { parsePooyaGrades, POOYA_GRADE_ITEMS_URL } from "../src/portal/pooya/grades";
import { parsePooyaSchedule, POOYA_SCHEDULE_URL } from "../src/portal/pooya/schedule";
import { parsePooyaTermInfo, POOYA_MAIN_FRAME_URL } from "../src/portal/pooya/term";
import {
  fetchVuActionEvents,
  fetchVuAssignIndex,
  fetchVuCoursePage,
  fetchVuCourses,
  type MoodleCalendarActionEvent,
} from "../src/portal/vu/client";
import {
  parseVuAssignIndex,
  parseVuCourseActivities,
  type VuAssignSubmissionRow,
} from "../src/portal/vu/parser";
import type { PlannedPortalJob } from "../src/scheduler/planner";
import type {
  AttendanceCourseRecord,
  FoodMenuDay,
  FoodReservationDay,
  PooyaGradeItem,
  PooyaScheduleSnapshot,
  PooyaTermInfo,
  RelayResultPayload,
  ScheduleSlot,
  StoredCookie,
  VuCourseSummary,
} from "../src/types/domain";

const DEFAULT_POLL_INTERVAL_MS = 60_000;
const DEFAULT_JOB_DELAY_MS = 1_500;
const WORKER_FETCH_TIMEOUT_MS = 20_000;
const CIRCUIT_STOP_CODES = new Set(["CAPTCHA", "AUTH_FAILED", "HTTP_BLOCKED", "FORBIDDEN_WRITE"]);

export interface RelayAgentConfig {
  workerBaseUrl: string;
  relayAuthSecret: string;
  umUsername: string;
  umPassword: string;
  pollIntervalMs: number;
  sessionFile: string;
  sessionEncKeyBase64?: string;
  delayMs?: number;
}

export interface RelayCycleSummary {
  ok: boolean;
  jobsFetched: number;
  jobsExecuted: number;
  resultsPosted: number;
  stoppedOnCircuitError: boolean;
  transientError?: string;
}

export interface RelayCycleDeps {
  workerFetch?: typeof fetch;
  portalFetch?: typeof fetch;
  nowMs?: () => number;
  sleep?: (ms: number) => Promise<void>;
}

interface RelayJobsResponse {
  ok?: boolean;
  serverTime?: number;
  control?: AccountControl;
  jobs?: PlannedPortalJob[];
  vuCourses?: VuCourseSummary[];
  customUrls?: {
    pooyaFoodMenuUrl?: string | null;
    pooyaFoodReserveUrl?: string | null;
    pooyaAttendanceUrl?: string | null;
  };
}

interface RelayPostResponse {
  ok?: boolean;
  alertsSent?: number;
  alertsSkipped?: number;
  circuitOpened?: boolean;
}

interface EncryptedSessionFile {
  v: number;
  iv: string;
  ciphertext: string;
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

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function sleepAbortable(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0 || signal?.aborted) {
    return Promise.resolve();
  }
  return new Promise((resolve) => {
    const onAbort = (): void => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

function logJson(level: "info" | "warn" | "error", event: string, meta?: Record<string, unknown>): void {
  const payload = JSON.stringify({
    level,
    event,
    ts: new Date().toISOString(),
    ...meta,
  });
  if (level === "error") {
    console.error(payload);
  } else if (level === "warn") {
    console.warn(payload);
  } else {
    console.log(payload);
  }
}

function sanitizeText(raw: string, secrets: Array<string | null | undefined>): string {
  return sanitizeErrorMessage(raw, secrets);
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

/**
 * Resolves the 32-byte AES-256-GCM key (base64) for local cookie jar encryption:
 * uses `explicitKey` if provided, otherwise derives SHA-256(`relayAuthSecret`).
 */
export async function deriveSessionKeyBase64(relayAuthSecret: string, explicitKey?: string): Promise<string> {
  if (explicitKey && explicitKey.trim().length > 0) {
    return explicitKey.trim();
  }
  if (!relayAuthSecret) {
    throw new Error("relayAuthSecret must not be empty when sessionEncKeyBase64 is omitted");
  }
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(relayAuthSecret));
  const bytes = new Uint8Array(digest);
  let binary = "";
  for (const b of bytes) {
    binary += String.fromCharCode(b);
  }
  return btoa(binary);
}

/**
 * Loads and decrypts the local `CookieJar` from disk, returning an empty jar
 * if the file does not exist or cannot be decrypted/parsed.
 */
export async function loadLocalCookieJar(
  sessionFile: string,
  keyBase64: string,
  accountVersion = "0",
): Promise<CookieJar> {
  try {
    const raw = await readFile(sessionFile, "utf8");
    const parsed = JSON.parse(raw) as Partial<EncryptedSessionFile>;
    if (!parsed || typeof parsed.iv !== "string" || typeof parsed.ciphertext !== "string") {
      return new CookieJar();
    }
    const data = await decryptJson<StoredCookie[] | { version: string; cookies: StoredCookie[] }>(
      parsed.ciphertext,
      parsed.iv,
      keyBase64,
    );
    // Pre-panel jars contain just the array and only belong to the .env account.
    if (Array.isArray(data)) return accountVersion === "0" ? CookieJar.deserialize(data) : new CookieJar();
    return data.version === accountVersion && Array.isArray(data.cookies)
      ? CookieJar.deserialize(data.cookies)
      : new CookieJar();
  } catch {
    return new CookieJar();
  }
}

/**
 * Encrypts and persists the local `CookieJar` to disk with `0o600` permissions.
 */
export async function saveLocalCookieJar(
  sessionFile: string,
  jar: CookieJar,
  keyBase64: string,
  accountVersion = "0",
): Promise<void> {
  const cookies = jar.serialize();
  const encrypted = await encryptJson(
    accountVersion === "0" ? cookies : { version: accountVersion, cookies },
    keyBase64,
  );
  const payload: EncryptedSessionFile = {
    v: 1,
    iv: encrypted.iv,
    ciphertext: encrypted.ciphertext,
  };
  await mkdir(path.dirname(sessionFile), { recursive: true });
  await writeFile(sessionFile, JSON.stringify(payload), { encoding: "utf8", mode: 0o600 });
  try {
    await chmod(sessionFile, 0o600);
  } catch {
    // Best effort on platforms that ignore POSIX chmod bits
  }
}

async function signedWorkerFetch(
  workerFetch: typeof fetch,
  config: RelayAgentConfig,
  method: "GET" | "POST",
  routePath: string,
  rawBody: string,
  nowMs: number,
  deviceId?: string,
): Promise<Response> {
  const baseUrl = config.workerBaseUrl.replace(/\/+$/, "");
  const targetUrl = `${baseUrl}${routePath}`;
  const timestamp = String(nowMs);
  const nonce = crypto.randomUUID();
  const signature = await signRelayPayload(config.relayAuthSecret, timestamp, nonce, rawBody);

  const headers = new Headers({
    "X-Relay-Timestamp": timestamp,
    "X-Relay-Nonce": nonce,
    "X-Relay-Signature": signature,
  });
  if (deviceId) headers.set("X-Relay-Device", deviceId);
  if (method === "POST") {
    headers.set("Content-Type", "application/json");
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), WORKER_FETCH_TIMEOUT_MS);
  try {
    return await workerFetch(targetUrl, {
      method,
      headers,
      body: method === "POST" ? rawBody : undefined,
      signal: controller.signal,
    });
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Executes a single Pull-Relay cycle:
 * 1) Fetches due portal jobs from Worker via signed GET `/api/relay/jobs`
 * 2) Runs each job sequentially against Pooya/VU using shared parsers & encrypted local cookies
 * 3) Pushes snapshots/failures back via signed POST `/api/relay/results` without credentials or cookies
 * 4) Stops remaining jobs immediately on CAPTCHA / AUTH_FAILED / HTTP_BLOCKED / FORBIDDEN_WRITE or `circuitOpened`
 */
export async function runRelayCycle(
  config: RelayAgentConfig,
  deps?: RelayCycleDeps,
): Promise<RelayCycleSummary> {
  const workerFetch = deps?.workerFetch ?? fetch;
  const nowMs = deps?.nowMs ?? (() => Date.now());
  const sleepFn = deps?.sleep ?? defaultSleep;
  const secretsToRedact: Array<string | null | undefined> = [
    config.umPassword,
    config.umUsername,
    config.relayAuthSecret,
    config.sessionEncKeyBase64,
  ];

  const keyBase64 = await deriveSessionKeyBase64(config.relayAuthSecret, config.sessionEncKeyBase64);
  secretsToRedact.push(keyBase64);
  const file = config.sessionFile + ".account.enc.json";
  const device = await loadAccount(file, keyBase64);
  let credentials = { username: config.umUsername, password: config.umPassword };
  let jobsPayload: RelayJobsResponse;
  try {
    const res = await signedWorkerFetch(
      workerFetch,
      config,
      "GET",
      "/api/relay/jobs",
      "",
      nowMs(),
      device?.fingerprint,
    );
    if (!res.ok) {
      const transientError = `Worker GET /api/relay/jobs returned HTTP ${res.status}`;
      logJson("warn", "relay_jobs_http_error", { status: res.status });
      return {
        ok: false,
        jobsFetched: 0,
        jobsExecuted: 0,
        resultsPosted: 0,
        stoppedOnCircuitError: false,
        transientError,
      };
    }
    jobsPayload = (await res.json()) as RelayJobsResponse;
    if (!jobsPayload || jobsPayload.ok !== true || !Array.isArray(jobsPayload.jobs)) {
      const transientError = "Worker GET /api/relay/jobs returned invalid JSON payload";
      logJson("warn", "relay_jobs_invalid_payload");
      return {
        ok: false,
        jobsFetched: 0,
        jobsExecuted: 0,
        resultsPosted: 0,
        stoppedOnCircuitError: false,
        transientError,
      };
    }
  } catch (err) {
    const rawMsg = err instanceof Error ? err.message : String(err);
    const transientError = sanitizeText(rawMsg, secretsToRedact);
    logJson("warn", "relay_jobs_fetch_failed", { error: transientError });
    return {
      ok: false,
      jobsFetched: 0,
      jobsExecuted: 0,
      resultsPosted: 0,
      stoppedOnCircuitError: false,
      transientError,
    };
  }

  const control = jobsPayload.control;
  if (control) {
    const resolved = await reconcileAccount(
      file,
      keyBase64,
      device,
      control,
      credentials,
      async (data) => {
        const ack = await signedWorkerFetch(
          workerFetch,
          config,
          "POST",
          "/api/relay/account",
          JSON.stringify(data),
          nowMs(),
        );
        if (!ack.ok) throw new Error("Device status not accepted");
      },
      deps?.portalFetch,
    ).catch(() => {
      logJson("warn", "device_update_pending");
      return null;
    });
    if (resolved) {
      credentials = resolved;
      secretsToRedact.push(credentials.password, credentials.username);
    } else jobsPayload.jobs = [];
  } else if (device?.active) jobsPayload.jobs = [];
  const jobs = jobsPayload.jobs;
  if (jobs.length === 0) {
    return {
      ok: true,
      jobsFetched: 0,
      jobsExecuted: 0,
      resultsPosted: 0,
      stoppedOnCircuitError: false,
    };
  }

  const jar = await loadLocalCookieJar(config.sessionFile, keyBase64, control?.version);
  const customUrls = jobsPayload.customUrls ?? {};
  const extraReadOnlyRules = buildPooyaCustomReadOnlyRules({
    pooyaFoodMenuUrl: customUrls.pooyaFoodMenuUrl,
    pooyaFoodReserveUrl: customUrls.pooyaFoodReserveUrl,
    pooyaAttendanceUrl: customUrls.pooyaAttendanceUrl,
  });

  const http = new PortalHttpClient(jar, {
    fetchImpl: deps?.portalFetch,
    extraReadOnlyRules,
  });
  const auth = new UmAuthClient(http, credentials.username && credentials.password ? credentials : null);

  const delayMs = config.delayMs ?? (deps?.portalFetch ? 0 : DEFAULT_JOB_DELAY_MS);
  const vuCoursesMap = new Map<string, VuCourseSummary>();
  for (const course of jobsPayload.vuCourses ?? []) {
    vuCoursesMap.set(course.courseId, course);
  }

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

  const fetchPooyaTerm = async (mainPage: PortalResponse, ts: number): Promise<PooyaTermInfo> => {
    let termPage = mainPage;
    if (!mainPage.url.includes("PuyaMainFrame2.php")) {
      termPage = await http.get(POOYA_MAIN_FRAME_URL);
      assertAuthenticatedPooyaResponse(termPage, "fetching Pooya main frame");
    }
    return parsePooyaTermInfo(termPage.text, ts);
  };

  const fetchFoodData = async (ts: number): Promise<NonNullable<PooyaBundleData["food"]>> => {
    const menuUrl = customUrls.pooyaFoodMenuUrl ?? DEFAULT_POOYA_FOOD_MENU_URL;
    const reserveUrl = customUrls.pooyaFoodReserveUrl ?? DEFAULT_POOYA_FOOD_RESERVE_URL;
    const menuRes = await http.get(menuUrl, POOYA_MAIN_FRAME_URL);
    assertAuthenticatedPooyaResponse(menuRes, "fetching Pooya food menu");
    const menuExpiry = diningExpiry(menuRes.text);
    if (menuExpiry) return { expiredOn: menuExpiry };
    const reserveRes = await http.get(reserveUrl, menuUrl);
    assertAuthenticatedPooyaResponse(reserveRes, "fetching Pooya food reservations");
    const reserveExpiry = diningExpiry(reserveRes.text);
    if (reserveExpiry) return { expiredOn: reserveExpiry };
    return {
      menu: parsePooyaFoodMenu(menuRes.text, ts),
      reservations: parsePooyaFoodReservations(reserveRes.text, ts),
    };
  };

  const fetchGradesData = async (ts: number): Promise<PooyaGradeItem[]> => {
    const res = await http.get(POOYA_GRADE_ITEMS_URL, POOYA_MAIN_FRAME_URL);
    assertAuthenticatedPooyaResponse(res, "fetching Pooya grades");
    return parsePooyaGrades(res.text, ts);
  };

  const fetchAttendanceData = async (ts: number): Promise<AttendanceCourseRecord[]> => {
    const attUrl = customUrls.pooyaAttendanceUrl ?? DEFAULT_POOYA_ATTENDANCE_URL;
    const res = await http.get(attUrl, POOYA_MAIN_FRAME_URL);
    assertAuthenticatedPooyaResponse(res, "fetching Pooya attendance");
    return parsePooyaAttendance(res.text, ts);
  };

  const fetchScheduleData = async (ts: number): Promise<PooyaScheduleSnapshot> => {
    const res = await http.get(POOYA_SCHEDULE_URL, POOYA_MAIN_FRAME_URL);
    assertAuthenticatedPooyaResponse(res, "fetching Pooya schedule");
    return parsePooyaSchedule(res.text, ts);
  };

  const executeRelayJob = async (job: PlannedPortalJob, ts: number): Promise<unknown> => {
    const moduleName = job.module as string;
    switch (moduleName) {
      case "pooya_bundle": {
        const mainPage = await ensurePooya();
        const subTasks = job.subTasks ?? ["term", "grades"];
        const bundle: PooyaBundleData = {};

        if (subTasks.includes("term")) {
          bundle.term = await fetchPooyaTerm(mainPage, ts);
        }
        if (subTasks.includes("schedule")) {
          bundle.schedule = await fetchScheduleData(ts);
        }
        if (subTasks.includes("grades")) {
          bundle.grades = await fetchGradesData(ts);
        }
        if (subTasks.includes("food")) {
          bundle.food = await fetchFoodData(ts);
        }
        if (subTasks.includes("attendance")) {
          bundle.attendance = await fetchAttendanceData(ts);
        }
        return bundle;
      }
      case "pooya_term": {
        const mainPage = await ensurePooya();
        return fetchPooyaTerm(mainPage, ts);
      }
      case "pooya_food": {
        await ensurePooya();
        return fetchFoodData(ts);
      }
      case "pooya_grades": {
        await ensurePooya();
        return fetchGradesData(ts);
      }
      case "pooya_attendance": {
        await ensurePooya();
        return fetchAttendanceData(ts);
      }
      case "pooya_schedule": {
        const mainPage = await ensurePooya();
        const snapshot = await fetchScheduleData(ts);
        if (mainPage.url.includes("PuyaMainFrame2.php")) {
          try {
            snapshot.term = parsePooyaTermInfo(mainPage.text, ts);
          } catch {
            // Best-effort parity capture from already-fetched main frame
          }
        }
        return snapshot;
      }
      case "vu_courses":
      case "vu_courses_sync": {
        const vu = await ensureVu();
        const courses = await fetchVuCourses(http, vu.sesskey, vu.dashboardHtml, ts);
        for (const c of courses) {
          const prev = vuCoursesMap.get(c.courseId);
          vuCoursesMap.set(c.courseId, prev ? { ...prev, url: c.url, title: c.title } : c);
        }
        return courses;
      }
      case "vu_action_events": {
        const vu = await ensureVu();
        const events = await fetchVuActionEvents(http, vu.sesskey, Math.floor(ts / 1000));
        tickActionEvents = events;
        return events;
      }
      case "vu_course": {
        const vu = await ensureVu();
        const courseId = job.targetId;
        if (!courseId) {
          throw new PortalError("PARSE_MISMATCH", "vu_course job missing targetId");
        }
        const course = vuCoursesMap.get(courseId);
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
        };
      }
      default:
        throw new PortalError("PARSE_MISMATCH", `Unknown portal job module: ${job.module}`);
    }
  };

  let jobsExecuted = 0;
  let resultsPosted = 0;
  let stoppedOnCircuitError = false;
  let transientError: string | undefined;

  try {
    for (let i = 0; i < jobs.length; i++) {
      const job = jobs[i]!;
      if (i > 0 && delayMs > 0) {
        await sleepFn(delayMs);
      }

      const jobTs = nowMs();
      let payload: RelayResultPayload;
      let isCircuitCode = false;

      try {
        const data = await executeRelayJob(job, jobTs);
        payload = {
          jobKey: job.jobKey,
          module: job.module,
          targetId: job.targetId ?? null,
          ok: true,
          fetchedAt: jobTs,
          data,
        };
      } catch (err) {
        const errorMessage = isPortalError(err)
          ? sanitizeText(`${err.code}: ${err.message}`, secretsToRedact)
          : sanitizeText(err instanceof Error ? err.message : String(err), secretsToRedact);

        isCircuitCode = isPortalError(err) && CIRCUIT_STOP_CODES.has(err.code);
        const sessionExpired = isPortalError(err) && err.code === "AUTH_FAILED";

        payload = {
          jobKey: job.jobKey,
          module: job.module,
          targetId: job.targetId ?? null,
          ok: false,
          fetchedAt: jobTs,
          error: errorMessage,
          ...(sessionExpired ? { sessionExpired: true } : {}),
        };
      }

      jobsExecuted += 1;

      if (control && control.version !== "0") {
        payload.accountVersion = control.version;
        payload.deviceId = device?.fingerprint;
      }
      const rawBody = JSON.stringify(payload);
      try {
        const postRes = await signedWorkerFetch(
          workerFetch,
          config,
          "POST",
          "/api/relay/results",
          rawBody,
          nowMs(),
        );
        if (!postRes.ok) {
          transientError = `Worker POST /api/relay/results returned HTTP ${postRes.status}`;
          logJson("warn", "relay_results_http_error", {
            jobKey: job.jobKey,
            status: postRes.status,
          });
          if (isCircuitCode) {
            stoppedOnCircuitError = true;
          }
          break;
        }

        const postJson = (await postRes.json()) as RelayPostResponse;
        resultsPosted += 1;

        if (isCircuitCode || postJson?.circuitOpened === true) {
          stoppedOnCircuitError = true;
          logJson("error", "relay_stopped_on_circuit_error", {
            jobKey: job.jobKey,
            module: job.module,
            circuitOpened: Boolean(postJson?.circuitOpened),
          });
          break;
        }
      } catch (err) {
        const rawMsg = err instanceof Error ? err.message : String(err);
        transientError = sanitizeText(rawMsg, secretsToRedact);
        logJson("warn", "relay_results_post_failed", {
          jobKey: job.jobKey,
          error: transientError,
        });
        if (isCircuitCode) {
          stoppedOnCircuitError = true;
        }
        break;
      }
    }
  } finally {
    try {
      await saveLocalCookieJar(config.sessionFile, jar, keyBase64, control?.version);
    } catch (err) {
      const rawMsg = err instanceof Error ? err.message : String(err);
      logJson("warn", "relay_cookie_save_failed", {
        error: sanitizeText(rawMsg, secretsToRedact),
      });
    }
  }

  return {
    ok: transientError === undefined,
    jobsFetched: jobs.length,
    jobsExecuted,
    resultsPosted,
    stoppedOnCircuitError,
    ...(transientError !== undefined ? { transientError } : {}),
  };
}

/**
 * Runs the Pull-Relay polling loop until `signal` is aborted.
 */
export async function startRelayLoop(config: RelayAgentConfig, signal?: AbortSignal): Promise<void> {
  logJson("info", "relay_loop_started", {
    pollIntervalMs: config.pollIntervalMs,
    workerBaseUrl: config.workerBaseUrl,
  });

  while (!signal?.aborted) {
    const summary = await runRelayCycle(config);
    logJson(summary.ok ? "info" : "warn", "relay_cycle_completed", {
      ok: summary.ok,
      jobsFetched: summary.jobsFetched,
      jobsExecuted: summary.jobsExecuted,
      resultsPosted: summary.resultsPosted,
      stoppedOnCircuitError: summary.stoppedOnCircuitError,
      ...(summary.transientError ? { transientError: summary.transientError } : {}),
    });

    if (signal?.aborted) break;
    await sleepAbortable(config.pollIntervalMs, signal);
  }

  logJson("info", "relay_loop_stopped");
}

async function loadDotEnvIfPresent(envPath: string): Promise<void> {
  try {
    const content = await readFile(envPath, "utf8");
    for (const rawLine of content.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line || line.startsWith("#")) continue;
      const eqIdx = line.indexOf("=");
      if (eqIdx <= 0) continue;
      const key = line.slice(0, eqIdx).trim();
      let val = line.slice(eqIdx + 1).trim();
      if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
        val = val.slice(1, -1);
      }
      if (process.env[key] === undefined) {
        process.env[key] = val;
      }
    }
  } catch {
    // Optional .env file
  }
}

function requireEnv(name: string): string {
  const val = process.env[name]?.trim();
  if (!val) {
    throw new Error(`Missing required environment variable: ${name}`);
  }
  return val;
}

function isDirectCliRun(): boolean {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    const resolvedUrl = pathToFileURL(realpathSync(entry)).href;
    if (process.platform === "win32") {
      return resolvedUrl.toLowerCase() === import.meta.url.toLowerCase();
    }
    return resolvedUrl === import.meta.url;
  } catch {
    return false;
  }
}

async function runCli(): Promise<void> {
  await loadDotEnvIfPresent(path.resolve(process.cwd(), "relay/.env"));
  await loadDotEnvIfPresent(path.resolve(process.cwd(), ".env"));

  const rawPoll = Number(process.env.RELAY_POLL_INTERVAL_MS ?? DEFAULT_POLL_INTERVAL_MS);
  const pollIntervalMs = Number.isFinite(rawPoll) && rawPoll >= 5_000 ? rawPoll : DEFAULT_POLL_INTERVAL_MS;

  const config: RelayAgentConfig = {
    workerBaseUrl: requireEnv("WORKER_BASE_URL"),
    relayAuthSecret: requireEnv("RELAY_AUTH_SECRET"),
    umUsername: requireEnv("UM_USERNAME"),
    umPassword: requireEnv("UM_PASSWORD"),
    pollIntervalMs,
    sessionFile: path.resolve(
      process.cwd(),
      process.env.RELAY_SESSION_FILE?.trim() || "relay/session.enc.json",
    ),
    sessionEncKeyBase64: process.env.RELAY_SESSION_ENC_KEY?.trim() || undefined,
  };

  if (process.argv.includes("--pair")) {
    const key = await deriveSessionKeyBase64(config.relayAuthSecret, config.sessionEncKeyBase64);
    const account = await provisionDevice(config.sessionFile + ".account.enc.json", key);
    const response = await signedWorkerFetch(
      fetch,
      config,
      "POST",
      "/api/relay/account",
      JSON.stringify({ action: "register", publicKey: account.publicKey }),
      Date.now(),
    );
    if (!response.ok) throw new Error("Panel registration failed");
    const registered = (await response.json()) as { paired?: boolean };
    if (registered.paired) console.log("این دستگاه قبلاً متصل شده.");
    else console.log("کد اتصال دستگاه برای ۱۰ دقیقه:", account.fingerprint.slice(0, 12));
    return;
  }
  const controller = new AbortController();
  const shutdown = (): void => {
    controller.abort();
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);

  await startRelayLoop(config, controller.signal);
}

if (isDirectCliRun()) {
  runCli().catch((err) => {
    const rawMessage = err instanceof Error ? err.message : String(err);
    const message = sanitizeErrorMessage(rawMessage, [
      process.env.UM_PASSWORD,
      process.env.UM_USERNAME,
      process.env.RELAY_AUTH_SECRET,
      process.env.RELAY_SESSION_ENC_KEY,
    ]);
    logJson("error", "relay_cli_fatal", { error: message });
    process.exitCode = 1;
  });
}