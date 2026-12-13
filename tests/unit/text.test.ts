import { describe, expect, it, vi } from "vitest";
import {
  cleanText,
  decodeBody,
  escapeTelegramHtml,
  normalizeFa,
  sanitizeErrorMessage,
  splitTelegramMessage,
  toEnglishDigits,
} from "../../src/lib/text";

describe("Persian digit & text normalization", () => {
  it("converts Persian and Arabic-Indic digits to English ASCII digits", () => {
    expect(toEnglishDigits("۱۴۰۵/۰۹/۲۴ - ١٩.٢٥")).toBe("1405/09/24 - 19.25");
    expect(toEnglishDigits("۰۱۲۳۴۵۶۷۸۹٠١٢٣٤٥٦٧٨٩")).toBe("01234567890123456789");
    expect(toEnglishDigits("abc 123")).toBe("abc 123");
  });

  it("normalizes Arabic ي/ى and ك to Persian ی and ک, strips tatweel/diacritics, and preserves ZWNJ", () => {
    expect(normalizeFa("هفته زوج - سلف ياس")).toBe("هفته زوج - سلف یاس");
    expect(normalizeFa("كلاس برنامه‌سازي\u0640\u064E\u0650")).toBe("کلاس برنامه‌سازی");
    expect(normalizeFa("موسیقى")).toBe("موسیقی");
    expect(normalizeFa("سه‌شنبه\u00A0 ۱۴:۳۰   ساعت\u200C ۴")).toBe("سه‌شنبه ۱۴:۳۰ ساعت ۴");
    expect(normalizeFa("  می‌شود  ")).toBe("می‌شود");
  });

  it("decodes HTML entities without double-unescaping and normalizes whitespace", () => {
    expect(cleanText("  سلام&nbsp;&nbsp;دنیا &amp; &lt;b&gt;&quot;تست&quot;&#39;  ")).toBe(
      "سلام دنیا & <b>\"تست\"'",
    );
    expect(cleanText("&#1740;&#x06A9; &amp;lt;tag&amp;gt;")).toBe("یک &lt;tag&gt;");
  });
});

describe("decodeBody (UTF-8 & Windows-1256 charset detection + fallback)", () => {
  // Raw windows-1256 bytes for "هفته زوج - سلف ياس" (0xED = Arabic ي -> normalized later by normalizeFa)
  const sampleWin1256Bytes = new Uint8Array([
    0xe5, 0xdd, 0xca, 0xe5, 0x20, 0xd2, 0xe6, 0xcc, 0x20, 0x2d, 0x20, 0xd3, 0xe1, 0xdd, 0x20, 0xed,
    0xc7, 0xd3,
  ]);

  // All Persian-relevant CP1256 bytes mentioned in spec:
  // 0x81=پ, 0x8D=چ, 0x8E=ژ, 0x90=گ, 0x98=ک, 0xDF=ك, 0xEC=ى, 0xED=ي, 0xCC=ج, 0xE5=ه, 0xDD=ف, 0xCA=ت, 0xD2=ز, 0xE6=و, 0xD3=س, 0xE1=ل, 0xC7=ا
  const persianCp1256Bytes = new Uint8Array([
    0x81, 0x8d, 0x8e, 0x90, 0x98, 0xdf, 0xec, 0xed, 0xcc, 0xe5, 0xdd, 0xca, 0xd2, 0xe6, 0xd3, 0xe1,
    0xc7,
  ]);
  const expectedPersianCp1256 = "پچژگکكىيجهفتزوسلا";

  it("decodes windows-1256 bytes via Content-Type header and normalizes to exact Persian UTF-8", () => {
    const decoded = decodeBody(sampleWin1256Bytes.buffer, "text/html; charset=windows-1256");
    expect(decoded).toBe("هفته زوج - سلف ياس");
    expect(normalizeFa(decoded)).toBe("هفته زوج - سلف یاس");

    const decodedLetters = decodeBody(persianCp1256Bytes.buffer, "text/html; charset=cp1256");
    expect(decodedLetters).toBe(expectedPersianCp1256);
    expect(normalizeFa(decodedLetters)).toBe("پچژگککییجهفتزوسلا");
  });

  it("detects charset from <meta> tag within first 2048 bytes when Content-Type omits charset", () => {
    const head = new TextEncoder().encode(
      '<html><head><meta http-equiv="Content-Type" content="text/html; charset=windows-1256"></head><body>',
    );
    const tail = new TextEncoder().encode("</body></html>");
    const combined = new Uint8Array(head.length + sampleWin1256Bytes.length + tail.length);
    combined.set(head, 0);
    combined.set(sampleWin1256Bytes, head.length);
    combined.set(tail, head.length + sampleWin1256Bytes.length);

    const decoded = decodeBody(combined.buffer, "text/html");
    expect(decoded).toContain("هفته زوج - سلف ياس");

    const metaCharsetHtml = new Uint8Array([
      ...new TextEncoder().encode('<meta charset="windows-1256">'),
      ...persianCp1256Bytes,
    ]);
    expect(decodeBody(metaCharsetHtml.buffer)).toContain(expectedPersianCp1256);
  });

  it("falls back to pure-TS 128-byte windows-1256 table if TextDecoder('windows-1256') is unavailable", () => {
    const OriginalTextDecoder = TextDecoder;
    const StubDecoder = vi.fn(function (
      this: unknown,
      label?: string,
      options?: ConstructorParameters<typeof TextDecoder>[1],
    ) {
      if (label && label.toLowerCase().includes("1256")) {
        throw new RangeError("windows-1256 unsupported");
      }
      return new OriginalTextDecoder(label, options);
    }) as unknown as typeof TextDecoder;

    vi.stubGlobal("TextDecoder", StubDecoder);
    try {
      const allHighBytes = new Uint8Array(128);
      for (let i = 0; i < 128; i++) {
        allHighBytes[i] = 0x80 + i;
      }
      const fallbackResult = decodeBody(allHighBytes.buffer, "text/html; charset=windows-1256");
      const nativeResult = new OriginalTextDecoder("windows-1256").decode(allHighBytes);
      expect(fallbackResult).toBe(nativeResult);

      const sampleFallback = decodeBody(
        sampleWin1256Bytes.buffer,
        "text/html; charset=windows-1256",
      );
      expect(normalizeFa(sampleFallback)).toBe("هفته زوج - سلف یاس");
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("defaults to UTF-8 when no charset is specified", () => {
    const utf8 = new TextEncoder().encode("هفته زوج - سلف یاس");
    expect(decodeBody(utf8.buffer)).toBe("هفته زوج - سلف یاس");
  });
});

describe("Telegram HTML escaping & message chunking", () => {
  it("escapes &, <, >, and double quotes for Telegram HTML parse mode", () => {
    expect(escapeTelegramHtml('<a href="x">A & B</a>')).toBe(
      "&lt;a href=&quot;x&quot;&gt;A &amp; B&lt;/a&gt;",
    );
    expect(escapeTelegramHtml("تکلیف '۱' > ۰")).toBe("تکلیف '۱' &gt; ۰");
  });

  it("splits 9000-char text preferentially on \\n\\n, \\n, then space with every chunk <= 4096", () => {
    const lines = Array.from({ length: 180 }, (_, idx) => `سطر شماره ${idx + 1}: ` + "الف".repeat(35));
    const longText = lines.join("\n");
    expect(longText.length).toBeGreaterThan(8500);

    const chunks = splitTelegramMessage(longText);
    expect(chunks.length).toBeGreaterThanOrEqual(3);
    for (const chunk of chunks) {
      expect(chunk.length).toBeLessThanOrEqual(4096);
      expect(chunk.length).toBeGreaterThan(0);
    }
    // Every single line must be preserved intact without mid-line cuts
    const rejoinedLines = chunks.join("\n").split("\n");
    expect(rejoinedLines).toEqual(lines);
  });

  it("prefers paragraph boundary \\n\\n over \\n and space", () => {
    const para1 = "A".repeat(2500);
    const para2 = "B".repeat(1500) + "\n" + "C".repeat(1000);
    const text = `${para1}\n\n${para2}`;
    const chunks = splitTelegramMessage(text, 4096);
    expect(chunks).toEqual([para1, para2]);
  });

  it("hard-cuts a single huge token exceeding maxLen without losing characters", () => {
    const huge = "X".repeat(9000);
    const chunks = splitTelegramMessage(huge, 4096);
    expect(chunks).toHaveLength(3);
    expect(chunks.map((c) => c.length)).toEqual([4096, 4096, 808]);
    expect(chunks.join("")).toBe(huge);
  });

  it("handles short/empty strings and invalid maxLen", () => {
    expect(splitTelegramMessage("سلام")).toEqual(["سلام"]);
    expect(splitTelegramMessage("")).toEqual([]);
    expect(() => splitTelegramMessage("abc", 0)).toThrow();
  });
});

describe("sanitizeErrorMessage", () => {
  it("redacts full multi-cookie headers, auth/secret headers, Telegram bot tokens, sesskey, credentials, and extraSecrets", () => {
    const multiCookie = "Request failed\nCookie: A=1; MoodleSession=SECRET; PHPSESSID=XYZ\nnext line";
    const redactedCookie = sanitizeErrorMessage(multiCookie);
    expect(redactedCookie).toBe("Request failed\nCookie: [REDACTED]\nnext line");
    expect(redactedCookie).not.toContain("MoodleSession");
    expect(redactedCookie).not.toContain("SECRET");
    expect(redactedCookie).not.toContain("PHPSESSID");
    expect(redactedCookie).not.toContain("XYZ");

    const headersAndTokens = [
      "Set-Cookie: UM_SSO=tok1; Path=/; HttpOnly",
      "Authorization: Bearer eyJhbGciOi.secret.sig",
      "X-Relay-Signature: deadbeef1234",
      "X-Telegram-Bot-Api-Secret-Token: tg-wh-sec",
      "X-Spike-Secret: spike-sec",
      "POST https://api.telegram.org/bot123456:ABC_SECRET-99/sendMessage failed",
      "GET https://vu.um.ac.ir/lib/ajax/service.php?sesskey=sk_live_777&info=test",
      "password=MyPass!1 token: tok_val_2, secret=sec_val_3",
      "leaked literal EXPLICIT_KEY_999",
    ].join("\n");

    const sanitized = sanitizeErrorMessage(headersAndTokens, ["EXPLICIT_KEY_999", null, undefined]);
    expect(sanitized).toContain("Set-Cookie: [REDACTED]");
    expect(sanitized).toContain("Authorization: [REDACTED]");
    expect(sanitized).toContain("X-Relay-Signature: [REDACTED]");
    expect(sanitized).toContain("X-Telegram-Bot-Api-Secret-Token: [REDACTED]");
    expect(sanitized).toContain("X-Spike-Secret: [REDACTED]");
    expect(sanitized).toContain("https://api.telegram.org/bot[REDACTED]/sendMessage");
    expect(sanitized).toContain("?sesskey=[REDACTED]&info=test");
    expect(sanitized).toContain("password=[REDACTED]");
    expect(sanitized).toContain("token=[REDACTED]");
    expect(sanitized).toContain("secret=[REDACTED]");
    expect(sanitized).toContain("leaked literal [REDACTED]");

    for (const leaked of [
      "tok1",
      "eyJhbGciOi",
      "deadbeef1234",
      "tg-wh-sec",
      "spike-sec",
      "123456:ABC_SECRET-99",
      "sk_live_777",
      "MyPass!1",
      "tok_val_2",
      "sec_val_3",
      "EXPLICIT_KEY_999",
    ]) {
      expect(sanitized).not.toContain(leaked);
    }
  });
});
