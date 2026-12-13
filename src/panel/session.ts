import { timingSafeEqualStr } from "../lib/crypto";
import { digest, hex, utf8 } from "./shared";

const TTL = 600_000;
async function mac(key: Uint8Array<ArrayBuffer>, data: string) {
  const secret = await crypto.subtle.importKey("raw", key, { name: "HMAC", hash: "SHA-256" }, false, [
    "sign",
  ]);
  return crypto.subtle.sign("HMAC", secret, utf8.encode(data));
}

// Exchange one short-lived, Telegram-signed launch for a memory-only bearer.
// Store only digests. A second exchange cannot mint a second session.
export async function openPanel(env: Env, raw: unknown, now: number) {
  if (typeof raw !== "string" || !env.TG_BOT_TOKEN || !env.ALLOWED_CHAT_ID) return null;
  const data = new URLSearchParams(raw);
  const hash = data.get("hash");
  const time = Number(data.get("auth_date")) * 1000;
  if (
    !hash ||
    !/^[0-9a-f]{64}$/.test(hash) ||
    !Number.isSafeInteger(time) ||
    time > now + 30_000 ||
    now - time > 300_000
  )
    return null;
  const keys = [...data.keys()];
  if (new Set(keys).size !== keys.length) return null;
  const check = keys
    .filter((k) => k !== "hash")
    .sort()
    .map((k) => k + "=" + data.get(k))
    .join("\n");
  const key = await mac(utf8.encode("WebAppData"), env.TG_BOT_TOKEN);
  if (!(await timingSafeEqualStr(hex(await mac(new Uint8Array(key), check)), hash))) return null;
  let user;
  try {
    user = JSON.parse(data.get("user") ?? "null");
  } catch {
    return null;
  }
  if (!Number.isSafeInteger(user?.id) || user.id <= 0 || String(user.id) !== env.ALLOWED_CHAT_ID.trim())
    return null;
  const token = hex(crypto.getRandomValues(new Uint8Array(32)).buffer);
  const result = await env.DB.prepare("INSERT OR IGNORE INTO panel_sessions VALUES(?, ?, ?, ?)")
    .bind(hash, await digest(token), String(user.id), now + TTL)
    .run();
  return result.meta.changes === 1
    ? { token, firstName: typeof user.first_name === "string" ? user.first_name.slice(0, 30) : "" }
    : null;
}

export async function panelOwner(request: Request, env: Env, now: number) {
  const token = /^Bearer ([a-f0-9]{64})$/.exec(request.headers.get("Authorization") ?? "")?.[1];
  return (
    !!token &&
    !!(await env.DB.prepare("SELECT 1 FROM panel_sessions WHERE token_hash=? AND owner=? AND expires_at>?")
      .bind(await digest(token), env.ALLOWED_CHAT_ID.trim(), now)
      .first())
  );
}
