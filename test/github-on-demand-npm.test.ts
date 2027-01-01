import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { create } from "tar";
import { expect, it, vi } from "vitest";

import { resolveStartCommandOptions } from "../src/config";
import { runGenerateMetadata } from "../src/release-metadata";
import { createServer } from "../src/server";
import { probe } from "../src/status-probe";

const ui = "@company/ui";
const api = "@company/api";
const core = "@framework/core";
const common = "@company/common";

async function makeRelease(root: string, id: number, name: string, version: string, dependencies = {}) {
  const cwd = await mkdtemp(path.join(root, "pack-"));
  await mkdir(path.join(cwd, "package"));
  await writeFile(path.join(cwd, "package/package.json"), JSON.stringify({ name, version, dependencies }));
  const file = path.join(cwd, name.split("/")[1] + "-" + version + ".tgz");
  await create({ cwd, gzip: true, file }, ["package/package.json"]);
  const bytes = await readFile(file);
  const asset = {
    id: 100 + id, state: "uploaded", name: name.split("/")[1] + "-" + version + ".tgz",
    size: bytes.length, digest: "sha256:" + createHash("sha256").update(bytes).digest("hex")
  };
  const metadata = await readFile(await runGenerateMetadata([file], cwd));
  const json = { id: 200 + id, state: "uploaded", name: asset.name + ".metadata.json",
    size: metadata.length, digest: "sha256:" + createHash("sha256").update(metadata).digest("hex") };
  const tag = { id, tag_name: "v" + version, draft: false, prerelease: false, assets: [asset, json] };
  return { name, version, bytes, asset, tag, metadata, json, endpoint: "/repos/" + name.slice(1) + "/releases" };
}

function clientOptions(cwd: string) {
  const inherited = Object.entries(process.env).filter(([key]) =>
    !/^(XDG_(CONFIG|DATA|CACHE|STATE)_HOME$|npm_config_|pnpm_|GH_TOKEN$|GITHUB_TOKEN$|HOME$|USERPROFILE$|LOCALAPPDATA$)/i.test(key));
  const env = {
    ...Object.fromEntries(inherited), HOME: cwd, USERPROFILE: cwd, LOCALAPPDATA: cwd,
    XDG_CONFIG_HOME: cwd, XDG_DATA_HOME: cwd, XDG_CACHE_HOME: cwd, XDG_STATE_HOME: cwd,
    CI: "true", NO_UPDATE_NOTIFIER: "1", npm_config_update_notifier: "false",
    npm_config_cache: path.join(cwd, "cache"), npm_config_fetch_retries: "0",
    npm_config_userconfig: path.join(cwd, "user.npmrc"), npm_config_globalconfig: path.join(cwd, "global.npmrc")
  };
  return { cwd, env, windowsHide: true };
}

function runNpm(cwd: string, args: string[]) {
  const npm = process.platform === "win32" ? process.execPath : "npm";
  const prefix = process.platform === "win32"
    ? [process.env.npm_execpath || path.resolve(path.dirname(process.execPath), "node_modules/npm/bin/npm-cli.js")] : [];
  return promisify(execFile)(npm, [...prefix, ...args], clientOptions(cwd));
}

async function install(manager: "npm" | "pnpm", cwd: string, registry: string, mode: "solve" | "frozen" | "offline" = "solve") {
  const frozen = mode !== "solve";
  const flags = ["--registry", registry, "--ignore-scripts"];
  if (mode === "offline") flags.push("--offline");
  if (manager === "pnpm") {
    await promisify(execFile)(process.execPath, [
      require.resolve("pnpm/bin/pnpm.mjs"), "install", ...flags, "--store-dir", path.join(cwd, "store"),
      frozen ? "--frozen-lockfile" : "--no-frozen-lockfile"
    ], clientOptions(cwd));
    return;
  }
  await runNpm(cwd, [frozen ? "ci" : "install", ...flags, "--no-audit", "--no-fund"]);
}

function checkTree(cwd: string) {
  const consumer = createRequire(path.join(cwd, "package.json"));
  for (const [parent, expected] of [[ui, "1.6.0"], [api, "2.1.0"]]) {
    const fromParent = createRequire(consumer.resolve(parent + "/package.json"));
    const coreFile = fromParent.resolve(core + "/package.json");
    expect(fromParent(coreFile).version).toBe(expected);
    expect(createRequire(coreFile)(common + "/package.json").version).toBe("1.0.0");
  }
}

function serveReleases(releases: Awaited<ReturnType<typeof makeRelease>>[], policy?: () => object) {
  const assetLookups: string[] = [];
  const jsonDownloads: string[] = [];
  const downloads: string[] = [];
  const unexpected: string[] = [];
  vi.stubGlobal("fetch", async (input: URL, init: RequestInit) => {
    const url = new URL(input);
    if (url.origin === "https://api.github.com" && new Headers(init.headers).get("authorization") === "Bearer fixture-token") {
      if (policy && url.pathname === "/repos/team/policy/contents/miopa.policy.json") return Response.json(policy());
      const catalog = releases.filter(release => url.pathname === release.endpoint);
      if (catalog.length) return Response.json(catalog.map(release => release.tag));
      for (const release of releases) {
        if (url.pathname === release.endpoint + "/" + release.tag.id + "/assets") {
          assetLookups.push(release.name + "@" + release.version);
          return Response.json(release.tag.assets);
        }
        if (url.pathname === release.endpoint + "/assets/" + release.json.id) {
          jsonDownloads.push(release.name + "@" + release.version);
          return new Response(new Uint8Array(release.metadata));
        }
        if (url.pathname === release.endpoint + "/assets/" + release.asset.id) {
          downloads.push(release.name + "@" + release.version);
          return new Response(new Uint8Array(release.bytes));
        }
      }
    }
    unexpected.push(url.origin + url.pathname);
    throw new Error("Unexpected registry or GitHub request");
  });
  return { assetLookups, jsonDownloads, downloads, unexpected };
}

it.each(["npm", "pnpm"] as const)("%s rejects a frozen suspended dependency but installs the previous permitted version on a clean solve", async manager => {
  const root = await mkdtemp(path.join(os.tmpdir(), "miopa-pause-"));
  let app: Awaited<ReturnType<typeof createServer>> | undefined;
  try {
    vi.stubEnv("HOME", root);
    vi.stubEnv("USERPROFILE", root);
    vi.stubEnv("GH_TOKEN", "fixture-token");
    vi.stubEnv("MIOPA_RELEASE_CACHE_DIR", path.join(root, "gate-cache"));
    vi.stubEnv("MIOPA_POLICY_CACHE_DIR", path.join(root, "policy-cache"));
    // The server schedules its first refresh during startup. Anchor both
    // sides of that boundary to the same clock, even after a host clock step.
    const checked = Date.now();
    const clock = vi.spyOn(Date, "now").mockReturnValue(checked);
    const releases = await Promise.all(["1.0.0", "1.1.0"].map((v, i) => makeRelease(root, i + 1, core, v)));
    let revision = 1;
    const { downloads, unexpected } = serveReleases(releases, () => ({
      schemaVersion: 1, revision, githubReleases: {
        [core]: { repository: "framework/core", assetPattern: "core-*.tgz", versionRange: "1.x", onDemand: true }
      }, ...(revision === 2 && { suspendedVersions: { [core]: { "1.1.0": { reason: "Defect" } } } })
    }));
    const options = await resolveStartCommandOptions(["--mode", "through"], root);
    const sharedPolicy = { repository: "team/policy", refreshMinutes: 1 };
    app = await createServer({ ...options, sharedPolicy });
    const responses: { url: string; status: number }[] = [];
    app.addHook("onResponse", async (request, reply) => {
      responses.push({ url: request.url, status: reply.statusCode });
    });
    const registry = await app.listen({ host: "127.0.0.1", port: 0 });
    const status = () => probe({ ...options, sharedPolicy, host: "127.0.0.1", port: Number(new URL(registry).port) });
    const file = manager === "npm" ? "package-lock.json" : "pnpm-lock.yaml";
    const fresh = async () => {
      const dir = await mkdtemp(path.join(root, "client-"));
      await writeFile(path.join(dir, "package.json"), JSON.stringify({ private: true, dependencies: { [core]: "^1.0.0" } }));
      return dir;
    };
    const installed = async (dir: string) => JSON.parse(await readFile(path.join(dir, "node_modules", core, "package.json"), "utf8")).version;
    const first = await fresh();
    await install(manager, first, registry);
    expect(await installed(first)).toBe("1.1.0");
    const lock = await readFile(path.join(first, file), "utf8");
    const control = await fresh();
    await writeFile(path.join(control, file), lock);
    responses.length = 0;
    await install(manager, control, registry, "frozen");
    expect(await installed(control)).toBe("1.1.0");
    const archive = responses.find(r => r.url.endsWith(".tgz") && r.status === 200);
    expect(archive, JSON.stringify(responses)).toBeDefined();
    const replay = await fresh();
    await writeFile(path.join(replay, file), lock);
    downloads.length = 0;
    revision++;
    const due = checked + sharedPolicy.refreshMinutes * 60_000;
    clock.mockReturnValue(due - 1);
    expect((await app.inject(archive!.url)).statusCode).toBe(200);
    expect(await status()).toMatchObject({ delivery: "ACTIVE", revision: 1, checked });
    clock.mockReturnValue(due);
    expect(await status()).toMatchObject({ delivery: "REFRESH_DUE", revision: 1 });
    responses.length = 0;
    const error = await install(manager, replay, registry, "frozen").then(() => undefined, (e: Error & { code?: number }) => e);
    const active = await status();
    const installedVersion = await installed(replay).catch(e => {
      if (e.code !== "ENOENT") throw e;
      return null;
    });
    const trace = JSON.stringify({ manager, store: "empty", active, responses, installedVersion,
      exit: error ? error.code : 0 });
    expect(error?.code, trace).toBeGreaterThan(0);
    expect(active, trace).toMatchObject({ delivery: "ACTIVE", revision: 2, checked: due, suspendedCount: 1 });
    expect(installedVersion, trace).toBeNull();
    expect(error?.message, trace).toMatch(manager === "npm" ? /E404/ : /ERR_PNPM_(TARBALL_URL_MISMATCH|FETCH_404)/);
    // pnpm may reject metadata without fetching the tarball. Also exercise
    // the exact previously permitted URL, independently of the client's store.
    expect(responses.some(r => r.url.endsWith(".tgz") && r.status === 200), trace).toBe(false);
    expect((await app.inject(archive!.url)).statusCode, trace).toBe(404);
    expect(await readFile(path.join(replay, file), "utf8")).toBe(lock);

    // A raw client can restore a withdrawn version from its own store without
    // making a request. Prove the source by removing the installed tree first.
    await rm(path.join(control, "node_modules"), { recursive: true, maxRetries: 4 });
    responses.length = 0;
    await install(manager, control, registry, "offline");
    expect(await installed(control)).toBe("1.1.0");
    expect(responses).toEqual([]);

    const solved = await fresh();
    await install(manager, solved, registry);
    expect(await installed(solved)).toBe("1.0.0");
    expect(downloads).not.toContain(core + "@1.1.0");
    expect(unexpected).toEqual([]);
  } finally {
    await app?.close();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    await rm(root, { recursive: true, force: true });
  }
}, 60_000);

it("lists paired versions with npm view before fresh name-only and pinned installs", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "miopa-view-"));
  let app: Awaited<ReturnType<typeof createServer>> | undefined;
  try {
    vi.stubEnv("HOME", root);
    vi.stubEnv("USERPROFILE", root);
    vi.stubEnv("GH_TOKEN", "fixture-token");
    vi.stubEnv("MIOPA_RELEASE_CACHE_DIR", path.join(root, "gate-cache"));
    const releases = await Promise.all(["1.0.0", "1.1.0", "1.2.0"].map((version, i) => makeRelease(root, i + 1, core, version)));
    const { jsonDownloads, downloads, unexpected } = serveReleases(releases);
    await writeFile(path.join(root, "miopa.config.json"), JSON.stringify({ githubReleases: {
      [core]: { repository: "framework/core", assetPattern: "core-*.tgz", versionRange: "1.x", onDemand: true, keepLatest: 1 }
    } }));
    app = await createServer(await resolveStartCommandOptions(["--mode", "through"], root));
    const registry = await app.listen({ host: "127.0.0.1", port: 0 });
    expect(downloads).toEqual([core + "@1.2.0"]);
    jsonDownloads.length = 0;
    downloads.length = 0;
    const view = await mkdtemp(path.join(root, "view-"));
    const listing = await runNpm(view, ["view", core, "versions", "--json", "--registry", registry]);
    expect(JSON.parse(listing.stdout).sort()).toEqual(["1.0.0", "1.1.0", "1.2.0"]);
    expect(jsonDownloads.sort()).toEqual([core + "@1.0.0", core + "@1.1.0"]);
    expect(downloads).toEqual([]);
    jsonDownloads.length = 0;
    for (const [spec, expected] of [[core, "1.2.0"], [core + "@1.1.0", "1.1.0"]]) {
      const dir = await mkdtemp(path.join(root, "consumer-"));
      await writeFile(path.join(dir, "package.json"), '{"private":true}');
      await runNpm(dir, ["install", spec, "--registry", registry, "--ignore-scripts", "--no-package-lock", "--no-audit", "--no-fund"]);
      const installed = JSON.parse(await readFile(path.join(dir, "node_modules", core, "package.json"), "utf8"));
      expect(installed.version).toBe(expected);
    }
    expect(jsonDownloads).toEqual([]);
    expect(downloads).toEqual([core + "@1.1.0"]);

    // The old version was evicted by keepLatest. Lock it while it is listed,
    // then remove only the archive and replay with an empty npm cache.
    const writer = await mkdtemp(path.join(root, "lock-"));
    const manifest = JSON.stringify({ private: true, dependencies: { [core]: "1.1.0" } });
    await writeFile(path.join(writer, "package.json"), manifest);
    await runNpm(writer, ["install", "--package-lock-only", "--registry", registry, "--no-audit", "--no-fund", "--ignore-scripts"]);
    const lock = await readFile(path.join(writer, "package-lock.json"), "utf8");
    const locked = JSON.parse(lock).packages["node_modules/" + core];
    expect(locked.version).toBe("1.1.0");
    const replay = await mkdtemp(path.join(root, "deleted-"));
    await writeFile(path.join(replay, "package.json"), manifest);
    await writeFile(path.join(replay, "package-lock.json"), lock);
    releases[1].tag.assets = [releases[1].json];
    downloads.length = 0;
    await expect(install("npm", replay, registry, "frozen")).rejects.toMatchObject({ stderr: expect.stringContaining("E404") });
    expect(await readFile(path.join(replay, "package-lock.json"), "utf8")).toBe(lock);
    const now = await runNpm(replay, ["view", core, "versions", "--json", "--registry", registry]);
    expect(JSON.parse(now.stdout).sort()).toEqual(["1.0.0", "1.2.0"]);
    expect(downloads).toEqual([]);
    expect(unexpected).toEqual([]);
  } finally {
    await app?.close();
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    await rm(root, { recursive: true, force: true });
  }
}, 60_000);

it.each([
  { manager: "npm", format: "miopa" },
  { manager: "npm", format: "archive-only" },
  { manager: "npm", format: "standard" },
  { manager: "pnpm", format: "miopa" }
] as const)("$manager replays both locked majors with $format paths after a cold restart and a newer release", async ({ manager, format }) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "miopa-on-demand-" + manager + "-"));
  let app: Awaited<ReturnType<typeof createServer>> | undefined;
  try {
    vi.stubEnv("HOME", root);
    vi.stubEnv("USERPROFILE", root);
    expect(os.homedir()).toBe(root);
    vi.stubEnv("GH_TOKEN", "fixture-token");
    const releases = await Promise.all([
      makeRelease(root, 1, ui, "3.0.0", { [core]: "^1.0.0" }),
      makeRelease(root, 2, api, "2.0.0", { [core]: "^2.0.0" }),
      makeRelease(root, 3, core, "1.6.0", { [common]: "^1.0.0" }),
      makeRelease(root, 4, core, "2.1.0", { [common]: "^1.0.0" }),
      makeRelease(root, 5, common, "1.0.0")
    ]);
    const selected = [...releases];
    releases.push(await makeRelease(root, 7, core, "1.2.0", { [common]: "^1.0.0" }));
    if (format === "archive-only") {
      for (const release of releases) release.tag.assets = [release.asset];
    }
    const { assetLookups, jsonDownloads, downloads, unexpected } = serveReleases(releases);
    const rules = Object.fromEntries([ui, api, core, common].map(name => [name, {
      repository: name.slice(1), assetPattern: "*.tgz", keepLatest: 1, onDemand: true,
      versionRange: name === core ? "1.x || 2.x" : "*"
    }]));
    await writeFile(path.join(root, "miopa.config.json"), JSON.stringify({ githubReleases: rules }));
    await writeFile(path.join(root, "miopa.allowlist.json"), '{"packages":{}}');
    const options = await resolveStartCommandOptions(["--config", "miopa.config.json", "--mode", "enforce"], root);
    const manifest = JSON.stringify({ name: "consumer", private: true, dependencies: { [ui]: "3.0.0", [api]: "2.0.0" } });
    const first = await mkdtemp(path.join(root, "install-"));
    await writeFile(path.join(first, "package.json"), manifest);
    vi.stubEnv("MIOPA_RELEASE_CACHE_DIR", path.join(root, "initial-cache"));
    app = await createServer(options);
    const registry = await app.listen({ host: "127.0.0.1", port: 0 });
    expect(downloads).not.toContain(core + "@1.6.0");
    await install(manager, first, registry);
    checkTree(first);
    if (format === "archive-only") {
      expect(jsonDownloads).toEqual([]);
      expect(downloads).toContain(core + "@1.2.0");
    } else {
      expect(jsonDownloads).toContain(core + "@1.2.0");
      expect(downloads).not.toContain(core + "@1.2.0");
      expect(downloads.filter(name => name === core + "@1.6.0")).toHaveLength(1);
    }

    const lockfile = manager === "npm" ? "package-lock.json" : "pnpm-lock.yaml";
    const generatedLock = await readFile(path.join(first, lockfile), "utf8");
    const npmLock = manager === "npm" ? JSON.parse(generatedLock) : undefined;
    const packages = npmLock?.packages;
    const paths: string[] = [];
    for (const release of selected) {
      const digest = createHash("sha512").update(release.bytes).digest();
      const integrity = "sha512-" + digest.toString("base64");
      if (manager === "pnpm") {
        expect(generatedLock).toContain(integrity);
        continue;
      }
      const key = Object.keys(packages).find(location =>
        location.endsWith("node_modules/" + release.name) && packages[location].version === release.version);
      expect(key, release.name + "@" + release.version).toBeDefined();
      const pathname = "/" + release.name + "/-/miopa-local/" + release.version + "/" + digest.toString("base64url") + ".tgz";
      expect(packages[key!].resolved).toBe(new URL(pathname, registry).href);
      expect(packages[key!].integrity).toBe(integrity);
      // Model an existing registry lock routed to this gate. Only the URL
      // changes in this fixture; keep npm's exact integrity and dependency tree.
      if (format === "standard") {
        const standard = "/" + release.name + "/-/" + release.asset.name;
        packages[key!].resolved = new URL(standard, registry).href;
        paths.push(standard);
      } else paths.push(pathname);
    }
    const lock = format === "standard" ? JSON.stringify(npmLock, null, 2) + "\n" : generatedLock;
    await app.close();
    app = undefined;

    // This version now satisfies the UI dependency, but the lock still requires 1.6.0.
    releases.push(await makeRelease(root, 6, core, "1.7.0", { [common]: "^1.0.0" }));
    const replay = await mkdtemp(path.join(root, "ci-"));
    await writeFile(path.join(replay, "package.json"), manifest);
    await writeFile(path.join(replay, lockfile), lock);
    vi.stubEnv("MIOPA_RELEASE_CACHE_DIR", path.join(root, "cold-cache"));
    downloads.length = 0;
    app = await createServer(options);
    const requests: string[] = [];
    app.addHook("onRequest", async request => { requests.push(request.url); });
    await app.listen({ host: "127.0.0.1", port: Number(new URL(registry).port) });
    expect(downloads).not.toContain(core + "@1.6.0");
    assetLookups.length = 0;
    jsonDownloads.length = 0;
    await install(manager, replay, registry, "frozen");
    checkTree(replay);
    expect(await readFile(path.join(replay, lockfile), "utf8")).toBe(lock);
    expect(downloads).toContain(core + "@1.6.0");
    expect(downloads).not.toContain(core + "@1.2.0");
    expect(downloads).not.toContain(core + "@1.7.0");
    if (manager === "npm") {
      expect(requests).toEqual(expect.arrayContaining(paths));
      expect(requests.filter(url => !url.endsWith(".tgz"))).toEqual([]);
      expect(assetLookups).toEqual([core + "@1.6.0"]);
      expect(jsonDownloads).toEqual(format === "archive-only" ? [] : [core + "@1.6.0"]);
    } else {
      // pnpm may also request the packument for a frozen install. Distinguish
      // discovery by the gate from a client request for the newer archive.
      expect(requests.some(url => url.includes("/-/miopa-local/1.6.0/"))).toBe(true);
      expect(requests.some(url => url.includes("/-/miopa-local/1.7.0/"))).toBe(false);
    }
    expect(unexpected).toEqual([]);
  } finally {
    await app?.close();
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    await rm(root, { recursive: true, force: true });
  }
}, 60_000);
