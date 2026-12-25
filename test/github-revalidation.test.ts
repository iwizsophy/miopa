import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { create } from "tar";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { releaseCacheTestOptions } from "./release-cache-options";
import { resolveStartCommandOptions } from "../src/config";
import { releasePolicies, type GitHubReleaseRule, type ReleaseAsset } from "../src/github-release-policy";
import { runImport } from "../src/import-package";
import { runRefresh } from "../src/refresh-metadata";
import { releaseCacheFile, sha256, sourceKey } from "../src/release-cache";
import { createServer } from "../src/server";

const repository = "acme/distribution";
const name = "@acme/core";
const packument = "/@acme%2fcore";
const version = "1.0.0";
const rule = { repository, assetPattern: "core-*.tgz", versionRange: "1.x", onDemand: true };
const now = Date.UTC(2026, 0, 1);
const minute = 60_000;
const hour = 60 * minute;
type App = Awaited<ReturnType<typeof createServer>>;
type Tag = { id: number; tag_name: string; prerelease: boolean; draft: boolean; assets: ReleaseAsset[] };

describe("GitHub release revalidation", releaseCacheTestOptions, () => {
  it("defaults to the maximum intervals and allows clients only to shorten them", () => {
    const policy = (options: object) => releasePolicies({ [name]: { ...rule, ...options } }).get(name);
    expect(policy({})).toMatchObject({ revalidateIntervalMinutes: 5, offlineGraceHours: 72 });
    for (const [key, max] of [["revalidateIntervalMinutes", 5], ["offlineGraceHours", 72]] as const) {
      for (const value of [0, 1, max]) expect(policy({ [key]: value })).toHaveProperty(key, value);
      for (const value of [-1, 0.5, max + 1, "1", true, null, Infinity]) {
        expect(() => policy({ [key]: value })).toThrow();
      }
    }
  });

  let root: string;
  let cacheFile: string;
  const apps = new Set<App>();
  const tags = new Map<string, Tag[]>();
  const bodies = new Map<number, Buffer>();
  const calls: URL[] = [];
  let issue: number | "offline" | "uncertain" | "limited" | undefined;
  let downloads: number;
  let unavailableAssets: number | undefined;

  beforeEach(async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(now);
    root = await mkdtemp(path.join(os.tmpdir(), "miopa-revalidation-"));
    vi.spyOn(os, "homedir").mockReturnValue(root);
    vi.stubEnv("MIOPA_RELEASE_CACHE_DIR", path.join(root, "cache"));
    vi.stubEnv("MIOPA_CONFIG", undefined);
    vi.stubEnv("GH_TOKEN", "test-token");
    vi.spyOn(console, "warn").mockImplementation(() => {});
    issue = undefined;
    downloads = 0;
    unavailableAssets = undefined;
    tags.clear();
    bodies.clear();
    calls.length = 0;
    vi.stubGlobal("fetch", async (input: URL, init: RequestInit) => {
      const url = new URL(input);
      calls.push(url);
      const [, repo, route] = /^\/repos\/([^/]+\/[^/]+)\/releases(.*)$/.exec(url.pathname) ?? [];
      if (url.origin !== "https://api.github.com" || !repo) throw new Error("Unexpected registry");
      if (repo === repository && issue) {
        if (issue === "offline" || (issue === "uncertain" && url.searchParams.get("per_page") === "1")) {
          throw new TypeError("fetch failed", { cause: { code: "ENETUNREACH" } });
        }
        if (issue === "limited") return new Response(null, { status: 403, headers: { "x-ratelimit-remaining": "0" } });
        return new Response(null, { status: issue === "uncertain" ? 404 : issue });
      }
      const releases = tags.get(repo) ?? [];
      if (!route) return Response.json(releases);
      const tag = releases.find(t => route === "/" + t.id + "/assets");
      if (tag) return tag.id === unavailableAssets ? new Response(null, { status: 404 }) : Response.json(tag.assets);
      const asset = releases.flatMap(t => t.assets).find(a => route === "/assets/" + a.id);
      if (!asset) return new Response(null, { status: 404 });
      if (new Headers(init.headers).get("accept") !== "application/octet-stream") return Response.json(asset);
      downloads++;
      return new Response(new Uint8Array(bodies.get(asset.id)!));
    });
  });

  afterEach(async () => {
    for (const app of apps) await app.close();
    apps.clear();
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    await rm(root, { recursive: true, force: true });
    expect(calls.filter(c => c.origin !== "https://api.github.com")).toEqual([]);
  });

  async function publish(v = version, pkg = name, repo = repository) {
    const dir = await mkdtemp(path.join(root, "package-"));
    await mkdir(path.join(dir, "package"));
    await writeFile(path.join(dir, "package/package.json"), JSON.stringify({ name: pkg, version: v }));
    const file = path.join(dir, "pkg.tgz");
    await create({ cwd: dir, gzip: true, file }, ["package/package.json"]);
    const bytes = await readFile(file);
    const releases = tags.get(repo) ?? [];
    const tag = releases.find(t => t.tag_name === "v" + v) ??
      { id: releases.length + 1, tag_name: "v" + v, draft: false, prerelease: false, assets: [] as ReleaseAsset[] };
    if (!releases.includes(tag)) releases.push(tag);
    tags.set(repo, releases);
    const asset = { id: 100 + bodies.size, name: path.basename(pkg) + "-" + v + ".tgz",
      state: "uploaded", size: bytes.length, digest: sha256(bytes) };
    tag.assets.push(asset);
    bodies.set(asset.id, bytes);
    return { file, bytes, tag, asset };
  }

  async function start(settings: GitHubReleaseRule = rule, others: Record<string, GitHubReleaseRule> = {}) {
    await writeFile(path.join(root, "miopa.config.json"), JSON.stringify({ githubReleases: { [name]: settings, ...others } }));
    const options = await resolveStartCommandOptions(["--mode", "through"], root);
    cacheFile = releaseCacheFile(options);
    const app = await createServer(options);
    apps.add(app);
    return app;
  }

  async function stop(app: App) {
    await app.close();
    apps.delete(app);
  }

  function cached(v = version, pkg = name, settings: GitHubReleaseRule = rule) {
    const key = sourceKey(releasePolicies({ [pkg]: settings }).get(pkg)!);
    const db = new DatabaseSync(cacheFile, { readOnly: true });
    try {
      return db.prepare(`SELECT digest, bytes IS NOT NULL AS body,
        EXISTS (SELECT 1 FROM metadata m WHERE m.source = a.source AND m.version = a.version) AS metadata
        FROM archives a WHERE source = ? AND version = ?`).get(key, v);
    } finally { db.close(); }
  }

  async function tarball(app: App, v = version) {
    const result = await app.inject(packument);
    expect(result.statusCode).toBe(200);
    return new URL(result.json().versions[v].dist.tarball).pathname;
  }

  async function blocked(app: App, url: string, method: "GET" | "HEAD" = "GET") {
    const res = await app.inject({ method, url });
    expect([404, 502]).toContain(res.statusCode);
    expect(res.payload).not.toContain("test-token");
  }

  it.each([false, true])("checks direct HEAD at the interval boundary and drops removed pins (onDemand=%s)", async onDemand => {
    const pinned = await publish();
    await publish("1.1.0");
    const app = await start({ ...rule, onDemand, keepLatest: 1, keepVersions: [version] });
    const url = await tarball(app);
    const count = calls.length;
    expect(downloads).toBe(2);
    tags.get(repository)!.shift();
    vi.setSystemTime(now + 5 * minute - 1);
    expect((await app.inject(url)).rawPayload).toEqual(pinned.bytes);
    expect(calls).toHaveLength(count);
    vi.setSystemTime(now + 5 * minute);
    await blocked(app, url, "HEAD");
    expect(calls.length).toBeGreaterThan(count);
    expect(cached()).toEqual({ digest: pinned.asset.digest, body: 0, metadata: 0 });
    expect(Object.keys((await app.inject(packument)).json().versions)).toEqual(["1.1.0"]);
    await blocked(app, url);
    expect(downloads).toBe(2);
  });

  it.each(["asset", "draft", "prerelease", "digest"])("revalidates cached listings after a change to the %s", async change => {
    const { tag, asset, bytes } = await publish();
    const digest = asset.digest;
    const app = await start({ ...rule, revalidateIntervalMinutes: 1 });
    const url = await tarball(app);
    if (change === "asset") tag.assets.length = 0;
    else if (change === "digest") asset.digest = sha256(Buffer.from("changed"));
    else if (change === "draft") tag.draft = true;
    else tag.prerelease = true;
    vi.setSystemTime(now + minute);
    await blocked(app, packument);
    await blocked(app, url);
    expect(cached()).toEqual({ digest, body: 0, metadata: 0 });
    issue = "offline";
    await blocked(app, url);
    issue = undefined;
    Object.assign(tag, { assets: [asset], draft: false, prerelease: false });
    asset.digest = digest;
    vi.setSystemTime(now + 2 * minute);
    expect((await app.inject(url)).rawPayload).toEqual(bytes);
  });

  it.each([false, true])("enforces the original 72-hour deadline across offline restarts (onDemand=%s)", async onDemand => {
    const { asset, bytes } = await publish();
    const settings = { ...rule, onDemand };
    const app = await start(settings);
    const url = await tarball(app);
    expect(cached()).toEqual({ digest: asset.digest, body: 1, metadata: Number(onDemand) });
    issue = "offline";
    vi.setSystemTime(now + 24 * hour);
    expect((await app.inject(url)).rawPayload).toEqual(bytes);
    await stop(app);
    vi.setSystemTime(now + 72 * hour - 1);
    const restarted = await start(settings);
    expect((await restarted.inject(url)).rawPayload).toEqual(bytes);
    vi.setSystemTime(now + 72 * hour);
    await blocked(restarted, url);
    await blocked(restarted, packument);
    expect(cached()).toEqual({ digest: asset.digest, body: 0, metadata: 0 });
    expect(downloads).toBe(1);
  });

  it.each([503, 429, "limited"] as const)("renews grace after success but never on %s", async unavailable => {
    const { bytes } = await publish();
    const app = await start({ ...rule, offlineGraceHours: 1 });
    const url = await tarball(app);
    vi.setSystemTime(now + 30 * minute);
    expect((await app.inject(url)).rawPayload).toEqual(bytes);
    issue = unavailable;
    vi.setSystemTime(now + 75 * minute);
    expect((await app.inject(url)).rawPayload).toEqual(bytes);
    vi.setSystemTime(now + 90 * minute);
    await blocked(app, url);
    expect(cached()).toMatchObject({ body: 0, metadata: 0 });
    expect(downloads).toBe(1);
  });

  it("does not retain suspended bytes indefinitely when multiple tags identify the same version", async () => {
    const { tag } = await publish();
    const app = await start({ ...rule, offlineGraceHours: 1 });
    const url = await tarball(app);
    tags.get(repository)!.push({ ...tag, id: 2, tag_name: version });
    vi.setSystemTime(now + 5 * minute);
    await blocked(app, url);
    vi.setSystemTime(now + hour);
    await blocked(app, packument);
    expect(cached()).toMatchObject({ body: 0, metadata: 0 });
  });

  it("does not lengthen a short deadline by relaxing the configuration offline", async () => {
    await publish();
    const app = await start({ ...rule, offlineGraceHours: 1 });
    const url = await tarball(app);
    await stop(app);
    issue = "offline";
    vi.setSystemTime(now + hour);
    const restarted = await start();
    await blocked(restarted, url);
    expect(cached()).toMatchObject({ body: 0, metadata: 0 });
  });

  it("allows online use with both intervals zero but checks every request and refuses outages", async () => {
    const { bytes } = await publish();
    const app = await start({ ...rule, revalidateIntervalMinutes: 0, offlineGraceHours: 0 });
    const url = await tarball(app);
    const count = calls.length;
    expect((await app.inject(url)).rawPayload).toEqual(bytes);
    expect(calls.length).toBeGreaterThan(count);
    issue = "offline";
    await blocked(app, url);
    expect(cached()).toMatchObject({ body: 0, metadata: 0 });
    expect(downloads).toBe(1);
  });

  it.each([401, 403, 404])("purges only the affected repository on HTTP %i and leaves explicit imports alone", async status => {
    const other = { ...rule, repository: "acme/other", assetPattern: "other-*.tgz" };
    const ui = { ...rule, assetPattern: "ui-*.tgz", onDemand: false };
    const extra = { "@acme/ui": ui, "@acme/other": other };
    await publish();
    await publish(version, "@acme/ui");
    const unrelated = await publish(version, "@acme/other", other.repository);
    const manual = await publish("2.0.0");
    await runImport([manual.file], root);
    const app = await start(rule, extra);
    const url = await tarball(app);
    const uiURL = new URL((await app.inject("/@acme%2fui")).json().versions[version].dist.tarball).pathname;
    const manualURL = await tarball(app, "2.0.0");
    expect(cached(version, "@acme/ui", ui)).toMatchObject({ body: 1 });
    issue = status;
    vi.setSystemTime(now + 5 * minute);
    await blocked(app, url);
    expect(cached()).toMatchObject({ body: 0, metadata: 0 });
    expect(cached(version, "@acme/ui", ui)).toMatchObject({ body: 0, metadata: 0 });
    expect(cached(version, "@acme/other", other)).toMatchObject({ body: 1 });
    issue = "offline";
    await blocked(app, uiURL);
    expect((await app.inject(manualURL)).rawPayload).toEqual(manual.bytes);
    expect((await app.inject("/@acme/other/-/other-1.0.0.tgz")).rawPayload).toEqual(unrelated.bytes);
    await stop(app);
    const restarted = await start(rule, extra);
    await blocked(restarted, url);
    await blocked(restarted, uiURL);
    expect((await restarted.inject(manualURL)).rawPayload).toEqual(manual.bytes);
  });

  it("does not use a different GitHub credential's offline grant", async () => {
    const { bytes } = await publish();
    const initial = await start();
    const url = await tarball(initial);
    await stop(initial);
    vi.stubEnv("GH_TOKEN", "new-credential");
    issue = "offline";
    const restarted = await start();
    await blocked(restarted, url);
    await blocked(restarted, packument);
    issue = undefined;
    expect((await restarted.inject(url)).rawPayload).toEqual(bytes);
    expect(downloads).toBe(1);
    await stop(restarted);
    issue = "offline";
    expect((await (await start()).inject(url)).rawPayload).toEqual(bytes);
  });

  it.each(["offline", "failed probe"])("expires all unchecked versions if an early asset lookup fails: %s", async cause => {
    const first = await publish();
    await publish("1.1.0");
    const settings = { ...rule, onDemand: false, offlineGraceHours: 1, keepVersions: [version] };
    const app = await start(settings);
    const url = await tarball(app, "1.1.0");
    const fetch = globalThis.fetch;
    vi.stubGlobal("fetch", async (input: URL, init: RequestInit) => {
      const url = new URL(input);
      if (url.pathname.endsWith("/releases/" + first.tag.id + "/assets")) {
        return new Response(null, { status: cause === "offline" ? 429 : 404 });
      }
      if (url.searchParams.get("per_page") === "1") return new Response(null, { status: 503 });
      return fetch(input, init);
    });
    vi.setSystemTime(now + hour);
    await blocked(app, url);
    for (const v of [version, "1.1.0"]) expect(cached(v)).toMatchObject({ body: 0, metadata: 0 });
  });

  it("rejects a forced startup-only refresh when an asset cannot be verified", async () => {
    const first = await publish();
    await start({ ...rule, onDemand: false });
    unavailableAssets = first.tag.id;
    await expect(runRefresh([name], root)).rejects.toThrow(/refresh failed/i);
    expect(cached()).toMatchObject({ body: 0 });
  });

  it("keeps an individually renewed version available while an older one expires", async () => {
    const first = await publish();
    const second = await publish("1.1.0");
    const app = await start({ ...rule, offlineGraceHours: 1, keepVersions: [version] });
    const url = await tarball(app, "1.1.0");
    const original = globalThis.fetch;
    vi.stubGlobal("fetch", async (input: URL, init: RequestInit) => {
      if (new URL(input).pathname.endsWith("/releases/" + second.tag.id + "/assets")) {
        return new Response(null, { status: 503 });
      }
      return original(input, init);
    });
    vi.setSystemTime(now + 30 * minute);
    expect((await app.inject(url)).rawPayload).toEqual(second.bytes);
    issue = "offline";
    vi.setSystemTime(now + hour);
    await blocked(app, url);
    expect((await app.inject("/@acme/core/-/core-1.0.0.tgz")).rawPayload).toEqual(first.bytes);
    expect(cached("1.1.0")).toMatchObject({ body: 0, metadata: 0 });
  });

  it.each(["assets", "body"])("suspends the whole repository after an unresolved 404 on uncached %s", async stage => {
    const first = await publish();
    await publish(version, "@acme/ui");
    const extra = { "@acme/ui": { ...rule, assetPattern: "ui-*.tgz", onDemand: false } };
    const app = await start(rule, extra);
    const url = await tarball(app);
    const ui = new URL((await app.inject("/@acme%2fui")).json().versions[version].dist.tarball).pathname;
    const next = await publish("1.1.0");
    const endpoint = stage === "assets" ? "/" + next.tag.id + "/assets" : "/assets/" + next.asset.id;
    const original = globalThis.fetch;
    vi.stubGlobal("fetch", async (input: URL, init: RequestInit) => {
      if (input.pathname.endsWith("/releases" + endpoint)) return new Response(null, { status: 404 });
      if (input.searchParams.get("per_page") === "1") return new Response(null, { status: 503 });
      return original(input, init);
    });
    expect((await app.inject("/@acme/core/-/core-1.1.0.tgz")).statusCode).toBe(502);
    vi.stubGlobal("fetch", original);
    issue = "offline";
    await blocked(app, url);
    await blocked(app, ui);
    expect(cached()).toMatchObject({ body: 1 });
    await stop(app);
    const restarted = await start(rule, extra);
    await blocked(restarted, url);
    await blocked(restarted, ui);
    issue = undefined;
    expect((await restarted.inject(url)).rawPayload).toEqual(first.bytes);
  });

  it("suspends a conflicting archive summary when the complete listing is unavailable", async () => {
    const { asset, bytes } = await publish();
    const app = await start();
    const url = await tarball(app);
    const digest = asset.digest;
    asset.digest = sha256(Buffer.from("other contents"));
    const original = globalThis.fetch;
    vi.stubGlobal("fetch", (input: URL, init: RequestInit) => input.pathname.endsWith("/assets")
      ? Promise.resolve(new Response(null, { status: 503 })) : original(input, init));
    vi.setSystemTime(now + 5 * minute);
    await blocked(app, url);
    await stop(app);
    vi.stubGlobal("fetch", original);
    issue = "offline";
    const restarted = await start();
    await blocked(restarted, url);
    expect(cached()).toMatchObject({ body: 1, digest });
    issue = undefined;
    asset.digest = digest;
    expect((await restarted.inject(url)).rawPayload).toEqual(bytes);
  });

  it.each(["assets", "body"])("a refresh invalidates an unfinished first request for %s", async stage => {
    const app = await start();
    const next = await publish();
    const endpoint = stage === "assets" ? "/" + next.tag.id + "/assets" : "/assets/" + next.asset.id;
    const original = globalThis.fetch;
    let signal!: () => void;
    let release!: () => void;
    const started = new Promise<void>(resolve => { signal = resolve; });
    const paused = new Promise<void>(resolve => { release = resolve; });
    vi.stubGlobal("fetch", async (input: URL, init: RequestInit) => {
      const response = await original(input, init);
      if (input.pathname.endsWith("/releases" + endpoint)) {
        signal();
        await paused;
      }
      return response;
    });
    const url = "/@acme/core/-/core-1.0.0.tgz";
    const pending = app.inject(url).then(r => r.statusCode);
    try {
      expect(await Promise.race([started, pending])).toBeUndefined();
      tags.delete(repository);
      expect(await runRefresh([name], root)).toEqual([{ name, versions: 0, archives: 0 }]);
    } finally { release(); }
    expect(await pending).toBe(502);
    expect(cached()?.body).not.toBe(1);
    issue = "offline";
    await blocked(app, url);
  });

  it("keeps a restored startup-only archive available at the next check", async () => {
    const { bytes, tag, asset } = await publish();
    const settings = { ...rule, onDemand: false };
    const app = await start(settings);
    const url = await tarball(app);
    tag.assets = [];
    vi.setSystemTime(now + 5 * minute);
    expect((await app.inject(url)).statusCode).toBe(404);
    await stop(app);
    tag.assets = [asset];
    const restored = await start(settings);
    vi.setSystemTime(now + 10 * minute);
    expect((await restored.inject(url)).rawPayload).toEqual(bytes);
  });

  it("does not extend a cached version's deadline while waiting for the rate limit to reset", async () => {
    const { bytes } = await publish();
    const app = await start({ ...rule, offlineGraceHours: 1 });
    const url = await tarball(app);
    const limited = vi.fn(() => new Response(null, { status: 429, headers: { "retry-after": "3600" } }));
    vi.stubGlobal("fetch", limited);
    vi.setSystemTime(now + 59 * minute);
    expect((await app.inject(url)).rawPayload).toEqual(bytes);
    vi.setSystemTime(now + hour);
    expect((await app.inject(url)).statusCode).toBe(502);
    expect(cached()).toMatchObject({ body: 0, metadata: 0 });
    expect(limited).toHaveBeenCalledOnce();
  });

  it("distinguishes an expired cache during an outage from a withdrawn version", async () => {
    await publish();
    const app = await start({ ...rule, offlineGraceHours: 1 });
    const url = await tarball(app);
    issue = "offline";
    vi.setSystemTime(now + hour);
    for (const method of ["HEAD", "GET"] as const) {
      expect((await app.inject({ method, url })).statusCode).toBe(502);
    }
    issue = undefined;
    tags.delete(repository);
    expect((await app.inject(url)).statusCode).toBe(404);
  });

  it("does not let offline mode bypass an unresolved 404 after restart", async () => {
    const { bytes } = await publish();
    const app = await start();
    const url = await tarball(app);
    issue = "uncertain";
    vi.setSystemTime(now + 5 * minute);
    await blocked(app, url);
    expect(calls.some(c => c.searchParams.get("per_page") === "1")).toBe(true);
    expect(cached()).toMatchObject({ body: 1 });
    await stop(app);
    issue = "offline";
    const restarted = await start();
    await blocked(restarted, url);
    await blocked(restarted, packument);
    issue = undefined;
    vi.setSystemTime(now + 10 * minute);
    expect((await restarted.inject(url)).rawPayload).toEqual(bytes);
  });

  it("invalidates another running gate's startup snapshot when a release disappears", async () => {
    await publish();
    const app = await start({ ...rule, onDemand: false });
    const url = await tarball(app);
    tags.delete(repository);
    await start({ ...rule, onDemand: false });
    expect(cached()).toMatchObject({ body: 0, metadata: 0 });
    issue = "offline";
    await blocked(app, url);
    await blocked(app, packument);
  });

  it("refresh bypasses the timer for startup-only packages without importing new versions", async () => {
    await publish();
    const app = await start({ ...rule, onDemand: false });
    const url = await tarball(app);
    tags.delete(repository);
    await publish("1.1.0");
    await runRefresh([name], root);
    expect(downloads).toBe(1);
    expect(cached()).toMatchObject({ body: 0, metadata: 0 });
    expect(cached("1.1.0")?.body).not.toBe(1);
    await blocked(app, url);
    await blocked(app, packument);
  });

  it("clears evicted versions' metadata as well as resident bodies after losing access", async () => {
    await publish();
    await publish("1.1.0");
    const app = await start({ ...rule, keepLatest: 1 });
    const url = await tarball(app, "1.1.0");
    expect(cached()).toMatchObject({ body: 0, metadata: 1 });
    issue = 401;
    vi.setSystemTime(now + 5 * minute);
    await blocked(app, url);
    expect(cached()).toMatchObject({ body: 0, metadata: 0 });
    expect(cached("1.1.0")).toMatchObject({ body: 0, metadata: 0 });
  });

  it("isolates an asset-list 404 after successfully probing the repository", async () => {
    const first = await publish();
    const other = await publish("1.1.0");
    const app = await start({ ...rule, keepVersions: [version] });
    const url = await tarball(app);
    const otherURL = await tarball(app, "1.1.0");
    first.tag.assets.length = 0;
    unavailableAssets = first.tag.id;
    vi.setSystemTime(now + 5 * minute);
    await blocked(app, url);
    expect(calls.some(c => c.searchParams.get("per_page") === "1")).toBe(true);
    expect(cached()).toMatchObject({ body: 0, metadata: 0 });
    expect((await app.inject(otherURL)).rawPayload).toEqual(other.bytes);
  });

  it.each(["v0.2 cache", "clock rollback"])("requires online confirmation after %s", async reason => {
    await publish();
    const app = await start();
    const url = await tarball(app);
    await stop(app);
    if (reason === "v0.2 cache") {
      const db = new DatabaseSync(cacheFile);
      try { db.exec("DROP TABLE release_checks; DROP TABLE release_revisions"); }
      finally { db.close(); }
    } else vi.setSystemTime(now - 1);
    issue = "offline";
    const restarted = await start();
    await blocked(restarted, url);
    expect(cached()).toMatchObject({ body: 0, metadata: 0 });
  });

  it("does not restore a revoked snapshot from a request started before revocation", async () => {
    await publish();
    const settings = { ...rule, onDemand: false };
    const app = await start(settings);
    const url = await tarball(app);
    vi.setSystemTime(now + 5 * minute);

    // Delay the authorized response until a second process has recorded the denial.
    const fetch = globalThis.fetch;
    let notify!: () => void;
    let resume!: () => void;
    const started = new Promise<void>(resolve => { notify = resolve; });
    const paused = new Promise<void>(resolve => { resume = resolve; });
    let delay = true;
    vi.stubGlobal("fetch", async (input: URL, init: RequestInit) => {
      const response = await fetch(input, init);
      if (delay) {
        delay = false;
        notify();
        await paused;
      }
      return response;
    });
    const pending = app.inject(url).then(res => res.statusCode);
    try {
      expect(await Promise.race([started, pending])).toBeUndefined();
      issue = 401;
      await start(settings);
      expect(cached()).toMatchObject({ body: 0, metadata: 0 });
      issue = "offline";
    } finally { resume(); }
    expect([404, 502]).toContain(await pending);
    await blocked(app, url);
    expect(cached()).toMatchObject({ body: 0, metadata: 0 });
  });

  it.each(["withdrawal", "expiry"])("cleans an idle gate in the background on %s", async event => {
    vi.useRealTimers();
    vi.useFakeTimers({ toFake: ["Date", "setInterval", "clearInterval", "setTimeout", "clearTimeout"] });
    vi.setSystemTime(now);
    await publish();
    const app = await start({ ...rule, offlineGraceHours: 1 });
    expect(cached()).toMatchObject({ body: 1 });
    if (event === "withdrawal") tags.delete(repository);
    else {
      issue = "offline";
      vi.setSystemTime(now + 59 * minute);
    }
    await vi.advanceTimersByTimeAsync(event === "withdrawal" ? 5 * minute : minute);
    await vi.waitFor(() => expect(cached()).toMatchObject({ body: 0, metadata: 0 }));
    await stop(app);
    const count = calls.length;
    await vi.advanceTimersByTimeAsync(5 * minute);
    expect(calls).toHaveLength(count);
  });
});
