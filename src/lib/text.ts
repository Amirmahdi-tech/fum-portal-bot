const HTML_NAMED_ENTITIES: Readonly<Record<string, string>> = {
  nbsp: " ",
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  zwnj: "\u200C",
  ndash: "–",
  mdash: "—",
  laquo: "«",
  raquo: "»",
  hellip: "…",
  times: "×",
};

/**
 * Pure-TS CP1256 (windows-1256) mapping for byte range 0x80..0xFF.
 * Used as deterministic fallback when TextDecoder("windows-1256") is unavailable.
 */
const WINDOWS_1256_HIGH_CODEPOINTS: readonly number[] = [
  0x20ac, 0x067e, 0x201a, 0x0192, 0x201e, 0x2026, 0x2020, 0x2021,
  0x02c6, 0x2030, 0x0679, 0x2039, 0x0152, 0x0686, 0x0698, 0x0688,
  0x06af, 0x2018, 0x2019, 0x201c, 0x201d, 0x2022, 0x2013, 0x2014,
  0x06a9, 0x2122, 0x0691, 0x203a, 0x0153, 0x200c, 0x200d, 0x06ba,
  0x00a0, 0x060c, 0x00a2, 0x00a3, 0x00a4, 0x00a5, 0x00a6, 0x00a7,
  0x00a8, 0x00a9, 0x06be, 0x00ab, 0x00ac, 0x00ad, 0x00ae, 0x00af,
  0x00b0, 0x00b1, 0x00b2, 0x00b3, 0x00b4, 0x00b5, 0x00b6, 0x00b7,
  0x00b8, 0x00b9, 0x061b, 0x00bb, 0x00bc, 0x00bd, 0x00be, 0x061f,
  0x06c1, 0x0621, 0x0622, 0x0623, 0x0624, 0x0625, 0x0626, 0x0627,
  0x0628, 0x0629, 0x062a, 0x062b, 0x062c, 0x062d, 0x062e, 0x062f,
  0x0630, 0x0631, 0x0632, 0x0633, 0x0634, 0x0635, 0x0636, 0x00d7,
  0x0637, 0x0638, 0x0639, 0x063a, 0x0640, 0x0641, 0x0642, 0x0643,
  0x00e0, 0x0644, 0x00e2, 0x0645, 0x0646, 0x0647, 0x0648, 0x00e7,
  0x00e8, 0x00e9, 0x00ea, 0x00eb, 0x0649, 0x064a, 0x00ee, 0x00ef,
  0x064b, 0x064c, 0x064d, 0x064e, 0x00f4, 0x064f, 0x0650, 0x00f7,
  0x0651, 0x00f9, 0x0652, 0x00fb, 0x00fc, 0x200e, 0x200f, 0x06d2,
];

/** Converts Persian (۰-۹) and Arabic-Indic (٠-٩) digits to ASCII 0-9. */
export function toEnglishDigits(s: string): string {
  return s.replace(/[\u06F0-\u06F9\u0660-\u0669]/g, (ch) => {
    const code = ch.charCodeAt(0);
    return String(code >= 0x06f0 ? code - 0x06f0 : code - 0x0660);
  });
}

/**
 * Normalizes Persian/Arabic character variants (ي/ى -> ی, ك -> ک), strips
 * tatweel and diacritics, and normalizes NBSP/whitespace while keeping valid
 * intra-word Persian ZWNJ intact.
 */
export function normalizeFa(s: string): string {
  return s
    .replace(/[\u064A\u0649]/g, "\u06CC")
    .replace(/\u0643/g, "\u06A9")
    .replace(/[\u0640\u064B-\u065F\u0670\u200B\u200E\u200F\uFEFF]/g, "")
    .replace(/[\u00A0\u2000-\u200A\u202F\u205F\u3000]/g, " ")
    .replace(/\u200C+/g, "\u200C")
    .replace(/^\u200C+|\u200C+$/g, "")
    .replace(/\s+\u200C\s*/g, " ")
    .replace(/\s*\u200C\s+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

/** Decodes common named and numeric HTML entities in a single pass and trims whitespace. */
export function cleanText(s: string): string {
  const decoded = s.replace(
    /&(?:#(\d+)|#x([0-9a-fA-F]+)|([a-zA-Z]+));/g,
    (match, dec: string | undefined, hex: string | undefined, named: string | undefined) => {
      if (dec !== undefined) {
        const cp = Number.parseInt(dec, 10);
        return isValidUnicodeScalar(cp) ? String.fromCodePoint(cp) : match;
      }
      if (hex !== undefined) {
        const cp = Number.parseInt(hex, 16);
        return isValidUnicodeScalar(cp) ? String.fromCodePoint(cp) : match;
      }
      if (named !== undefined) {
        return HTML_NAMED_ENTITIES[named.toLowerCase()] ?? match;
      }
      return match;
    },
  );
  return decoded.replace(/[\s\u00A0]+/g, " ").trim();
}

function isValidUnicodeScalar(cp: number): boolean {
  return Number.isInteger(cp) && cp > 0 && cp <= 0x10ffff && !(cp >= 0xd800 && cp <= 0xdfff);
}

function bytesToLatin1(bytes: Uint8Array): string {
  let out = "";
  for (let i = 0; i < bytes.length; i++) {
    out += String.fromCharCode(bytes[i]!);
  }
  return out;
}

function decodeWindows1256Fallback(bytes: Uint8Array): string {
  const parts: string[] = [];
  for (let i = 0; i < bytes.length; i++) {
    const b = bytes[i]!;
    const cp = b < 0x80 ? b : WINDOWS_1256_HIGH_CODEPOINTS[b - 0x80]!;
    parts.push(String.fromCharCode(cp));
  }
  return parts.join("");
}

function normalizeCharsetName(raw: string | undefined): string | null {
  if (!raw) return null;
  const cleaned = raw.trim().toLowerCase();
  if (
    cleaned === "windows-1256" ||
    cleaned === "cp1256" ||
    cleaned === "cp-1256" ||
    cleaned === "win1256" ||
    cleaned === "win-1256" ||
    cleaned === "x-cp1256" ||
    cleaned === "x-windows-1256"
  ) {
    return "windows-1256";
  }
  if (cleaned === "utf-8" || cleaned === "utf8") {
    return "utf-8";
  }
  if (cleaned === "latin1" || cleaned === "iso-8859-1" || cleaned === "iso_8859-1") {
    return "iso-8859-1";
  }
  return cleaned;
}

function detectCharset(bytes: Uint8Array, contentType?: string): string {
  if (contentType) {
    const headerMatch = contentType.match(/(?:^|[;\s])charset\s*=\s*["']?\s*([a-zA-Z0-9_-]+)/i);
    const normalized = normalizeCharsetName(headerMatch?.[1]);
    if (normalized) return normalized;
  }

  const head = bytesToLatin1(bytes.subarray(0, 2048));
  const metaRegex = /<meta\b([^>]*)>/gi;
  let metaMatch: RegExpExecArray | null;
  while ((metaMatch = metaRegex.exec(head)) !== null) {
    const attrs = metaMatch[1] ?? "";
    const charsetMatch = attrs.match(/(?:^|[\s;"'])charset\s*=\s*["']?\s*([a-zA-Z0-9_-]+)/i);
    const normalized = normalizeCharsetName(charsetMatch?.[1]);
    if (normalized) return normalized;
  }

  return "utf-8";
}

/**
 * Decodes an HTTP response ArrayBuffer using Content-Type charset or <meta charset>
 * in the first 2048 bytes, supporting UTF-8 and Windows-1256 with a pure-TS fallback.
 */
export function decodeBody(buffer: ArrayBuffer, contentType?: string): string {
  const bytes = new Uint8Array(buffer);
  const charset = detectCharset(bytes, contentType);

  if (charset === "windows-1256") {
    try {
      return new TextDecoder("windows-1256").decode(bytes);
    } catch {
      return decodeWindows1256Fallback(bytes);
    }
  }

  try {
    return new TextDecoder(charset).decode(bytes);
  } catch {
    return new TextDecoder("utf-8").decode(bytes);
  }
}

/** Escapes &, <, >, and " for safe Telegram Bot API HTML messages. */
export function escapeTelegramHtml(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

/**
 * Splits a message into Telegram-safe chunks (<= maxLen) preferring paragraph
 * breaks (\n\n), line breaks (\n), then spaces before falling back to hard cuts.
 */
export function splitTelegramMessage(text: string, maxLen = 4096): string[] {
  if (!Number.isInteger(maxLen) || maxLen <= 0) {
    throw new RangeError("maxLen must be a positive integer");
  }
  if (text.length === 0) {
    return [];
  }
  if (text.length <= maxLen) {
    return [text];
  }

  const chunks: string[] = [];
  let remaining = text;

  while (remaining.length > maxLen) {
    let splitIdx = remaining.lastIndexOf("\n\n", maxLen);
    let delimiterLen = 2;

    if (splitIdx <= 0) {
      splitIdx = remaining.lastIndexOf("\n", maxLen);
      delimiterLen = 1;
    }

    if (splitIdx <= 0) {
      splitIdx = remaining.lastIndexOf(" ", maxLen);
      delimiterLen = 1;
    }

    if (splitIdx <= 0) {
      splitIdx = maxLen;
      delimiterLen = 0;
    }

    chunks.push(remaining.slice(0, splitIdx));
    remaining = remaining.slice(splitIdx + delimiterLen);
  }

  if (remaining.length > 0) {
    chunks.push(remaining);
  }

  return chunks;
}

/**
 * Redacts sensitive HTTP headers (full header line), Telegram bot tokens,
 * Moodle `sesskey` parameters, credential key/value pairs, and explicit literal
 * secrets before logging or surfacing error messages.
 */
export function sanitizeErrorMessage(
  raw: string,
  extraSecrets?: Array<string | null | undefined>,
): string {
  let out = raw
    .replace(
      /\b(cookie|set-cookie|authorization|x-relay-signature|x-telegram-bot-api-secret-token|x-spike-secret)\s*:\s*[^\r\n]+/gi,
      "$1: [REDACTED]",
    )
    .replace(/\bbot\d+:[A-Za-z0-9_-]+/gi, "bot[REDACTED]")
    .replace(/([?&]sesskey=)[^&\s]+/gi, "$1[REDACTED]")
    .replace(
      /(password|passwd|\bpass|token|secret|sesskey)\s*[=:]\s*(?!\[REDACTED\])[^\s&;,\r\n]+/gi,
      "$1=[REDACTED]",
    );

  if (extraSecrets && extraSecrets.length > 0) {
    const normalized = extraSecrets
      .filter((s): s is string => typeof s === "string" && s.length >= 3)
      .sort((a, b) => b.length - a.length);
    for (const secret of normalized) {
      out = out.split(secret).join("[REDACTED]");
    }
  }

  return out;
}
