import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { create } from "tar";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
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
    return { root: project, manager, registries: client.clientRegistries(settings, manager), settings,
      lockDirs: [project], manifests: [], ignoredConfigs: [] };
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
      [path.join(root, "web"), "npm"], [path.join(root, "tools"), "pnpm"]
    ]);
    expect(fetcher).toHaveBeenCalledTimes(3);
    const text = await runCheck([...flags, ...server, "--check-github"], root);
    expect(text.lines.join("\n")).toMatch(/OK Web[\s\S]*REMOTE lib@1.0.0[\s\S]*OK Tools/);
    expect(fetcher).toHaveBeenCalledTimes(6);
    expect(await readdir(root)).not.toContain("releases");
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
