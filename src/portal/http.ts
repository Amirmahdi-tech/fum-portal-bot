import { decodeBody } from "../lib/text";
import { assertReadOnlyAllowed, type ExtraReadOnlyRule } from "./allowlist";
import { CookieJar } from "./cookie-jar";
import { PortalError, isPortalError } from "./errors";

export interface PortalResponse {
  status: number;
  url: string;
  headers: Headers;
  text: string;
  redirectCount: number;
}

export interface PortalHttpOptions {
  fetchImpl?: typeof fetch;
  maxRedirects?: number;
  maxBodyBytes?: number;
  timeoutMs?: number;
  userAgent?: string;
  extraReadOnlyRules?: ExtraReadOnlyRule[];
}

export interface PortalRequestOptions {
  method?: string;
  headers?: Record<string, string>;
  body?: string;
  referer?: string;
  allowAutoPost?: boolean;
}

const DEFAULT_USER_AGENT =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";
const DEFAULT_MAX_REDIRECTS = 8;
const DEFAULT_MAX_BODY_BYTES = 2 * 1024 * 1024;
const DEFAULT_TIMEOUT_MS = 20_000;
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

// Use fixed labels only. A provider error or a redirect URL can contain OAuth secrets.
function networkCause(err: unknown): string {
  if (!(err instanceof Error)) return "UNKNOWN";
  const detail = err.message + (err.cause instanceof Error ? " " + err.cause.message : "");
  if (/illegal invocation/i.test(detail)) return "ILLEGAL_INVOCATION";
  if (/dns|enotfound|eai_again/i.test(detail)) return "DNS";
  if (/tls|ssl|certificate/i.test(detail)) return "TLS";
  if (/reset|disconnect|econnreset/i.test(detail)) return "CONNECTION_RESET";
  if (/refused|econnrefused/i.test(detail)) return "CONNECTION_REFUSED";
  if (/timed? ?out/i.test(detail)) return "TIMEOUT";
  return err instanceof TypeError ? "TYPE_ERROR" : "UNKNOWN";
}

/**
 * Splits a folded `Set-Cookie` header string without breaking commas inside
 * `Expires=Wed, 21 Oct 2015 07:28:00 GMT` attributes.
 */
function splitCombinedSetCookieHeader(combined: string): string[] {
  return combined
    .split(/,\s*(?=[^;,=\s]+=[^;,]*)/)
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
}

function extractSetCookies(headers: Headers): string[] {
  const maybeGetSetCookie = (headers as unknown as { getSetCookie?: () => string[] }).getSetCookie;
  if (typeof maybeGetSetCookie === "function") {
    const list = maybeGetSetCookie.call(headers);
    if (list.length > 0) {
      return list;
    }
  }
  const single = headers.get("set-cookie");
  return single ? splitCombinedSetCookieHeader(single) : [];
}

async function readBoundedBody(
  response: Response,
  maxBodyBytes: number,
  url: string,
): Promise<ArrayBuffer> {
  const contentLengthHeader = response.headers.get("content-length");
  if (contentLengthHeader && /^\d+$/.test(contentLengthHeader.trim())) {
    const declared = Number.parseInt(contentLengthHeader.trim(), 10);
    if (declared > maxBodyBytes) {
      await response.body?.cancel().catch(() => {});
      throw new PortalError(
        "RESPONSE_TOO_LARGE",
        `Response exceeded maxBodyBytes (${declared} > ${maxBodyBytes})`,
        { statusCode: response.status, url },
      );
    }
  }

  if (!response.body) {
    const buf = await response.arrayBuffer();
    if (buf.byteLength > maxBodyBytes) {
      throw new PortalError(
        "RESPONSE_TOO_LARGE",
        `Response exceeded maxBodyBytes (${buf.byteLength} > ${maxBodyBytes})`,
        { statusCode: response.status, url },
      );
    }
    return buf;
  }

  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;

  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    if (!value || value.byteLength === 0) continue;

    totalBytes += value.byteLength;
    if (totalBytes > maxBodyBytes) {
      await reader.cancel().catch(() => {});
      throw new PortalError(
        "RESPONSE_TOO_LARGE",
        `Response stream exceeded maxBodyBytes (${totalBytes} > ${maxBodyBytes})`,
        { statusCode: response.status, url },
      );
    }
    chunks.push(value);
  }

  const combined = new Uint8Array(totalBytes);
  let offset = 0;
  for (const chunk of chunks) {
    combined.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return combined.buffer;
}

/**
 * Read-only HTTP transport enforcing allowlist on every hop, manual 3xx
 * cookie persistence, browser headers, timeouts, bounded bodies, and CP1256/UTF-8 decoding.
 */
export class PortalHttpClient {
  private readonly fetchImpl: typeof fetch;
  private readonly maxRedirects: number;
  private readonly maxBodyBytes: number;
  private readonly timeoutMs: number;
  private readonly userAgent: string;
  private readonly extraReadOnlyRules: ExtraReadOnlyRule[];

  constructor(
    readonly jar: CookieJar,
    opts?: PortalHttpOptions,
  ) {
    // workerd rejects native fetch invoked with the client as its receiver.
    this.fetchImpl = opts?.fetchImpl ?? ((input, init) => fetch(input, init));
    this.maxRedirects = opts?.maxRedirects ?? DEFAULT_MAX_REDIRECTS;
    this.maxBodyBytes = opts?.maxBodyBytes ?? DEFAULT_MAX_BODY_BYTES;
    this.timeoutMs = opts?.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.userAgent = opts?.userAgent ?? DEFAULT_USER_AGENT;
    this.extraReadOnlyRules = opts?.extraReadOnlyRules ?? [];
  }

  async request(url: string, opts?: PortalRequestOptions): Promise<PortalResponse> {
    let currentUrl = url;
    let currentMethod = (opts?.method ?? "GET").toUpperCase();
    let currentBody = opts?.body;
    let currentReferer = opts?.referer;
    let allowAutoPost = opts?.allowAutoPost ?? false;
    let extraHeaders: Record<string, string> = opts?.headers ? { ...opts.headers } : {};
    let redirectCount = 0;

    while (true) {
      assertReadOnlyAllowed(
        currentMethod,
        currentUrl,
        currentBody,
        this.extraReadOnlyRules,
        { isAutoPostForm: allowAutoPost },
      );

      const host = new URL(currentUrl).hostname;
      const headers = new Headers({
        "User-Agent": this.userAgent,
        Accept: "text/html,application/xhtml+xml,application/xml;q=0.9,application/json;q=0.8,*/*;q=0.7",
        "Accept-Language": "fa-IR,fa;q=0.9,en-US;q=0.8,en;q=0.7",
      });

      for (const [key, value] of Object.entries(extraHeaders)) {
        headers.set(key, value);
      }

      if (currentReferer) {
        headers.set("Referer", currentReferer);
      }

      const cookieHeader = this.jar.getCookieHeader(currentUrl);
      if (cookieHeader) {
        headers.set("Cookie", cookieHeader);
      }

      const controller = new AbortController();
      let timedOut = false;
      const timer = setTimeout(() => {
        timedOut = true;
        controller.abort();
      }, this.timeoutMs);

      try {
        let response: Response;
        try {
          response = await this.fetchImpl(currentUrl, {
            method: currentMethod,
            headers,
            body: currentMethod === "GET" || currentMethod === "HEAD" ? undefined : currentBody,
            redirect: "manual",
            signal: controller.signal,
          });
        } catch (err) {
          if (isPortalError(err)) throw err;
          if (timedOut || (err instanceof Error && err.name === "AbortError")) {
            throw new PortalError(
              "TIMEOUT",
              `Request timed out after ${this.timeoutMs}ms at ${host}`,
              { url: currentUrl, cause: err },
            );
          }
          throw new PortalError("NETWORK", `Network error fetching ${host} (${networkCause(err)})`, {
            url: currentUrl,
            cause: err,
          });
        }

        const setCookies = extractSetCookies(response.headers);
        if (setCookies.length > 0) {
          this.jar.storeSetCookies(setCookies, currentUrl);
        }

        if (response.status === 403 || response.status === 429) {
          await response.body?.cancel().catch(() => {});
          throw new PortalError(
            "HTTP_BLOCKED",
            `HTTP ${response.status} blocked at ${host}`,
            { statusCode: response.status, url: currentUrl },
          );
        }

        if (response.status >= 500) {
          await response.body?.cancel().catch(() => {});
          throw new PortalError("NETWORK", `HTTP ${response.status} at ${host}`, {
            statusCode: response.status, url: currentUrl,
          });
        }

        const location = response.headers.get("location");
        if (REDIRECT_STATUSES.has(response.status) && location) {
          await response.body?.cancel().catch(() => {});
          if (redirectCount >= this.maxRedirects) {
            throw new PortalError(
              "NETWORK",
              `Exceeded maximum redirects (${this.maxRedirects})`,
              { statusCode: response.status, url: currentUrl },
            );
          }

          let nextUrl: string;
          try {
            nextUrl = new URL(location, currentUrl).toString();
          } catch {
            throw new PortalError("NETWORK", "Invalid redirect Location header", {
              statusCode: response.status,
              url: currentUrl,
            });
          }
          currentReferer = currentUrl;
          currentUrl = nextUrl;

          if (
            response.status === 303 ||
            ((response.status === 301 || response.status === 302) && currentMethod === "POST")
          ) {
            currentMethod = "GET";
            currentBody = undefined;
            allowAutoPost = false;
            delete extraHeaders["Content-Type"];
            delete extraHeaders["content-type"];
            delete extraHeaders["Content-Length"];
            delete extraHeaders["content-length"];
          }

          redirectCount += 1;
          continue;
        }

        let buffer: ArrayBuffer;
        try {
          buffer = await readBoundedBody(response, this.maxBodyBytes, currentUrl);
        } catch (err) {
          if (isPortalError(err)) throw err;
          if (timedOut || (err instanceof Error && err.name === "AbortError")) {
            throw new PortalError(
              "TIMEOUT",
              `Response body timed out after ${this.timeoutMs}ms at ${host}`,
              { statusCode: response.status, url: currentUrl, cause: err },
            );
          }
          throw new PortalError("NETWORK", `Error reading response body at ${host} (${networkCause(err)})`, {
            statusCode: response.status,
            url: currentUrl,
            cause: err,
          });
        }

        const text = decodeBody(buffer, response.headers.get("content-type") ?? undefined);
        return {
          status: response.status,
          url: currentUrl,
          headers: response.headers,
          text,
          redirectCount,
        };
      } finally {
        clearTimeout(timer);
      }
    }
  }

  get(url: string, referer?: string): Promise<PortalResponse> {
    return this.request(url, { method: "GET", referer });
  }

  postForm(
    url: string,
    fields: Record<string, string>,
    referer?: string,
    allowAutoPost: boolean = false,
  ): Promise<PortalResponse> {
    return this.request(url, {
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
      },
      body: new URLSearchParams(fields).toString(),
      referer,
      allowAutoPost,
    });
  }

  postJson(url: string, payload: unknown, referer?: string): Promise<PortalResponse> {
    return this.request(url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json",
      },
      body: JSON.stringify(payload),
      referer,
    });
  }
}
