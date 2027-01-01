import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { create } from "tar";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { releaseCacheTestOptions } from "./release-cache-options";
import { resolveStartCommandOptions } from "../src/config";
import { GitHubCheck } from "../src/check-github";
import { runCache } from "../src/cache-command";
import { prepareGitHubDiagnosis, diagnoseReleases } from "../src/doctor-github";
import { runImport } from "../src/import-package";
import * as attestations from "../src/release-attestation";
import { releasePolicies } from "../src/github-release-policy";
import { releaseCacheFile, sha256, sourceKey } from "../src/release-cache";
import { runReleaseVerify } from "../src/release-verify";
import { runGenerateMetadata } from "../src/release-metadata";
import { runRefresh } from "../src/refresh-metadata";
import { createServer } from "../src/server";

const name = "@team/core";
const rule = { repository: "team/core", assetPattern: "core-*.tgz", versionRange: "1.x", onDemand: true, keepLatest: 1 };
const key = sourceKey(releasePolicies({ [name]: rule }).get(name)!);
const endpoint = "/repos/team/core/releases";
const digest = (bytes: Buffer) => createHash("sha512").update(bytes).digest();
const archiveURL = (v: string) => "/" + name + "/-/core-" + v + ".tgz";
const asset = (id: number, name: string, bytes: Buffer) =>
  ({ id, name, size: bytes.length, digest: sha256(bytes), state: "uploaded" });
type File = ReturnType<typeof asset>;
type Release = {
  id: number; version: string; file: string; bytes: Buffer; tgz: File; json: File; assets: File[]; data: Buffer;
  archiveStatus?: number; summary?: File[]; assetsStatus?: number; assetInfo?: File;
};

describe("GitHub release metadata", releaseCacheTestOptions, () => {
  let root: string;
  let dbPath: string;
  let releases: Release[];
  let downloads: string[];
  let listings: string[];
  let online: boolean;
  let immutable: boolean;
  let status: number;
  let commit: string;
  let apps: Awaited<ReturnType<typeof createServer>>[];
  let config: string;

  async function publish(version: string, legacy = false): Promise<Release> {
    const id = releases.length + 1;
    const dir = await mkdtemp(path.join(root, "pack-"));
    const pkg = { name, version, dependencies: { "@team/common": "^1.0.0" },
      optionalDependencies: { extra: "~2.1.0" }, peerDependencies: { react: ">=18" },
      dist: { tarball: "https://untrusted.example/archive" } };
    await mkdir(path.join(dir, "package"));
    await writeFile(path.join(dir, "package/package.json"), JSON.stringify(pkg));
    const file = path.join(dir, "core-" + version + ".tgz");
    await create({ cwd: dir, gzip: true, file }, ["package/package.json"]);
    const bytes = await readFile(file);
    const out = await runGenerateMetadata([path.basename(file)], dir);
    const data = await readFile(out);
    const tgz = asset(id + 100, path.basename(file), bytes);
    const json = asset(id + 200, path.basename(out), data);
    const release = { id, version, file, bytes, tgz, json, assets: legacy ? [tgz] : [tgz, json], data };
    releases.push(release);
    return release;
  }

  function update(release: Release, data: Buffer) {
    release.data = data;
    Object.assign(release.json, asset(release.json.id, release.json.name, data));
  }

  function db<T>(read: (conn: DatabaseSync) => T) {
    const conn = new DatabaseSync(dbPath);
    try { return read(conn); } finally { conn.close(); }
  }

  const rows = () => db(conn => conn.prepare("SELECT version, digest, derived FROM metadata WHERE source = ? ORDER BY version").all(key));
  const bodies = () => db(conn => conn.prepare("SELECT version FROM archives WHERE source = ? AND bytes IS NOT NULL ORDER BY version")
    .all(key).map(row => row.version));
  function clearCounts() { downloads.length = 0; listings.length = 0; }
  async function start() {
    const app = await createServer(await resolveStartCommandOptions(["--mode", "through"], root));
    apps.push(app);
    return app;
  }
  async function versions(app: Awaited<ReturnType<typeof start>>) {
    const reply = await app.inject("/@team%2fcore");
    expect(reply.statusCode).toBe(200);
    return reply.json().versions;
  }

  beforeEach(async () => {
    root = await mkdtemp(path.join(os.tmpdir(), "dg-release-metadata-"));
    vi.spyOn(os, "homedir").mockReturnValue(root);
    vi.stubEnv("MIOPA_RELEASE_CACHE_DIR", path.join(root, "cache"));
    vi.stubEnv("GH_TOKEN", "test-token");
    vi.stubEnv("MIOPA_CONFIG", undefined);
    config = path.join(root, "miopa.config.json");
    await writeFile(config, JSON.stringify({ githubReleases: { [name]: rule } }));
    dbPath = releaseCacheFile(await resolveStartCommandOptions([], root));
    apps = [];
    releases = [];
    immutable = false;
    commit = "1a".repeat(20);
    status = 200;
    downloads = [];
    listings = [];
    online = true;
    vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.stubGlobal("fetch", async (input: URL, init: RequestInit) => {
      const url = new URL(input);
      if (url.origin !== "https://api.github.com" || new Headers(init.headers).get("authorization") !== "Bearer test-token") {
        throw new Error("Unexpected request");
      }
      if (!online) throw new TypeError("fetch failed", { cause: { code: "ENETUNREACH" } });
      if (url.pathname.startsWith("/repos/team/core/commits/tags/v")) return new Response(commit);
      if (url.pathname === endpoint) {
        if (status !== 200) return new Response(null, { status });
        listings.push("releases");
        return Response.json(releases.map(r => ({
          id: r.id, tag_name: "v" + r.version, immutable, draft: false, prerelease: false, assets: r.summary ?? r.assets
        })));
      }
      for (const r of releases) {
        if (url.pathname === endpoint + "/" + r.id + "/assets") {
          listings.push(r.version);
          if (r.assetsStatus) return new Response(null, { status: r.assetsStatus });
          return Response.json(r.assets);
        }
        for (const item of r.assets) {
          if (url.pathname === endpoint + "/assets/" + item.id) {
            if (new Headers(init.headers).get("accept") === "application/vnd.github+json") {
              listings.push("asset:" + item.id);
              if (item === r.tgz && r.archiveStatus) return new Response(null, { status: r.archiveStatus });
              return Response.json(r.assetInfo ?? item);
            }
            downloads.push(item.name);
            if (item === r.tgz && r.archiveStatus) return new Response(null, { status: r.archiveStatus });
            return new Response(new Uint8Array(item === r.tgz ? r.bytes : r.data));
          }
        }
      }
      throw new Error("Unexpected route");
    });
  });

  afterEach(async () => {
    for (const app of apps) await app.close();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    await rm(root, { recursive: true, force: true });
  });

  it("generates deterministic JSON from the packed manifest without overwriting a different file", async () => {
    const r = await publish("1.2.3");
    const out = r.file + ".metadata.json";
    // Windows may expose the temporary directory through a short path.
    expect(await runGenerateMetadata([r.file], root)).toBe(await realpath(out));
    expect(JSON.parse(r.data.toString())).toMatchObject({ schemaVersion: 1,
      archive: { name: r.tgz.name, size: r.bytes.length, sha256: sha256(r.bytes), integrity: "sha512-" + digest(r.bytes).toString("base64") },
      manifest: { name, version: r.version, dependencies: { "@team/common": "^1.0.0" } }
    });
    await writeFile(out, "do not overwrite");
    await expect(runGenerateMetadata([r.file], root)).rejects.toThrow(/replace/);
    expect(await readFile(out, "utf8")).toBe("do not overwrite");
    for (const args of [[], ["package.json"], ["a.tgz", "b.tgz"]]) {
      await expect(runGenerateMetadata(args, root)).rejects.toThrow(/generate-metadata/);
    }
  });

  it("uses JSON for cold metadata, coalesces requests, persists across restarts and fetches only changes", async () => {
    const old = await publish("1.0.0");
    const middle = await publish("1.1.0");
    const latest = await publish("1.2.0");
    await publish("2.0.0");
    const app = await start();
    expect(downloads).toEqual([latest.json.name, latest.tgz.name]);
    clearCounts();
    const [first, duplicate] = await Promise.all([versions(app), versions(app)]);
    expect(first).toEqual(duplicate);
    expect(Object.keys(first).sort()).toEqual(["1.0.0", "1.1.0", "1.2.0"]);
    expect(downloads).toEqual([old.json.name, middle.json.name]);
    expect(first["1.0.0"]).toMatchObject({ dependencies: { "@team/common": "^1.0.0" },
      peerDependencies: { react: ">=18" }, optionalDependencies: { extra: "~2.1.0" },
      dist: { integrity: "sha512-" + digest(old.bytes).toString("base64") } });
    expect(first["1.0.0"].dist.tarball).not.toContain("untrusted");
    expect(bodies()).toEqual(["1.2.0"]);
    clearCounts();
    expect(await versions(app)).toEqual(first);
    expect(listings).toEqual(["releases"]);
    expect(downloads).toEqual([]);
    await app.close();
    const again = await start();
    expect(await versions(again)).toEqual(first);
    expect(downloads).toEqual([]);
    const added = await publish("1.3.0");
    update(middle, Buffer.concat([middle.data, Buffer.from("\n")]));
    await versions(again);
    expect(downloads).toEqual([middle.json.name, added.json.name]);
    clearCounts();
    const res = await again.inject(new URL(first["1.0.0"].dist.tarball).pathname);
    expect(res.rawPayload).toEqual(old.bytes);
    expect(downloads).toEqual([old.tgz.name]);
    expect(bodies()).toEqual(["1.2.0"]);
    online = false;
    expect(Object.keys(await versions(again))).toEqual(["1.2.0"]);
    expect((await again.inject(archiveURL("1.0.0"))).statusCode).toBe(502);
  });

  it.each(["release", "archive", "stale summary", "stale tag"])("rejects old URLs after deletion: %s", async removed => {
    const old = await publish("1.0.0");
    await publish("1.1.0");
    const app = await start();
    const url = new URL((await versions(app))[old.version].dist.tarball).pathname;
    const previous = rows().filter(row => row.version !== old.version);
    clearCounts();
    if (removed === "release") releases.shift();
    else if (removed === "stale tag") old.assetsStatus = 404;
    else {
      if (removed === "stale summary") old.summary = [...old.assets];
      old.assets = [old.json];
    }
    const response = await app.inject(url);
    expect(response.statusCode).toBe(404);
    expect(response.json().code).toBe("MIOPA_LOCAL_TARBALL_NOT_FOUND");
    expect((await app.inject(archiveURL(old.version))).statusCode).toBe(404);
    expect(Object.keys(await versions(app))).toEqual(["1.1.0"]);
    expect(Object.keys(await versions(await start()))).toEqual(["1.1.0"]);
    expect(downloads).toEqual([]);
    if (removed === "release") {
      await runRefresh([], root);
      expect(rows().map(row => row.version)).toEqual(["1.1.0"]);
      releases.unshift(old);
    } else {
      await expect(runRefresh([], root)).rejects.toThrow(/failed/);
      expect(rows()).toEqual(previous);
      old.assets = [old.tgz, old.json];
      old.assetsStatus = undefined;
    }
    const original = old.tgz.digest;
    old.tgz.digest = sha256(Buffer.from("replacement"));
    expect((await app.inject(url)).statusCode).toBe(502);
    old.tgz.digest = original;
    expect(await versions(app)).toHaveProperty([old.version]);
    expect((await app.inject(url)).rawPayload).toEqual(old.bytes);
  });

  it("rechecks a deleted individual asset before trusting stale listings and retries after restoration", async () => {
    const old = await publish("1.0.0");
    await publish("1.1.0");
    const app = await start();
    const url = new URL((await versions(app))[old.version].dist.tarball).pathname;
    old.archiveStatus = 404;
    expect((await app.inject(url)).statusCode).toBe(404);
    clearCounts();
    expect(Object.keys(await versions(app))).toEqual(["1.1.0"]);
    expect(listings).toContain("asset:" + old.tgz.id);
    expect(downloads).toEqual([]);
    expect(Object.keys(await versions(await start()))).toEqual(["1.1.0"]);
    await expect(runRefresh([], root)).rejects.toThrow(/failed/);
    old.archiveStatus = 503;
    expect((await app.inject(url)).statusCode).toBe(502);
    expect(Object.keys(await versions(app))).toEqual(["1.1.0"]);
    old.archiveStatus = undefined;
    old.assetInfo = { ...old.tgz, id: 9876 };
    expect(Object.keys(await versions(app))).toEqual(["1.1.0"]);
    old.assetInfo = undefined;
    expect(await versions(app)).toHaveProperty([old.version]);
    expect((await app.inject(url)).rawPayload).toEqual(old.bytes);
    clearCounts();
    await versions(app);
    expect(listings).toEqual(["releases"]);
  });

  it("allows direct retries when the same release asset becomes available again", async () => {
    const old = await publish("1.0.0");
    await publish("1.1.0");
    const app = await start();
    old.archiveStatus = 410;
    expect((await app.inject(archiveURL(old.version))).statusCode).toBe(404);
    old.archiveStatus = undefined;
    expect((await app.inject(archiveURL(old.version))).rawPayload).toEqual(old.bytes);
    clearCounts();
    expect(await versions(app)).toHaveProperty([old.version]);
    expect(listings).toEqual(["releases"]);
  });

  it("withdraws retained bytes on refresh, including on an already running gate", async () => {
    const first = await publish("1.0.0");
    const app = await start();
    const url = new URL((await versions(app))[first.version].dist.tarball).pathname;
    releases.length = 0;
    clearCounts();
    expect(await runRefresh([], root)).toEqual([{ name, versions: 0, archives: 0 }]);
    expect(rows()).toEqual([]);
    expect(bodies()).toEqual([]);
    expect((await app.inject("/@team%2fcore")).statusCode).toBe(404);
    expect((await app.inject(url)).statusCode).toBe(404);
    const restarted = await start();
    expect((await restarted.inject(url)).statusCode).toBe(404);
    expect(downloads).toEqual([]);
    const latest = await publish("1.1.0");
    expect((await restarted.inject(archiveURL(latest.version))).rawPayload).toEqual(latest.bytes);
    expect(Object.keys(await versions(app))).toEqual([latest.version]);
    expect((await app.inject(url)).statusCode).toBe(404);
  });

  it("returns 404 when only an orphaned JSON remains, including for a legacy lock", async () => {
    const old = await publish("1.0.0");
    await runRefresh([], root);
    old.assets = [old.json];
    clearCounts();
    const app = await start();
    expect((await app.inject("/@team%2fcore")).statusCode).toBe(404);
    const legacy = "/" + name + "/-/miopa-local/" + digest(old.bytes).toString("base64url") + ".tgz";
    expect((await app.inject(legacy)).statusCode).toBe(404);
    expect(downloads).toEqual([]);
    expect(bodies()).toEqual([]);
  });

  it("caches legacy inspection independently of keepLatest and migrates to a new sidecar", async () => {
    const old = await publish("1.0.0", true);
    await publish("1.1.0", true);
    const app = await start();
    clearCounts();
    await versions(app);
    expect(downloads).toEqual([old.tgz.name]);
    expect(bodies()).toEqual(["1.1.0"]);
    expect(rows().map(r => r.derived)).toEqual([1, 1]);
    clearCounts();
    const restarted = await start();
    await versions(restarted);
    expect(downloads).toEqual([]);
    old.assets.push(old.json);
    await versions(restarted);
    expect(downloads).toEqual([old.json.name]);
    expect(rows().map(r => r.derived)).toEqual([0, 1]);
  });

  it("limits published metadata to 1 MiB without breaking existing archive-only packages", async () => {
    const old = await publish("1.0.0", true);
    const cwd = path.dirname(old.file);
    await writeFile(path.join(cwd, "package/package.json"), JSON.stringify({
      name, version: old.version, description: "x".repeat(1024 * 1024)
    }));
    await create({ cwd, gzip: true, file: old.file }, ["package/package.json"]);
    old.bytes = await readFile(old.file);
    Object.assign(old.tgz, asset(old.tgz.id, old.tgz.name, old.bytes));
    await expect(runGenerateMetadata([old.file], cwd)).rejects.toThrow(/1 MiB/);
    await publish("1.1.0");
    expect(Object.keys(await versions(await start()))).toContain(old.version);
    clearCounts();
    expect(Object.keys(await versions(await start()))).toContain(old.version);
    expect(downloads).toEqual([]);
  });

  it("repairs just the damaged row and cannot restore a replaced archive by refreshing", async () => {
    const old = await publish("1.0.0");
    await publish("1.1.0");
    const app = await start();
    await versions(app);
    clearCounts();
    db(conn => conn.prepare("UPDATE metadata SET bytes = ? WHERE version = '1.0.0'").run(Buffer.alloc(old.data.length)));
    await versions(app);
    expect(downloads).toEqual([old.json.name]);
    old.tgz.digest = sha256(Buffer.from("changed"));
    expect(Object.keys(await versions(app))).toEqual(["1.1.0"]);
    await expect(runRefresh([], root)).rejects.toThrow(/Published bytes changed/);
    expect((await app.inject(archiveURL("1.0.0"))).statusCode).toBe(502);
    expect(bodies()).toEqual(["1.1.0"]);
  });

  it.each(["truncated", "corrupted"])("preserves a verified archive when refreshed JSON is %s", async problem => {
    const release = await publish("1.0.0");
    const app = await start();
    const before = rows();
    clearCounts();
    // Corrupt the response without changing GitHub's advertised JSON size or digest.
    release.data = problem === "truncated" ? release.data.subarray(1) : Buffer.alloc(release.data.length);
    await expect(runRefresh([name], root)).rejects.toThrow(/failed/i);
    expect(downloads).toEqual([release.json.name]);
    expect(bodies()).toEqual([release.version]);
    expect(rows()).toEqual(before);
    online = false;
    expect((await app.inject(archiveURL(release.version))).rawPayload).toEqual(release.bytes);
  });

  it("honors an access denial during a metadata download", async () => {
    const release = await publish("1.0.0");
    await start();
    const fetch = globalThis.fetch;
    vi.stubGlobal("fetch", async (input: URL, init: RequestInit) => {
      if (new URL(input).pathname === endpoint + "/assets/" + release.json.id) return new Response(null, { status: 401 });
      return fetch(input, init);
    });
    await expect(runRefresh([name], root)).rejects.toThrow(/HTTP 401/);
    expect(bodies()).toEqual([]);
    expect(rows()).toEqual([]);
  });

  it("replaces a package's metadata atomically, honors --config, and never downloads bodies for paired releases", async () => {
    const a = await publish("1.0.0");
    const b = await publish("1.1.0");
    await publish("2.0.0");
    const app = await start();
    await versions(app);
    const original = rows();
    clearCounts();
    update(a, Buffer.concat([a.data, Buffer.from(" ")]));
    const good = b.data;
    update(b, Buffer.from("not-json"));
    await expect(runRefresh([name, "--config", config], root)).rejects.toThrow(/failed.*@team\/core/);
    expect(rows()).toEqual(original);
    expect(bodies()).toEqual(["1.1.0"]);
    update(b, good);
    clearCounts();
    expect(await runRefresh([], root)).toEqual([{ name, versions: 2, archives: 0 }]);
    expect(downloads).toEqual([a.json.name, b.json.name]);
    expect(rows()[0].digest).toBe(a.json.digest);
    clearCounts();
    await versions(app);
    expect(downloads).toEqual([]);
    releases.splice(0, 1);
    expect(Object.keys(await versions(app))).toEqual(["1.1.0"]);
    await runRefresh([name], root);
    expect(rows().map(r => r.version)).toEqual(["1.1.0"]);
    await expect(runRefresh(["unknown"], root)).rejects.toThrow(/No matching/);
    await expect(runRefresh([name, name], root)).rejects.toThrow(/refresh/);
    online = false;
    await expect(runRefresh([], root)).rejects.toThrow(/failed/);
    expect(rows().map(r => r.version)).toEqual(["1.1.0"]);
  });

  it("warms a clean cache before startup and regenerates legacy metadata without retaining archives", async () => {
    const old = await publish("1.0.0", true);
    const newest = await publish("1.1.0");
    expect(await runRefresh([], root)).toEqual([{ name, versions: 2, archives: 1 }]);
    expect(downloads).toEqual([old.tgz.name, newest.json.name]);
    expect(bodies()).toEqual([]);
    clearCounts();
    const app = await start();
    await versions(app);
    expect(downloads).toEqual([newest.tgz.name]);
    expect(bodies()).toEqual(["1.1.0"]);
    clearCounts();
    expect(await runRefresh([], root)).toEqual([{ name, versions: 2, archives: 1 }]);
    expect(downloads).toEqual([old.tgz.name, newest.json.name]);
  });

  it("refreshes only selected sources and commits healthy packages when another source fails", async () => {
    const first = await publish("1.0.0");
    await writeFile(config, JSON.stringify({ githubReleases: {
      "@team/missing": { ...rule, repository: "team/missing" },
      [name]: rule, "@team/startup": { ...rule, onDemand: false }
    } }));
    expect(await runRefresh([name], root)).toEqual([{ name, versions: 1, archives: 0 }]);
    expect(downloads).toEqual([first.json.name]);
    expect(await runRefresh(["@team/startup"], root)).toEqual([{ name: "@team/startup", versions: 0, archives: 0 }]);
    clearCounts();
    const added = await publish("1.1.0");
    await expect(runRefresh([], root)).rejects.toThrow(/@team\/missing/);
    expect(downloads).toEqual([first.json.name, added.json.name]);
    expect(rows().map(row => row.version)).toEqual(["1.0.0", "1.1.0"]);
    expect(bodies()).toEqual([]);
  });

  it("reuses a local legacy body for a forced refresh and rejects ambiguous tags", async () => {
    const legacy = await publish("1.0.0", true);
    await start();
    clearCounts();
    expect(await runRefresh([], root)).toEqual([{ name, versions: 1, archives: 0 }]);
    expect(downloads).toEqual([]);
    const before = rows();
    releases.push({ ...legacy, id: 17 });
    await expect(runRefresh([], root)).rejects.toThrow(/Ambiguous/);
    expect(rows()).toEqual(before);
  });

  it("skips unrelated bodies even for a legacy SHA-512-only URL", async () => {
    const other = await publish("1.0.0");
    const wanted = await publish("1.0.1");
    await publish("1.1.0");
    const app = await start();
    clearCounts();
    const url = "/" + name + "/-/miopa-local/" + digest(wanted.bytes).toString("base64url") + ".tgz";
    expect((await app.inject(url)).rawPayload).toEqual(wanted.bytes);
    expect(downloads).toEqual([other.json.name, wanted.json.name, wanted.tgz.name]);
    expect(rows().map(row => row.version)).toEqual(["1.0.1", "1.1.0"]);
  });

  it.each(["digest", "size", "archive name", "package", "version", "schema", "integrity", "dependency", "ambiguous",
    "too large", "pending", "JSON digest", "invalid UTF-8"])
    ("does not fall back to .tgz for invalid metadata: %s", async problem => {
      const old = await publish("1.0.0");
      await publish("1.1.0");
      const app = await start();
      clearCounts();
      const payload = JSON.parse(old.data.toString());
      if (problem === "digest") payload.archive.sha256 = sha256(Buffer.alloc(0));
      if (problem === "size") payload.archive.size++;
      if (problem === "archive name") payload.archive.name = "wrong.tgz";
      if (problem === "package") payload.manifest.name = "another";
      if (problem === "version") payload.manifest.version = "1.0.1";
      if (problem === "schema") payload.schemaVersion = 2;
      if (problem === "integrity") payload.archive.integrity = "sha512-" + "a".repeat(86) + "==";
      if (problem === "dependency") payload.manifest.dependencies = { broken: 1 };
      update(old, Buffer.from(JSON.stringify(payload)));
      if (problem === "ambiguous") old.assets.push({ ...old.json, id: 999 });
      if (problem === "too large") old.json.size = 1024 * 1024 + 1;
      if (problem === "pending") old.json.state = "new";
      if (problem === "JSON digest") old.json.digest = sha256(Buffer.alloc(0));
      if (problem === "invalid UTF-8") update(old, Buffer.from([0xff]));
      expect(Object.keys(await versions(app))).toEqual(["1.1.0"]);
      expect((await app.inject(archiveURL(old.version))).statusCode).toBe(502);
      expect(downloads).not.toContain(old.tgz.name);
      expect(rows().map(row => row.version)).toEqual(["1.1.0"]);
    });

  it.each(["malformed", "wrong identity"])("remembers a %s archive that disproves a valid JSON file", async problem => {
    const old = await publish("1.0.0");
    const next = await publish("1.1.0");
    old.bytes = problem === "malformed" ? Buffer.from("bad npm archive") : next.bytes;
    Object.assign(old.tgz, asset(old.tgz.id, old.tgz.name, old.bytes));
    const payload = JSON.parse(old.data.toString());
    Object.assign(payload.archive, {
      sha256: old.tgz.digest, size: old.bytes.length, integrity: "sha512-" + digest(old.bytes).toString("base64")
    });
    update(old, Buffer.from(JSON.stringify(payload)));
    const app = await start();
    const url = new URL((await versions(app))[old.version].dist.tarball).pathname;
    expect((await app.inject(url)).statusCode).toBe(502);
    clearCounts();
    expect(Object.keys(await versions(app))).toEqual(["1.1.0"]);
    expect(Object.keys(await versions(await start()))).toEqual(["1.1.0"]);
    expect((await app.inject(url)).statusCode).toBe(502);
    expect(downloads).toEqual([]);
  });

  it.each(["manifest", "integrity"])("rejects a %s mismatch with the actual archive", async field => {
    const old = await publish("1.0.0");
    await publish("1.1.0");
    const app = await start();
    const original = old.data;
    const payload = JSON.parse(old.data.toString());
    if (field === "manifest") payload.manifest.dependencies = {};
    else payload.archive.integrity = "sha512-" + digest(Buffer.alloc(0)).toString("base64");
    update(old, Buffer.from(JSON.stringify(payload)));
    const offered = await versions(app);
    expect((await app.inject(new URL(offered[old.version].dist.tarball).pathname)).statusCode).toBe(502);
    expect(bodies()).toEqual(["1.1.0"]);
    clearCounts();
    expect(Object.keys(await versions(app))).toEqual(["1.1.0"]);
    const restarted = await start();
    expect(Object.keys(await versions(restarted))).toEqual(["1.1.0"]);
    expect(downloads).toEqual([]);
    await expect(runRefresh([], root)).rejects.toThrow(/previously failed/);
    update(old, original);
    expect(await versions(app)).toHaveProperty([old.version]);
    expect((await app.inject(archiveURL(old.version))).rawPayload).toEqual(old.bytes);
  });

  describe("required GitHub release attestations", () => {
    const strict = { ...rule, requireAttestation: true };
    const policy = releasePolicies({ [name]: strict }).get(name)!;
    const configure = (mapping = strict) => writeFile(config, JSON.stringify({ mode: "through", githubReleases: { [name]: mapping } }));
    const countProofs = () => db(conn => conn.prepare("SELECT * FROM release_attestations").all());
    const check = async (version: string, live: boolean, archives = false, integrity?: string) => {
      const options = await resolveStartCommandOptions([], root);
      const github = new GitHubCheck(options, live, archives);
      try { return await github.inspect(policy, version, integrity); }
      finally { github.close(); }
    };
    const statement = (repository: string, tag: string) => {
      const release = releases.find(r => tag === "v" + r.version)!;
      return { repository, tag, id: String(release.id), commit, files: new Map(release.assets.map(a => [a.name, a.digest])) };
    };
    beforeEach(async () => {
      immutable = true;
      await configure();
      vi.spyOn(attestations, "verifyReleaseStatement").mockImplementation(async (repository, tag) => statement(repository, tag));
    });

    it.each([1, -1])("verifies both subjects and checks grant freshness after a %i ms clock change", async elapsed => {
      // A clock correction across startup must invalidate a future-dated grant.
      // Control this boundary independently of the host clock and test load.
      const now = Date.now();
      const clock = vi.spyOn(Date, "now").mockReturnValue(now);
      const expected = elapsed < 0 ? 4 : 2;
      const first = await publish("1.0.0");
      const latest = await publish("1.1.0");
      const app = await start();
      expect(downloads).toEqual([latest.json.name]);
      expect(bodies()).toEqual([]);
      clearCounts();
      const offered = await versions(app);
      expect(downloads).toEqual([first.json.name]);
      expect(Object.keys(offered).sort()).toEqual([first.version, latest.version]);
      expect(attestations.verifyReleaseStatement).toHaveBeenCalledTimes(2);
      const proofs = countProofs().map(row => JSON.parse(String(row.body)));
      expect(proofs).toHaveLength(2);
      expect(proofs[0]).toMatchObject({ repository: rule.repository, tag: "v1.0.0", releaseId: 1, commit,
        archive: { digest: first.tgz.digest, name: first.tgz.name }, metadata: { digest: first.json.digest, name: first.json.name } });
      expect(JSON.stringify(proofs)).not.toContain("test-token");
      clearCounts();
      expect(await versions(app)).toEqual(offered);
      expect(listings).toEqual(["releases"]);
      expect(downloads).toEqual([]);
      clearCounts();
      expect((await app.inject(archiveURL(first.version))).rawPayload).toEqual(first.bytes);
      expect(downloads).toEqual([first.tgz.name]);
      clearCounts();
      clock.mockReturnValue(now + elapsed);
      expect(await versions(await start())).toEqual(offered);
      expect(downloads).toEqual([]);
      expect(attestations.verifyReleaseStatement).toHaveBeenCalledTimes(expected);
      await runRefresh([], root);
      expect(attestations.verifyReleaseStatement).toHaveBeenCalledTimes(expected + 2);
      expect(downloads.sort()).toEqual([first.json.name, latest.json.name]);
      expect((await check(first.version, false)).status).toBe("PASS");
    });

    it("verifies published files afresh even with a warm, attested gate cache", async () => {
      const entry = await publish("1.0.0");
      const app = await start();
      expect((await app.inject(archiveURL(entry.version))).rawPayload).toEqual(entry.bytes);
      const before = countProofs();
      expect(before).toHaveLength(1);
      const policy = path.join(root, "policy.json");
      const { keepLatest, ...mapping } = strict;
      await writeFile(policy, JSON.stringify({ schemaVersion: 1, revision: 1, githubReleases: { [name]: mapping } }));
      const verify = () => runReleaseVerify(["verify", entry.file, "--tag", "v1.0.0", "--policy-file", policy, "--published"], root);
      clearCounts();
      vi.mocked(attestations.verifyReleaseStatement).mockClear();
      const result = await verify();
      expect(result.exitCode, result.lines.join("\n")).toBe(0);
      expect(attestations.verifyReleaseStatement).toHaveBeenCalledTimes(1);
      expect(downloads).toEqual([entry.json.name, entry.tgz.name]);
      online = false;
      expect((await verify()).exitCode).toBe(2);
      expect(countProofs()).toEqual(before);
    });

    it("checks online, setup and archive inspection without initializing a cache or downloading an archive for listings", async () => {
      const entry = await publish("1.0.0");
      expect((await check(entry.version, true)).status).toBe("REMOTE");
      expect(downloads).toEqual([entry.json.name]);
      const diagnosis = await prepareGitHubDiagnosis(await resolveStartCommandOptions([], root));
      const report = await diagnoseReleases(diagnosis.setup!);
      expect(report.lines.join()).toContain(commit);
      expect(report.exitCode).toBe(0);
      expect(await check(entry.version, true, false, "sha512-" + Buffer.alloc(64).toString("base64")))
        .toMatchObject({ status: "BLOCK", reasonCode: "GITHUB_INTEGRITY_MISMATCH" });
      expect(downloads).not.toContain(entry.tgz.name);
      clearCounts();
      expect((await check(entry.version, true, true)).status).toBe("PASS");
      expect(downloads).toEqual([entry.json.name, entry.tgz.name]);
      await expect(readFile(dbPath)).rejects.toHaveProperty("code", "ENOENT");
    });

    it.each(["repository", "tag", "id", "commit", "archive", "metadata"])("rejects a wrong %s before any asset GET", async field => {
      const item = await publish("1.0.0");
      vi.mocked(attestations.verifyReleaseStatement).mockImplementation(async (repository, tag) => {
        const result = statement(repository, tag);
        if (field === "archive" || field === "metadata") result.files.delete(field === "archive" ? item.tgz.name : item.json.name);
        else Object.assign(result, { [field]: "private-response" });
        return result;
      });
      const app = await start();
      expect((await app.inject("/@team%2fcore")).statusCode).toBe(502);
      expect((await app.inject(archiveURL(item.version))).statusCode).toBe(502);
      expect(await check(item.version, true)).toMatchObject({ status: "BLOCK", reasonCode: "GITHUB_ATTESTATION_INVALID" });
      expect(bodies().length).toBe(0);
      expect(downloads).toEqual([]);
      expect(countProofs()).toEqual([]);
      expect(JSON.stringify(vi.mocked(console.warn).mock.calls)).not.toMatch(/test-token|private-response/);
    });

    it("distinguishes missing evidence and unavailable verification, including a legacy release", async () => {
      const legacy = await publish("1.0.0", true);
      const item = await publish("1.1.0");
      expect(await check(legacy.version, true)).toMatchObject({ status: "BLOCK", reasonCode: "GITHUB_ATTESTATION_MISSING" });
      immutable = false;
      expect(await check(item.version, true)).toMatchObject({ status: "BLOCK", reasonCode: "GITHUB_ATTESTATION_MISSING" });
      expect(attestations.verifyReleaseStatement).not.toHaveBeenCalled();
      immutable = true;
      vi.mocked(attestations.verifyReleaseStatement).mockRejectedValue(new attestations.AttestationError("GITHUB_ATTESTATION_UNAVAILABLE"));
      expect(await check(item.version, true)).toMatchObject({ status: "ERROR", reasonCode: "GITHUB_ATTESTATION_UNAVAILABLE" });
      const setup = (await prepareGitHubDiagnosis(await resolveStartCommandOptions([], root))).setup!;
      expect((await diagnoseReleases(setup)).exitCode).toBe(2);
      expect(downloads).toEqual([]);
    });

    it("refuses unsigned cache grants until a live check succeeds and rechecks cached evidence offline", async () => {
      const item = await publish("1.0.0");
      await configure({ ...strict, requireAttestation: false, onDemand: false });
      await start();
      expect(countProofs()).toEqual([]);
      await configure();
      online = false;
      expect(await check(item.version, false)).toMatchObject({ status: "BLOCK", reasonCode: "GITHUB_RECHECK" });
      expect((await (await start()).inject(archiveURL(item.version))).statusCode).not.toBe(200);
      online = true;
      clearCounts();
      const app = await start();
      expect(downloads).toEqual([item.json.name]);
      expect((await app.inject(archiveURL(item.version))).rawPayload).toEqual(item.bytes);
      expect(countProofs()).toHaveLength(1);
      online = false;
      expect((await (await start()).inject(archiveURL(item.version))).rawPayload).toEqual(item.bytes);
      db(conn => conn.exec("UPDATE release_attestations SET body='{}'"));
      expect((await check(item.version, false)).status).toBe("BLOCK");
      expect((await app.inject(archiveURL(item.version))).statusCode).not.toBe(200);
      expect((await (await start()).inject(archiveURL(item.version))).statusCode).not.toBe(200);
    });

    it("rejects a different verified commit for the same release even if both assets still match", async () => {
      const item = await publish("1.0.0");
      const url = archiveURL(item.version);
      const app = await start();
      expect((await app.inject(url)).rawPayload).toEqual(item.bytes);
      const original = countProofs();
      commit = "8f".repeat(20);
      clearCounts();
      expect(await check(item.version, true)).toMatchObject({ status: "BLOCK", reasonCode: "GITHUB_ATTESTATION_INVALID" });
      expect(countProofs()).toEqual(original);
      await expect(runRefresh([], root)).rejects.toThrow(/failed/);
      expect((await app.inject(url)).statusCode).not.toBe(200);
      online = false;
      expect((await (await start()).inject(url)).statusCode).not.toBe(200);
      expect(downloads).not.toContain(item.tgz.name);
    });

    it("requires fresh proof after a failed refresh even if listings still match", async () => {
      const item = await publish("1.0.0");
      const url = archiveURL(item.version);
      const app = await start();
      expect((await app.inject(url)).rawPayload).toEqual(item.bytes);
      const verify = vi.mocked(attestations.verifyReleaseStatement);
      verify.mockRejectedValue(new attestations.AttestationError("GITHUB_ATTESTATION_INVALID"));
      await expect(runRefresh([], root)).rejects.toThrow(/failed/);
      clearCounts();
      verify.mockClear();
      expect((await app.inject(url)).statusCode).not.toBe(200);
      expect(verify).toHaveBeenCalled();
      expect((await (await start()).inject(url)).statusCode).not.toBe(200);
      online = false;
      expect((await app.inject(url)).statusCode).not.toBe(200);
      online = true;
      verify.mockImplementation(async (repo, tag) => statement(repo, tag));
      await runRefresh([], root);
      expect((await app.inject(url)).rawPayload).toEqual(item.bytes);
      expect(downloads).not.toContain(item.tgz.name);
    });

    it("requires a new proof if a legacy writer renews a grant without checking the statement", async () => {
      const item = await publish("1.0.0");
      const url = archiveURL(item.version);
      const app = await start();
      expect((await app.inject(url)).rawPayload).toEqual(item.bytes);
      expect(countProofs()).toHaveLength(1);
      db(conn => conn.exec("UPDATE release_checks SET checked = checked - 1"));
      online = false;
      expect((await check(item.version, false)).status).toBe("BLOCK");
      expect((await app.inject(url)).statusCode).not.toBe(200);
      online = true;
      vi.mocked(attestations.verifyReleaseStatement).mockClear();
      expect((await (await start()).inject(url)).rawPayload).toEqual(item.bytes);
      expect(attestations.verifyReleaseStatement).toHaveBeenCalledOnce();
    });

    it.each(["mutable", "withdrawn", "denied", "metadata", "retagged"])("never lets a cached proof override a %s release", async reason => {
      const item = await publish("1.0.0");
      await configure({ ...strict, revalidateIntervalMinutes: 0 });
      const app = await start();
      const url = archiveURL(item.version);
      expect((await app.inject(url)).statusCode).toBe(200);
      if (reason === "mutable") immutable = false;
      if (reason === "withdrawn") releases = [];
      if (reason === "denied") status = 401;
      if (reason === "retagged") item.id++;
      if (reason === "metadata") update(item, Buffer.concat([item.data, Buffer.from(" ")]));
      expect((await app.inject(url)).statusCode).not.toBe(200);
      online = false;
      expect((await (await start()).inject(url)).statusCode).not.toBe(200);
      if (reason === "withdrawn" || reason === "denied") {
        expect(countProofs()).toEqual([]);
        expect(bodies()).toEqual([]);
      }
    });

    it("detects metadata that disagrees with the actual archive and stops advertising the disproved version", async () => {
      const old = await publish("1.0.0");
      const latest = await publish("1.1.0");
      const changed = JSON.parse(old.data.toString());
      changed.manifest.dependencies = {};
      update(old, Buffer.from(JSON.stringify(changed)));
      const app = await start();
      expect(Object.keys(await versions(app)).sort()).toEqual([old.version, latest.version]);
      expect((await app.inject(archiveURL(old.version))).statusCode).toBe(502);
      // The failed download has disproved the metadata. A cache inspection
      // must already flag the entry before another network check or restart.
      const inventory = await runCache(["list", "--json"], root);
      expect(JSON.parse(inventory.lines[0]).sources[0].versions).toMatchObject([
        { version: latest.version, restricted: false }, { version: old.version, restricted: true }
      ]);
      expect(Object.keys(await versions(app))).toEqual([latest.version]);
      expect(await check(old.version, true)).toMatchObject({ status: "BLOCK", reasonCode: "GITHUB_INTEGRITY_MISMATCH" });
    });

    it("rejects a JSON descriptor for a different archive before fetching the body", async () => {
      const item = await publish("1.0.0");
      const changed = JSON.parse(item.data.toString());
      changed.archive.sha256 = "sha256:" + "00".repeat(32);
      update(item, Buffer.from(JSON.stringify(changed)));
      expect(await check(item.version, true)).toMatchObject({ status: "BLOCK", reasonCode: "GITHUB_INTEGRITY_MISMATCH" });
      await start();
      expect(downloads).not.toContain(item.tgz.name);
      expect(countProofs()).toEqual([]);
    });

    it("requires both assets even at a startup-only source and prevents manual substitution", async () => {
      const item = await publish("1.0.0");
      await configure({ ...strict, onDemand: false });
      await expect(runImport([item.file], root)).rejects.toThrow(/attestations/);
      const app = await start();
      expect(Object.keys(await versions(app))).toEqual([item.version]);
      expect(downloads).toEqual([item.json.name, item.tgz.name]);
      await writeFile(config, JSON.stringify({ localDir: path.dirname(item.file), githubReleases: { [name]: strict } }));
      await expect(start()).rejects.toThrow(/attestation/);
    });
  });
});
