import { mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { runInit } from "../src/init";
import { runDoctor } from "../src/doctor";
import { resolveStartCommandOptions } from "../src/config";
import { startServer } from "../src/server";
import { registryRules } from "../src/registry-rules";

vi.mock("node:fs/promises", async original => {
  const fs = await original<typeof import("node:fs/promises")>();
  return { ...fs, writeFile: vi.fn(fs.writeFile) };
});

const gate = "http://127.0.0.1:4873/";
const outside = "https://outside.example.test/";
const secret = "must-not-be-printed";
const config = "miopa.config.json";
const list = "miopa.allowlist.json";
const json = (report: { lines: string[] }) => JSON.parse(report.lines.join("\n"));
const bin = path.resolve("node_modules/.bin");

// Several cases start real package-manager processes for both sides of a change.
describe.sequential("workstation setup", { timeout: 30_000 }, () => {
  let root: string, app: string, server: string, user: string;
  const put = (file: string, body: unknown, dir = app) =>
    writeFile(path.join(dir, file), typeof body === "string" ? body : JSON.stringify(body));
  const init = (...args: string[]) => runInit(["--server-dir", server, "--json", ...args], app);
  beforeEach(async () => {
    root = await mkdtemp(path.join(os.tmpdir(), "miopa onboarding-"));
    app = path.join(root, "app");
    server = path.join(root, "server");
    user = path.join(root, "user.npmrc");
    await Promise.all([mkdir(app), mkdir(server)]);
    await put("package.json", { name: "app", private: true });
    vi.stubEnv("PATH", bin + path.delimiter + process.env.PATH);
    vi.stubEnv("npm_config_userconfig", user);
    vi.stubEnv("npm_config_globalconfig", path.join(root, "global.npmrc"));
    vi.stubEnv("npm_config_cache", path.join(root, "cache"));
    vi.stubEnv("npm_config_registry", undefined);
    for (const key of ["CONFIG", "MODE", "HOST", "PORT", "ALLOWLIST"]) vi.stubEnv("MIOPA_" + key, undefined);
    vi.stubEnv("MIOPA_POLICY_CACHE_DIR", path.join(root, "policies"));
    vi.stubEnv("MIOPA_RELEASE_CACHE_DIR", path.join(root, "releases"));
    vi.spyOn(os, "homedir").mockReturnValue(root);
    vi.stubGlobal("fetch", vi.fn(() => { throw new Error("Unexpected network access"); }));
  });
  afterEach(async () => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    await rm(root, { force: true, recursive: true, maxRetries: 3 });
  });

  it("previews a workspace from an npm member without changing any files or reading GitHub", async () => {
    const member = path.join(app, "packages", "one");
    await mkdir(member, { recursive: true });
    await put("package.json", { name: "app", private: true, workspaces: ["packages/*"] });
    await put("package.json", { name: "one" }, member);
    await put(".npmrc", "//registry.example.test/:_authToken=" + secret, member);
    const preview = json(await init("--project", member, "--policy", "Company/npm-policy"));
    expect(preview).toMatchObject({ exitCode: 0, root: app, written: [] });
    expect(preview.files[1]).toMatchObject({ path: path.join(app, ".npmrc"), proposal: "registry=" + gate + "\n" });
    expect(JSON.parse(preview.files[0].proposal)).toEqual({ mode: "enforce", sharedPolicy: { repository: "company/npm-policy" } });
    expect(preview.steps.join(" ")).toContain("ignores nested");
    expect(JSON.stringify(preview)).not.toContain(secret);
    expect(await readdir(server)).toEqual([]);
    expect(await readdir(app)).not.toContain(".npmrc");
    expect(fetch).not.toHaveBeenCalled();
  });

  it("creates a usable new enforce setup only on request and refuses to replace any existing file", async () => {
    expect(json(await init("--write")).written).toHaveLength(3);
    const base = await resolveStartCommandOptions([], server);
    expect(base.mode).toBe("enforce");
    await registryRules(base);
    expect((await runDoctor(["--server-dir", server], app)).exitCode).toBe(0);
    const repeat = json(await init("--write", "--policy", "org/policy"));
    expect(repeat).toMatchObject({ exitCode: 1, written: [] });
    expect(repeat.files[1].proposal).toBe("");
    expect(await readFile(path.join(server, config), "utf8")).not.toContain("policy");
    expect(JSON.parse(await readFile(path.join(server, list), "utf8"))).toEqual({ packages: {} });
  });

  it("never prints existing file contents, including credentials and unrelated settings", async () => {
    await put(config, { port: 5123, mode: "through", upstreamRegistry: "https://user:" + secret + "@registry.example/" }, server);
    await put(".npmrc", "registry=" + outside + "\n//registry.example/:_authToken=" + secret);
    const result = await runInit(["--server-dir", server, "--write"], app);
    expect(result.exitCode).toBe(1);
    expect(result.lines.join("\n")).toContain("registry=http://127.0.0.1:5123/");
    expect(result.lines.join("\n")).not.toContain(secret);
    expect(await readdir(server)).toEqual([config]);
  });

  it("blocks writing when only an allowlist already exists, or the environment overrides the defaults", async () => {
    vi.stubEnv("MIOPA_MODE", "through");
    expect(json(await init("--write")).steps.join(" ")).toContain("MIOPA_MODE");
    vi.stubEnv("MIOPA_MODE", undefined);
    await put(list, { packages: {} }, server);
    expect(json(await init("--write"))).toMatchObject({ exitCode: 1, written: [] });
    expect(await readdir(server)).toEqual([list]);
  });

  it("fails safely on invalid options, nonlocal bindings, malformed config and invalid policy sources", async () => {
    for (const args of [["--manager", "yarn"], ["--project", " "], ["--policy", "https://" + secret]]) {
      const result = await init(...args);
      expect(result.exitCode).toBe(2);
      expect(result.lines.join("")).not.toContain(secret);
    }
    for (const body of [{ host: "0.0.0.0" }, { port: 65536 }, "{ " + secret]) {
      await put(config, body, server);
      expect(json(await init("--write"))).toMatchObject({ exitCode: 2, written: [] });
    }
    expect(await readdir(app)).not.toContain(".npmrc");
  });

  const plan = (...args: string[]) => runDoctor(["--server-dir", server, "--plan", "--json", ...args], app);

  it("locates the effective scope override, previews only that key and retains pinned external routes", async () => {
    const member = path.join(app, "packages", "one");
    await mkdir(member, { recursive: true });
    await put("package.json", { name: "app", private: true, workspaces: ["packages/*"] });
    await put("package.json", { name: "one", dependencies: {
      "alias": "npm:@team/tool@1", "tarball": outside + "x.tgz?token=" + secret, "git-tool": "git+https://example.test/repo.git"
    } }, member);
    await put(".npmrc", "registry=" + outside, member);
    await put(".npmrc", "registry=" + gate);
    await writeFile(user, "@team:registry=https://user:" + secret + "@other.example/\n");
    await put("package-lock.json", { lockfileVersion: 3, packages: {
      "node_modules/other": { version: "1.0.0", resolved: outside + "locked.tgz?token=" + secret }
    } });
    const result = await plan("--project", member);
    expect(result.lines.join("")).not.toContain(secret);
    const info = json(result);
    expect(info).toMatchObject({ exitCode: 1, ignoredConfigs: [path.join(member, ".npmrc")],
      changes: [{ origin: "user", proposal: "@team:registry=" + gate, target: path.join(app, ".npmrc") }] });
    expect(info.remaining.map((row: { code: string }) => row.code).sort()).toEqual(["GIT", "LOCK", "URL"]);
    const rendered = (await runDoctor(["--plan", "--server-dir", server], member)).lines.join("\n");
    expect(rendered).toContain("IGNORED " + path.join(member, ".npmrc"));
    expect(rendered).toContain("REMAINS BYPASS LOCK");
    expect(rendered).toContain("Preserve private upstream mappings");
    expect(rendered).not.toContain(secret);
    expect(await readFile(path.join(app, ".npmrc"), "utf8")).toBe("registry=" + gate);
    expect(fetch).not.toHaveBeenCalled();
  });

  it("distinguishes environment and one-off overrides and simulates npm lock host rewriting", async () => {
    vi.stubEnv("npm_config_registry", outside);
    await put(".npmrc", "registry=" + gate);
    await put("package-lock.json", { lockfileVersion: 3, packages: {
      "node_modules/a": { version: "1.0.0", resolved: "https://registry.npmjs.org/a/-/a-1.0.0.tgz" }
    } });
    const report = json(await plan());
    expect(report).toMatchObject({ exitCode: 1, changes: [{ target: "npm_config_registry", origin: "env" }], remaining: [] });
    expect(report.findings.some((f: { code: string }) => f.code === "LOCK")).toBe(true);
    const cli = await runDoctor(["--plan", "--registry", outside, "--gate-url", gate], app);
    expect(cli.lines.join("\n")).toContain("PROPOSE --registry " + gate);
    expect(cli.lines.join("\n")).toContain("Remaining if these settings take effect: 0");
    expect(json(await plan("--registry", gate))).toMatchObject({ exitCode: 0, changes: [], remaining: [] });
  });

  it("respects pnpm workspace registries and retains explicit dependency prefixes", async () => {
    await put("pnpm-workspace.yaml", "packages:\n  - 'packages/*'\nregistries:\n  default: " + gate + "\n  '@team': " + outside + "\n");
    await put("package.json", { name: "app", dependencies: { "@team/tool": "^1", "explicit": "npmjs:other@1.0.0" } });
    const report = json(await plan());
    expect(report).toMatchObject({ manager: "pnpm", exitCode: 1,
      changes: [{ key: "@team:registry", origin: "pnpm-workspace.yaml", target: path.join(app, "pnpm-workspace.yaml") }],
      remaining: [{ code: "PREFIX", package: "other" }] });
  });

  it("returns a sanitized error for invalid plans without leaking the underlying URL or parser input", async () => {
    for (const args of [["--plan"], ["--check-github"], ["--gate-url", gate + "?auth=" + secret],
        ["--gate-url", "http://me:" + secret + "@localhost/"]]) {
      const result = await plan(...args);
      expect(json(result).exitCode).toBe(2);
      expect(result.lines[0]).not.toContain(secret);
    }
    await put(config, { [secret]: 1 }, server);
    expect(json(await plan()).error).toContain("Miopa configuration");
  });

  const setup = (...args: string[]) => runDoctor(["--server-dir", server, "--setup", "--json", ...args], app);

  it("checks an actual loopback Miopa instance before and after startup, separately from lock availability", async () => {
    expect(json(await init("--write")).exitCode).toBe(0);
    const running = await startServer({ ...await resolveStartCommandOptions([], server), port: 0 });
    const port = running.addresses()[0].port;
    try {
      await put(config, { port }, server);
      await put(".npmrc", "registry=http://127.0.0.1:" + port + "/");
      expect(json(await setup("--require-running"))).toMatchObject({ exitCode: 0, lockStatus: "SKIPPED",
        server: { delivery: "ACTIVE", policy: "NONE" }, runtime: { supported: true, manager: "npm" },
        policy: { authSource: "not required" }, routing: { findings: [] } });
    } finally { await running.close(); }
    expect(json(await setup("--require-running"))).toMatchObject({ exitCode: 2, server: { delivery: "UNCONFIRMED" } });
    const info = await runDoctor(["--setup", "--server-dir", server], app);
    expect(info.exitCode).toBe(0);
    expect(info.lines.join("\n")).toContain("SKIP No lockfile");
    expect(fetch).not.toHaveBeenCalled();
  });

  it("checks a pnpm lock from a first-time installation without granting public dependencies", async () => {
    await put("pnpm-lock.yaml", "lockfileVersion: '9.0'\npackages:\n  example@1.2.3: { resolution: {} }\n");
    const preview = json(await init("--write"));
    expect(preview).toMatchObject({ exitCode: 0, manager: "pnpm" });
    expect(json(await setup())).toMatchObject({ exitCode: 1, lockStatus: "FAIL", runtime: { manager: "pnpm" },
      lockCheck: { packages: [{ name: "example", reasonCode: "ALLOWLIST_MISS" }] } });
    expect(fetch).not.toHaveBeenCalled();
  });

  it("preflights both documents before pnpm config dependencies are installed", async () => {
    vi.stubEnv("pnpm_config_store_dir", path.join(root, "store"));
    vi.stubEnv("pnpm_config_cache_dir", path.join(root, "pnpm-cache"));
    await put("pnpm-workspace.yaml", "configDependencies:\n  miopa-test-config: 1.2.3\n");
    const resolution = "{resolution: {integrity: sha512-" + Buffer.alloc(64, 1).toString("base64") + "}}";
    const lock = [
      "---", "lockfileVersion: '9.0'", "importers:", "  .:", "    configDependencies:",
      "      miopa-test-config: {specifier: 1.2.3, version: 1.2.3}",
      "packages:", "  miopa-test-config@1.2.3: " + resolution, "snapshots:", "  miopa-test-config@1.2.3: {}",
      "---", "lockfileVersion: '9.0'", "importers:", "  .:", "    dependencies:",
      "      app-lib: {specifier: 2.0.0, version: 2.0.0}",
      "packages:", "  app-lib@2.0.0: " + resolution, "snapshots:", "  app-lib@2.0.0: {}", ""
    ].join("\n");
    await put("pnpm-lock.yaml", lock);
    expect(json(await init("--write"))).toMatchObject({ exitCode: 0, manager: "pnpm" });
    expect(json(await setup())).toMatchObject({ exitCode: 1, lockStatus: "FAIL",
      lockCheck: { packages: [
        { name: "app-lib", reasonCode: "ALLOWLIST_MISS" },
        { name: "miopa-test-config", reasonCode: "ALLOWLIST_MISS" }
      ] } });
    expect(await readFile(path.join(app, "pnpm-lock.yaml"), "utf8")).toBe(lock);
    expect(await readdir(app)).not.toContain("node_modules");
    expect(fetch).not.toHaveBeenCalled();
  });

  it("distinguishes missing enforce rules, malformed locks and rejected options", async () => {
    await put(".npmrc", "registry=" + gate);
    const missing = json(await setup());
    expect(missing.exitCode).toBe(2);
    expect(missing.policy.messages.join(" ")).toContain("allowlist");
    await put(list, { packages: {} }, server);
    await put("package-lock.json", "{ " + secret);
    const broken = await setup();
    expect(json(broken)).toMatchObject({ exitCode: 2, lockStatus: "ERROR" });
    expect(broken.lines[0]).not.toContain(secret);
    for (const args of [["--setup", "pkg"], ["--setup", "--plan"], ["--check-npm"], ["--require-running"], ["--json"]]) {
      expect((await runDoctor(args, app)).exitCode).toBe(2);
    }
    expect(fetch).not.toHaveBeenCalled();
  });

  it("only checks public npm release age with explicit consent", async () => {
    await put(config, { mode: "through", security: { releaseAge: { minimumDays: 2 } } }, server);
    await put(".npmrc", "registry=" + gate);
    await put("package-lock.json", { lockfileVersion: 3, packages: { "node_modules/left-pad": { version: "1.0.0" } } });
    vi.mocked(fetch).mockResolvedValue(Response.json({ time: { "1.0.0": "2020-01-01T00:00:00Z" } }));
    expect(json(await setup())).toMatchObject({ exitCode: 2, lockCheck: {
      packages: [{ reasonCode: "RELEASE_AGE_UNCONFIRMED" }] } });
    expect(fetch).not.toHaveBeenCalled();
    expect(json(await setup("--check-npm"))).toMatchObject({ exitCode: 0, lockCheck: { summary: { PASS: 1 } } });
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it("keeps server and client settings intact when one target is not a regular file", async () => {
    await mkdir(path.join(server, list));
    expect(json(await init("--write"))).toMatchObject({ exitCode: 2, written: [] });
    expect(await readdir(server)).toEqual([list]);
    expect(await readdir(app)).toEqual(["package.json"]);
    const report = await runInit(["--server-dir", path.join(root, "absent"), "--write", "--json"], app);
    expect(json(report)).toMatchObject({ exitCode: 2, written: [] });
    expect(await readdir(app)).toEqual(["package.json"]);
  });

  it("pinpoints invalid mode, port, shared policy and syntax without including the bad values", async () => {
    const problems: [unknown, string][] = [
      [{ mode: secret }, "MIOPA_MODE"], [{ port: 99999 }, "MIOPA_PORT"],
      [{ sharedPolicy: { repository: "https://" + secret } }, "sharedPolicy.repository"],
      ["{ " + secret, "JSON syntax"]
    ];
    for (const [body, setting] of problems) {
      await put(config, body, server);
      const result = await plan();
      expect(result.exitCode).toBe(2);
      expect(json(result).error).toContain(setting);
      expect(result.lines[0]).not.toContain(secret);
    }
    await put("package-lock.json", {});
    await put("pnpm-lock.yaml", "");
    expect(json(await plan()).error).toContain("--manager");
    vi.stubEnv("PATH", "");
    expect(json(await plan("--manager", "pnpm")).error).toContain("PATH");
  });

  it("handles pnpm built-ins, scoped .npmrc settings, environment precedence and edits in a shared directory", async () => {
    await put(".npmrc", "registry=" + outside + "\n@team:registry=" + outside);
    const start = json(await runInit(["--json", "--manager", "pnpm"], app));
    expect(start.steps.join(" ")).toContain("private registry");
    const local = json(await plan("--manager", "pnpm"));
    expect(local.changes).toHaveLength(2);
    expect(local.changes.every((edit: { origin: string }) => edit.origin === "project")).toBe(true);
    expect(local.remaining).toEqual([]);
    await put("package.json", { name: "app", dependencies: { "@jsr/test": "1.0.0" } });
    vi.stubEnv("pnpm_config_registry", "https://other.example/");
    const changed = json(await plan("--manager", "pnpm"));
    expect(changed.changes).toEqual(expect.arrayContaining([
      expect.objectContaining({ key: "@jsr:registry" }),
      expect.objectContaining({ target: "pnpm_config_registry" })
    ]));
  });

  it("reports missing member locks even when other pnpm projects can be checked", async () => {
    const member = path.join(app, "packages", "member");
    await mkdir(member, { recursive: true });
    await put("package.json", { name: "member", version: "1.0.0" }, member);
    await put(config, { mode: "through" }, server);
    await put("pnpm-workspace.yaml", "packages: [packages/*]\nsharedWorkspaceLockfile: false\nregistries:\n  default: " + outside);
    await put("pnpm-lock.yaml", `lockfileVersion: '9.0'
importers:
  .:
    dependencies:
      left-pad:
        specifier: 1.0.0
        version: 1.0.0
packages:
  left-pad@1.0.0: { resolution: {integrity: sha512-dGVzdA==} }
snapshots:
  left-pad@1.0.0: {}
`, member);
    const result = json(await setup());
    expect(result).toMatchObject({ lockStatus: "ERROR", exitCode: 2, lockCheck: { summary: { BYPASS: 1 } },
      routing: { changes: [{ key: "registry", origin: "pnpm-workspace.yaml" }] } });
    expect(result.errors.join(" ")).toContain("Missing member lockfiles");
    expect(result.missingLockDirs).toEqual([app]);
    expect(fetch).not.toHaveBeenCalled();
  });

  it("previews an IPv6 gate without rewriting an existing policy selection", async () => {
    await put(config, { host: "::1", sharedPolicy: { repository: "team/policy", ref: "live" } }, server);
    const preview = json(await init("--policy", "team/policy"));
    expect(preview.files[0].proposal).toBe("");
    expect(preview.files[1].proposal).toBe("registry=http://[::1]:4873/\n");
    expect(fetch).not.toHaveBeenCalled();
  });

  it("rejects npm global prefixes outside the project and global mode even with an ancestor prefix", async () => {
    const elsewhere = path.join(root, "global");
    await mkdir(elsewhere);
    vi.stubEnv("npm_config_prefix", elsewhere);
    vi.stubEnv("npm_config_global", "true");
    const preview = json(await runInit(["--write", "--json"], app));
    expect(preview).toMatchObject({ exitCode: 2, written: [] });
    expect(preview.error).toContain("global mode");
    expect(await readdir(elsewhere)).toEqual([]);
    expect(json(await plan()).error).toContain("npm_config_global");
    vi.stubEnv("npm_config_prefix", root);
    expect(json(await setup())).toMatchObject({ exitCode: 2, error: expect.stringContaining("global mode") });
    expect(fetch).not.toHaveBeenCalled();
    expect(await readdir(app)).toEqual(["package.json"]);
  });

  it("leaves concurrent creations untouched and lists files that were successfully created", async () => {
    const fs = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");
    const rc = path.join(app, ".npmrc");
    vi.mocked(writeFile).mockImplementationOnce(fs.writeFile).mockImplementationOnce(fs.writeFile)
      .mockImplementationOnce(async (file, content, options) => {
        await fs.writeFile(rc, "registry=" + outside);
        return fs.writeFile(file, content, options);
      });
    const result = json(await init("--write"));
    expect(result).toMatchObject({ exitCode: 2, written: [path.join(server, list), path.join(server, config)] });
    expect(await readFile(rc, "utf8")).toBe("registry=" + outside);
  });

  it("traces npm lock URL replacement to the default registry despite a correct scope and a package filter", async () => {
    await put(".npmrc", "registry=" + outside + "\n@team:registry=" + gate);
    await put("package-lock.json", { lockfileVersion: 3, packages: {
      "node_modules/@team/core": { version: "1.0.0", resolved: "https://registry.npmjs.org/@team/core/-/core-1.0.0.tgz" }
    } });
    const info = json(await plan("@team/core"));
    expect(info).toMatchObject({ exitCode: 1, findings: [{ code: "LOCK", key: "registry", origin: "project",
      suggestion: expect.stringContaining("replace-registry-host") }], changes: [{ proposal: "registry=" + gate }], remaining: [] });
    await put(".npmrc", "registry=" + outside + "\n@team:registry=" + gate + "\nreplace-registry-host=never\n");
    expect(json(await plan("@team/core"))).toMatchObject({ changes: [], remaining: [{ code: "LOCK" }] });
  });

  it("never recommends a wildcard listen address to a client", async () => {
    await put(config, { mode: "through", host: "0.0.0.0" }, server);
    await put(".npmrc", "registry=http://0.0.0.0:4873/");
    expect(json(await plan())).toMatchObject({ changes: [{ proposal: "registry=" + gate }], remaining: [] });
    await put(config, { mode: "through", host: "::" }, server);
    expect(json(await setup())).toMatchObject({ routing: {
      changes: [{ proposal: "registry=http://[::1]:4873/" }], remaining: [] } });
    expect(json(await plan("--gate-url", "http://[::]:4873/")).exitCode).toBe(2);
  });

  it("counts a pnpm root only once when the CLI expands its directory alias", async () => {
    await put(config, { mode: "through" }, server);
    await put(".npmrc", "registry=" + gate);
    await put("pnpm-workspace.yaml", "packages: [packages/*]\nsharedWorkspaceLockfile: false\n");
    await put("package.json", { name: "app", dependencies: { explicit: "npmjs:other@1.0.0" } });
    const alias = path.join(root, "workspace-alias");
    await symlink(app, alias, process.platform === "win32" ? "junction" : "dir");
    const result = json(await setup("--project", alias));
    expect(result).toMatchObject({ exitCode: 1, lockStatus: "SKIPPED",
      missingLockDirs: [alias], routing: { root: alias, findings: [{ code: "PREFIX", package: "other" }] } });
  });
});
