import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { create } from "tar";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { GitHubCheck } from "../src/check-github";
import { resolveStartCommandOptions } from "../src/config";
import { releasePolicies } from "../src/github-release-policy";
import { GitHubReleases } from "../src/github-releases";
import { matchesLockIntegrity } from "../src/lock-integrity";
import { ReleaseCache, releaseCacheFile, sha256, sourceKey } from "../src/release-cache";
import type { StartCommandOptions } from "../src/types";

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

function listing(tags = [tag], assets = [asset()]) {
  request.mockImplementation(async url => {
    const pathname = new URL(String(url)).pathname;
    if (pathname === "/repos/acme/dist/releases") return Response.json(tags);
    if (pathname === "/repos/acme/dist/releases/1/assets") return Response.json(assets);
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
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  await rm(root, { recursive: true, force: true });
  for (const [, init] of request.mock.calls) {
    expect(new Headers(init?.headers).get("accept")).toBe("application/vnd.github+json");
  }
});

describe("GitHub preflight", () => {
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
    expect((await online.inspect(startup, version)).status).toBe("MISSING");
    expect((await online.inspect({ ...startup, versionRange: "2.x", keepVersions: ["1.x"] }, version)).status).toBe("REMOTE");
    const cache = await seed();
    expect((await online.inspect(startup, version)).status).toBe("PASS");
    expect((await online.inspect({ ...startup, keepLatest: 1 }, version)).status).toBe("MISSING");
    cache.prepare("INSERT INTO archives VALUES (?, ?, ?, ?)").run(key, "1.1.0", sha256(bytes), bytes);
    expect((await offline.inspect({ ...policy, keepLatest: 1 }, version)).status).toBe("MISSING");
    expect((await online.inspect({ ...policy, keepLatest: 1 }, version)).status).toBe("REMOTE");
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
    expect((await online.inspect(policy, version)).status).toBe("MISSING");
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
    expect((await online.inspect(policy, version)).status).toBe("BLOCK");
  });

  it.each([[401, "BLOCK"], [404, "BLOCK"], [429, "ERROR"], [503, "ERROR"]])("classifies GitHub HTTP %s without secrets",
    async (code, status) => {
      await seed();
      request.mockImplementation(async () => new Response(token, { status: Number(code) }));
      const result = await online.inspect(policy, version);
      expect(result.status).toBe(status);
      expect(result.reason).not.toContain(token);
    });

  it("does not replace or silently bypass unreadable cache state", async () => {
    await mkdir(releaseCacheFile(options), { recursive: true });
    expect((await online.inspectLocalHistory(policy, version, bytes))?.status).toBe("ERROR");
    expect((await online.inspect(policy, version)).status).toBe("ERROR");
    expect(request).not.toHaveBeenCalled();
  });
});

it("accepts supported SRI algorithms and alternatives, excluding unknown digests", () => {
  for (const algorithm of ["sha1", "sha256", "sha384", "sha512"]) {
    expect(matchesLockIntegrity(bytes, algorithm + "-wrong " + sri(algorithm) + "?foo")).toBe(true);
  }
  expect(matchesLockIntegrity(bytes, "md5-wrong")).toBe(false);
});
