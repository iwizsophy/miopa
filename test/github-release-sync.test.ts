import { createHash } from "node:crypto";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { format, promisify } from "node:util";
import { create } from "tar";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { releaseCacheTestOptions } from "./release-cache-options";
import { resolveStartCommandOptions } from "../src/config";
import { GitHubCheck } from "../src/check-github";
import { runDoctor } from "../src/doctor";
import { releasePolicies, selectAsset, selectReleases } from "../src/github-release-policy";
import { runImport } from "../src/import-package";
import { ReleaseCache, releaseCacheFile, sourceKey } from "../src/release-cache";
import { createServer } from "../src/server";
import type { GitHubReleaseRule } from "../src/github-release-policy";
import type { MiopaMode } from "../src/types";

const name = "@company/tool";
const rule: GitHubReleaseRule = {
  repository: "company/distributions", assetPattern: "tools-*.tgz", versionRange: "1.x", keepLatest: 2,
  keepVersions: ["0.5.x", "0.4.2"]
};
const sha256 = (b: Buffer) => "sha256:" + createHash("sha256").update(b).digest("hex");
type Fixture = {
  id: number; tag_name: string; draft: boolean; prerelease: boolean;
  bytes: Buffer; file: string; asset: { id: number; name: string; state: string; size: number; digest: string };
};

describe("startup GitHub release sync", releaseCacheTestOptions, () => {
  let root: string;
  let gate: string;
  let releases: Fixture[];
  let online: boolean;
  let apps: Awaited<ReturnType<typeof createServer>>[];
  let calls: { url: URL; auth: string | null }[];
  let warnings: string[];
  beforeEach(async () => {
    root = await mkdtemp(path.join(os.tmpdir(), "miopa-gh-"));
    gate = path.join(root, "gate");
    await mkdir(gate);
    vi.spyOn(os, "homedir").mockReturnValue(root);
    vi.stubEnv("MIOPA_RELEASE_CACHE_DIR", path.join(root, "cache"));
    vi.stubEnv("GH_TOKEN", "fixture-token");
    vi.stubEnv("MIOPA_CONFIG", undefined);
    await writeFile(path.join(gate, "miopa.allowlist.json"), '{"packages":{}}');
    releases = [];
    apps = [];
    calls = [];
    warnings = [];
    online = true;
    vi.spyOn(console, "warn").mockImplementation((...args) => { warnings.push(format(...args)); });
    vi.stubGlobal("fetch", async (input: URL, init: RequestInit) => {
      const url = new URL(input);
      calls.push({ url, auth: new Headers(init.headers).get("authorization") });
      if (!online) throw new TypeError("fetch failed", { cause: { code: "ENETUNREACH" } });
      const prefix = "/repos/company/distributions/releases";
      if (url.origin === "https://api.github.com" && url.pathname === prefix) {
        const rows = releases.map(({ id, tag_name, draft, prerelease }) => ({ id, tag_name, draft, prerelease }));
        return url.searchParams.get("page") === "1"
          ? Response.json(rows.slice(0, 1), { headers: { link: '<?per_page=100&page=2>; rel="next"' } }) : Response.json(rows.slice(1));
      }
      const release = releases.find(r => url.pathname === prefix + "/" + r.id + "/assets");
      if (release) {
        return url.searchParams.get("page") === "1" ?
          Response.json([{ ...release.asset, id: release.asset.id + 1000, name: "source.zip" }],
            { headers: { link: '<?per_page=100&page=2>; rel="next"' } }) :
          Response.json([release.asset]);
      }
      const archive = releases.find(r => url.pathname === prefix + "/assets/" + r.asset.id);
      if (archive) return Response.redirect("https://release-assets.githubusercontent.com/download/" + archive.id);
      const blob = releases.find(r => url.href === "https://release-assets.githubusercontent.com/download/" + r.id);
      if (blob) return new Response(new Uint8Array(blob.bytes));
      throw new Error("Unexpected request to " + url.origin);
    });
  });
  afterEach(async () => {
    for (const app of apps) await app.close();
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    await rm(root, { recursive: true, force: true });
  });

  async function publish(version: string, packageName = name) {
    const input = await mkdtemp(path.join(root, "input-"));
    await mkdir(path.join(input, "package"));
    await writeFile(path.join(input, "package/package.json"), JSON.stringify({ name: packageName, version, main: "index.js" }));
    await writeFile(path.join(input, "package/index.js"), "module.exports = require('./package.json').version;");
    const file = path.join(input, "fixture.tgz");
    await create({ cwd: input, gzip: true, file }, ["package/package.json", "package/index.js"]);
    const bytes = await readFile(file);
    const id = releases.length + 1;
    const release = { id, tag_name: "v" + version, draft: false, prerelease: false, file, bytes,
      asset: { id: 100 + id, name: "tools-artifact.tgz", state: "uploaded", size: bytes.length, digest: sha256(bytes) } };
    releases.push(release);
    return release;
  }
  async function configure(settings: GitHubReleaseRule = rule) {
    await writeFile(path.join(gate, "miopa.config.json"), JSON.stringify({ githubReleases: { [name]: settings } }));
  }
  async function start(mode: MiopaMode = "through") {
    const app = await createServer(await resolveStartCommandOptions(["--mode", mode], gate));
    apps.push(app);
    return app;
  }
  async function versions(app: Awaited<ReturnType<typeof start>>) {
    const response = await app.inject("/@company%2ftool");
    expect(response.statusCode).toBe(200);
    return response.json().versions;
  }

  describe("on-demand GitHub releases", () => {
    const settings = { ...rule, onDemand: true, keepLatest: 1 };
    const standard = (version: string) => "/" + name + "/-/tool-" + version + ".tgz";
    const hash = (release: Fixture) => createHash("sha512").update(release.bytes).digest("base64url");
    const versioned = (version: string, release: Fixture) => "/" + name + "/-/miopa-local/" + version + "/" + hash(release) + ".tgz";
    const downloads = () => calls.filter(c => c.url.hostname === "release-assets.githubusercontent.com").map(c => c.url.pathname);

    it("discovers new releases without restarting, coalesces metadata and keeps only the newest and pins offline", async () => {
      await configure(settings);
      const pin = await publish("0.4.2");
      const first = await publish("1.0.0");
      const app = await start();
      calls.length = 0;
      const newer = await publish("1.0.1");
      await publish("2.0.0");
      (await publish("1.2.0")).draft = true;
      (await publish("1.3.0")).prerelease = true;
      await publish("1.4.0-rc.0");
      const [one, two] = await Promise.all([versions(app), versions(app)]);
      expect(one).toEqual(two);
      expect(Object.keys(one).sort()).toEqual(["0.4.2", "1.0.0", "1.0.1"]);
      expect(new URL(one["1.0.1"].dist.tarball).pathname).toBe(versioned("1.0.1", newer));
      expect((await app.inject("/@company%2ftool")).json()["dist-tags"].latest).toBe("1.0.1");
      expect(downloads()).toEqual(["/download/" + newer.id]);
      online = false;
      expect(Object.keys(await versions(app)).sort()).toEqual(["0.4.2", "1.0.1"]);
      expect((await app.inject(standard("0.4.2"))).rawPayload).toEqual(pin.bytes);
      expect((await app.inject(versioned("1.0.1", newer))).rawPayload).toEqual(newer.bytes);
      expect((await app.inject(versioned("1.0.0", first))).statusCode).toBe(502);
      online = true;
      expect((await app.inject(versioned("1.0.0", first))).rawPayload).toEqual(first.bytes);
      online = false;
      expect(Object.keys(await versions(await start())).sort()).toEqual(["0.4.2", "1.0.1"]);
    });

    it("coalesces concurrent exact misses, supports HEAD, and never resolves malformed or forbidden archive paths", async () => {
      await configure(settings);
      const older = await publish("1.0.0");
      await publish("1.1.0");
      await publish("1.2.0");
      await publish("2.0.0");
      const app = await start();
      calls.length = 0;
      for (const path of [standard("2.0.0"), standard("1.x"), versioned("2.0.0", older),
        versioned("1.0.0", older).replace(hash(older), "_".repeat(86)), "/" + name + "/-/other-1.0.0.tgz"]) {
        expect((await app.inject(path)).statusCode).toBe(404);
      }
      expect(calls).toHaveLength(0);
      const [a, b] = await Promise.all([
        app.inject({ method: "HEAD", url: standard("1.0.0") }), app.inject(versioned("1.0.0", older))
      ]);
      expect(a.statusCode).toBe(200);
      expect(a.headers["content-length"]).toBe(String(older.bytes.length));
      expect(a.payload).toBe("");
      expect(b.rawPayload).toEqual(older.bytes);
      expect(downloads()).toEqual(["/download/" + older.id]);
      expect((await app.inject(standard("1.9.0"))).statusCode).toBe(404);
      expect((await app.inject(versioned("1.2.0", older))).statusCode).toBe(404);
    });

    it("does not record or prune for a cold request with the wrong SHA-512", async () => {
      await configure(settings);
      const one = await publish("1.0.0");
      const app = await start();
      const original = await publish("1.0.1");
      const changed = Buffer.concat([original.bytes, Buffer.alloc(8)]);
      releases[1] = { ...original, bytes: changed, asset: { ...original.asset, size: changed.length, digest: sha256(changed) } };
      const url = versioned("1.0.1", original);
      expect((await app.inject(url)).statusCode).toBe(404);
      online = false;
      expect((await app.inject(standard("1.0.0"))).rawPayload).toEqual(one.bytes);
      releases[1] = original;
      online = true;
      const [wrong, right] = await Promise.all([app.inject(versioned("1.0.1", one)), app.inject(url)]);
      expect(wrong.statusCode).toBe(404);
      expect(right.rawPayload).toEqual(original.bytes);
    });

    it("revalidates another running gate's cache and can still resolve an evicted version", async () => {
      await configure(settings);
      const first = await publish("1.0.0");
      const a = await start();
      const second = await publish("1.0.1");
      const b = await start();
      expect((await a.inject(versioned("1.0.0", first))).rawPayload).toEqual(first.bytes);
      const added = await publish("1.0.2");
      expect((await a.inject(standard("1.0.2"))).rawPayload).toEqual(added.bytes);
      online = false;
      expect((await b.inject(standard("1.0.2"))).rawPayload).toEqual(added.bytes);
      expect((await b.inject(versioned("1.0.1", second))).statusCode).toBe(502);
    });

    it("does not trust an archive added by another gate until it passes verification", async () => {
      await configure(settings);
      const first = await publish("1.0.0");
      const app = await start();
      const other = await publish("1.0.1");
      await start();
      const db = new DatabaseSync(releaseCacheFile(await resolveStartCommandOptions([], gate)));
      try {
        db.prepare("UPDATE archives SET bytes = ? WHERE version = '1.0.1'").run(first.bytes);
        calls.length = 0;
        expect((await app.inject(standard("1.0.1"))).statusCode).toBe(502);
        expect((await app.inject("/@company%2ftool")).statusCode).toBe(502);
        expect(calls).toHaveLength(0);
        db.prepare("UPDATE archives SET bytes = ? WHERE version = '1.0.1'").run(other.bytes);
        expect((await app.inject(standard("1.0.1"))).rawPayload).toEqual(other.bytes);
        db.prepare("UPDATE archives SET digest = ? WHERE version = '1.0.1'").run(sha256(first.bytes));
        expect((await app.inject("/@company%2ftool")).statusCode).toBe(502);
      } finally { db.close(); }
    });

    it("refuses to prune on a request when a retained pin was corrupted since startup", async () => {
      await configure(settings);
      await publish("0.4.2");
      const first = await publish("1.0.0");
      const app = await start();
      await publish("1.0.1");
      const db = new DatabaseSync(releaseCacheFile(await resolveStartCommandOptions([], gate)));
      try { db.prepare("UPDATE archives SET bytes = ? WHERE version = '0.4.2'").run(first.bytes); }
      finally { db.close(); }
      expect((await app.inject(standard("1.0.1"))).statusCode).toBe(502);
      online = false;
      expect((await app.inject(standard("1.0.0"))).rawPayload).toEqual(first.bytes);
    });

    it("stops advertising evicted versions whose assets no longer match and recognizes restoration", async () => {
      await configure(settings);
      const old = await publish("1.0.0");
      const newest = await publish("1.0.1");
      const app = await start();
      expect(Object.keys(await versions(app)).sort()).toEqual(["1.0.0", "1.0.1"]);
      const asset = { ...old.asset };
      calls.length = 0;
      for (const changed of [{ state: "deleted" }, { digest: newest.asset.digest }, { size: old.asset.size + 1 }]) {
        old.asset = { ...asset, ...changed };
        expect(Object.keys(await versions(app))).toEqual(["1.0.1"]);
      }
      old.asset = asset;
      expect(Object.keys(await versions(app)).sort()).toEqual(["1.0.0", "1.0.1"]);
      expect(downloads()).toEqual([]);
    });

    it("does not publish nonmatching candidates for a cold digest-only lock", async () => {
      await configure(settings);
      const first = await publish("1.1.0");
      const app = await start();
      const newer = await publish("1.2.0");
      const original = await publish("1.0.0");
      const legacy = "/" + name + "/-/miopa-local/" + hash(original) + ".tgz";
      const changed = Buffer.concat([original.bytes, Buffer.alloc(8)]);
      releases[2] = { ...original, bytes: changed, asset: { ...original.asset, size: changed.length, digest: sha256(changed) } };
      expect((await app.inject(legacy)).statusCode).toBe(404);
      const db = new DatabaseSync(releaseCacheFile(await resolveStartCommandOptions([], gate)));
      try {
        expect(db.prepare("SELECT version FROM archives").all()).toEqual([{ version: "1.1.0" }]);
      } finally { db.close(); }
      online = false;
      expect((await app.inject(standard("1.1.0"))).rawPayload).toEqual(first.bytes);
      online = true;
      releases[2] = original;
      calls.length = 0;
      expect((await app.inject(legacy)).rawPayload).toEqual(original.bytes);
      expect(downloads()).toEqual(["/download/" + newer.id, "/download/" + original.id]);
    });

    it("does not let an older running policy discard a newer gate's protected versions", async () => {
      await configure(settings);
      const one = await publish("1.0.0");
      const old = await start();
      await configure({ ...settings, keepVersions: ["1.0.0", "2.0.0"] });
      const two = await publish("2.0.0");
      const current = await start();
      const next = await publish("1.1.0");
      expect((await old.inject(standard("1.1.0"))).rawPayload).toEqual(next.bytes);
      online = false;
      expect((await current.inject(standard("1.0.0"))).rawPayload).toEqual(one.bytes);
      expect((await current.inject(standard("2.0.0"))).rawPayload).toEqual(two.bytes);
      expect((await old.inject(standard("2.0.0"))).statusCode).toBe(404);
      online = true;
      next.asset.digest = sha256(Buffer.from("changed"));
      expect((await current.inject(standard("1.1.0"))).statusCode).toBe(502);
    });

    it("retries legacy discovery after an outage and skips unrelated invalid archives", async () => {
      await configure(settings);
      const app = await start();
      const bad = await publish("1.0.0", "another-package");
      const good = await publish("1.0.1");
      const legacy = (release: Fixture) => "/" + name + "/-/miopa-local/" + hash(release) + ".tgz";
      online = false;
      expect((await app.inject(legacy(good))).statusCode).toBe(502);
      online = true;
      expect((await app.inject(legacy(bad))).statusCode).toBe(502);
      expect((await app.inject(legacy(good))).rawPayload).toEqual(good.bytes);
      online = false;
      expect((await app.inject(legacy(good))).rawPayload).toEqual(good.bytes);
    });

    it("resolves a cold digest-only lock and rejects changed bytes after eviction", async () => {
      await configure(settings);
      const old = await publish("1.0.0");
      await publish("1.0.1");
      const app = await start();
      const legacy = "/" + name + "/-/miopa-local/" + hash(old) + ".tgz";
      expect((await app.inject(legacy)).rawPayload).toEqual(old.bytes);
      old.asset.digest = sha256(Buffer.from("replaced"));
      calls.length = 0;
      expect((await app.inject(legacy)).statusCode).toBe(502);
      expect((await (await start()).inject(standard("1.0.0"))).statusCode).toBe(502);
      expect(downloads()).toEqual([]);
    });

    it.each(["through", "record", "enforce"] as const)("recovers after a first offline start in %s without npm fallback", async mode => {
      await configure(settings);
      online = false;
      const app = await start(mode);
      for (const path of ["/@company%2ftool", standard("1.0.0")]) {
        const response = await app.inject(path);
        expect(response.statusCode).toBe(502);
        expect(response.payload).not.toContain("fixture-token");
      }
      online = true;
      expect((await app.inject("/@company%2ftool")).statusCode).toBe(404);
      const one = await publish("1.0.0");
      expect((await app.inject(standard("1.0.0"))).rawPayload).toEqual(one.bytes);
      expect(calls.every(c => c.url.origin === "https://api.github.com"
        ? c.auth === "Bearer fixture-token" : c.url.origin === "https://release-assets.githubusercontent.com" && !c.auth)).toBe(true);
    });

    it("retries rejected releases, isolates broken manifests and rejects ambiguous tags", async () => {
      await configure(settings);
      const app = await start();
      const first = await publish("1.0.0");
      first.asset.digest = sha256(Buffer.from("mismatch"));
      expect((await app.inject("/@company%2ftool")).statusCode).toBe(502);
      first.asset.digest = sha256(first.bytes);
      await publish("1.0.1", "@company/other");
      await publish("1.0.2");
      (await publish("1.0.3")).tag_name = "1.0.2";
      (await publish("1.0.4")).tag_name = "v1.0.5";
      expect(Object.keys(await versions(app))).toEqual(["1.0.0"]);
      for (const version of ["1.0.1", "1.0.2", "1.0.5"]) {
        expect((await app.inject(standard(version))).statusCode).toBe(502);
      }
      expect(warnings.join(" ")).not.toContain("fixture-token");
    });

    it("keeps manual bytes available without contacting GitHub and detects mutation of a cached download", async () => {
      await configure(settings);
      const manual = await publish("1.0.0");
      await runImport([manual.file], gate);
      const app = await start();
      const added = await publish("1.1.0");
      await versions(app);
      calls.length = 0;
      expect((await app.inject(standard("1.0.0"))).rawPayload).toEqual(manual.bytes);
      expect((await app.inject(versioned("1.0.0", manual))).rawPayload).toEqual(manual.bytes);
      const db = new DatabaseSync(releaseCacheFile(await resolveStartCommandOptions([], gate)));
      try { db.prepare("UPDATE archives SET bytes = ? WHERE version = '1.1.0'").run(manual.bytes); }
      finally { db.close(); }
      expect((await app.inject(versioned("1.1.0", added))).statusCode).toBe(502);
      expect(calls.length).toBe(0);
    });

    it("preserves startup-only snapshots in a mixed configuration while another process prunes", async () => {
      await writeFile(path.join(gate, "miopa.config.json"), JSON.stringify({ githubReleases: {
        [name]: { ...rule, keepLatest: 1 }, "other": { ...settings, repository: "company/other" }
      } }));
      const one = await publish("1.0.0");
      const app = await start();
      const url = new URL((await versions(app))["1.0.0"].dist.tarball).pathname;
      await publish("1.0.1");
      await start();
      calls.length = 0;
      expect((await app.inject(url)).rawPayload).toEqual(one.bytes);
      expect(Object.keys(await versions(app))).toEqual(["1.0.0"]);
      expect(calls).toEqual([]);
    });
  });

  it("selects the highest stable version and all protected releases across pages, verifying and reusing assets", async () => {
    await configure();
    const latest = await publish("1.4.10");
    await publish("1.4.2");
    await publish("0.4.2");
    await publish("0.5.0");
    await publish("0.5.1");
    await publish("2.0.0");
    (await publish("1.9.0")).draft = true;
    (await publish("1.8.0")).prerelease = true;
    await publish("1.7.0-beta.1");
    const first = await start("enforce");
    const data = await versions(first);
    expect(Object.keys(data).sort()).toEqual(["0.4.2", "0.5.0", "0.5.1", "1.4.10"]);
    const url = new URL(data["1.4.10"].dist.tarball).pathname;
    expect((await first.inject(url)).rawPayload).toEqual(latest.bytes);
    expect((await first.inject({ method: "HEAD", url })).statusCode).toBe(200);
    expect(calls.filter(c => c.url.hostname === "release-assets.githubusercontent.com")).toHaveLength(4);
    expect(calls.every(c => c.auth === (c.url.hostname === "api.github.com" ? "Bearer fixture-token" : null))).toBe(true);
    calls.length = 0;
    expect(Object.keys(await versions(await start("record"))).sort()).toEqual(Object.keys(data).sort());
    expect(calls.some(c => c.url.pathname.includes("/releases/assets/"))).toBe(false);
    expect(warnings).toEqual([]);
  });

  it("keeps downloaded history plus pins, prunes on success, and preserves manual and running snapshots", async () => {
    await configure();
    const one = await publish("1.0.0");
    const pinned = await publish("0.5.1");
    await runImport([pinned.file], gate);
    const oldest = await start();
    const originalPath = new URL((await versions(oldest))["1.0.0"].dist.tarball).pathname;
    await publish("1.0.1");
    await start();
    await publish("1.0.2");
    const current = await start();
    expect(Object.keys(await versions(current)).sort()).toEqual(["0.5.1", "1.0.1", "1.0.2"]);
    expect((await oldest.inject(originalPath)).rawPayload).toEqual(one.bytes);
    expect((await current.inject(originalPath)).statusCode).toBe(404);
    await configure({ ...rule, keepVersions: [], keepLatest: 1 });
    expect(Object.keys(await versions(await start())).sort()).toEqual(["0.5.1", "1.0.2"]);
    expect(warnings).toEqual([]);
  });

  it("advertises a protected newer stable release as npm latest alongside the tracking version", async () => {
    await configure({ ...rule, keepVersions: ["2.0.0"] });
    await publish("1.2.3");
    await publish("2.0.0");
    const result = await (await start()).inject("/@company%2ftool");
    expect(Object.keys(result.json().versions).sort()).toEqual(["1.2.3", "2.0.0"]);
    expect(result.json()["dist-tags"].latest).toBe("2.0.0");
  });

  it.each(["through", "record", "enforce"] as const)("reserves the name when GitHub is offline on first %s startup", async mode => {
    await configure();
    online = false;
    const app = await start(mode);
    const count = calls.length;
    expect((await app.inject("/@company%2ftool")).statusCode).toBe(404);
    expect((await app.inject("/@company/tool/-/tool-99.0.0.tgz")).statusCode).toBe(404);
    expect((await app.inject({ method: "POST", url: "/-/npm/v1/security/advisories/bulk" })).statusCode).toBe(403);
    expect(calls).toHaveLength(count);
    expect(warnings.join(" ")).toContain("verified local versions");
    expect(warnings.join(" ")).not.toContain("Releases..");
  });

  it.each([false, true])("matches startup rollback and recovery with a full cache (pinned=%s)", async pinned => {
    const settings = { ...rule, keepLatest: 1, keepVersions: pinned ? ["1.0.0"] : [] };
    await configure(settings);
    await publish("1.0.0");
    expect(Object.keys(await versions(await start()))).toEqual(["1.0.0"]);
    const next = await publish("1.1.0");
    const original = next.asset.name;
    const policy = releasePolicies({ [name]: settings }).get(name)!;
    async function preflight() {
      const options = await resolveStartCommandOptions(["--mode", "through"], gate);
      const fresh = new GitHubCheck(options, true, true, true);
      try { return await fresh.inspect(policy, "1.0.0"); } finally { fresh.close(); }
    }

    next.asset.name = "unrelated.tgz";
    calls.length = 0;
    const incomplete = await preflight();
    expect(calls.some(call => call.url.hostname === "release-assets.githubusercontent.com")).toBe(false);
    expect(Object.keys(await versions(await start()))).toEqual(["1.0.0"]);
    expect(incomplete).toMatchObject({
      status: "MISSING", currentStatus: "PASS", reasonCode: pinned ? "GITHUB_ARCHIVE_MISSING" : "GITHUB_NOT_SELECTED"
    });

    next.asset.name = original;
    const complete = await preflight();
    expect(Object.keys(await versions(await start())).sort()).toEqual(pinned ? ["1.0.0", "1.1.0"] : ["1.1.0"]);
    expect(complete).toMatchObject(pinned
      ? { status: "PASS", currentStatus: "PASS" }
      : { status: "MISSING", currentStatus: "MISSING", reasonCode: "GITHUB_NOT_SELECTED" });
  });

  it("rolls back a batch with an incorrect archive, retries, and restricts offline data to the current source and ranges", async () => {
    await configure();
    await publish("1.0.0");
    await start();
    await publish("1.1.0");
    const invalid = await publish("0.5.2", "@company/other");
    expect(Object.keys(await versions(await start()))).toEqual(["1.0.0"]);
    expect(warnings.join(" ")).toContain("does not match");
    releases.pop();
    const fixed = await publish("0.5.2");
    expect(fixed.id).toBe(invalid.id);
    expect(Object.keys(await versions(await start())).sort()).toEqual(["0.5.2", "1.0.0", "1.1.0"]);
    online = false;
    await configure({ ...rule, keepLatest: 1 });
    expect(Object.keys(await versions(await start())).sort()).toEqual(["0.5.2", "1.1.0"]);
    await configure({ ...rule, versionRange: "1.0.x", keepVersions: [] });
    expect(Object.keys(await versions(await start()))).toEqual(["1.0.0"]);
    await configure({ ...rule, assetPattern: "other-*.tgz" });
    expect((await (await start()).inject("/@company%2ftool")).statusCode).toBe(404);
  });

  it("remembers pruned digests, restores identical pinned releases and never prunes loose archives", async () => {
    await configure({ ...rule, keepLatest: 1, keepVersions: [] });
    const first = await publish("1.0.0");
    await start();
    const next = await publish("1.1.0");
    const looseDir = path.dirname(next.file);
    await writeFile(path.join(gate, "miopa.config.json"), JSON.stringify({
      githubReleases: { [name]: { ...rule, keepLatest: 1, keepVersions: [] } }, localDir: looseDir
    }));
    expect(Object.keys(await versions(await start()))).toEqual(["1.1.0"]);
    const originalDigest = first.asset.digest;
    first.asset.digest = next.asset.digest;
    await configure({ ...rule, keepLatest: 1, keepVersions: ["1.0.0"] });
    expect(Object.keys(await versions(await start()))).toEqual(["1.1.0"]);
    expect(warnings.join(" ")).toContain("Published bytes changed");
    expect(await readFile(next.file)).toEqual(next.bytes);
    first.asset.digest = originalDigest;
    expect(Object.keys(await versions(await start())).sort()).toEqual(["1.0.0", "1.1.0"]);
  });

  it("allows concurrent startups to register identical assets once", async () => {
    await configure();
    await publish("1.0.0");
    const servers = await Promise.all([start(), start()]);
    for (const app of servers) expect(Object.keys(await versions(app))).toEqual(["1.0.0"]);
    expect(warnings).toEqual([]);
  });

  it("continues with other packages when one configured source fails", async () => {
    const other = "@company/unavailable";
    await writeFile(path.join(gate, "miopa.config.json"), JSON.stringify({
      githubReleases: { [other]: { ...rule, repository: "company/unavailable" }, [name]: rule }
    }));
    await publish("1.0.0");
    const app = await start();
    expect(warnings.join(" ")).toContain(other);
    const requests = calls.length;
    expect((await app.inject("/@company%2funavailable")).statusCode).toBe(404);
    expect(Object.keys(await versions(app))).toEqual(["1.0.0"]);
    expect(calls).toHaveLength(requests);
  });

  it("keeps a conflicting release out when a manual import finishes during the download", async () => {
    await configure();
    const remote = await publish("1.0.0");
    const manualFile = path.join(root, "manual.tgz");
    await writeFile(manualFile, Buffer.concat([remote.bytes, Buffer.alloc(1)]));
    const originalFetch = globalThis.fetch;
    vi.stubGlobal("fetch", async (url: URL, init: RequestInit) => {
      if (url.hostname === "release-assets.githubusercontent.com") {
        expect((await runImport([manualFile], gate)).created).toBe(true);
      }
      return originalFetch(url, init);
    });
    const app = await start();
    expect((await app.inject("/@company%2ftool")).statusCode).toBe(404);
    expect(warnings.join(" ")).toContain("Conflicting GitHub release bytes");
    online = false;
    const restarted = await start();
    const dist = (await versions(restarted))["1.0.0"].dist;
    expect((await restarted.inject(new URL(dist.tarball).pathname)).rawPayload).toEqual(await readFile(manualFile));
  });

  it("isolates configurations, rejects an invalid cache path and refuses a non-file cache", async () => {
    const options = await resolveStartCommandOptions([], gate);
    const file = releaseCacheFile(options);
    expect(releaseCacheFile({ ...options, configPath: "" })).toBe(file);
    expect(releaseCacheFile({ ...options, configPath: "other.json" })).not.toBe(file);
    vi.stubEnv("MIOPA_RELEASE_CACHE_DIR", "relative/cache");
    expect(() => releaseCacheFile(options)).toThrow("absolute path");
    vi.stubEnv("MIOPA_RELEASE_CACHE_DIR", undefined);
    vi.stubEnv(process.platform === "win32" ? "LOCALAPPDATA" : "XDG_CACHE_HOME", "relative");
    const ordinary = releaseCacheFile(options);
    expect(path.isAbsolute(ordinary)).toBe(true);
    expect(ordinary.startsWith(root + path.sep)).toBe(true);
    expect(ordinary).toContain(path.join("miopa", "github-releases"));
    vi.stubEnv("MIOPA_RELEASE_CACHE_DIR", path.join(root, "cache"));
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, "invalid database");
    await configure();
    await expect(start()).rejects.toThrow(/database/i);
    expect(calls).toHaveLength(0);
    await rm(file);
    await mkdir(file, { recursive: true });
    await expect(ReleaseCache.open(options)).rejects.toThrow("regular release cache file");
  });

  it("rolls back an interrupted publication and a stale selection without losing the previous archive", async () => {
    const policy = releasePolicies({ [name]: { ...rule, keepLatest: 1 } }).get(name)!;
    const cache = await ReleaseCache.open(await resolveStartCommandOptions([], gate));
    const key = sourceKey(policy);
    const digest = sha256(Buffer.from("first"));
    try {
      cache.stage("1.0.0", digest, Buffer.from("first"));
      cache.commit(policy, new Map([["1.0.0", digest]]));
      cache.clearStaging();
      expect(() => cache.publishManual(policy, "1.1.0", digest, () => { throw new Error("failed rename"); })).toThrow("failed rename");
      expect(cache.rememberedDigest(key, "1.1.0")).toBeUndefined();
      expect(() => cache.commit(policy, new Map([["1.1.0", digest]]))).toThrow("changed during synchronization");
      expect(() => cache.bytes(key, "1.1.0")).toThrow("Cannot read cached");
      expect(cache.bytes(key, "1.0.0").toString()).toBe("first");
    } finally { cache.close(); }
  });

  it("still caches downloads when a second server reorders equivalent keep rules", async () => {
    const settings = { ...rule, onDemand: true };
    const original = releasePolicies({ [name]: settings }).get(name)!;
    const reordered = releasePolicies({ [name]: { ...settings, keepVersions: ["0.4.2", "0.5.x", "0.4.2"] } }).get(name)!;
    const options = await resolveStartCommandOptions([], gate);
    const first = await ReleaseCache.open(options);
    const second = await ReleaseCache.open(options);
    const bytes = Buffer.from("one");
    const digest = sha256(bytes);
    try {
      first.activate(original);
      second.activate(reordered);
      first.commitDownload(original, new Map([["1.0.0", digest]]), "1.0.0", digest, bytes, undefined, () => {});
      expect(second.bytes(sourceKey(reordered), "1.0.0")).toEqual(bytes);
    } finally { second.close(); first.close(); }
  });

  it("rechecks the retained set under the write lock when another startup publishes a version", async () => {
    const policy = releasePolicies({ [name]: { ...rule, keepLatest: 2 } }).get(name)!;
    const options = await resolveStartCommandOptions([], gate);
    const first = await ReleaseCache.open(options);
    const second = await ReleaseCache.open(options);
    const one = Buffer.from("one");
    const two = Buffer.from("two");
    const selected = new Map([["1.1.0", sha256(two)]]);
    try {
      first.stage("1.1.0", sha256(two), two);
      second.stage("1.0.0", sha256(one), one);
      second.commit(policy, new Map([["1.0.0", sha256(one)]]));
      expect(() => first.commit(policy, selected)).toThrow("changed during synchronization");
      expect([...first.entries(sourceKey(policy)).keys()]).toEqual(["1.0.0"]);
      selected.set("1.0.0", sha256(first.bytes(sourceKey(policy), "1.0.0")));
      first.commit(policy, selected);
      expect([...first.entries(sourceKey(policy)).keys()].sort()).toEqual(["1.0.0", "1.1.0"]);
    } finally { second.close(); first.close(); }
  });

  it("refuses changed release bytes, conflicting manual imports and corrupt cached bytes", async () => {
    await configure();
    const previous = await publish("1.0.0");
    await start();
    const replacement = await publish("1.0.0", "@company/elsewhere");
    releases.pop();
    previous.asset.digest = replacement.asset.digest;
    expect((await (await start()).inject("/@company%2ftool")).statusCode).toBe(404);
    expect(warnings.join(" ")).toContain("Published bytes changed");
    const other = await publish("1.0.0");
    const modified = Buffer.concat([other.bytes, Buffer.from([0])]);
    await writeFile(other.file, modified);
    await expect(runImport([other.file], gate)).rejects.toThrow("Conflicting bytes");
    previous.asset.digest = sha256(previous.bytes);
    releases.pop();
    expect(Object.keys(await versions(await start()))).toEqual(["1.0.0"]);
    expect((await runImport([previous.file], gate)).created).toBe(true);
    const db = new DatabaseSync(releaseCacheFile(await resolveStartCommandOptions([], gate)));
    try { db.prepare("UPDATE archives SET bytes=?").run(Buffer.from("bad")); } finally { db.close(); }
    online = false;
    await expect(start()).rejects.toThrow("Cached SHA-256 mismatch");
  });

  it("preserves the previous cache if a retained historical version fails verification", async () => {
    await configure({ ...rule, keepLatest: 2 });
    await publish("1.0.0");
    await start();
    const middle = await publish("1.1.0");
    await start();
    await publish("1.2.0");
    const db = new DatabaseSync(releaseCacheFile(await resolveStartCommandOptions([], gate)));
    try {
      const update = db.prepare("UPDATE archives SET bytes = ? WHERE version = '1.1.0'");
      update.run(Buffer.from("damaged storage"));
      await expect(start()).rejects.toThrow("Cached SHA-256 mismatch");
      expect(db.prepare("SELECT version FROM archives WHERE bytes IS NOT NULL ORDER BY version").all().map(row => row.version))
        .toEqual(["1.0.0", "1.1.0"]);
      update.run(middle.bytes);
      expect(Object.keys(await versions(await start())).sort()).toEqual(["1.1.0", "1.2.0"]);
    } finally { db.close(); }
  });

  it("checks the advertised size of a cached pin before publishing other downloads", async () => {
    await configure();
    await publish("1.0.0");
    const pin = await publish("0.4.2");
    await start();
    await publish("1.1.0");
    pin.asset.size++;
    expect(Object.keys(await versions(await start())).sort()).toEqual(["0.4.2", "1.0.0"]);
    expect(warnings.join(" ")).toMatch(/size/i);
    pin.asset.size--;
    expect(Object.keys(await versions(await start())).sort()).toEqual(["0.4.2", "1.0.0", "1.1.0"]);
  });

  it("checks loose archives against a pruned release's recorded digest even offline", async () => {
    const settings = { ...rule, keepLatest: 1 };
    await configure(settings);
    const first = await publish("1.0.0");
    await start();
    await publish("1.1.0");
    expect(Object.keys(await versions(await start()))).toEqual(["1.1.0"]);
    await writeFile(path.join(gate, "miopa.config.json"), JSON.stringify({
      githubReleases: { [name]: settings }, localDir: path.dirname(first.file)
    }));
    online = false;
    await writeFile(first.file, Buffer.concat([first.bytes, Buffer.alloc(1)]));
    await expect(start()).rejects.toThrow("Conflicting bytes");
    await writeFile(first.file, first.bytes);
    expect(Object.keys(await versions(await start())).sort()).toEqual(["1.0.0", "1.1.0"]);
  });

  it("reports the reserved route in doctor without a sync and rejects conflicting registry policy before discovery", async () => {
    await configure();
    await writeFile(path.join(gate, "package.json"), '{"name":"consumer","private":true}');
    await writeFile(path.join(gate, ".npmrc"), "registry=http://127.0.0.1:4873/\n");
    const report = await runDoctor([name, "--manager", "npm"], gate);
    expect(report.exitCode).toBe(0);
    expect(report.lines.join("\n")).toContain("GitHub Releases: company/distributions");
    await writeFile(path.join(gate, ".npmrc"), "@company:registry=https://internal.invalid/\n");
    await expect(start()).rejects.toThrow("conflicts with");
    expect(calls).toEqual([]);
  });

  it("installs by name and exact version with real npm, separate empty caches and no lockfile", async () => {
    await configure();
    await publish("1.2.3");
    const app = await start("enforce");
    const base = await app.listen({ host: "127.0.0.1", port: 0 });
    const count = calls.length;
    const npm = process.platform === "win32" ? process.execPath : "npm";
    const prefix = process.platform === "win32"
      ? [process.env.npm_execpath || path.resolve(path.dirname(process.execPath), "node_modules/npm/bin/npm-cli.js")] : [];
    for (const spec of [name, name + "@1.2.3", name + "@9.0.0"]) {
      const project = await mkdtemp(path.join(root, "consumer-"));
      await writeFile(path.join(project, "package.json"), '{"name":"consumer","private":true}');
      const cmd = promisify(execFile)(npm, [...prefix, "install", spec, "--registry", base, "--cache", path.join(project, "cache"),
        "--userconfig", path.join(project, "user.npmrc"), "--globalconfig", path.join(project, "global.npmrc"),
        "--package-lock=false", "--no-update-notifier", "--no-audit", "--no-fund", "--ignore-scripts", "--fetch-retries=0"], { cwd: project });
      if (spec.endsWith("@9.0.0")) await expect(cmd).rejects.toThrow(/ETARGET/);
      else {
        await cmd;
        const manifest = JSON.parse(await readFile(path.join(project, "node_modules", name, "package.json"), "utf8"));
        expect(manifest.version).toBe("1.2.3");
      }
      await expect(readFile(path.join(project, "package-lock.json"))).rejects.toMatchObject({ code: "ENOENT" });
    }
    expect(calls).toHaveLength(count);
  }, 60_000);
});

describe("GitHub release settings", () => {
  it("uses a case-sensitive filename glob independently of the host filesystem", () => {
    const p = releasePolicies({ [name]: { ...rule, assetPattern: "tool-[A-Z]*.tgz" } }).get(name)!;
    const asset = { id: 3, name: "tool-CLI.tgz", state: "uploaded", size: 1, digest: sha256(Buffer.from("x")) };
    expect(selectAsset(p, "1.0.0", [asset, { ...asset, id: 4, name: "Tool-CLI.tgz" },
      { ...asset, id: 5, name: "tool-cli.tgz" }])).toEqual(asset);
  });
  it.each([
    { repository: "../repo" }, { repository: "owner/.." }, { assetPattern: "../*.tgz" },
    { versionRange: "late" }, { versionRange: " " }, { keepLatest: 0 }, { keepLatest: 1.5 },
    { keepVersions: ["bad range"] }, { keepVersions: "1.x" }, { unknown: true }
  ])("rejects invalid settings %j", invalid => {
    expect(() => releasePolicies({ [name]: { ...rule, ...invalid } })).toThrow();
  });
  it("validates exact names and optional defaults", () => {
    expect(() => releasePolicies([])).toThrow();
    expect(() => releasePolicies({ "@company/*": rule })).toThrow();
    expect(() => releasePolicies({ [name]: rule, "@Company/Tool": rule })).toThrow();
    expect(releasePolicies({ [name]: { ...rule, keepLatest: undefined, keepVersions: undefined } }).get(name))
      .toMatchObject({ keepLatest: 3, keepVersions: [] });
  });
  it("rejects absent or ambiguous releases and assets before downloading", () => {
    const p = releasePolicies({ [name]: rule }).get(name)!;
    expect(() => selectReleases(p, [])).toThrow(/No published/);
    expect(() => selectReleases(p, [1, 2].map(id => ({ id, version: "1.0.0" })))).toThrow(/Multiple/);
    const a = { id: 1, name: "tools-one.tgz", size: 1, digest: sha256(Buffer.from("a")), state: "uploaded" };
    expect(() => selectAsset(p, "1.0.0", [])).toThrow(/exactly one/);
    expect(() => selectAsset(p, "1.0.0", [a, a])).toThrow(/exactly one/);
    expect(() => selectAsset(p, "1.0.0", [{ ...a, digest: null }])).toThrow(/SHA-256/);
  });
});
