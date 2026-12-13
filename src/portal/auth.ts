import { Parser } from "htmlparser2";
import { toEnglishDigits } from "../lib/text";
import { PortalError } from "./errors";
import type { PortalHttpClient, PortalResponse } from "./http";

export const POOYA_ORIGIN = "https://pooya.um.ac.ir";
export const POOYA_MAIN_FRAME_URL = "https://pooya.um.ac.ir/gateway/PuyaMainFrame2.php";
export const VU_ORIGIN = "https://vu.um.ac.ir";
export const VU_DASHBOARD_URL = "https://vu.um.ac.ir/my/";

export interface PortalCredentials {
  username: string;
  password: string;
}

interface ParsedInput {
  type: string;
  name?: string;
  id?: string;
  value: string;
}

interface ParsedForm {
  action: string;
  method: string;
  inputs: ParsedInput[];
  hasVisibleOtherControl: boolean;
}

const NON_VISIBLE_INPUT_TYPES = new Set(["hidden", "submit", "button", "image", "reset"]);

function isUmSubdomainHttps(resolved: URL): boolean {
  if (resolved.protocol !== "https:") return false;
  const host = resolved.hostname.toLowerCase();
  return host === "um.ac.ir" || host.endsWith(".um.ac.ir");
}

function parseForms(html: string): ParsedForm[] {
  const forms: ParsedForm[] = [];
  let currentForm: ParsedForm | null = null;
  let skipDepth = 0;

  const parser = new Parser(
    {
      onopentag(name, attribs) {
        const tag = name.toLowerCase();
        if (tag === "script" || tag === "style") {
          skipDepth += 1;
          return;
        }
        if (skipDepth > 0) return;

        if (tag === "form") {
          currentForm = {
            action: attribs.action ?? "",
            method: (attribs.method ?? "get").trim().toLowerCase(),
            inputs: [],
            hasVisibleOtherControl: false,
          };
          forms.push(currentForm);
          return;
        }

        if (!currentForm) return;

        if (tag === "input") {
          currentForm.inputs.push({
            type: (attribs.type ?? "text").trim().toLowerCase(),
            name: attribs.name,
            id: attribs.id,
            value: attribs.value ?? "",
          });
        } else if (tag === "select" || tag === "textarea") {
          currentForm.hasVisibleOtherControl = true;
        }
      },
      onclosetag(name) {
        const tag = name.toLowerCase();
        if (tag === "script" || tag === "style") {
          skipDepth = Math.max(0, skipDepth - 1);
          return;
        }
        if (tag === "form") {
          currentForm = null;
        }
      },
    },
    { decodeEntities: true },
  );

  parser.write(html);
  parser.end();
  return forms;
}

function resolveUmActionUrl(actionAttr: string, pageUrl: string): string | null {
  try {
    const resolved = new URL(actionAttr || pageUrl, pageUrl);
    return isUmSubdomainHttps(resolved) ? resolved.toString() : null;
  } catch {
    return null;
  }
}

function hasClassToken(classAttr: string | undefined, token: string): boolean {
  if (!classAttr) return false;
  return classAttr
    .toLowerCase()
    .split(/\s+/)
    .some((cls) => cls === token || cls.includes(token));
}

/**
 * Detects rendered CAPTCHA DOM elements while ignoring dormant JS/CSS blocks
 * such as `function refreshCaptcha()` inside `<script>` on `oauth.um.ac.ir`.
 */
export function hasCaptcha(html: string): boolean {
  let detected = false;
  let skipDepth = 0;

  const parser = new Parser(
    {
      onopentag(name, attribs) {
        if (detected) return;
        const tag = name.toLowerCase();
        if (tag === "script" || tag === "style") {
          skipDepth += 1;
          return;
        }
        if (skipDepth > 0) return;

        if (attribs["data-sitekey"] !== undefined) {
          detected = true;
          return;
        }

        if (
          hasClassToken(attribs.class, "g-recaptcha") ||
          hasClassToken(attribs.class, "cf-turnstile") ||
          hasClassToken(attribs.class, "h-captcha")
        ) {
          detected = true;
          return;
        }

        if (tag === "input") {
          const inputName = attribs.name ?? "";
          const inputId = attribs.id ?? "";
          if (/aptcha/i.test(inputName) || /aptcha/i.test(inputId)) {
            detected = true;
            return;
          }
        }

        if (tag === "img") {
          const imgId = attribs.id ?? "";
          const imgSrc = attribs.src ?? "";
          const imgClass = attribs.class ?? "";
          if (/aptcha/i.test(imgId) || /aptcha/i.test(imgSrc) || /aptcha/i.test(imgClass)) {
            detected = true;
            return;
          }
        }

        if (tag === "iframe") {
          const src = attribs.src ?? "";
          if (/recaptcha|turnstile|hcaptcha|captcha/i.test(src)) {
            detected = true;
          }
        }
      },
      onclosetag(name) {
        const tag = name.toLowerCase();
        if (tag === "script" || tag === "style") {
          skipDepth = Math.max(0, skipDepth - 1);
        }
      },
    },
    { decodeEntities: true },
  );

  parser.write(html);
  parser.end();
  return detected;
}

export function isOAuthOrLoginPage(url: string, html: string): boolean {
  try {
    const parsed = new URL(url);
    const host = parsed.hostname.toLowerCase();
    const path = parsed.pathname.toLowerCase();
    if (
      host === "oauth.um.ac.ir" ||
      path.startsWith("/openapi-oauth/") ||
      path.startsWith("/login/") ||
      path.startsWith("/auth/oauth2/")
    ) {
      return true;
    }
  } catch {
    return true;
  }

  const forms = parseForms(html);
  for (const form of forms) {
    if (/\/(?:openapi-oauth\/login|login\/index\.php)/i.test(form.action)) {
      return true;
    }
    if (form.inputs.some((input) => input.type === "password")) {
      return true;
    }
  }
  return false;
}

export function extractHiddenAutoPostForm(
  html: string,
  pageUrl: string,
): { action: string; fields: Record<string, string> } | null {
  const postForms = parseForms(html).filter((f) => f.method === "post");
  if (postForms.length !== 1) return null;

  const form = postForms[0]!;
  if (form.hasVisibleOtherControl) return null;

  for (const input of form.inputs) {
    if (!NON_VISIBLE_INPUT_TYPES.has(input.type)) {
      return null;
    }
  }

  const action = resolveUmActionUrl(form.action, pageUrl);
  if (!action) return null;

  const fields: Record<string, string> = {};
  for (const input of form.inputs) {
    if (input.type === "hidden" && input.name) {
      fields[input.name] = input.value;
    }
  }

  return { action, fields };
}

export function extractOAuthLoginForm(
  html: string,
  pageUrl: string,
): {
  action: string;
  fields: Record<string, string>;
  userField: string;
  passField: string;
} | null {
  const forms = parseForms(html);
  for (const form of forms) {
    const passInput = form.inputs.find((i) => i.type === "password" && i.name);
    if (!passInput?.name) continue;

    const textInputs = form.inputs.filter(
      (i) =>
        i.name &&
        (i.type === "text" || i.type === "email" || i.type === "tel" || i.type === "number"),
    );
    if (textInputs.length === 0) continue;

    const preferredUser =
      textInputs.find((i) => /user|meli|national|code|student|id|name/i.test(i.name!)) ??
      textInputs[0]!;
    if (!preferredUser.name) continue;

    const action = resolveUmActionUrl(form.action, pageUrl);
    if (!action) continue;

    const fields: Record<string, string> = {};
    for (const input of form.inputs) {
      if (input.type === "hidden" && input.name) {
        fields[input.name] = input.value;
      }
    }

    return {
      action,
      fields,
      userField: preferredUser.name,
      passField: passInput.name,
    };
  }
  return null;
}

function extractFirstOAuthLink(html: string, pageUrl: string): string | null {
  let found: string | null = null;
  let skipDepth = 0;

  const parser = new Parser(
    {
      onopentag(name, attribs) {
        if (found) return;
        const tag = name.toLowerCase();
        if (tag === "script" || tag === "style") {
          skipDepth += 1;
          return;
        }
        if (skipDepth > 0 || tag !== "a" || !attribs.href) return;

        try {
          const resolved = new URL(attribs.href, pageUrl);
          if (!isUmSubdomainHttps(resolved)) return;
          const host = resolved.hostname.toLowerCase();
          const path = resolved.pathname.toLowerCase();
          if (
            path.startsWith("/auth/oauth2/") ||
            host === "oauth.um.ac.ir" ||
            path.startsWith("/openapi-oauth/")
          ) {
            found = resolved.toString();
          }
        } catch {
          // Ignore malformed hrefs
        }
      },
      onclosetag(name) {
        const tag = name.toLowerCase();
        if (tag === "script" || tag === "style") {
          skipDepth = Math.max(0, skipDepth - 1);
        }
      },
    },
    { decodeEntities: true },
  );

  parser.write(html);
  parser.end();
  return found;
}

function extractMoodleSesskey(html: string): string | null {
  const jsonMatch = html.match(/"sesskey"\s*:\s*"([a-zA-Z0-9_-]+)"/);
  if (jsonMatch?.[1]) return jsonMatch[1];

  const paramMatch = html.match(/[?&]sesskey=([a-zA-Z0-9_-]+)/);
  if (paramMatch?.[1]) return paramMatch[1];

  return null;
}

function isAuthenticatedPooyaPage(page: PortalResponse): boolean {
  if (isOAuthOrLoginPage(page.url, page.text)) return false;
  let host: string;
  try {
    host = new URL(page.url).hostname.toLowerCase();
  } catch {
    return false;
  }
  if (host !== "pooya.um.ac.ir" || page.status < 200 || page.status >= 300) return false;

  const normalized = toEnglishDigits(page.text);
  return /(?:13|14)\d{2}\s*-\s*(?:13|14)\d{2}|سال تحصیلی|نیمسال|هفته\s*(?:زوج|فرد)|ShowStSchedule|GradeItems/i.test(
    normalized,
  );
}

/**
 * Unified OAuth2 authenticator for Pooya (`pooya.um.ac.ir`) and VU (`vu.um.ac.ir`).
 * Enforces zero-retry credential submission and immediate CAPTCHA/auth failure escalation.
 */
export class UmAuthClient {
  constructor(
    private readonly http: PortalHttpClient,
    private readonly credentials?: PortalCredentials | null,
  ) {}

  private async probePooya(): Promise<
    { ok: true; page: PortalResponse } | { ok: false; page: PortalResponse }
  > {
    const page = await this.http.get(POOYA_MAIN_FRAME_URL);
    if (isAuthenticatedPooyaPage(page)) {
      return { ok: true, page };
    }
    return { ok: false, page };
  }

  private async probeVu(): Promise<
    { ok: true; sesskey: string; page: PortalResponse } | { ok: false; page: PortalResponse }
  > {
    const page = await this.http.get(VU_DASHBOARD_URL);
    if (!isOAuthOrLoginPage(page.url, page.text)) {
      let host = "";
      try {
        host = new URL(page.url).hostname.toLowerCase();
      } catch {
        host = "";
      }
      const sesskey = host === "vu.um.ac.ir" ? extractMoodleSesskey(page.text) : null;
      if (sesskey) {
        return { ok: true, sesskey, page };
      }
    }
    return { ok: false, page };
  }

  async checkPooyaSession(): Promise<{ ok: true; page: PortalResponse } | { ok: false }> {
    const probe = await this.probePooya();
    return probe.ok ? probe : { ok: false };
  }

  async checkVuSession(): Promise<{ ok: true; sesskey: string; page: PortalResponse } | { ok: false }> {
    const probe = await this.probeVu();
    return probe.ok ? probe : { ok: false };
  }

  async followAutoPostForms(page: PortalResponse, maxDepth: number = 3): Promise<PortalResponse> {
    let current = page;
    for (let depth = 0; depth < maxDepth; depth++) {
      const form = extractHiddenAutoPostForm(current.text, current.url);
      if (!form) break;
      current = await this.http.postForm(form.action, form.fields, current.url, true);
    }
    return current;
  }

  private async submitOAuthLoginOnce(loginPage: PortalResponse): Promise<PortalResponse> {
    if (hasCaptcha(loginPage.text)) {
      throw new PortalError("CAPTCHA", "CAPTCHA detected on OAuth login page", {
        url: loginPage.url,
      });
    }

    const form = extractOAuthLoginForm(loginPage.text, loginPage.url);
    if (!form) {
      throw new PortalError("AUTH_FAILED", "OAuth login form not found", {
        url: loginPage.url,
      });
    }

    if (!this.credentials?.username || !this.credentials?.password) {
      throw new PortalError("NO_CREDENTIALS", "Portal credentials are not configured", {
        url: loginPage.url,
      });
    }

    const submitted = await this.http.postForm(
      form.action,
      {
        ...form.fields,
        [form.userField]: this.credentials.username,
        [form.passField]: this.credentials.password,
      },
      loginPage.url,
    );

    const postAuto = await this.followAutoPostForms(submitted);

    if (hasCaptcha(postAuto.text)) {
      throw new PortalError("CAPTCHA", "CAPTCHA detected after login attempt", {
        url: postAuto.url,
      });
    }

    if (isOAuthOrLoginPage(postAuto.url, postAuto.text)) {
      throw new PortalError("AUTH_FAILED", "OAuth login rejected or remained on login page", {
        url: postAuto.url,
      });
    }

    return postAuto;
  }

  async ensurePooyaSession(): Promise<{ page: PortalResponse; loggedInNow: boolean }> {
    const probe = await this.probePooya();
    if (probe.ok) {
      return { page: probe.page, loggedInNow: false };
    }

    if (!this.credentials?.username || !this.credentials?.password) {
      throw new PortalError("NO_CREDENTIALS", "Portal credentials are not configured");
    }

    let entryPage = probe.page;
    if (!extractOAuthLoginForm(entryPage.text, entryPage.url) && !hasCaptcha(entryPage.text)) {
      entryPage = await this.followAutoPostForms(await this.http.get(`${POOYA_ORIGIN}/`));
      if (isAuthenticatedPooyaPage(entryPage)) {
        return { page: entryPage, loggedInNow: true };
      }
      if (!extractOAuthLoginForm(entryPage.text, entryPage.url) && !hasCaptcha(entryPage.text)) {
        const oauthHref = extractFirstOAuthLink(entryPage.text, entryPage.url);
        if (oauthHref) {
          entryPage = await this.followAutoPostForms(await this.http.get(oauthHref, entryPage.url));
        }
      }
    }

    if (isAuthenticatedPooyaPage(entryPage)) {
      return { page: entryPage, loggedInNow: true };
    }

    const afterLogin = await this.submitOAuthLoginOnce(entryPage);
    if (isAuthenticatedPooyaPage(afterLogin)) {
      return { page: afterLogin, loggedInNow: true };
    }

    const verified = await this.probePooya();
    if (!verified.ok) {
      throw new PortalError("AUTH_FAILED", "Pooya session check failed after OAuth login", {
        url: verified.page.url,
      });
    }
    return { page: verified.page, loggedInNow: true };
  }

  async ensureVuSession(): Promise<{ sesskey: string; page: PortalResponse; loggedInNow: boolean }> {
    const probe = await this.probeVu();
    if (probe.ok) {
      return { sesskey: probe.sesskey, page: probe.page, loggedInNow: false };
    }

    if (!this.credentials?.username || !this.credentials?.password) {
      throw new PortalError("NO_CREDENTIALS", "Portal credentials are not configured");
    }

    let entryPage = probe.page;
    if (!extractOAuthLoginForm(entryPage.text, entryPage.url) && !hasCaptcha(entryPage.text)) {
      const probePath = new URL(entryPage.url).pathname;
      if (probePath !== "/login/index.php") {
        entryPage = await this.http.get(`${VU_ORIGIN}/login/index.php`, entryPage.url);
      }
      entryPage = await this.followAutoPostForms(entryPage);

      if (!extractOAuthLoginForm(entryPage.text, entryPage.url) && !hasCaptcha(entryPage.text)) {
        const oauthHref = extractFirstOAuthLink(entryPage.text, entryPage.url);
        if (oauthHref) {
          entryPage = await this.followAutoPostForms(await this.http.get(oauthHref, entryPage.url));
        }
      }
    }

    // Handle active OAuth SSO cookie auto-completing VU login without showing login form
    if (!isOAuthOrLoginPage(entryPage.url, entryPage.text)) {
      const sesskey = extractMoodleSesskey(entryPage.text);
      if (sesskey) {
        return { sesskey, page: entryPage, loggedInNow: true };
      }
    }

    const afterLogin = await this.submitOAuthLoginOnce(entryPage);
    if (!isOAuthOrLoginPage(afterLogin.url, afterLogin.text)) {
      const sesskey = extractMoodleSesskey(afterLogin.text);
      if (sesskey) {
        return { sesskey, page: afterLogin, loggedInNow: true };
      }
    }

    const verified = await this.probeVu();
    if (!verified.ok) {
      throw new PortalError("AUTH_FAILED", "VU session check failed after OAuth login", {
        url: verified.page.url,
      });
    }
    return { sesskey: verified.sesskey, page: verified.page, loggedInNow: true };
  }
}
