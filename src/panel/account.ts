import { DELIVERY_LOCK } from "../db/outbox";
import { BotRepository, LOG_AGE_MS } from "../db/repository";
import { decryptJson, encryptJson } from "../lib/crypto";
import type { TransportMode } from "../types/domain";
import { digest, validCredentials, verifyLogin, type Credentials, type SealedChange } from "./shared";

interface Account {
  version: string;
  direct_secret: string | null;
  device_id: string | null;
  updated_at: number | null;
}
interface Change extends Omit<Account, "updated_at"> {
  mode: TransportMode;
  envelope: string | null;
  changed: number;
  confirmed: number;
  expires_at: number;
}
interface Device {
  fingerprint: string;
  public_key: string;
}
export class PanelError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
  ) {
    super(code);
  }
}
function requireField(ok: unknown, code = "INVALID"): asserts ok {
  if (!ok) throw new PanelError(400, code);
}
export function readAccount(db: D1Database) {
  return db
    .prepare("SELECT * FROM portal_account WHERE id=1")
    .first<Account>()
    .then((row) => {
      if (!row) throw new Error("Account migration missing");
      return row;
    });
}
export function pendingChange(db: D1Database, now: number) {
  return db.prepare("SELECT * FROM account_change WHERE expires_at>?").bind(now).first<Change>();
}
export function pairedDevice(db: D1Database) {
  return db.prepare("SELECT fingerprint,public_key FROM relay_devices WHERE paired=1").first<Device>();
}
export async function directCredentials(env: Env, account: Account): Promise<Credentials | null> {
  if (account.version === "0")
    return env.UM_USERNAME && env.UM_PASSWORD
      ? { username: env.UM_USERNAME, password: env.UM_PASSWORD }
      : null;
  if (!account.direct_secret) return null;
  const box = JSON.parse(account.direct_secret);
  const data = await decryptJson<Credentials>(box.ciphertext, box.iv, env.SESSION_ENC_KEY);
  if (!validCredentials(data)) throw new Error("Invalid stored account");
  return data;
}
export async function cleanupPanel(db: D1Database, now: number) {
  await db.batch([
    db.prepare("DELETE FROM panel_sessions WHERE expires_at<=?").bind(now),
    db.prepare("DELETE FROM account_change WHERE expires_at<=?").bind(now),
    db.prepare("DELETE FROM relay_devices WHERE paired=0 AND expires_at<=?").bind(now),
    db.prepare("DELETE FROM runtime_logs WHERE created_at<?").bind(now - LOG_AGE_MS),
  ]);
}

// Serialize promotion with direct sync, transport changes and incoming relay results.
export async function withRelayLock<T>(repo: BotRepository, now: number, run: () => Promise<T>) {
  const owner = crypto.randomUUID();
  if (!(await repo.acquireLock("relay_ingest", owner, 180_000, now))) throw new PanelError(409, "BUSY");
  try {
    return await run();
  } finally {
    await repo.releaseLock("relay_ingest", owner);
  }
}

export async function withSyncLock<T>(repo: BotRepository, now: number, run: () => Promise<T>) {
  const owner = crypto.randomUUID();
  if (!(await repo.acquireLock("portal_sync", owner, 180_000, now))) throw new PanelError(409, "BUSY");
  try {
    return await withRelayLock(repo, now, run);
  } finally {
    await repo.releaseLock("portal_sync", owner);
  }
}

async function activate(env: Env, repo: BotRepository, item: Change, reset: boolean, now: number) {
  if (reset && !item.confirmed) throw new PanelError(409, "CONFIRM");
  const db = env.DB;
  const statements = [
    // A credential refresh for the same account must not orphan pending alerts.
    reset
      ? db.prepare("DELETE FROM alert_outbox")
      : db.prepare("UPDATE alert_outbox SET account_version=? WHERE account_version=(SELECT version FROM portal_account WHERE id=1)")
          .bind(item.version),
    db
      .prepare("UPDATE portal_account SET version=?, direct_secret=?, device_id=?, updated_at=? WHERE id=1")
      .bind(item.version, item.direct_secret, item.device_id, now),
    db.prepare("DELETE FROM encrypted_sessions"),
    db.prepare("DELETE FROM account_change"),
    db.prepare("DELETE FROM settings WHERE key='adminPendingAction'"),
  ];
  if (reset) {
    for (const table of [
      "vu_items",
      "vu_courses",
      "pooya_schedule",
      "pooya_grades",
      "pooya_attendance",
      "pooya_food_menu",
      "pooya_food_reservations",
      "pooya_term_state",
      "sent_alerts",
      "job_schedule",
      "sync_success",
    ]) {
      statements.push(db.prepare("DELETE FROM " + table));
    }
    statements.push(
      db.prepare(`DELETE FROM settings WHERE key IN
      ('gradesInitialized','attendanceInitialized','foodInitialized','foodExpiredOn','scheduleInitialized','parityOverride')`),
    );
  }
  const owner = crypto.randomUUID();
  if (!(await repo.acquireLock(DELIVERY_LOCK, owner, 180_000, now))) throw new PanelError(409, "BUSY");
  try {
    await db.batch(statements);
  } finally {
    await repo.releaseLock(DELIVERY_LOCK, owner);
  }
  await repo.appendLog(
    "info",
    "account",
    reset ? "حساب جدید فعال شد و داده‌های درسی از نو دریافت می‌شوند" : "اطلاعات ورود به‌روز شد",
    undefined,
    now,
    "account",
  );
}

export async function changeAccount(
  env: Env,
  repo: BotRepository,
  body: Record<string, unknown>,
  now: number,
  fetchImpl?: typeof fetch,
) {
  return withSyncLock(repo, now, async () => {
    const db = env.DB;
    const settings = await repo.getSettings();
    const mode = settings.transportMode;
    const account = await readAccount(db);
    if (body.mode !== mode || body.previous !== account.version || (await pendingChange(db, now))) {
      throw new PanelError(409, "STALE");
    }
    const version = body.version;
    requireField(
      typeof version === "string" && /^[a-f0-9-]{36}$/.test(version) && version !== account.version,
    );
    const change: Change = {
      version,
      mode,
      direct_secret: null,
      device_id: null,
      envelope: null,
      changed: 0,
      confirmed: body.confirm === true ? 1 : 0,
      expires_at: now + 30 * 60_000,
    };
    if (mode !== "DIRECT") {
      const device = await pairedDevice(db);
      if (!device || device.fingerprint !== body.deviceId) throw new PanelError(409, "PAIR");
      const box = body.envelope as SealedChange;
      requireField(
        box &&
          [box.key, box.iv, box.ciphertext, box.commitment].every(
            (s) => typeof s === "string" && /^[a-zA-Z0-9+/]+=*$/.test(s),
          ) &&
          box.iv.length === 16 &&
          box.key.length === 512 &&
          box.commitment.length === 44,
      );
      change.device_id = device.fingerprint;
      change.envelope = JSON.stringify({
        commitment: box.commitment,
        key: box.key,
        iv: box.iv,
        ciphertext: box.ciphertext,
      });
    }
    if (mode !== "PULL_RELAY") {
      const c = body.credentials;
      requireField(validCredentials(c));
      const previous = await directCredentials(env, account);
      change.changed = previous
        ? Number(previous.username !== c.username)
        : Number(
            mode === "DIRECT" &&
              (account.version !== "0" ||
                settings.scheduleInitialized ||
                settings.gradesInitialized ||
                settings.foodInitialized ||
                settings.attendanceInitialized ||
                !!(await db.prepare("SELECT 1 FROM vu_courses LIMIT 1").first())),
          );
      if (change.changed && !change.confirmed) throw new PanelError(409, "CONFIRM");
      if (!(await repo.acquireLock("account_attempt", version, 60_000, now)))
        throw new PanelError(429, "WAIT");
      const result = await verifyLogin(c, "vu", fetchImpl);
      if (result !== "ok") {
        await repo.appendLog(
          "error",
          "account",
          "ورود آزمایشی به دانشگاه تأیید نشد",
          { code: result },
          now,
          "account",
        );
        throw new PanelError(422, result);
      }
      change.direct_secret = JSON.stringify(
        await encryptJson({ username: c.username, password: c.password }, env.SESSION_ENC_KEY),
      );
    } else {
      requireField(body.credentials === undefined);
      if (account.version !== "0" && account.device_id !== change.device_id) {
        change.changed = 1;
        if (!change.confirmed) throw new PanelError(409, "CONFIRM");
      }
      if (!(await repo.acquireLock("account_attempt", version, 60_000, now)))
        throw new PanelError(429, "WAIT");
    }
    if (mode === "DIRECT") {
      await activate(env, repo, change, !!change.changed, now);
      return { state: "active" };
    }
    await db
      .prepare("INSERT OR REPLACE INTO account_change VALUES(1,?,?,?,?,?,?,?,?)")
      .bind(
        version,
        mode,
        change.direct_secret,
        change.device_id,
        change.envelope,
        change.changed,
        change.confirmed,
        change.expires_at,
      )
      .run();
    await repo.appendLog("info", "account", "تغییر حساب منتظر تأیید دستگاه است", undefined, now, "account");
    return { state: "waiting" };
  });
}

export async function deviceAction(
  env: Env,
  repo: BotRepository,
  data: Record<string, unknown>,
  now: number,
) {
  const db = env.DB;
  if (data.action === "register") {
    const key = data.publicKey;
    requireField(typeof key === "string" && /^[a-zA-Z0-9+/=]{500,800}$/.test(key));
    const rsa = await crypto.subtle.importKey(
      "spki",
      Uint8Array.from(atob(key), (c) => c.charCodeAt(0)),
      { name: "RSA-OAEP", hash: "SHA-256" },
      false,
      ["encrypt"],
    );
    requireField((rsa.algorithm as unknown as { modulusLength: number }).modulusLength === 3072);
    const fingerprint = await digest(key);
    if ((await pairedDevice(db))?.fingerprint === fingerprint) return { ok: true, paired: true };
    await db.batch([
      db.prepare("DELETE FROM relay_devices WHERE paired=0"),
      db.prepare("INSERT OR IGNORE INTO relay_devices VALUES(?,?,?,0)").bind(fingerprint, key, now + 600_000),
    ]);
    return { ok: true };
  }
  requireField(data.action === "verified");
  return withSyncLock(repo, now, async () => {
    const pending = await pendingChange(db, now);
    if (
      !pending ||
      pending.version !== data.version ||
      data.deviceId !== pending.device_id ||
      (await pairedDevice(db))?.fingerprint !== pending.device_id ||
      (await repo.getSettings()).transportMode !== pending.mode
    )
      throw new PanelError(409, "STALE");
    // Only the holder of the paired private key can recover the receipt in the sealed payload.
    const expected = JSON.parse(pending.envelope!).commitment;
    const proof =
      typeof data.proof === "string" && data.proof.length === 36
        ? btoa(
            String.fromCharCode(
              ...new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(data.proof))),
            ),
          )
        : null;
    if (!proof || proof !== expected) throw new PanelError(403, "DEVICE");
    const reset = !!pending.changed || data.changed === true;
    if (data.status !== "ok" || typeof data.changed !== "boolean" || (reset && !pending.confirmed)) {
      await db.prepare("DELETE FROM account_change").run();
      const code = data.status === "CONFIRM" || (reset && !pending.confirmed) ? "CONFIRM" : "FAILED";
      await repo.appendLog(
        "error",
        "account",
        code === "CONFIRM"
          ? "تغییر نام کاربری نیاز به تأیید پاک شدن داده‌ها دارد"
          : "دستگاه ورود به دانشگاه را تأیید نکرد",
        { code },
        now,
        "account",
      );
      return { ok: true, active: false };
    }
    await activate(env, repo, pending, reset, now);
    return { ok: true, active: true };
  });
}

export async function manageChange(
  env: Env,
  repo: BotRepository,
  action: string,
  body: Record<string, unknown>,
  now: number,
) {
  return withSyncLock(repo, now, async () => {
    const db = env.DB;
    if (action === "cancel") {
      requireField(typeof body.version === "string");
      const res = await db.prepare("DELETE FROM account_change WHERE version=?").bind(body.version).run();
      if (!res.meta.changes) throw new PanelError(409, "STALE");
      await repo.appendLog("info", "account", "تغییر حساب لغو شد", undefined, now, "account");
    } else {
      if (await pendingChange(db, now)) throw new PanelError(409, "BUSY");
      const code = body.code;
      requireField(typeof code === "string" && /^[a-f0-9]{12}$/.test(code));
      const match = await db
        .prepare(
          "SELECT fingerprint FROM relay_devices WHERE paired=0 AND expires_at>? AND substr(fingerprint,1,12)=?",
        )
        .bind(now, code)
        .first<string>("fingerprint");
      if (!match) throw new PanelError(400, "PAIR");
      await db.batch([
        db.prepare("DELETE FROM relay_devices WHERE paired=1"),
        db.prepare("UPDATE relay_devices SET paired=1,expires_at=NULL WHERE fingerprint=?").bind(match),
      ]);
      await repo.appendLog("info", "account", "دستگاه رله به پنل وصل شد", undefined, now, "account");
    }
    return { ok: true };
  });
}
