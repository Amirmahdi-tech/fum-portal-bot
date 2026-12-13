import { UmAuthClient } from "../portal/auth";
import { PortalHttpClient } from "../portal/http";
import { CookieJar } from "../portal/cookie-jar";
import { isPortalError } from "../portal/errors";

export interface Credentials {
  username: string;
  password: string;
}
export interface SealedChange {
  commitment: string;
  key: string;
  iv: string;
  ciphertext: string;
}
export interface DeviceChange {
  deviceId: string;
  version: string;
  envelope: SealedChange;
  confirmed: boolean;
}
export interface AccountControl {
  version: string;
  deviceId: string | null;
  pending?: DeviceChange;
}
export function validCredentials(value: unknown): value is Credentials {
  const c = value as Credentials | null;
  return (
    !!c &&
    typeof c.username === "string" &&
    !!c.username.trim() &&
    c.username === c.username.trim() &&
    c.username.length <= 128 &&
    typeof c.password === "string" &&
    c.password.length > 0 &&
    c.password.length <= 512
  );
}

export const utf8 = new TextEncoder();
export function hex(bytes: ArrayBuffer): string {
  return Array.from(new Uint8Array(bytes), (x) => x.toString(16).padStart(2, "0")).join("");
}
export async function digest(value: string) {
  return hex(await crypto.subtle.digest("SHA-256", utf8.encode(value)));
}

export async function verifyLogin(
  credentials: Credentials,
  target: "pooya" | "vu",
  fetchImpl?: typeof fetch,
) {
  const jar = new CookieJar();
  const auth = new UmAuthClient(new PortalHttpClient(jar, { fetchImpl }), credentials);
  try {
    const result = target === "pooya" ? await auth.ensurePooyaSession() : await auth.ensureVuSession();
    return result.loggedInNow ? "ok" : "AUTH_FAILED";
  } catch (err) {
    return isPortalError(err) ? err.code : "NETWORK";
  }
}
