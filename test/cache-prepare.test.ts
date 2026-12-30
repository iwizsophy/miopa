import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { gunzipSync } from "node:zlib";
import { create } from "tar";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { runCache } from "../src/cache-command";
import { runCheck } from "../src/check";
import { GitHubCheck } from "../src/check-github";
import { ReleaseAccess } from "../src/release-access";
import { resolveInspectionBase } from "../src/config";
import * as client from "../src/doctor-client";
import { GitHubReleases } from "../src/github-releases";
import { inspectArchive } from "../src/local-packages";
import { updatePolicy } from "../src/policy-store";
import { ReleaseCache, releaseCacheFile, sha256, sourceKey } from "../src/release-cache";
import { encodeMetadata } from "../src/release-metadata";
import { createServer } from "../src/server";
import { releaseCacheTestOptions } from "./release-cache-options";

const name = "@team/widget";
const v1 = "1.0.0", v2 = "1.1.0";
const rule = { repository: "team/dist", assetPattern: "widget-*.tgz", versionRange: "1.x", onDemand: true };
const key = sourceKey({ name, ...rule });
const server = ["--server-dir", "server", "--projects", "projects.json"];
const first = { name: "First", lockfile: "first/package-lock.json" };
const second = { name: "Second", lockfile: "second/pnpm-lock.yaml" };
const sha512 = (bytes: Buffer) => "sha512-" + createHash("sha512").update(bytes).digest("base64");
const bytes = new Map<string, Buffer>();
const meta = new Map<string, Buffer>();
const api = "/repos/team/dist/releases";
const fetcher = vi.fn<typeof fetch>();
const versions = [v1, v2];
const never = "SECRET";
let root: string;
let file: string;
let offerMetadata: boolean;
let listing: { id: number; tag_name: string; immutable: boolean; draft: boolean; prerelease: boolean }[];
let hook: ((route: string) => Promise<Response | void>) | undefined;
let shared: object;
let registry: string;
const visited = () => fetcher.mock.calls.map(([url]) => new URL(String(url)).pathname);
const downloads = () => visited().filter(p => /releases\/assets\/10\d$/.test(p));
const store = (file: string, data: string | object) =>
  writeFile(path.join(root, file), typeof data === "string" ? data : JSON.stringify(data));
const configure = (extra: object = {}) => store("server/miopa.config.json", {
  mode: "through", githubReleases: { [name]: { ...rule, ...extra } }
});
const npm = (version = v1, extra: object = {}) => store(first.lockfile,
  { lockfileVersion: 3, packages: { ["node_modules/" + name]: { version, ...extra } } });
const pnpm = (version = v1, sri = sha512(gunzipSync(bytes.get(version)!))) => store(second.lockfile,
  "lockfileVersion: '9.0'\nsettings: {integrityTarget: tar}\npackages:\n  '" + name + "@" + version + "':\n    resolution: {integrity: " + sri + "}\n");
const projects = (...projects: typeof first[]) => store("projects.json", { projects });
function asset(version: string, metadata = false, data?: Buffer) {
  const body = data ?? (metadata ? meta : bytes).get(version)!;
  return { id: (metadata ? 200 : 100) + versions.indexOf(version), state: "uploaded", size: body.length, digest: sha256(body),
    name: "widget-" + version + ".tgz" + (metadata ? ".metadata.json" : "") };
}
const response = (data: Buffer) => new Response(new Uint8Array(data));

async function command(args: string[], exitCode = 0) {
  const result = await runCache(["prepare", ...server, ...args, "--json"], root);
  expect(result.lines.join()).not.toContain(never);
  expect(result.exitCode, result.lines.join()).toBe(exitCode);
  const data = JSON.parse(result.lines[0]);
  expect(data.exitCode).toBe(exitCode);
  return data;
}
const plan = (code = 0) => command(["--plan"], code);
const apply = (id: string, code = 0) => command(["--apply", id], code);
async function offline() {
  const result = await runCheck([...server, "--offline", "--json"], root);
  return JSON.parse(result.lines[0]);
}
function database<T>(action: (db: DatabaseSync) => T) {
  const db = new DatabaseSync(file);
  try { return action(db); } finally { db.close(); }
}

beforeAll(async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "miopa-prep-pack-"));
  try {
    await mkdir(path.join(dir, "package"));
    const file = path.join(dir, "tool.tgz");
    for (const version of versions) {
      await writeFile(path.join(dir, "package/package.json"), JSON.stringify({ name, version, dependencies: { other: "1" } }));
      await create({ cwd: dir, gzip: true, file }, ["package/package.json"]);
      const body = await readFile(file);
      bytes.set(version, body);
      meta.set(version, encodeMetadata(await inspectArchive(file, body), asset(version), "published"));
    }
  } finally { await rm(dir, { recursive: true, force: true }); }
});

beforeEach(async () => {
  // A clock correction between the listing and the transaction is a real
  // reason to abort. Move the wall clock only in tests of those boundaries.
  vi.useFakeTimers({ toFake: ["Date"] });
  root = await mkdtemp(path.join(os.tmpdir(), "miopa-prepare-"));
  for (const f of ["server", "first", "second"]) await mkdir(path.join(root, f));
  for (const k of Object.keys(process.env)) if (k.startsWith("MIOPA_")) vi.stubEnv(k, undefined);
  vi.stubEnv("MIOPA_RELEASE_CACHE_DIR", path.join(root, "cache"));
  vi.stubEnv("MIOPA_POLICY_CACHE_DIR", path.join(root, "policies"));
  vi.stubEnv("GH_TOKEN", never);
  vi.spyOn(os, "homedir").mockReturnValue(path.join(root, "home"));
  registry = "http://127.0.0.1:4873/";
  vi.spyOn(client, "inspectClient").mockImplementation(async (dir, manager = "npm") => ({
    root: dir, manager, registries: client.clientRegistries({ registry }, manager), lockDirs: [dir], settings: { registry },
    origins: new Map(), manifests: [], ignoredConfigs: [], version: async () => "12.0.0"
  }));
  hook = undefined;
  offerMetadata = true;
  listing = versions.map((v, i) => ({ id: 1 + i, tag_name: "v" + v, immutable: true, draft: false, prerelease: false }));
  vi.stubGlobal("fetch", fetcher.mockReset().mockImplementation(async url => {
    const route = new URL(String(url)).pathname;
    const first = await hook?.(route);
    if (first) return first;
    if (route === "/repos/team/settings/contents/miopa.policy.json") return Response.json(shared);
    if (route === api) return Response.json(listing);
    for (const [i, version] of versions.entries()) {
      if (route === api + "/" + (i + 1) + "/assets") {
        return Response.json(offerMetadata ? [asset(version), asset(version, true)] : [asset(version)]);
      }
      if (route === api + "/assets/" + (100 + i)) return response(bytes.get(version)!);
      if (route === api + "/assets/" + (200 + i)) return response(meta.get(version)!);
    }
    throw new Error(never + " unexpected network access");
  }));
  await configure();
  file = releaseCacheFile(await resolveInspectionBase(root, { "server-dir": "server" }));
  await projects(first);
  await npm();
});
afterEach(async () => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  await rm(root, { recursive: true, force: true });
});

describe("cache prepare --until", releaseCacheTestOptions, () => {
  const at = (minutes: number) => new Date(Date.now() + minutes * 60_000).toISOString();
  const prepare = (until: string, id?: string, code = 0) =>
    command(["--until", until, ...(id ? ["--apply", id] : ["--plan"])], code);

  it("renews only the short grant without downloading it, then serves both projects offline", async () => {
    await configure({ offlineGraceHours: 1 });
    await pnpm(v2);
    await projects(first, second);
    await apply((await plan()).planId);
    const start = Date.now();
    const initial = at(60);
    vi.setSystemTime(start + 30 * 60_000);
    database(db => db.prepare("UPDATE release_checks SET checked=?, expires=? WHERE version=?")
      .run(Date.now(), Date.now() + 3_600_000, v2));
    const grants = () => database(db => db.prepare("SELECT * FROM release_checks ORDER BY version").all());
    const before = grants();
    vi.setSystemTime(start + 55 * 60_000);
    const until = at(25);
    const renewed = at(60);
    fetcher.mockClear();
    const plain = await plan();
    expect(plain).not.toHaveProperty("until");
    expect(plain.entries[0]).toMatchObject({ status: "READY", offlineUntil: initial });
    const preview = await prepare(until);
    expect(preview).toMatchObject({ until, earliestDeadline: { at: initial, policy: false, estimated: false,
      packages: [name + "@" + v1], projects: ["First"] }, entries: [
      { status: "RECHECK", reason: "GITHUB_GRANT_TOO_SHORT", offlineUntil: initial },
      { status: "READY", projects: ["Second"] }
    ] });
    expect((await prepare(initial)).entries[0].status).toBe("RECHECK");
    expect((await prepare(at(4))).entries[0].status).toBe("READY");
    const text = await runCache(["prepare", ...server, "--until", until, "--plan"], root);
    expect(text.lines.join()).toContain(initial);
    expect(text.lines.join()).toContain("--until " + until);
    expect(grants()).toEqual(before);
    const done = await prepare(until, preview.planId);
    expect(done).toMatchObject({ committed: true, earliestDeadline: { at: at(35), projects: ["Second"] },
      entries: [{ status: "READY", offline: "PASS", offlineUntil: renewed }, { status: "READY", offline: "PASS" }] });
    expect(grants()[1]).toEqual(before[1]);
    expect(downloads()).toEqual([]);
    vi.setSystemTime(Date.parse(until));
    fetcher.mockClear();
    const strict = await runCheck([...server, "--offline", "--require-local", "--json"], root);
    expect(strict.exitCode).toBe(0);
    expect(JSON.parse(strict.lines[0]).projects.map((p: {packages: {delivery: string}[]}) => p.packages[0].delivery))
      .toEqual(["LOCAL", "LOCAL"]);
    expect(visited()).toEqual([]);
  });

  it("groups tied deadlines, reports the earliest versions and omits a deadline for untargeted projects", async () => {
    await configure({ offlineGraceHours: 1 });
    await pnpm(v2);
    await projects(first, second);
    const until = at(30);
    const both = { at: at(60), packages: [name + "@" + v1, name + "@" + v2], projects: ["First", "Second"] };
    const preview = await prepare(until);
    expect(preview.earliestDeadline).toEqual({ ...both, estimated: true, policy: false });
    const text = await runCache(["prepare", ...server, "--until", until, "--plan"], root);
    expect(text.lines.join()).toContain("Earliest deadline (estimate)");
    expect(text.lines.join()).toContain(both.packages.join(", ") + " [First, Second]");
    const saved = await prepare(until, preview.planId);
    expect(saved.earliestDeadline).toEqual({ ...both, estimated: false, policy: false });
    database(db => db.prepare("UPDATE release_checks SET expires=? WHERE version=?")
      .run(Date.parse(at(45)), v2));
    expect((await prepare(until)).earliestDeadline).toEqual({ at: at(45), packages: [name + "@" + v2],
      projects: ["Second"], estimated: false, policy: false });
    await store(first.lockfile, { lockfileVersion: 3, packages: {} });
    await projects(first);
    fetcher.mockClear();
    expect(await prepare(until)).toMatchObject({ until, earliestDeadline: null, entries: [] });
    expect((await runCache(["prepare", ...server, "--until", until, "--plan"], root)).lines.join())
      .not.toContain("Earliest deadline");
    expect(visited()).toEqual([]);
  });

  it("binds the exact instant to the reviewed ID, without binding an estimated deadline", async () => {
    vi.setSystemTime(new Date("2030-01-01T00:00:00Z"));
    await configure({ offlineGraceHours: 1 });
    await pnpm();
    await projects(first, second);
    const until = at(20);
    const preview = await prepare("2030-01-01T09:20:00+09:00");
    expect(preview).toMatchObject({ until, earliestDeadline: { at: at(60), estimated: true, projects: ["First", "Second"] },
      entries: [{ status: "DOWNLOAD", offlineUntil: null }] });
    expect((await apply(preview.planId, 2)).error).toContain("plan changed");
    expect((await prepare(at(21), preview.planId, 2)).error).toContain("plan changed");
    expect(downloads()).toEqual([]);
    vi.setSystemTime(Date.now() + 60_000);
    expect((await prepare(until)).planId).toBe(preview.planId);
    const saved = await prepare(until, preview.planId);
    expect(saved.earliestDeadline).toMatchObject({ at: at(60), estimated: false });
    const current = await prepare(until);
    expect((await prepare(until, current.planId)).committed).toBe(false);
    expect(downloads()).toHaveLength(1);
  });

  it("rejects missing offsets, impossible dates, elapsed times and duplicates before loading any project", async () => {
    for (const t of [at(0), at(-1), "2031-02-29T01:00:00Z", "2030-01-01", "2030-01-01T15:00:00", never]) {
      expect((await prepare(t, undefined, 2)).error).toContain("--until");
    }
    expect((await command(["--plan", "--until", at(1), "--until", at(2)], 2)).error).toContain("--until");
    expect(client.inspectClient).not.toHaveBeenCalled();
    expect(visited()).toEqual([]);
  });

  it("refuses the exact grace limit and never creates a cache or a partial plan", async () => {
    await configure({ offlineGraceHours: 1 });
    for (const until of [at(60), at(61)]) {
      expect(await prepare(until, undefined, 1)).toMatchObject({ planId: null, committed: false,
        entries: [{ status: "BLOCKED", reason: "OFFLINE_GRACE_TOO_SHORT" }],
        earliestDeadline: { at: at(60), estimated: true, projects: ["First"] } });
    }
    const text = await runCache(["prepare", ...server, "--until", at(60), "--plan"], root);
    expect(text.lines.join()).toContain("OFFLINE_GRACE_TOO_SHORT Prepare closer");
    expect(visited()).toEqual([]);
    expect(await readdir(root)).not.toContain("cache");
  });

  it.each([true, false])("keeps the existing earlier deadline on an impossible interval (shared=%s)", async usePolicy => {
    const policy = at(70);
    if (usePolicy) {
      shared = { schemaVersion: 1, revision: 1, expiresAt: policy,
        githubReleases: { [name]: { ...rule, offlineGraceHours: 1 } } };
      await store("server/miopa.config.json", { mode: "through", sharedPolicy: { repository: "team/settings" } });
      await updatePolicy(await resolveInspectionBase(root, { "server-dir": "server" }));
    } else await configure({ offlineGraceHours: 1 });
    const current = at(60);
    await apply((await plan()).planId);
    vi.setSystemTime(Date.now() + 55 * 60_000);
    fetcher.mockClear();
    const reason = usePolicy ? "POLICY_DEADLINE" : "OFFLINE_GRACE_TOO_SHORT";
    const until = usePolicy ? policy : at(60);
    expect(await prepare(until, undefined, 1)).toMatchObject({
      planId: null, entries: [{ status: "BLOCKED", reason, offlineUntil: current }],
      earliestDeadline: { at: current, policy: false, estimated: false, projects: ["First"], packages: [name + "@" + v1] }
    });
    vi.stubEnv("GH_TOKEN", "different-credential");
    expect((await prepare(until, undefined, 1)).entries[0].offlineUntil).toBeNull();
    expect(visited()).toEqual([]);
  });

  it("does not advertise an expired grant when a blocked plan spans two projects", async () => {
    await configure({ offlineGraceHours: 1 });
    await pnpm(v2);
    await projects(first, second);
    await apply((await plan()).planId);
    vi.setSystemTime(Date.now() + 55 * 60_000);
    const until = at(75);
    const inspect = GitHubCheck.prototype.inspect;
    vi.spyOn(GitHubCheck.prototype, "inspect").mockImplementation(async function (this: GitHubCheck, ...args) {
      if (args[1] === v2) vi.setSystemTime(Date.now() + 5 * 60_000);
      return inspect.call(this, ...args);
    });
    const review = await prepare(until, undefined, 1);
    expect(review.entries).toMatchObject([
      { version: v1, status: "BLOCKED", offlineUntil: null },
      { version: v2, status: "BLOCKED", offlineUntil: null }
    ]);
    expect(review.earliestDeadline).toMatchObject({ projects: ["First", "Second"], estimated: true });
  });

  it("clears a missing-archive record only after applying a fresh confirmation", async () => {
    await apply((await plan()).planId);
    database(db => db.exec("INSERT INTO missing_archives SELECT source, version, 100 FROM archives"));
    const strict = () => runCheck([...server, "--offline", "--require-local", "--json"], root);
    const until = at(10);
    hook = async route => route === api + "/assets/100" ? new Response(null, { status: 503 }) : undefined;
    expect(await prepare(until, undefined, 2)).toMatchObject({ planId: null, committed: false,
      entries: [{ status: "UNCONFIRMED", reason: "GITHUB_UNAVAILABLE" }] });
    expect((await strict()).exitCode).toBe(1);
    hook = async route => route === api + "/assets/100" ? Response.json(asset(v1)) : undefined;
    const review = await prepare(until);
    expect(review.entries[0]).toMatchObject({ status: "RECHECK", reason: "GITHUB_RECHECK", offlineUntil: null });
    expect((await strict()).exitCode).toBe(1);
    const done = await prepare(until, review.planId);
    expect(done).toMatchObject({ committed: true, entries: [{ status: "READY", offline: "PASS" }] });
    expect((await strict()).exitCode).toBe(0);
    database(db => expect(db.prepare("SELECT * FROM missing_archives").all()).toEqual([]));
  });

  it("reports the elapsed end time when it is reached inside the write transaction", async () => {
    const until = at(10);
    const review = await prepare(until);
    const grant = ReleaseAccess.prototype.confirmInTransaction;
    vi.spyOn(ReleaseAccess.prototype, "confirmInTransaction").mockImplementationOnce(function (this: ReleaseAccess, ...args) {
      grant.call(this, ...args);
      vi.setSystemTime(Date.parse(until));
    });
    expect(await prepare(until, review.planId, 2)).toMatchObject({ committed: false, planId: null, until,
      windowReason: "UNTIL_ELAPSED", entries: [{ status: "UNCONFIRMED", reason: "UNTIL_ELAPSED" }] });
    database(db => expect(db.prepare("SELECT * FROM archives").all()).toEqual([]));
  });

  it("includes the shared policy even when a project uses no GitHub archives", async () => {
    const expiresAt = at(15);
    shared = { schemaVersion: 1, revision: 1, expiresAt, githubReleases: { [name]: rule } };
    await store("server/miopa.config.json", { mode: "through", sharedPolicy: { repository: "team/settings" } });
    await updatePolicy(await resolveInspectionBase(root, { "server-dir": "server" }));
    await projects(first, second);
    await store(second.lockfile, "lockfileVersion: '9.0'\npackages: {}\n");
    fetcher.mockClear();
    expect(await prepare(expiresAt, undefined, 1)).toMatchObject({ planId: null, windowReason: "POLICY_DEADLINE",
      earliestDeadline: { at: expiresAt, policy: true, projects: ["First", "Second"] },
      entries: [{ status: "BLOCKED", reason: "POLICY_DEADLINE" }] });
    const text = await runCache(["prepare", ...server, "--until", expiresAt, "--plan"], root);
    expect(text.lines.join()).toContain("shared policy [First, Second]");
    expect(text.lines.join()).toContain("POLICY_DEADLINE Check the shared policy expiry");
    await projects(second);
    expect(await prepare(at(16), undefined, 1)).toMatchObject({ planId: null, windowReason: "POLICY_DEADLINE", entries: [] });
    expect(visited()).toEqual([]);
    await projects(first);
    const sufficient = await prepare(at(14));
    expect(await prepare(at(14), sufficient.planId)).toMatchObject({ earliestDeadline: { at: expiresAt, policy: true },
      entries: [{ offline: "PASS", offlineUntil: expiresAt }] });
  });

  it("invalidates a requested end reached while inspecting the release", async () => {
    const until = at(1);
    hook = async route => { if (route === api) vi.setSystemTime(Date.parse(until)); };
    expect(await prepare(until, undefined, 2)).toMatchObject({ planId: null, windowReason: "UNTIL_ELAPSED" });
    vi.setSystemTime(Date.parse(until) - 60_000);
    const text = await runCache(["prepare", ...server, "--until", until, "--plan"], root);
    expect(text.exitCode).toBe(2);
    expect(text.lines.join()).toContain("UNTIL_ELAPSED Choose a future end time");
    expect(downloads()).toEqual([]);
  });

  it("requires a live check for an archive marked missing even if its bytes are still present", async () => {
    await apply((await plan()).planId);
    database(db => db.exec("INSERT INTO missing_archives SELECT source, version, 100 FROM archives"));
    fetcher.mockClear();
    const result = await runCheck([...server, "--offline", "--require-local", "--json"], root);
    expect(result.exitCode).toBe(1);
    expect(JSON.parse(result.lines[0]).projects[0].packages).toMatchObject([
      { delivery: "MISSING", reasonCode: "GITHUB_ARCHIVE_MISSING" }
    ]);
    expect(visited()).toEqual([]);
  });

  it("does not report local delivery when the first grant expires during the next project", async () => {
    await pnpm(v2);
    await projects(first, second);
    await apply((await plan()).planId);
    const expires = Date.now() + 60_000;
    database(db => db.prepare("UPDATE release_checks SET expires=? WHERE version=?").run(expires, v1));
    const inspect = GitHubCheck.prototype.inspect;
    vi.spyOn(GitHubCheck.prototype, "inspect").mockImplementation(async function (this: GitHubCheck, ...args) {
      if (args[1] === v2) vi.setSystemTime(expires);
      return inspect.call(this, ...args);
    });
    fetcher.mockClear();
    const result = await runCheck([...server, "--offline", "--require-local", "--json"], root);
    expect(result.exitCode).toBe(2);
    expect(JSON.parse(result.lines[0])).toMatchObject({ projects: [
      { status: "ERROR", packages: [{ delivery: "UNKNOWN", status: "ERROR", reasonCode: "GITHUB_RECHECK" }] },
      { status: "OK", packages: [{ delivery: "LOCAL", status: "PASS" }] }
    ], issues: [{ reasonCode: "GITHUB_RECHECK", projects: ["First"] }] });
    expect(visited()).toEqual([]);
  });

  it("requires an unexpired shared policy at the end of the local delivery check", async () => {
    const expiresAt = at(15);
    shared = { schemaVersion: 1, revision: 1, expiresAt, githubReleases: { [name]: rule } };
    await store("server/miopa.config.json", { mode: "through", sharedPolicy: { repository: "team/settings" } });
    await updatePolicy(await resolveInspectionBase(root, { "server-dir": "server" }));
    await apply((await plan()).planId);
    const inspect = GitHubCheck.prototype.inspect;
    vi.spyOn(GitHubCheck.prototype, "inspect").mockImplementationOnce(async function (this: GitHubCheck, ...args) {
      const outcome = await inspect.call(this, ...args);
      vi.setSystemTime(Date.parse(expiresAt));
      return outcome;
    });
    fetcher.mockClear();
    const result = await runCheck(["--server-dir", "server", "--lockfile", first.lockfile, "--offline", "--require-local", "--json"], root);
    expect(result.exitCode).toBe(2);
    expect(JSON.parse(result.lines[0])).toMatchObject({ exitCode: 2, reasonCode: "POLICY_UNAVAILABLE" });
    expect(visited()).toEqual([]);
  });

  it("rolls back the entire write if a new grant is shorter than requested", async () => {
    const until = at(60);
    const grant = ReleaseAccess.prototype.confirmInTransaction;
    vi.spyOn(ReleaseAccess.prototype, "confirmInTransaction").mockImplementationOnce(function (this: ReleaseAccess, ...args) {
      args[0] = { ...args[0], offlineGraceHours: 1 };
      grant.call(this, ...args);
    });
    expect((await prepare(until, (await prepare(until)).planId, 2)).error).toMatch(/Cannot commit/);
    database(db => expect(db.prepare("SELECT * FROM archives").all()).toEqual([]));
  });

  it("detects a shortened but still live grant after commit", async () => {
    const until = at(15);
    const inspect = GitHubCheck.prototype.inspect;
    vi.spyOn(GitHubCheck.prototype, "inspect").mockImplementationOnce(async function (this: GitHubCheck, ...args) {
      database(db => db.prepare("UPDATE release_checks SET expires=?").run(Date.parse(until)));
      return inspect.call(this, ...args);
    });
    expect(await prepare(until, (await prepare(until)).planId, 2)).toMatchObject({ committed: true, planId: null,
      entries: [{ status: "UNCONFIRMED", offline: "ERROR", reason: "GITHUB_GRANT_TOO_SHORT" }] });
  });
});

describe("cache prepare", releaseCacheTestOptions, () => {
  it("does not issue an empty plan for a missing server directory in through mode", async () => {
    vi.stubEnv("MIOPA_MODE", "through");
    for (const dir of ["SECRET", first.lockfile]) {
      const result = await runCache(["prepare", "--server-dir", dir, "--projects", "projects.json", "--plan", "--json"], root);
      expect(result.exitCode).toBe(2);
      expect(result.lines.join()).not.toMatch(/SECRET|planId/);
    }
    expect(client.inspectClient).not.toHaveBeenCalled();
    expect(visited()).toEqual([]);
    expect(await readdir(root)).not.toContain("cache");
  });

  it("plans without a body or database, downloads once, then passes new-process offline decisions", async () => {
    const integrity = sha512(bytes.get(v1)!);
    const hash = Buffer.from(integrity.slice(7), "base64").toString("base64url");
    await npm(v1, { integrity, resolved: registry + name + "/-/miopa-local/" + v1 + "/" + hash + ".tgz" });
    await pnpm();
    await projects(first, second);
    const preview = await plan();
    expect(preview).toMatchObject({ apply: false, planId: expect.stringMatching(/^[a-f0-9]{64}$/),
      entries: [{ name, version: v1, projects: ["First", "Second"], status: "DOWNLOAD", offlineUntil: null }] });
    expect(await plan()).toEqual(preview);
    expect(downloads()).toEqual([]);
    expect(await readdir(root)).not.toContain("cache");
    const confirmed = await apply(preview.planId);
    expect(confirmed.entries).toMatchObject([{ status: "READY", offline: "PASS" }]);
    expect(Date.parse(confirmed.entries[0].offlineUntil)).toBeGreaterThan(Date.now());
    expect(downloads()).toEqual([api + "/assets/100"]);
    expect(visited().includes(api + "/2/assets")).toBe(false);
    fetcher.mockClear();
    expect((await offline()).summary.packages).toMatchObject({ PASS: 2 });
    expect(visited()).toEqual([]);
    const current = await plan();
    expect(current.entries[0]).toMatchObject({ status: "READY", offlineUntil: confirmed.entries[0].offlineUntil });
    expect((await apply(current.planId)).entries[0].offlineUntil).toEqual(confirmed.entries[0].offlineUntil);
    expect(visited().filter(p => p.includes("/assets/"))).toEqual([]);
    expect((await apply(preview.planId, 2)).error).toMatch(/plan changed/);
  });

  it.each([true, false])("serves the prepared package after a disconnected restart (onDemand=%s)", async onDemand => {
    await configure({ onDemand, keepVersions: [v1] });
    await apply((await plan()).planId);
    fetcher.mockClear();
    hook = async () => { throw new TypeError("fetch failed", { cause: { code: "ENETUNREACH" } }); };
    const app = await createServer(await resolveInspectionBase(root, { "server-dir": "server" }));
    try {
      const listing = await app.inject("/@team%2fwidget");
      expect(listing.statusCode, listing.body).toBe(200);
      const entry = listing.json().versions[v1];
      expect(entry.dist.integrity).toBe(sha512(bytes.get(v1)!));
      const archive = await app.inject(new URL(entry.dist.tarball).pathname);
      expect(archive.statusCode).toBe(200);
      expect(archive.rawPayload).toEqual(bytes.get(v1));
      expect(visited()).toContain(api);
      expect(downloads()).toEqual([]);
    } finally { await app.close(); }
  });

  it("checks a new requirement against the existing body and binds the proof to the renewed grant", async () => {
    offerMetadata = false;
    await apply((await plan()).planId);
    await configure({ requireAttestation: true });
    const proof = vi.spyOn(GitHubReleases.prototype, "attest").mockImplementation(async (repository, tag, files) => ({
      repository, tag: tag.tagName!, releaseId: tag.id, commit: "a".repeat(40), archive: files.archive, metadata: files.metadata!
    }));
    expect((await plan(1)).entries[0].reason).toBe("GITHUB_ATTESTATION_MISSING");
    offerMetadata = true;
    fetcher.mockClear();
    const recheck = await plan();
    expect(recheck.entries[0].status).toBe("RECHECK");
    expect((await offline()).summary.packages.BLOCK).toBe(1);
    expect((await apply(recheck.planId)).entries[0].offline).toBe("PASS");
    expect(proof).toHaveBeenCalled();
    expect(downloads()).toEqual([]);
    expect((await offline()).summary.packages.PASS).toBe(1);
    expect((await plan()).entries[0].status).toBe("READY");
    proof.mockImplementation(async (repository, tag, files) => ({
      repository, tag: tag.tagName!, releaseId: tag.id, commit: "b".repeat(40), archive: files.archive, metadata: files.metadata!
    }));
    expect((await plan(1)).entries[0].reason).toBe("GITHUB_ATTESTATION_INVALID");
  });

  it("honors the existing deadline, current grace, credential and revocation state", async () => {
    await apply((await plan()).planId);
    const grant = () => database(db => db.prepare("SELECT * FROM release_checks").get()!);
    const old = grant();
    await configure({ offlineGraceHours: 1 });
    const ready = await plan();
    expect(Date.parse(ready.entries[0].offlineUntil)).toBe(Number(old.checked) + 3_600_000);
    vi.stubEnv("GH_TOKEN", "changed");
    expect((await apply(ready.planId, 2)).error).toMatch(/plan changed/);
    expect((await plan()).entries[0].status).toBe("RECHECK");
    expect(grant()).toEqual(old);
    vi.stubEnv("GH_TOKEN", never);
    database(db => db.exec("UPDATE release_checks SET suspended=1"));
    expect((await plan()).entries[0].status).toBe("RECHECK");
    database(db => db.exec("UPDATE release_checks SET expires=0,suspended=0"));
    expect((await offline()).exitCode).toBe(2);
    const expired = await plan();
    expect(expired.entries[0]).toMatchObject({ status: "RECHECK", offlineUntil: null });
    expect((await apply(expired.planId)).entries[0].offline).toBe("PASS");
    expect(downloads()).toHaveLength(1);
    await configure({ offlineGraceHours: 0 });
    expect((await plan(1)).entries[0].reason).toBe("OFFLINE_DISABLED");
  });

  it("does not warm public packages, workspace links or a manual archive", async () => {
    await mkdir(path.join(root, "server/manual"));
    await writeFile(path.join(root, "server/manual/widget-1.0.0.tgz"), bytes.get(v1)!);
    await store("server/miopa.config.json", { mode: "through", localDir: "manual", githubReleases: { [name]: rule } });
    await store(first.lockfile, { lockfileVersion: 3, packages: {
      ["node_modules/" + name]: { version: v1 }, "node_modules/public": { version: v1 },
      "node_modules/shared": { link: true, resolved: "shared" }, shared: { version: v1 }
    } });
    vi.mocked(client.inspectClient).mockRejectedValue(new Error(never));
    const preview = await plan();
    expect(client.inspectClient).not.toHaveBeenCalled();
    expect(preview).toMatchObject({ entries: [], skippedLocal: [name + "@" + v1] });
    expect((await apply(preview.planId)).entries).toEqual([]);
    expect(fetcher).not.toHaveBeenCalled();
    expect(await readdir(root)).not.toContain("cache");
  });

  it("accounts for the next startup when a currently retained version would be evicted", async () => {
    await apply((await plan()).planId);
    await configure({ onDemand: false, keepLatest: 1 });
    expect((await plan(1)).entries[0]).toMatchObject({ status: "BLOCKED", reason: "RETENTION_LIMIT" });
    await configure({ onDemand: false, keepLatest: 1, keepVersions: [v1] });
    expect((await plan()).entries[0].status).toBe("READY");
    expect(downloads()).toHaveLength(1);
  });

  it("selects only eligible releases and does not evict another project", async () => {
    await configure({ onDemand: false });
    expect((await plan(1)).entries[0].reason).toBe("GITHUB_NOT_SELECTED");
    await configure({ onDemand: false, keepVersions: [v1] });
    await apply((await plan()).planId);
    await configure({ keepLatest: 1 });
    await npm(v2);
    const blocked = await plan(1);
    expect(blocked).toMatchObject({ planId: null, entries: [{ status: "BLOCKED", reason: "RETENTION_LIMIT" }] });
    expect((await runCache(["prepare", ...server, "--plan"], root)).lines.join()).toContain("keepVersions");
    await configure({ keepLatest: 1, keepVersions: [v1] });
    await pnpm(v1);
    await projects(first, second);
    expect((await apply((await plan()).planId)).entries).toMatchObject([
      { offline: "PASS", version: v2 }, { offline: "PASS", version: v1 }
    ]);
    await configure({ keepLatest: 1 });
    expect((await plan(1)).entries[1].reason).toBe("RETENTION_LIMIT");
    await configure({ versionRange: "2.x" });
    expect((await plan(1)).entries[0].reason).toBe("GITHUB_POLICY_BLOCK");
  });

  it("checks shared suspensions and bounds the offline deadline by the shared policy", async () => {
    const expiresAt = new Date(Date.now() + 900_000).toISOString();
    const policy = { schemaVersion: 1, revision: 1, expiresAt, githubReleases: { [name]: rule } };
    shared = { ...policy, suspendedVersions: { [name]: { [v1]: { reason: never } } } };
    await store("server/miopa.config.json", { mode: "through", sharedPolicy: { repository: "team/settings" } });
    const options = await resolveInspectionBase(root, { "server-dir": "server" });
    await updatePolicy(options);
    fetcher.mockClear();
    expect((await plan(1)).entries[0].reason).toBe("VERSION_SUSPENDED");
    expect(fetcher).not.toHaveBeenCalled();
    shared = { ...policy, revision: 2 };
    await updatePolicy(options);
    const ready = await apply((await plan()).planId);
    expect(ready).toMatchObject({ policyRevision: 2, policyDeadline: expiresAt, entries: [{ offlineUntil: expiresAt }] });
    shared = { ...policy, revision: 3 };
    expect((await plan(2)).entries[0]).toMatchObject({ status: "UNCONFIRMED", reason: "POLICY_UNAVAILABLE" });
  });

  it.each(["lock", "config", "projects", "credential", "asset", "history"])("rejects changed %s before downloading", async what => {
    const preview = await plan();
    if (what === "lock") await npm(v1, { dev: true });
    if (what === "config") await configure({ keepLatest: 2 });
    if (what === "projects") await projects({ ...first, name: "other" });
    if (what === "credential") vi.stubEnv("GH_TOKEN", "different");
    if (what === "asset") hook = async p => p === api + "/1/assets" ? Response.json([{ ...asset(v1), id: 300 }, asset(v1, true)]) : undefined;
    if (what === "history") {
      (await ReleaseCache.open(await resolveInspectionBase(root, { "server-dir": "server" }))).close();
      database(db => db.prepare("INSERT INTO release_revisions VALUES(?,1)").run(rule.repository));
    }
    expect((await apply(preview.planId, 2)).error).toMatch(/plan changed/);
    expect(downloads()).toEqual([]);
  });

  it.each(["lock", "config", "withdrawal", "credential", "history"])("checks %s again after receiving the body", async what => {
    const preview = await plan();
    hook = async p => {
      if (p !== api + "/assets/100") return;
      if (what === "lock") await npm(v2);
      if (what === "config") await configure({ offlineGraceHours: 2 });
      if (what === "withdrawal") listing.shift();
      if (what === "credential") vi.stubEnv("GH_TOKEN", "different");
      if (what === "history") {
        (await ReleaseCache.open(await resolveInspectionBase(root, { "server-dir": "server" }))).close();
        database(db => db.prepare("INSERT INTO release_revisions VALUES(?,1)").run(rule.repository));
      }
    };
    expect((await apply(preview.planId, 2)).error).toMatch(/plan changed/);
    expect(downloads()).toHaveLength(1);
    expect((await offline()).summary.packages.PASS).toBe(0);
  });

  it("rejects a conflicting lock or route before warming an otherwise valid source", async () => {
    const different = sha512(Buffer.from(never));
    await npm(v1, { integrity: different });
    expect((await plan(1)).entries[0].reason).toBe("GITHUB_INTEGRITY_MISMATCH");
    await npm(v1, { resolved: "https://registry.invalid/" + name + "/-/widget-1.0.0.tgz" });
    expect((await plan(1)).entries[0].reason).toBe("LOCKED_ROUTE_BYPASS");
    await npm(v1, { resolved: registry + name + "/-/widget-1.1.0.tgz" });
    expect((await plan(1)).entries[0].reason).toBe("ARCHIVE_PATH_CONFLICT");
    registry = "https://registry.invalid/";
    await npm();
    expect((await plan(1)).entries[0].reason).toBe("CLIENT_REGISTRY_BYPASS");
    expect(downloads()).toEqual([]);
  });

  it("preserves an unknown client route when another project blocks the same target", async () => {
    await npm(v1, { resolved: registry + name + "/-/widget-1.0.0.tgz" });
    await pnpm();
    await projects(first, second);
    const settings = { registry, "replace-registry-host": registry };
    vi.mocked(client.inspectClient).mockImplementationOnce(async dir => ({
      root: dir, manager: "npm", registries: client.clientRegistries(settings, "npm"),
      lockDirs: [dir], settings, origins: new Map(), manifests: [], ignoredConfigs: [], version: async () => "12.0.0"
    }));
    registry = "https://registry.invalid/";
    expect((await plan(2)).entries).toMatchObject([{
      projects: ["First", "Second"], status: "UNCONFIRMED", reason: "HOST_REPLACEMENT_UNKNOWN"
    }]);
    expect(fetcher).not.toHaveBeenCalled();
  });

  it("leaves no partial cache when the last required archive becomes unavailable", async () => {
    await projects(first, second);
    await pnpm(v2);
    const preview = await plan();
    hook = async route => route === api + "/assets/101" ? new Response(never, { status: 503 }) : undefined;
    const result = await apply(preview.planId, 2);
    expect(result).toMatchObject({ committed: false, planId: null,
      entries: [{ version: v1 }, { version: v2, status: "UNCONFIRMED", reason: "GITHUB_UNAVAILABLE" }] });
    expect(downloads()).toHaveLength(2);
    await expect(readFile(file)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("checks every project's tar integrity and does not publish an earlier successful download", async () => {
    await pnpm(v2, sha512(Buffer.from(never)));
    await projects(first, second);
    const result = await apply((await plan()).planId, 1);
    expect(result.committed).toBe(false);
    expect(result.entries[0].status).toBe("DOWNLOAD");
    expect(result.entries[1]).toMatchObject({ status: "BLOCKED", reason: "GITHUB_INTEGRITY_MISMATCH" });
    expect(downloads()).toHaveLength(2);
    expect((await offline()).summary.packages.MISSING).toBe(2);
    expect(await readdir(root)).not.toContain("cache");
  });

  it("detects a different published manifest and damaged downloads without leaving grants", async () => {
    const data = JSON.parse(meta.get(v1)!.toString());
    data.manifest.dependencies = { [never]: "1" };
    const changed = Buffer.from(JSON.stringify(data));
    hook = async p => p === api + "/1/assets" ? Response.json([asset(v1), asset(v1, true, changed)]) :
      p === api + "/assets/200" ? response(changed) : undefined;
    expect((await apply((await plan()).planId, 1)).entries[0].reason).toBe("GITHUB_INTEGRITY_MISMATCH");
    hook = async p => p === api + "/assets/100" ? response(Buffer.from(never)) : undefined;
    expect((await apply((await plan()).planId, 1)).entries[0].status).toBe("BLOCKED");
    expect(await readdir(root)).not.toContain("cache");
  });

  it("refuses changed pins and damaged cached bodies without replacing them", async () => {
    await apply((await plan()).planId);
    const old = database(db => db.prepare("SELECT * FROM release_checks").get());
    database(db => db.prepare("UPDATE archives SET bytes=? WHERE source=?").run(bytes.get(v2)!, key));
    expect((await plan(1)).entries[0].reason).toBe("GITHUB_INTEGRITY_MISMATCH");
    database(db => db.prepare("UPDATE archives SET digest=?, bytes=NULL").run(sha256(bytes.get(v2)!)));
    expect((await plan(1)).entries[0].reason).toBe("GITHUB_INTEGRITY_MISMATCH");
    expect(database(db => db.prepare("SELECT * FROM release_checks").get())).toEqual(old);
    expect(downloads()).toHaveLength(1);
  });

  it("reports withdrawn, ambiguous, inaccessible and unconfirmed releases distinctly", async () => {
    listing.unshift({ ...listing[0], id: 23 });
    expect((await plan(1)).entries[0].reason).toBe("GITHUB_RELEASE_AMBIGUOUS");
    listing = [];
    expect((await plan(1)).entries[0].reason).toBe("GITHUB_RELEASE_MISSING");
    hook = async () => new Response(never, { status: 401 });
    expect((await plan(1)).entries[0].reason).toBe("GITHUB_ACCESS_DENIED");
    hook = async () => new Response(never, { status: 429 });
    expect((await plan(2)).entries[0].reason).toBe("GITHUB_RATE_LIMIT");
    expect(downloads()).toEqual([]);
  });

  it("preserves successful project diagnostics but never applies a partial review", async () => {
    await projects(first, second);
    const preview = await plan(2);
    expect(preview).toMatchObject({ planId: null, failures: [{ project: "Second", reason: "LOCKFILE_INVALID" }],
      entries: [{ name, status: "DOWNLOAD" }] });
    await pnpm();
    vi.mocked(client.inspectClient).mockRejectedValueOnce(new Error(never));
    expect((await plan(2)).failures).toEqual([{ project: "First", reason: "CLIENT_UNAVAILABLE" }]);
    expect(downloads()).toEqual([]);
  });

  it("accepts an enforce-mode server and invalidates the review when the allowlist changes", async () => {
    await store("server/miopa.config.json", { githubReleases: { [name]: rule } });
    await store("server/miopa.allowlist.json", { packages: {} });
    const preview = await plan();
    await store("server/miopa.allowlist.json", { packages: { public: { generated: [] } } });
    const stale = await runCache(["prepare", ...server, "--apply", preview.planId], root);
    expect(stale.exitCode).toBe(2);
    expect(stale.lines.join()).toContain("plan changed");
    expect(downloads()).toEqual([]);
    const result = await runCache(["prepare", ...server, "--apply", (await plan()).planId], root);
    expect(result.exitCode).toBe(0);
    expect(result.lines.join()).toMatch(/READY.*until .*Offline check completed/);
  });

  it("skips public-only projects even without an installed client", async () => {
    await store(first.lockfile, { lockfileVersion: 3, packages: { "node_modules/other": { version: v2 } } });
    await store("server/miopa.allowlist.json", { packages: {} });
    await rm(path.join(root, "server/miopa.config.json"));
    expect((await plan()).entries).toEqual([]);
    expect(client.inspectClient).not.toHaveBeenCalled();
    expect(fetcher).not.toHaveBeenCalled();
    await store("projects.json", "");
    expect((await plan(2)).error).toContain("projects");
  });

  it("rejects a malformed descriptor and a different lock for the same version", async () => {
    const data = Buffer.from(never);
    hook = async p => p === api + "/1/assets" ? Response.json([asset(v1), asset(v1, true, data)]) :
      p === api + "/assets/200" ? response(data) : undefined;
    expect((await plan(1)).entries[0].reason).toBe("GITHUB_INTEGRITY_MISMATCH");
    hook = undefined;
    await pnpm(v1, sha512(Buffer.of(1)));
    await projects(first, second);
    expect((await apply((await plan()).planId, 1)).entries).toMatchObject([
      { projects: ["First", "Second"], status: "BLOCKED" }
    ]);
    expect((await offline()).summary.packages.MISSING).toBe(2);
    await configure({ onDemand: false });
    listing.push({ ...listing[1], id: 6 });
    expect((await plan(1)).entries[0].reason).toBe("GITHUB_RELEASE_AMBIGUOUS");
  });

  it.each(["history", "lock"])("rejects a %s change during the last listing check", async target => {
    const preview = await plan();
    let reads = 0;
    hook = async route => {
      if (route !== api || ++reads !== 2) return;
      if (target === "lock") await npm(v2);
      else {
        (await ReleaseCache.open(await resolveInspectionBase(root, { "server-dir": "server" }))).close();
        database(db => db.prepare("INSERT INTO release_revisions VALUES(?,1)").run(rule.repository));
      }
    };
    const result = await apply(preview.planId, 2);
    expect(result.error).toMatch(target === "lock" ? /plan changed/ : /Cannot commit/);
    expect(downloads()).toHaveLength(1);
    expect((await offline()).summary.packages.PASS).toBe(0);
  });

  it("rejects a lockfile change during an all-ready application", async () => {
    await apply((await plan()).planId);
    const ready = await plan();
    expect(ready.entries[0].status).toBe("READY");
    hook = async route => { if (route === api) await npm(v2); return undefined; };
    const result = await apply(ready.planId, 2);
    expect(result.error).toMatch(/plan changed/);
    expect(downloads()).toHaveLength(1);
  });

  it("rejects a changed grant during the last check of an all-ready plan", async () => {
    await apply((await plan()).planId);
    const ready = await plan();
    hook = async route => {
      if (route === api) database(db => db.exec("UPDATE release_checks SET expires=expires-1"));
      return undefined;
    };
    expect(await apply(ready.planId, 2)).toMatchObject({ committed: false, error: expect.stringMatching(/plan changed/) });
    expect(downloads()).toHaveLength(1);
  });

  it("does not advertise expired readiness while resolving a later project", async () => {
    await apply((await plan()).planId);
    const expires = Date.now() + 60_000;
    database(db => db.prepare("UPDATE release_checks SET expires=?").run(expires));
    await pnpm(v2);
    await projects(first, second);
    hook = async route => {
      if (route === api + "/2/assets") vi.setSystemTime(expires);
      return undefined;
    };
    expect(await plan(2)).toMatchObject({ planId: null, entries: [
      { version: v1, offlineUntil: null, status: "UNCONFIRMED", reason: "GITHUB_RECHECK" },
      { version: v2, status: "DOWNLOAD" }
    ] });
  });

  it("does not issue a plan after the shared policy expires during the release lookup", async () => {
    const expires = Date.now() + 60_000;
    shared = { schemaVersion: 1, revision: 1, expiresAt: new Date(expires).toISOString(), githubReleases: { [name]: rule } };
    await store("server/miopa.config.json", { mode: "through", sharedPolicy: { repository: "team/settings" } });
    await updatePolicy(await resolveInspectionBase(root, { "server-dir": "server" }));
    hook = async route => {
      if (route === api) vi.setSystemTime(expires);
      return undefined;
    };
    expect(await plan(2)).toMatchObject({ planId: null, entries: [{ status: "UNCONFIRMED", reason: "POLICY_UNAVAILABLE" }] });
    expect(downloads()).toEqual([]);
  });

  it("expires an earlier offline result before reporting the final batch", async () => {
    await apply((await plan()).planId);
    const expires = Date.now() + 60_000;
    database(db => db.prepare("UPDATE release_checks SET expires=?").run(expires));
    await pnpm(v2);
    await projects(first, second);
    const preview = await plan();
    const inspect = GitHubCheck.prototype.inspect;
    vi.spyOn(GitHubCheck.prototype, "inspect").mockImplementation(async function (this: GitHubCheck, ...args) {
      if (args[1] === v2) vi.setSystemTime(expires);
      return inspect.call(this, ...args);
    });
    expect(await apply(preview.planId, 2)).toMatchObject({ committed: true, planId: null, entries: [
      { version: v1, status: "UNCONFIRMED", reason: "GITHUB_RECHECK", offline: "ERROR", offlineUntil: null },
      { version: v2, status: "READY", offline: "PASS" }
    ] });
  });

  it("aborts a new download if an existing grant expires inside the transaction", async () => {
    await apply((await plan()).planId);
    const expires = Date.now() + 60_000;
    database(db => db.prepare("UPDATE release_checks SET expires=?").run(expires));
    await pnpm(v2);
    await projects(first, second);
    const preview = await plan();
    expect(preview.entries).toMatchObject([{ status: "READY" }, { status: "DOWNLOAD" }]);
    const grant = ReleaseAccess.prototype.confirmInTransaction;
    vi.spyOn(ReleaseAccess.prototype, "confirmInTransaction").mockImplementationOnce(function (this: ReleaseAccess, ...args) {
      grant.call(this, ...args);
      vi.setSystemTime(expires);
    });
    expect((await apply(preview.planId, 2)).error).toMatch(/Cannot commit/);
    database(db => {
      for (const table of ["archives", "metadata", "release_checks"]) {
        expect(db.prepare("SELECT version FROM " + table).all()).toEqual([{ version: v1 }]);
      }
    });
  });

  it.each([
    ["expires", 3_600_000], ["starts in the future after a clock rollback", -1]
  ] as const)("rolls back a grant if its offline window %s during the write", async (_, offset) => {
    await configure({ offlineGraceHours: 1 });
    const grant = ReleaseAccess.prototype.confirmInTransaction;
    vi.spyOn(ReleaseAccess.prototype, "confirmInTransaction").mockImplementationOnce(function (this: ReleaseAccess, ...args) {
      grant.call(this, ...args);
      vi.setSystemTime(args[3] + offset);
    });
    expect((await apply((await plan()).planId, 2)).error).toMatch(/Cannot commit/);
    database(db => {
      expect(db.prepare("SELECT * FROM archives").all()).toEqual([]);
      expect(db.prepare("SELECT * FROM release_checks").all()).toEqual([]);
    });
  });

  it("rolls back both versions and their metadata if a later grant fails", async () => {
    await projects(first, second);
    await pnpm(v2);
    const grant = ReleaseAccess.prototype.confirmInTransaction;
    vi.spyOn(ReleaseAccess.prototype, "confirmInTransaction").mockImplementation(function (this: ReleaseAccess, ...args) {
      if (args[2] === v2) throw new Error(never);
      return grant.call(this, ...args);
    });
    const result = await apply((await plan()).planId, 2);
    expect(result.error).toMatch(/Cannot commit/);
    database(db => {
      for (const table of ["archives", "release_checks", "retention", "metadata"]) {
        expect(db.prepare("SELECT * FROM " + table).all()).toEqual([]);
      }
    });
  });

  it("reports a committed batch even if the final verification throws", async () => {
    vi.spyOn(GitHubCheck.prototype, "inspect").mockRejectedValueOnce(new Error(never));
    const result = await apply((await plan()).planId, 2);
    expect(result).toMatchObject({ committed: true, apply: true, planId: null, error: expect.stringMatching(/offline readiness/) });
    expect((await offline()).summary.packages.PASS).toBe(1);
  });

  it.each(["withdrawn", "expired"])("reports %s access after commit, without relying on its staging data", async event => {
    const inspect = GitHubCheck.prototype.inspect;
    vi.spyOn(GitHubCheck.prototype, "inspect").mockImplementationOnce(async function (this: GitHubCheck, ...args) {
      database(db => db.exec(event === "withdrawn" ? "UPDATE archives SET bytes=NULL" : "UPDATE release_checks SET expires=0"));
      return inspect.call(this, ...args);
    });
    const current = await apply((await plan()).planId, event === "withdrawn" ? 1 : 2);
    expect(current.committed).toBe(true);
    expect(current.entries[0]).toMatchObject({ offlineUntil: null,
      status: event === "withdrawn" ? "BLOCKED" : "UNCONFIRMED", offline: event === "withdrawn" ? "MISSING" : "ERROR" });
  });

  it("requires one plan mode and a trusted, unique list, with no raw exception output", async () => {
    for (const args of [[], ["--apply"], ["--apply", never], ["--plan", "--apply", "0".repeat(64)],
      ["--plan", "--plan"], ["--keep-latest", "1", "--plan"]]) expect((await command(args, 2)).error).toMatch(/prepare/);
    expect((await runCache(["prepare", "--plan"], root)).exitCode).toBe(2);
    const text = await runCache(["prepare", ...server, "--plan"], root);
    expect(text.lines.join()).toMatch(/DOWNLOAD @team\/widget@1.0.0.*--apply [a-f0-9]{64}/);
    await projects(first, first);
    expect((await plan(2)).error).toContain("projects");
    await store("server/miopa.config.json", never);
    expect((await plan(2)).error).toContain("configuration");
  });
});
