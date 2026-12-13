import { PortalError } from "./errors";

export const ALLOWED_VU_AJAX_METHODS = new Set<string>([
  "core_course_get_enrolled_courses_by_timeline_classification",
  "core_calendar_get_action_events_by_timesort",
]);

export const ALLOWED_HOSTS = new Set<string>([
  "oauth.um.ac.ir",
  "pooya.um.ac.ir",
  "vu.um.ac.ir",
]);

export interface ExtraReadOnlyRule {
  host: string;
  method: "GET" | "POST";
  pathPrefix: string;
}

export interface ReadOnlyCheckOptions {
  isAutoPostForm?: boolean;
}

const MUTATING_PATH_REGEX = /reserve|cancel|delete|submit|save|buy|pay|logout/i;

const GET_EXACT_PATHS: Readonly<Record<string, readonly string[]>> = {
  "pooya.um.ac.ir": [
    "/",
    "/educ/educfac/ShowStSchedule.php",
    "/educ/stu_portal/GradeItems.php",
    "/nutrition/ShowStudentReserves.php",
  ],
  "vu.um.ac.ir": [
    "/",
    "/my",
    "/admin/oauth2callback.php",
    "/course/view.php",
    "/mod/assign/index.php",
    "/mod/assign/view.php",
    "/mod/quiz/index.php",
    "/mod/quiz/view.php",
    "/mod/resource/view.php",
    "/mod/folder/view.php",
    "/mod/url/view.php",
    "/mod/page/view.php",
  ],
};

const GET_PREFIX_PATHS: Readonly<Record<string, readonly string[]>> = {
  "oauth.um.ac.ir": ["/openapi-oauth/"],
  "pooya.um.ac.ir": ["/gateway/", "/nutrition/", "/food/", "/educ/stu_portal/"],
  "vu.um.ac.ir": ["/login/", "/auth/oauth2/", "/my/"],
};

function safeDecodeURIComponent(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

function hasMutatingKeyword(value: string): boolean {
  let current = value;
  for (let i = 0; i < 3; i++) {
    if (MUTATING_PATH_REGEX.test(current)) {
      return true;
    }
    const decoded = safeDecodeURIComponent(current);
    if (decoded === current) {
      break;
    }
    current = decoded;
  }
  return false;
}

function matchesExtraRule(
  host: string,
  method: string,
  pathname: string,
  extraRules?: ExtraReadOnlyRule[],
): boolean {
  if (!extraRules || extraRules.length === 0) return false;
  for (const rule of extraRules) {
    if (
      rule.host.toLowerCase() === host &&
      rule.method === method &&
      pathname.startsWith(rule.pathPrefix)
    ) {
      return true;
    }
  }
  return false;
}

function isAllowedGetPath(host: string, pathname: string): boolean {
  const exactList = GET_EXACT_PATHS[host];
  if (exactList && exactList.includes(pathname)) {
    return true;
  }
  const prefixList = GET_PREFIX_PATHS[host];
  if (prefixList) {
    for (const prefix of prefixList) {
      if (pathname.startsWith(prefix)) {
        return true;
      }
    }
  }
  return false;
}

function isAllowedAutoPostPath(host: string, pathname: string): boolean {
  if (host === "oauth.um.ac.ir") {
    return pathname.startsWith("/openapi-oauth/");
  }
  if (host === "pooya.um.ac.ir") {
    return pathname.startsWith("/gateway/");
  }
  if (host === "vu.um.ac.ir") {
    return pathname === "/admin/oauth2callback.php" || pathname.startsWith("/auth/oauth2/");
  }
  return false;
}

function assertAllowedVuAjaxPost(parsed: URL, body?: string | null): void {
  const infoParams = parsed.searchParams.getAll("info");
  if (infoParams.length > 0) {
    const infoMethods = infoParams
      .flatMap((raw) => raw.split(","))
      .map((s) => s.trim())
      .filter((s) => s.length > 0);
    if (
      infoMethods.length === 0 ||
      infoMethods.some((name) => !ALLOWED_VU_AJAX_METHODS.has(name))
    ) {
      throw new PortalError(
        "FORBIDDEN_WRITE",
        `Blocked non-allowlisted Moodle AJAX info parameter on ${parsed.pathname}`,
        { url: parsed.toString() },
      );
    }
  }

  if (!body || !body.trim()) {
    throw new PortalError(
      "FORBIDDEN_WRITE",
      "Blocked Moodle AJAX POST with empty body",
      { url: parsed.toString() },
    );
  }

  let parsedBody: unknown;
  try {
    parsedBody = JSON.parse(body);
  } catch {
    throw new PortalError(
      "FORBIDDEN_WRITE",
      "Blocked Moodle AJAX POST with malformed JSON body",
      { url: parsed.toString() },
    );
  }

  if (!Array.isArray(parsedBody) || parsedBody.length === 0) {
    throw new PortalError(
      "FORBIDDEN_WRITE",
      "Blocked Moodle AJAX POST: body must be a non-empty JSON array",
      { url: parsed.toString() },
    );
  }

  for (const call of parsedBody) {
    if (
      typeof call !== "object" ||
      call === null ||
      Array.isArray(call) ||
      typeof (call as Record<string, unknown>).methodname !== "string"
    ) {
      throw new PortalError(
        "FORBIDDEN_WRITE",
        "Blocked Moodle AJAX POST: invalid RPC item structure",
        { url: parsed.toString() },
      );
    }
    const methodname = (call as Record<string, unknown>).methodname as string;
    if (!ALLOWED_VU_AJAX_METHODS.has(methodname)) {
      throw new PortalError(
        "FORBIDDEN_WRITE",
        `Blocked non-allowlisted Moodle AJAX method: ${methodname}`,
        { url: parsed.toString() },
      );
    }
  }
}

/**
 * Enforces strict read-only HTTP allowlist across protocol, host, path, method,
 * and Moodle AJAX RPC payloads. Any violation throws PortalError("FORBIDDEN_WRITE").
 */
export function assertReadOnlyAllowed(
  method: string,
  url: string,
  body?: string | null,
  extraRules?: ExtraReadOnlyRule[],
  options?: ReadOnlyCheckOptions,
): void {
  const upperMethod = method.trim().toUpperCase();

  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new PortalError("FORBIDDEN_WRITE", `Invalid URL blocked: ${url}`, { url });
  }

  if (parsed.protocol !== "https:") {
    throw new PortalError(
      "FORBIDDEN_WRITE",
      `Blocked non-HTTPS protocol (${parsed.protocol})`,
      { url },
    );
  }

  if (parsed.username || parsed.password) {
    throw new PortalError("FORBIDDEN_WRITE", "Blocked URL containing embedded credentials", { url });
  }

  const host = parsed.hostname.toLowerCase();
  const pathname = parsed.pathname;
  const isReadOnlyMethod = upperMethod === "GET" || upperMethod === "HEAD";
  const isVerifiedReadOnlyReservesPage =
    isReadOnlyMethod &&
    host === "pooya.um.ac.ir" &&
    pathname === "/nutrition/ShowStudentReserves.php";

  if (!isVerifiedReadOnlyReservesPage && hasMutatingKeyword(pathname)) {
    throw new PortalError(
      "FORBIDDEN_WRITE",
      `Blocked mutating path pattern on ${host}${pathname}`,
      { url },
    );
  }

  for (const actionParam of parsed.searchParams.getAll("action")) {
    if (hasMutatingKeyword(actionParam)) {
      throw new PortalError(
        "FORBIDDEN_WRITE",
        `Blocked mutating action query parameter on ${host}${pathname}`,
        { url },
      );
    }
  }

  const hasMatchingExtraRule = matchesExtraRule(host, upperMethod, pathname, extraRules);
  if (!ALLOWED_HOSTS.has(host) && !hasMatchingExtraRule) {
    throw new PortalError(
      "FORBIDDEN_WRITE",
      `Blocked non-allowlisted host: ${host}`,
      { url },
    );
  }

  if (upperMethod === "GET" || upperMethod === "HEAD") {
    if (isAllowedGetPath(host, pathname) || hasMatchingExtraRule) {
      return;
    }
    throw new PortalError(
      "FORBIDDEN_WRITE",
      `Blocked non-allowlisted ${upperMethod} path: ${host}${pathname}`,
      { url },
    );
  }

  if (upperMethod === "POST") {
    if (host === "oauth.um.ac.ir" && pathname === "/openapi-oauth/login") {
      return;
    }
    if (options?.isAutoPostForm && isAllowedAutoPostPath(host, pathname)) {
      return;
    }
    if (host === "vu.um.ac.ir" && pathname === "/lib/ajax/service.php") {
      assertAllowedVuAjaxPost(parsed, body);
      return;
    }
    if (hasMatchingExtraRule) {
      return;
    }
    throw new PortalError(
      "FORBIDDEN_WRITE",
      `Blocked non-allowlisted POST endpoint: ${host}${pathname}`,
      { url },
    );
  }

  throw new PortalError(
    "FORBIDDEN_WRITE",
    `Blocked HTTP method ${upperMethod} on ${host}${pathname}`,
    { url },
  );
}
