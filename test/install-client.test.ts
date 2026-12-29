import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { install, installEnvironment } from "../src/install-client";

const request = { manager: "npm", ignoreScripts: false } as const;

describe("lifecycle of an owned installation process", () => {
  let cwd: string;
  beforeEach(async () => { cwd = await mkdtemp(path.join(os.tmpdir(), "miopa child & space-")); });
  afterEach(async () => {
    vi.unstubAllEnvs();
    await rm(cwd, { recursive: true, force: true, maxRetries: 4 });
  });
  it("interrupts a real long-running child without waiting for normal completion", async () => {
    // The test executable runs a harmless local 'ci' script in place of npm.
    await writeFile(path.join(cwd, "ci"), [
      "require('node:fs').writeFileSync('started', String(process.pid))",
      "setTimeout(() => process.exit(0), 15000)"
    ].join("\n"));
    const stop = new AbortController();
    const child = install({ file: process.execPath, env: installEnvironment("npm") }, request, cwd, stop.signal);
    try {
      await vi.waitFor(async () => expect(await readFile(path.join(cwd, "started"), "utf8")).toMatch(/^\d+$/), { timeout: 5000 });
    } finally {
      stop.abort("SIGTERM");
      const code = await child;
      if (process.platform === "win32") expect(code).not.toBe(0);
      else expect(code).toBe(143);
    }
  }, 12_000);

  it("does not launch an aborted command, and reports a missing executable", async () => {
    const stop = new AbortController();
    const execution = { file: path.join(cwd, "no-client"), env: {} };
    await expect(install(execution, request, cwd, stop.signal)).rejects.toMatchObject({ code: "ENOENT" });
    stop.abort("SIGINT");
    await expect(install(execution, request, cwd, stop.signal)).rejects.toBe("SIGINT");
  });

  it("strips credentials without changing the parent or leaking pnpm options into npm", () => {
    for (const key of ["Gh_Token", "GITHUB_TOKEN", "miopa_extra", "npm_config_//repo/:_authToken", "npm_token",
      "NODE_AUTH_TOKEN", "pnpm_config_//repo/:_authToken", "COMPANY_SECRET"]) vi.stubEnv(key, "private-test-value");
    vi.stubEnv("MIOPA_CLIENT_TEST_UNRELATED", "test");
    const filtered = installEnvironment("npm", new Set(["company_secret"]));
    expect(Object.values(filtered)).not.toContain("private-test-value");
    expect(filtered).not.toHaveProperty("npm_config_manage_package_manager_versions");
    expect(filtered).not.toHaveProperty("MIOPA_CLIENT_TEST_UNRELATED");
    expect(process.env.COMPANY_SECRET).toBe("private-test-value");
    expect(installEnvironment("pnpm")).toMatchObject({ pnpm_config_ignore_pnpmfile: "true", COREPACK_ENABLE_NETWORK: "0" });
  });
});
