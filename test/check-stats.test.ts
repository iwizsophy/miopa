import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { runCheck } from "../src/check";
import { resolveInspectionBase } from "../src/config";
import * as client from "../src/doctor-client";
import { releasePolicies } from "../src/github-release-policy";
import { ReleaseCache, sha256 } from "../src/release-cache";
import { distribution } from "./distribution-fixture";

const fresh = ["--verify-archives", "--fresh-github"];
const team = ["--projects", "projects.json"];
const common = ["--server-dir", "server"];
const gate = "http://127.0.0.1:4873/";
const version = "1.0.0";
const projects = ["a", "b", "c", "d", "e"];
let root: string;
let data: Awaited<ReturnType<typeof distribution>>;
let beforeClient: ((name: string) => Promise<void>) | undefined;
const json = (file: string, input: object) => writeFile(path.join(root, file), JSON.stringify(input));
const config = (dir: string, extra = {}) => json(dir + "/miopa.config.json", {
  mode: "through", githubReleases: { lib: { ...data.release, ...extra } }
});
const lock = (dir: string, integrity = data.integrity) => json(dir + "/package-lock.json", {
  lockfileVersion: 3, packages: { "node_modules/lib": { version, integrity } }
});
const list = (...names: string[]) => json("projects.json", {
  projects: names.map(name => ({ name, lockfile: name + "/package-lock.json" }))
});
async function report(exitCode: number, ...args: string[]) {
  const result = await runCheck([...args, "--stats", "--json"], root);
  expect(result.exitCode, result.lines.join()).toBe(exitCode);
  expect(result.lines[0]).not.toMatch(/SECRET|miopa-stats-|https?:|node_modules/);
  return JSON.parse(result.lines[0]);
}

beforeEach(async () => {
  root = await mkdtemp(path.join(os.tmpdir(), "miopa-stats-"));
  for (const key of Object.keys(process.env)) if (key.startsWith("MIOPA_")) vi.stubEnv(key, undefined);
  vi.stubEnv("GH_TOKEN", "SECRET");
  vi.stubEnv("MIOPA_RELEASE_CACHE_DIR", path.join(root, "cache"));
  vi.stubEnv("MIOPA_POLICY_CACHE_DIR", path.join(root, "policy"));
  vi.spyOn(os, "homedir").mockReturnValue(path.join(root, "home"));
  beforeClient = undefined;
  vi.spyOn(client, "inspectClient").mockImplementation(async (dir, manager = "npm") => {
    await beforeClient?.(path.basename(dir));
    const settings = { registry: gate };
    return { root: dir, manager, origins: new Map(), registries: client.clientRegistries(settings, manager), settings,
      lockDirs: [dir], manifests: [], ignoredConfigs: [], version: async () => "12.0.0" };
  });
  data = await distribution(root, "lib");
  await mkdir(path.join(root, "server"));
  await config("server");
  for (const name of projects) {
    await mkdir(path.join(root, name));
    await lock(name);
  }
  await list(...projects);
});

afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  await rm(root, { recursive: true, force: true });
});

it("checks five clients independently with one listing, one metadata file and one archive", async () => {
  const file = path.join(data.directory, "tool-1.0.0.tgz");
  const result = await report(0, ...team, ...common, ...fresh);
  expect(result.summary.packages.PASS).toBe(5);
  expect(result.stats).toMatchObject({
    reusedLockfiles: 4, reusedVerifications: 4,
    github: { requests: 4, releasePages: 1, assetPages: 1, metadata: 1, archives: 1,
      metadataBytes: (await readFile(file + ".metadata.json")).length, archiveBytes: (await readFile(file)).length }
  });
  expect(client.inspectClient).toHaveBeenCalledTimes(5);
  expect(data.paths).toHaveLength(4);
  expect(await readdir(root)).not.toContain("cache");
  const { total, ...phases } = result.stats.timingsMs;
  expect(Object.keys(phases).sort()).toEqual(["clients", "lockfiles", "policy", "setup", "verification"]);
  expect(total).toBeGreaterThan(0);
  const values = Object.values(phases) as number[];
  expect(values.every(n => n >= 0)).toBe(true);
  expect(values.reduce((a, b) => a + b, 0)).toBeCloseTo(total, 1);

  // Reuse is independent of --stats and never extends into another check.
  const next = await runCheck([...team, ...common, "--verify-archives", "--json"], root);
  expect(JSON.parse(next.lines[0])).not.toHaveProperty("stats");
  expect(data.paths).toHaveLength(8);
});

it("does not fetch archive bodies when checking listings or working offline", async () => {
  const result = await report(0, ...team, ...common, "--fresh-github");
  expect(result.summary.packages.REMOTE).toBe(5);
  expect(result.stats.github).toMatchObject({ requests: 2, archives: 0, metadata: 0, archiveBytes: 0 });
  const offline = await report(1, ...team, ...common, "--offline");
  expect(offline.stats.github.requests).toBe(0);
  expect(offline.summary.packages.MISSING).toBe(5);
  expect(offline.issues[0].suggestions.join(" ")).toContain("miopa cache prepare --projects <file> --plan");
  const text = await runCheck([...team, ...common, "--fresh-github", "--stats"], root);
  expect(text.lines.join()).toMatch(/GitHub Releases:.*archives=0.*Reused:.*lockfiles=4.*Elapsed \(ms\):.*total=/);
  const single = await report(0, ...common, "--lockfile", "a/package-lock.json", ...fresh);
  expect(single.stats).toMatchObject({ github: { archives: 1 }, reusedLockfiles: 0, reusedVerifications: 0 });
  expect(client.inspectClient).toHaveBeenLastCalledWith(path.join(root, "a"), "npm");
});

it("leaves a conflicting fifth lock blocked and never treats a failed comparison as reusable", async () => {
  const bad = "sha512-" + Buffer.alloc(64).toString("base64");
  await lock("e", bad);
  const mixed = await report(1, ...team, ...common, ...fresh);
  expect(mixed.projects.map((p: { status: string }) => p.status)).toEqual(["OK", "OK", "OK", "OK", "FAIL"]);
  expect(mixed.summary.packages).toMatchObject({ PASS: 4, BLOCK: 1 });
  expect(mixed.stats).toMatchObject({ reusedVerifications: 3, reusedLockfiles: 3, github: { archives: 2 } });
  await lock("d", bad);
  const rejected = await report(1, ...team, ...common, ...fresh);
  expect(rejected.stats.github.archives).toBe(3);
  expect(rejected.summary.packages.BLOCK).toBe(2);
});

it("keeps listings, archive results and transfers separate for different credentials", async () => {
  beforeClient = async dir => { vi.stubEnv("GH_TOKEN", dir === "e" ? "SECRET-2" : "SECRET-1"); };
  const result = await report(0, ...team, ...common, ...fresh);
  expect(result.stats).toMatchObject({ reusedVerifications: 3, github: {
    requests: 8, releasePages: 2, assetPages: 2, archives: 2, metadata: 2
  } });
});

it("checks policy, evidence and the actual retained copy even after successful verification", async () => {
  await list("a", "b", "c", "d");
  await config("a");
  await config("b", { requireAttestation: true });
  await config("c", { versionRange: "2.x" });
  await config("d");
  const options = await resolveInspectionBase(root, { "server-dir": "d" });
  const rule = releasePolicies(options.githubReleases).get("lib")!;
  const cache = await ReleaseCache.open(options);
  try {
    const digest = sha256(await readFile(path.join(data.directory, "tool-1.0.0.tgz")));
    cache.activate(rule);
    cache.stage(version, digest, Buffer.from("corrupt"));
    cache.commit(rule, new Map([[version, digest]]));
  } finally { cache.close(); }
  const result = await report(1, ...team, ...fresh);
  expect(result.projects).toMatchObject([
    { status: "OK" }, { status: "OK" },
    { packages: [{ reasonCode: "GITHUB_POLICY_BLOCK" }] },
    { packages: [{ reasonCode: "GITHUB_INTEGRITY_MISMATCH" }] }
  ]);
  expect(data.verify).toHaveBeenCalledOnce();
  expect(result.stats).toMatchObject({ reusedVerifications: 1, github: { archives: 2 } });
  data.state.immutable = false;
  const missing = await report(1, ...team, ...fresh);
  expect(missing.projects[1].packages[0].reasonCode).toBe("GITHUB_ATTESTATION_MISSING");
});

it("counts redirects and partial bytes without reusing a truncated archive", async () => {
  const original = vi.mocked(fetch).getMockImplementation()!;
  const location = "https://release-assets.githubusercontent.com/temporary";
  const incomplete = new Uint8Array([1, 2, 3]);
  let redirect = true;
  vi.mocked(fetch).mockImplementation(async (url, init) => {
    if (redirect && String(url).endsWith("/assets/11")) {
      redirect = false;
      return new Response(null, { status: 302, headers: { location } });
    }
    if (String(url) === location) return new Response(incomplete);
    return original(url, init);
  });
  const result = await report(1, ...team, ...common, ...fresh);
  expect(result.projects[0].packages[0].reasonCode).toBe("GITHUB_INTEGRITY_MISMATCH");
  expect(result.summary).toMatchObject({ ok: 4, failed: 1 });
  const size = (await readFile(path.join(data.directory, "tool-1.0.0.tgz"))).length;
  expect(result.stats).toMatchObject({ reusedVerifications: 3, github: {
    requests: 6, archives: 2, metadata: 1, archiveBytes: size + incomplete.byteLength
  } });
});

it("retries an unavailable attestation on the next project before sharing a successful result", async () => {
  await config("server", { requireAttestation: true });
  beforeClient = async dir => { data.state.unavailable = dir === "a"; };
  const result = await report(2, ...team, ...common, ...fresh);
  expect(result.projects[0].packages[0].reasonCode).toBe("GITHUB_ATTESTATION_UNAVAILABLE");
  expect(result.summary).toMatchObject({ ok: 4, errors: 1 });
  expect(data.verify).toHaveBeenCalledTimes(2);
  expect(result.stats).toMatchObject({ reusedVerifications: 3, github: { archives: 1, metadata: 1 } });
});

it("retries a failed metadata read on the next project and counts attempted transfers", async () => {
  const original = vi.mocked(fetch).getMockImplementation()!;
  let fail = true;
  vi.mocked(fetch).mockImplementation(async (url, init) => {
    if (fail && String(url).endsWith("/assets/12")) {
      fail = false;
      return new Response(null, { status: 503 });
    }
    return original(url, init);
  });
  const result = await report(2, ...team, ...common, ...fresh);
  expect(result.summary).toMatchObject({ ok: 4, errors: 1 });
  expect(result.stats).toMatchObject({ reusedVerifications: 3, github: { archives: 2, metadata: 2 } });
});

it("reopens listed files before reuse and never shares a parse between formats", async () => {
  await json("projects.json", { projects: [
    { name: "early", lockfile: "a/package-lock.json" },
    { name: "format", lockfile: "a/pnpm-lock.yaml" },
    { name: "late", lockfile: "a/package-lock.json" }
  ] });
  await writeFile(path.join(root, "a/pnpm-lock.yaml"), await readFile(path.join(root, "a/package-lock.json")));
  beforeClient = async () => { await writeFile(path.join(root, "a/package-lock.json"), "{"); };
  const result = await report(2, ...team, ...common, ...fresh);
  expect(result.projects).toMatchObject([{ status: "OK" }, { reasonCode: "LOCKFILE_INVALID" }, { reasonCode: "LOCKFILE_INVALID" }]);
  expect(result.stats.reusedLockfiles).toBe(0);
  expect(client.inspectClient).toHaveBeenCalledOnce();
});

it("reports zero requests when option validation fails", async () => {
  const result = await report(2, "--stats");
  expect(result.stats.github.requests).toBe(0);
  expect(result.reasonCode).toBe("INVALID_OPTIONS");
  expect(client.inspectClient).not.toHaveBeenCalled();
});
