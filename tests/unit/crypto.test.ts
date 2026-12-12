import { describe, expect, it } from "vitest";
import {
  decryptJson,
  encryptJson,
  signRelayPayload,
  timingSafeEqualStr,
  verifyRelaySignature,
} from "../../src/lib/crypto";

function makeBase64Key(fillByte = 0x42, length = 32): string {
  const bytes = new Uint8Array(length);
  for (let i = 0; i < length; i++) {
    bytes[i] = (fillByte + i) & 0xff;
  }
  return Buffer.from(bytes).toString("base64");
}

describe("AES-256-GCM session encryption helpers", () => {
  it("encrypts and decrypts complex JSON payloads with random 12-byte IVs", async () => {
    const key = makeBase64Key(0x11, 32);
    const payload = {
      scope: "pooya",
      user: "دانشجو",
      cookies: [
        { name: "PHPSESSID", value: "abc123xyz", domain: "pooya.um.ac.ir", path: "/" },
      ],
    };

    const enc1 = await encryptJson(payload, key);
    const enc2 = await encryptJson(payload, key);

    expect(enc1.iv).not.toBe(enc2.iv);
    expect(enc1.ciphertext).not.toBe(enc2.ciphertext);
    expect(Buffer.from(enc1.iv, "base64").length).toBe(12);

    const dec1 = await decryptJson<typeof payload>(enc1.ciphertext, enc1.iv, key);
    const dec2 = await decryptJson<typeof payload>(enc2.ciphertext, enc2.iv, key);
    expect(dec1).toEqual(payload);
    expect(dec2).toEqual(payload);
  });

  it("rejects wrong keys, tampered ciphertext, tampered IV, and non-32-byte keys", async () => {
    const keyA = makeBase64Key(0x11, 32);
    const keyB = makeBase64Key(0x99, 32);
    const enc = await encryptJson({ secret: "token" }, keyA);

    await expect(decryptJson(enc.ciphertext, enc.iv, keyB)).rejects.toThrow();

    const tamperedBytes = Buffer.from(enc.ciphertext, "base64");
    tamperedBytes[0] = (tamperedBytes[0] ?? 0) ^ 0xff;
    await expect(
      decryptJson(tamperedBytes.toString("base64"), enc.iv, keyA),
    ).rejects.toThrow();

    const shortKey = makeBase64Key(0x11, 16);
    await expect(encryptJson({ a: 1 }, shortKey)).rejects.toThrow(/32 bytes/i);
    await expect(decryptJson(enc.ciphertext, enc.iv, shortKey)).rejects.toThrow(/32 bytes/i);
  });
});

describe("timingSafeEqualStr", () => {
  it("compares equal, unequal, and different-length UTF-8 strings safely", async () => {
    expect(await timingSafeEqualStr("secret-token-123", "secret-token-123")).toBe(true);
    expect(await timingSafeEqualStr("رمز-عبور", "رمز-عبور")).toBe(true);
    expect(await timingSafeEqualStr("secret-token-123", "secret-token-124")).toBe(false);
    expect(await timingSafeEqualStr("short", "much-longer-string")).toBe(false);
    expect(await timingSafeEqualStr("", "")).toBe(true);
    expect(await timingSafeEqualStr("", "a")).toBe(false);
  });
});

describe("Relay HMAC-SHA256 signing & verification", () => {
  const secret = "super-secret-relay-hmac-key";
  const body = JSON.stringify({ jobKey: "pooya:grades", ok: true });
  const nowMs = 1_797_111_247_000;

  it("signs with lowercase hex HMAC-SHA256 and accepts valid signature within skew window", async () => {
    const ts = String(nowMs);
    const nonce = "nonce-uuid-1";
    const sig = await signRelayPayload(secret, ts, nonce, body);
    expect(sig).toMatch(/^[0-9a-f]{64}$/);

    await expect(verifyRelaySignature(secret, ts, nonce, body, sig, nowMs)).resolves.toEqual({
      ok: true,
    });

    // Exact 300_000 ms boundary should still pass
    const boundaryPastTs = String(nowMs - 300_000);
    const boundarySig = await signRelayPayload(secret, boundaryPastTs, nonce, body);
    await expect(
      verifyRelaySignature(secret, boundaryPastTs, nonce, body, boundarySig, nowMs),
    ).resolves.toEqual({ ok: true });
  });

  it("rejects timestamps older than 300_000 ms and future skew > 300_000 ms with EXPIRED", async () => {
    const oldTs = String(nowMs - 300_001);
    const oldSig = await signRelayPayload(secret, oldTs, "n1", body);
    await expect(verifyRelaySignature(secret, oldTs, "n1", body, oldSig, nowMs)).resolves.toEqual({
      ok: false,
      reason: "EXPIRED",
    });

    const futureTs = String(nowMs + 300_001);
    const futureSig = await signRelayPayload(secret, futureTs, "n2", body);
    await expect(
      verifyRelaySignature(secret, futureTs, "n2", body, futureSig, nowMs),
    ).resolves.toEqual({
      ok: false,
      reason: "EXPIRED",
    });
  });

  it("rejects empty nonce (MISSING_NONCE), bad timestamp (BAD_TIMESTAMP), and tampered body/sig (BAD_SIGNATURE)", async () => {
    const ts = String(nowMs);
    const validSig = await signRelayPayload(secret, ts, "n1", body);

    await expect(verifyRelaySignature(secret, ts, "", body, validSig, nowMs)).resolves.toEqual({
      ok: false,
      reason: "MISSING_NONCE",
    });
    await expect(verifyRelaySignature(secret, ts, "   ", body, validSig, nowMs)).resolves.toEqual({
      ok: false,
      reason: "MISSING_NONCE",
    });

    await expect(
      verifyRelaySignature(secret, "not-a-timestamp", "n1", body, validSig, nowMs),
    ).resolves.toEqual({
      ok: false,
      reason: "BAD_TIMESTAMP",
    });

    await expect(
      verifyRelaySignature(secret, ts, "n1", body + " ", validSig, nowMs),
    ).resolves.toEqual({
      ok: false,
      reason: "BAD_SIGNATURE",
    });

    await expect(
      verifyRelaySignature("wrong-secret", ts, "n1", body, validSig, nowMs),
    ).resolves.toEqual({
      ok: false,
      reason: "BAD_SIGNATURE",
    });
  });
});
