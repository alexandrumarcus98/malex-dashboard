import path from "node:path";
import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

export default defineConfig({
  plugins: [
    cloudflareTest(async () => {
      const migrationsPath = path.join(__dirname, "migrations");
      const migrations = await readD1Migrations(migrationsPath);
      return {
        main: "./src/index.ts",
        miniflare: {
          compatibilityDate: "2026-11-14",
          d1Databases: ["DB"],
          bindings: { TEST_MIGRATIONS: migrations },
        },
      };
    }),
  ],
  test: {
    setupFiles: ["./tests/apply-migrations.ts"],
    coverage: {
      provider: "istanbul",
      include: ["src/**/*.ts", "azure-probe/src/**/*.js"],
      reporter: ["text", "json-summary"],
      thresholds: {
        statements: 83,
        branches: 66,
        functions: 87,
        lines: 85,
      },
    },
  },
});
