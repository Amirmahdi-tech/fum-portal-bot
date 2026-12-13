import { describe, expect, it, vi } from "vitest";
import {
  POOYA_MAIN_FRAME_URL,
  UmAuthClient,
  VU_DASHBOARD_URL,
  extractHiddenAutoPostForm,
  extractOAuthLoginForm,
  hasCaptcha,
  isOAuthOrLoginPage,
} from "../../src/portal/auth";
import { CookieJar } from "../../src/portal/cookie-jar";
import { PortalError } from "../../src/portal/errors";
import { PortalHttpClient } from "../../src/portal/http";

describe("hasCaptcha & HTML form extractors", () => {
  it("does NOT trigger on dormant refreshCaptcha() <script> on oauth.um.ac.ir when no captcha element is rendered", () => {
    const realOAuthPageNoCaptcha = `<!DOCTYPE html>
<html lang="fa">
<head>
  <style>
    .g-recaptcha-placeholder { display: none; }
  </style>
</head>
<body>
  <form id="login-form" method="post" action="/openapi-oauth/login">
    <input type="hidden" name="_csrf" value="tok123" />
    <input type="text" name="username" id="username" />
    <input type="password" name="password" id="password" />
    <button type="submit">ورود</button>
  </form>
  <script>
    function refreshCaptcha() {
      var captchaImg = document.getElementById("captcha-img");
      if (captchaImg) {
        captchaImg.src = "/openapi-oauth/captcha?t=" + Date.now();
      }
    }
    var hint = '<input name="captcha" />';
  </script>
</body>
</html>`;

    expect(hasCaptcha(realOAuthPageNoCaptcha)).toBe(false);
  });

  it("detects actual rendered CAPTCHA elements (img, input, recaptcha, turnstile, data-sitekey, iframe)", () => {
    expect(
      hasCaptcha('<form><img id="captcha-img" src="/openapi-oauth/captcha?t=1" /><input name="captcha" /></form>'),
    ).toBe(true);
    expect(hasCaptcha('<form><input id="txtCaptcha" type="text" /></form>')).toBe(true);
    expect(hasCaptcha('<div class="g-recaptcha" data-sitekey="abc"></div>')).toBe(true);
    expect(hasCaptcha('<div class="cf-turnstile"></div>')).toBe(true);
    expect(hasCaptcha('<iframe src="https://www.google.com/recaptcha/api2/anchor?k=1"></iframe>')).toBe(
      true,
    );
  });

  it("extracts hidden auto-post form only when single POST form has zero visible inputs and *.um.ac.ir action", () => {
    const autoPostHtml = `<html><body>
      <form method="POST" action="https://pooya.um.ac.ir/gateway/PuyaMainFrame2.php">
        <input type="hidden" name="code" value="auth_code_1&amp;2" />
        <input type="hidden" name="state" value="st_9" />
        <input type="submit" value="Continue" />
      </form>
    </body></html>`;

    expect(extractHiddenAutoPostForm(autoPostHtml, "https://oauth.um.ac.ir/openapi-oauth/login")).toEqual({
      action: "https://pooya.um.ac.ir/gateway/PuyaMainFrame2.php",
      fields: {
        code: "auth_code_1&2",
        state: "st_9",
      },
    });

    // Visible input -> must NOT treat as auto-post form
    expect(
      extractHiddenAutoPostForm(
        `<form method="post" action="https://oauth.um.ac.ir/openapi-oauth/login">
          <input type="hidden" name="_csrf" value="1" />
          <input type="text" name="username" />
        </form>`,
        "https://oauth.um.ac.ir/openapi-oauth/login",
      ),
    ).toBeNull();

    // External host -> must reject
    expect(
      extractHiddenAutoPostForm(
        `<form method="post" action="https://evil.example.com/steal">
          <input type="hidden" name="code" value="123" />
        </form>`,
        "https://oauth.um.ac.ir/openapi-oauth/login",
      ),
    ).toBeNull();
  });

  it("extracts OAuth login form and detects OAuth/login pages", () => {
    const html = `<form method="post" action="/openapi-oauth/login">
      <input type="hidden" name="_csrf" value="csrf_abc" />
      <input type="text" name="username" />
      <input type="password" name="password" />
    </form>`;

    expect(extractOAuthLoginForm(html, "https://oauth.um.ac.ir/openapi-oauth/login?x=1")).toEqual({
      action: "https://oauth.um.ac.ir/openapi-oauth/login",
      fields: { _csrf: "csrf_abc" },
      userField: "username",
      passField: "password",
    });

    expect(isOAuthOrLoginPage("https://oauth.um.ac.ir/openapi-oauth/login", html)).toBe(true);
    expect(
      isOAuthOrLoginPage(
        "https://pooya.um.ac.ir/gateway/PuyaMainFrame2.php",
        "<html><body>سال تحصیلی 1405 نیمسال دوم</body></html>",
      ),
    ).toBe(false);
  });
});

describe("PortalHttpClient", () => {
  it("follows 302/303 hops manually, persists cookies across hops, switches POST->GET on 302/303, and decodes win1256", async () => {
    const jar = new CookieJar();
    const seenCookies: string[] = [];

    // windows-1256 bytes for "سلام" (0xD3 0xE1 0xC7 0xE3)
    const win1256Salam = new Uint8Array([0xd3, 0xe1, 0xc7, 0xe3]);

    const fetchMock = vi.fn<typeof fetch>(async (input, init) => {
      const url = typeof input === "string" ? input : input.toString();
      const headers = new Headers(init?.headers);
      seenCookies.push(headers.get("Cookie") ?? "");

      if (url === "https://oauth.um.ac.ir/openapi-oauth/login" && init?.method === "POST") {
        return new Response(null, {
          status: 302,
          headers: {
            Location: "https://pooya.um.ac.ir/gateway/PuyaMainFrame2.php",
            "Set-Cookie": "SSO=tok1; Domain=.um.ac.ir; Path=/; Secure",
          },
        });
      }

      if (url === "https://pooya.um.ac.ir/gateway/PuyaMainFrame2.php" && init?.method === "GET") {
        return new Response(win1256Salam, {
          status: 200,
          headers: {
            "Content-Type": "text/html; charset=windows-1256",
            "Set-Cookie": "PHPSESSID=p123; Path=/gateway; HttpOnly",
          },
        });
      }

      throw new Error(`Unexpected request: ${init?.method} ${url}`);
    });

    const http = new PortalHttpClient(jar, { fetchImpl: fetchMock });
    const res = await http.postForm("https://oauth.um.ac.ir/openapi-oauth/login", {
      username: "u1",
      password: "p1",
    });

    expect(res.status).toBe(200);
    expect(res.url).toBe("https://pooya.um.ac.ir/gateway/PuyaMainFrame2.php");
    expect(res.redirectCount).toBe(1);
    expect(res.text).toBe("سلام");
    expect(seenCookies).toEqual(["", "SSO=tok1"]);
    expect(jar.getCookieHeader("https://pooya.um.ac.ir/gateway/PuyaMainFrame2.php")).toContain(
      "PHPSESSID=p123",
    );
  });

  it("blocks redirects to non-allowed hosts, throws HTTP_BLOCKED on 403/429, and enforces maxBodyBytes", async () => {
    const jar = new CookieJar();

    const redirectEvilFetch = vi.fn<typeof fetch>(async () => {
      return new Response(null, {
        status: 302,
        headers: { Location: "https://evil.com/steal" },
      });
    });
    const httpEvil = new PortalHttpClient(jar, { fetchImpl: redirectEvilFetch });
    await expect(httpEvil.get("https://pooya.um.ac.ir/")).rejects.toMatchObject({
      code: "FORBIDDEN_WRITE",
    });

    const blocked429Fetch = vi.fn<typeof fetch>(async () => {
      return new Response("Too Many Requests", { status: 429 });
    });
    const http429 = new PortalHttpClient(jar, { fetchImpl: blocked429Fetch });
    await expect(http429.get("https://pooya.um.ac.ir/")).rejects.toMatchObject({
      code: "HTTP_BLOCKED",
      statusCode: 429,
    });

    const largeFetch = vi.fn<typeof fetch>(async () => {
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new Uint8Array(600));
          controller.enqueue(new Uint8Array(600));
          controller.close();
        },
      });
      return new Response(stream, { status: 200 });
    });
    const httpLarge = new PortalHttpClient(jar, { fetchImpl: largeFetch, maxBodyBytes: 1000 });
    await expect(httpLarge.get("https://pooya.um.ac.ir/")).rejects.toMatchObject({
      code: "RESPONSE_TOO_LARGE",
    });

    // Folded Set-Cookie fallback (when getSetCookie is absent) preserves Expires comma and splits multiple cookies
    const foldedJar = new CookieJar();
    const foldedFetch = vi.fn<typeof fetch>(async () => {
      const res = new Response("ok", {
        status: 200,
        headers: {
          "Set-Cookie": "A=1; Expires=Wed, 21 Oct 2035 07:28:00 GMT; Path=/, B=2; Path=/; Secure",
        },
      });
      // Simulate runtime without getSetCookie on response.headers
      Object.defineProperty(res.headers, "getSetCookie", { value: undefined });
      return res;
    });
    const httpFolded = new PortalHttpClient(foldedJar, { fetchImpl: foldedFetch });
    await httpFolded.get("https://pooya.um.ac.ir/");
    expect(foldedJar.getCookieHeader("https://pooya.um.ac.ir/")).toBe("A=1; B=2");

    // Malformed redirect Location header -> PortalError("NETWORK")
    const badRedirectFetch = vi.fn<typeof fetch>(async () => {
      return new Response(null, {
        status: 302,
        headers: { Location: "http://[invalid-location" },
      });
    });
    const httpBadRedirect = new PortalHttpClient(new CookieJar(), { fetchImpl: badRedirectFetch });
    await expect(httpBadRedirect.get("https://pooya.um.ac.ir/")).rejects.toMatchObject({
      code: "NETWORK",
      message: "Invalid redirect Location header",
    });
  });
});

describe("UmAuthClient", () => {
  it("classifies an upstream HTTP failure before login and stops at the first GET", async () => {
    const fetchImpl = vi.fn<typeof fetch>(async () => new Response("Bad gateway", { status: 522 }));
    const auth = new UmAuthClient(new PortalHttpClient(new CookieJar(), { fetchImpl }), {
      username: "student", password: "private",
    });
    await expect(auth.ensurePooyaSession()).rejects.toMatchObject({
      code: "NETWORK", statusCode: 522, message: "HTTP 522 at pooya.um.ac.ir",
    });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it("does not treat a four-digit year in an error page as a Pooya session", async () => {
    const fetchImpl: typeof fetch = async () => new Response("<html>Copyright 1405</html>");
    const auth = new UmAuthClient(new PortalHttpClient(new CookieJar(), { fetchImpl }));
    expect((await auth.checkPooyaSession()).ok).toBe(false);
  });

  it("reuses active Pooya session without logging in", async () => {
    const jar = new CookieJar();
    const fetchMock = vi.fn<typeof fetch>(async () => {
      return new Response("<html><body>سال تحصیلی 1405 - هفته زوج</body></html>", {
        status: 200,
        headers: { "Content-Type": "text/html; charset=utf-8" },
      });
    });

    const auth = new UmAuthClient(new PortalHttpClient(jar, { fetchImpl: fetchMock }), {
      username: "40112345",
      password: "secret",
    });
    const result = await auth.ensurePooyaSession();

    expect(result.loggedInNow).toBe(false);
    expect(result.page.url).toBe(POOYA_MAIN_FRAME_URL);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("logs into Pooya once via OAuth + auto-post callback when session expired", async () => {
    const jar = new CookieJar();
    const calls: string[] = [];

    const fetchMock = vi.fn<typeof fetch>(async (input, init) => {
      const url = typeof input === "string" ? input : input.toString();
      const method = init?.method ?? "GET";
      calls.push(`${method} ${url}`);

      if (url === POOYA_MAIN_FRAME_URL && method === "GET") {
        if (jar.getCookieHeader(POOYA_MAIN_FRAME_URL).includes("POOYA_OK=1")) {
          return new Response("<html>سال تحصیلی ۱۴۰۵ نیمسال دوم</html>", { status: 200 });
        }
        return new Response(null, {
          status: 302,
          headers: { Location: "https://oauth.um.ac.ir/openapi-oauth/login?client_id=pooya" },
        });
      }

      if (url.startsWith("https://oauth.um.ac.ir/openapi-oauth/login") && method === "GET") {
        return new Response(
          `<form method="post" action="/openapi-oauth/login">
            <input type="hidden" name="_csrf" value="c1" />
            <input type="text" name="username" />
            <input type="password" name="password" />
          </form>
          <script>function refreshCaptcha(){ document.getElementById("captcha-img"); }</script>`,
          { status: 200 },
        );
      }

      if (url === "https://oauth.um.ac.ir/openapi-oauth/login" && method === "POST") {
        return new Response(
          `<form method="post" action="https://pooya.um.ac.ir/gateway/PuyaMainFrame2.php">
            <input type="hidden" name="code" value="xyz" />
          </form>`,
          { status: 200 },
        );
      }

      if (url === POOYA_MAIN_FRAME_URL && method === "POST") {
        return new Response("<html>سال تحصیلی 1405 هفته فرد</html>", {
          status: 200,
          headers: { "Set-Cookie": "POOYA_OK=1; Path=/gateway" },
        });
      }

      throw new Error(`Unexpected call: ${method} ${url}`);
    });

    const auth = new UmAuthClient(new PortalHttpClient(jar, { fetchImpl: fetchMock }), {
      username: "40112345",
      password: "secret",
    });

    const result = await auth.ensurePooyaSession();
    expect(result.loggedInNow).toBe(true);
    expect(result.page.url).toBe(POOYA_MAIN_FRAME_URL);
    expect(calls.filter((c) => c.startsWith("POST https://oauth.um.ac.ir"))).toHaveLength(1);
  });

  it("throws NO_CREDENTIALS, CAPTCHA, and AUTH_FAILED with ZERO retries", async () => {
    const jar = new CookieJar();
    const oauthLoginHtml = `<form method="post" action="/openapi-oauth/login">
      <input type="text" name="username" />
      <input type="password" name="password" />
    </form>`;

    // 1. NO_CREDENTIALS
    const noCredFetch = vi.fn<typeof fetch>(async () => {
      return new Response(oauthLoginHtml, { status: 200 });
    });
    const noCredAuth = new UmAuthClient(new PortalHttpClient(jar, { fetchImpl: noCredFetch }), null);
    await expect(noCredAuth.ensurePooyaSession()).rejects.toMatchObject({ code: "NO_CREDENTIALS" });

    // 2. CAPTCHA on login page -> 0 POSTs
    let postCountCaptcha = 0;
    const captchaFetch = vi.fn<typeof fetch>(async (_input, init) => {
      if ((init?.method ?? "GET") === "POST") postCountCaptcha++;
      return new Response(
        `<form method="post" action="/openapi-oauth/login">
          <img id="captcha-img" src="/openapi-oauth/captcha" />
          <input type="text" name="captcha" />
          <input type="text" name="username" />
          <input type="password" name="password" />
        </form>`,
        { status: 200 },
      );
    });
    const captchaAuth = new UmAuthClient(new PortalHttpClient(jar, { fetchImpl: captchaFetch }), {
      username: "u",
      password: "p",
    });
    await expect(captchaAuth.ensurePooyaSession()).rejects.toMatchObject({ code: "CAPTCHA" });
    expect(postCountCaptcha).toBe(0);

    // 3. Invalid credentials -> at most 1 POST (ZERO retries)
    let loginPostCount = 0;
    const badCredFetch = vi.fn<typeof fetch>(async (input, init) => {
      const url = typeof input === "string" ? input : input.toString();
      const method = init?.method ?? "GET";
      if (url === POOYA_MAIN_FRAME_URL) {
        return new Response(null, {
          status: 302,
          headers: { Location: "https://oauth.um.ac.ir/openapi-oauth/login" },
        });
      }
      if (method === "POST") {
        loginPostCount++;
        return new Response(`<div class="error">Invalid password</div>${oauthLoginHtml}`, {
          status: 200,
        });
      }
      return new Response(oauthLoginHtml, { status: 200 });
    });
    const badCredAuth = new UmAuthClient(new PortalHttpClient(jar, { fetchImpl: badCredFetch }), {
      username: "u",
      password: "wrong",
    });
    await expect(badCredAuth.ensurePooyaSession()).rejects.toBeInstanceOf(PortalError);
    expect(loginPostCount).toBe(1);
  });

  it("ensures VU session via /login/index.php -> OAuth2 and extracts sesskey with zero retries", async () => {
    const jar = new CookieJar();
    let oauthPostCount = 0;

    const fetchMock = vi.fn<typeof fetch>(async (input, init) => {
      const url = typeof input === "string" ? input : input.toString();
      const method = init?.method ?? "GET";

      if (url === VU_DASHBOARD_URL && method === "GET") {
        if (jar.getCookieHeader(VU_DASHBOARD_URL).includes("MoodleSession=ok")) {
          return new Response(`<html><script>M.cfg={"sesskey":"sk_98765"}</script></html>`, {
            status: 200,
          });
        }
        return new Response("<html><a href='/login/index.php'>Log in</a></html>", { status: 200 });
      }

      if (url === "https://vu.um.ac.ir/login/index.php" && method === "GET") {
        return new Response(
          `<html><a href="https://vu.um.ac.ir/auth/oauth2/login.php?id=2">OAuth2</a></html>`,
          { status: 200 },
        );
      }

      if (url === "https://vu.um.ac.ir/auth/oauth2/login.php?id=2" && method === "GET") {
        return new Response(null, {
          status: 302,
          headers: { Location: "https://oauth.um.ac.ir/openapi-oauth/login?client_id=vu" },
        });
      }

      if (url === "https://oauth.um.ac.ir/openapi-oauth/login?client_id=vu" && method === "GET") {
        return new Response(
          `<form method="post" action="/openapi-oauth/login">
            <input type="hidden" name="_csrf" value="v1" />
            <input type="text" name="username" />
            <input type="password" name="password" />
          </form>`,
          { status: 200 },
        );
      }

      if (url === "https://oauth.um.ac.ir/openapi-oauth/login" && method === "POST") {
        oauthPostCount++;
        return new Response(null, {
          status: 302,
          headers: {
            Location: "https://vu.um.ac.ir/admin/oauth2callback.php?code=vu1",
            "Set-Cookie": "OAUTH_SSO=1; Path=/openapi-oauth; Secure",
          },
        });
      }

      if (url === "https://vu.um.ac.ir/admin/oauth2callback.php?code=vu1" && method === "GET") {
        return new Response(null, {
          status: 302,
          headers: {
            Location: VU_DASHBOARD_URL,
            "Set-Cookie": "MoodleSession=ok; Path=/; Secure",
          },
        });
      }

      throw new Error(`Unexpected VU request: ${method} ${url}`);
    });

    const auth = new UmAuthClient(new PortalHttpClient(jar, { fetchImpl: fetchMock }), {
      username: "40112345",
      password: "secret",
    });

    const res = await auth.ensureVuSession();
    expect(res.loggedInNow).toBe(true);
    expect(res.sesskey).toBe("sk_98765");
    expect(oauthPostCount).toBe(1);
  });
});
