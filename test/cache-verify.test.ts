import { writeFileSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { create } from "tar";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { cacheUsage, runCache } from "../src/cache-command";
import { resolveStartCommandOptions } from "../src/config";
import { GitHubReleases } from "../src/github-releases";
import { inspectArchive } from "../src/local-packages";
import { releasePolicies } from "../src/github-release-policy";
import { ReleaseAccess } from "../src/release-access";
import * as attestations from "../src/release-attestation";
import { ReleaseCache, releaseCacheFile, sha256, sourceKey } from "../src/release-cache";
import { policyDigest, policyFile } from "../src/policy-store";
import { encodeMetadata } from "../src/release-metadata";

const name = "@team/tool", version = "1.0.0";
const rule = { repository: "team/dist", assetPattern: "tool-*.tgz", versionRange: "1.x", onDemand: true };
const key = sourceKey({ name, ...rule });
const token = "private-token";
const request = vi.fn<typeof fetch>();
const tag = { id: 1, tag_name: "v" + version, draft: false, prerelease: false };
const broken = Buffer.from("corrupt");
let cwd: string, file: string, db: DatabaseSync;
let body: Buffer, meta: Buffer;

function asset(id: number, bytes: Buffer, suffix = "") {
  return { id, state: "uploaded", name: "tool-1.0.0.tgz" + suffix, size: bytes.length, digest: sha256(bytes) };
}

const commit = "c5".repeat(20);
function github(archive = body, json: Buffer | null = meta, onDownload?: () => void, immutable = false) {
  request.mockImplementation(async input => {
    const url = new URL(String(input));
    expect(url.host).toBe("api.github.com");
    const root = "/repos/team/dist/releases";
    if (url.pathname === root) return Response.json([{ ...tag, immutable }]);
    if (immutable && url.pathname === "/repos/team/dist/commits/tags/" + tag.tag_name) return new Response(commit);
    if (url.pathname === root + "/1/assets") {
      return Response.json([asset(10, archive), ...(json ? [asset(11, json, ".metadata.json")] : [])]);
    }
    if (url.pathname === root + "/assets/10") {
      onDownload?.();
      return new Response(new Uint8Array(archive));
    }
    if (url.pathname === root + "/assets/11" && json) return new Response(new Uint8Array(json));
    throw new Error("Unexpected URL");
  });
}

async function fixture(manifest: object) {
  await writeFile(path.join(cwd, "package/package.json"), JSON.stringify(manifest));
  const file = path.join(cwd, "tool.tgz");
  await create({ cwd, file, gzip: true }, ["package/package.json"]);
  return readFile(file);
}

function row() {
  return db.prepare(`SELECT a.digest, a.bytes, m.bytes AS metadata, m.derived, c.checked, c.expires, c.suspended
    FROM archives a LEFT JOIN metadata m USING(source,version) LEFT JOIN release_checks c USING(source,version)
    WHERE source=? AND version=?`).get(key, version)!;
}

async function inspect(...args: string[]) {
  const result = await runCache([...args, "--json"], cwd);
  expect(result.lines).toHaveLength(1);
  expect(result.lines[0]).not.toMatch(/private-token|miopa-cache-test-|sha256:|releases.sqlite/);
  const report = JSON.parse(result.lines[0]);
  expect(report.exitCode).toBe(result.exitCode);
  return report;
}

beforeEach(async () => {
  cwd = await mkdtemp(path.join(os.tmpdir(), "miopa-cache-test-"));
  for (const k of Object.keys(process.env)) if (k.startsWith("MIOPA_")) vi.stubEnv(k, undefined);
  vi.stubEnv("MIOPA_RELEASE_CACHE_DIR", path.join(cwd, "cache"));
  vi.stubEnv("MIOPA_POLICY_CACHE_DIR", path.join(cwd, "policy"));
  vi.stubEnv("GH_TOKEN", token);
  vi.stubGlobal("fetch", request.mockReset());
  await writeFile(path.join(cwd, "miopa.config.json"), JSON.stringify({ githubReleases: { [name]: rule } }));
  await mkdir(path.join(cwd, "package"));
  body = await fixture({ name, version, dependencies: { a: "^1" } });
  meta = encodeMetadata(await inspectArchive("tool.tgz", body), asset(10, body), "published");
  const options = await resolveStartCommandOptions([], cwd);
  (await ReleaseCache.open(options)).close();
  file = releaseCacheFile(options);
  db = new DatabaseSync(file);
  const now = Date.now();
  db.prepare("INSERT INTO archives VALUES (?, ?, ?, ?)").run(key, version, sha256(body), body);
  db.prepare("INSERT INTO metadata VALUES (?, ?, ?, 0, ?, ?)").run(key, version, sha256(body), sha256(meta), meta);
  db.prepare("INSERT INTO release_checks VALUES (?, ?, ?, ?, 0, ?)").run(key, version, now, now + 3600000, new GitHubReleases(token).credential);
  github();
});

afterEach(async () => {
  if (db.isOpen) db.close();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  await rm(cwd, { recursive: true, force: true });
});

it("checks both files offline, tolerates evictions and excludes historical pins", async () => {
  expect(await inspect("verify")).toEqual({ database: "OK", archives: 1, metadata: 1, findings: [], exitCode: 0 });
  expect((await runCache(["verify"], cwd)).lines.join(" ")).toContain("No integrity issues");
  db.exec("UPDATE archives SET bytes=NULL");
  expect(await inspect("verify")).toMatchObject({ archives: 0, metadata: 1, exitCode: 0 });
  db.exec("DELETE FROM metadata");
  expect(await inspect("verify")).toMatchObject({ archives: 0, metadata: 0, exitCode: 0 });
  expect(await inspect("repair", "--apply")).toMatchObject({ restored: 0, exitCode: 0 });
  expect(request).not.toHaveBeenCalled();
});

it("accepts a UTF-8 BOM consistently with the release metadata decoder", async () => {
  const bytes = Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), meta]);
  db.prepare("UPDATE metadata SET bytes=?, digest=?").run(bytes, sha256(bytes));
  expect(await inspect("verify")).toMatchObject({ exitCode: 0 });
});

it("detects damaged bytes, verifies a preview without downloads and restores only pinned content", async () => {
  const before = row();
  db.prepare("UPDATE archives SET bytes=?").run(broken);
  const bad = row();
  expect(await inspect("verify")).toMatchObject({ findings: [{ issues: ["ARCHIVE_HASH"] }], exitCode: 1 });
  expect(request).not.toHaveBeenCalled();
  expect(await inspect("repair")).toMatchObject({ entries: [{ action: "RESTORE" }], restored: 0, exitCode: 1 });
  expect((await runCache(["repair"], cwd)).lines.join(" ")).toContain("Preview only");
  expect(request.mock.calls.every(([, init]) => new Headers(init?.headers).get("accept") === "application/vnd.github+json")).toBe(true);
  expect(row()).toEqual(bad);
  expect(await inspect("repair", "--apply")).toMatchObject({ entries: [{ action: "RESTORED" }], restored: 1, exitCode: 0 });
  expect(row()).toEqual(before);
  expect(await inspect("verify")).toMatchObject({ exitCode: 0 });
});

it("repairs only a matching attested pair without issuing or extending an offline grant", async () => {
  const settings = { [name]: { ...rule, requireAttestation: true } };
  await writeFile(path.join(cwd, "miopa.config.json"), JSON.stringify({ githubReleases: settings }));
  const strict = releasePolicies(settings).get(name)!;
  const archive = asset(10, body);
  const metadata = asset(11, meta, ".metadata.json");
  const checked = Date.now() - 1000;
  new ReleaseAccess(db).confirm(strict, key, version, checked, 0, new GitHubReleases(token).credential,
    { repository: strict.repository, releaseId: tag.id, tag: tag.tag_name, commit, archive, metadata });
  const original = row();
  const proof = () => db.prepare("SELECT * FROM release_attestations").get();
  const saved = proof();
  db.prepare("UPDATE metadata SET bytes=?").run(broken);
  const damaged = row();
  const verify = vi.spyOn(attestations, "verifyReleaseStatement");
  const downloads = () => request.mock.calls.map(([url]) => new URL(String(url)).pathname)
    .filter(url => url.includes("/assets/")).map(url => url.split("/").pop());
  try {
    github(body, null, undefined, true);
    expect(await inspect("repair", "--apply")).toMatchObject({ exitCode: 1, entries: [{ action: "SKIP", reason: "CONFLICT" }] });
    expect(verify).not.toHaveBeenCalled();
    expect(downloads()).toEqual([]);
    expect(row()).toEqual(damaged);
    github(body, meta, undefined, true);
    const statement = { repository: strict.repository, tag: tag.tag_name, commit, id: String(tag.id),
      files: new Map([archive, metadata].map(item => [item.name, item.digest])) };
    verify.mockResolvedValueOnce({ ...statement, commit: "02".repeat(20) }).mockResolvedValue(statement);
    expect(await inspect("repair", "--apply")).toMatchObject({ exitCode: 1, restored: 0 });
    expect(row()).toEqual(damaged);
    expect(downloads()).toEqual([]);
    expect(await inspect("repair")).toMatchObject({ exitCode: 1, entries: [{ action: "RESTORE" }] });
    expect(downloads()).toEqual(["11"]);
    expect(row()).toEqual(damaged);
    request.mockClear();
    expect(await inspect("repair", "--apply")).toMatchObject({ exitCode: 0, restored: 1 });
    expect(downloads()).toEqual(["11", "10"]);
    expect(row()).toEqual(original);
    expect(proof()).toEqual(saved);
  } finally { verify.mockRestore(); }
});

it("repairs an evicted version's metadata from a legacy release without repopulating its body", async () => {
  db.exec("UPDATE archives SET bytes=NULL");
  db.prepare("UPDATE metadata SET bytes=?").run(broken);
  github(body, null);
  expect(await inspect("verify")).toMatchObject({ findings: [{ issues: ["INVALID_METADATA"] }] });
  const applied = await runCache(["repair", "--apply"], cwd);
  expect(applied.lines.join(" ")).toContain("RESTORED");
  expect(row()).toMatchObject({ bytes: null, derived: 1, metadata: new Uint8Array(meta) });
  expect(await inspect("verify")).toMatchObject({ exitCode: 0 });
});

it("requires agreement with the actual manifest even when a metadata checksum matches", async () => {
  const wrong = Buffer.from(meta.toString().replace("^1", "^2"));
  db.prepare("UPDATE metadata SET bytes=?, digest=?").run(wrong, sha256(wrong));
  expect(await inspect("verify")).toMatchObject({ findings: [{ issues: ["METADATA_CONFLICT"] }] });
  github(body, wrong);
  const bad = row();
  expect(await inspect("repair", "--apply")).toMatchObject({ exitCode: 1, entries: [{ reason: "REJECTED" }] });
  expect(row()).toEqual(bad);
  github();
  expect(await inspect("repair", "--apply")).toMatchObject({ exitCode: 0, restored: 1 });
});

it("restores the archive without introducing a metadata record for a startup-only source", async () => {
  db.exec("DELETE FROM metadata");
  db.prepare("UPDATE archives SET bytes=?").run(broken);
  await writeFile(path.join(cwd, "miopa.config.json"), JSON.stringify({ githubReleases: { [name]: { ...rule, onDemand: false } } }));
  github(body, null);
  expect(await inspect("repair", "--apply")).toMatchObject({ exitCode: 0, restored: 1 });
  expect(row()).toMatchObject({ bytes: new Uint8Array(body), metadata: null });
});

it("rejects two stable tags for the same damaged version before any download", async () => {
  db.prepare("UPDATE archives SET bytes=?").run(broken);
  request.mockResolvedValueOnce(Response.json([tag, { ...tag, id: 2, tag_name: version }]));
  const before = row();
  expect(await inspect("repair", "--apply")).toMatchObject({ exitCode: 1, entries: [{ reason: "CONFLICT" }] });
  expect(request).toHaveBeenCalledTimes(1);
  expect(row()).toEqual(before);
});

it("detects bad metadata-only descriptors without treating the body as missing", async () => {
  db.exec("UPDATE archives SET bytes=NULL");
  for (const change of [{ size: -1 }, { name: "other.tgz" }, { name: "tool-path/x.tgz" }]) {
    const payload = JSON.parse(meta.toString());
    Object.assign(payload.archive, change);
    const bytes = Buffer.from(JSON.stringify(payload));
    db.prepare("UPDATE metadata SET bytes=?,digest=?").run(bytes, sha256(bytes));
    expect(await inspect("verify")).toMatchObject({ exitCode: 1, findings: [{ issues: ["INVALID_METADATA"] }] });
  }
  expect(request).not.toHaveBeenCalled();
});

it("rejects unrecognized SQLite triggers and leaves the files intact", async () => {
  db.exec("CREATE TRIGGER unexpected AFTER UPDATE ON archives BEGIN SELECT 1; END");
  const before = row();
  expect(await inspect("verify")).toMatchObject({ exitCode: 2 });
  expect(await inspect("repair", "--apply")).toMatchObject({ exitCode: 2 });
  expect(row()).toEqual(before);
  expect(request).not.toHaveBeenCalled();
});

it("accepts an empty workstation without opening a new database or contacting GitHub", async () => {
  const fresh = await mkdtemp(path.join(cwd, "fresh-"));
  vi.stubEnv("MIOPA_RELEASE_CACHE_DIR", fresh);
  expect(await inspect("verify")).toMatchObject({ database: "EMPTY", archives: 0, exitCode: 0 });
  expect(await inspect("repair", "--apply")).toMatchObject({ exitCode: 0, restored: 0 });
  expect(request).not.toHaveBeenCalled();
});

it("refuses changed digests, unknown history and restricted or deconfigured sources", async () => {
  db.prepare("UPDATE archives SET bytes=?").run(broken);
  let before = row();
  github(await fixture({ name, version, changed: true }));
  expect(await inspect("repair", "--apply")).toMatchObject({ exitCode: 1, entries: [{ reason: "CONFLICT" }] });
  expect(row()).toEqual(before);
  request.mockClear();
  db.exec("UPDATE release_checks SET suspended=1");
  expect(await inspect("repair", "--apply")).toMatchObject({ exitCode: 1, entries: [{ reason: "RESTRICTED" }] });
  db.exec("UPDATE release_checks SET suspended=0; UPDATE archives SET digest='bad'");
  before = row();
  expect(await inspect("repair", "--apply")).toMatchObject({ exitCode: 1, entries: [{ reason: "UNTRUSTED", issues: ["INVALID_PIN"] }] });
  await writeFile(path.join(cwd, "miopa.config.json"), "{}");
  expect(await inspect("repair", "--apply")).toMatchObject({ exitCode: 1, entries: [{ reason: "NOT_ELIGIBLE" }] });
  expect(request).not.toHaveBeenCalled();
  expect(row()).toEqual(before);
});

it("reports a different package identity even if the digest matches", async () => {
  const changed = await fixture({ name: "other", version });
  db.prepare("UPDATE archives SET bytes=?,digest=?").run(changed, sha256(changed));
  expect(await inspect("verify")).toMatchObject({ exitCode: 1, findings: [{ issues: ["INVALID_ARCHIVE", "INVALID_METADATA"] }] });
  expect(await inspect("repair", "--apply")).toMatchObject({ exitCode: 1, restored: 0 });
  expect(request).not.toHaveBeenCalled();
});

it("checks for newly suspended releases before fetching even the release list", async () => {
  const sharedPolicy = { repository: "team/policies" };
  await writeFile(path.join(cwd, "miopa.config.json"), JSON.stringify({ sharedPolicy }));
  const policyPath = policyFile(await resolveStartCommandOptions([], cwd));
  await mkdir(path.dirname(policyPath), { recursive: true });
  const cache = new DatabaseSync(policyPath);
  const saved = { schemaVersion: 1, revision: 1, githubReleases: { [name]: rule } };
  const json = JSON.stringify(saved);
  try {
    cache.exec("CREATE TABLE policy(id INTEGER PRIMARY KEY, revision INTEGER, digest TEXT, body TEXT, checked INTEGER)");
    cache.prepare("INSERT INTO policy VALUES(1, 1, ?, ?, ?)").run(policyDigest(json), json, Date.now());
  } finally { cache.close(); }
  db.prepare("UPDATE archives SET bytes=?").run(broken);
  const before = row();
  request.mockResolvedValueOnce(Response.json({ ...saved, revision: 2,
    suspendedVersions: { [name]: { [version]: { reason: "private-token" } } } }));
  expect(await inspect("repair", "--apply")).toMatchObject({ exitCode: 2, error: expect.any(String) });
  expect(request).toHaveBeenCalledTimes(1);
  expect(String(request.mock.calls[0][0])).toContain("/repos/team/policies/contents/");
  expect(row()).toEqual(before);
});

it("rechecks manual registrations before committing a downloaded replacement", async () => {
  const localDir = path.join(cwd, "local");
  await mkdir(localDir);
  await writeFile(path.join(cwd, "miopa.config.json"), JSON.stringify({ githubReleases: { [name]: rule }, localDir }));
  const conflict = await fixture({ name, version, dependencies: { a: "^2" } });
  db.prepare("UPDATE archives SET bytes=?").run(broken);
  const before = row();
  github(body, meta, () => writeFileSync(path.join(localDir, "local.tgz"), conflict));
  expect(await inspect("repair", "--apply")).toMatchObject({ exitCode: 2, error: expect.any(String) });
  expect(await readFile(path.join(localDir, "local.tgz"))).toEqual(conflict);
  expect(row()).toEqual(before);
});

it("aborts when a second connection revokes the version while downloading", async () => {
  db.prepare("UPDATE archives SET bytes=?").run(broken);
  github(body, meta, () => db.exec("UPDATE release_checks SET suspended=1"));
  expect(await inspect("repair", "--apply")).toMatchObject({ exitCode: 2 });
  expect(row()).toMatchObject({ bytes: new Uint8Array(broken), suspended: 1 });
});

it("does not restore after permission failure, a missing tag or an interrupted download", async () => {
  db.prepare("UPDATE archives SET bytes=?").run(broken);
  const before = row();
  request.mockResolvedValueOnce(Response.json([]));
  expect(await inspect("repair", "--apply")).toMatchObject({ exitCode: 1, restored: 0, entries: [{ reason: "MISSING" }] });
  request.mockResolvedValueOnce(new Response(token, { status: 401 }));
  expect(await inspect("repair", "--apply")).toMatchObject({ exitCode: 2, restored: 0 });
  github(body, meta, () => { throw new Error(token); });
  const result = await runCache(["repair", "--apply"], cwd);
  expect(result.exitCode).toBe(2);
  expect(result.lines.join(" ")).toContain("Incomplete GitHub check");
  expect(row()).toEqual(before);
});

it.each([404, 410])("holds all repairs when the second listed archive returns HTTP %i", async status => {
  const newer = "1.1.0";
  const newerBody = await fixture({ name, version: newer });
  const newerAsset = { ...asset(20, newerBody), name: "tool-" + newer + ".tgz" };
  db.prepare("UPDATE archives SET bytes=?").run(broken);
  db.prepare("INSERT INTO archives VALUES (?, ?, ?, ?)").run(key, newer, newerAsset.digest, broken);
  db.prepare(`INSERT INTO release_checks SELECT source, ?, checked, expires, suspended, credential
    FROM release_checks WHERE source=? AND version=?`).run(newer, key, version);

  const existing = request.getMockImplementation()!;
  request.mockImplementation(async (input, init) => {
    const url = new URL(String(input));
    const root = "/repos/team/dist/releases";
    if (url.pathname === root) {
      // A successful access probe confirms the disappearance of one asset.
      if (url.searchParams.get("per_page") === "1") return Response.json([tag]);
      return Response.json([tag, { ...tag, id: 2, tag_name: "v" + newer }]);
    }
    if (url.pathname === root + "/2/assets") return Response.json([newerAsset]);
    if (url.pathname === root + "/assets/20") return new Response(new Uint8Array(newerBody));
    if (url.pathname === root + "/assets/10") return new Response(null, { status });
    return existing(input, init);
  });
  const snapshot = () => db.prepare("SELECT * FROM archives ORDER BY version").all();
  const before = snapshot();
  expect(await inspect("repair", "--apply")).toMatchObject({
    exitCode: 2, restored: 0, entries: [
      { version: newer, action: "RESTORE", reason: "PIN_MATCH" },
      { version, action: "SKIP", reason: "MISSING" }
    ]
  });
  expect(snapshot()).toEqual(before);
});

it.each([
  "DROP TABLE metadata_mismatches",
  "ALTER TABLE metadata_mismatches RENAME COLUMN digest TO lost",
  "DROP TABLE missing_archives"
])("rejects incomplete history before diagnosing or repairing valid metadata (%s)", async sql => {
  db.exec("UPDATE archives SET bytes=NULL; UPDATE metadata SET derived=1");
  github(body, null);
  db.exec(sql);
  const before = row();
  for (const args of [["verify"], ["repair"], ["repair", "--apply"]]) {
    expect(await inspect(...args)).toMatchObject({ exitCode: 2, error: expect.any(String) });
  }
  expect(request).not.toHaveBeenCalled();
  expect(row()).toEqual(before);
});

it("treats an unreadable SQLite integer as an inspection failure", async () => {
  // The database accepts a 64-bit integer that node:sqlite cannot return as a safe number.
  db.exec("UPDATE metadata SET derived=9223372036854775807");
  for (const args of [["verify"], ["repair", "--apply"]]) {
    expect(await inspect(...args)).toMatchObject({ exitCode: 2, error: expect.any(String) });
  }
  expect(request).not.toHaveBeenCalled();
  expect(db.prepare("SELECT CAST(derived AS TEXT) AS value FROM metadata").get()?.value).toBe("9223372036854775807");
});

it("refuses to rebuild a missing archive pin from metadata alone", async () => {
  db.exec("DELETE FROM archives");
  expect(await inspect("verify")).toMatchObject({ exitCode: 1, findings: [{ issues: ["INVALID_PIN"] }] });
  expect(await inspect("repair", "--apply")).toMatchObject({ exitCode: 1, restored: 0, entries: [{ reason: "UNTRUSTED" }] });
  expect(request).not.toHaveBeenCalled();
  expect(db.prepare("SELECT 1 FROM archives").get()).toBeUndefined();
  expect(db.prepare("SELECT bytes FROM metadata").get()?.bytes).toEqual(new Uint8Array(meta));
});

it("flags a recorded metadata mismatch and refuses the same published pair", async () => {
  db.prepare("INSERT INTO metadata_mismatches VALUES (?, ?, ?, ?)").run(key, version, sha256(body), sha256(meta));
  const before = row();
  expect(await inspect("verify")).toMatchObject({ exitCode: 1, findings: [{ issues: ["INVALID_METADATA"] }] });
  expect(await inspect("repair", "--apply")).toMatchObject({ exitCode: 1, restored: 0, entries: [{ reason: "CONFLICT" }] });
  expect(row()).toEqual(before);
});

it("does not modify an invalid SQLite file or allow writes during verification", async () => {
  expect(await inspect("verify", "--apply")).toEqual({ exitCode: 2, error: cacheUsage });
  expect(await inspect("repair", "--projects", "unknown")).toEqual({ exitCode: 2, error: cacheUsage });
  db.close();
  await writeFile(file, broken);
  for (const args of [["verify"], ["repair", "--apply"]]) {
    expect(await inspect(...args)).toMatchObject({ exitCode: 2, error: expect.any(String) });
    expect(await readFile(file)).toEqual(broken);
  }
});
