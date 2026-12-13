import { describe, expect, it } from "vitest";
import { CookieJar } from "../../src/portal/cookie-jar";

describe("CookieJar", () => {
  it("parses Set-Cookie attributes, preserves '=' in values, and normalizes leading dot on Domain", () => {
    const jar = new CookieJar();
    const now = 1_700_000_000_000;

    jar.storeSetCookies(
      [
        "SSO_TOKEN=abc==123; Domain=.um.ac.ir; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=3600",
        "PHPSESSID=sess999; Path=/gateway; HttpOnly",
      ],
      "https://oauth.um.ac.ir/openapi-oauth/login",
      now,
    );

    expect(jar.size).toBe(2);
    // Host-only cookie from oauth.um.ac.ir stays on oauth.um.ac.ir; .um.ac.ir cookie goes to subdomains
    expect(jar.getCookieHeader("https://oauth.um.ac.ir/gateway/PuyaMainFrame2.php", now)).toBe(
      "PHPSESSID=sess999; SSO_TOKEN=abc==123",
    );
    expect(jar.getCookieHeader("https://pooya.um.ac.ir/gateway/PuyaMainFrame2.php", now)).toBe(
      "SSO_TOKEN=abc==123",
    );
    expect(jar.getCookieHeader("https://vu.um.ac.ir/my/", now)).toBe("SSO_TOKEN=abc==123");
    expect(jar.getCookieHeader("https://oauth.um.ac.ir/gateway2/test", now)).toBe(
      "SSO_TOKEN=abc==123",
    );
  });

  it("enforces Secure flag, path-prefix boundary, and domain security check", () => {
    const jar = new CookieJar();
    const now = 1_700_000_000_000;

    jar.storeSetCookies(
      [
        "SEC=onlyhttps; Domain=.um.ac.ir; Path=/; Secure",
        "EVIL=nope; Domain=evil.com; Path=/",
        "SIBLING=nope; Domain=vu.um.ac.ir; Path=/",
        "GW=ok; Path=/gateway",
      ],
      "https://pooya.um.ac.ir/gateway/PuyaMainFrame2.php",
      now,
    );

    expect(jar.size).toBe(2);
    expect(jar.getCookieHeader("http://pooya.um.ac.ir/gateway/PuyaMainFrame2.php", now)).toBe("GW=ok");
    expect(jar.getCookieHeader("https://pooya.um.ac.ir/gateway/PuyaMainFrame2.php", now)).toBe(
      "GW=ok; SEC=onlyhttps",
    );
    expect(jar.getCookieHeader("https://pooya.um.ac.ir/gateway2/foo", now)).toBe("SEC=onlyhttps");
  });

  it("handles Max-Age precedence over Expires, replaces matching cookies, and evicts expired", () => {
    const jar = new CookieJar();
    const t0 = 1_700_000_000_000;

    jar.storeSetCookies(
      [
        "A=1; Path=/; Max-Age=10; Expires=Wed, 21 Oct 2035 07:28:00 GMT",
        "B=old; Path=/; Expires=Wed, 21 Oct 2035 07:28:00 GMT",
      ],
      "https://vu.um.ac.ir/my/",
      t0,
    );

    expect(jar.getCookieHeader("https://vu.um.ac.ir/my/", t0 + 5_000)).toBe("A=1; B=old");
    // Max-Age=10 overrides future Expires
    expect(jar.getCookieHeader("https://vu.um.ac.ir/my/", t0 + 10_000)).toBe("B=old");

    // Replace B and delete B with Max-Age=0
    jar.storeSetCookies(["B=new; Path=/"], "https://vu.um.ac.ir/my/", t0 + 11_000);
    expect(jar.getCookieHeader("https://vu.um.ac.ir/my/", t0 + 11_000)).toBe("B=new");

    jar.storeSetCookies(["B=; Path=/; Max-Age=0"], "https://vu.um.ac.ir/my/", t0 + 12_000);
    expect(jar.getCookieHeader("https://vu.um.ac.ir/my/", t0 + 12_000)).toBe("");
    expect(jar.size).toBe(0);
  });

  it("serializes, deserializes, clears, and parses raw Cookie headers", () => {
    const t0 = 1_700_000_000_000;
    const rawCookies = CookieJar.fromRawCookieHeader(
      "MoodleSession=xyz==; MOODLEID1_=user1",
      ".vu.um.ac.ir",
    );
    const jar = CookieJar.deserialize(
      [
        ...rawCookies,
        {
          name: "EXPIRED",
          value: "gone",
          domain: "vu.um.ac.ir",
          path: "/",
          expiresAt: t0 - 1,
        },
      ],
      t0,
    );

    expect(jar.size).toBe(2);
    expect(jar.getCookieHeader("https://vu.um.ac.ir/my/", t0)).toBe(
      "MoodleSession=xyz==; MOODLEID1_=user1",
    );

    const serialized = jar.serialize(t0);
    expect(serialized).toHaveLength(2);
    serialized[0]!.value = "mutated-outside";
    expect(jar.getCookieHeader("https://vu.um.ac.ir/my/", t0)).toBe(
      "MoodleSession=xyz==; MOODLEID1_=user1",
    );

    jar.clear();
    expect(jar.size).toBe(0);
  });
});
