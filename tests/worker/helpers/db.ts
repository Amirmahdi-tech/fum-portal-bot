/// <reference types="@cloudflare/vitest-plugin/types" />
import { applyD1Migrations, type D1Migration } from "cloudflare:test";
import { env } from "cloudflare:workers";

declare const __D1_MIGRATIONS__: D1Migration[];

/**
 * Applies the D1 SQL migrations from `./migrations` to the given database
 * binding (defaults to `env.DB` in Miniflare worker tests).
 */
export async function applyTestMigrations(
  db: D1Database = env.DB,
): Promise<void> {
  await applyD1Migrations(db, __D1_MIGRATIONS__);
}
