import { createHash, randomInt } from "node:crypto";
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { releaseCacheFile } from "../src/release-cache";
import { gunzipSync } from "node:zlib";
import { create } from "tar";
import { stringify } from "yaml";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as manager from "../src/doctor-client";
import * as installer from "../src/install-client";
import { distribution } from "./distribution-fixture";
import { runCache } from "../src/cache-command";
import { runCheck } from "../src/check";
import { resolveInspectionBase } from "../src/config";
import { updatePolicy } from "../src/policy-store";
import { createServer as createMiopa } from "../src/server";
import { runInstall } from "../src/run-install";

const npm = ["--", "npm", "ci"];
const pnpm = ["--", "pnpm", "install", "--frozen-lockfile"];
const cached = "--allow-cached-github";
const local = "127.0.0.1";
const name = "miopa-run-widget";
const version = "1.0.0";
const registry = "https://example.invalid/";
async function listen(port = 0) {
  const server = createServer();
  await new Promise<void>((resolve, reject) => server.once("error", reject).listen(port, local, resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error();
  return { port: address.port, close: () => new Promise<void>(resolve => server.close(() => resolve())) };
}

// Several real CLI launches must reuse the port written into .npmrc. Pick
// below the default Linux and Windows ephemeral ranges so parallel tests
// binding port 0 cannot claim it between launches. Never retry a Miopa run.
async function clientPort() {
  for (let attempt = 0; ; attempt++) {
    try {
      const candidate = await listen(randomInt(16_384, 32_768));
      await candidate.close();
      return candidate.port;
    } catch (error) {
      if (attempt >= 9 || !["EADDRINUSE", "EACCES"].includes((error as NodeJS.ErrnoException).code ?? "")) throw error;
    }
  }
}

describe.sequential("miopa run", { timeout: 30_000 }, () => {
  let root: string, project: string, server: string, gate: string, port: number;
  const file = (dir: string, name: string, value: unknown) =>
    writeFile(path.join(dir, name), typeof value === "string" ? value : JSON.stringify(value));
  const config = (extra = {}) => file(server, "miopa.config.json", { port, upstreamRegistry: registry, ...extra });
  const allow = (packages = {}) => file(server, "miopa.allowlist.json", { packages });
  const run = (...args: string[]) => runInstall(["--server-dir", server, ...args], project);
  const output = () => vi.mocked(console.error).mock.calls.flat().join("\n");
  const lock = (entries: object) => file(project, "package-lock.json", { lockfileVersion: 3, packages: entries });

  beforeEach(async () => {
    root = await mkdtemp(path.join(os.tmpdir(), "miopa install-"));
    project = path.join(root, "app");
    server = path.join(root, "server");
    await Promise.all([mkdir(project), mkdir(server)]);
    port = await clientPort();
    gate = "http://" + local + ":" + port + "/";
    for (const key of Object.keys(process.env)) if (/^(?:miopa_|npm_config_|pnpm_config_)/i.test(key)) vi.stubEnv(key, undefined);
    for (const [key, value] of Object.entries({
      PATH: path.resolve("node_modules/.bin") + path.delimiter + process.env.PATH,
      HOME: root, USERPROFILE: root, LOCALAPPDATA: root,
      XDG_CONFIG_HOME: root, XDG_DATA_HOME: root, XDG_CACHE_HOME: root, XDG_STATE_HOME: root,
      npm_config_userconfig: path.join(root, "user.npmrc"), npm_config_globalconfig: path.join(root, "global.npmrc"),
      npm_config_cache: path.join(root, "cache"), npm_config_update_notifier: "false", npm_config_fetch_retries: "0",
      npm_config_audit: "false", npm_config_fund: "false", pnpm_config_store_dir: path.join(root, "store"),
      MIOPA_POLICY_CACHE_DIR: path.join(root, "policy"), MIOPA_RELEASE_CACHE_DIR: path.join(root, "release"),
      GH_TOKEN: "secret-github", GITHUB_TOKEN: "secret-github", NODE_AUTH_TOKEN: "secret-npm", PRIVATE_REG: "secret-registry"
    })) vi.stubEnv(key, value);
    vi.spyOn(os, "homedir").mockReturnValue(root);
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("Unexpected network access")));
    await config();
    await allow();
    await file(server, ".npmrc", "//example.invalid/:_authToken=${PRIVATE_REG}\n");
    await file(project, ".npmrc", "registry=" + gate + "\n");
    await file(project, "package.json", { name: "app", private: true });
    await lock({});
  });
  afterEach(async () => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    await rm(root, { recursive: true, force: true, maxRetries: 4 });
    // The temporary listener has been released even on errors and interrupts.
    await (await listen(port)).close();
  });

  it.each([
    ["npm", npm], ["pnpm", pnpm], ["pnpm with boot lock", pnpm],
    ["pnpm with config dependency", pnpm], ["pnpm with tar hashes", pnpm]
  ] as const)("installs with real %s, then stops before a cached install after revocation", async (client, args) => {
    const pkg = path.join(root, "package");
    await mkdir(pkg);
    await file(pkg, "package.json", { name, version });
    const tgz = path.join(root, "pkg.tgz");
    await create({ cwd: root, file: tgz, gzip: true }, ["package"]);
    const bytes = await readFile(tgz);
    const integrity = "sha512-" + createHash("sha512").update(bytes).digest("base64");
    const archive = name + "/-/" + name + "-" + version + ".tgz";
    const hits: string[] = [];
    vi.mocked(fetch).mockImplementation(async (input, init) => {
      const url = String(input);
      hits.push(url);
      expect(new Headers(init?.headers).get("authorization")).toBe("Bearer secret-registry");
      if (url === registry + name) return Response.json({ name, versions: {
        [version]: { name, version, dist: { tarball: registry + archive, integrity } }
      } });
      if (url === registry + archive) return new Response(bytes);
      throw new Error("Unexpected network access");
    });
    const tar = client === "pnpm with tar hashes";
    const hasConfigDependency = client === "pnpm with config dependency" || tar;
    const tool = client === "pnpm with boot lock"
      ? JSON.parse(await readFile(path.resolve("package-lock.json"), "utf8")).packages["node_modules/pnpm"] : undefined;
    const pm: string | undefined = tool?.version;
    const manifest = { name: "app", version, private: true, dependencies: { [name]: version },
      ...(pm && { packageManager: "pnpm@" + pm }) };
    await file(project, "package.json", manifest);
    const appGrant = { [name]: { generated: [{ kind: "pin", value: version, integrity }] } };
    await allow({ ...appGrant, ...(pm && { pnpm: { generated: [{ kind: "pin", value: pm }] } }) });
    const filename = path.join(project, client === "npm" ? "package-lock.json" : "pnpm-lock.yaml");
    if (client === "npm") {
      await lock({ "": manifest, ["node_modules/" + name]: { version, resolved: gate + archive, integrity } });
    } else {
      const settings = tar ? { integrityTarget: "tar" } : {};
      if (hasConfigDependency) await file(project, "pnpm-workspace.yaml", stringify({
        configDependencies: { [name]: version }, ...(tar && { lockfile: settings })
      }));
      const toolName = pm ? "pnpm" : name;
      const toolVersion = pm ?? version;
      const toolKey = toolName + "@" + toolVersion;
      const boot = pm || hasConfigDependency ? "---\n" + stringify({
        lockfileVersion: "9.0",
        importers: { ".": {
          [pm ? "packageManagerDependencies" : "configDependencies"]: {
            [toolName]: { specifier: toolVersion, version: toolVersion }
          }
        } },
        packages: { [toolKey]: { resolution: { integrity: tool?.integrity ?? integrity } } },
        snapshots: { [toolKey]: {} }
      }) + "---\n" : "";
      await file(project, "pnpm-lock.yaml", boot + stringify({
        lockfileVersion: "9.0", settings: { autoInstallPeers: true, excludeLinksFromLockfile: false, ...settings },
        importers: { ".": { dependencies: { [name]: { specifier: version, version } } } },
        packages: { [name + "@" + version]: { resolution: {
          integrity: tar ? "sha512-" + createHash("sha512").update(gunzipSync(bytes)).digest("base64") : integrity
        } } },
        snapshots: { [name + "@" + version]: {} }
      }));
    }
    const original = await readFile(filename);
    const invoke = () => run(...args, "--ignore-scripts");
    expect(await invoke(), output()).toBe(0);
    expect(hits).toContain(registry + archive);
    expect(JSON.parse(await readFile(path.join(project, "node_modules", name, "package.json"), "utf8"))).toMatchObject({ name, version });
    if (hasConfigDependency) {
      const configFile = path.join(project, "node_modules/.pnpm-config", name, "package.json");
      expect(JSON.parse(await readFile(configFile, "utf8"))).toMatchObject({ name, version });
    }
    expect(await readFile(filename)).toEqual(original);
    expect(await readFile(path.join(project, ".npmrc"), "utf8")).toBe("registry=" + gate + "\n");
    await rm(path.join(project, "node_modules"), { recursive: true, force: true });
    // For a pinned package manager revoke only pnpm. The app still has its exact grant.
    await allow(pm ? appGrant : {});
    const start = vi.spyOn(installer, "install");
    expect(await invoke()).toBe(1);
    expect(start).not.toHaveBeenCalled();
    expect(output()).toContain("ALLOWLIST_MISS");
    expect(output()).not.toContain("secret-");
  });

  async function releaseProject(client: "npm" | "pnpm", integrity: string) {
    const manifest = { name: "app", version, private: true, dependencies: { [name]: version } };
    await file(project, "package.json", manifest);
    const archive = name + "/-/" + name + "-" + version + ".tgz";
    if (client === "npm") {
      await lock({ "": manifest, ["node_modules/" + name]: { version, resolved: gate + archive, integrity } });
    } else {
      await rm(path.join(project, "package-lock.json"));
      await file(project, "pnpm-lock.yaml", [
        "lockfileVersion: '9.0'", "settings:", "  autoInstallPeers: true", "  excludeLinksFromLockfile: false",
        "importers:", "  .:", "    dependencies:", "      " + name + ":", "        specifier: " + version,
        "        version: " + version, "packages:", "  " + name + "@" + version + ":", "    resolution: {integrity: " + integrity + "}",
        "snapshots:", "  " + name + "@" + version + ": {}", ""
      ].join("\n"));
    }
  }

  it.each(["npm", "pnpm"] as const)("installs a prepared, attested release with real %s during a GitHub outage", async client => {
    // Exercise the actual offline deadline, independent of host time corrections
    // while the external clients start. Timers and child processes stay real.
    const clock = vi.spyOn(Date, "now").mockReturnValue(Date.now());
    const { strict, integrity, paths, api, other } = await distribution(root, name);
    await releaseProject(client, integrity);
    await config({ sharedPolicy: strict });
    const options = await resolveInspectionBase(server, {});
    await updatePolicy(options);
    const lockfile = client === "npm" ? "package-lock.json" : "pnpm-lock.yaml";
    const original = await readFile(path.join(project, lockfile));
    await file(project, "projects.json", { projects: [{ name: "app", lockfile }] });
    const prepare = async (...args: string[]) => {
      const result = await runCache(["prepare", "--server-dir", server, "--projects", "projects.json", ...args, "--json"], project);
      expect(result.exitCode, result.lines.join()).toBe(0);
      return JSON.parse(result.lines[0]);
    };
    const plan = await prepare("--plan");
    expect(plan.entries).toMatchObject([{ name, version, status: "DOWNLOAD" }]);
    expect(paths).not.toContain(api + "/assets/11");
    const prepared = await prepare("--apply", plan.planId);
    expect(prepared).toMatchObject({ committed: true, entries: [{ offline: "PASS" }] });
    const deadline = Date.parse(prepared.entries[0].offlineUntil);
    expect(deadline).toBeGreaterThan(Date.now());
    expect(paths.filter(url => url === api + "/assets/11")).toHaveLength(1);
    expect(other).toEqual([]);

    vi.mocked(fetch).mockRejectedValue(new TypeError("fetch failed", { cause: { code: "ENETUNREACH" } }));
    // The default still requires a live listing. The explicit fallback
    // must use the original grant and serve a cold client on loopback.
    const install = vi.spyOn(installer, "install");
    expect(await run(...(client === "npm" ? npm : pnpm), "--ignore-scripts"), output()).toBe(2);
    expect(output()).toContain("GITHUB_UNAVAILABLE");
    expect(install).not.toHaveBeenCalled();
    const args = client === "npm" ? npm : pnpm;
    expect(await run(cached, ...args, "--ignore-scripts"), output()).toBe(0);
    expect(install).toHaveBeenCalledOnce();
    expect(install).toHaveBeenCalledWith(expect.anything(), { manager: client, ignoreScripts: true }, project, expect.any(AbortSignal));
    expect(output()).toContain("PASS " + name + "@" + version + " [github] GitHub temporarily unavailable");
    expect(output()).toContain("until " + new Date(deadline).toISOString());
    expect(output()).not.toContain("secret-");
    expect(JSON.parse(await readFile(path.join(project, "node_modules", name, "package.json"), "utf8"))).toMatchObject({ name, version });
    expect(await readFile(path.join(project, lockfile))).toEqual(original);
    const offline = await runCheck(["--server-dir", server, "--offline", "--require-local", "--manager", client, "--json"], project);
    expect(offline.exitCode, offline.lines.join()).toBe(0);
    expect(JSON.parse(offline.lines[0]).packages).toMatchObject([{ delivery: "LOCAL", source: "github", status: "PASS" }]);
    await rm(path.join(project, "node_modules"), { recursive: true, force: true });
    vi.stubEnv("npm_config_cache", path.join(root, "second-cache"));
    vi.stubEnv("pnpm_config_store_dir", path.join(root, "second-store"));
    const app = await createMiopa(options);
    try {
      await app.listen({ host: local, port });
      const env = installer.installEnvironment(client);
      const executable = await manager.findManager(client);
      const result = await installer.install({ file: executable, env }, { manager: client, ignoreScripts: true }, project, AbortSignal.timeout(20_000));
      expect(result).toBe(0);
      expect(JSON.parse(await readFile(path.join(project, "node_modules", name, "package.json"), "utf8"))).toMatchObject({ name, version });
      expect(await readFile(path.join(project, lockfile))).toEqual(original);

      // The 24-hour shared policy expires before the 72-hour release grant.
      const url = "/" + name + "/-/" + name + "-" + version + ".tgz";
      clock.mockReturnValue(deadline - 1);
      expect((await app.inject(url)).statusCode).toBe(200);
      clock.mockReturnValue(deadline);
      const stopped = await app.inject(url);
      expect(stopped.statusCode).toBe(503);
      expect(stopped.body).toContain("MIOPA_POLICY_UNAVAILABLE");
    } finally { await app.close(); }
  });

  it.each([["npm", npm], ["pnpm", pnpm]] as const)(
    "stops before real %s can reuse a warm store after a shared suspension", async (client, args) => {
      vi.spyOn(Date, "now").mockReturnValue(Date.now());
      const { state, strict, doc, integrity, paths, other, api } = await distribution(root, name);
      await releaseProject(client, integrity);
      await config({ sharedPolicy: strict });
      const invoke = () => run(...args, "--ignore-scripts");
      expect(await invoke(), output()).toBe(0);
      const installed = path.join(project, "node_modules", name, "package.json");
      expect(JSON.parse(await readFile(installed, "utf8"))).toMatchObject({ name, version });
      const install = vi.spyOn(installer, "install");
      paths.length = 0;
      state.document = { ...doc, revision: doc.revision + 1,
        suspendedVersions: { [name]: { [version]: { reason: "Withdrawn" } } } };
      // check reads the accepted revision even with --check-github. run
      // refreshes the policy before inspecting or starting the real client.
      const check = async () => {
        const report = await runCheck(["--server-dir", server, "--check-github", "--manager", client, "--json"], project);
        return JSON.parse(report.lines[0]);
      };
      expect(await check()).toMatchObject({ exitCode: 0, policyRevision: doc.revision });
      expect(await invoke(), output()).toBe(1);
      expect(output()).toContain("VERSION_SUSPENDED");
      expect(await check()).toMatchObject({
        exitCode: 1, policyRevision: doc.revision + 1,
        packages: [{ name, version, status: "BLOCK", reasonCode: "VERSION_SUSPENDED" }]
      });
      expect(install).not.toHaveBeenCalled();
      expect(paths).not.toContain(api + "/assets/11");
      expect(other).toEqual([]);
      expect(JSON.parse(await readFile(installed, "utf8"))).toMatchObject({ name, version });
    });

  it.each([["npm", npm], ["pnpm", pnpm]] as const)(
    "matches the preview and stops before real %s starts with warm caches and rejected evidence", async (client, args) => {
      // A backwards clock step independently invalidates an active policy.
      // Only change the proof in this comparison, leaving real client timers running.
      vi.spyOn(Date, "now").mockReturnValue(Date.now());
      const { state, source, strict, integrity, paths, other, api } = await distribution(root, name);
      await releaseProject(client, integrity);
      const preview = async () => {
        await config({ sharedPolicy: source });
        const report = await runCheck(["--server-dir", server, "--preview-verification", "--manager", client, "--json"], project);
        await config({ sharedPolicy: strict });
        return JSON.parse(report.lines[0]);
      };
      const invoke = () => run(...args, "--ignore-scripts");
      const ok = await preview();
      expect(ok).toMatchObject({ exitCode: 0, verification: { signature: "VERIFIED" },
        packages: [{ name, version, source: "github", status: "REMOTE" }] });
      expect(paths).not.toContain(api + "/assets/11");
      expect(await invoke(), output()).toBe(ok.exitCode);
      expect(paths).toContain(api + "/assets/11");
      const installed = path.join(project, "node_modules", name, "package.json");
      expect(JSON.parse(await readFile(installed, "utf8"))).toMatchObject({ name, version });
      const install = vi.spyOn(installer, "install");
      paths.length = 0;
      state.commit = "f".repeat(40);
      const bad = await preview();
      expect(bad).toMatchObject({ exitCode: 1, packages: [{ currentStatus: "PASS", status: "BLOCK", reasonCode: "GITHUB_ATTESTATION_INVALID" }] });
      expect(await invoke(), output()).toBe(bad.exitCode);
      expect(output()).toContain("GITHUB_ATTESTATION_INVALID");
      state.signature = "invalid";
      const denied = await preview();
      expect(denied).toMatchObject({ exitCode: 1, packages: [{ reasonCode: "POLICY_SIGNATURE_INVALID" }] });
      expect(await invoke(), output()).toBe(denied.exitCode);
      expect(output()).toContain("POLICY_SIGNATURE_INVALID");
      expect(install).not.toHaveBeenCalled();
      expect(paths).not.toContain(api + "/assets/11");
      expect(other).toEqual([]);
      expect(output()).not.toContain("secret-");
      expect(JSON.parse(await readFile(installed, "utf8"))).toMatchObject({ name, version });
    });

  it("stops before launching pnpm if the clock moves behind the policy check during startup", async () => {
    const checked = Date.now();
    const clock = vi.spyOn(Date, "now").mockReturnValue(checked);
    const { strict, api, integrity, paths } = await distribution(root, name);
    await releaseProject("pnpm", integrity);
    await config({ sharedPolicy: strict });
    const github = fetch;
    vi.stubGlobal("fetch", async (input: URL, init: RequestInit) => {
      if (new URL(input).pathname === api) clock.mockReturnValue(checked - 1);
      return github(input, init);
    });
    const install = vi.spyOn(installer, "install");
    expect(await run(...pnpm, "--ignore-scripts"), output()).toBe(2);
    expect(paths).toContain(api);
    expect(Date.now()).toBe(checked - 1);
    expect(output()).toContain("Cannot start the temporary Miopa");
    expect(install).not.toHaveBeenCalled();
  });

  it("passes through a real npm script exit and removes server credentials from the child", async () => {
    await file(project, "package.json", { name: "app", scripts: { postinstall: "node probe.cjs" } });
    await file(project, "probe.cjs", [
      "const fs = require('node:fs')",
      "const exposed = ['PRIVATE_REG','GH_TOKEN','GITHUB_TOKEN','NODE_AUTH_TOKEN','MIOPA_POLICY_CACHE_DIR'].filter(k => process.env[k])",
      "fs.writeFileSync('probe.json', JSON.stringify(exposed))",
      "process.exit(37)"
    ].join("\n"));
    expect(await runInstall(["--project", project, "--config", path.join(server, "miopa.config.json"), ...npm], root)).toBe(37);
    expect(await readFile(path.join(project, "probe.json"), "utf8")).toBe("[]");
    expect(process.env.PRIVATE_REG).toBe("secret-registry");
  });

  it("never reuses another listener or accepts a non-loopback bind", async () => {
    await config({ logFilePath: "requests.jsonl" });
    await file(server, "requests.jsonl", "previous install\n");
    const busy = await listen(port);
    const inspect = vi.spyOn(manager, "inspectClient");
    try {
      for (const client of [npm, pnpm]) {
        vi.mocked(console.error).mockClear();
        expect(await run(...client)).toBe(2);
        expect(output()).toContain("already in use");
      }
      expect(await readFile(path.join(server, "requests.jsonl"), "utf8")).toBe("previous install\n");
    } finally { await busy.close(); }
    await config({ host: "0.0.0.0" });
    expect(await run(...npm)).toBe(2);
    expect(output()).toContain("numeric loopback");
    expect(inspect).not.toHaveBeenCalled();
  });

  it("closes the listener when the configured audit log cannot be opened", async () => {
    const inspect = vi.spyOn(manager, "inspectClient");
    await config({ logFilePath: "missing/folder/requests.jsonl" });
    expect(await run(...npm)).toBe(2);
    expect(inspect).not.toHaveBeenCalled();
  });

  it("rejects arbitrary commands, overrides and misplaced arguments before startup", async () => {
    const find = vi.spyOn(manager, "findManager");
    for (const bad of [[], ["npm", "ci"], ["--", "npm", "install"], ["--", "pnpm", "install"], [...pnpm, "--no-frozen-lockfile"],
      [...npm, "--registry=SECRET"], ["--", "npm ci"], ["--", "node", "-e", "SECRET"], ["--mode", "through", ...npm],
      ["--server-dir", ".", ...npm], [cached, cached, ...npm], [...npm, cached], ["--", "npm", "ci", "--", "SECRET"]]) {
      expect(await run(...bad)).toBe(2);
    }
    expect(find).not.toHaveBeenCalled();
    expect(output()).not.toContain("SECRET");
  });

  describe("preflight", () => {
    let client: manager.InspectedClient;
    beforeEach(() => {
      client = { root: project, manager: "npm", registries: manager.clientRegistries({ registry: gate }, "npm"),
        settings: {}, manifests: [], ignoredConfigs: [], origins: new Map(), lockDirs: [project], version: async () => "1" };
      vi.spyOn(manager, "inspectClient").mockResolvedValue(client);
      vi.spyOn(installer, "install").mockResolvedValue(0);
    });
    async function prepareRelease() {
      const clock = vi.spyOn(Date, "now").mockReturnValue(Date.now());
      const fixture = await distribution(root, name);
      await releaseProject("npm", fixture.integrity);
      await config({ githubReleases: { [name]: { ...fixture.release, offlineGraceHours: 1 } } });
      const options = await resolveInspectionBase(server, {});
      const app = await createMiopa(options);
      await app.close();
      const cache = (action: (db: DatabaseSync) => void) => {
        const db = new DatabaseSync(releaseCacheFile(options));
        try { action(db); } finally { db.close(); }
      };
      const deadline = Date.now() + 3_600_000;
      fixture.paths.length = 0;
      vi.mocked(console.error).mockClear();
      return { ...fixture, cache, clock, deadline };
    }

    it.each([429, 403])("honors the API limit from startup during preflight (HTTP %s)", async status => {
      await prepareRelease();
      const requests = vi.mocked(fetch).mockClear()
        .mockResolvedValueOnce(new Response(null, { status, headers: { "retry-after": "60" } }))
        .mockImplementation(async () => new Response(null, { status: 503 }));
      expect(await run(cached, ...npm), output()).toBe(2);
      expect(output()).toContain("GITHUB_RATE_LIMIT");
      expect(installer.install).not.toHaveBeenCalled();
      expect(requests).toHaveBeenCalledTimes(1);
    });

    it.each(["startup", "tags", "assets"])("keeps conflicting evidence from an interrupted %s listing", async phase => {
      const { api } = await prepareRelease();
      const online = vi.mocked(fetch).getMockImplementation()!;
      let lists = 0;
      vi.mocked(fetch).mockImplementation(async (input, init) => {
        const url = new URL(String(input));
        if (url.searchParams.get("page") === "2") return new Response(null, { status: 503 });
        if (url.pathname === api && ++lists !== (phase === "startup" ? 1 : 2)) return new Response(null, { status: 503 });
        const response = await online(input, init);
        if (url.pathname !== (phase === "assets" ? api + "/1/assets" : api)) return response;
        const rows = await response.json();
        const files = phase === "assets" ? rows : rows[0].assets;
        files[0].digest = "sha256:" + "0".repeat(64);
        url.searchParams.set("page", "2");
        return Response.json(rows, { headers: { link: "<" + url.href + '>; rel="next"' } });
      });
      expect(await run(cached, ...npm), output()).toBe(2);
      expect(output()).toContain("GITHUB_UNCONFIRMED");
      expect(installer.install).not.toHaveBeenCalled();
      vi.mocked(fetch).mockImplementation(online);
      expect(await run(cached, ...npm), output()).toBe(0);
      expect(installer.install).toHaveBeenCalledOnce();
    });

    it("prefers live checks, uses a verified grant only on a temporary outage and rechecks when online again", async () => {
      const { state, clock, deadline, paths, api, cache } = await prepareRelease();
      clock.mockReturnValue(deadline - 60_000);
      state.releaseStatus = 503;
      expect(await run(cached, ...npm), output()).toBe(0);
      expect(output()).toContain("until " + new Date(deadline).toISOString());
      cache(db => expect(db.prepare("SELECT expires FROM release_checks").get()?.expires).toBe(deadline));
      expect(paths.filter(p => p === api).length).toBeGreaterThanOrEqual(2);
      vi.mocked(console.error).mockClear();
      state.releaseStatus = 200;
      expect(await run(cached, ...npm), output()).toBe(0);
      expect(output()).toContain("GitHub release and cached archive verified");
      expect(output()).not.toContain("temporarily unavailable");
      expect(paths).not.toContain(api + "/assets/11");
      expect(installer.install).toHaveBeenCalledTimes(2);
    });

    it.each(["access", "withdrawn", "uncertain", "tls", "limit", "expired", "credential", "digest",
      "denied-in-lock", "different-asset", "missing-archive", "stopped"] as const)("refuses cached installation on %s", async failure => {
      const { api, state, cache, clock, deadline } = await prepareRelease();
      state.releaseStatus = 503;
      if (failure === "access") state.releaseStatus = 401;
      if (failure === "limit") state.releaseStatus = 429;
      if (failure === "tls") vi.mocked(fetch).mockRejectedValue(new TypeError("secret-tls", { cause: { code: "CERT_HAS_EXPIRED" } }));
      if (failure === "withdrawn") vi.mocked(fetch).mockImplementation(async () => Response.json([]));
      if (failure === "uncertain") vi.mocked(fetch).mockImplementation(async input =>
        new Response(null, { status: String(input).endsWith("per_page=1") ? 503 : 404 }));
      if (failure === "expired") clock.mockReturnValue(deadline);
      if (failure === "credential") vi.stubEnv("GH_TOKEN", "secret-changed");
      if (failure === "digest") await releaseProject("npm", "sha512-" + Buffer.alloc(64).toString("base64"));
      if (failure === "denied-in-lock") await lock({ ["node_modules/" + name]: { version }, "node_modules/other": { version } });
      if (failure === "missing-archive") cache(db => db.exec("INSERT INTO missing_archives SELECT source, version, 11 FROM archives"));
      if (failure === "stopped") cache(db => db.exec("UPDATE release_checks SET suspended=1"));
      if (failure === "different-asset") {
        const original = vi.mocked(fetch).getMockImplementation()!;
        let lists = 0;
        vi.mocked(fetch).mockImplementation(async (url, init) => {
          const path = new URL(String(url)).pathname;
          if (path === api + "/1/assets") return new Response(null, { status: 503 });
          if (path === api && ++lists > 1) {
            return Response.json([{ id: 1, tag_name: "v" + version, draft: false, prerelease: false,
              assets: [{ id: 11, state: "uploaded", name: "tool-1.0.0.tgz", size: 1, digest: "sha256:" + "0".repeat(64) }] }]);
          }
          return original(url, init);
        });
      }
      expect(await run(cached, ...npm), output()).not.toBe(0);
      expect(installer.install).not.toHaveBeenCalled();
      expect(output()).not.toContain("secret-");
      if (failure === "missing-archive") expect(output()).toContain("GITHUB_ARCHIVE_MISSING");
      if (failure === "limit") expect(output()).toContain("GITHUB_RATE_LIMIT");
      if (failure === "digest" || failure === "different-asset") expect(output()).toContain("GITHUB_INTEGRITY_MISMATCH");
      if (failure === "denied-in-lock") expect(output()).toContain("ALLOWLIST_MISS");
    });

    it.each([true, false])("uses a verified local archive if the asset request fails after a tag listing (summary=%s)", async summary => {
      const { api, deadline, paths } = await prepareRelease();
      const online = vi.mocked(fetch).getMockImplementation()!;
      let lists = 0;
      vi.mocked(fetch).mockImplementation(async (url, init) => {
        const path = new URL(String(url)).pathname;
        if (path === api && ++lists === 1) return new Response(null, { status: 503 });
        if (path === api && !summary) {
          const [tag] = await (await online(url, init)).json();
          delete tag.assets;
          return Response.json([tag]);
        }
        if (path === api + "/1/assets") return new Response(null, { status: 503 });
        return online(url, init);
      });
      expect(await run(cached, ...npm), output()).toBe(0);
      expect(output()).toContain("Using verified cache until " + new Date(deadline).toISOString());
      expect(paths).not.toContain(api + "/assets/11");
      expect(installer.install).toHaveBeenCalledOnce();
    });

    it.each(["matching", "partial", "changed-release", "changed-metadata", "changed-commit", "missing-proof", "unverified-statement"] as const)(
      "honors required release evidence during a partial outage (%s)", async scenario => {
        vi.spyOn(Date, "now").mockReturnValue(Date.now());
        const { strict, api, integrity, state } = await distribution(root, name);
        await releaseProject("npm", integrity);
        await config({ sharedPolicy: strict });
        const options = await resolveInspectionBase(server, {});
        await updatePolicy(options);
        await file(project, "projects.json", { projects: [{ name: "App", lockfile: "package-lock.json" }] });
        const prepare = async (...args: string[]) => {
          const result = await runCache(["prepare", "--server-dir", server, "--projects", "projects.json", ...args, "--json"], project);
          expect(result.exitCode, result.lines.join()).toBe(0);
          return JSON.parse(result.lines[0]);
        };
        await prepare("--apply", (await prepare("--plan")).planId);
        if (scenario === "missing-proof") {
          const db = new DatabaseSync(releaseCacheFile(options));
          try { db.exec("DELETE FROM release_attestations"); } finally { db.close(); }
        }
        const online = vi.mocked(fetch).getMockImplementation()!;
        let lookups = 0;
        vi.mocked(fetch).mockImplementation(async (url, init) => {
          const path = new URL(String(url)).pathname;
          if (path === api) {
            if (++lookups === 1 || scenario === "missing-proof") return new Response(null, { status: 503 });
            const [tag] = await (await online(url, init)).json();
            if (scenario === "changed-release") tag.id++;
            if (scenario === "partial") tag.assets = [];
            if (scenario === "changed-metadata") delete tag.assets;
            return Response.json([tag]);
          }
          if (path === api + "/1/assets" && scenario === "changed-metadata") {
            const assets = await (await online(url, init)).json();
            assets[1].digest = "sha256:" + "0".repeat(64);
            return Response.json(assets);
          }
          if (scenario === "changed-commit") {
            state.commit = "ef".repeat(20);
            if (path.includes("/commits/tags/")) return new Response(state.commit);
            if (path === api + "/assets/12") return new Response(null, { status: 503 });
            return online(url, init);
          }
          if (scenario === "unverified-statement") state.unavailable = true;
          else if (path.endsWith("/assets") || path.includes("/commits/tags/")) return new Response(null, { status: 503 });
          return online(url, init);
        });
        const code = await run(cached, ...npm);
        if (scenario === "matching") {
          expect(code, output()).toBe(0);
          expect(output()).toContain("Using verified cache until");
          expect(installer.install).toHaveBeenCalledOnce();
        } else {
          expect(code, output()).not.toBe(0);
          if (scenario === "changed-commit" || scenario === "changed-metadata") expect(output()).toContain("GITHUB_ATTESTATION_INVALID");
          expect(installer.install).not.toHaveBeenCalled();
        }
      });

    it.each([503, 429, 401])("checks an attested startup batch when another release returns HTTP %s", async status => {
      const { strict, api, integrity, state, release, doc } = await distribution(root, name);
      state.document = { ...doc, githubReleases: { [name]: { ...release, onDemand: false, keepVersions: [version] } } };
      await lock({ ["node_modules/" + name]: { version, integrity } });
      await config({ sharedPolicy: strict });
      expect(await run(...npm), output()).toBe(0);
      vi.mocked(installer.install).mockClear();
      vi.mocked(console.error).mockClear();

      // The lock uses the verified version. A later release selected for
      // startup is not a dependency and has not been downloaded here.
      const online = vi.mocked(fetch).getMockImplementation()!;
      let lookups = 0;
      vi.mocked(fetch).mockImplementation(async (input, init) => {
        const path = new URL(String(input)).pathname;
        if (path === api) {
          if (++lookups === 1) return new Response(null, { status: 503 });
          const [tag] = await (await online(input, init)).json();
          return Response.json([tag, { id: 2, tag_name: "v1.1.0", draft: false, prerelease: false, immutable: true }]);
        }
        if (path === api + "/2/assets") return new Response(null, { status });
        return online(input, init);
      });
      const code = await run(cached, ...npm);
      if (status === 503) {
        expect(code, output()).toBe(0);
        expect(output()).toContain("Using verified cache until");
        expect(installer.install).toHaveBeenCalledOnce();
      } else {
        expect(code, output()).not.toBe(0);
        expect(output()).toContain(status === 429 ? "GITHUB_RATE_LIMIT" : "GITHUB_ACCESS_DENIED");
        expect(installer.install).not.toHaveBeenCalled();
      }
    });

    it("keeps the earliest grant across two cached repositories until the installer starts", async () => {
      const start = Date.now();
      const clock = vi.spyOn(Date, "now").mockReturnValue(start);
      const first = await distribution(root, name);
      const original = vi.mocked(fetch).getMockImplementation()!;
      const other = name + "-detail";
      const second = await distribution(root, other);
      const next = vi.mocked(fetch).getMockImplementation()!;
      const repository = "example/detail";
      vi.mocked(fetch).mockImplementation((input, init) => String(input).includes("/repos/" + repository + "/")
        ? next(String(input).replace(repository, second.release.repository), init) : original(input, init));
      await config({ githubReleases: {
        [name]: { ...first.release, offlineGraceHours: 1 },
        [other]: { ...second.release, repository, offlineGraceHours: 2 }
      } });
      await lock({
        ["node_modules/" + name]: { version, integrity: first.integrity },
        ["node_modules/" + other]: { version, integrity: second.integrity }
      });
      expect(await run(...npm), output()).toBe(0);
      vi.mocked(installer.install).mockClear();
      vi.mocked(console.error).mockClear();
      vi.mocked(fetch).mockImplementation(async () => new Response(null, { status: 503 }));
      const firstDeadline = start + 3_600_000;
      clock.mockReturnValue(firstDeadline - 1);
      expect(await run(cached, ...npm), output()).toBe(0);
      for (const hours of [1, 2]) {
        expect(output()).toContain("Using verified cache until " + new Date(start + hours * 3_600_000).toISOString());
      }
      vi.mocked(manager.inspectClient).mockResolvedValueOnce(client).mockImplementationOnce(async () => {
        clock.mockReturnValue(firstDeadline);
        return client;
      });
      expect(await run(cached, ...npm), output()).toBe(2);
      expect(output()).toContain("changed during preflight");
      expect(installer.install).toHaveBeenCalledOnce();
    });

    it.each(["expiry", "suspension", "credentials"] as const)("rechecks cached access before spawn after %s", async change => {
      const { state, cache, clock, deadline } = await prepareRelease();
      state.releaseStatus = 503;
      vi.mocked(manager.inspectClient).mockResolvedValueOnce(client).mockImplementationOnce(async () => {
        if (change === "expiry") clock.mockReturnValue(deadline);
        if (change === "suspension") cache(db => db.exec("UPDATE release_checks SET suspended=1"));
        if (change === "credentials") vi.stubEnv("GH_TOKEN", "secret-changed");
        return client;
      });
      expect(await run(cached, ...npm), output()).toBe(2);
      expect(output()).toContain("changed during preflight");
      expect(installer.install).not.toHaveBeenCalled();
    });

    it("checks the freshly applied shared revision, including in through mode", async () => {
      await config({ mode: "through", sharedPolicy: { repository: "team/policy" } });
      await lock({ "node_modules/pkg": { version } });
      vi.mocked(fetch).mockImplementation(async () => Response.json({ schemaVersion: 1, revision: 2, allowlist: { packages: {} } }));
      expect(await run(...npm), output()).toBe(1);
      expect(output()).toContain("Shared policy revision 2");
      expect(output()).toContain("ALLOWLIST_MISS");
      expect(installer.install).not.toHaveBeenCalled();
    });
    it("checks on-demand release listings even with a warm client, without fetching the archive in preflight", async () => {
      await config({ githubReleases: { pkg: {
        repository: "team/pkg", assetPattern: "pkg-*.tgz", versionRange: "1.x", onDemand: true
      } } });
      await lock({ "node_modules/pkg": { version } });
      const latest = "1.1.0";
      const folder = path.join(root, "latest");
      await mkdir(path.join(folder, "package"), { recursive: true });
      await file(folder, "package/package.json", { name: "pkg", version: latest });
      const archive = path.join(folder, "latest.tgz");
      await create({ cwd: folder, file: archive, gzip: true }, ["package"]);
      const bytes = await readFile(archive);
      const digest = "sha256:" + createHash("sha256").update(bytes).digest("hex");
      let listed = true;
      const urls: string[] = [];
      vi.mocked(fetch).mockImplementation(async input => {
        const pathname = new URL(String(input)).pathname;
        urls.push(pathname);
        if (pathname.endsWith("/releases")) {
          return Response.json((listed ? [latest, version] : [latest]).map((tag_name, i) =>
            ({ id: 2 - i, tag_name, draft: false, prerelease: false })));
        }
        if (pathname.endsWith("/2/assets")) return Response.json([
          { id: 8, name: "pkg-1.1.0.tgz", state: "uploaded", size: bytes.length, digest }
        ]);
        if (pathname.endsWith("/assets/8")) return new Response(new Uint8Array(bytes));
        if (pathname.endsWith("/1/assets")) return Response.json([
          { id: 7, name: "pkg-1.0.0.tgz", state: "uploaded", size: 100, digest: "sha256:" + "a".repeat(64) }
        ]);
        throw new Error("Unexpected request");
      });
      expect(await run(...npm), output()).toBe(0);
      expect(output()).toContain("REMOTE");
      expect(urls.some(url => url.endsWith("/assets/8"))).toBe(true);
      expect(urls.some(url => url.endsWith("/assets/7"))).toBe(false);
      listed = false;
      expect(await run(...npm), output()).toBe(1);
      expect(output()).toContain("GITHUB_RELEASE_MISSING");
      expect(installer.install).toHaveBeenCalledTimes(1);
    });

    it("uses the active allowlist even if its file is replaced after startup", async () => {
      vi.mocked(manager.inspectClient).mockImplementation(async () => {
        await allow({ pkg: { generated: [{ kind: "pin", value: version }] } });
        return client;
      });
      await lock({ "node_modules/pkg": { version } });
      expect(await run(...npm)).toBe(1);
      expect(installer.install).not.toHaveBeenCalled();
    });
    it("fails on a missing workspace lock, invalid input, a direct route or a conflicting pin", async () => {
      client.lockDirs.push(server);
      expect(await run(...npm)).toBe(2);
      client.lockDirs.pop();
      await file(project, "package-lock.json", '{"token":"secret-",');
      expect(await run(...npm)).toBe(2);
      await lock({ "node_modules/pkg": { version, resolved: "https://token:secret-@other.invalid/pkg/-/pkg-1.0.0.tgz" } });
      expect(await run(...npm)).toBe(1);
      expect(output()).toContain("BYPASS");
      const hash = (text: string) => "sha512-" + createHash("sha512").update(text).digest("base64");
      await lock({ "node_modules/pkg": { version, integrity: hash("changed") } });
      await allow({ pkg: { generated: [{ kind: "pin", value: version, integrity: hash("approved") }] } });
      expect(await run(...npm)).toBe(1);
      expect(output()).toContain("PIN_MISMATCH");
      expect(output()).not.toContain("secret-");
      expect(installer.install).not.toHaveBeenCalled();
    });
    it("requires the actual listener, including the default registry, and rejects changing settings", async () => {
      client.registries.registry = "https://secret-@other.invalid/";
      expect(await run(...npm)).toBe(1);
      expect(output()).toContain("CLIENT_REGISTRY_BYPASS");
      expect(output()).not.toContain("secret-");
      client.registries.registry = gate;
      vi.mocked(manager.inspectClient).mockResolvedValueOnce(client).mockResolvedValueOnce({ ...client, settings: { registry: registry } });
      expect(await run(...npm)).toBe(2);
      expect(output()).toContain("changed during preflight");
      expect(installer.install).not.toHaveBeenCalled();
    });
    it("never starts when a shared policy refresh is due even if every package passed", async () => {
      await config({ mode: "through", sharedPolicy: { repository: "team/policy", refreshMinutes: 1 } });
      vi.mocked(fetch).mockImplementation(async () => Response.json({ schemaVersion: 1, revision: 1, allowlist: { packages: {} } }));
      const started = Date.now();
      vi.mocked(manager.inspectClient).mockImplementationOnce(async () => {
        vi.spyOn(Date, "now").mockReturnValue(started + 120_000);
        return client;
      });
      expect(await run(...npm)).toBe(2);
      expect(output()).toContain("changed during preflight");
      expect(installer.install).not.toHaveBeenCalled();
    });
    it("requires conventional pnpm lock selection", async () => {
      client.manager = "pnpm";
      await file(project, "pnpm-lock.yaml", { lockfileVersion: "9.0", importers: { ".": {} } });
      for (const settings of [{ gitBranchLockfile: true }, { "git-branch-lockfile": "true" }, { lockfile: "false" },
        { useLockfile: false }, { "use-lockfile": "false" }, { useLockfile: false, lockfile: { integrityTarget: "tar" } },
        { lockfile: [] }, { lockfile: { format: "v13" } }]) {
        client.settings = settings;
        expect(await run(...pnpm), JSON.stringify(settings)).toBe(2);
      }
      expect(installer.install).not.toHaveBeenCalled();
      for (const lockfile of [true, { includeResolutionSettings: true }, { integrityTarget: "tar", format: null }, { format: "v9" }]) {
        client.settings = { gitBranchLockfile: "false", lockfile };
        expect(await run(...pnpm), output()).toBe(0);
      }
    });
    it("guards against shrinkwrap substitution while verifying package age", async () => {
      await config({ mode: "through", upstreamRegistry: "https://registry.npmjs.org/", security: { releaseAge: { minimumDays: 1 } } });
      await lock({ "node_modules/pkg": { version } });
      vi.mocked(fetch).mockImplementation(async () => {
        await copyFile(path.join(project, "package-lock.json"), path.join(project, "npm-shrinkwrap.json"));
        return Response.json({ name: "pkg", time: { [version]: "2020-01-01T00:00:00Z" } });
      });
      expect(await run(...npm)).toBe(2);
      expect(output()).toContain("changed during preflight");
      expect(installer.install).not.toHaveBeenCalled();
    });
    it("stops scheduling checks and never starts an install when interrupted in preflight", async () => {
      await config({ mode: "through", upstreamRegistry: "https://registry.npmjs.org/", security: { releaseAge: { minimumDays: 1 } } });
      await lock(Object.fromEntries(Array.from({ length: 20 }, (_, i) => ["node_modules/test-" + i, { version }])));
      const before = new Set(process.listeners("SIGINT"));
      let sent = false;
      vi.mocked(fetch).mockImplementation(async input => {
        if (!sent) {
          sent = true;
          process.listeners("SIGINT").find(fn => !before.has(fn))!("SIGINT");
        }
        const name = new URL(String(input)).pathname.slice(1);
        return Response.json({ name, time: { [version]: "2020-01-01T00:00:00Z" } });
      });
      expect(await run(...npm), output()).toBe(130);
      expect(sent).toBe(true);
      expect(vi.mocked(fetch).mock.calls.length).toBeLessThanOrEqual(6);
      expect(vi.mocked(fetch).mock.calls[0][1]?.signal?.aborted).toBe(true);
      expect(manager.inspectClient).toHaveBeenCalledTimes(1);
      expect(installer.install).not.toHaveBeenCalled();
      expect(process.listeners("SIGINT")).toHaveLength(before.size);
    });

    it("exits safely when spawn fails or the operation receives a signal", async () => {
      const listeners = process.listenerCount("SIGINT");
      vi.mocked(installer.install).mockRejectedValueOnce(new Error("secret-"));
      expect(await run(...npm)).toBe(2);
      for (const [signal, code] of [["SIGINT", 130], ["SIGTERM", 143]] as const) {
        const before = new Set(process.listeners(signal));
        vi.mocked(installer.install).mockImplementationOnce(async (_execution, _request, _cwd, abort) => {
          const handler = process.listeners(signal).find(fn => !before.has(fn));
          handler!(signal);
          expect(abort.reason).toBe(signal);
          return 1;
        });
        expect(await run(...npm)).toBe(code);
      }
      expect(output()).not.toContain("secret-");
      expect(process.listenerCount("SIGINT")).toBe(listeners);
    });
  });
});
