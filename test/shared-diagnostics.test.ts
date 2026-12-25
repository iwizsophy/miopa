import { createHash } from "node:crypto";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { runCheck } from "../src/check";
import { runDoctor } from "../src/doctor";
import * as client from "../src/doctor-client";
import { runExplain } from "../src/explain";
import { runUpdatePolicy } from "../src/update-policy";

const version = "1.0.0";
const digest = (text: string) => "sha512-" + createHash("sha512").update(text).digest("base64");
const integrity = digest("approved");
const pin = { generated: [{ kind: "pin", value: version, integrity }] };
const pass = { manual: [{ kind: "pass" }], generated: [] };
const sharedPolicy = { repository: "team/private", ref: "production", refreshMinutes: 5, maxAgeHours: 1 };
const policy = {
  schemaVersion: 1, revision: 7, packageSources: { "@team/*": "local" },
  allowlist: { packages: { pkg: pin, other: pass, banned: pass, exclusive: pass } },
  security: { denylist: { banned: "1.x" } }
};
const usage = "miopa update-policy [--config <path>]";
const fetcher = vi.fn<typeof fetch>();
let root: string;
const file = (name: string) => path.join(root, name);
const save = (name: string, data: unknown) => writeFile(file(name), JSON.stringify(data));
const lock = (packages: object) => save("package-lock.json", { lockfileVersion: 3, packages });
const config = (extra = {}) => save("miopa.config.json", { mode: "through", sharedPolicy, ...extra });
function respond(document: object = policy) {
  fetcher.mockResolvedValueOnce(new Response(JSON.stringify(document)));
}
async function check(expected: number) {
  const result = await runCheck(["--json", "--offline"], root);
  expect(result.exitCode, result.lines.join("\n")).toBe(expected);
  const data = JSON.parse(result.lines[0]);
  expect(data.exitCode).toBe(expected);
  return data;
}

beforeEach(async () => {
  root = await mkdtemp(path.join(os.tmpdir(), "miopa-shared-diagnostics-"));
  for (const key of Object.keys(process.env)) if (key.startsWith("MIOPA_")) vi.stubEnv(key, undefined);
  vi.stubEnv("MIOPA_POLICY_CACHE_DIR", file("cache"));
  vi.stubEnv("GH_TOKEN", "test-credential");
  vi.stubGlobal("fetch", fetcher.mockReset().mockRejectedValue(new Error("Unexpected network access")));
  vi.spyOn(os, "homedir").mockReturnValue(file("home"));
  const settings = { registry: "http://127.0.0.1:4873/" };
  vi.spyOn(client, "inspectClient").mockImplementation(async dir => ({
    root: dir, manager: "npm", settings, registries: client.clientRegistries(settings, "npm"),
    lockDirs: [dir], ignoredConfigs: [], manifests: [{ label: "package.json", data: {} }]
  }));
  await config();
  await lock({ "node_modules/pkg": { version, integrity } });
});

afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  await rm(root, { recursive: true, force: true });
});

describe("miopa update-policy CLI", () => {
  const argv = process.argv;
  const exitCode = process.exitCode;
  beforeEach(() => {
    vi.resetModules();
    vi.spyOn(console, "log").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(process, "exit").mockImplementation(() => undefined as never);
  });
  afterEach(() => {
    process.argv = argv;
    process.exitCode = exitCode;
  });
  async function cli(...args: string[]) {
    process.argv = [process.execPath, "miopa", "update-policy", ...args];
    await import("../src/cli.js");
    await vi.dynamicImportSettled();
  }

  it("shows help without fetching a policy", async () => {
    await cli("--help");
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining(usage));
    expect(process.exitCode).toBe(0);
    expect(fetcher).not.toHaveBeenCalled();
  });

  it.each([["--config="], ["--config", "one", "--config", "two"], ["--full"], ["unexpected"]])(
    "rejects invalid arguments starting with %s without updating", async (...args) => {
      await cli(...args);
      expect(console.error).toHaveBeenCalledWith("Usage: " + usage);
      expect(process.exit).toHaveBeenCalledWith(1);
      expect(fetcher).not.toHaveBeenCalled();
    });

  it("reads the selected configuration and reports the verified revision and effective expiration", async () => {
    await save("chosen.json", { mode: "through", sharedPolicy: { ...sharedPolicy, path: "rules/npm.json" } });
    const expiresAt = new Date(Date.now() + 600_000).toISOString();
    respond({ ...policy, expiresAt });
    await cli("--config", file("chosen.json"));
    await vi.waitFor(() => expect(console.log).toHaveBeenCalledWith(
      "Shared policy revision 7 verified. Cache valid until " + expiresAt + "."), { timeout: 5000 });
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(String(fetcher.mock.calls[0][0])).toBe("https://api.github.com/repos/team/private/contents/rules/npm.json?ref=production");
    expect(process.exit).not.toHaveBeenCalled();
  });
});

describe("shared policy diagnostics", () => {
  async function unusable() {
    expect(await check(2)).toMatchObject({ error: expect.stringContaining("miopa update-policy") });
    await expect(runExplain(["pkg@" + version], root)).rejects.toThrow(/miopa update-policy/);
    await expect(runDoctor(["@team/pkg"], root)).rejects.toThrow(/miopa update-policy/);
  }

  it("refuses missing snapshots and never creates the cache during inspection", async () => {
    await unusable();
    expect(await readdir(root)).not.toContain("cache");
    expect(fetcher).not.toHaveBeenCalled();
  });

  it("uses one verified snapshot without refreshing it, then refuses it at the maximum age", async () => {
    const now = Date.UTC(2027, 0, 1);
    const clock = vi.spyOn(Date, "now").mockReturnValue(now);
    respond();
    await runUpdatePolicy([], root);
    const [cache] = await readdir(file("cache"));
    const snapshot = await readFile(file("cache/" + cache));
    clock.mockReturnValue(now + 3_599_999);
    expect(await check(0)).toMatchObject({ policyRevision: 7, packages: [
      { status: "PASS", checks: { Integrity: expect.stringMatching(/^PASS/) } }
    ] });
    expect((await runCheck([], root)).lines).toContain("Shared policy revision 7");
    const explanation = await runExplain(["pkg@" + version], root);
    expect(explanation.exitCode).toBe(0);
    expect(explanation.lines.join("\n")).toMatch(/Policy\s+revision 7/);
    expect(explanation.lines.join("\n")).toContain("PINNED " + integrity);
    const routes = await runDoctor(["@team/pkg"], root);
    expect(routes.exitCode).toBe(0);
    expect(routes.lines).toContain("Shared policy revision 7");
    expect(routes.lines.join("\n")).toContain("@team/* -> local");
    clock.mockReturnValue(now + 3_600_000);
    await unusable();
    expect(await readFile(file("cache/" + cache))).toEqual(snapshot);
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it.each(["record", "through"])("enforces the shared list and denylist even in %s mode", async mode => {
    await config({ mode });
    await lock({
      "node_modules/pkg": { version, integrity: digest("other") },
      "node_modules/banned": { version }, "node_modules/unknown": { version },
      "node_modules/@team/internal": { version }
    });
    respond();
    await runUpdatePolicy([], root);
    expect(await check(1)).toMatchObject({ packages: [
      { name: "@team/internal", status: "MISSING", source: "local" },
      { name: "banned", status: "BLOCK", checks: { Denylist: expect.stringMatching(/^BLOCK/) } },
      { name: "pkg", status: "BLOCK", checks: { Integrity: expect.stringMatching(/^BLOCK/) } },
      { name: "unknown", status: "BLOCK", checks: { Allowlist: expect.stringMatching(/^BLOCK/) } }
    ] });
    expect((await runExplain(["banned@" + version], root)).exitCode).toBe(1);
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it("requires grants from both lists and checks pins from either side despite pass rules", async () => {
    await config({ mode: "enforce" });
    await save("miopa.allowlist.json", { packages: { pkg: pass, other: pin, workstation: pass } });
    await lock({
      "node_modules/pkg": { version, integrity },
      "node_modules/other": { version, integrity: digest("different") },
      "node_modules/exclusive": { version }, "node_modules/workstation": { version }
    });
    respond();
    await runUpdatePolicy([], root);
    expect(await check(1)).toMatchObject({ packages: [
      { name: "exclusive", status: "BLOCK" },
      { name: "other", status: "BLOCK", checks: { Integrity: expect.stringMatching(/^BLOCK/) } },
      { name: "pkg", status: "PASS", checks: { Integrity: expect.stringMatching(/^PASS/) } },
      { name: "workstation", status: "BLOCK" }
    ] });
    expect((await runExplain(["other@" + version], root)).lines.join("\n")).toContain("PINNED " + integrity);
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it("refuses conflicting approved hashes during both update and inspection", async () => {
    await config({ mode: "enforce" });
    const generated = [{ kind: "pin", value: version, integrity: digest("different") }];
    await save("miopa.allowlist.json", { packages: { pkg: { ...pass, generated } } });
    respond();
    await expect(runUpdatePolicy([], root)).rejects.toThrow(/Conflicting registry integrity pins/);
    expect((await check(2)).error).toMatch(/registry policy/);
    await expect(runExplain(["pkg@" + version], root)).rejects.toThrow(/Conflicting registry integrity pins/);
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it("rejects a shared route back to this Miopa instance during update and diagnostics", async () => {
    respond({ ...policy, packageSources: { pkg: "http://127.0.0.1:4873/" } });
    await expect(runUpdatePolicy([], root)).rejects.toThrow(/itself/);
    expect((await check(2)).error).toMatch(/package sources/);
    await expect(runDoctor(["pkg"], root)).rejects.toThrow(/itself/);
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it("never reports success on access loss or an offline manual refresh", async () => {
    respond();
    await runUpdatePolicy([], root);
    fetcher.mockResolvedValueOnce(new Response(null, { status: 503 }));
    await expect(runUpdatePolicy([], root)).rejects.toThrow(/temporarily unavailable/);
    expect((await check(0)).policyRevision).toBe(7);
    fetcher.mockResolvedValueOnce(new Response(null, { status: 404 }));
    await expect(runUpdatePolicy([], root)).rejects.toThrow(/Contents read access/);
    await unusable();
    expect(fetcher).toHaveBeenCalledTimes(3);
  });
});
