import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { gunzipSync } from "node:zlib";
import { create } from "tar";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { runCheck } from "../src/check";
import { GitHubCheck } from "../src/check-github";
import * as client from "../src/doctor-client";
import { resolveStartCommandOptions } from "../src/config";
import { releasePolicies } from "../src/github-release-policy";
import { GitHubReleases } from "../src/github-releases";
import { matchesLockIntegrity } from "../src/lock-integrity";
import { ReleaseCache, releaseCacheFile, sha256, sourceKey } from "../src/release-cache";
import type { StartCommandOptions } from "../src/types";
import { releaseCacheTestOptions } from "./release-cache-options";

const name = "@team/tool";
const version = "1.0.0";
const token = "mock-github-token";
const policy = releasePolicies({
  [name]: { repository: "acme/dist", assetPattern: "tool-*.tgz", versionRange: "1.x", onDemand: true }
}).get(name)!;
const key = sourceKey(policy);
const tag = { id: 1, tag_name: "v" + version, draft: false, prerelease: false };
const newer = { ...tag, id: 2, tag_name: "v1.1.0" };

let root: string;
let options: StartCommandOptions;
let bytes: Buffer;
let db: DatabaseSync | undefined;
let offline: GitHubCheck;
let online: GitHubCheck;
const request = vi.fn<typeof fetch>();
const asset = () => ({ id: 9, name: "tool-1.0.0.tgz", state: "uploaded", size: bytes.length, digest: sha256(bytes) });
const sri = (algorithm: string) => algorithm + "-" + createHash(algorithm).update(bytes).digest("base64");

function listing(tags = [tag], assets = [asset()], bodies?: Map<number, Buffer | number>) {
  request.mockImplementation(async url => {
    const pathname = new URL(String(url)).pathname;
    if (pathname === "/repos/acme/dist/releases") return Response.json(tags);
    if (pathname === "/repos/acme/dist/releases/1/assets") return Response.json(assets);
    if (pathname === "/repos/acme/dist/releases/2/assets" && tags.includes(newer)) {
      return Response.json([{ ...asset(), id: 10, name: "tool-1.1.0.tgz" }]);
    }
    const body = bodies?.get(Number(pathname.split("/").at(-1)));
    if (body !== undefined) return typeof body === "number" ? new Response(token, { status: body }) : new Response(new Uint8Array(body));
    return new Response(null, { status: 404 });
  });
}

async function seed() {
  (await ReleaseCache.open(options)).close();
  db = new DatabaseSync(releaseCacheFile(options));
  db.prepare("INSERT INTO archives VALUES (?, ?, ?, ?)").run(key, version, sha256(bytes), bytes);
  const now = Date.now();
  db.prepare("INSERT INTO release_checks VALUES (?, ?, ?, ?, 0, ?)")
    .run(key, version, now, now + 3_600_000, new GitHubReleases(token).credential);
  return db;
}

beforeEach(async () => {
  root = await mkdtemp(path.join(os.tmpdir(), "miopa-gh-check-"));
  vi.stubEnv("MIOPA_CONFIG", undefined);
  vi.stubEnv("GH_TOKEN", token);
  vi.stubEnv("MIOPA_RELEASE_CACHE_DIR", path.join(root, "cache"));
  options = await resolveStartCommandOptions(["--mode", "through"], root);
  offline = new GitHubCheck(options, false);
  online = new GitHubCheck(options, true);
  vi.stubGlobal("fetch", request.mockReset());
  await mkdir(path.join(root, "package"));
  await writeFile(path.join(root, "package/package.json"), JSON.stringify({ name, version }));
  const file = path.join(root, "tool.tgz");
  await create({ cwd: root, gzip: true, file }, ["package/package.json"]);
  bytes = await readFile(file);
});

afterEach(async () => {
  offline.close();
  online.close();
  db?.close();
  db = undefined;
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  await rm(root, { recursive: true, force: true });
});

describe("GitHub preflight", releaseCacheTestOptions, () => {
  afterEach(() => {
    for (const [, init] of request.mock.calls) {
      expect(new Headers(init?.headers).get("accept")).toBe("application/vnd.github+json");
    }
  });

  it("checks manual archives against digest history without requiring a live release or grant", async () => {
    expect(await online.inspectLocalHistory(policy, version, bytes)).toBeUndefined();
    await expect(stat(path.join(root, "cache"))).rejects.toMatchObject({ code: "ENOENT" });
    const cache = await seed();
    cache.exec("DELETE FROM release_checks; UPDATE archives SET bytes = NULL");
    expect(await offline.inspectLocalHistory(policy, version, bytes)).toBeUndefined();
    const changed = Buffer.from("replacement");
    expect((await online.inspectLocalHistory(policy, version, changed))?.status).toBe("BLOCK");
    expect(await online.inspectLocalHistory({ ...policy, repository: "team/other" }, version, changed)).toBeUndefined();
    expect(cache.prepare("SELECT digest, bytes FROM archives").get()).toMatchObject({ digest: sha256(bytes), bytes: null });
    expect(request).not.toHaveBeenCalled();
  });

  it("honors the release policy and never creates an empty cache or downloads an archive", async () => {
    expect((await online.inspect(policy, "2.0.0")).status).toBe("BLOCK");
    expect((await offline.inspect(policy, version)).status).toBe("MISSING");
    expect(request).not.toHaveBeenCalled();
    listing();
    expect((await online.inspect(policy, version, sri("sha512"))).status).toBe("REMOTE");
    await expect(stat(path.join(root, "cache"))).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("rejects impossible remote integrity constraints without requesting the archive", async () => {
    listing();
    const hash = createHash("sha512").update(bytes).digest("base64url");
    const wrongHash = createHash("sha512").update("wrong").digest("base64url");
    expect((await online.inspect(policy, version, sri("sha512"), hash)).status).toBe("REMOTE");
    expect((await online.inspect(policy, version, sri("sha512"), wrongHash)).status).toBe("BLOCK");
    expect((await online.inspect(policy, version, sri("sha256"))).status).toBe("REMOTE");
    expect((await online.inspect(policy, version, sri("sha384"))).status).toBe("REMOTE");
    for (const bad of ["sha256-wrong", "sha512-wrong", "md5-wrong"]) {
      expect((await online.inspect(policy, version, bad)).status).toBe("BLOCK");
    }
  });

  it("defers a pnpm tar hash until the GitHub archive is available", async () => {
    const hash = createHash("sha512").update(bytes).digest("base64url");
    const tar = "sha512-" + createHash("sha512").update(gunzipSync(bytes)).digest("base64");
    listing();
    expect((await online.inspect(policy, version, { tar }, hash)).status).toBe("REMOTE");
    await seed();
    expect((await offline.inspect(policy, version, { tar }, hash)).status).toBe("PASS");
    expect((await offline.inspect(policy, version, { tar: sri("sha512") }, hash)).status).toBe("BLOCK");
  });

  it("checks local bytes against the manifest, immutable digest, URL hash and strongest lock digest", async () => {
    const cache = await seed();
    const hash = createHash("sha512").update(bytes).digest("base64url");
    expect((await offline.inspect(policy, version, sri("sha512"), hash)).status).toBe("PASS");
    expect((await offline.inspect(policy, version, sri("sha1") + " sha512-wrong")).status).toBe("BLOCK");
    expect((await offline.inspect(policy, version, undefined, "wrong")).status).toBe("BLOCK");
    cache.prepare("UPDATE archives SET version = '1.0.1'").run();
    cache.prepare("UPDATE release_checks SET version = '1.0.1'").run();
    expect((await offline.inspect(policy, "1.0.1")).status).toBe("BLOCK");
    cache.prepare("UPDATE archives SET bytes = ?").run(Buffer.from("bad"));
    expect((await offline.inspect(policy, "1.0.1")).status).toBe("BLOCK");
    cache.prepare("UPDATE archives SET digest = ?").run(sha256(Buffer.from("bad")));
    expect((await offline.inspect(policy, "1.0.1")).status).toBe("BLOCK");
    expect(request).not.toHaveBeenCalled();
  });

  it("never issues or renews a grant, even after successful online verification", async () => {
    const cache = await seed();
    expect((await offline.inspect({ ...policy, offlineGraceHours: 0 }, version)).status).toBe("ERROR");
    const now = Date.now();
    for (const [checked, expires, suspended] of [[now, now + 5000, 1], [now, now, 0],
      [now + 10000, now + 15000, 0], [1, now + 5000, 0]]) {
      cache.prepare("UPDATE release_checks SET checked = ?, expires = ?, suspended = ?").run(checked, expires, suspended);
      expect((await offline.inspect(policy, version)).status).toBe("ERROR");
    }
    const snapshot = () => cache.prepare("SELECT * FROM release_checks").all();
    const before = snapshot();
    listing();
    expect((await online.inspect(policy, version)).status).toBe("PASS");
    expect(snapshot()).toEqual(before);
    cache.exec("DELETE FROM release_checks");
    expect((await offline.inspect(policy, version)).status).toBe("ERROR");
    expect(snapshot()).toEqual([]);
  });

  it("rejects a grant issued to a different GitHub identity", async () => {
    await seed();
    vi.stubEnv("GH_TOKEN", "alternate-token");
    expect((await offline.inspect(policy, version)).status).toBe("ERROR");
    expect(request).not.toHaveBeenCalled();
  });

  it("applies startup selection and retention independently of on-demand access", async () => {
    listing([tag, newer]);
    const startup = { ...policy, onDemand: false };
    const unavailable = await online.inspect(startup, version);
    expect(unavailable).toMatchObject({ status: "MISSING", reasonCode: "GITHUB_NOT_RETAINED" });
    expect(JSON.stringify(unavailable)).not.toMatch(/keepVersions|onDemand/);
    expect((await online.inspect({ ...startup, versionRange: "2.x", keepVersions: ["1.x"] }, version)).status).toBe("REMOTE");
    const cache = await seed();
    expect((await online.inspect(startup, version)).status).toBe("PASS");
    expect((await online.inspect({ ...startup, keepLatest: 1 }, version)).status).toBe("MISSING");
    cache.prepare("INSERT INTO archives VALUES (?, ?, ?, ?)").run(key, "1.1.0", sha256(bytes), bytes);
    expect((await offline.inspect({ ...policy, keepLatest: 1 }, version)).status).toBe("MISSING");
    expect((await online.inspect({ ...policy, keepLatest: 1 }, version)).status).toBe("REMOTE");
  });

  it("compares first startup with a retained version without trusting keepLatest as a download count", async () => {
    const cache = await seed();
    const before = cache.prepare("SELECT * FROM release_checks").all();
    listing([tag, newer]);
    const startup = { ...policy, onDemand: false, keepLatest: 3 };
    const fresh = new GitHubCheck(options, true, false, true);
    try {
      expect(await fresh.inspect(startup, version, sri("sha512"))).toMatchObject({
        status: "MISSING", currentStatus: "PASS", reasonCode: "GITHUB_NOT_SELECTED", reason: expect.stringContaining("startup")
      });
      expect(await fresh.inspect(policy, version)).toMatchObject({ status: "REMOTE", currentStatus: "PASS" });
      expect(await fresh.inspect({ ...startup, keepLatest: 1 }, version)).toMatchObject({
        status: "MISSING", currentStatus: "MISSING"
      });
      expect(await fresh.inspect(startup, version, "sha512-wrong")).toMatchObject({ status: "BLOCK" });
      expect(cache.prepare("SELECT * FROM release_checks").all()).toEqual(before);
      expect(cache.prepare("SELECT bytes FROM archives").get()?.bytes).toEqual(new Uint8Array(bytes));
    } finally { fresh.close(); }
  });

  it("keeps release history and refuses replacements after eviction even in an empty-cache simulation", async () => {
    const cache = await seed();
    cache.prepare("UPDATE archives SET bytes = NULL").run();
    const fresh = new GitHubCheck(options, true, false, true);
    try {
      listing([tag], [{ ...asset(), digest: sha256(Buffer.from("changed")) }]);
      expect(await fresh.inspect(policy, version)).toMatchObject({
        status: "BLOCK", reasonCode: "GITHUB_INTEGRITY_MISMATCH", reason: expect.stringMatching(/recorded digest/)
      });
      expect((await fresh.inspect(policy, "2.0.0")).status).toBe("BLOCK");
      expect(cache.prepare("SELECT digest, bytes FROM archives").get()).toMatchObject({ digest: sha256(bytes), bytes: null });
    } finally { fresh.close(); }
  });

  it.each(["available", "omitted", "ambiguous", "denied", "unreachable"] as const)(
    "checks the complete startup-only selection for a retained range when the newest release is %s", async condition => {
      const fresh = new GitHubCheck(options, true, false, true);
      const startup = { ...policy, onDemand: false, keepVersions: ["1.0.x"] };
      const latest = { ...asset(), id: 101, name: "tool-1.1.0.tgz" };
      request.mockImplementation(async url => {
        const p = new URL(String(url)).pathname;
        if (p.endsWith("/releases")) return Response.json(condition === "ambiguous"
          ? [tag, newer, { ...newer, id: 42, tag_name: "1.1.0" }] : [tag, newer]);
        if (p.endsWith("/1/assets")) return Response.json([asset()]);
        if (p.endsWith("/2/assets")) {
          if (condition === "denied" || condition === "unreachable") {
            return new Response(token, { status: condition === "denied" ? 401 : 503 });
          }
          return Response.json(condition === "omitted" ? [] : [latest]);
        }
        throw new Error("Unexpected lookup");
      });
      try {
        const result = await fresh.inspect(startup, version);
        expect(result.status).toBe(({ available: "REMOTE", omitted: "MISSING", ambiguous: "BLOCK",
          denied: "BLOCK", unreachable: "ERROR" })[condition]);
        expect(result.reason).not.toContain(token);
        await expect(stat(path.join(root, "cache"))).rejects.toMatchObject({ code: "ENOENT" });
      } finally { fresh.close(); }
    });

  it.each(["missing", "denied", "offline"] as const)(
    "keeps a verified current result only for version-specific failures when a startup sibling is %s", async kind => {
      await seed();
      const fresh = new GitHubCheck(options, true, false, true);
      const startup = { ...policy, onDemand: false, keepVersions: [version] };
      request.mockImplementation(async url => {
        const path = new URL(String(url)).pathname;
        if (path.endsWith("/releases")) return Response.json([tag, newer]);
        if (path.endsWith("/1/assets")) return Response.json([asset()]);
        if (path.endsWith("/2/assets")) return kind === "missing" ? Response.json([])
          : new Response(token, { status: kind === "denied" ? 403 : 503 });
        throw new Error("Unexpected lookup");
      });
      try {
        const result = await fresh.inspect(startup, version);
        expect(result).toMatchObject({
          status: ({ missing: "MISSING", denied: "BLOCK", offline: "ERROR" })[kind],
          currentStatus: ({ missing: "PASS", denied: "BLOCK", offline: "ERROR" })[kind],
          reason: expect.stringContaining("1.1.0")
        });
        expect(JSON.stringify(result)).not.toContain(token);
      } finally { fresh.close(); }
    });

  it("distinguishes an ambiguous startup sibling from a network error during a normal online check", async () => {
    listing([tag, newer, { ...newer, id: 3, tag_name: "1.1.0" }]);
    const result = await online.inspect({ ...policy, onDemand: false, keepVersions: [version] }, version);
    expect(result).toMatchObject({
      status: "BLOCK", reasonCode: "GITHUB_RELEASE_AMBIGUOUS", reason: expect.stringContaining("1.1.0")
    });
    expect(request).toHaveBeenCalledOnce();
  });

  it("reuses the startup listings without reusing the integrity verdict for another lock", async () => {
    const cache = await seed();
    const fresh = new GitHubCheck(options, true, false, true);
    const startup = { ...policy, onDemand: false, keepVersions: [version] };
    listing([tag, newer]);
    try {
      const invalid = "sha512-" + createHash("sha512").update("wrong").digest("base64");
      const [valid, conflict] = await Promise.all([
        fresh.inspect(startup, version, sri("sha512")), fresh.inspect(startup, version, invalid)
      ]);
      expect(valid).toMatchObject({ status: "REMOTE", currentStatus: "PASS" });
      expect(conflict).toMatchObject({ status: "BLOCK", reasonCode: "GITHUB_INTEGRITY_MISMATCH" });
      cache.prepare("UPDATE archives SET bytes = ?").run(Buffer.from("corrupt"));
      expect(await fresh.inspect(startup, version)).toMatchObject({
        status: "BLOCK", currentStatus: "BLOCK", reasonCode: "GITHUB_INTEGRITY_MISMATCH",
        reason: expect.stringMatching(/cached archive/i)
      });
      expect(request).toHaveBeenCalledTimes(3);
    } finally { fresh.close(); }
  });

  it("does not suggest changing selection if the retained bytes disprove the lock digest", async () => {
    await seed();
    listing([tag, newer]);
    const fresh = new GitHubCheck(options, true, false, true);
    try {
      const other = "sha512-" + createHash("sha512").update("other").digest("base64");
      const result = await fresh.inspect({ ...policy, onDemand: false }, version, other);
      expect(result).toMatchObject({
        status: "BLOCK", currentStatus: "BLOCK", reasonCode: "GITHUB_INTEGRITY_MISMATCH", reason: expect.stringMatching(/lockfile/i)
      });
      expect(JSON.stringify(result)).not.toMatch(/keepVersions|onDemand/);
    } finally { fresh.close(); }
  });

  it("allows explicit startup pins outside the normal range and checks listing evidence before suggesting a pin", async () => {
    listing([tag]);
    const fresh = new GitHubCheck(options, true, false, true);
    try {
      expect(await fresh.inspect({ ...policy, onDemand: false, versionRange: "2.x", keepVersions: [version] }, version))
        .toMatchObject({ status: "REMOTE", currentStatus: "REMOTE" });
      expect((await fresh.inspect(policy, version, "sha256-invalid")).status).toBe("BLOCK");
    } finally { fresh.close(); }
  });

  it("ignores a withdrawn newer tag when estimating startup retention without changing the cache", async () => {
    const cache = await seed();
    cache.prepare("UPDATE archives SET version = '1.1.0'").run();
    const startup = { ...policy, onDemand: false, keepLatest: 1 };
    listing([tag]);
    expect((await online.inspect(startup, version)).status).toBe("REMOTE");
    cache.prepare("INSERT INTO archives VALUES (?, ?, ?, ?)").run(key, version, sha256(bytes), bytes);
    expect((await online.inspect(startup, version)).status).toBe("PASS");
    expect(cache.prepare("SELECT COUNT(*) AS count FROM archives WHERE bytes IS NOT NULL").get()?.count).toBe(2);
  });

  it.each(["deleted release", "deleted archive", "stale listing"])("recognizes a %s despite a valid cache", async kind => {
    const cache = await seed();
    if (kind === "stale listing") cache.prepare("INSERT INTO missing_archives VALUES (?, ?, ?)").run(key, version, asset().id);
    listing(kind === "deleted release" ? [] : [tag], kind === "deleted archive" ? [] : [asset()]);
    expect(await online.inspect(policy, version)).toMatchObject({ status: "MISSING",
      reasonCode: kind === "deleted release" ? "GITHUB_RELEASE_MISSING" : "GITHUB_ARCHIVE_MISSING" });
    expect((await offline.inspect(policy, version)).status).toBe("PASS");
  });

  it.each(["digest", "size", "metadata", "duplicate tag"])("blocks %s conflicts", async kind => {
    const cache = await seed();
    const body = asset();
    const metadata = { ...asset(), id: 10, name: body.name + ".metadata.json" };
    if (kind === "digest") body.digest = sha256(Buffer.from("replaced"));
    if (kind === "size") body.size++;
    if (kind === "metadata") cache.prepare("INSERT INTO metadata_mismatches VALUES (?, ?, ?, ?)")
      .run(key, version, body.digest, metadata.digest);
    listing(kind === "duplicate tag" ? [tag, { ...tag, id: 2 }] : [tag], [body, metadata]);
    const result = await online.inspect(policy, version);
    expect(result.status).toBe("BLOCK");
    if (kind === "metadata") expect(result.reason).toMatch(/metadata/i);
    if (kind === "size") expect(result.reason).toMatch(/size/i);
  });

  it.each([[401, "BLOCK", "GITHUB_ACCESS_DENIED"], [403, "BLOCK", "GITHUB_ACCESS_DENIED"],
    [404, "BLOCK", "GITHUB_ACCESS_DENIED"], [429, "ERROR", "GITHUB_RATE_LIMIT"], [503, "ERROR", "GITHUB_UNAVAILABLE"]])(
    "classifies GitHub HTTP %s without secrets", async (code, status, reasonCode) => {
      await seed();
      request.mockImplementation(async () => new Response(token, { status: Number(code) }));
      const result = await online.inspect(policy, version);
      expect(result).toMatchObject({ status, reasonCode, suggestions: [expect.any(String)] });
      expect(JSON.stringify(result)).not.toContain(token);
    });

  it("distinguishes a secondary API rate limit from denial, and an inconclusive probe from deletion", async () => {
    request.mockResolvedValueOnce(Response.json({ message: "secondary rate limit" }, { status: 403 }));
    expect(await online.inspect(policy, version)).toMatchObject({ status: "ERROR", reasonCode: "GITHUB_RATE_LIMIT" });
    const another = new GitHubCheck(options, true, false, true);
    request.mockResolvedValueOnce(new Response(token, { status: 404 })).mockResolvedValueOnce(new Response(token, { status: 503 }));
    try {
      expect(await another.inspect(policy, version)).toMatchObject({
        status: "ERROR", reasonCode: "GITHUB_UNCONFIRMED", currentStatus: "ERROR"
      });
    } finally { another.close(); }
  });

  it.each([403, 429])("reports a rate-limited HTTP %s access probe without allowing offline fallback", async status => {
    const probe = () => request.mockResolvedValueOnce(new Response(token, { status: 404 }))
      .mockResolvedValueOnce(Response.json({ message: "secondary rate limit" }, { status }));
    probe();
    await expect(new GitHubReleases(token).tags(policy.repository)).rejects.toMatchObject({
      kind: "uncertain", unresolvedProbe: true
    });
    probe();
    const result = await online.inspect(policy, version);
    expect(result).toMatchObject({ status: "ERROR", reasonCode: "GITHUB_RATE_LIMIT", suggestions: [expect.stringContaining("reset")] });
    expect(JSON.stringify(result)).not.toContain(token);
    expect(request).toHaveBeenCalledTimes(4);
  });

  it.each(["duplicate", "invalid"])("identifies %s assets during a listing-only check", async kind => {
    listing([tag], kind === "duplicate" ? [asset(), { ...asset(), id: 10 }] : [{ ...asset(), size: 0 }]);
    const result = await online.inspect(policy, version);
    expect(result).toMatchObject({ status: "BLOCK", reasonCode: "GITHUB_ASSETS_INVALID" });
    expect(request).toHaveBeenCalledTimes(2);
  });

  it("does not replace or silently bypass unreadable cache state", async () => {
    await mkdir(releaseCacheFile(options), { recursive: true });
    expect((await online.inspectLocalHistory(policy, version, bytes))?.status).toBe("ERROR");
    expect(await online.inspect(policy, version)).toMatchObject({ status: "ERROR", reasonCode: "GITHUB_CACHE_INVALID" });
    expect(request).not.toHaveBeenCalled();
  });
});

describe("GitHub archive verification", releaseCacheTestOptions, () => {
  let verify: GitHubCheck;
  beforeEach(() => { verify = new GitHubCheck(options, true, true); });
  afterEach(() => {
    verify.close();
    for (const [url, init] of request.mock.calls) {
      const headers = new Headers(init?.headers);
      expect(headers.get("authorization")).toBe("Bearer " + token);
      expect(headers.get("accept")).toBe(new URL(String(url)).pathname.includes("/releases/assets/")
        ? "application/octet-stream" : "application/vnd.github+json");
    }
  });

  function sidecar() {
    return {
      schemaVersion: 1,
      archive: { name: asset().name, size: bytes.length, sha256: sha256(bytes), integrity: sri("sha512") },
      manifest: { name, version }
    };
  }

  function published(metadata?: unknown, archive: Buffer | number = bytes) {
    const assets = [asset()];
    const bodies = new Map<number, Buffer | number>([[asset().id, archive]]);
    if (metadata !== undefined) {
      const body = Buffer.from(JSON.stringify(metadata));
      assets.push({ ...asset(), id: 10, name: asset().name + ".metadata.json", digest: sha256(body), size: body.length });
      bodies.set(10, body);
    }
    listing([tag], assets, bodies);
  }

  it("connects --verify-archives to the live release without enabling downloads for --check-github", async () => {
    vi.spyOn(os, "homedir").mockReturnValue(path.join(root, "home"));
    const settings = { registry: "http://127.0.0.1:4873/" };
    vi.spyOn(client, "inspectClient").mockImplementation(async dir => ({
      root: dir, manager: "npm", registries: client.clientRegistries(settings, "npm"),
      settings, lockDirs: [dir], manifests: [], ignoredConfigs: []
    }));
    const { repository, assetPattern, versionRange } = policy;
    await writeFile(path.join(root, "miopa.config.json"), JSON.stringify({
      mode: "through", githubReleases: { [name]: { repository, assetPattern, versionRange, onDemand: true } }
    }));
    await writeFile(path.join(root, "package-lock.json"), JSON.stringify({
      lockfileVersion: 3, packages: { ["node_modules/" + name]: { version, integrity: sri("sha512") } }
    }));
    published(sidecar());
    const check = async (flag: string) => {
      const report = await runCheck([flag, "--json"], root);
      expect(report.exitCode, report.lines.join(" ")).toBe(0);
      return JSON.parse(report.lines[0]).packages[0];
    };
    expect(await check("--check-github")).toMatchObject({ status: "REMOTE", source: "github" });
    expect(request).toHaveBeenCalledTimes(2);
    request.mockClear();
    expect(await check("--verify-archives")).toMatchObject({ status: "PASS", source: "github" });
    expect(request).toHaveBeenCalledTimes(4);
    await expect(stat(path.join(root, "cache"))).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("verifies the actual download once for a fresh on-demand check, even if the server retained it", async () => {
    const cache = await seed();
    const before = cache.prepare("SELECT * FROM release_checks").all();
    published(sidecar());
    const fresh = new GitHubCheck(options, true, true, true);
    try {
      expect(await fresh.inspect(policy, version, sri("sha512"))).toMatchObject({
        status: "PASS", currentStatus: "PASS", reason: expect.stringContaining("Downloaded")
      });
      expect(request).toHaveBeenCalledTimes(4);
      expect(cache.prepare("SELECT * FROM release_checks").all()).toEqual(before);
    } finally { fresh.close(); }
  });

  it("does not download a retained version that is unavailable on first startup", async () => {
    await seed();
    listing([tag, newer]);
    const fresh = new GitHubCheck(options, true, true, true);
    try {
      expect(await fresh.inspect({ ...policy, onDemand: false }, version)).toMatchObject({
        status: "MISSING", currentStatus: "PASS"
      });
      expect(request).toHaveBeenCalledTimes(2);
    } finally { fresh.close(); }
  });

  it.each([false, true])("verifies the published manifest and actual bytes without creating a cache (onDemand=%s)", async onDemand => {
    published(sidecar());
    const hash = createHash("sha512").update(bytes).digest("base64url");
    const result = await verify.inspect({ ...policy, onDemand }, version, sri("sha512"), hash);
    expect(result.status).toBe("PASS");
    expect(request).toHaveBeenCalledTimes(4);
    await expect(stat(path.join(root, "cache"))).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("verifies legacy archives without sidecars and checks both the URL and strongest lock hash", async () => {
    published();
    expect((await verify.inspect(policy, version, sri("sha256"))).status).toBe("PASS");
    const wrong = createHash("sha512").update("wrong");
    expect((await verify.inspect(policy, version, sri("sha1") + " sha512-" + wrong.copy().digest("base64"))).status).toBe("BLOCK");
    expect((await verify.inspect(policy, version, undefined, wrong.digest("base64url"))).status).toBe("BLOCK");
    expect((await verify.inspect({ ...policy, name: "@team/other" }, version)).status).toBe("BLOCK");
  });

  it.each(["manifest", "hash", "schema"])("blocks a sidecar with an incorrect %s even during startup-only verification", async kind => {
    const metadata = sidecar();
    if (kind === "manifest") Object.assign(metadata.manifest, { dependencies: { [token]: "*" } });
    if (kind === "hash") metadata.archive.sha256 = sha256(Buffer.from("wrong"));
    if (kind === "schema") metadata.schemaVersion = 2;
    published(metadata);
    const result = await verify.inspect({ ...policy, onDemand: false }, version);
    expect(result.status).toBe("BLOCK");
    expect(result.reason).not.toContain(token);
  });

  it("downloads a fresh copy even with cached bytes and never changes cache grants or history", async () => {
    const cache = await seed();
    const snapshot = () => [cache.prepare("SELECT * FROM archives").all(), cache.prepare("SELECT * FROM release_checks").all()];
    const before = snapshot();
    published(sidecar());
    expect((await verify.inspect(policy, version)).status).toBe("PASS");
    expect(request).toHaveBeenCalledTimes(4);
    published(sidecar(), Buffer.alloc(bytes.length));
    expect((await verify.inspect(policy, version)).status).toBe("BLOCK");
    expect(snapshot()).toEqual(before);
  });

  it("does not let a valid download mask a corrupt retained copy", async () => {
    const cache = await seed();
    cache.prepare("UPDATE archives SET bytes = ?").run(Buffer.from("bad"));
    published();
    expect((await verify.inspect(policy, version)).status).toBe("BLOCK");
    expect(request).toHaveBeenCalledTimes(3);
  });

  it("rejects an invalid sidecar listing before starting a download", async () => {
    listing([tag], [asset(), { ...asset(), id: 10, name: asset().name + ".metadata.json", size: 0 }]);
    expect((await verify.inspect(policy, version)).status).toBe("BLOCK");
    expect(request).toHaveBeenCalledTimes(2);
  });

  it("keeps eviction history and does not fetch a replacement archive", async () => {
    const cache = await seed();
    cache.prepare("UPDATE archives SET digest = ?, bytes = NULL").run(sha256(Buffer.from("first")));
    published();
    expect((await verify.inspect(policy, version)).status).toBe("BLOCK");
    expect(request).toHaveBeenCalledTimes(2);
  });

  it.each([[404, "MISSING"], [401, "BLOCK"], [503, "ERROR"]] as const)(
    "propagates a failed archive GET (HTTP %i) without falling back to cache", async (status, expected) => {
      await seed();
      published(undefined, status);
      const result = await verify.inspect(policy, version);
      expect(result.status).toBe(expected);
      expect(result.reason).not.toContain(token);
    }
  );

  it("does not fetch a version unavailable under startup selection", async () => {
    listing([tag, newer]);
    expect((await verify.inspect({ ...policy, onDemand: false }, version)).status).toBe("MISSING");
    expect(request).toHaveBeenCalledOnce();
  });
});

it("accepts supported SRI algorithms and alternatives, excluding unknown digests", async () => {
  for (const algorithm of ["sha1", "sha256", "sha384", "sha512"]) {
    expect(await matchesLockIntegrity(bytes, algorithm + "-wrong " + sri(algorithm) + "?foo")).toBe(true);
  }
  expect(await matchesLockIntegrity(bytes, "md5-wrong")).toBe(false);
});
