const TEXT_ENCODER = new TextEncoder();
const TEXT_DECODER = new TextDecoder("utf-8", { fatal: true, ignoreBOM: false });

export type RelayVerifyReason =
  | "BAD_TIMESTAMP"
  | "EXPIRED"
  | "MISSING_NONCE"
  | "BAD_SIGNATURE";

export interface RelayVerifyResult {
  ok: boolean;
  reason?: RelayVerifyReason;
}

function encodeBase64(bytes: Uint8Array): string {
  let binary = "";
  const chunkSize = 0x4000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    const slice = bytes.subarray(i, i + chunkSize);
    binary += String.fromCharCode(...slice);
  }
  return btoa(binary);
}

function decodeBase64(base64: string): Uint8Array<ArrayBuffer> {
  const trimmed = base64.trim();
  if (!trimmed || trimmed.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(trimmed)) {
    throw new Error("Invalid base64 input");
  }
  const binary = atob(trimmed);
  const bytes = new Uint8Array(new ArrayBuffer(binary.length));
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

function bytesToHexLower(bytes: Uint8Array): string {
  let hex = "";
  for (let i = 0; i < bytes.length; i++) {
    hex += bytes[i]!.toString(16).padStart(2, "0");
  }
  return hex;
}

async function importAesGcmKey(base64Key: string, usage: "encrypt" | "decrypt"): Promise<CryptoKey> {
  const keyBytes = decodeBase64(base64Key);
  if (keyBytes.byteLength !== 32) {
    throw new Error(`AES-256-GCM key must be exactly 32 bytes, got ${keyBytes.byteLength}`);
  }
  return crypto.subtle.importKey("raw", keyBytes, { name: "AES-GCM" }, false, [usage]);
}

/** Encrypts a JSON-serializable value with AES-256-GCM and a fresh random 12-byte IV. */
export async function encryptJson<T>(
  value: T,
  base64Key: string,
): Promise<{ ciphertext: string; iv: string }> {
  const key = await importAesGcmKey(base64Key, "encrypt");
  const iv = crypto.getRandomValues(new Uint8Array(new ArrayBuffer(12)));
  const plaintext = TEXT_ENCODER.encode(JSON.stringify(value));
  const encrypted = await crypto.subtle.encrypt({ name: "AES-GCM", iv }, key, plaintext);
  return {
    ciphertext: encodeBase64(new Uint8Array(encrypted)),
    iv: encodeBase64(iv),
  };
}

/** Decrypts an AES-256-GCM ciphertext/IV pair and parses the resulting UTF-8 JSON value. */
export async function decryptJson<T>(
  ciphertext: string,
  iv: string,
  base64Key: string,
): Promise<T> {
  const key = await importAesGcmKey(base64Key, "decrypt");
  const ivBytes = decodeBase64(iv);
  if (ivBytes.byteLength !== 12) {
    throw new Error(`AES-256-GCM IV must be 12 bytes, got ${ivBytes.byteLength}`);
  }
  const cipherBytes = decodeBase64(ciphertext);
  const decrypted = await crypto.subtle.decrypt({ name: "AES-GCM", iv: ivBytes }, key, cipherBytes);
  return JSON.parse(TEXT_DECODER.decode(decrypted)) as T;
}

/**
 * Compares two strings in constant time by hashing both UTF-8 inputs with SHA-256
 * first so input length mismatches never leak or short-circuit.
 */
export async function timingSafeEqualStr(a: string, b: string): Promise<boolean> {
  const [digestA, digestB] = await Promise.all([
    crypto.subtle.digest("SHA-256", TEXT_ENCODER.encode(a)),
    crypto.subtle.digest("SHA-256", TEXT_ENCODER.encode(b)),
  ]);

  const subtle = crypto.subtle as SubtleCrypto & {
    timingSafeEqual?: (x: ArrayBuffer | ArrayBufferView, y: ArrayBuffer | ArrayBufferView) => boolean;
  };
  if (typeof subtle.timingSafeEqual === "function") {
    return subtle.timingSafeEqual(digestA, digestB);
  }

  const bytesA = new Uint8Array(digestA);
  const bytesB = new Uint8Array(digestB);
  let diff = 0;
  for (let i = 0; i < bytesA.length; i++) {
    diff |= bytesA[i]! ^ bytesB[i]!;
  }
  return diff === 0;
}

/** Signs `${timestamp}.${nonce}.${body}` with HMAC-SHA256 and returns lowercase hex. */
export async function signRelayPayload(
  secret: string,
  timestamp: string,
  nonce: string,
  body: string,
): Promise<string> {
  if (!secret) {
    throw new Error("Relay HMAC secret must not be empty");
  }
  const key = await crypto.subtle.importKey(
    "raw",
    TEXT_ENCODER.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const payload = TEXT_ENCODER.encode(`${timestamp}.${nonce}.${body}`);
  const signature = await crypto.subtle.sign("HMAC", key, payload);
  return bytesToHexLower(new Uint8Array(signature));
}

/**
 * Verifies Pull-Relay HMAC-SHA256 request headers with timestamp skew protection
 * (default +-300_000 ms) and constant-time signature validation.
 */
export async function verifyRelaySignature(
  secret: string,
  timestamp: string,
  nonce: string,
  body: string,
  signature: string,
  nowMs: number = Date.now(),
  maxSkewMs: number = 300_000,
): Promise<RelayVerifyResult> {
  if (!/^\d+$/.test(timestamp)) {
    return { ok: false, reason: "BAD_TIMESTAMP" };
  }
  const tsMs = Number(timestamp);
  if (!Number.isSafeInteger(tsMs)) {
    return { ok: false, reason: "BAD_TIMESTAMP" };
  }

  if (!nonce || nonce.trim().length === 0) {
    return { ok: false, reason: "MISSING_NONCE" };
  }

  if (Math.abs(nowMs - tsMs) > maxSkewMs) {
    return { ok: false, reason: "EXPIRED" };
  }

  if (!secret || !signature) {
    return { ok: false, reason: "BAD_SIGNATURE" };
  }

  const expected = await signRelayPayload(secret, timestamp, nonce, body);
  const valid = await timingSafeEqualStr(signature, expected);
  return valid ? { ok: true } : { ok: false, reason: "BAD_SIGNATURE" };
}
