import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { create } from "tar";
import { runDoctor } from "../src/doctor";
import { clientRegistries, inspectClient, managerInvocation } from "../src/doctor-client";
import { manifestInputs, overrideInputs, parseDependencySpec, readDoctorLock } from "../src/doctor-inputs";

const gate = "http://127.0.0.1:4873/";
const other = "https://outside.example.test/";
const assigned = "https://internal.example.test/repo/";
const bin = path.resolve("node_modules/.bin");

describe.sequential("doctor", () => {
  let root: string;
  let server: string;
  let client: string;
  const json = (dir: string, name: string, body: unknown) => writeFile(path.join(dir, name), JSON.stringify(body));
  beforeEach(async () => {
    root = await mkdtemp(path.join(os.tmpdir(), "miopa doctor-"));
    client = path.join(root, "consumer");
    server = path.join(root, "gate");
    await Promise.all([mkdir(client), mkdir(path.join(server, "vendor"), { recursive: true })]);
    await Promise.all([
      json(client, "package.json", { name: "consumer", private: true }),
      json(server, "miopa.config.json", { localDir: "vendor", packageSources: {
        "@team/*": assigned, "@team/offline": "local", legacy: assigned
      } }),
      writeFile(path.join(server, ".npmrc"), "registry=https://server.example.test/\n"),
      writeFile(path.join(client, ".npmrc"), `registry=${gate}\n`),
      writeFile(path.join(root, "user.npmrc"), `registry=${other}\n`),
      writeFile(path.join(root, "global.npmrc"), "registry=https://global.example.test/\n")
    ]);
    vi.stubEnv("PATH", bin + path.delimiter + process.env.PATH);
    vi.stubEnv("npm_config_userconfig", path.join(root, "user.npmrc"));
    vi.stubEnv("npm_config_globalconfig", path.join(root, "global.npmrc"));
    vi.stubEnv("npm_config_cache", path.join(root, "cache"));
    vi.stubEnv("npm_config_registry", undefined);
    vi.stubEnv("MIOPA_CONFIG", undefined);
    vi.spyOn(os, "homedir").mockReturnValue(root);
  });
  afterEach(async () => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    await rm(root, { recursive: true, force: true });
  });
  const doctor = (...args: string[]) => runDoctor(["--server-dir", server, ...args], client);

  it("identifies a loose package by manifest before the first startup", async () => {
    await mkdir(path.join(server, "package"));
    await json(server, "package/package.json", { name: "private-tool", version: "1.0.0" });
    await create({ cwd: server, file: path.join(server, "vendor", "unrelated.tgz"), gzip: true }, ["package/package.json"]);
    const result = await doctor("private-tool");
    expect(result.lines.join("\n")).toContain("gate policy private-tool -> local");
  });

  it("reads npm workspace root over user settings, ignores a member npmrc and explains exact or scoped sources", async () => {
    const member = path.join(client, "packages/member");
    await mkdir(member, { recursive: true });
    await json(client, "package.json", { name: "monorepo", private: true, workspaces: ["packages/*"] });
    await json(member, "package.json", { name: "member", version: "1.0.0", dependencies: { "@team/offline": "1.0.0" } });
    const memberRc = path.join(member, ".npmrc");
    await writeFile(memberRc, `registry=${other}\n`);
    const { lines, exitCode } = await runDoctor(["--server-dir", server], member);
    expect(exitCode).toBe(0);
    const out = lines.join("\n");
    expect(out).toContain("npm ignores nested project configuration:");
    expect(out).toContain("gate policy @team/offline -> local");
    expect(out).toContain("gate policy @team/* -> " + assigned);
    expect(out).toContain("gate policy (unassigned) -> https://server.example.test/");
    expect(out).toContain("Lockfile: none");
    expect(await readFile(memberRc, "utf8")).toBe(`registry=${other}\n`);
  }, 15000);

  it("preserves scoped user settings with a project registry, environment and one-shot default overrides", async () => {
    await writeFile(path.join(root, "user.npmrc"), `@team:registry=${other}\n`);
    vi.stubEnv("npm_config_registry", "https://env.example.test/");
    const result = await doctor();
    expect(result.exitCode).toBe(1);
    expect(result.lines.join("\n")).toContain("BYPASS (default): client https://env.example.test/");
    expect(result.lines.join("\n")).toContain("BYPASS @team/*: client " + other);
    const overridden = await doctor("--registry", gate, "legacy");
    expect(overridden.exitCode).toBe(0);
    expect(overridden.lines.join("\n")).toContain("gate policy legacy -> " + assigned);
    const scoped = await doctor("--registry", gate, "@team/offline");
    expect(scoped.exitCode).toBe(1);
    expect(scoped.lines.join("\n")).toContain("BYPASS @team/offline: client " + other);
  }, 15000);

  it("applies npm's default scope and expands registry environment variables", async () => {
    vi.stubEnv("MIOPA_TEST_SCOPE_REGISTRY", other);
    await writeFile(path.join(client, ".npmrc"), `registry=${gate}\nscope=team\n@team:registry=\${MIOPA_TEST_SCOPE_REGISTRY}\n`);
    const report = await doctor("legacy");
    expect(report.exitCode).toBe(1);
    expect(report.lines.join("\n")).toContain("BYPASS legacy: client " + other);
  }, 15000);

  it("uses the client's original scope spelling and the gate's canonical local assignment", async () => {
    await writeFile(path.join(client, ".npmrc"), `registry=${gate}\n@Team:registry=${other}\n`);
    const focused = await doctor("@Team/offline");
    expect(focused.exitCode).toBe(1);
    expect(focused.lines.join("\n")).toContain(`client ${other}; gate policy @team/offline -> local`);
    expect((await doctor("@team/offline")).exitCode).toBe(0);
    await json(client, "package.json", { name: "consumer", dependencies: { "@team/offline": "1" } });
    expect((await doctor("@Team/offline")).exitCode).toBe(1);
    await json(client, "package.json", { name: "consumer", dependencies: { alias: "npm:@Team/offline@1" } });
    const alias = await doctor("alias");
    expect(alias.exitCode).toBe(1);
    expect(alias.lines.join("\n")).toContain(`client ${other}; gate policy @team/offline -> local`);
  }, 15000);

  it("detects a credentialed scope omitted from npm config JSON and ignores publish-only settings", async () => {
    await writeFile(path.join(root, "user.npmrc"), "@team:registry=https://user:fixture-secret@outside.example.test/\n");
    await json(client, "package.json", { name: "consumer", publishConfig: { "@team:registry": gate } });
    const result = await doctor("@team/offline");
    expect(result.exitCode).toBe(1);
    expect(result.lines.join("\n")).toContain("BYPASS @team/offline: client " + other);
    expect(result.lines.join("\n")).not.toContain("fixture-secret");
  }, 15000);

  it("checks direct URLs throughout the workspace, resolves npm aliases, distinguishes links and redacts secrets", async () => {
    await json(client, "package.json", { name: "root", workspaces: ["members/*"] });
    const one = path.join(client, "members/one");
    await mkdir(one, { recursive: true });
    await json(one, "package.json", { name: "one", version: "1.0.0", dependencies: {
      content: "https://user:fixture-secret@outside.example.test/one.tgz?token=fixture-secret",
      alias: "npm:@team/offline@^1", sibling: "file:../two", other: "github:example/other"
    } });
    const { lines, exitCode } = await doctor();
    expect(exitCode).toBe(1);
    const out = lines.join("\n");
    expect(out).toContain("content (workspace one/package.json): direct URL");
    expect(out).toContain("other (workspace one/package.json): direct Git");
    expect(out).toContain("LOCAL sibling");
    expect(out).not.toContain("fixture-secret");
    const focus = await doctor("@team/offline");
    expect(focus.exitCode).toBe(0);
    expect(focus.lines.join("\n")).not.toContain("outside.example.test");
  }, 15000);

  it("checks npm lockfile host replacement, direct archives and reverse proxy path boundaries", async () => {
    const base = gate + "npm/";
    await writeFile(path.join(client, ".npmrc"), `registry=${base}\n`);
    await json(client, "package-lock.json", { lockfileVersion: 3, packages: {
      "node_modules/legacy": { version: "1.0.0", resolved: "https://registry.npmjs.org/legacy/-/legacy.tgz" },
      "node_modules/alias": { name: "@team/tool", version: "1.0.0", resolved: base + "@team/tool/-/file.tgz" },
      "node_modules/other": { version: "1.0.0", resolved: gate + "npm-other/other/-/file.tgz" }
    } });
    expect((await doctor("legacy", "--gate-url", base)).exitCode).toBe(0);
    const all = await doctor("--gate-url", base);
    expect(all.exitCode).toBe(1);
    expect(all.lines.filter(line => line.startsWith("BYPASS"))).toHaveLength(1);
    expect(all.lines.join("\n")).toContain("other (package-lock.json)");
    await writeFile(path.join(client, ".npmrc"), `registry=${base}\nreplace-registry-host=never\n`);
    const direct = await doctor("legacy", "--gate-url", base);
    expect(direct.lines.join("\n")).toContain("locked archive at https://registry.npmjs.org");
  }, 20000);

  it("prefers shrinkwrap to package-lock and checks version-one nested dependencies", async () => {
    await json(client, "package-lock.json", { lockfileVersion: 3, packages: {} });
    await json(client, "npm-shrinkwrap.json", { lockfileVersion: 1, dependencies: {
      parent: { version: "1.0.0", dependencies: { legacy: { version: "1.0.0", resolved: other + "archive.tgz" } } }
    } });
    const result = await doctor("legacy");
    expect(result.exitCode).toBe(1);
    expect(result.lines.join("\n")).toContain("legacy (npm-shrinkwrap.json): locked archive");
    await writeFile(path.join(client, "npm-shrinkwrap.json"), "unreadable-json-with-fixture-secret");
    await expect(doctor()).rejects.toThrow(/Invalid JSON object in .*npm-shrinkwrap.json/);
  }, 15000);

  it("uses pnpm workspace routing and identifies explicit tarball locations in its lock", async () => {
    const member = path.join(client, "packages/one");
    await mkdir(member, { recursive: true });
    await json(member, "package.json", { name: "pnpm-member", dependencies: { "@team/offline": "1.0.0" } });
    await writeFile(path.join(client, "pnpm-workspace.yaml"), `packages:\n  - packages/*\nregistries:\n  "@team": ${other}\n  "@unused": ${other}\n`);
    await writeFile(path.join(client, "pnpm-lock.yaml"), [
      "lockfileVersion: '9.0'", "importers:", "  .: {}", "packages:", "  legacy@1.0.0:",
      `    resolution: {tarball: ${other}legacy.tgz}`
    ].join("\n"));
    const result = await runDoctor(["--server-dir", server], member);
    expect(result.exitCode).toBe(1);
    expect(result.lines.join("\n")).toContain("Client: pnpm");
    expect(result.lines.join("\n")).toContain("BYPASS @team/*: client " + other);
    expect(result.lines.join("\n")).toContain("BYPASS @unused/*: client " + other);
    expect(result.lines.join("\n")).toContain("legacy (pnpm-lock.yaml): locked archive");
  }, 15000);

  it("lists the effective pnpm members without installing config dependencies or losing exclusions", async () => {
    vi.stubEnv("pnpm_config_store_dir", path.join(root, "store"));
    vi.stubEnv("pnpm_config_cache_dir", path.join(root, "pnpm-cache"));
    for (const dir of ["apps/web", "other", "libs/shared", "libs/excluded"]) {
      await mkdir(path.join(client, dir), { recursive: true });
      await json(path.join(client, dir), "package.json", { name: path.basename(dir) });
    }
    const file = path.join(client, "pnpm-workspace.yaml");
    const config = "configDependencies:\n  miopa-test-plugin: 1.0.0\n";
    await writeFile(file, config);
    expect((await inspectClient(client, "pnpm")).manifests.map(m => m.data.name)).toEqual(["consumer"]);
    await writeFile(file, config + "packages: ['apps/*', 'libs/*', '!libs/excluded']\nsharedWorkspaceLockfile: false\n");
    const result = await inspectClient(path.join(client, "apps/web"), "pnpm");
    expect(result.manifests.map(m => m.data.name).sort()).toEqual(["consumer", "shared", "web"]);
    // pnpm can expand an 8.3 TEMP path on Windows while the caller keeps
    // its original spelling. Check each physical member, including the root.
    expect(result.lockDirs[0]).toBe(client);
    const physicalRoot = await realpath(client);
    const directories = await Promise.all(result.lockDirs.map(dir => realpath(dir)));
    expect(directories.sort()).toEqual([physicalRoot, path.join(physicalRoot, "apps/web"), path.join(physicalRoot, "libs/shared")]);
    await expect(readFile(path.join(client, "node_modules/.pnpm-config/miopa-test-plugin/package.json")))
      .rejects.toMatchObject({ code: "ENOENT" });
    await writeFile(file, config + "include:\n  miopa-test-plugin: [minimumReleaseAge]\n");
    await expect(inspectClient(client, "pnpm")).rejects.toThrow("Could not read pnpm settings");
  }, 15000);

  it("does not expand an empty or invalid pnpm member selection to every subdirectory", async () => {
    await mkdir(path.join(client, "other"));
    await json(client, "other/package.json", { name: "other" });
    const file = path.join(client, "pnpm-workspace.yaml");
    const config = "configDependencies:\n  miopa-test-plugin: 1.0.0\n";
    await writeFile(file, config + "packages: []\n");
    const result = await inspectClient(client, "pnpm");
    expect(result.manifests.map(m => m.data.name)).toEqual(["consumer"]);
    await writeFile(file, config + "packages: ['   ']\n");
    await expect(inspectClient(client, "pnpm")).rejects.toThrow("Invalid pnpm workspace packages");
  }, 15000);

  it("keeps workspace patterns in separate arguments or quoted environment variables on Windows", () => {
    const execution = { file: "pnpm.cmd", env: {} };
    const pattern = "apps with spaces/*";
    const result = managerInvocation(execution, ["list"], [pattern]);
    if (process.platform === "win32") {
      expect(result.options.env).toMatchObject({ MIOPA_WORKSPACE_0: pattern });
      expect(result.argv.join(" ")).not.toContain(pattern);
      expect(() => managerInvocation(execution, ["list"], ['invalid"pattern'])).toThrow("Unsupported pnpm workspace pattern");
    } else {
      expect(result.argv).toEqual(["list", "--workspace-packages=" + pattern]);
    }
  });

  it("checks pnpm boot selectors and archives as well as the final project", async () => {
    const file = path.join(client, "pnpm-lock.yaml");
    const boot = [
      "---", "lockfileVersion: '9.0'", "importers:", "  .:",
      "    configDependencies:", "      config: {specifier: 'npm:@team/cfg@1', version: '@team/cfg@1.0.0'}",
      "    packageManagerDependencies:", "      pnpm: {specifier: 12.23.0, version: 12.23.0}",
      "packages:", "  '@team/cfg@1.0.0':", `    resolution: {tarball: ${other}cfg.tgz}`,
      "  pnpm@12.23.0: {resolution: {}}", ""
    ].join("\n");
    const project = [
      "---", "lockfileVersion: '9.0'", "importers:", "  .: {}", "packages:", "  app@1.0.0:",
      `    resolution: {tarball: ${other}app.tgz}`, ""
    ].join("\n");
    await writeFile(file, boot + project);
    const { inputs } = await readDoctorLock(client, "pnpm");
    expect(inputs).toEqual(expect.arrayContaining([
      expect.objectContaining({ name: "@team/cfg", alias: "config" }),
      expect.objectContaining({ name: "pnpm", spec: "12.23.0" }),
      expect.objectContaining({ name: "app", resolved: other + "app.tgz" })
    ]));
    const out = (await doctor("--manager", "pnpm")).lines.join("\n");
    for (const name of ["@team/cfg", "app"]) expect(out).toContain(name + " (pnpm-lock.yaml): locked archive");
    const missing = boot.replace("  pnpm@12.23.0: {resolution: {}}", "") +
      project + "  pnpm@12.23.0: {resolution: {}}\n";
    for (const text of [boot, project + boot, boot + project + project, missing, boot + project + "bad: [fixture-secret"]) {
      await writeFile(file, text);
      await expect(readDoctorLock(client, "pnpm")).rejects.toThrow(/pnpm|YAML/);
    }
  });

  it("accepts both pnpm registry declaration formats", () => {
    const old = clientRegistries({ registries: { default: gate, "@team": assigned } }, "pnpm");
    expect(old.registry).toBe(gate);
    expect(old.scopes.get("@team")).toBe(assigned);
    const newFormat = clientRegistries({ registry: other, registries: {
      [gate]: { scopes: ["@"] }, [assigned]: { scopes: ["@team"], prefix: "corp" }
    } }, "pnpm");
    expect(newFormat.registry).toBe(gate);
    expect(newFormat.prefixes.get("corp")).toBe(assigned);
  });

  it("rejects ambiguous inputs and unsafe selector arguments", async () => {
    await json(client, "package-lock.json", {});
    await writeFile(path.join(client, "pnpm-lock.yaml"), "lockfileVersion: '9.0'");
    await expect(doctor()).rejects.toThrow("Both npm and pnpm");
    await expect(doctor("@team/tool@1")).rejects.toThrow("miopa doctor");
    await expect(doctor("one", "two")).rejects.toThrow("miopa doctor");
    await expect(doctor("--manager", "yarn")).rejects.toThrow("--manager");
  });

  it("rejects malformed lockfile sections, unknown formats and malformed server config without echoing contents", async () => {
    await json(client, "package-lock.json", { lockfileVersion: 3, packages: "fixture-secret" });
    await expect(readDoctorLock(client, "npm")).rejects.toThrow("packages in");
    await writeFile(path.join(client, "pnpm-lock.yaml"), "lockfileVersion: 42\n");
    await expect(readDoctorLock(client, "pnpm")).rejects.toThrow("Unsupported pnpm lockfile version");
    await writeFile(path.join(server, "miopa.config.json"), "fixture-secret-invalid-json");
    await expect(doctor("--manager", "npm")).rejects.toThrow(/^Invalid JSON in .*miopa\.config\.json\.$/);
  }, 15000);

  it("checks root npm overrides without a lock and follows aliases and filesystem declarations by their actual source", async () => {
    await writeFile(path.join(client, ".npmrc"), `registry=${other}\n@team:registry=${gate}\n`);
    await json(client, "package.json", { name: "consumer", dependencies: {
      alias: "npm:@team/real@^1", sibling: "../workspace/three/parts", base: "npm:@team/base@1"
    }, overrides: { "parent@^1": { "@team/redirect": other + "fixture.tgz", replacement: "$base" } } });
    for (const [focus, evidence] of [["alias", "OK @team/real:"], ["sibling", "LOCAL sibling"], ["replacement", "OK @team/base (conditional"]]) {
      const report = await doctor(focus);
      expect(report.lines.join("\n")).toContain(evidence);
      expect(report.exitCode).toBe(0);
    }
    const redirect = await doctor("@team/redirect");
    expect(redirect.exitCode).toBe(1);
    expect(redirect.lines.join("\n")).toMatch(/REVIEW @team\/redirect \(conditional .*overrides\): direct URL/);
  }, 30000);

  it("reads pnpm override, catalog and registry-qualified lockfile routes without confusing a registry prefix with an alias", async () => {
    await json(client, "package.json", { name: "consumer", dependencies: { alias: "catalog:", changed: "*" } });
    await writeFile(path.join(client, "pnpm-workspace.yaml"), [
      "packages: []", "catalog:", '  alias: "npm:@team/offline@1"', "overrides:",
      `  changed: "${other}payload.tgz"`, "registries:", `  ${other}:`, "    prefix: work"
    ].join("\n"));
    await writeFile(path.join(client, "pnpm-lock.yaml"), [
      "lockfileVersion: '9.0'", "packages:", "  legacy@work:1.0.0:", "    resolution: {integrity: sha512-fixture}"
    ].join("\n"));
    const alias = await doctor("alias");
    expect(alias.lines.join("\n")).toContain("OK @team/offline:");
    expect(alias.exitCode).toBe(0);
    for (const name of ["legacy", "changed"]) {
      const result = await doctor(name);
      expect(result.exitCode).toBe(1);
      expect(result.lines.join("\n")).toContain("BYPASS " + name);
      expect(result.lines.join("\n")).toContain("outside.example.test");
    }
  }, 25000);

  it("flags obsolete archive routes after switching between local and registry sources", async () => {
    await json(client, "package-lock.json", { lockfileVersion: 3, packages: {
      "node_modules/@team/offline": { resolved: gate + "@team/offline/-/miopa-registry/1.0.0.tgz" },
      "node_modules/legacy": { resolved: gate + "legacy/-/miopa-local/former.tgz" },
      "node_modules/unassigned": { resolved: gate + "unassigned/-/miopa-registry/1.0.0.tgz" }
    } });
    const result = await doctor();
    expect(result.lines.filter(line => line.startsWith("REVIEW"))).toHaveLength(3);
    expect(result.exitCode).toBe(1);
  }, 15000);

  it("flags encoded Miopa archive markers even for packages without a source assignment", async () => {
    await json(client, "package-lock.json", { lockfileVersion: 3, packages: {
      "node_modules/escaped": { resolved: gate + "escaped/%2d/%6diopa-registry/1.0.0.tgz" },
      "node_modules/invalid": { resolved: gate + "invalid/-/miopa%2dlocal/1.0.0.tgz" },
      "node_modules/standard": { resolved: gate + "standard/-/standard-1.0.0.tgz" }
    } });
    const result = await doctor();
    expect(result.exitCode).toBe(1);
    expect(result.lines.filter(line => line.startsWith("REVIEW")).map(line => line.split(" ")[1]))
      .toEqual(["escaped", "invalid"]);
  }, 15000);

  it("uses the explicit config directory and an external gate path, and reports unreadable lock URLs without printing them", async () => {
    const url = "https://miopa.example.test/npm";
    await writeFile(path.join(client, ".npmrc"), "registry=" + url);
    await json(client, "package-lock.json", { lockfileVersion: 3, packages: {
      "node_modules/legacy": { version: "1.0.0", resolved: "ftp://fixture:secret@archive.example.test/pkg.tgz" }
    } });
    const args = ["--config", path.join(server, "miopa.config.json"), "--manager", "npm", "--gate-url", url, "legacy"];
    const report = await runDoctor(args, client);
    const output = report.lines.join("\n");
    expect(report.exitCode).toBe(1);
    expect(output).toContain("Gate: " + url + "/ (server directory: " + server);
    expect(output).toContain("gate policy legacy -> " + assigned);
    expect(output).toContain("unrecognized archive location");
    expect(output).not.toContain("secret");
    await expect(runDoctor(["--gate-url", "not-a-url"], client)).rejects.toThrow("Expected an HTTP(S) registry URL");
  }, 15000);

  it("rejects unrecognized managers and incomplete nested lock records", async () => {
    await json(client, "package.json", { name: "consumer", packageManager: "yarn@4.0.0" });
    await expect(doctor()).rejects.toThrow("Unsupported packageManager");
    await json(client, "package-lock.json", { lockfileVersion: 3, packages: { "node_modules/legacy": { resolved: false } } });
    await expect(doctor("--manager", "npm")).rejects.toThrow("Invalid resolved");
    await writeFile(path.join(client, "pnpm-lock.yaml"), "lockfileVersion: '9.0'\npackages:\n  'legacy@1.0.0': null\n");
    await expect(readDoctorLock(client, "pnpm")).rejects.toThrow("Expected an object");
  }, 15000);

  it("keeps optional dependency precedence and reports ambiguous or unreadable override rules", () => {
    expect(manifestInputs({ dependencies: { tool: other }, optionalDependencies: { tool: "file:./tool" } }, "root"))
      .toEqual([{ name: "tool", spec: "file:./tool", from: "root" }]);
    const settings = { overrides: { "parent@>=1>leaf:peer": "1", "@team/*:optional": other } };
    expect(overrideInputs("pnpm", {}, settings, "overrides")).toEqual([
      { name: "leaf", spec: "1", from: "overrides", conditional: true }, { name: "*", from: "overrides", review: expect.any(String) }
    ]);
    expect(() => overrideInputs("npm", { overrides: { tool: "$missing" } }, {}, "root")).toThrow("Unresolved override");
    const removal = { overrides: { "@team/*:optional": "-", "parent@>1>3d-tool": other } };
    expect(overrideInputs("pnpm", {}, removal, "root")).toEqual([{ name: "3d-tool", spec: other, from: "root", conditional: true }]);
    for (const selector of ["parent>child>leaf", "parent:peer>child", "parent>"]) {
      expect(() => overrideInputs("pnpm", {}, { overrides: { [selector]: "1" } }, "root")).toThrow("Invalid pnpm override selector");
    }
  });

  it("recognizes named catalogs, version-only registry prefixes, Git URLs and local archive paths", () => {
    const config = { registry: gate, catalogs: { team: { helper: "npm:@team/library@1" } }, namedRegistries: { work: other } };
    const registries = clientRegistries(config, "pnpm");
    const parse = (spec: string) => parseDependencySpec({ name: "helper", spec, from: "manifest" }, "pnpm", config, registries);
    expect(parse("catalog:team").parsed).toMatchObject({ type: "alias", subSpec: { name: "@team/library" } });
    expect(parse("work:^1")).toMatchObject({ prefix: other, parsed: { name: "helper", type: "range" } });
    expect(parse("work:@team/library@1").parsed).toMatchObject({ type: "alias", subSpec: { name: "@team/library" } });
    expect(parse("git+https://example.test/project.git").parsed?.type).toBe("git");
    expect(parse("./artifacts/archive.tgz").parsed?.type).toBe("file");
    expect(parse("artifacts/archive.tgz").parsed?.type).toBe("git");
    expect(parse("catalog:missing").parsed).toBeUndefined();
  });

  it("rejects incomplete routing inputs instead of silently dropping an archive or dependency", async () => {
    for (const lock of [{}, { lockfileVersion: 42 }, { lockfileVersion: 3 }, { lockfileVersion: 1, dependencies: { tool: null } }]) {
      await json(client, "package-lock.json", lock);
      await expect(readDoctorLock(client, "npm")).rejects.toThrow();
    }
    for (const text of ["[invalid", "[]", "lockfileVersion: '9.0'\nimporters:\n  .:\n    dependencies:\n      tool: {}",
      "lockfileVersion: '9.0'\npackages:\n  tool@1.0.0:\n    resolution: {tarball: 7}"]) {
      await writeFile(path.join(client, "pnpm-lock.yaml"), text);
      await expect(readDoctorLock(client, "pnpm")).rejects.toThrow();
    }
    expect(() => manifestInputs({ dependencies: { tool: false } }, "manifest")).toThrow("Invalid dependencies");
    expect(() => overrideInputs("pnpm", {}, { overrides: { tool: {} } }, "pnpm overrides")).toThrow("Invalid override");
  });

  it("flags aliases that change a protected name's assigned source but accepts aliases within the same repository", async () => {
    await json(client, "package.json", { name: "consumer", dependencies: {
      "@team/offline": "npm:public-tool@^1", "@team/helper": "npm:@team/tool@1"
    } });
    const viaPublic = await doctor("@team/offline");
    expect(viaPublic.exitCode).toBe(1);
    expect(viaPublic.lines.join("\n")).toContain("alias @team/offline has a different source assignment from target public-tool");
    expect((await doctor("@team/helper")).exitCode).toBe(0);
  }, 15000);

  it("inspects the root manifest while a newly declared npm workspace has no members yet", async () => {
    await json(client, "package.json", { name: "root", private: true, workspaces: ["packages/*"], dependencies: { sample: other + "sample.tgz" } });
    const result = await doctor("sample");
    expect(result.exitCode).toBe(1);
    expect(result.lines.join("\n")).toContain("direct URL");
  }, 15000);

  it("follows separate pnpm member lockfiles, even from the root, and reads package extensions as conditional routes", async () => {
    const member = path.join(client, "packages/member");
    await mkdir(member, { recursive: true });
    await json(member, "package.json", { name: "member", version: "1.0.0" });
    await writeFile(path.join(client, "pnpm-workspace.yaml"), [
      "packages: [packages/*]", "sharedWorkspaceLockfile: false", "packageExtensions:",
      "  'parent@1':", "    dependencies:", `      optional-tool: "${other}extension.tgz"`
    ].join("\n"));
    await writeFile(path.join(member, "pnpm-lock.yaml"), [
      "lockfileVersion: '9.0'", "packages:", "  legacy@1.0.0:", `    resolution: {tarball: ${other}binary.tgz}`
    ].join("\n"));
    const result = await doctor("--manager", "pnpm");
    expect(result.exitCode).toBe(1);
    expect(result.lines.join("\n")).toContain(path.join("packages", "member", "pnpm-lock.yaml"));
    expect(result.lines.join("\n")).toContain("BYPASS legacy (pnpm-lock.yaml)");
    expect(result.lines.join("\n")).toContain("REVIEW optional-tool (conditional pnpm packageExtensions)");
  }, 15000);

  it("reads explicit lock registries, unknown dependency protocols, alternate lock versions and ambiguous npm host replacement", async () => {
    await json(client, "package.json", { name: "consumer", dependencies: { custom: "custom:tool" } });
    await writeFile(path.join(client, ".npmrc"), `registry=${gate}\nreplace-registry-host=https://repo.example.test/old/\n`);
    await json(client, "package-lock.json", { lockfileVersion: 2, packages: {
      "node_modules/legacy": { version: "1.0.0", resolved: "https://repo.example.test/old/legacy/-/one.tgz" }
    } });
    const report = await doctor();
    expect(report.lines.join("\n")).toContain("URL-prefix lockfile replacement");
    expect(report.lines.join("\n")).toContain("REVIEW custom");
    await writeFile(path.join(client, "pnpm-lock.yaml"), "lockfileVersion: 5.4\npackages:\n  /legacy/1.0.0:\n    resolution: {registry: https://repo.example.test/}\n");
    expect((await doctor("--manager", "pnpm", "legacy")).lines.join("\n")).toContain("BYPASS legacy (pnpm-lock.yaml): client https://repo.example.test/");
  }, 15000);
});
