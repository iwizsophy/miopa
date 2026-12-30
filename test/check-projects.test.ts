import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { create } from "tar";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DatabaseSync } from "node:sqlite";
import { distribution } from "./distribution-fixture";
import { resolveStartCommandOptions } from "../src/config";
import { runDoctor } from "../src/doctor";
import { policyFile, readSnapshot, updatePolicy } from "../src/policy-store";
import { releaseCacheFile } from "../src/release-cache";
import { createServer } from "../src/server";
import { runCheck } from "../src/check";
import * as client from "../src/doctor-client";

const gate = "http://127.0.0.1:4873/";
const rule = { repository: "example/libs", assetPattern: "lib-*.tgz", versionRange: "1.x", onDemand: true };
const version = "1.0.0";
const flags = ["--projects", "lists/projects.json"];
const server = ["--server-dir", "gate"];
const fetcher = vi.fn<typeof fetch>();
let root: string;
const dirs = new Map<string, Record<string, string>>();
const json = (file: string, data: unknown) => writeFile(path.join(root, file), JSON.stringify(data));
const config = (data: object, dir = "gate") => json(dir + "/miopa.config.json", { mode: "through", ...data });
const npm = (entries: Record<string, object>) => json("web/package-lock.json", { lockfileVersion: 3, packages: entries });
const pnpm = (entry: string) => writeFile(path.join(root, "tools/pnpm-lock.yaml"),
  "lockfileVersion: '9.0'\npackages:\n  'lib@1.0.0': " + entry + "\n");

async function list(paths: Record<string, string>) {
  await json(flags[1], { projects: Object.entries(paths).map(([name, file]) => ({ name, lockfile: "../" + file })) });
}

async function report(code: number, ...args: string[]) {
  const result = await runCheck([...flags, ...args, "--json"], root);
  expect(result.exitCode, result.lines.join("\n")).toBe(code);
  expect(result.lines).toHaveLength(1);
  expect(result.lines[0]).not.toMatch(/SECRET|https?:|miopa-multi-|forbidden-path|node_modules/);
  const data = JSON.parse(result.lines[0]);
  expect(data.exitCode).toBe(code);
  return data;
}

beforeEach(async () => {
  root = await mkdtemp(path.join(os.tmpdir(), "miopa-multi-"));
  for (const name of ["web", "tools", "gate", "lists", "broken"]) await mkdir(path.join(root, name));
  for (const key of Object.keys(process.env)) if (key.startsWith("MIOPA_")) vi.stubEnv(key, undefined);
  vi.stubEnv("GH_TOKEN", "SECRET");
  vi.stubEnv("MIOPA_RELEASE_CACHE_DIR", path.join(root, "releases"));
  vi.stubEnv("MIOPA_POLICY_CACHE_DIR", path.join(root, "policy"));
  vi.spyOn(os, "homedir").mockReturnValue(path.join(root, "home"));
  vi.stubGlobal("fetch", fetcher.mockReset().mockRejectedValue(new Error("Unexpected fetch SECRET")));
  dirs.clear();
  vi.spyOn(client, "inspectClient").mockImplementation(async (project, manager = "npm") => {
    const name = path.basename(project);
    if (name === "broken") throw new Error("SECRET failed client");
    const settings = { registry: gate, ...dirs.get(name) };
    return { root: project, manager, origins: new Map(), registries: client.clientRegistries(settings, manager), settings,
      lockDirs: [project], manifests: [{ label: path.join(project, "package.json"), data: {} }], ignoredConfigs: [],
      version: async () => "12.0.0" };
  });
  await config({ githubReleases: { lib: rule } });
  await npm({ "node_modules/lib": { version } });
  await pnpm("{}");
  await list({ Web: "web/package-lock.json", Tools: "tools/pnpm-lock.yaml" });
});

afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  await rm(root, { recursive: true, force: true });
});

function online(bytes = Buffer.from("test"), paged = false) {
  const digest = "sha256:" + createHash("sha256").update(bytes).digest("hex");
  fetcher.mockImplementation(async input => {
    const url = new URL(String(input));
    if (url.origin !== "https://api.github.com") throw new Error("Unexpected registry");
    if (url.pathname.endsWith("/releases")) {
      if (paged && url.searchParams.get("page") === "1") {
        url.searchParams.set("page", "2");
        return Response.json([], { headers: { link: "<" + url + '>; rel="next"' } });
      }
      return Response.json([{ id: 1, tag_name: version, draft: false, prerelease: false }]);
    }
    if (url.pathname.endsWith("/1/assets")) return Response.json([
      { id: 9, name: "lib-1.0.0.tgz", state: "uploaded", size: bytes.length, digest }
    ]);
    if (url.pathname.endsWith("/assets/9")) return new Response(new Uint8Array(bytes));
    throw new Error("Unexpected request");
  });
}

describe("check --projects", () => {
  it("uses list-relative locks and each client, reusing paginated GitHub listings only within this run", async () => {
    online(undefined, true);
    const result = await report(0, ...server, "--fresh-github");
    expect(result).toMatchObject({
      issues: [], freshGithub: true, summary: { total: 2, ok: 2, failed: 0, errors: 0, packages: { total: 2, REMOTE: 2 } },
      projects: [
        { name: "Web", status: "OK", exitCode: 0, packages: [{ source: "github", status: "REMOTE" }] },
        { name: "Tools", status: "OK", exitCode: 0, packages: [{ source: "github", status: "REMOTE" }] }
      ]
    });
    expect(vi.mocked(client.inspectClient).mock.calls).toEqual([
      [path.join(root, "web"), "npm", undefined, { listedLock: true }],
      [path.join(root, "tools"), "pnpm", undefined, { listedLock: true }]
    ]);
    expect(fetcher).toHaveBeenCalledTimes(3);
    const text = await runCheck([...flags, ...server, "--check-github"], root);
    expect(text.lines.join("\n")).toMatch(/OK Web[\s\S]*REMOTE lib@1.0.0[\s\S]*OK Tools/);
    expect(fetcher).toHaveBeenCalledTimes(6);
    expect(await readdir(root)).not.toContain("releases");
  });

  it("does not fall back to an empty through configuration for a missing server directory", async () => {
    vi.stubEnv("MIOPA_MODE", "through");
    const result = await report(2, "--server-dir", "SECRET", "--offline", "--stats");
    expect(result.summary.errors).toBe(2);
    expect(result.projects).toMatchObject([
      { name: "Web", status: "ERROR", reasonCode: "CONFIG_INVALID" },
      { name: "Tools", status: "ERROR", reasonCode: "CONFIG_INVALID" }
    ]);
    expect(fetcher).not.toHaveBeenCalled();
  });

  it("groups missing versions by cause across projects and prints guidance once, even for aliases", async () => {
    await npm({ "node_modules/lib": { version }, "node_modules/alias": { name: "lib", version } });
    fetcher.mockImplementation(async () => Response.json([]));
    const args = [...server, "--fresh-github"];
    const result = await report(1, ...args);
    expect(result.issues).toMatchObject([{
      name: "lib", version, status: "MISSING", source: "github", projects: ["Web", "Tools"],
      reasonCode: "GITHUB_RELEASE_MISSING", suggestions: [expect.stringMatching(/published/i)]
    }]);
    expect(result.summary.packages).toMatchObject({ total: 3, MISSING: 3 });
    expect(result.projects[0].packages[1].suggestions).toEqual(result.issues[0].suggestions);
    expect(JSON.stringify(result.issues)).not.toMatch(/keepVersions|onDemand/);
    const output = (await runCheck([...flags, ...args], root)).lines.join("\n");
    expect(output).toMatch(/lib@1.0.0.*GITHUB_RELEASE_MISSING.*Web, Tools/);
    expect(output.split(result.issues[0].suggestions[0])).toHaveLength(2);
  });

  it("finds shared registry needs without fetching or changing the ordinary offline check", async () => {
    await config({});
    const normal = await report(0, ...server, "--offline");
    expect(normal.summary.packages.PASS).toBe(2);
    expect(normal).not.toHaveProperty("requireLocal");
    expect(normal.projects[0].packages[0]).not.toHaveProperty("delivery");
    const args = [...server, "--offline", "--require-local"];
    const strict = await report(1, ...args, "--stats");
    expect(strict.summary).toMatchObject({ failed: 2, packages: { MISSING: 2 } });
    expect(strict.issues).toMatchObject([{ name: "lib", version, source: "registry", reasonCode: "REGISTRY_REQUIRED",
      projects: ["Web", "Tools"] }]);
    const text = (await runCheck([...flags, ...args], root)).lines.join("\n");
    expect(text).toMatch(/lib@1.0.0 .*NEEDS_REGISTRY.*current: PASS/);
    expect(text).toMatch(/REGISTRY_REQUIRED.*Web, Tools/);
    await list({ Web: "web/package-lock.json", Missing: "no/lock.json" });
    expect((await report(2, ...args)).summary).toMatchObject({ failed: 1, errors: 1 });
    expect(fetcher).not.toHaveBeenCalled();
  });

  it("groups warnings across successful projects while keeping exit code zero", async () => {
    await config({});
    const integrity = "sha512-" + Buffer.alloc(64).toString("base64");
    await json("candidate.json", { schemaVersion: 1, revision: 9, allowlist: { packages: {
      lib: { generated: [{ kind: "pin", value: version, integrity }] }
    } } });
    const result = await report(0, ...server, "--policy-file", "candidate.json", "--offline");
    expect(result.summary).toMatchObject({ total: 2, ok: 2, failed: 0, errors: 0, packages: { WARN: 2 } });
    expect(result.issues).toMatchObject([{
      status: "WARN", reasonCode: "PIN_UNCONFIRMED", projects: ["Web", "Tools"],
      suggestions: [expect.stringContaining("--verify-archives")]
    }]);
    expect(fetcher).not.toHaveBeenCalled();
  });

  it("keeps different causes separate and leaves errors without package identities on the project", async () => {
    await list({ Web: "web/package-lock.json", Tools: "tools/pnpm-lock.yaml", Missing: "no/lock.json" });
    await config({ packageSources: { lib: "local" } }, "web");
    await config({ githubReleases: { lib: rule } }, "tools");
    const result = await report(2, "--offline");
    expect(result.issues).toMatchObject([
      { name: "lib", version, projects: ["Web"], reasonCode: "LOCAL_ARCHIVE_MISSING" },
      { name: "lib", version, projects: ["Tools"], reasonCode: "GITHUB_CACHE_MISS" }
    ]);
    expect(result.projects[2]).toMatchObject({
      reasonCode: "LOCKFILE_INVALID", suggestions: [expect.stringMatching(/lockfile/)]
    });
  });

  it("suggests an exact startup version or on-demand access only for an available, eligible archive", async () => {
    await config({ githubReleases: { lib: { ...rule, onDemand: false } } });
    online();
    fetcher.mockResolvedValueOnce(Response.json([version, "1.1.0"].map((tag_name, i) =>
      ({ id: 1 + i, tag_name, draft: false, prerelease: false }))));
    const result = await report(1, ...server, "--fresh-github");
    expect(result.issues).toMatchObject([{
      name: "lib", version, reasonCode: "GITHUB_NOT_SELECTED", projects: ["Web", "Tools"],
      suggestions: [expect.stringContaining("onDemand"), expect.stringMatching(/keepVersions.*keepLatest/)]
    }]);
    expect(fetcher).toHaveBeenCalledTimes(2);
  });

  it("continues after lockfile or client errors, preserves order and gives exit 2 priority", async () => {
    await json("broken/npm-shrinkwrap.json", { lockfileVersion: 3, packages: {} });
    await json("web/bad.json", { SECRET: "broken" });
    await list({ Missing: "forbidden-path/a.json", Bad: "web/bad.json", Web: "web/package-lock.json",
      Broken: "broken/npm-shrinkwrap.json", Tools: "tools/pnpm-lock.yaml" });
    dirs.set("web", { registry: "https://SECRET.invalid/" });
    await config({ packageSources: { lib: "local" } });
    const result = await report(2, ...server, "--offline");
    expect(result.projects).toMatchObject([
      { name: "Missing", status: "ERROR", exitCode: 2, error: expect.stringMatching(/lockfile/i) },
      { name: "Bad", status: "ERROR" },
      { name: "Web", status: "FAIL", packages: [{ status: "BYPASS", reasonCode: "CLIENT_REGISTRY_BYPASS" }] },
      { name: "Broken", status: "ERROR", reasonCode: "CLIENT_UNAVAILABLE", error: expect.stringMatching(/client|manager/i) },
      { name: "Tools", status: "FAIL", packages: [{ status: "MISSING" }] }
    ]);
    expect(result.summary).toMatchObject({ total: 5, ok: 0, failed: 2, errors: 3, packages: { total: 2, BYPASS: 1, MISSING: 1 } });
    const text = await runCheck([...flags, ...server], root);
    expect(text.lines.join("\n")).toMatch(/ERROR Missing[\s\S]*FAIL Web[\s\S]*ERROR Broken[\s\S]*FAIL Tools/);
    expect(text.lines.join("\n")).not.toMatch(/SECRET|forbidden-path/);
    expect(fetcher).not.toHaveBeenCalled();
  });

  it("uses each project's own server root by default and never mixes identical names across sources", async () => {
    await config({ packageSources: { lib: "local" } }, "web");
    await config({}, "tools");
    expect((await report(1, "--offline")).projects).toMatchObject([
      { status: "FAIL", packages: [{ source: "local", status: "MISSING" }] },
      { status: "OK", packages: [{ source: "registry", status: "PASS" }] }
    ]);
    dirs.set("tools", { registry: "https://other.invalid/" });
    expect((await report(1, ...server, "--offline")).summary.packages).toMatchObject({ BYPASS: 1, MISSING: 1 });
    expect((await report(1, ...server, "--registry", gate, "--offline")).summary.packages.MISSING).toBe(2);
    expect(fetcher).not.toHaveBeenCalled();
  });

  it("isolates load failures and retains results for package-level errors", async () => {
    await json("web/miopa.config.json", { unknown: "SECRET" });
    await config({ security: { releaseAge: { minimumDays: 2 } } }, "tools");
    const result = await report(2, "--offline");
    expect(result.projects).toMatchObject([
      { status: "ERROR", error: expect.stringMatching(/configuration/) },
      { status: "ERROR", packages: [{ status: "ERROR", source: "registry" }] }
    ]);
    expect(result.summary).toMatchObject({ total: 2, errors: 2, packages: { total: 1, ERROR: 1 } });
  });

  it("checks aliases, nested versions and distinct hashes independently within the same candidate policy", async () => {
    await config({});
    await json("proposed.json", { schemaVersion: 1, revision: 8, githubReleases: { lib: rule } });
    await npm({ "node_modules/other/node_modules/lib": { version: "2.0.0" },
      "node_modules/alias": { name: "lib", version }, "node_modules/lib": { version, integrity: "sha256-SECRET" } });
    online();
    const result = await report(1, ...server, "--policy-file", "proposed.json", "--fresh-github");
    expect(result.simulation).toBe(true);
    expect(result.issues).toMatchObject([
      { name: "lib", version, reasonCode: "GITHUB_INTEGRITY_MISMATCH", projects: ["Web"] },
      { name: "lib", version: "2.0.0", reasonCode: "GITHUB_POLICY_BLOCK", projects: ["Web"] }
    ]);
    expect(result.projects[0]).toMatchObject({ status: "FAIL", policyRevision: 8, summary: { REMOTE: 1, BLOCK: 2 } });
    expect(result.projects[0].packages).toContainEqual(expect.objectContaining({ name: "lib", alias: "alias", status: "REMOTE" }));
    expect(result.projects[1]).toMatchObject({ status: "OK", policyRevision: 8, summary: { REMOTE: 1 } });
    expect(fetcher).toHaveBeenCalledTimes(2);
    expect(await readdir(root)).not.toContain("policy");
  });

  it("does not keep the first local verdict after a candidate expires in the second project", async () => {
    const now = Date.parse("2031-01-01T00:00:00Z");
    const clock = vi.spyOn(Date, "now").mockReturnValue(now);
    await config({});
    await json("proposed.json", {
      schemaVersion: 1, revision: 7, expiresAt: "2031-01-01T00:00:01Z", githubReleases: { lib: rule }
    });
    const inspect = vi.mocked(client.inspectClient);
    const read = inspect.getMockImplementation()!;
    inspect.mockImplementationOnce(read).mockImplementationOnce(async (...args) => {
      clock.mockReturnValue(now + 1000);
      return read(...args);
    });
    const result = await report(2, ...server, "--policy-file", "proposed.json", "--offline", "--require-local");
    expect(result).toMatchObject({ simulation: true, requireLocal: true, summary: { errors: 2 },
      projects: [{ name: "Web", reasonCode: "POLICY_EXPIRED" }, { name: "Tools", reasonCode: "POLICY_EXPIRED" }] });
    expect(fetcher).not.toHaveBeenCalled();
  });

  it.each(["client", "listing"])("stops using an expired candidate after the first %s lookup", async phase => {
    const now = Date.parse("2031-01-01T00:00:00Z");
    const clock = vi.spyOn(Date, "now").mockReturnValue(now);
    await config({});
    await json("proposed.json", {
      schemaVersion: 1, revision: 7, expiresAt: "2031-01-01T00:00:01Z", githubReleases: { lib: rule }
    });
    if (phase === "client") {
      const inspect = vi.mocked(client.inspectClient);
      const read = inspect.getMockImplementation()!;
      inspect.mockImplementationOnce(async (...args) => {
        const result = await read(...args);
        clock.mockReturnValue(now + 1000);
        return result;
      });
    } else {
      fetcher.mockImplementationOnce(async () => {
        clock.mockReturnValue(now + 1000);
        return Response.json([]);
      });
    }
    const result = await report(2, ...server, "--policy-file", "proposed.json", "--fresh-github");
    expect(result).toMatchObject({
      simulation: true, issues: [], summary: { errors: 2, packages: { total: 0 } },
      projects: [{ name: "Web", reasonCode: "POLICY_EXPIRED" }, { name: "Tools", reasonCode: "POLICY_EXPIRED" }]
    });
    expect(client.inspectClient).toHaveBeenCalledOnce();
    expect(fetcher).toHaveBeenCalledTimes(phase === "client" ? 0 : 1);
  });

  it("stops scheduling packages once the candidate expires, without reporting a partial project", async () => {
    const now = Date.parse("2031-01-01T00:00:00Z");
    const clock = vi.spyOn(Date, "now").mockReturnValue(now);
    const names = Array.from({ length: 12 }, (_, i) => "lib-" + i);
    await config({});
    await npm(Object.fromEntries(names.map(name => ["node_modules/" + name, { version }])));
    await json("proposed.json", {
      schemaVersion: 1, revision: 7, expiresAt: "2031-01-01T00:00:01Z",
      githubReleases: Object.fromEntries(names.map(name => [name, { ...rule, repository: "example/" + name }]))
    });
    fetcher.mockImplementation(async () => {
      clock.mockReturnValue(now + 1000);
      return Response.json([]);
    });
    const result = await report(2, ...server, "--policy-file", "proposed.json", "--fresh-github");
    expect(result).toMatchObject({
      issues: [], summary: { errors: 2, packages: { total: 0 } },
      projects: [{ reasonCode: "POLICY_EXPIRED" }, { reasonCode: "POLICY_EXPIRED" }]
    });
    expect(fetcher.mock.calls.length).toBeGreaterThan(0);
    expect(fetcher.mock.calls.length).toBeLessThanOrEqual(6);
    expect(client.inspectClient).toHaveBeenCalledOnce();
  });

  it.each(["lib-1.0.0.tgz", "miopa-local/" + version + "/" + Buffer.alloc(64).toString("base64url") + ".tgz"])(
    "groups a policy restriction across clients even when npm locked a GitHub path %s", async filename => {
      await config({ githubReleases: { lib: { ...rule, versionRange: "2.x" } } });
      await npm({ "node_modules/lib": { version, resolved: gate + "lib/-/" + filename } });
      const result = await report(1, ...server, "--fresh-github");
      expect(result.issues).toMatchObject([
        { name: "lib", version, source: "github", reasonCode: "GITHUB_POLICY_BLOCK", projects: ["Web", "Tools"] }
      ]);
      for (const project of result.projects) {
        expect(project.packages).toMatchObject([{ status: "BLOCK", currentStatus: "BLOCK", suggestions: [expect.stringContaining("versionRange")] }]);
      }
      expect(fetcher).not.toHaveBeenCalled();
    });

  it("retries a failed listing for the next project but respects a shared rate limit", async () => {
    online();
    fetcher.mockResolvedValueOnce(new Response("SECRET", { status: 503 }));
    const recovered = await report(2, ...server, "--fresh-github");
    expect(recovered.projects).toMatchObject([
      { status: "ERROR", packages: [{ reasonCode: "GITHUB_UNAVAILABLE" }] },
      { status: "OK", packages: [{ status: "REMOTE" }] }
    ]);
    expect(fetcher).toHaveBeenCalledTimes(3);
    fetcher.mockClear().mockResolvedValueOnce(new Response("SECRET", { status: 429, headers: { "retry-after": "120" } }));
    const limited = await report(2, ...server, "--fresh-github");
    expect(limited.issues).toMatchObject([{ reasonCode: "GITHUB_RATE_LIMIT", projects: ["Web", "Tools"] }]);
    expect(fetcher).toHaveBeenCalledOnce();
  });

  it("does not share listings across different credentials", async () => {
    const previous = vi.mocked(client.inspectClient).getMockImplementation()!;
    vi.mocked(client.inspectClient).mockImplementation(async (dir, manager) => {
      vi.stubEnv("GH_TOKEN", "SECRET-" + manager);
      return previous(dir, manager);
    });
    online();
    await report(0, ...server, "--check-github");
    expect(fetcher.mock.calls.map(([, init]) => new Headers(init?.headers).get("authorization"))).toEqual([
      "Bearer SECRET-npm", "Bearer SECRET-npm", "Bearer SECRET-pnpm", "Bearer SECRET-pnpm"
    ]);
  });

  it("compares each lock against the actual archive without saving it", async () => {
    await mkdir(path.join(root, "package"));
    await json("package/package.json", { name: "lib", version });
    const file = path.join(root, "tool.tgz");
    await create({ cwd: root, gzip: true, file }, ["package/package.json"]);
    const bytes = await readFile(file);
    const good = "sha512-" + createHash("sha512").update(bytes).digest("base64");
    const bad = "sha512-" + createHash("sha512").update("wrong").digest("base64");
    await npm({ "node_modules/lib": { version, integrity: good } });
    await pnpm("{resolution: {integrity: '" + bad + "'}}");
    online(bytes);
    const result = await report(1, ...server, "--verify-archives", "--fresh-github");
    expect(result.projects).toMatchObject([
      { status: "OK", packages: [{ status: "PASS" }] }, { status: "FAIL", packages: [{ status: "BLOCK" }] }
    ]);
    expect(fetcher.mock.calls.filter(([u]) => new URL(String(u)).pathname.endsWith("/1/assets"))).toHaveLength(1);
    expect(await readdir(root)).not.toContain("releases");
  });

  it.each(["--gate-url", "--registry"])("identifies an invalid %s once before launching any client", async option => {
    const result = await report(2, ...server, option, "ftp://SECRET.invalid/");
    expect(result).toMatchObject({ reasonCode: "INVALID_OPTIONS", error: expect.stringContaining(option),
      suggestions: [expect.any(String)] });
    expect(result.projects).toBeUndefined();
    expect(client.inspectClient).not.toHaveBeenCalled();
    expect(fetcher).not.toHaveBeenCalled();
  });

  it("rejects invalid lists and incompatible combinations before loading projects", async () => {
    for (const options of [["--projects", "SECRET"], ["--project", "web"], ["--manager", "npm"],
      ["--lockfile", "SECRET.json"], ["--offline", "--fresh-github"], ["--policy-file", "SECRET", "--verify-archives"]]) {
      expect((await report(2, ...options)).error).toContain("miopa check");
    }
    await json(flags[1], { projects: [{ name: "Web", lockfile: "SECRET.json" }, { name: "WEB", lockfile: "b.json" }] });
    expect(await report(2)).toMatchObject({ reasonCode: "PROJECT_LIST_INVALID", error: expect.stringContaining("--projects") });
    expect(client.inspectClient).not.toHaveBeenCalled();
    expect(fetcher).not.toHaveBeenCalled();
  });

  it("refuses a linked lock directory before invoking that project's client", async () => {
    await symlink(path.join(root, "web"), path.join(root, "linked"), process.platform === "win32" ? "junction" : "dir");
    await list({ Link: "linked/package-lock.json", Tools: "tools/pnpm-lock.yaml" });
    const result = await report(2, ...server, "--offline");
    expect(result.projects).toMatchObject([{ status: "ERROR" }, { status: "FAIL" }]);
    expect(client.inspectClient).toHaveBeenCalledOnce();
  });
});

describe("verification preview", () => {
  const preview = [...server, "--preview-verification"];
  const doctor = async () => {
    const result = await runDoctor([...preview, "--project", "web", "--check-github", "--json"], root);
    expect(result.lines).toHaveLength(1);
    expect(result.lines[0]).not.toMatch(/SECRET|private-reason|miopa-multi-|node_modules/);
    return JSON.parse(result.lines[0]);
  };

  it("uses one policy commit and one statement across managers without creating a cache", async () => {
    const { source, verify, paths, other, policyUrl, api } = await distribution(root, "lib");
    await config({ sharedPolicy: source });
    const result = await report(0, ...preview);
    expect(result).toMatchObject({ verificationPreview: true, summary: { total: 2, ok: 2 }, issues: [] });
    for (const project of result.projects) {
      expect(project).toMatchObject({ verification: { currentExitCode: 0, currentRevision: 2, requiredRevision: 2, signature: "VERIFIED" },
        packages: [{ name: "lib", version, currentStatus: "REMOTE", status: "REMOTE" }] });
    }
    for (const route of [policyUrl, policyUrl + ".sig", api, api + "/1/assets", api + "/assets/12"]) {
      expect(paths.filter(p => p === route)).toHaveLength(1);
    }
    expect(paths).not.toContain(api + "/assets/11");
    expect(verify).toHaveBeenCalledOnce();
    expect(other).toEqual([]);
    expect(await doctor()).toMatchObject({ current: { exitCode: 0 }, required: { exitCode: 0 }, exitCode: 0 });
    for (const folder of ["policy", "releases"]) await expect(readdir(path.join(root, folder))).rejects.toHaveProperty("code", "ENOENT");
  });

  it.each([
    ["invalid", 1, "POLICY_SIGNATURE_INVALID"], [404, 1, "POLICY_SIGNATURE_MISSING"], [503, 2, "POLICY_UNAVAILABLE"]
  ] as const)("separates signature result %s from the current decision", async (signature, code, reasonCode) => {
    const { source, state, other } = await distribution(root, "lib");
    await config({ sharedPolicy: source });
    state.signature = signature;
    const result = await report(code, ...preview);
    expect(result.issues).toMatchObject([{ name: "lib", version, reasonCode, projects: ["Web", "Tools"] }]);
    expect(result.issues[0].suggestions[0]).toBeTruthy();
    expect(result.projects[0].packages[0]).toMatchObject({ currentStatus: "REMOTE", status: code === 1 ? "BLOCK" : "ERROR" });
    const diagnosis = await doctor();
    expect(diagnosis).toMatchObject({ current: { exitCode: 0 }, required: { exitCode: code }, exitCode: code });
    expect(diagnosis.required.lines.join()).toContain(reasonCode);
    expect(other).toEqual([]);
  });

  it("fails closed on an empty lock without trusted keys and rejects incompatible flags", async () => {
    const { source } = await distribution(root, "lib");
    await config({ sharedPolicy: { ...source, trustedKeys: undefined } });
    await npm({});
    const result = await report(1, ...preview);
    expect(result.projects[0]).toMatchObject({ exitCode: 1, packages: [], verification: {
      currentExitCode: 0, failure: { reasonCode: "POLICY_KEY_MISSING" }
    } });
    expect((await runCheck([...flags, ...preview], root)).lines.join()).toContain("POLICY_KEY_MISSING");
    for (const invalid of [["--offline"], ["--policy-file", "proposal"], ["--fresh-github"], ["--gate-url", gate], ["--registry", gate]]) {
      expect(await report(2, ...preview, ...invalid)).toMatchObject({ reasonCode: "INVALID_OPTIONS" });
    }
    expect((await runDoctor(["--preview-verification"], root)).exitCode).toBe(2);
  });

  it("reports affected projects and remediation for a missing or invalid release proof", async () => {
    const { state, release, other } = await distribution(root, "lib");
    await config({ githubReleases: { lib: release } });
    state.immutable = false;
    const result = await report(1, ...preview);
    expect(result.issues).toMatchObject([{ reasonCode: "GITHUB_ATTESTATION_MISSING", projects: ["Web", "Tools"] }]);
    expect((await doctor()).required.lines.join()).toContain("GITHUB_ATTESTATION_MISSING");
    const text = (await runCheck([...flags, ...preview], root)).lines.join("\n");
    expect(text).toContain("current: REMOTE");
    expect(text).toContain("lib@1.0.0");
    expect(text).toContain("Web, Tools");
    expect(text).toContain("immutable");
    state.immutable = true;
    state.commit = "b".repeat(40);
    expect((await report(1, ...preview)).issues[0].reasonCode).toBe("GITHUB_ATTESTATION_INVALID");
    state.unavailable = true;
    expect((await report(2, ...preview)).issues[0].reasonCode).toBe("GITHUB_ATTESTATION_UNAVAILABLE");
    expect(other).toEqual([]);
  });

  it("detects a local manual collision before enforcement and never consults public npm", async () => {
    const { release, directory, other } = await distribution(root, "lib");
    await config({ githubReleases: { lib: release }, localDir: directory });
    const result = await report(1, ...preview);
    expect(result.projects[0].packages[0]).toMatchObject({ currentStatus: "PASS", status: "BLOCK", reasonCode: "GITHUB_ATTESTATION_LOCAL" });
    expect((await doctor()).required.lines.join()).toContain("GITHUB_ATTESTATION_LOCAL");
    expect(other).toEqual([]);
  });

  it("verifies the actual archive once for matching locks but always requires the strict evidence", async () => {
    const { release, state, verify, paths, api, integrity } = await distribution(root, "lib");
    await config({ githubReleases: { lib: release } });
    await npm({ "node_modules/lib": { version, integrity } });
    await pnpm("{resolution: {integrity: '" + integrity + "'}}");
    const result = await report(0, ...preview, "--verify-archives");
    expect(result.summary.packages.PASS).toBe(2);
    for (const id of [11, 12]) expect(paths.filter(p => p === api + "/assets/" + id)).toHaveLength(1);
    expect(verify).toHaveBeenCalledOnce();
    state.immutable = false;
    const blocked = await report(1, ...preview, "--verify-archives");
    expect(blocked.projects[0].packages[0]).toMatchObject({ currentStatus: "PASS", status: "BLOCK",
      reasonCode: "GITHUB_ATTESTATION_MISSING" });
    state.immutable = true;
    await pnpm("{resolution: {integrity: 'sha512-" + Buffer.alloc(64).toString("base64") + "'}}");
    const conflict = await report(1, ...preview, "--verify-archives");
    expect(conflict.projects[1].packages[0]).toMatchObject({ currentStatus: "BLOCK", status: "BLOCK" });
  });

  it("does not reuse signed decisions or download checks from a different GitHub identity", async () => {
    const { source, paths, verify, api, policyUrl } = await distribution(root, "lib");
    await config({ sharedPolicy: source });
    const inspect = vi.mocked(client.inspectClient).getMockImplementation()!;
    vi.mocked(client.inspectClient).mockImplementation(async (dir, manager) => {
      vi.stubEnv("GH_TOKEN", "SECRET-" + manager);
      return inspect(dir, manager);
    });
    await report(0, ...preview, "--verify-archives");
    for (const route of [api, api + "/assets/11", api + "/assets/12", policyUrl, policyUrl + ".sig"]) {
      expect(paths.filter(p => p === route)).toHaveLength(2);
    }
    expect(verify).toHaveBeenCalledTimes(2);
  });

  it("shows which route and setting need attention without disclosing the registry or project path", async () => {
    const { release } = await distribution(root, "lib");
    await config({ githubReleases: { lib: release } });
    dirs.set("web", { "@other:registry": "https://SECRET.invalid/" });
    expect(await doctor()).toMatchObject({ exitCode: 1, routingFindings: 1, routes: [
      { package: "@other/*", severity: "BYPASS", key: "@other:registry", code: "REGISTRY",
        suggestion: expect.stringContaining("scope overrides") }
    ] });
    const text = (await runDoctor([...preview, "--project", "web", "--check-github"], root)).lines.join("\n");
    expect(text).toContain("BYPASS [REGISTRY] @other/* @other:registry");
    expect(text).not.toMatch(/SECRET|miopa-multi-/);
    dirs.set("web", { registry: "https://SECRET.invalid/" });
    const reportData = await report(1, ...preview);
    expect(reportData.projects[0]).toMatchObject({ verification: { currentExitCode: 1,
      failure: { reasonCode: "CLIENT_REGISTRY_BYPASS" } } });
    expect(reportData.projects[1].exitCode).toBe(0);
  });

  it("matches run's local startup conditions and rejects conflicting archive or pnpm settings", async () => {
    const { release, directory, paths } = await distribution(root, "lib");
    await config({ host: "localhost", githubReleases: { lib: release } });
    expect((await report(2, ...preview)).issues[0].reasonCode).toBe("CONFIG_INVALID");
    await config({ githubReleases: { lib: { ...release, requireAttestation: true } }, localDir: directory });
    expect((await report(1, ...preview)).issues[0].reasonCode).toBe("GITHUB_ATTESTATION_LOCAL");
    expect((await doctor()).current.lines.join()).toContain("attestation");
    expect(paths).toEqual([]);
    await config({ githubReleases: { lib: release } });
    dirs.set("tools", { "git-branch-lockfile": "true" });
    const result = await report(2, ...preview);
    expect(result.projects[1].verification.failure).toMatchObject({ reasonCode: "LOCKFILE_INVALID",
      reason: expect.stringContaining("gitBranchLockfile") });
    dirs.clear();
    await config({ mode: "enforce" });
    expect((await report(2, ...preview)).issues[0].reasonCode).toBe("CONFIG_INVALID");
  });

  it("reports mandatory local trust failures on both sides without fetching policy or packages", async () => {
    const { strict, paths } = await distribution(root, "lib");
    await config({ sharedPolicy: { ...strict, trustedKeys: undefined } });
    const result = await report(1, ...preview);
    expect(result.projects[0]).toMatchObject({ verification: { currentExitCode: 1, failure: { reasonCode: "POLICY_KEY_MISSING" } } });
    const diagnostic = await doctor();
    expect(diagnostic.exitCode).toBe(1);
    expect(diagnostic.current.lines.join()).toContain("POLICY_KEY_MISSING");
    expect(paths).toEqual([]);
  });

  it("keeps authorization failures distinct from an offline signature and stops on expiry", async () => {
    const { source, state, doc, verify } = await distribution(root, "lib");
    await config({ sharedPolicy: source });
    state.policyStatus = 403;
    expect((await report(2, ...preview)).issues[0].reason).toContain("policy access");
    state.policyStatus = 200;
    const now = Date.now();
    state.document = { ...doc, expiresAt: new Date(now - 1000).toISOString() };
    expect((await report(2, ...preview)).issues[0].reasonCode).toBe("POLICY_EXPIRED");
    expect(verify).not.toHaveBeenCalled();
    state.document = { ...doc, expiresAt: new Date(now + 60_000).toISOString() };
    const clock = vi.spyOn(Date, "now").mockReturnValue(now);
    const verified = verify.getMockImplementation()!;
    verify.mockImplementation(async (...args) => {
      const result = await verified(...args);
      clock.mockReturnValue(now + 60_000);
      return result;
    });
    const expired = await report(2, ...preview);
    expect(expired.projects.every((p: { exitCode: number }) => p.exitCode === 2)).toBe(true);
    expect(expired.issues[0].reasonCode).toBe("POLICY_EXPIRED");
    expect(expired.projects[0].verification.currentExitCode).toBe(2);
    expect(expired.projects[0].packages[0].currentReasonCode).toBe("POLICY_EXPIRED");
    clock.mockReturnValue(now);
    expect((await doctor()).required.lines.join()).toContain("expired during inspection");
  });

  it("reads newer policy bytes and proofs without updating any revision, grant or deadline", async () => {
    const { source, strict, state, doc } = await distribution(root, "lib");
    await config({ sharedPolicy: strict });
    const options = await resolveStartCommandOptions([], path.join(root, "gate"));
    const app = await createServer(options);
    await app.close();
    const database = () => {
      const db = new DatabaseSync(releaseCacheFile(options), { readOnly: true });
      try {
        return ["release_checks", "release_attestations", "release_revisions", "metadata"].map(table =>
          db.prepare("SELECT * FROM " + table).all());
      } finally { db.close(); }
    };
    const initial = database();
    expect(initial[0]).toHaveLength(1);
    const cached = await readSnapshot(options);
    const before = await readFile(policyFile(options));
    state.document = { ...doc, revision: 3 };
    await config({ sharedPolicy: source });
    const result = await report(0, ...preview);
    expect(result.projects[0].policyRevision).toBe(3);
    expect((await doctor()).exitCode).toBe(0);
    expect(await readSnapshot(options)).toEqual(cached);
    expect(await readFile(policyFile(options))).toEqual(before);
    expect(database()).toEqual(initial);
    state.document = { ...doc, revision: 1 };
    expect((await report(2, ...preview)).issues[0].reasonCode).toBe("POLICY_CONFLICT");
    expect(await readFile(policyFile(options))).toEqual(before);
  });

  it.each([
    ["expired", "POLICY_EXPIRED"], ["rollback", "POLICY_CONFLICT"]
  ] as const)("reports both the %s policy and its missing signature in evaluation order", async (failure, reasonCode) => {
    const { source, strict, state, doc, paths } = await distribution(root, "lib");
    await config({ sharedPolicy: strict });
    await updatePolicy(await resolveStartCommandOptions([], path.join(root, "gate")));
    await config({ sharedPolicy: source });
    state.document = failure === "expired" ? { ...doc, expiresAt: "2000-01-01T00:00:00Z" } : { ...doc, revision: 1 };
    state.signature = 404;
    const result = await report(1, ...preview);
    expect(result.projects[0]).toMatchObject({
      verification: { currentExitCode: 2, signature: "REJECTED", failure: { reasonCode: "POLICY_SIGNATURE_MISSING" } },
      packages: [{ currentStatus: "ERROR", currentReasonCode: reasonCode, status: "BLOCK", reasonCode: "POLICY_SIGNATURE_MISSING" }]
    });
    const diagnosis = await doctor();
    expect(diagnosis).toMatchObject({ current: { exitCode: 2 }, required: { exitCode: 1 }, exitCode: 2 });
    expect(diagnosis.current.lines.join()).toContain(reasonCode);
    expect(diagnosis.required.lines.join()).toContain("POLICY_SIGNATURE_MISSING");
    expect(paths.join()).not.toContain("/releases");
  });

  it("keeps a signed offline decision independent of an expired online policy during a signature outage", async () => {
    const { source, strict, state, doc } = await distribution(root, "lib");
    await config({ sharedPolicy: strict });
    const options = await resolveStartCommandOptions([], path.join(root, "gate"));
    const active = await updatePolicy(options);
    await config({ sharedPolicy: source });
    state.document = { ...doc, revision: 3, expiresAt: "2000-01-01T00:00:00Z" };
    state.signature = 503;
    const result = await report(0, ...preview);
    expect(result.projects[0]).toMatchObject({
      verification: { currentExitCode: 2, requiredRevision: 2, signature: "OFFLINE" },
      packages: [{ currentStatus: "ERROR", currentReasonCode: "POLICY_EXPIRED", status: "REMOTE" }]
    });
    await npm({});
    const empty = (await report(0, ...preview)).projects[0];
    expect(empty.packages).toEqual([]);
    expect(empty.verification.currentFailure).toMatchObject({ reasonCode: "POLICY_EXPIRED", suggestions: [expect.any(String)] });
    expect(empty.verification.failure).toBeUndefined();
    expect((await runCheck([...preview, "--project", "web"], root)).lines.join()).toContain("Current: [POLICY_EXPIRED]");
    expect((await doctor()).required.lines.join()).toContain("POLICY_UNAVAILABLE");
    expect(await updatePolicy(options, true)).toMatchObject({ offline: true, digest: active.digest, deadline: active.deadline });
  });

  it("uses a still valid signed cache on a temporary outage, never after key retirement", async () => {
    const { state, strict, source, paths } = await distribution(root, "lib");
    await config({ sharedPolicy: strict });
    const options = await resolveStartCommandOptions([], path.join(root, "gate"));
    const active = await updatePolicy(options);
    state.policyStatus = 503;
    expect((await report(0, ...preview)).projects[0].verification.signature).toBe("OFFLINE");
    expect((await doctor()).exitCode).toBe(2);
    expect((await readSnapshot(options)).deadline).toBe(active.deadline);
    await config({ sharedPolicy: { ...source, trustedKeys: undefined } });
    expect((await report(1, ...preview)).issues[0].reasonCode).toBe("POLICY_KEY_MISSING");
    state.policyStatus = 200;
    state.signature = "invalid";
    await config({ sharedPolicy: strict });
    paths.length = 0;
    const denied = await report(1, ...preview);
    expect(denied.projects[0].packages[0]).toMatchObject({ currentStatus: "BLOCK", status: "BLOCK" });
    expect(paths.join()).not.toContain("/releases");
  });
});
