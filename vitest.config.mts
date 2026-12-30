import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    environment: "node",
    // Parallel SQLite and package manager tests can stall disk writes on Windows runners.
    ...(process.platform === "win32" && process.env.GITHUB_ACTIONS === "true" ? { maxWorkers: 2 } : {}),
    coverage: {
      provider: "v8",
      include: ["src/**/*.ts"],
      reporter: ["text", "json", "json-summary"],
      thresholds: { branches: 70, lines: 70 }
    }
  }
});
