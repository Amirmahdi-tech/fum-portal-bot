import { timingSafeEqualStr } from "../src/lib/crypto";
import {
  hasCaptcha,
  POOYA_MAIN_FRAME_URL,
  UmAuthClient,
  VU_DASHBOARD_URL,
} from "../src/portal/auth";
import { CookieJar } from "../src/portal/cookie-jar";
import { isPortalError } from "../src/portal/errors";
import { PortalHttpClient } from "../src/portal/http";

export interface SpikeEnv {
  SPIKE_SECRET?: string;
}

export interface SpikeProbeVerdict {
  pooyaLoginPageStatus: number | null;
  vuLoginPageStatus: number | null;
  pooyaAuthOk: boolean;
  vuAuthOk: boolean;
  captchaTriggered: boolean;
  ipBlocked: boolean;
  recommendedMode: "DIRECT" | "PULL_RELAY";
}

function isReachableHttpStatus(status: number | null): boolean {
  return status !== null && status >= 200 && status < 400;
}

/**
 * Handles an isolated 1-shot Cloudflare reachability probe against Pooya and VU.
 * Never logs or persists credentials and performs zero retries.
 */
export async function handleSpikeRequest(
  request: Request,
  env: SpikeEnv,
  fetchImpl: typeof fetch = fetch,
): Promise<Response> {
  const url = new URL(request.url);
  if (url.pathname !== "/probe") {
    return Response.json({ error: "Not found" }, { status: 404 });
  }
  if (request.method !== "POST") {
    return Response.json({ error: "Method not allowed" }, { status: 405 });
  }

  const expectedSecret = env.SPIKE_SECRET ?? "";
  const providedSecret = request.headers.get("X-Spike-Secret") ?? "";
  if (
    !expectedSecret.trim() ||
    !providedSecret ||
    !(await timingSafeEqualStr(providedSecret, expectedSecret))
  ) {
    return Response.json({ error: "Unauthorized" }, { status: 401 });
  }

  const testUser = request.headers.get("X-Test-User")?.trim() ?? "";
  const testPass = request.headers.get("X-Test-Pass") ?? "";
  const hasCredentials = testUser.length > 0 && testPass.length > 0;

  let pooyaLoginPageStatus: number | null = null;
  let vuLoginPageStatus: number | null = null;
  let pooyaAuthOk = false;
  let vuAuthOk = false;
  let captchaTriggered = false;
  let ipBlocked = false;

  const instrumentedFetch: typeof fetch = async (input, init) => {
    const reqUrl =
      typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const response = await fetchImpl(input, init);
    try {
      const host = new URL(reqUrl).hostname.toLowerCase();
      if (host === "pooya.um.ac.ir" && pooyaLoginPageStatus === null) {
        pooyaLoginPageStatus = response.status;
      } else if (host === "vu.um.ac.ir" && vuLoginPageStatus === null) {
        vuLoginPageStatus = response.status;
      }
    } catch {
      // Ignore malformed URLs
    }
    return response;
  };

  const jar = new CookieJar();
  const http = new PortalHttpClient(jar, {
    fetchImpl: instrumentedFetch,
    timeoutMs: 15_000,
  });

  if (!hasCredentials) {
    try {
      const pooyaRes = await http.get(POOYA_MAIN_FRAME_URL);
      pooyaLoginPageStatus = pooyaLoginPageStatus ?? pooyaRes.status;
      if (hasCaptcha(pooyaRes.text)) {
        captchaTriggered = true;
      }
    } catch (err) {
      if (isPortalError(err)) {
        if (err.code === "CAPTCHA") captchaTriggered = true;
        if (err.code === "HTTP_BLOCKED") ipBlocked = true;
        if (err.statusCode !== undefined && pooyaLoginPageStatus === null) {
          pooyaLoginPageStatus = err.statusCode;
        }
      }
    }

    try {
      const vuRes = await http.get(VU_DASHBOARD_URL);
      vuLoginPageStatus = vuLoginPageStatus ?? vuRes.status;
      if (hasCaptcha(vuRes.text)) {
        captchaTriggered = true;
      }
    } catch (err) {
      if (isPortalError(err)) {
        if (err.code === "CAPTCHA") captchaTriggered = true;
        if (err.code === "HTTP_BLOCKED") ipBlocked = true;
        if (err.statusCode !== undefined && vuLoginPageStatus === null) {
          vuLoginPageStatus = err.statusCode;
        }
      }
    }
  } else {
    const auth = new UmAuthClient(http, { username: testUser, password: testPass });

    try {
      const pooyaRes = await auth.ensurePooyaSession();
      pooyaLoginPageStatus = pooyaLoginPageStatus ?? pooyaRes.page.status;
      if (hasCaptcha(pooyaRes.page.text)) {
        captchaTriggered = true;
      } else {
        pooyaAuthOk = true;
      }
    } catch (err) {
      if (isPortalError(err)) {
        if (err.code === "CAPTCHA") captchaTriggered = true;
        if (err.code === "HTTP_BLOCKED") ipBlocked = true;
        if (err.statusCode !== undefined && pooyaLoginPageStatus === null) {
          pooyaLoginPageStatus = err.statusCode;
        }
      }
    }

    if (pooyaAuthOk && !captchaTriggered && !ipBlocked) {
      try {
        const vuRes = await auth.ensureVuSession();
        vuLoginPageStatus = vuLoginPageStatus ?? vuRes.page.status;
        if (hasCaptcha(vuRes.page.text)) {
          captchaTriggered = true;
        } else {
          vuAuthOk = true;
        }
      } catch (err) {
        if (isPortalError(err)) {
          if (err.code === "CAPTCHA") captchaTriggered = true;
          if (err.code === "HTTP_BLOCKED") ipBlocked = true;
          if (err.statusCode !== undefined && vuLoginPageStatus === null) {
            vuLoginPageStatus = err.statusCode;
          }
        }
      }
    } else if (vuLoginPageStatus === null && !captchaTriggered && !ipBlocked) {
      // Single unauthenticated VU reachability probe without submitting credentials again
      try {
        const vuRes = await http.get(VU_DASHBOARD_URL);
        vuLoginPageStatus = vuLoginPageStatus ?? vuRes.status;
        if (hasCaptcha(vuRes.text)) {
          captchaTriggered = true;
        }
      } catch (err) {
        if (isPortalError(err)) {
          if (err.code === "CAPTCHA") captchaTriggered = true;
          if (err.code === "HTTP_BLOCKED") ipBlocked = true;
          if (err.statusCode !== undefined && vuLoginPageStatus === null) {
            vuLoginPageStatus = err.statusCode;
          }
        }
      }
    }
  }

  const recommendedMode: "DIRECT" | "PULL_RELAY" = hasCredentials
    ? pooyaAuthOk && vuAuthOk && !captchaTriggered && !ipBlocked
      ? "DIRECT"
      : "PULL_RELAY"
    : !captchaTriggered &&
        !ipBlocked &&
        isReachableHttpStatus(pooyaLoginPageStatus) &&
        isReachableHttpStatus(vuLoginPageStatus)
      ? "DIRECT"
      : "PULL_RELAY";

  const verdict: SpikeProbeVerdict = {
    pooyaLoginPageStatus,
    vuLoginPageStatus,
    pooyaAuthOk,
    vuAuthOk,
    captchaTriggered,
    ipBlocked,
    recommendedMode,
  };

  return Response.json(verdict);
}

export default {
  async fetch(request: Request, env: SpikeEnv): Promise<Response> {
    return handleSpikeRequest(request, env);
  },
};
