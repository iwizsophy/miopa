import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { create } from "tar";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { parsePolicy } from "../src/policy-document";
import { runCheck } from "../src/check";
import { runRefresh } from "../src/refresh-metadata";
import { resolveStartCommandOptions } from "../src/config";
import { runExplain } from "../src/explain";
import { runImport } from "../src/import-package";
import * as osv from "../src/osv-store";
import { releaseCacheFile, sha256 } from "../src/release-cache";
import { createServer } from "../src/server";
import { runStatus } from "../src/status";
import { runUpdatePolicy } from "../src/update-policy";
import { releaseCacheTestOptions } from "./release-cache-options";

const name = "@team/widget";
const metadata = "/@team%2fwidget";
const rule = { repository: "team/packages", assetPattern: "widget-*.tgz", versionRange: "1.x" };
const reservation = { packageSources: { "@team/*": "local" } };
const sharedPolicy = { repository: "team/policy", refreshMinutes: 1, maxAgeHours: 1, keepLatest: 1 };
const mapping = (settings = {}) => ({ githubReleases: { [name]: { ...rule, ...settings } } });
const standard = (version: string) => "/" + name + "/-/widget-" + version + ".tgz";
type App = Awaited<ReturnType<typeof createServer>>;
type Archive = { repository: string; version: string; id: number; file: string; bytes: Buffer };

describe("GitHub Releases from a shared policy", () => {
  let root: string;
  let document: object;
  let offline: boolean;
  let rateLimited: boolean;
  let now: number;
  const apps = new Set<App>();
  const archives: Archive[] = [];
  const calls: URL[] = [];
  let beforeDownload: ((archive: Archive) => Promise<void>) | undefined;

  async function configure(extra = {}) {
    await writeFile(path.join(root, "miopa.config.json"), JSON.stringify({ mode: "through", sharedPolicy, ...extra }));
  }

  function refresh(revision: number, settings: object) {
    document = { schemaVersion: 1, revision, ...settings };
    now += 60_000;
  }

  async function publish(version: string, repository = rule.repository, packageName = name) {
    const cwd = await mkdtemp(path.join(root, "fixture-"));
    await mkdir(path.join(cwd, "package"));
    await writeFile(path.join(cwd, "package/package.json"), JSON.stringify({ name: packageName, version, description: repository }));
    const file = path.join(cwd, "widget-" + version + ".tgz");
    await create({ cwd, gzip: true, file }, ["package/package.json"]);
    const entry = { repository, version, id: archives.length + 1, file, bytes: await readFile(file) };
    archives.push(entry);
    return entry;
  }

  async function start() {
    const app = await createServer(await resolveStartCommandOptions([], root));
    apps.add(app);
    return app;
  }

  async function listed(app: App, versions: string[]) {
    const response = await app.inject(metadata);
    expect(response.statusCode, response.body).toBe(200);
    const entries = response.json().versions;
    expect(Object.keys(entries).sort()).toEqual(versions);
    return (version: string) => new URL(entries[version].dist.tarball).pathname;
  }

  beforeEach(async () => {
    root = await mkdtemp(path.join(os.tmpdir(), "miopa-shared-releases-"));
    now = Date.now();
    offline = false;
    rateLimited = false;
    document = { schemaVersion: 1, revision: 1, ...mapping() };
    vi.spyOn(Date, "now").mockImplementation(() => now);
    vi.spyOn(os, "homedir").mockReturnValue(root);
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(console, "warn").mockImplementation(() => {});
    for (const key of Object.keys(process.env)) if (key.startsWith("MIOPA_")) vi.stubEnv(key, undefined);
    vi.stubEnv("GH_TOKEN", "test-token");
    vi.stubEnv("MIOPA_POLICY_CACHE_DIR", path.join(root, "policies"));
    vi.stubEnv("MIOPA_RELEASE_CACHE_DIR", path.join(root, "releases"));
    vi.stubGlobal("fetch", async (input: URL, init: RequestInit) => {
      const url = new URL(input);
      calls.push(url);
      if (url.origin !== "https://api.github.com") throw new Error("Unexpected registry access");
      if (offline) return new Response(null, { status: 503 });
      if (url.pathname === "/repos/team/policy/contents/miopa.policy.json") return Response.json(document);
      const [, repo, route] = /^\/repos\/([^/]+\/[^/]+)\/releases(.*)$/.exec(url.pathname) ?? [];
      if (!repo) throw new Error("Unexpected GitHub request");
      if (rateLimited) return new Response(null, { status: 429, headers: { "retry-after": "600" } });
      const releases = archives.filter(entry => entry.repository === repo);
      if (!route) return Response.json(releases.map(({ id, version }) => ({
        id, tag_name: "v" + version, draft: false, prerelease: false
      })));
      const entry = releases.find(({ id }) => route === "/" + id + "/assets" || route === "/assets/" + id);
      if (!entry) return new Response(null, { status: 404 });
      const asset = { id: entry.id, name: path.basename(entry.file), state: "uploaded",
        size: entry.bytes.length, digest: sha256(entry.bytes) };
      if (route.endsWith("/assets")) return Response.json([asset]);
      if (new Headers(init.headers).get("accept") !== "application/octet-stream") return Response.json(asset);
      await beforeDownload?.(entry);
      return new Response(new Uint8Array(entry.bytes));
    });
    await configure();
  });

  afterEach(async () => {
    for (const app of apps) await app.close();
    apps.clear();
    archives.length = 0;
    beforeDownload = undefined;
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    await rm(root, { recursive: true, force: true });
    expect(calls.splice(0).filter(url => url.origin !== "https://api.github.com")).toEqual([]);
  });

  const suspension = { suspendedVersions: { [name]: { "1.1.0": { reason: "Defect under investigation" } } } };

  it("rejects unassigned names, non-exact versions and unsafe suspension notes", async () => {
    const parse = (suspendedVersions: unknown, sources: object = reservation) =>
      parsePolicy(JSON.stringify({ schemaVersion: 1, revision: 1, ...sources, suspendedVersions }));
    for (const value of [null, [], { [name]: {} }, { [name.toUpperCase()]: { "1.0.0": { reason: "x" } } },
      ...["v1.0.0", "1.x", "1.0.0+other", "*"].map(v => ({ [name]: { [v]: { reason: "x" } } })),
      ...[null, {}, { reason: " " }, { reason: "x\nline" }, { reason: "x".repeat(241) },
        { reason: "ok", extra: 1 }].map(entry => ({ [name]: { "1.1.0": entry } }))]) {
      await expect(parse(value)).rejects.toThrow("Invalid shared policy");
    }
    await expect(parse(suspension.suspendedVersions, { packageSources: { [name]: "https://example.org" } })).rejects.toThrow();
    await expect(parse(suspension.suspendedVersions, { packageSources: {} })).rejects.toThrow();
  });

  it.each([true, false])("suspends the latest protected release on refresh and requires revalidation to resume (onDemand=%s)", async onDemand => {
    const prior = await publish("1.0.0");
    const blocked = await publish("1.1.0");
    const settings = mapping({ keepVersions: ["1.1.0"], onDemand });
    document = { schemaVersion: 1, revision: 1, ...settings };
    const app = await start();
    const before = (await app.inject(metadata)).json().versions["1.1.0"];
    const url = new URL(before.dist.tarball).pathname;
    expect((await app.inject(url)).rawPayload).toEqual(blocked.bytes);
    const count = calls.length;
    refresh(2, { ...settings, ...suspension });
    for (const path of [url, standard("1.1.0")]) {
      for (const method of ["GET", "HEAD"] as const) expect((await app.inject({ url: path, method })).statusCode).toBe(404);
    }
    const available = await listed(app, ["1.0.0"]);
    expect((await app.inject(metadata)).json()["dist-tags"].latest).toBe("1.0.0");
    expect((await app.inject(available("1.0.0"))).rawPayload).toEqual(prior.bytes);
    expect(calls.slice(count).some(call => call.pathname.endsWith("/assets/" + blocked.id))).toBe(false);
    const reason = await runExplain([name + "@1.1.0"], root);
    expect(reason.exitCode).toBe(1);
    expect(reason.lines.join(" ")).toContain("Defect under investigation");
    offline = true;
    const restarted = await start();
    expect((await restarted.inject(url)).statusCode).not.toBe(200);
    await listed(restarted, ["1.0.0"]);
    offline = false;
    refresh(3, settings);
    expect((await app.inject(url)).rawPayload).toEqual(blocked.bytes);
    expect(calls.slice(count).some(call => call.pathname.endsWith("/assets/" + blocked.id))).toBe(true);
  });

  it.each([reservation, mapping({ assetPattern: "*.tgz" })])("revokes prior GitHub access even when the source changes with the suspension (%j)", async next => {
    await publish("1.1.0");
    const app = await start();
    const url = (await listed(app, ["1.1.0"]))("1.1.0");
    expect((await app.inject(url)).statusCode).toBe(200);
    refresh(2, { ...next, ...suspension });
    expect((await app.inject(url)).statusCode).toBe(404);
    rateLimited = true;
    refresh(3, mapping());
    expect((await app.inject(url)).statusCode).toBe(404);
    expect((await app.inject(standard("1.1.0"))).statusCode).toBe(404);
  });

  it("does not discover startup-only releases when only the suspension reason changes", async () => {
    await publish("1.0.0");
    document = { schemaVersion: 1, revision: 1, ...mapping(), ...suspension };
    const app = await start();
    await publish("1.2.0");
    const before = calls.length;
    refresh(2, { ...mapping(), suspendedVersions: { [name]: { "1.1.0": { reason: "New reason" } } } });
    await listed(app, ["1.0.0"]);
    expect(calls.slice(before)).toHaveLength(1);
    expect((await runExplain([name + "@1.1.0"], root)).lines.join(" ")).toContain("New reason");
  });

  it("keeps a suspended digest pinned even if the GitHub asset is replaced before resumption", async () => {
    const first = await publish("1.1.0");
    const app = await start();
    const url = (await listed(app, ["1.1.0"]))("1.1.0");
    refresh(2, { ...mapping(), ...suspension });
    expect((await app.inject(url)).statusCode).toBe(404);
    first.bytes = Buffer.concat([first.bytes, Buffer.alloc(4)]);
    refresh(3, mapping());
    expect((await app.inject(url)).statusCode).toBe(404);
    expect((await app.inject(metadata)).statusCode).toBe(404);
  });

  it("fails closed when a local-only suspension cannot revoke the previous GitHub cache", async () => {
    document = { schemaVersion: 1, revision: 1, ...reservation };
    const app = await start();
    const file = releaseCacheFile(await resolveStartCommandOptions([], root));
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, "not a release database");
    refresh(2, { ...reservation, ...suspension });
    expect((await app.inject(metadata)).statusCode).toBe(503);
    expect(calls.every(url => url.pathname.includes("/team/policy/"))).toBe(true);
  });

  it("blocks a previously indexed local archive through a shared scope and restores the original after review", async () => {
    const manual = await publish("1.1.0");
    await configure({ localDir: path.dirname(manual.file) });
    document = { schemaVersion: 1, revision: 1, ...reservation };
    const app = await start();
    const url = (await listed(app, ["1.1.0"]))("1.1.0");
    refresh(2, { ...reservation, ...suspension });
    expect((await app.inject(metadata)).statusCode).toBe(404);
    for (const method of ["HEAD", "GET"] as const) {
      const response = await app.inject({ method, url });
      expect(response.statusCode).toBe(403);
      expect(response.body).not.toContain("Defect");
    }
    refresh(3, reservation);
    expect((await app.inject(url)).rawPayload).toEqual(manual.bytes);
  });

  it("reserves the exact name, preserves explicit versions and explains the cached source without network access", async () => {
    const kept = await publish("0.5.0");
    await publish("1.0.0");
    const current = await publish("1.1.0");
    await publish("2.0.0");
    document = { schemaVersion: 1, revision: 1, ...mapping({ keepVersions: ["0.5.0"] }) };
    const app = await start();
    const url = await listed(app, ["0.5.0", "1.1.0"]);
    expect((await app.inject(url("0.5.0"))).rawPayload).toEqual(kept.bytes);
    expect((await app.inject(url("1.1.0"))).rawPayload).toEqual(current.bytes);
    expect((await app.inject(standard("2.0.0"))).statusCode).toBe(404);
    const before = calls.length;
    const result = await runExplain([name + "@1.1.0"], root);
    expect(result.lines.join("\n")).toMatch(/Source\s+GitHub Releases/);
    const denied = await runExplain([name + "@2.0.0"], root);
    expect(denied.exitCode).toBe(1);
    expect(denied.lines.join("\n")).toMatch(/BLOCK Version outside/);
    expect(calls).toHaveLength(before);
  });

  it("does not label a different cached policy at the same revision as applied", async () => {
    document = { schemaVersion: 1, revision: 1, ...mapping(), ...suspension };
    const app = await start();
    const address = await app.listen({ host: "127.0.0.1", port: 0 });
    const flags = ["--port", new URL(address).port];
    vi.stubEnv("MIOPA_POLICY_CACHE_DIR", path.join(root, "restored-policy"));
    document = { schemaVersion: 1, revision: 1, ...mapping(),
      suspendedVersions: { [name]: { "1.0.0": { reason: "Other decision" } } } };
    await runUpdatePolicy([], root);
    const result = await runStatus([...flags, "--json"], root);
    expect(JSON.parse(result.lines[0])).toMatchObject({ delivery: "ACTIVE", exitCode: 1,
      policy: { state: "DIFFERENT", appliedRevision: 1, cachedRevision: 1, appliedSuspensions: 1 } });
    expect((await runStatus(flags, root)).lines.join(" ")).toContain("[cached] " + name + "@1.0.0 Other decision");
  });

  it("compares the actual live revision with cache-only updates without refreshing GitHub or exposing reasons over HTTP", async () => {
    const body = await publish("1.1.0");
    const app = await start();
    const address = await app.listen({ host: "127.0.0.1", port: 0 });
    const flags = ["--port", new URL(address).port];
    async function status(code: number) {
      const count = calls.length;
      const result = await runStatus([...flags, "--json"], root);
      expect(result.exitCode, result.lines[0]).toBe(code);
      expect(result.lines[0]).not.toMatch(/test-token|team\/packages|fixture-/);
      expect(calls).toHaveLength(count);
      return JSON.parse(result.lines[0]);
    }
    expect(await status(0)).toMatchObject({ delivery: "ACTIVE", policy: { state: "MATCH", appliedRevision: 1 },
      github: { packages: 1, cachedVersions: 1, archiveBytes: body.bytes.length, versions: [
        { name, version: "1.1.0", checkedAt: new Date(now).toISOString(), graceUntil: new Date(now + 72 * 3_600_000).toISOString() }
      ] } });
    document = { schemaVersion: 1, revision: 2, ...mapping(), ...suspension };
    await runUpdatePolicy([], root);
    expect((await status(1)).policy).toMatchObject({ state: "DIFFERENT", appliedRevision: 1, cachedRevision: 2,
      appliedSuspensions: 0, cachedSuspensions: [{ name, version: "1.1.0", reason: "Defect under investigation" }] });
    now += 60_000;
    expect((await status(1)).delivery).toBe("REFRESH_DUE");
    expect((await app.inject(metadata)).statusCode).toBe(404);
    expect(await status(0)).toMatchObject({ policy: { state: "MATCH", appliedRevision: 2, appliedSuspensions: 1 },
      github: { cachedVersions: 0 } });
    expect((await runStatus(flags, root)).lines.join(" ")).toContain(name + "@1.1.0 Defect under investigation");
    const url = "/-/miopa/status";
    const headers = { "x-miopa-status": "1" };
    for (const input of [{ url }, { url, headers, remoteAddress: "192.0.2.1" }, { url, headers: { ...headers, origin: "http://localhost" } },
      { url, headers: { ...headers, "x-forwarded-for": "127.0.0.1" } }]) {
      expect((await app.inject(input)).statusCode).toBe(404);
    }
    const response = await app.inject({ url, headers, remoteAddress: "127.0.0.1" });
    expect(response.statusCode).toBe(200);
    expect(response.headers["cache-control"]).toBe("no-store");
    expect(response.body).not.toMatch(/widget|Defect|team|token/);
    offline = true;
    now += 60_000;
    await app.inject(metadata);
    expect((await status(1)).policy.offline).toBe(true);
    offline = false;
    refresh(3, { ...mapping(), suspendedVersions: { [name]: {} } });
    expect((await app.inject(metadata)).statusCode).toBe(503);
    expect(await status(2)).toMatchObject({ delivery: "SUSPENDED", policy: { state: "UNAVAILABLE" } });
    refresh(4, mapping());
    await listed(app, ["1.1.0"]);
    expect((await status(0)).policy.appliedRevision).toBe(4);
    await app.close();
    apps.delete(app);
    expect(await status(2)).toMatchObject({ delivery: "UNCONFIRMED", policy: { state: "CACHED_ONLY", appliedRevision: null } });
  });

  it("applies the cached release source to offline checks and explicit metadata refresh", async () => {
    await publish("1.0.0");
    const app = await start();
    await listed(app, ["1.0.0"]);
    await writeFile(path.join(root, "package.json"), JSON.stringify({ name: "consumer", private: true }));
    await writeFile(path.join(root, ".npmrc"), "registry=http://127.0.0.1:4873/\n");
    await writeFile(path.join(root, "package-lock.json"), JSON.stringify({
      lockfileVersion: 3, packages: {
        ["node_modules/" + name]: { version: "1.0.0" },
        ["node_modules/other/node_modules/" + name]: { version: "2.0.0" }
      }
    }));
    const before = calls.length;
    const result = await runCheck(["--offline", "--json", "--manager", "npm"], root);
    expect(JSON.parse(result.lines[0])).toMatchObject({
      policyRevision: 1, exitCode: 1, packages: [
        { source: "github", version: "1.0.0", status: "PASS" },
        { source: "github", version: "2.0.0", status: "BLOCK" }
      ]
    });
    expect(calls).toHaveLength(before);
    expect(await runRefresh([name], root)).toEqual([{ name, versions: 1, archives: 0 }]);
    expect(calls.slice(before).every(url => url.pathname.startsWith("/repos/team/packages/releases"))).toBe(true);
  });

  it("keeps the workstation's retention limit across restarts without dropping shared exceptions", async () => {
    await publish("0.5.0");
    await publish("1.0.0");
    document = { schemaVersion: 1, revision: 1, ...mapping({ keepVersions: ["0.5.0"] }) };
    const first = await start();
    const old = (await listed(first, ["0.5.0", "1.0.0"]))("1.0.0");
    await first.close();
    apps.delete(first);
    await publish("1.1.0");
    const second = await start();
    await listed(second, ["0.5.0", "1.1.0"]);
    expect((await second.inject(old)).statusCode).toBe(404);
  });

  it.each(["workstation", "shared"])("keeps the original %s startup snapshot when another mapping changes", async origin => {
    const stable = origin === "shared" ? mapping() : { githubReleases: {} };
    if (origin === "workstation") await configure(mapping());
    document = { schemaVersion: 1, revision: 1, ...reservation, ...stable };
    const first = await publish("1.0.0");
    const app = await start();
    const url = (await listed(app, ["1.0.0"]))("1.0.0");
    await publish("1.1.0");
    const before = calls.length;
    refresh(2, { ...reservation, githubReleases: {
      ...stable.githubReleases, other: { ...rule, repository: "team/other" }
    } });
    expect((await app.inject("/other")).statusCode).toBe(404);
    await listed(app, ["1.0.0"]);
    refresh(3, { ...reservation, ...stable });
    expect((await app.inject(url)).rawPayload).toEqual(first.bytes);
    await listed(app, ["1.0.0"]);
    expect(calls.slice(before).some(url => url.pathname.startsWith("/repos/team/packages/"))).toBe(false);
  });

  it.each([false, true])("retires one source from a shared connection (onDemand=%s)", async onDemand => {
    const kept = await publish("1.0.0");
    await publish("1.0.0", "team/other", "other");
    const packageSources = { ...reservation.packageSources, other: "local" };
    document = { schemaVersion: 1, revision: 1, packageSources, githubReleases: {
      [name]: rule, other: { ...rule, repository: "team/other", onDemand }
    } };
    const app = await start();
    const url = (await listed(app, ["1.0.0"]))("1.0.0");
    const other = await app.inject("/other");
    expect(other.statusCode).toBe(200);
    const removed = new URL(other.json().versions["1.0.0"].dist.tarball).pathname;
    refresh(2, { packageSources, ...mapping() });
    expect((await app.inject(removed)).statusCode).toBe(404);
    expect((await app.inject("/other")).statusCode).toBe(404);
    expect((await app.inject(url)).rawPayload).toEqual(kept.bytes);
  });

  it("retains a removed GitHub name across refreshes and offline restarts without contacting a scope registry", async () => {
    await writeFile(path.join(root, ".npmrc"), "@team:registry=https://registry.example.org/\n");
    await publish("1.0.0");
    const app = await start();
    const old = (await listed(app, ["1.0.0"]))("1.0.0");
    const before = calls.length;
    refresh(2, { security: {} });
    for (const url of [metadata, "/@TEAM/Widget", standard("1.0.0"), old]) {
      for (const method of ["GET", "HEAD"] as const) {
        expect((await app.inject({ method, url })).statusCode).toBe(404);
      }
    }
    now += 60_000;
    expect((await app.inject(metadata)).json().code).toBe("MIOPA_LOCAL_PACKAGE_NOT_FOUND");
    await app.close();
    apps.delete(app);
    offline = true;
    const restarted = await start();
    expect((await restarted.inject(standard("99.0.0"))).statusCode).toBe(404);
    expect((await runExplain([name + "@99.0.0"], root)).lines.join("\n")).toMatch(/Source\s+local/);
    expect(calls.slice(before).every(url => url.pathname === "/repos/team/policy/contents/miopa.policy.json")).toBe(true);
  });

  it("preserves reservations when a policy denial revokes offline access before a later revision", async () => {
    const app = await start();
    vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(new Response(null, { status: 403 }));
    now += 60_000;
    expect((await app.inject(metadata)).json().code).toBe("MIOPA_POLICY_UNAVAILABLE");
    await app.close();
    apps.delete(app);
    refresh(4, { security: {} });
    const restored = await start();
    expect((await restored.inject(metadata)).json().code).toBe("MIOPA_LOCAL_PACKAGE_NOT_FOUND");
    expect((await restored.inject(standard("1.0.0"))).statusCode).toBe(404);
  });

  it.each(["refresh", "startup", "update-policy"])("keeps the reservation when %s rejects an unreserve", async pathTaken => {
    const app = await start();
    const invalid = { unreserve: [name], packageSources: { [name]: "http://127.0.0.1:4873/" } };
    refresh(2, invalid);
    if (pathTaken === "refresh") {
      expect((await app.inject(metadata)).json().code).toBe("MIOPA_POLICY_UNAVAILABLE");
    } else {
      await app.close();
      apps.delete(app);
      await expect(pathTaken === "startup" ? start() : runUpdatePolicy([], root)).rejects.toThrow(/Miopa itself/);
    }
    refresh(3, { security: {} });
    const next = pathTaken === "refresh" ? app : await start();
    expect((await next.inject(metadata)).json().code).toBe("MIOPA_LOCAL_PACKAGE_NOT_FOUND");
  });

  it("keeps a removed local scope reserved for packages that never had a release mapping", async () => {
    document = { schemaVersion: 1, revision: 1, ...reservation, ...mapping() };
    const app = await start();
    refresh(2, { security: {} });
    expect((await app.inject("/@Team%2Fsibling")).json().code).toBe("MIOPA_LOCAL_PACKAGE_NOT_FOUND");
    expect((await app.inject("/@team/sibling/-/sibling-99.0.0.tgz")).statusCode).toBe(404);
    expect((await app.inject(metadata)).statusCode).toBe(404);
  });

  it.each(["configured", "retained"])("requires workstation consent for a shared exception under a %s local scope", async state => {
    await configure(reservation);
    const packageSources = { ...reservation.packageSources, [name]: "https://assigned.example.org/" };
    if (state === "retained") {
      document = { schemaVersion: 1, revision: 1, ...reservation };
      const app = await start();
      await app.close();
      apps.delete(app);
      await configure();
      refresh(2, { packageSources, unreserve: [name] });
    } else {
      document = { schemaVersion: 1, revision: 1, packageSources };
    }
    await expect(start()).rejects.toThrow(/Conflicting package source/);
    await configure({ packageSources, unreserve: [name] });
    const accepted = await start();
    expect((await accepted.inject("/@team/sibling")).json().code).toBe("MIOPA_LOCAL_PACKAGE_NOT_FOUND");
  });

  it.each(["default", "assigned"])("requires explicit release before using the %s registry", async destination => {
    await configure({ upstreamRegistry: "https://default.example.org/" });
    const app = await start();
    const assigned = destination === "assigned";
    const next = assigned ? { packageSources: { [name]: "https://assigned.example.org/" } } : { security: {} };
    refresh(2, next);
    expect((await app.inject(metadata)).json().code)
      .toBe(assigned ? "MIOPA_POLICY_UNAVAILABLE" : "MIOPA_LOCAL_PACKAGE_NOT_FOUND");

    const github = globalThis.fetch;
    const lookups: string[] = [];
    vi.stubGlobal("fetch", async (input: URL, init: RequestInit) => {
      const url = new URL(input);
      if (url.origin === "https://api.github.com") return github(input, init);
      lookups.push(url.href);
      return new Response(null, { status: 404 });
    });
    refresh(3, { ...next, unreserve: [name] });
    expect((await app.inject(metadata)).statusCode).toBe(404);
    expect(lookups).toEqual(["https://" + destination + ".example.org/@team%2Fwidget"]);
  });

  it("honors Retry-After across removal and re-addition of all shared release mappings", async () => {
    await publish("1.0.0");
    rateLimited = true;
    const app = await start();
    rateLimited = false;
    const requests = () => calls.filter(url => url.pathname.includes("/releases")).length;
    expect(requests()).toBe(1);
    refresh(2, reservation);
    expect((await app.inject(metadata)).statusCode).toBe(404);
    refresh(3, mapping());
    expect((await app.inject(metadata)).statusCode).toBe(404);
    expect(requests()).toBe(1);
    now += 600_000;
    refresh(4, mapping({ onDemand: true }));
    await listed(app, ["1.0.0"]);
    expect(requests()).toBeGreaterThan(1);
  });

  it("does not resynchronize unchanged mappings for an unrelated policy revision", async () => {
    await publish("1.0.0");
    const app = await start();
    const before = calls.length;
    refresh(2, { ...mapping(), security: { denylist: { [name]: "*" } } });
    await listed(app, ["1.0.0"]);
    expect(calls.slice(before).map(url => url.pathname)).toEqual(["/repos/team/policy/contents/miopa.policy.json"]);
  });

  it("suspends on a failed release cache swap and closes the unused OSV handle", async () => {
    document = { schemaVersion: 1, revision: 1, ...reservation };
    await publish("1.0.0");
    const app = await start();
    const close = vi.fn();
    vi.spyOn(osv, "openOsvStore").mockResolvedValueOnce({ find: () => undefined, close });
    vi.stubEnv("MIOPA_RELEASE_CACHE_DIR", "relative-path");
    refresh(2, { ...mapping(), security: { malware: { enabled: true } } });
    expect((await app.inject(metadata)).json().code).toBe("MIOPA_POLICY_UNAVAILABLE");
    expect(close).toHaveBeenCalledOnce();
    vi.stubEnv("MIOPA_RELEASE_CACHE_DIR", path.join(root, "releases"));
    refresh(3, mapping());
    await listed(app, ["1.0.0"]);
  });

  it("keeps shared packages local under an npm scope configured for another registry", async () => {
    await writeFile(path.join(root, ".npmrc"), "@team:registry=https://registry.example.org/\n");
    await publish("1.0.0");
    const app = await start();
    await listed(app, ["1.0.0"]);
    expect((await app.inject(standard("2.0.0"))).statusCode).toBe(404);
  });

  it("never falls back for a missing shared package, including direct tarball requests", releaseCacheTestOptions, async () => {
    const app = await start();
    expect((await app.inject(metadata)).statusCode).toBe(404);
    expect((await app.inject(standard("1.0.0"))).statusCode).toBe(404);
  });

  it("activates, replaces and removes a release source without serving obsolete URLs", releaseCacheTestOptions, async () => {
    const first = await publish("1.0.0");
    const other = await publish("1.0.0", "team/other");
    document = { schemaVersion: 1, revision: 1, ...reservation };
    const app = await start();
    expect((await app.inject(metadata)).statusCode).toBe(404);
    refresh(2, { ...reservation, ...mapping() });
    const oldUrl = (await listed(app, ["1.0.0"]))("1.0.0");
    expect((await app.inject(oldUrl)).rawPayload).toEqual(first.bytes);
    refresh(3, { ...reservation, ...mapping({ repository: other.repository }) });
    expect((await app.inject(oldUrl)).statusCode).toBe(404);
    const newUrl = (await listed(app, ["1.0.0"]))("1.0.0");
    expect((await app.inject(newUrl)).rawPayload).toEqual(other.bytes);
    refresh(4, reservation);
    expect((await app.inject(newUrl)).statusCode).toBe(404);
    expect((await app.inject(metadata)).statusCode).toBe(404);
  });

  it("limits direct downloads and retained entries to the current version range", async () => {
    await publish("1.0.0");
    await publish("1.1.0");
    const next = await publish("2.0.0");
    document = { schemaVersion: 1, revision: 1, ...mapping({ onDemand: true }) };
    const app = await start();
    expect((await app.inject(standard("1.0.0"))).statusCode).toBe(200);
    const oldUrl = (await listed(app, ["1.0.0", "1.1.0"]))("1.0.0");
    refresh(2, mapping({ onDemand: true, versionRange: "2.x" }));
    expect((await app.inject(oldUrl)).statusCode).toBe(404);
    expect((await app.inject(standard("1.1.0"))).statusCode).toBe(404);
    expect((await app.inject(standard("2.0.0"))).rawPayload).toEqual(next.bytes);
    await listed(app, ["2.0.0"]);
  });

  it("keeps the previous release cache open only for requests already using it", async () => {
    const older = await publish("1.0.0");
    await publish("1.1.0");
    document = { schemaVersion: 1, revision: 1, ...mapping({ onDemand: true }) };
    const app = await start();
    let resume!: () => void;
    const waiting = new Promise<void>(resolve => { resume = resolve; });
    const download = vi.fn(async () => waiting);
    beforeDownload = download;
    const request = app.inject(standard("1.0.0")).then(response => response);
    try {
      await vi.waitFor(() => expect(download).toHaveBeenCalledOnce());
      refresh(2, reservation);
      expect((await app.inject(standard("1.0.0"))).statusCode).toBe(404);
    } finally { resume(); }
    expect((await request).rawPayload).toEqual(older.bytes);
    expect((await app.inject(metadata)).statusCode).toBe(404);
  });

  it("serves a verified offline snapshot only until expiry and recovers from an invalid update", async () => {
    const archive = await publish("1.0.0");
    const app = await start();
    const url = (await listed(app, ["1.0.0"]))("1.0.0");
    await app.close();
    apps.delete(app);
    offline = true;
    now += 60_000;
    const cached = await start();
    expect((await cached.inject(url)).rawPayload).toEqual(archive.bytes);
    now += 59 * 60_000;
    expect((await cached.inject(url)).json().code).toBe("MIOPA_POLICY_UNAVAILABLE");
    offline = false;
    refresh(2, mapping({ keepLatest: 7 }));
    expect((await cached.inject(metadata)).json().code).toBe("MIOPA_POLICY_UNAVAILABLE");
    refresh(3, mapping());
    expect((await cached.inject(url)).rawPayload).toEqual(archive.bytes);
  });

  it("rejects importing even a different version of a shared name from the cached policy", async () => {
    const manual = await publish("2.0.0");
    await runUpdatePolicy([], root);
    const before = calls.length;
    await expect(runImport([manual.file], root)).rejects.toThrow(/shared|github|conflict/i);
    expect(calls).toHaveLength(before);
  });

  it.each(["import", "directory", "repository"])("rejects an existing %s override at startup", async source => {
    const manual = await publish("2.0.0");
    if (source === "import") {
      await configure({ sharedPolicy: undefined });
      await runImport([manual.file], root);
      await configure();
    } else if (source === "directory") {
      await configure({ localDir: path.dirname(manual.file) });
    } else {
      await configure(mapping({ repository: "team/unapproved" }));
    }
    await expect(start()).rejects.toThrow(/shared|github|conflict/i);
  });

  it("preserves an automatic localDir reservation across conflicting and corrected registry assignments", async () => {
    const manual = await publish("2.0.0");
    await configure({ localDir: path.dirname(manual.file) });
    document = { schemaVersion: 1, revision: 1, security: {} };
    const app = await start();
    const url = (await listed(app, ["2.0.0"]))("2.0.0");

    refresh(2, { packageSources: { [name]: "https://assigned.example.org/" } });
    expect((await app.inject(metadata)).json().code).toBe("MIOPA_POLICY_UNAVAILABLE");
    expect((await app.inject(url)).json().code).toBe("MIOPA_POLICY_UNAVAILABLE");

    refresh(3, { security: {} });
    expect((await listed(app, ["2.0.0"]))("2.0.0")).toBe(url);
    expect((await app.inject(url)).rawPayload).toEqual(manual.bytes);
    expect((await app.inject(standard("99.0.0"))).statusCode).toBe(404);
    expect(calls.map(call => call.pathname)).toEqual(Array(3).fill("/repos/team/policy/contents/miopa.policy.json"));
  });

  it("suspends delivery on a new conflict with a loose archive and resumes once the conflict is resolved", async () => {
    const manual = await publish("2.0.0");
    await configure({ localDir: path.dirname(manual.file) });
    document = { schemaVersion: 1, revision: 1, ...reservation };
    const app = await start();
    const url = (await listed(app, ["2.0.0"]))("2.0.0");
    refresh(2, mapping());
    expect((await app.inject(url)).json().code).toBe("MIOPA_POLICY_UNAVAILABLE");
    refresh(3, reservation);
    expect((await app.inject(url)).rawPayload).toEqual(manual.bytes);
  });
});
