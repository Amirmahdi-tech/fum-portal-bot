import { BotRepository } from "../db/repository";
import { SnapshotRepository } from "../db/snapshots";
import { decryptJson, encryptJson } from "../lib/crypto";
import { startOfIranianWeekIso } from "../lib/jalali";
import { resolveCurrentParity } from "../scheduler/reminders";
import { digest, hex } from "./shared";

// Only called after panelOwner verifies a signed Telegram launch.
export async function plannerKey(env: Env, now: number, revoke: boolean) {
  if (revoke) {
    await env.DB.prepare("DELETE FROM planner_access").run();
    return { revoked: true };
  }
  const token = hex(crypto.getRandomValues(new Uint8Array(32)).buffer);
  const expires = now + 30 * 86400000;
  await env.DB.prepare(
    `INSERT OR REPLACE INTO planner_access
    SELECT 1, ?, version, ?, ? FROM portal_account WHERE id=1`,
  )
    .bind(env.ALLOWED_CHAT_ID.trim(), await digest(token), expires)
    .run();
  return { token, expires };
}

const headers = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "Authorization, Content-Type, If-Match",
  "Access-Control-Allow-Methods": "GET, PUT, OPTIONS",
  "Cache-Control": "no-store",
  "X-Content-Type-Options": "nosniff",
};
function respond(body: unknown, status = 200) {
  return Response.json(body, { status, headers });
}

// This API never accepts cookies, panel tokens or portal credentials. A grant
// covers only the timetable, upcoming coursework and a single planner backup.
export async function plannerApi(
  req: Request,
  env: Env,
  now: number,
  read: (req: Request, max: number) => Promise<{ ok: true; text: string } | { ok: false; status: number }>,
) {
  if (new URL(req.url).protocol !== "https:") return respond({}, 403);
  if (req.method === "OPTIONS") return new Response(null, { status: 204, headers });
  const secret = /^Bearer ([a-f0-9]{64})$/.exec(req.headers.get("authorization") || "")?.[1];
  const owner = env.ALLOWED_CHAT_ID?.trim();
  if (!secret || !owner) return respond({}, 401);
  const hash = await digest(secret);
  const grant = env.DB.prepare(
    `SELECT account FROM planner_access
    WHERE owner=? AND token_hash=? AND expires_at>? AND account=(SELECT version FROM portal_account WHERE id=1)`,
  ).bind(owner, hash, now);
  const account = await grant.first<string>("account");
  if (!account) return respond({}, 401);
  const backup = new URL(req.url).pathname === "/api/planner/backup";
  if (backup && req.method === "PUT") {
    const match = req.headers.get("if-match");
    if (!match || !/^"\d{1,10}"$/.test(match)) return respond({}, 428);
    const revision = Number(match.slice(1, -1));
    const body = await read(req, 384 * 1024);
    if (!body.ok) return respond({}, body.status);
    let data;
    try {
      data = JSON.parse(body.text);
    } catch {
      return respond({}, 400);
    }
    if (data?.format !== "darsbarg-1" || !Array.isArray(data.plan?.tasks) || !data.plan.campus)
      return respond({}, 400);
    const box = await encryptJson(data, env.SESSION_ENC_KEY);
    const result = await env.DB.prepare(
      `INSERT INTO planner_backup
      SELECT ?, ?, ?, ?, ?, ? WHERE EXISTS
        (SELECT 1 FROM planner_access WHERE owner=? AND token_hash=? AND account=?)
      AND (?=0 OR EXISTS (SELECT 1 FROM planner_backup WHERE owner=? AND account=? AND revision=?))
      ON CONFLICT(owner,account) DO UPDATE SET revision=excluded.revision,saved_at=excluded.saved_at,
      ciphertext=excluded.ciphertext, iv=excluded.iv WHERE planner_backup.revision=?`,
    )
      .bind(
        owner,
        account,
        revision + 1,
        now,
        box.ciphertext,
        box.iv,
        owner,
        hash,
        account,
        revision,
        owner,
        account,
        revision,
        revision,
      )
      .run();
    return result.meta.changes === 1 ? respond({ revision: revision + 1, savedAt: now }) : respond({}, 409);
  }
  if (req.method !== "GET") return respond({}, 405);
  if (backup) {
    const row = await env.DB.prepare("SELECT * FROM planner_backup WHERE owner=? AND account=?")
      .bind(owner, account)
      .first<{ ciphertext: string; iv: string; revision: number; saved_at: number }>();
    return respond(
      row
        ? {
            revision: row.revision,
            savedAt: row.saved_at,
            data: await decryptJson(row.ciphertext, row.iv, env.SESSION_ENC_KEY),
          }
        : { revision: 0 },
    );
  }
  const repo = new BotRepository(env.DB);
  const db = new SnapshotRepository(env.DB);
  const [settings, sync, term, classes, items] = await Promise.all([
    repo.getSettings(),
    repo.lastSuccess(),
    db.getPooyaTermState(),
    db.listPooyaSchedule(),
    db.listUpcomingVuDeadlines(now),
  ]);
  if ((await grant.first<string>("account")) !== account) return respond({}, 401);
  return respond({
    format: "fum-planner-1",
    anchor: startOfIranianWeekIso(new Date(now)),
    parity: resolveCurrentParity(settings, term, now),
    updatedAt: sync.pooya_schedule || null,
    term: [term?.eduYear, term?.semester].filter(Boolean).join("-"),
    classes:
      settings.enabledModules.pooyaSchedule &&
      (classes.length || sync.pooya_schedule || settings.scheduleInitialized)
        ? classes.map(
            ({
              id,
              pooyaKey,
              courseName,
              teacher,
              locationFull,
              room,
              startTime,
              endTime,
              dayOfWeek,
              weekType,
            }) => ({
              id,
              pooyaKey,
              courseName,
              teacher,
              locationFull,
              room,
              startTime,
              endTime,
              dayOfWeek,
              weekType,
            }),
          )
        : null,
    deadlines: settings.enabledModules.vu
      ? items.map(({ cmid, title, courseTitle, dueAt, moduleType, submissionStatus }) => ({
          cmid,
          title,
          courseTitle,
          dueAt,
          moduleType,
          done: submissionStatus === "submitted",
        }))
      : null,
  });
}
