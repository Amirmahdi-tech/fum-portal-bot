import { env } from "cloudflare:workers";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { BotRepository } from "../../src/db/repository";
import { CircuitBreaker, PortalError } from "../../src/portal/circuit-breaker";
import { applyTestMigrations } from "./helpers/db";

const TABLES = ["settings", "runtime_logs"] as const;

describe("CircuitBreaker (D1)", () => {
  let repo: BotRepository;
  let breaker: CircuitBreaker;

  beforeAll(async () => {
    await applyTestMigrations(env.DB);
  });

  beforeEach(async () => {
    await env.DB.batch(TABLES.map((t) => env.DB.prepare(`DELETE FROM ${t}`)));
    repo = new BotRepository(env.DB);
    breaker = new CircuitBreaker(repo);
  });

  it("checks canRunPortalChecks against botState and circuitState", async () => {
    const defaults = await repo.getSettings();
    expect(breaker.canRunPortalChecks(defaults)).toBe(true);

    expect(breaker.canRunPortalChecks({ ...defaults, botState: "PAUSED" })).toBe(false);
    expect(breaker.canRunPortalChecks({ ...defaults, circuitState: "OPEN" })).toBe(false);
  });

  it("never opens circuit on RELAY_OFFLINE", async () => {
    const res = await breaker.recordFailure(
      "pooyaFood",
      new PortalError("RELAY_OFFLINE", "Home relay offline"),
      1000,
    );

    expect(res).toMatchObject({
      opened: false,
      shouldNotify: false,
      code: "RELAY_OFFLINE",
    });

    const settings = await repo.getSettings();
    expect(settings.circuitState).toBe("CLOSED");
    expect(settings.consecutiveAuthFailures).toBe(0);
    expect(settings.consecutiveParseMismatches).toBe(0);
  });

  it("opens circuit immediately on CAPTCHA, AUTH_FAILED, HTTP_BLOCKED, and FORBIDDEN_WRITE and sanitizes logs", async () => {
    const immediateCodes = ["CAPTCHA", "AUTH_FAILED", "HTTP_BLOCKED", "FORBIDDEN_WRITE"] as const;

    for (const code of immediateCodes) {
      await env.DB.batch(TABLES.map((t) => env.DB.prepare(`DELETE FROM ${t}`)));

      const res = await breaker.recordFailure(
        "auth",
        new PortalError(code, `Failed with Cookie: PHPSESSID=secret123 password=mysecret`),
        2000,
      );

      expect(res.opened).toBe(true);
      expect(res.shouldNotify).toBe(true);
      expect(res.code).toBe(code);

      const settings = await repo.getSettings();
      expect(settings.circuitState).toBe("OPEN");
      expect(settings.circuitOpenedAt).toBe(2000);
      expect(settings.consecutiveAuthFailures).toBe(1);
      expect(settings.circuitReason).not.toContain("secret123");
      expect(settings.circuitReason).not.toContain("mysecret");

      const logs = await repo.getRecentLogs(5);
      expect(logs.length).toBeGreaterThan(0);
      expect(JSON.stringify(logs)).not.toContain("secret123");
      expect(JSON.stringify(logs)).not.toContain("mysecret");
    }
  });

  it("stays CLOSED on single PARSE_MISMATCH, opens on 2nd consecutive, and resets on success", async () => {
    const first = await breaker.recordFailure(
      "pooyaGrades",
      new PortalError("PARSE_MISMATCH", "Missing grades table"),
      3000,
    );
    expect(first.opened).toBe(false);
    expect(first.shouldNotify).toBe(false);
    expect(first.code).toBe("PARSE_MISMATCH");

    let settings = await repo.getSettings();
    expect(settings.circuitState).toBe("CLOSED");
    expect(settings.consecutiveParseMismatches).toBe(1);

    // A success resets the counter
    await breaker.recordSuccess("pooyaGrades", 3500);
    settings = await repo.getSettings();
    expect(settings.consecutiveParseMismatches).toBe(0);

    // Now two consecutive mismatches open the circuit
    const m1 = await breaker.recordFailure(
      "pooyaGrades",
      new PortalError("PARSE_MISMATCH", "Mismatch 1"),
      4000,
    );
    expect(m1.opened).toBe(false);

    const m2 = await breaker.recordFailure(
      "pooyaGrades",
      new PortalError("PARSE_MISMATCH", "Mismatch 2"),
      4500,
    );
    expect(m2.opened).toBe(true);
    expect(m2.shouldNotify).toBe(true);

    settings = await repo.getSettings();
    expect(settings.circuitState).toBe("OPEN");
    expect(settings.consecutiveParseMismatches).toBe(2);
    expect(settings.circuitOpenedAt).toBe(4500);
  });

  it("keeps circuit CLOSED on transient NETWORK / TIMEOUT and resets cleanly via reset()", async () => {
    const netRes = await breaker.recordFailure("vu", new PortalError("TIMEOUT", "Timed out"), 5000);
    expect(netRes.opened).toBe(false);
    expect(netRes.shouldNotify).toBe(false);
    expect((await repo.getSettings()).circuitState).toBe("CLOSED");

    await breaker.recordFailure("vu", new PortalError("HTTP_BLOCKED", "429"), 5500);
    expect((await repo.getSettings()).circuitState).toBe("OPEN");

    const resetSettings = await breaker.reset(6000);
    expect(resetSettings.circuitState).toBe("CLOSED");
    expect(resetSettings.circuitOpenedAt).toBeNull();
    expect(resetSettings.circuitReason).toBeNull();
    expect(resetSettings.consecutiveAuthFailures).toBe(0);
    expect(resetSettings.consecutiveParseMismatches).toBe(0);
  });

  it("redacts full multi-cookie headers, Telegram bot tokens, and sesskey in circuitReason and logs", async () => {
    const res = await breaker.recordFailure(
      "auth",
      new PortalError(
        "AUTH_FAILED",
        "Cookie: A=1; MoodleSession=SECRET_MOODLE; PHPSESSID=XYZ_POOYA\nhttps://api.telegram.org/bot123456:ABC_SECRET/sendMessage?sesskey=sk_999",
      ),
      7000,
    );

    expect(res.opened).toBe(true);
    const settings = await repo.getSettings();
    const logsJson = JSON.stringify(await repo.getRecentLogs(5));

    for (const secret of ["SECRET_MOODLE", "XYZ_POOYA", "MoodleSession", "PHPSESSID", "123456:ABC_SECRET", "sk_999"]) {
      expect(settings.circuitReason).not.toContain(secret);
      expect(logsJson).not.toContain(secret);
    }
  });
});
