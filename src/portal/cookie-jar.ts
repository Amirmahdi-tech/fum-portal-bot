import type { StoredCookie } from "../types/domain";

function normalizeDomain(rawDomain: string): string {
  return rawDomain.trim().toLowerCase().replace(/^\.+/, "");
}

function domainMatches(host: string, cookieDomain: string): boolean {
  return host === cookieDomain || host.endsWith(`.${cookieDomain}`);
}

function pathMatches(requestPath: string, cookiePath: string): boolean {
  if (requestPath === cookiePath) return true;
  if (cookiePath.endsWith("/")) return requestPath.startsWith(cookiePath);
  return requestPath.startsWith(`${cookiePath}/`);
}

function defaultCookiePath(requestPathname: string): string {
  if (!requestPathname || !requestPathname.startsWith("/")) {
    return "/";
  }
  const lastSlash = requestPathname.lastIndexOf("/");
  if (lastSlash <= 0) {
    return "/";
  }
  return requestPathname.slice(0, lastSlash);
}

function cookieKey(name: string, domain: string, path: string): string {
  return `${name}\0${domain}\0${path}`;
}

function parseSameSite(raw: string): "Strict" | "Lax" | "None" | undefined {
  const lower = raw.trim().toLowerCase();
  if (lower === "strict") return "Strict";
  if (lower === "lax") return "Lax";
  if (lower === "none") return "None";
  return undefined;
}

function isExpired(cookie: StoredCookie, nowMs: number): boolean {
  return cookie.expiresAt !== null && cookie.expiresAt !== undefined && cookie.expiresAt <= nowMs;
}

/**
 * In-memory RFC-aware HTTP CookieJar serializable to encrypted D1 storage.
 */
export class CookieJar {
  private readonly cookies = new Map<string, StoredCookie>();

  constructor(initial?: StoredCookie[]) {
    if (initial) {
      for (const cookie of initial) {
        const domain = normalizeDomain(cookie.domain);
        const path = cookie.path && cookie.path.startsWith("/") ? cookie.path : "/";
        if (!cookie.name || !domain) continue;
        this.cookies.set(cookieKey(cookie.name, domain, path), {
          ...cookie,
          domain,
          path,
        });
      }
    }
  }

  get size(): number {
    return this.cookies.size;
  }

  clear(): void {
    this.cookies.clear();
  }

  private evictExpired(nowMs: number): void {
    for (const [key, cookie] of this.cookies) {
      if (isExpired(cookie, nowMs)) {
        this.cookies.delete(key);
      }
    }
  }

  storeSetCookies(
    setCookieHeaders: string[],
    requestUrl: string,
    nowMs: number = Date.now(),
  ): void {
    this.evictExpired(nowMs);
    if (setCookieHeaders.length === 0) return;

    const reqUrl = new URL(requestUrl);
    const reqHost = reqUrl.hostname.toLowerCase();

    for (const header of setCookieHeaders) {
      const parts = header.split(";");
      const nameValue = parts[0];
      if (!nameValue) continue;

      const eqIdx = nameValue.indexOf("=");
      if (eqIdx <= 0) continue;

      const name = nameValue.slice(0, eqIdx).trim();
      const value = nameValue.slice(eqIdx + 1).trim();
      if (!name) continue;

      let domain = reqHost;
      let path = defaultCookiePath(reqUrl.pathname);
      let hasExplicitDomain = false;
      let maxAgeSeconds: number | null = null;
      let expiresMs: number | null = null;
      let secure = false;
      let httpOnly = false;
      let sameSite: "Strict" | "Lax" | "None" | undefined;

      for (let i = 1; i < parts.length; i++) {
        const attr = parts[i]!.trim();
        if (!attr) continue;
        const attrEq = attr.indexOf("=");
        const attrName = (attrEq === -1 ? attr : attr.slice(0, attrEq)).trim().toLowerCase();
        const attrVal = attrEq === -1 ? "" : attr.slice(attrEq + 1).trim();

        switch (attrName) {
          case "domain": {
            const normalized = normalizeDomain(attrVal);
            if (normalized) {
              domain = normalized;
              hasExplicitDomain = true;
            }
            break;
          }
          case "path": {
            if (attrVal.startsWith("/")) {
              path = attrVal;
            }
            break;
          }
          case "max-age": {
            if (/^-?\d+$/.test(attrVal)) {
              maxAgeSeconds = Number.parseInt(attrVal, 10);
            }
            break;
          }
          case "expires": {
            const parsedDate = Date.parse(attrVal);
            if (Number.isFinite(parsedDate)) {
              expiresMs = parsedDate;
            }
            break;
          }
          case "secure": {
            secure = true;
            break;
          }
          case "httponly": {
            httpOnly = true;
            break;
          }
          case "samesite": {
            sameSite = parseSameSite(attrVal);
            break;
          }
        }
      }

      if (hasExplicitDomain && !domainMatches(reqHost, domain)) {
        continue;
      }

      // Max-Age takes precedence over Expires per RFC 6265.
      let expiresAt: number | null = null;
      if (maxAgeSeconds !== null) {
        expiresAt = maxAgeSeconds <= 0 ? nowMs : nowMs + maxAgeSeconds * 1000;
      } else if (expiresMs !== null) {
        expiresAt = expiresMs;
      }

      const key = cookieKey(name, domain, path);
      if (expiresAt !== null && expiresAt <= nowMs) {
        this.cookies.delete(key);
        continue;
      }

      this.cookies.set(key, {
        name,
        value,
        domain,
        path,
        expiresAt,
        httpOnly,
        secure,
        sameSite,
      });
    }
  }

  getCookieHeader(targetUrl: string, nowMs: number = Date.now()): string {
    this.evictExpired(nowMs);
    const parsed = new URL(targetUrl);
    const host = parsed.hostname.toLowerCase();
    const isHttps = parsed.protocol === "https:";
    const reqPath = parsed.pathname || "/";

    const matches: StoredCookie[] = [];
    for (const cookie of this.cookies.values()) {
      if (isExpired(cookie, nowMs)) continue;
      if (cookie.secure && !isHttps) continue;
      if (!domainMatches(host, cookie.domain)) continue;
      if (!pathMatches(reqPath, cookie.path)) continue;
      matches.push(cookie);
    }

    matches.sort((a, b) => b.path.length - a.path.length);
    return matches.map((c) => `${c.name}=${c.value}`).join("; ");
  }

  serialize(nowMs: number = Date.now()): StoredCookie[] {
    this.evictExpired(nowMs);
    return Array.from(this.cookies.values(), (cookie) => ({ ...cookie }));
  }

  static deserialize(
    cookies: StoredCookie[] | null | undefined,
    nowMs: number = Date.now(),
  ): CookieJar {
    if (!cookies || cookies.length === 0) {
      return new CookieJar();
    }
    const valid = cookies.filter((c) => c && !isExpired(c, nowMs));
    return new CookieJar(valid);
  }

  static fromRawCookieHeader(rawCookie: string, defaultDomain: string): StoredCookie[] {
    const domain = normalizeDomain(defaultDomain);
    if (!rawCookie || !domain) return [];

    const out: StoredCookie[] = [];
    for (const segment of rawCookie.split(";")) {
      const trimmed = segment.trim();
      if (!trimmed) continue;
      const eqIdx = trimmed.indexOf("=");
      if (eqIdx <= 0) continue;
      const name = trimmed.slice(0, eqIdx).trim();
      const value = trimmed.slice(eqIdx + 1).trim();
      if (!name) continue;
      out.push({
        name,
        value,
        domain,
        path: "/",
        expiresAt: null,
        secure: true,
      });
    }
    return out;
  }
}
