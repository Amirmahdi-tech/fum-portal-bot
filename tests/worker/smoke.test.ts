import { env, exports } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import { applyTestMigrations } from "./helpers/db";

const EXPECTED_TABLES = [
  "settings",
  "encrypted_sessions",
  "sync_locks",
  "job_schedule",
  "relay_state",
  "relay_nonces",
  "vu_courses",
  "vu_items",
  "pooya_term_state",
  "pooya_schedule",
  "pooya_food_menu",
  "pooya_food_reservations",
  "pooya_grades",
  "pooya_attendance",
  "sent_alerts",
  "alert_outbox",
  "runtime_logs",
  "portal_account",
  "account_change",
  "panel_sessions",
  "planner_access",
  "planner_backup",
  "relay_devices",
  "sync_success",
] as const;

describe("Worker smoke test", () => {
  beforeAll(async () => {
    await applyTestMigrations(env.DB);
  });

  it("applies the baseline, panel and outbox migrations", async () => {
    const result = await env.DB.prepare(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name != 'd1_migrations' ORDER BY name",
    ).all<{ name: string }>();

    const tableNames = result.results.map((row) => row.name);
    expect(tableNames).toHaveLength(EXPECTED_TABLES.length);
    expect(tableNames).toEqual([...EXPECTED_TABLES].sort());
  });

  it("responds to GET /health with HTTP 200 { ok: true }", async () => {
    const response = await exports.default.fetch("http://localhost/health");
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toContain("application/json");
    await expect(response.json()).resolves.toEqual({ ok: true });
  });

  it("exposes configured vars on env and returns 404 for unknown routes", async () => {
    expect(env.DEFAULT_TIMEZONE).toBe("Asia/Tehran");
    expect(env.DEFAULT_TRANSPORT_MODE).toBe("DIRECT");
    expect(env.DB).toBeDefined();

    const response = await exports.default.fetch("http://localhost/unknown");
    expect(response.status).toBe(404);
    await expect(response.json()).resolves.toEqual({ error: "Not found" });
  });
});
