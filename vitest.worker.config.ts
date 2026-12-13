import path from "node:path";
import { fileURLToPath } from "node:url";
import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

export default defineConfig(async () => {
  const rootDir = path.dirname(fileURLToPath(import.meta.url));
  const migrationsPath = path.join(rootDir, "migrations");
  const migrations = await readD1Migrations(migrationsPath);

  return {
    plugins: [
      cloudflareTest({
        wrangler: { configPath: "./wrangler.jsonc" },
        // Exercise workerd's native fetch without contacting the university.
        miniflare: {
          outboundService: (request) => new Response(new URL(request.url).hostname),
        },
      }),
    ],
    define: {
      __D1_MIGRATIONS__: JSON.stringify(migrations),
    },
    test: {
      include: ["tests/worker/**/*.test.ts"],
    },
  };
});
