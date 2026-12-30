import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { create } from "tar";
import { afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";

import { cacheUsage, runCache } from "../src/cache-command";
import { resolveStartCommandOptions } from "../src/config";
import { GitHubReleases } from "../src/github-releases";
import { inspectArchive } from "../src/local-packages";
import { releasePolicies } from "../src/github-release-policy";
import { ReleaseAccess } from "../src/release-access";
import { ReleaseCache, releaseCacheFile, sha256, sourceKey } from "../src/release-cache";
import { policyDigest, policyFile } from "../src/policy-store";
import { encodeMetadata } from "../src/release-metadata";

const name = "@team/tool";
const rule = { repository: "team/dist", assetPattern: "tool-*.tgz", versionRange: "1.x", keepVersions: ["0.9.0"] };
const key = sourceKey({ name, ...rule });
const token = "private-token";
const request = vi.fn<typeof fetch>();
const args = ["prune", "--projects", "projects.json"];
const latest = "1.3.0", removable = "1.2.0", older = "1.1.0", pinned = "0.9.0";
const versions = [latest, removable, older, pinned];
const tags = versions.map((version, i) => ({ id: i + 1, tag_name: "v" + version, draft: false, prerelease: false }));
const bodies = new Map<string, Buffer>();
let cwd: string;
let db: DatabaseSync;
let onOlder: (() => Promise<Response | undefined>) | undefined;

function asset(version: string) {
  const body = bodies.get(version)!;
  return { id: 100 + versions.indexOf(version), name: "tool-" + version + ".tgz",
    size: body.length, digest: sha256(body), state: "uploaded" };
}

beforeAll(async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "miopa-prune-archives-"));
  try {
    await mkdir(path.join(dir, "package"));
    for (const version of versions) {
      await writeFile(path.join(dir, "package/package.json"), JSON.stringify({ name, version }));
      const file = path.join(dir, "tool.tgz");
      await create({ cwd: dir, gzip: true, file }, ["package/package.json"]);
      bodies.set(version, await readFile(file));
    }
  } finally { await rm(dir, { recursive: true, force: true }); }
});

async function configure(onDemand: boolean) {
  await writeFile(path.join(cwd, "miopa.config.json"), JSON.stringify({ githubReleases: { [name]: { ...rule, onDemand } } }));
}

async function lock(version?: string) {
  const packages = version ? { ["node_modules/" + name]: { version } } : {};
  await writeFile(path.join(cwd, "package-lock.json"), JSON.stringify({ lockfileVersion: 3, packages }));
}

beforeEach(async () => {
  cwd = await mkdtemp(path.join(os.tmpdir(), "miopa-cache-prune-"));
  for (const key of Object.keys(process.env)) if (key.startsWith("MIOPA_")) vi.stubEnv(key, undefined);
  vi.stubEnv("MIOPA_RELEASE_CACHE_DIR", path.join(cwd, "cache"));
  vi.stubEnv("MIOPA_POLICY_CACHE_DIR", path.join(cwd, "policy"));
  vi.stubEnv("GH_TOKEN", token);
  onOlder = undefined;
  vi.stubGlobal("fetch", request.mockReset().mockImplementation(async input => {
    const prefix = "/repos/team/dist/releases";
    const url = new URL(String(input));
    if (url.pathname === prefix) return Response.json(tags);
    const index = tags.findIndex(tag => url.pathname === prefix + "/" + tag.id + "/assets");
    if (index < 0) throw new Error("Unexpected request");
    const version = versions[index];
    const response = version === older && onOlder ? await onOlder() : undefined;
    return response ?? Response.json([asset(version)]);
  }));
  await configure(true);
  await writeFile(path.join(cwd, "projects.json"), JSON.stringify({ projects: [{ name: "Web", lockfile: "package-lock.json" }] }));
  await lock();
  const options = await resolveStartCommandOptions([], cwd);
  (await ReleaseCache.open(options)).close();
  db = new DatabaseSync(releaseCacheFile(options));
  const now = Date.now();
  const credential = new GitHubReleases(token).credential;
  for (const [version, bytes] of bodies) {
    db.prepare("INSERT INTO archives VALUES (?, ?, ?, ?)").run(key, version, sha256(bytes), bytes);
    db.prepare("INSERT INTO release_checks VALUES (?, ?, ?, ?, 0, ?)").run(key, version, now, now + 3_600_000, credential);
  }
  const archive = await inspectArchive("tool.tgz", bodies.get(removable)!);
  const metadata = encodeMetadata(archive, asset(removable), "derived");
  db.prepare("INSERT INTO metadata VALUES (?, ?, ?, 1, ?, ?)").run(key, removable, asset(removable).digest, sha256(metadata), metadata);
  db.prepare("INSERT INTO archives VALUES (?, '1.0.0', ?, NULL)").run(key, sha256(Buffer.of(1)));
});

afterEach(async () => {
  db.close();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  await rm(cwd, { recursive: true, force: true });
  for (const [input, init] of request.mock.calls) {
    expect(new URL(String(input)).origin).toBe("https://api.github.com");
    expect(new Headers(init?.headers).get("accept")).toBe(new URL(String(input)).pathname.includes("/contents/")
      ? "application/vnd.github.raw+json" : "application/vnd.github+json");
  }
});

function snapshot() {
  return {
    archives: db.prepare("SELECT version, digest, bytes FROM archives ORDER BY version").all(),
    metadata: db.prepare("SELECT * FROM metadata").all(),
    checks: db.prepare("SELECT * FROM release_checks ORDER BY version").all()
  };
}

async function prune(...flags: string[]) {
  const result = await runCache([...args, ...flags, "--json"], cwd);
  expect(result.lines).toHaveLength(1);
  expect(result.lines[0]).not.toMatch(/private-|miopa-cache-prune-|sha256:/);
  const report = JSON.parse(result.lines[0]);
  expect(report.exitCode).toBe(result.exitCode);
  return report;
}

it("previews by default, then removes only confirmed, unreferenced bodies while preserving pins, metadata and grants", async () => {
  await lock(older);
  const before = snapshot();
  const size = asset(removable).size;
  const protectedBytes = asset(latest).size + asset(older).size + asset(pinned).size;
  const plan = await prune();
  expect(plan).toMatchObject({ exitCode: 0, apply: false, keepLatest: 1, reclaimableBytes: size, removedBytes: 0, protectedBytes,
    entries: [
      { version: latest, decision: "KEEP", reason: "KEEP_LATEST", availability: "NOT_CHECKED" },
      { version: removable, decision: "REMOVE", reason: "UNREFERENCED", availability: "ON_DEMAND", projects: [] },
      { version: older, decision: "KEEP", reason: "LOCKED", projects: ["Web"] },
      { version: pinned, decision: "KEEP", reason: "KEEP_VERSIONS", availability: "NOT_CHECKED" }
    ] });
  const preview = (await runCache(args, cwd)).lines.join("\n");
  expect(preview).toContain("REMOVE @team/tool@" + removable);
  expect(preview).toContain("Preview only");
  expect(snapshot()).toEqual(before);

  expect(await prune("--apply")).toEqual({ ...plan, apply: true, removedBytes: size });
  expect(snapshot()).toEqual({ ...before,
    archives: before.archives.map(row => row.version === removable ? { ...row, bytes: null } : row) });
  expect(await prune("--apply")).toMatchObject({ exitCode: 0, reclaimableBytes: 0, removedBytes: 0 });
});

it("never counts legacy grants toward the verified minimum after requiring attestations", async () => {
  const settings = { [name]: { ...rule, onDemand: true, requireAttestation: true } };
  await writeFile(path.join(cwd, "miopa.config.json"), JSON.stringify({ githubReleases: settings }));
  const strict = releasePolicies(settings).get(name)!;
  async function confirm(version: string) {
    const archive = asset(version);
    const metadata = encodeMetadata(await inspectArchive("tool.tgz", bodies.get(version)!), archive, "published");
    db.prepare("INSERT OR REPLACE INTO metadata VALUES (?, ?, ?, 0, ?, ?)")
      .run(key, version, archive.digest, sha256(metadata), metadata);
    new ReleaseAccess(db).confirm(strict, key, version, Date.now(), 0, new GitHubReleases(token).credential, {
      repository: strict.repository, releaseId: versions.indexOf(version) + 1, tag: "v" + version, commit: "ab".repeat(20),
      archive, metadata: { name: archive.name + ".metadata.json", size: metadata.length, digest: sha256(metadata) }
    });
  }
  await confirm(removable);
  const before = snapshot();
  const list = JSON.parse((await runCache(["list", "--json"], cwd)).lines[0]);
  expect(list.sources[0].versions).toMatchObject([
    { version: latest, restricted: true }, { version: removable, restricted: false },
    { version: older, restricted: true }, { version: pinned, restricted: true }
  ]);
  const plan = await prune("--apply");
  expect(plan).toMatchObject({ exitCode: 0, removedBytes: 0 });
  expect(plan.entries[0]).toMatchObject({ version: latest, reason: "RESTRICTED" });
  expect(plan.entries[1]).toMatchObject({ version: removable, reason: "KEEP_LATEST" });
  expect(request).not.toHaveBeenCalled();
  expect(snapshot()).toEqual(before);

  // Once the newest grant is verified, an absent remote sidecar on the
  // previous release must still stop deletion of the local copy.
  await confirm(latest);
  const verified = snapshot();
  const changed = await prune("--apply");
  expect(changed).toMatchObject({ exitCode: 1, removedBytes: 0 });
  expect(changed.entries[1]).toMatchObject({ availability: "CONFLICT", decision: "KEEP" });
  expect(snapshot()).toEqual(verified);

  // An old process can replace a descriptor with a locally derived copy.
  db.prepare("UPDATE metadata SET derived=1 WHERE version=?").run(latest);
  db.prepare("UPDATE metadata SET digest=? WHERE version=?").run(sha256(Buffer.of(0)), removable);
  const altered = JSON.parse((await runCache(["list", "--json"], cwd)).lines[0]);
  expect(altered.sources[0].versions.every((entry: { restricted: boolean }) => entry.restricted)).toBe(true);
});

it("honors an explicit retained count and skips restricted versions without contacting GitHub", async () => {
  db.prepare("UPDATE release_checks SET suspended=1 WHERE version=?").run(older);
  const before = snapshot();
  expect(await prune("--keep-latest", "2", "--apply")).toMatchObject({ exitCode: 0, removedBytes: 0,
    entries: [expect.anything(), { version: removable, reason: "KEEP_LATEST" }, { version: older, reason: "RESTRICTED" }, expect.anything()] });
  expect(snapshot()).toEqual(before);
  expect(request).not.toHaveBeenCalled();
});

it("does not count a restricted latest release towards the usable minimum", async () => {
  db.prepare("UPDATE release_checks SET suspended=1 WHERE version=?").run(latest);
  expect(await prune("--apply")).toMatchObject({ exitCode: 0, removedBytes: asset(older).size, entries: [
    { reason: "RESTRICTED" }, { reason: "KEEP_LATEST" }, { decision: "REMOVE" }, { reason: "KEEP_VERSIONS" }
  ] });
});

it.each([401, 503])("cancels earlier candidates when a later asset listing returns HTTP %i", async status => {
  onOlder = async () => new Response("private-error", { status });
  const before = snapshot();
  expect(await prune("--apply")).toMatchObject({ exitCode: 2, reclaimableBytes: 0, removedBytes: 0,
    entries: [expect.anything(), { decision: "KEEP", reason: "PLAN_BLOCKED" }, { decision: "KEEP", availability: "UNKNOWN" }, expect.anything()] });
  expect(snapshot()).toEqual(before);
});

it.each(["digest", "size", "local"])("blocks the whole plan on a %s conflict", async kind => {
  if (kind === "local") db.prepare("UPDATE archives SET bytes=? WHERE version=?").run(Buffer.of(0), older);
  else onOlder = async () => Response.json([{ ...asset(older),
    ...(kind === "digest" ? { digest: sha256(Buffer.of(0)) } : { size: asset(older).size + 1 }) }]);
  const before = snapshot();
  expect(await prune("--apply")).toMatchObject({ exitCode: 1, reclaimableBytes: 0, removedBytes: 0,
    entries: [expect.anything(), { decision: "KEEP", reason: "PLAN_BLOCKED" },
      kind === "local" ? { reason: "INVALID_ARCHIVE" } : { availability: "CONFLICT" }, expect.anything()] });
  expect(snapshot()).toEqual(before);
});

it("retains a withdrawn version and a startup-only version even when their tags are listed", async () => {
  await configure(false);
  onOlder = async () => Response.json([]);
  const before = snapshot();
  expect(await prune("--apply")).toMatchObject({ exitCode: 0, removedBytes: 0, entries: [
    expect.anything(), { decision: "KEEP", availability: "NOT_SELECTED" }, { decision: "KEEP", availability: "MISSING" }, expect.anything()
  ] });
  expect(snapshot()).toEqual(before);
  request.mockRejectedValue(new TypeError("offline", { cause: { code: "ENETUNREACH" } }));
  expect(await prune("--apply")).toMatchObject({ exitCode: 2, removedBytes: 0 });
  expect(snapshot()).toEqual(before);
});

it("never contacts GitHub for a previous version outside the policy range", async () => {
  await writeFile(path.join(cwd, "miopa.config.json"), JSON.stringify({
    githubReleases: { [name]: { ...rule, versionRange: latest, onDemand: true } }
  }));
  const before = snapshot();
  const result = await runCache([...args, "--apply"], cwd);
  expect(result.exitCode).toBe(0);
  expect(result.lines.join(" ")).toContain("NOT_SELECTED");
  expect(snapshot()).toEqual(before);
  expect(request).not.toHaveBeenCalled();
});

it("keeps startup-only downloads even if they are the latest published release", async () => {
  await configure(false);
  request.mockResolvedValueOnce(Response.json(tags.slice(1)));
  const before = snapshot();
  expect(await prune("--apply")).toMatchObject({ exitCode: 0, removedBytes: 0, entries: [
    expect.anything(), { version: removable, decision: "KEEP", availability: "STARTUP" }, expect.anything(), expect.anything()
  ] });
  expect(snapshot()).toEqual(before);
});

it("honors a recorded metadata mismatch even when the advertised archive still matches", async () => {
  const archive = asset(older);
  const metadata = { ...archive, id: 999, name: archive.name + ".metadata.json", digest: sha256(Buffer.of(2)), size: 1 };
  db.prepare("INSERT INTO metadata_mismatches VALUES (?, ?, ?, ?)").run(key, older, archive.digest, metadata.digest);
  onOlder = async () => Response.json([archive, metadata]);
  const before = snapshot();
  expect(await prune("--apply")).toMatchObject({ exitCode: 1, removedBytes: 0, entries: [
    expect.anything(), { reason: "PLAN_BLOCKED" }, { version: older, availability: "CONFLICT" }, expect.anything()
  ] });
  expect(snapshot()).toEqual(before);
});

it("refuses to prune with an unreadable lock and reports the project label only", async () => {
  await writeFile(path.join(cwd, "package-lock.json"), "private-invalid-json");
  const before = snapshot();
  expect(await prune("--apply")).toMatchObject({ exitCode: 2, removedBytes: 0, unknownProjects: ["Web"] });
  expect((await runCache(args, cwd)).lines).toContain("Cannot verify project: Web");
  expect(snapshot()).toEqual(before);
  expect(request).not.toHaveBeenCalled();
});

it.each([latest, pinned])("does not count a damaged protected version %s as usable", async version => {
  db.prepare("UPDATE archives SET bytes=? WHERE version=?").run(Buffer.of(0), version);
  const before = snapshot();
  expect(await prune("--apply")).toMatchObject({ exitCode: 1, removedBytes: 0, reclaimableBytes: 0 });
  expect(snapshot()).toEqual(before);
});

it.each(["lock", "revision", "later revision", "clock rollback", "unchanged"])("checks the live shared policy before the final lock check (%s)", async change => {
  const now = Date.now();
  const clock = vi.spyOn(Date, "now").mockReturnValue(now);
  const sharedPolicy = { repository: "team/policies" };
  const body = JSON.stringify({ schemaVersion: 1, revision: 1, githubReleases: { [name]: { ...rule, onDemand: true } } });
  await writeFile(path.join(cwd, "miopa.config.json"), JSON.stringify({ sharedPolicy }));
  const file = policyFile(await resolveStartCommandOptions([], cwd));
  await mkdir(path.dirname(file), { recursive: true });
  const policy = new DatabaseSync(file);
  try {
    policy.exec("CREATE TABLE policy(id INTEGER PRIMARY KEY, revision INTEGER, digest TEXT, body TEXT, checked INTEGER)");
    policy.prepare("INSERT INTO policy VALUES(1, 1, ?, ?, ?)").run(policyDigest(body), body, Date.now());
  } finally { policy.close(); }
  const serve = request.getMockImplementation()!;
  let checks = 0;
  request.mockImplementation(async (url, init) => {
    if (!String(url).includes("/team/policies/contents/")) return serve(url, init);
    checks++;
    if (checks === 2 && change === "lock") await lock(removable);
    if (checks === 2 && change === "clock rollback") clock.mockReturnValue(now - 1);
    const changed = change === "revision" || (checks === 2 && change === "later revision");
    return new Response(changed ? body.replace('"revision":1', '"revision":2') : body);
  });
  const before = snapshot();
  const result = await prune("--apply");
  expect(checks).toBe(change === "revision" ? 1 : 2);
  if (change === "revision") expect(request).toHaveBeenCalledTimes(1);
  if (change === "unchanged") {
    expect(result).toMatchObject({ exitCode: 0, removedBytes: asset(removable).size + asset(older).size });
  } else {
    expect(result.exitCode).toBe(2);
    expect(snapshot()).toEqual(before);
  }
});

it.each(["lockfile", "configuration", "cache"])("aborts if the %s changes while inspecting GitHub", async change => {
  const before = snapshot();
  let changed = false;
  onOlder = async () => {
    if (change === "lockfile") await lock(removable);
    if (change === "configuration") await configure(false);
    if (change === "cache") db.prepare("UPDATE release_checks SET suspended=1 WHERE version=?").run(removable);
    changed = true;
    return undefined;
  };
  expect(await prune("--apply")).toMatchObject({ exitCode: 2, error: expect.any(String) });
  expect(changed).toBe(true);
  expect(snapshot().archives).toEqual(before.archives);
  if (change === "cache") expect(db.prepare("SELECT suspended FROM release_checks WHERE version=?").get(removable)?.suspended).toBe(1);
});

it.each(["npm", "pnpm"])("protects a standard scoped tarball URL referenced directly by %s", async format => {
  const url = "http://127.0.0.1:4873/" + (format === "npm" ? name : "@team%2Ftool") + "/-/tool-" + removable + ".tgz";
  const file = format === "npm" ? "package-lock.json" : "pnpm-lock.yaml";
  const content = format === "npm" ? { lockfileVersion: 3, packages: {
    "": { dependencies: { alias: url } },
    "node_modules/alias": { version: removable, resolved: url }
  } } : { lockfileVersion: 9, importers: { ".": { dependencies: {
    [name]: { specifier: url, version: url }
  } } }, packages: { [name + "@" + url]: { version: removable, resolution: { tarball: url } } } };
  await writeFile(path.join(cwd, file), JSON.stringify(content));
  await writeFile(path.join(cwd, "projects.json"), JSON.stringify({ projects: [{ name: "Web", lockfile: file }] }));
  expect(await prune("--apply")).toMatchObject({ exitCode: 0, removedBytes: asset(older).size,
    entries: [expect.anything(), { reason: "LOCKED", projects: ["Web"] }, { decision: "REMOVE" }, expect.anything()] });
});

it("blocks cleanup when an explicit standard URL disagrees with its resolution", async () => {
  const url = "https://proxy.example/@team/tool/-/tool-" + removable + ".tgz";
  await writeFile(path.join(cwd, "package-lock.json"), JSON.stringify({ lockfileVersion: 3, packages: {
    "": { dependencies: { alias: url } },
    "node_modules/alias": { version: removable, resolved: "https://elsewhere.example/private-file.tgz" }
  } }));
  const before = snapshot();
  expect(await prune("--apply")).toMatchObject({ exitCode: 2, unknownProjects: ["Web"], removedBytes: 0 });
  expect(snapshot()).toEqual(before);
  expect(request).not.toHaveBeenCalled();
});

it("does not remove the evidence of a manifest mismatch even when both hashes match", async () => {
  const metadata = JSON.parse(Buffer.from(snapshot().metadata[0].bytes as Uint8Array).toString());
  metadata.manifest.dependencies = { added: "*" };
  const bytes = Buffer.from(JSON.stringify(metadata));
  db.prepare("UPDATE metadata SET bytes=?, digest=?").run(bytes, sha256(bytes));
  const before = snapshot();
  expect(await prune("--apply")).toMatchObject({ exitCode: 1, removedBytes: 0,
    entries: [expect.anything(), { reason: "METADATA_CONFLICT" }, { reason: "PLAN_BLOCKED" }, expect.anything()] });
  expect(snapshot()).toEqual(before);
});

it.each(["initial", "during lookup"])("requires a valid server route (%s)", async phase => {
  async function conflict() {
    await writeFile(path.join(cwd, ".npmrc"), "@team:registry=https://registry.example.test/\n");
  }
  if (phase === "initial") await conflict();
  else onOlder = async () => { await conflict(); return undefined; };
  const before = snapshot();
  expect(await prune("--apply")).toMatchObject({ exitCode: 2, error: expect.any(String) });
  expect(snapshot()).toEqual(before);
  if (phase === "initial") expect(request).not.toHaveBeenCalled();
  else expect(request).toHaveBeenCalled();
});

it("requires a project list and a positive safe retention count", async () => {
  for (const invalid of [["prune"], [...args, "--keep-latest", "0"], [...args, "--keep-latest", "9007199254740992"],
    [...args, "--apply", "--apply"], ["list", "--apply"]]) {
    const result = await runCache([...invalid, "--json"], cwd);
    expect(JSON.parse(result.lines[0])).toEqual({ exitCode: 2, error: cacheUsage });
  }
  expect(request).not.toHaveBeenCalled();
});
