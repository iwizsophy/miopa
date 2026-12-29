import { mkdir, mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { cacheUsage, runCache } from "../src/cache-command";
import { resolveStartCommandOptions } from "../src/config";
import { policyDigest, policyFile } from "../src/policy-store";
import { ReleaseCache, releaseCacheFile } from "../src/release-cache";

const rule = { repository: "team/widgets", assetPattern: "widget-*.tgz", versionRange: "1.x", keepVersions: ["0.9.0"] };
const current = JSON.stringify(["widget", rule.repository, rule.assetPattern]);
const former = JSON.stringify(["widget", "team/old", rule.assetPattern]);
let cwd: string;
let db: DatabaseSync | undefined;

beforeEach(async () => {
  cwd = await mkdtemp(path.join(os.tmpdir(), "miopa-cache-list-"));
  for (const key of Object.keys(process.env)) if (key.startsWith("MIOPA_")) vi.stubEnv(key, undefined);
  vi.stubEnv("MIOPA_RELEASE_CACHE_DIR", path.join(cwd, "releases"));
  vi.stubEnv("MIOPA_POLICY_CACHE_DIR", path.join(cwd, "policy"));
  vi.stubEnv("GH_TOKEN", "private-token");
  vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("Unexpected upstream request")));
});

afterEach(async () => {
  db?.close();
  db = undefined;
  const request = fetch;
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  await rm(cwd, { recursive: true, force: true });
  expect(request).not.toHaveBeenCalled();
});

async function openCache() {
  const options = await resolveStartCommandOptions([], cwd);
  (await ReleaseCache.open(options)).close();
  const file = releaseCacheFile(options);
  db = new DatabaseSync(file);
  return { cache: db, options, file };
}

async function listJson(args: string[] = []) {
  const result = await runCache(["list", ...args, "--json"], cwd);
  expect(result.lines).toHaveLength(1);
  expect(result.lines[0]).not.toMatch(/private-|miopa-cache-list-|releases\.sqlite/);
  const report = JSON.parse(result.lines[0]);
  expect(report.exitCode).toBe(result.exitCode);
  return report;
}

it("reports zero usage without creating a database on an empty workstation", async () => {
  expect(await listJson()).toMatchObject({
    sources: [], archiveBytes: 0, metadataBytes: 0, databaseBytes: 0, walBytes: 0, shmBytes: 0, diskBytes: 0, exitCode: 0
  });
  await expect(stat(path.join(cwd, "releases"))).rejects.toMatchObject({ code: "ENOENT" });
});

it("reports pre-attestation caches as restricted without creating the new table during inspection", async () => {
  const config = path.join(cwd, "miopa.config.json");
  const requireProof = (requireAttestation: boolean) => writeFile(config, JSON.stringify({
    githubReleases: { widget: { ...rule, requireAttestation } }
  }));
  await requireProof(false);
  const { cache } = await openCache();
  cache.exec("DROP TABLE release_attestations");
  const now = Date.now();
  cache.prepare("INSERT INTO archives VALUES (?, '1.0.0', 'private-pin', ?)").run(current, Buffer.alloc(12));
  cache.prepare("INSERT INTO release_checks VALUES (?, '1.0.0', ?, ?, 0, 'private-credential')").run(current, now, now + 3_600_000);
  const entry = async () => (await listJson()).sources[0].versions[0];
  expect(await entry()).toMatchObject({ archiveBytes: 12, restricted: false });
  await requireProof(true);
  expect(await entry()).toMatchObject({ archiveBytes: 12, restricted: true });
  expect(cache.prepare("SELECT 1 FROM sqlite_schema WHERE name='release_attestations'").get()).toBeUndefined();
});

it("separates payload and live SQLite file sizes, excludes pins and orders sources and versions", async () => {
  await writeFile(path.join(cwd, "miopa.config.json"), JSON.stringify({
    githubReleases: { widget: { ...rule, keepLatest: 1, offlineGraceHours: 2 } }
  }));
  const { cache, file } = await openCache();
  const add = cache.prepare("INSERT INTO archives VALUES (?, ?, 'private-pin', ?)");
  add.run(former, "1.0.0", Buffer.alloc(4));
  add.run(current, "0.9.0", Buffer.alloc(8));
  add.run(current, "1.2.0", Buffer.alloc(10));
  add.run(current, "1.10.0", Buffer.alloc(16));
  add.run(current, "1.11.0", null);
  add.run(current, "1.12.0", null);
  const meta = cache.prepare("INSERT INTO metadata VALUES (?, ?, 'private-pin', 0, 'private-digest', ?)");
  meta.run(current, "1.10.0", Buffer.alloc(6));
  meta.run(current, "1.11.0", Buffer.alloc(5));
  const checked = Date.parse("2025-05-01T12:00:00Z");
  const grant = cache.prepare("INSERT INTO release_checks VALUES (?, ?, ?, ?, ?, 'private-credential')");
  grant.run(current, "1.10.0", checked, checked + 72 * 3_600_000, 0);
  grant.run(current, "1.2.0", checked, checked + 3_600_000, 1);
  grant.run(current, "1.12.0", checked, checked + 3_600_000, 0);

  // Keep the writer open so the WAL and shared memory files remain observable.
  const databaseBytes = (await stat(file)).size;
  const walBytes = (await stat(file + "-wal")).size;
  const shmBytes = (await stat(file + "-shm")).size;
  expect(await listJson()).toMatchObject({
    exitCode: 0, archiveBytes: 38, metadataBytes: 11, databaseBytes, walBytes, shmBytes,
    diskBytes: databaseBytes + walBytes + shmBytes, packages: [{ name: "widget", totalBytes: 49 }],
    sources: [
      { name: "widget", repository: rule.repository, assetPattern: rule.assetPattern, active: true,
        archiveBytes: 34, metadataBytes: 11, totalBytes: 45, versions: [
          { version: "1.11.0", archiveBytes: null, metadataBytes: 5, retention: "METADATA_ONLY" },
          { version: "1.10.0", archiveBytes: 16, metadataBytes: 6, retention: "KEEP_LATEST", restricted: false,
            checkedAt: "2025-05-01T12:00:00.000Z", graceUntil: "2025-05-01T14:00:00.000Z" },
          { version: "1.2.0", retention: "OUTSIDE_RETENTION", restricted: true, graceUntil: "2025-05-01T13:00:00.000Z" },
          { version: "0.9.0", metadataBytes: null, retention: "KEEP_VERSIONS", checkedAt: null, graceUntil: null, restricted: true }
        ] },
      { repository: "team/old", active: false, totalBytes: 4, versions: [{ version: "1.0.0", retention: "INACTIVE_SOURCE" }] }
    ]
  });
  const text = await runCache(["list", "--server-dir", cwd, "--config", "miopa.config.json"], path.dirname(cwd));
  expect(text.exitCode).toBe(0);
  expect(text.lines).toContain("Archives: 38 bytes, metadata: 11 bytes");
  expect(text.lines).toContain("widget (team/old, widget-*.tgz) 4 bytes [inactive]");
  expect(text.lines.join("\n")).toContain("1.11.0  archive -  metadata 5  METADATA_ONLY  checked -  grace until - [restricted]");
  expect(text.lines.join("\n")).not.toMatch(/private-|1\.12\.0/);
  expect(cache.prepare("SELECT expires FROM release_checks WHERE version = '1.10.0'").get()?.expires)
    .toBe(checked + 72 * 3_600_000);
  expect(cache.prepare("SELECT count(*) AS n FROM archives").get()?.n).toBe(6);
});

it("reports a cached shared suspension across repositories without disclosing its reason or revoking rows", async () => {
  await writeFile(path.join(cwd, "miopa.config.json"), JSON.stringify({ sharedPolicy: { repository: "team/policies" } }));
  const { cache, options } = await openCache();
  const file = policyFile(options);
  await mkdir(path.dirname(file), { recursive: true });
  const policy = new DatabaseSync(file);
  const body = JSON.stringify({ schemaVersion: 1, revision: 1, githubReleases: { widget: rule },
    suspendedVersions: { widget: { "0.9.0": { reason: "private-reason" } } } });
  try {
    policy.exec("CREATE TABLE policy(id INTEGER PRIMARY KEY, revision INTEGER, digest TEXT, body TEXT, checked INTEGER)");
    policy.prepare("INSERT INTO policy VALUES(1, 1, ?, ?, ?)").run(policyDigest(body), body, Date.now());
  } finally { policy.close(); }
  const insert = cache.prepare("INSERT INTO archives VALUES (?, '0.9.0', 'private-pin', ?)");
  insert.run(current, Buffer.alloc(2));
  insert.run(former, Buffer.alloc(1));
  expect(await listJson()).toMatchObject({ exitCode: 0, sources: [
    { active: true, versions: [{ suspended: true, retention: "SUSPENDED" }] },
    { active: false, versions: [{ suspended: true, retention: "SUSPENDED" }] }
  ] });
  const result = await runCache(["verify", "--json"], cwd);
  const issues = JSON.parse(result.lines[0]);
  expect(issues.exitCode).toBe(1);
  expect(issues.findings).toHaveLength(2);
  expect(issues.findings.every((f: { issues: string[] }) => f.issues.includes("SUSPENDED"))).toBe(true);
  expect(cache.prepare("SELECT count(bytes) AS n FROM archives").get()?.n).toBe(2);
});

it("rejects unknown, duplicate and incomplete options and keeps bad paths out of errors", async () => {
  for (const args of [["--unknown"], ["--json"], ["--config= "], ["private-argument"]]) {
    expect(await listJson(args)).toEqual({ exitCode: 2, error: cacheUsage });
  }
  expect((await runCache([], cwd)).exitCode).toBe(2);
  expect(await listJson(["--config", "private-file"])).toMatchObject({ exitCode: 2, error: expect.any(String) });
});

it.each(["", "-wal", "-shm"])("refuses a directory at releases.sqlite%s", async suffix => {
  const options = await resolveStartCommandOptions([], cwd);
  if (suffix) (await ReleaseCache.open(options)).close();
  await mkdir(releaseCacheFile(options) + suffix, { recursive: true });
  expect(await listJson()).toMatchObject({ exitCode: 2, error: expect.any(String) });
});

it("rejects invalid stored identifiers and timestamps without exposing raw data", async () => {
  const { cache } = await openCache();
  const insert = cache.prepare("INSERT INTO archives VALUES (?, ?, 'private-pin', ?)");
  for (const [key, version] of [[current, "private-version"], ["[]", "1.0.0"],
    [JSON.stringify(["widget", "private-repo", "*.tgz"]), "1.0.0"]]) {
    insert.run(key, version, Buffer.of(1));
    expect(await listJson()).toMatchObject({ exitCode: 2, error: expect.any(String) });
    cache.exec("DELETE FROM archives");
  }
  insert.run(current, "1.0.0", Buffer.of(1));
  cache.prepare("INSERT INTO release_checks VALUES (?, '1.0.0', -1, 0, 0, 'private-credential')").run(current);
  expect(await listJson()).toMatchObject({ exitCode: 2, error: expect.any(String) });
});
