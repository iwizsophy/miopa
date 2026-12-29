import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { create } from "tar";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { runCheck } from "../src/check";
import { resolveStartCommandOptions } from "../src/config";
import * as client from "../src/doctor-client";
import { runImport } from "../src/import-package";
import { maxPolicyBytes } from "../src/policy-source";
import { policyFile, updatePolicy } from "../src/policy-store";

const gh = vi.hoisted(() => vi.fn());
vi.mock("node:child_process", () => ({ execFile: gh }));
vi.mock("../src/github-cli", () => ({ githubCli: async () => path.resolve("mock-bin/gh") }));

const file = "candidate-SECRET.json";
const preview = ["--policy-file", file];
const version = "1.0.0";
const sharedPolicy = { repository: "team/policy", maxAgeHours: 1 };
const githubReleases = { lib: { repository: "team/releases", assetPattern: "lib-*.tgz", versionRange: "1.x" } };
const pin = (text: string) => ({ kind: "pin", value: version,
  integrity: "sha512-" + createHash("sha512").update(text).digest("base64") });
const fetcher = vi.fn<typeof fetch>();

describe("miopa check --policy-file", () => {
  let root: string;
  let server: string;
  let settings: Record<string, string>;
  const save = (name: string, data: object) => writeFile(path.join(root, name), JSON.stringify(data));
  const config = (extra: object) => save("server/miopa.config.json", { mode: "through", ...extra });
  const candidate = (extra: object) => save(file, { schemaVersion: 1, revision: 7, ...extra });
  const lock = (...names: string[]) => save("app/package-lock.json", {
    lockfileVersion: 3, packages: Object.fromEntries(names.map(name => ["node_modules/" + name, { version }]))
  });

  const check = (...args: string[]) => runCheck(["--server-dir", "server", "--project", "app", ...args], root);
  async function json(code: number, ...args: string[]) {
    const result = await check("--json", ...args);
    expect(result.lines.join("\n")).not.toContain("SECRET");
    expect(result.exitCode, result.lines.join("\n")).toBe(code);
    const data = JSON.parse(result.lines[0]);
    expect(data.exitCode).toBe(code);
    return data;
  }

  beforeEach(async () => {
    root = await mkdtemp(path.join(os.tmpdir(), "miopa-preview-"));
    server = path.join(root, "server");
    await mkdir(server);
    await mkdir(path.join(root, "app"));
    vi.spyOn(os, "homedir").mockReturnValue(path.join(root, "home"));
    for (const key of Object.keys(process.env)) if (key.startsWith("MIOPA_")) vi.stubEnv(key, undefined);
    vi.stubEnv("MIOPA_POLICY_CACHE_DIR", path.join(root, "cache/policy"));
    vi.stubEnv("MIOPA_RELEASE_CACHE_DIR", path.join(root, "cache/releases"));
    vi.stubEnv("MIOPA_OSV_CACHE_DIR", path.join(root, "cache/osv"));
    vi.stubEnv("GH_TOKEN", "SECRET");
    vi.stubEnv("GITHUB_TOKEN", undefined);
    gh.mockReset().mockImplementation(() => { throw new Error("Unexpected subprocess"); });
    vi.stubGlobal("fetch", fetcher.mockReset().mockRejectedValue(new Error("Unexpected network access")));
    settings = { registry: "http://127.0.0.1:4873/" };
    vi.spyOn(client, "inspectClient").mockImplementation(async (dir, manager = "npm") => ({
      root: dir, manager, settings, registries: client.clientRegistries(settings, manager),
      lockDirs: [dir], manifests: [], ignoredConfigs: []
    }));
    await config({});
    await lock("lib");
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    await rm(root, { recursive: true, force: true });
  });

  it("identifies locally and remotely suspended versions without reading the network or disclosing notes", async () => {
    await config({});
    await lock("lib", "manual");
    const stop = { [version]: { reason: "SECRET" } };
    await candidate({ githubReleases, packageSources: { manual: "local" }, suspendedVersions: { lib: stop, manual: stop } });
    const report = await json(1, ...preview, "--fresh-github");
    expect(report.packages).toHaveLength(2);
    for (const row of report.packages) expect(row).toMatchObject({ status: "BLOCK", reasonCode: "VERSION_SUSPENDED" });
    expect(fetcher).not.toHaveBeenCalled();
  });

  it("requires explicit permission to send a newly public name to npm for an age check", async () => {
    await candidate({ security: { releaseAge: { minimumDays: 1 } } });
    for (const flags of [[], ["--check-github"], ["--fresh-github"]]) {
      expect((await json(2, ...preview, ...flags)).packages[0].reason).toMatch(/--check-npm/);
    }
    await json(2, ...preview, "--offline", "--check-npm");
    await json(2, "--check-npm");
    expect(fetcher).not.toHaveBeenCalled();
    fetcher.mockResolvedValueOnce(Response.json({
      name: "lib", versions: { [version]: { name: "lib", version } }, time: { [version]: "2020-01-01T00:00:00Z" }
    }));
    expect((await json(0, ...preview, "--check-npm")).packages[0].status).toBe("PASS");
    expect(fetcher).toHaveBeenCalledOnce();
    expect(String(fetcher.mock.calls[0][0])).toBe("https://registry.npmjs.org/lib");
  });

  it("resolves the candidate at invocation, preserves local controls and distinguishes client and server routing", async () => {
    await config({ security: { denylist: { workstation: "*" } } });
    await writeFile(path.join(server, ".npmrc"), "@team:registry=https://private.invalid/SECRET/\n");
    settings["@other:registry"] = "https://elsewhere.invalid/SECRET/";
    await lock("workstation", "lib", "@team/widget", "@other/bypass");
    await candidate({ security: { denylist: { lib: "*", "@team/widget": "*" } } });
    const report = await json(1, ...preview, "--offline");
    expect(report).toMatchObject({ simulation: true, policyRevision: 7, packages: [
      { name: "@other/bypass", status: "BYPASS" },
      { name: "@team/widget", status: "PASS" },
      { name: "lib", status: "BLOCK" },
      { name: "workstation", status: "BLOCK" }
    ] });
    const text = (await check(...preview)).lines.join("\n");
    expect(text).toContain("Simulation");
    expect(text).not.toContain("SECRET");
    expect(fetcher).not.toHaveBeenCalled();
  });

  it("replaces the cached rules without changing the active revision or refreshing an expired cache", async () => {
    await config({ sharedPolicy });
    const options = await resolveStartCommandOptions([], server);
    const now = Date.now();
    const clock = vi.spyOn(Date, "now").mockReturnValue(now);
    fetcher.mockResolvedValueOnce(Response.json({ schemaVersion: 1, revision: 6, security: { denylist: { lib: "*" } } }));
    await updatePolicy(options);
    const before = await readFile(policyFile(options));
    await candidate({ security: {} });
    expect(await json(0, ...preview)).toMatchObject({ simulation: true, policyRevision: 7, summary: { PASS: 1 } });
    const active = await json(1);
    expect(active).toMatchObject({ policyRevision: 6, summary: { BLOCK: 1 } });
    expect(active).not.toHaveProperty("simulation");
    clock.mockReturnValue(now + 3_600_000);
    expect(await json(0, ...preview)).toMatchObject({ simulation: true, policyRevision: 7 });
    expect((await json(2)).error).toBeTruthy();
    expect(await readFile(policyFile(options))).toEqual(before);
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it("intersects the two allowlists in enforce mode and rejects conflicting pinned digests", async () => {
    await config({ mode: "enforce", allowlistPath: "allow.json" });
    const allowed = { generated: [{ kind: "pin", value: version }] };
    await save("server/allow.json", { packages: { lib: { generated: [pin("local")] }, local: allowed } });
    await lock("lib", "local", "shared");
    await candidate({ allowlist: { packages: { lib: allowed, shared: allowed } } });
    expect((await json(1, ...preview)).packages).toMatchObject([
      { name: "lib", status: "WARN" }, { name: "local", status: "BLOCK" }, { name: "shared", status: "BLOCK" }
    ]);
    await candidate({ allowlist: { packages: { lib: { generated: [pin("SECRET")] } } } });
    expect((await json(2, ...preview)).error).toMatch(/integrity/i);
    expect(fetcher).not.toHaveBeenCalled();
  });

  it("rejects conflicting package sources and manual registrations even for another version", async () => {
    await candidate({ githubReleases });
    await config({ packageSources: { lib: "https://private.invalid/SECRET/" } });
    expect((await json(2, ...preview)).error).toBeTruthy();
    await config({});
    await mkdir(path.join(root, "package"));
    await save("package/package.json", { name: "lib", version: "2.0.0" });
    const file = path.join(root, "manual.tgz");
    await create({ cwd: root, gzip: true, file }, ["package/package.json"]);
    await runImport([file], server);
    expect((await json(2, ...preview, "--check-github")).error).toBeTruthy();
    await candidate({ packageSources: { lib: "local" } });
    await save("app/package-lock.json", { lockfileVersion: 3, packages: { "node_modules/lib": { version: "2.0.0" } } });
    expect((await json(0, ...preview)).packages).toMatchObject([{ source: "local", status: "PASS" }]);
    expect(fetcher).not.toHaveBeenCalled();
  });

  it.each(["--check-github", "--fresh-github"])("uses the candidate and GitHub CLI for %s without seeding either cache", async flag => {
    await config({ sharedPolicy });
    await candidate({ githubReleases });
    vi.stubEnv("GH_TOKEN", undefined);
    expect((await json(1, ...preview, "--offline")).summary.MISSING).toBe(1);
    expect(gh).not.toHaveBeenCalled();
    gh.mockImplementationOnce((_file, _args, _options, done) => done(null, { stdout: "SECRET\n" }));
    fetcher.mockResolvedValueOnce(Response.json([{ id: 9, tag_name: "v1.0.0", draft: false, prerelease: false }]))
      .mockResolvedValueOnce(Response.json([{ id: 10, name: "lib-1.0.0.tgz", size: 100,
        state: "uploaded", digest: "sha256:" + "1".repeat(64) }]));
    const result = await json(0, ...preview, flag);
    expect(result.packages).toMatchObject([{ source: "github", status: "REMOTE" }]);
    expect(result.simulation).toBe(true);
    if (flag === "--fresh-github") expect(result.packages[0].currentStatus).toBe("REMOTE");
    expect(gh).toHaveBeenCalledTimes(1);
    expect(gh.mock.calls[0].slice(0, 2)).toEqual([path.resolve("mock-bin/gh"), ["auth", "token", "--hostname", "github.com"]]);
    expect(gh.mock.calls[0][2].cwd).toBe(path.resolve("mock-bin"));
    expect(fetcher.mock.calls.map(([input]) => new URL(String(input)).pathname)).toEqual([
      "/repos/team/releases/releases", "/repos/team/releases/releases/9/assets"
    ]);
    for (const [, init] of fetcher.mock.calls) expect(new Headers(init?.headers).get("authorization")).toBe("Bearer SECRET");
    expect(await readdir(root)).not.toContain("cache");
  });

  it("separates public npm and GitHub queries and credentials when both checks are enabled", async () => {
    await lock("lib", "public-lib");
    await candidate({ githubReleases, security: { releaseAge: { minimumDays: 1 } } });
    await writeFile(path.join(server, ".npmrc"), "//registry.npmjs.org/:_authToken=SECRET-npm\n");
    fetcher.mockImplementation(async input => {
      const url = new URL(String(input));
      if (url.href === "https://registry.npmjs.org/public-lib") return Response.json({
        name: "public-lib", versions: { [version]: { name: "public-lib", version } }, time: { [version]: "2020-01-01T00:00:00Z" }
      });
      if (url.pathname === "/repos/team/releases/releases") {
        return Response.json([{ id: 9, tag_name: "v1.0.0", draft: false, prerelease: false }]);
      }
      if (url.pathname === "/repos/team/releases/releases/9/assets") {
        return Response.json([{ id: 10, name: "lib-1.0.0.tgz", state: "uploaded", size: 100, digest: "sha256:" + "1".repeat(64) }]);
      }
      throw new Error("Unexpected request");
    });
    const report = await json(0, ...preview, "--check-npm", "--check-github");
    expect(report.packages).toMatchObject([
      { name: "lib", status: "REMOTE" }, { name: "public-lib", status: "PASS" }
    ]);
    expect(fetcher).toHaveBeenCalledTimes(3);
    for (const [input, init] of fetcher.mock.calls) {
      const url = new URL(String(input));
      const credential = new Headers(init?.headers).get("authorization");
      if (url.href === "https://registry.npmjs.org/public-lib") expect(credential).toBe("Bearer SECRET-npm");
      else {
        expect(url.origin).toBe("https://api.github.com");
        expect(credential).toBe("Bearer SECRET");
      }
    }
    expect(await readdir(root)).not.toContain("cache");
  });

  it("keeps OSV read-only and requires a usable local snapshot for pnpm checks", async () => {
    await candidate({ security: { malware: { enabled: true, action: "block" } } });
    await save("app/pnpm-lock.yaml", { lockfileVersion: "9.0", packages: { "lib@1.0.0": {} } });
    const report = await json(2, ...preview, "--offline", "--lockfile", "app/pnpm-lock.yaml");
    expect(report.packages).toMatchObject([{ status: "ERROR", checks: { OSV: expect.stringContaining("ERROR") } }]);
    expect(await readdir(root)).not.toContain("cache");
    expect(fetcher).not.toHaveBeenCalled();
  });

  it("rejects a symbolic link to a valid policy file", async ({ skip }) => {
    await candidate({ security: {} });
    try {
      await symlink(path.join(root, file), path.join(root, "link.json"), "file");
    } catch (error) {
      if (process.platform === "win32" && (error as NodeJS.ErrnoException).code === "EPERM") {
        return skip("Creating file symlinks requires Developer Mode or an elevated Windows process.");
      }
      throw error;
    }
    expect((await json(2, "--policy-file", "link.json")).error).toContain("--policy-file");
  });

  it("rejects invalid UTF-8 even inside a note that permits arbitrary text", async () => {
    const lib = { generated: [{ kind: "pin", value: version }], note: "SECRET" };
    await candidate({ allowlist: { packages: { lib } } });
    expect((await json(0, ...preview)).summary.PASS).toBe(1);
    const bytes = await readFile(path.join(root, file));
    bytes[bytes.indexOf("SECRET")] = 0xff;
    await writeFile(path.join(root, file), bytes);
    expect((await json(2, ...preview)).error).toContain("UTF-8");
  });

  it("fails closed on missing, expired or malformed input and never exposes candidate data", async () => {
    expect((await json(2, ...preview)).error).toContain("--policy-file");
    await candidate({ security: {} });
    for (const args of [["--policy-file="], ["--policy-file", " "], [...preview, ...preview], [...preview, "--offline", "--check-github"]]) {
      expect((await json(2, ...args)).error).toContain("miopa check");
    }
    const valid = JSON.stringify({ schemaVersion: 1, revision: 7, security: {} });
    for (const text of ["{SECRET", valid.replace('"revision":7', '"revision":1,"revision":7'),
      valid.replace('"security":{}', '"security":{},"expiresAt":"2000-01-01T00:00:00Z"'),
      valid + " ".repeat(maxPolicyBytes), "\uFEFF" + valid]) {
      await writeFile(path.join(root, file), text);
      expect((await json(2, ...preview)).error).toBeTruthy();
    }
    expect(await readdir(root)).not.toContain("cache");
    expect(fetcher).not.toHaveBeenCalled();
  });
});
