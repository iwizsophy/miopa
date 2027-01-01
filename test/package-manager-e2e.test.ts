import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { createRequire } from "node:module";
import path from "node:path";
import os from "node:os";
import type { AddressInfo } from "node:net";
import { execFile, spawn } from "node:child_process";
import { promisify } from "node:util";

import Fastify from "fastify";
import { extract } from "tar";
import { afterEach, describe, expect, it, vi } from "vitest";

import { createServer } from "../src/server";
import { resolveStartCommandOptions } from "../src/config";
import { generateAllowlist } from "../src/generate-allowlist";
import { runDoctor } from "../src/doctor";

type CommandResult = {
  code: number | null;
  stderr: string;
  stdout: string;
};

type RegistryVersion = {
  integrity: string;
  tarballBuffer: Buffer;
  tarballFileName: string;
};

type FixturePackageOptions = {
  dependencies?: Record<string, string>;
  mismatchIntegrityVersions?: string[];
  name: string;
  versions?: string[];
};

function getExecutable(name: "npm" | "npx"): string {
  return name;
}

function getBaseEnv(homeDir: string, cacheDir: string, userConfigPath: string): NodeJS.ProcessEnv {
  const overrides = {
    HOME: homeDir,
    LOCALAPPDATA: homeDir,
    USERPROFILE: homeDir,
    npm_config_cache: cacheDir,
    npm_config_fetch_retries: "0",
    npm_config_fetch_retry_maxtimeout: "1",
    npm_config_fetch_retry_mintimeout: "1",
    npm_config_fund: "false",
    npm_config_update_notifier: "false",
    npm_config_userconfig: userConfigPath
  };
  // Windows may expose inherited npm options in uppercase. A child must receive
  // only one spelling of each override to use this consumer's cache and config.
  const replaced = new Set(Object.keys(overrides).map(key => key.toLowerCase()));
  const inherited = Object.entries(process.env).filter(([key]) => !replaced.has(key.toLowerCase()));
  return { ...Object.fromEntries(inherited), ...overrides };
}

function sanitizeEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return Object.fromEntries(
    Object.entries(env).filter((entry): entry is [string, string] => typeof entry[1] === "string")
  );
}

async function runCommand(
  command: string,
  args: string[],
  options: {
    cwd: string;
    env: NodeJS.ProcessEnv;
  }
): Promise<CommandResult> {
  return await new Promise<CommandResult>((resolve, reject) => {
    const windowsCommand =
      process.platform === "win32"
        ? (process.env.ComSpec ?? "cmd.exe")
        : command;
    const windowsArgs =
      process.platform === "win32"
        ? [
            "/d",
            "/s",
            "/c",
            [command, ...args]
              .map((value) =>
                /[\s"&()^<>|]/.test(value) ? `"${value.replace(/"/g, '\\"')}"` : value
              )
              .join(" ")
          ]
        : args;
    const child = spawn(windowsCommand, windowsArgs, {
      cwd: options.cwd,
      env: sanitizeEnv(options.env),
      stdio: ["ignore", "pipe", "pipe"]
    });

    let stdout = "";
    let stderr = "";

    child.stdout.on("data", (chunk: Buffer | string) => {
      stdout += chunk.toString();
    });
    child.stderr.on("data", (chunk: Buffer | string) => {
      stderr += chunk.toString();
    });
    child.on("error", reject);
    child.on("close", (code) => {
      resolve({
        code,
        stderr,
        stdout
      });
    });
  });
}

function installWithPnpm(registry: string | undefined, options: { cwd: string; env: NodeJS.ProcessEnv }) {
  return promisify(execFile)(process.execPath, [
    require.resolve("pnpm/bin/pnpm.mjs"), "install", ...(registry ? ["--registry", registry] : []),
    "--ignore-scripts", "--store-dir", path.join(options.cwd, "store")
  ], { ...options, windowsHide: true });
}

async function createPackedPackage(
  workspaceRoot: string,
  packageName: string,
  version: string,
  dependencies?: Record<string, string>
): Promise<RegistryVersion> {
  const packageDir = path.join(workspaceRoot, `${packageName}-${version}`);
  await mkdir(packageDir, { recursive: true });
  await writeFile(
    path.join(packageDir, "package.json"),
    JSON.stringify(
      {
        bin: {
          [packageName.split("/").at(-1)!]: "bin.js"
        },
        dependencies,
        description: "fixture package for miopa package manager e2e tests",
        main: "index.js",
        name: packageName,
        version
      },
      null,
      2
    ),
    "utf8"
  );

  await writeFile(
    path.join(packageDir, "index.js"),
    "module.exports = require('./package.json').version;\n",
    "utf8"
  );
  await writeFile(
    path.join(packageDir, "bin.js"),
    "#!/usr/bin/env node\nconsole.log(require('./package.json').version);\n",
    "utf8"
  );

  const packResult = await runCommand(getExecutable("npm"), ["pack"], {
    cwd: packageDir,
    env: getBaseEnv(
      path.join(workspaceRoot, "pack-home"),
      path.join(workspaceRoot, "pack-cache"),
      path.join(workspaceRoot, "pack-home", ".npmrc")
    )
  });

  if (packResult.code !== 0) {
    throw new Error(`npm pack failed: ${packResult.stderr}`);
  }

  const tarballFileName = packResult.stdout.trim().split(/\r?\n/).at(-1)?.trim();
  if (!tarballFileName) {
    throw new Error("npm pack did not produce a tarball name.");
  }

  const tarballPath = path.join(packageDir, tarballFileName);
  const tarballBuffer = await readFile(tarballPath);
  const integrity = `sha512-${createHash("sha512").update(tarballBuffer).digest("base64")}`;

  return {
    integrity,
    tarballBuffer,
    tarballFileName
  };
}

async function createFixtureRegistry(workspaceRoot: string, packages: FixturePackageOptions[]) {
  const registryPackages = new Map<string, Map<string, RegistryVersion>>();
  const mismatchIntegrityVersions = new Map<string, Set<string>>();
  for (const entry of packages) {
    const versions = new Map<string, RegistryVersion>();
    for (const version of entry.versions ?? ["1.0.0", "2.0.0"]) {
      versions.set(version, await createPackedPackage(workspaceRoot, entry.name, version, entry.dependencies));
    }

    registryPackages.set(entry.name, versions);
    mismatchIntegrityVersions.set(entry.name, new Set(entry.mismatchIntegrityVersions ?? []));
  }

  const upstream = Fastify();
  let baseUrl = "";
  const requests: string[] = [];
  upstream.addHook("onRequest", async request => { requests.push(request.url); });

  upstream.get("/:packageName", async (request, reply) => {
    const packageName = (request.params as { packageName: string }).packageName;
    const versions = registryPackages.get(packageName);
    if (!versions) {
      reply.code(404);
      return {
        error: "not found"
      };
    }

    return {
      name: packageName,
      "dist-tags": {
        latest: [...versions.keys()].sort((left, right) => left.localeCompare(right)).at(-1)
      },
      versions: Object.fromEntries(
        [...versions.entries()].map(([version, payload]) => [
          version,
          {
            bin: {
              [packageName.split("/").at(-1)!]: "bin.js"
            },
            dependencies: packages.find(entry => entry.name === packageName)?.dependencies,
            dist: {
              integrity: mismatchIntegrityVersions.get(packageName)?.has(version)
                ? "sha512-AAAAAAAA"
                : payload.integrity,
              tarball: `${baseUrl}${packageName.replace("/", "%2F")}/-/${payload.tarballFileName}`
            },
            name: packageName,
            version
          }
        ])
      )
    };
  });

  upstream.get("/:packageName/-/:file", async (request, reply) => {
    const packageName = (request.params as { file: string; packageName: string }).packageName;
    const fileName = (request.params as { file: string }).file;
    const versions = registryPackages.get(packageName);
    const payload = versions ? [...versions.values()].find((value) => value.tarballFileName === fileName) : undefined;
    if (!payload) {
      reply.code(404);
      return {
        error: "not found"
      };
    }

    reply.header("content-type", "application/octet-stream");
    return payload.tarballBuffer;
  });

  await upstream.listen({
    host: "127.0.0.1",
    port: 0
  });

  const address = upstream.server.address() as AddressInfo;
  baseUrl = `http://127.0.0.1:${address.port}/`;

  return {
    baseUrl,
    requests,
    close: () => upstream.close()
  };
}

async function createMiopaServer(
  workspaceRoot: string,
  mode: "record" | "enforce" | "through",
  registryUrl: string,
  logFilePath: string,
  allowlistPath?: string,
  localDir?: string
) {
  await mkdir(workspaceRoot, { recursive: true });
  await writeFile(path.join(workspaceRoot, ".npmrc"), `registry=${registryUrl}\n`, "utf8");

  const app = await createServer({
    allowlistPath,
    configPath: path.join(workspaceRoot, "miopa.config.json"),
    cwd: workspaceRoot,
    exposeRequestIdHeader: false,
    host: "127.0.0.1",
    localDir,
    logFilePath,
    mode,
    port: 0
  });

  await app.listen({
    host: "127.0.0.1",
    port: 0
  });

  const address = app.server.address() as AddressInfo;
  return {
    app,
    baseUrl: `http://127.0.0.1:${address.port}`
  };
}

async function createProject(homeRoot: string, packageName: string) {
  const projectDir = path.join(homeRoot, `project-${Math.random().toString(16).slice(2)}`);
  await mkdir(projectDir, { recursive: true });
  await writeFile(
    path.join(projectDir, "package.json"),
    JSON.stringify(
      {
        dependencies: {
          [packageName]: "1.0.0"
        },
        name: "fixture-project",
        private: true,
        version: "1.0.0"
      },
      null,
      2
    ),
    "utf8"
  );

  return projectDir;
}

async function readInstalledVersion(projectDir: string, packageName: string): Promise<string> {
  const packageJson = JSON.parse(
    await readFile(path.join(projectDir, "node_modules", packageName, "package.json"), "utf8")
  ) as { version: string };
  return packageJson.version;
}

describe.sequential("package manager compatibility e2e", () => {
  const cleanupPaths: string[] = [];

  afterEach(async () => {
    vi.unstubAllEnvs();
    while (cleanupPaths.length > 0) {
      const target = cleanupPaths.pop();
      if (!target) {
        continue;
      }

      await rm(target, {
        force: true,
        recursive: true
      });
    }
  });

  it("installs a three-source dependency tree through one client registry", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "miopa-three-sources-"));
    cleanupPaths.push(root);
    vi.stubEnv("MIOPA_POLICY_CACHE_DIR", path.join(root, "policies"));
    const local = "@team/bootstrap";
    const internal = "internal-widget";
    const scoped = "@team/helper";
    const external = "public-leaf";
    const vendor = path.join(root, "vendor");
    await mkdir(vendor);
    const tool = await createPackedPackage(root, local, "1.0.0", { [internal]: "^1", [external]: "1.0.0" });
    await writeFile(path.join(vendor, "bootstrap.tgz"), tool.tarballBuffer);

    const publicRepo = await createFixtureRegistry(root, [{ name: external, versions: ["1.0.0"] }]);
    const privateRepo = await createFixtureRegistry(root, [
      { name: internal, versions: ["1.0.0"], dependencies: { [scoped]: "1.0.0" } },
      { name: scoped, versions: ["1.0.0"] }
    ]);
    let app: Awaited<ReturnType<typeof createServer>> | undefined;
    try {
      await writeFile(path.join(root, "miopa.config.json"), JSON.stringify({
        localDir: vendor, mode: "record", upstreamRegistry: publicRepo.baseUrl,
        packageSources: { "@team/*": privateRepo.baseUrl, [local]: "local", [internal]: privateRepo.baseUrl }
      }));
      app = await createServer(await resolveStartCommandOptions(["--config", "miopa.config.json"], root));
      const gate = await app.listen({ host: "127.0.0.1", port: 0 });
      async function consumer(dependencies = {}) {
        const cwd = await mkdtemp(path.join(root, "client-"));
        await writeFile(path.join(cwd, ".npmrc"), `registry=${gate}/\n`);
        await writeFile(path.join(cwd, "package.json"), JSON.stringify({ name: "consumer", private: true, dependencies }));
        return { cwd, env: getBaseEnv(cwd, path.join(cwd, "cache"), path.join(cwd, "user.npmrc")) };
      }
      function assertInstalled(cwd: string) {
        const consumerRequire = createRequire(path.join(cwd, "package.json"));
        expect(consumerRequire(local)).toBe("1.0.0");
        const localRequire = createRequire(consumerRequire.resolve(local));
        expect(localRequire(internal)).toBe("1.0.0");
        expect(localRequire(external)).toBe("1.0.0");
        expect(createRequire(localRequire.resolve(internal))(scoped)).toBe("1.0.0");
      }
      const first = await consumer();
      const install = await runCommand("npm", ["install", local, `${internal}@1.0.0`, "--audit", "--ignore-scripts"], first);
      expect(install.code, install.stderr).toBe(0);
      assertInstalled(first.cwd);
      const lock = JSON.parse(await readFile(path.join(first.cwd, "package-lock.json"), "utf8"));
      expect(lock.packages[`node_modules/${internal}`].resolved).toBe(`${gate}/${internal}/-/miopa-registry/1.0.0.tgz`);
      const workspace = await consumer();
      const member = path.join(workspace.cwd, "packages", "app");
      await mkdir(member, { recursive: true });
      await writeFile(path.join(workspace.cwd, "package.json"), JSON.stringify({ name: "root", private: true, workspaces: ["packages/*"] }));
      await writeFile(path.join(member, "package.json"), JSON.stringify({ name: "app", version: "1.0.0" }));
      await writeFile(path.join(member, ".npmrc"), `registry=${publicRepo.baseUrl}\n`);
      vi.stubEnv("npm_config_userconfig", workspace.env.npm_config_userconfig);
      const diagnostic = ["--manager", "npm", "--server-dir", root, "--gate-url", gate];
      const requestsBefore = [publicRepo.requests.length, privateRepo.requests.length];
      const preview = await runDoctor([...diagnostic, local], member);
      expect(preview.exitCode).toBe(0);
      expect(preview.lines.join("\n")).toContain(`OK ${local}: client ${gate}/; gate policy ${local} -> local`);
      expect(preview.lines.join("\n")).toContain("npm ignores nested project configuration");
      expect((await runDoctor([...diagnostic, internal], first.cwd)).exitCode).toBe(0);
      expect([publicRepo.requests.length, privateRepo.requests.length]).toEqual(requestsBefore);
      const fromMember = await runCommand("npm", ["install", local, "--ignore-scripts", "--no-audit", "--package-lock=false"], {
        cwd: member, env: workspace.env
      });
      expect(fromMember.code, fromMember.stderr).toBe(0);
      expect(createRequire(path.join(member, "package.json"))(local)).toBe("1.0.0");
      expect(await readFile(path.join(member, ".npmrc"), "utf8")).toBe(`registry=${publicRepo.baseUrl}\n`);
      await expect(readFile(path.join(workspace.cwd, "package-lock.json"))).rejects.toMatchObject({ code: "ENOENT" });
      const replay = await consumer();
      for (const file of ["package.json", "package-lock.json"]) await copyFile(path.join(first.cwd, file), path.join(replay.cwd, file));
      const ci = await runCommand("npm", ["ci", "--ignore-scripts"], replay);
      expect(ci.code, ci.stderr).toBe(0);
      assertInstalled(replay.cwd);
      const pnpm = await consumer({ [local]: "*", [internal]: "1.0.0" });
      await installWithPnpm(undefined, pnpm);
      assertInstalled(pnpm.cwd);
      const pnpmReport = await runDoctor(["--manager", "pnpm", "--server-dir", root, "--gate-url", gate, internal], pnpm.cwd);
      expect(pnpmReport.lines.join("\n")).toContain("pnpm-lock.yaml");
      expect(pnpmReport.exitCode).toBe(0);
      const overridden = await consumer({ [internal]: "1.0.0" });
      const helperArchive = privateRepo.baseUrl + "@team%2Fhelper/-/team-helper-1.0.0.tgz";
      await writeFile(path.join(overridden.cwd, "package.json"), JSON.stringify({
        name: "consumer", private: true, dependencies: { [internal]: "1.0.0" }, overrides: { [internal]: { [scoped]: helperArchive } }
      }));
      const beforeLock = await runDoctor([...diagnostic, scoped], overridden.cwd);
      expect(beforeLock.exitCode).toBe(1);
      expect(beforeLock.lines.join("\n")).toContain("overrides): direct URL");
      // This fixture deliberately overrides a transitive dependency with a loopback
      // URL. Opt in for this install only, leaving normal npm 12 defaults intact.
      expect(new URL(helperArchive).hostname).toBe("127.0.0.1");
      const installOverride = await runCommand("npm", [
        "install", "--ignore-scripts", "--no-audit", "--allow-remote=all"
      ], overridden);
      expect(installOverride.code, installOverride.stderr).toBe(0);
      const overrideLock = JSON.parse(await readFile(path.join(overridden.cwd, "package-lock.json"), "utf8"));
      expect(overrideLock.packages[`node_modules/${scoped}`].resolved).toBe(helperArchive);
      const prefixed = await consumer({ alternate: `work:${external}@1.0.0` });
      await writeFile(path.join(prefixed.cwd, "pnpm-workspace.yaml"), `registries:\n  "${publicRepo.baseUrl}":\n    prefix: work\n`);
      await installWithPnpm(undefined, prefixed);
      expect(createRequire(path.join(prefixed.cwd, "package.json"))("alternate")).toBe("1.0.0");
      for (const focus of ["alternate", external]) {
        const report = await runDoctor(["--manager", "pnpm", "--server-dir", root, "--gate-url", gate, focus], prefixed.cwd);
        expect(report.exitCode).toBe(1);
        expect(report.lines.join("\n")).toContain(`BYPASS ${external}`);
      }
      const scopedClient = await consumer();
      await writeFile(scopedClient.env.npm_config_userconfig!, `@team:registry=${privateRepo.baseUrl}\n`);
      vi.stubEnv("npm_config_userconfig", scopedClient.env.npm_config_userconfig);
      const scopedReport = await runDoctor([...diagnostic, scoped], scopedClient.cwd);
      expect(scopedReport.exitCode).toBe(1);
      expect(scopedReport.lines.join("\n")).toContain(`BYPASS ${scoped}: client ${privateRepo.baseUrl}`);
      const scopeRegistry = await runCommand("npm", ["config", "get", "@team:registry"], scopedClient);
      expect(scopeRegistry.stdout.trim(), scopeRegistry.stderr).toBe(privateRepo.baseUrl);
      const pinned = await runCommand("npm", ["install", `${scoped}@1.0.0`, "--ignore-scripts", "--no-audit"], scopedClient);
      expect(pinned.code, pinned.stderr).toBe(0);
      const scopedLock = JSON.parse(await readFile(path.join(scopedClient.cwd, "package-lock.json"), "utf8"));
      expect(decodeURIComponent(scopedLock.packages[`node_modules/${scoped}`].resolved)).toBe(`${privateRepo.baseUrl}${scoped}/-/team-helper-1.0.0.tgz`);
      for (const [spec, error] of [[`${internal}@2.0.0`, "ETARGET"], ["@team/missing", "E404"]]) {
        const missing = await runCommand("npm", ["install", spec, "--ignore-scripts"], await consumer());
        expect(missing.code).not.toBe(0);
        expect(missing.stderr).toContain(error);
      }
      // Some pnpm versions also check the registry for their own package.
      expect(new Set(publicRepo.requests.filter(url => url !== "/pnpm"))).toEqual(
        new Set([`/${external}`, `/${external}/-/${external}-1.0.0.tgz`])
      );
      expect(privateRepo.requests.map(decodeURIComponent)).toContain("/@team/helper/-/team-helper-1.0.0.tgz");
      expect(privateRepo.requests.map(decodeURIComponent)).toContain("/@team/missing");
      expect(privateRepo.requests.some(url => url.includes("bootstrap") || url.includes(external))).toBe(false);
    } finally {
      vi.unstubAllEnvs();
      await app?.close();
      await privateRepo.close();
      await publicRepo.close();
    }
  }, 120000);

  it("installs local and upstream packages together without a consumer lockfile", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "miopa-local-e2e-"));
    cleanupPaths.push(root);
    vi.stubEnv("MIOPA_POLICY_CACHE_DIR", path.join(root, "policies"));
    const folder = path.join(root, "vendor", "nested");
    await mkdir(folder, { recursive: true });
    const leaf = "miopa-fixture-leaf";
    for (const version of ["1.0.0", "v1.0.1+build.2", "1.1.0", "2.0.0-beta.1"]) {
      const packed = await createPackedPackage(root, "@team/sample", version, { [leaf]: "1.0.0" });
      await writeFile(path.join(folder, `renamed-${version}.tgz`), packed.tarballBuffer);
    }
    const registry = await createFixtureRegistry(root, [
      { name: leaf }, { name: "@team/sample", versions: ["99.0.0"] }
    ]);
    const allowlist = path.join(root, "miopa.allowlist.json");
    await writeFile(allowlist, JSON.stringify({
      packages: { [leaf]: { manual: [{ kind: "pin", value: "1.0.0" }], generated: [] } }
    }));
    try {
      for (const mode of ["enforce", "through"] as const) {
        const log = path.join(root, `${mode}.log`);
        const server = await createMiopaServer(path.join(root, mode), mode, registry.baseUrl,
          log, mode === "enforce" ? allowlist : undefined, path.dirname(folder));
        const install = async (spec: string) => {
          const cwd = await mkdtemp(path.join(root, "client-"));
          await writeFile(path.join(cwd, "package.json"), '{"name":"consumer","private":true}');
          const result = await runCommand(getExecutable("npm"), ["install", spec, "--registry", server.baseUrl,
            "--package-lock=false", "--no-audit", "--ignore-scripts"], {
            cwd, env: getBaseEnv(root, path.join(cwd, ".cache"), path.join(cwd, ".npmrc"))
          });
          await expect(readFile(path.join(cwd, "package-lock.json"))).rejects.toMatchObject({ code: "ENOENT" });
          return { result, cwd };
        };
        try {
          const spec = mode === "enforce" ? "@team/sample@1.0.0" : "@team/sample";
          const local = await install(spec);
          expect(local.result.code, local.result.stderr).toBe(0);
          expect(await readInstalledVersion(local.cwd, "@team/sample")).toBe(mode === "enforce" ? "1.0.0" : "1.1.0");
          expect(await readInstalledVersion(local.cwd, leaf)).toBe("1.0.0");
          const missing = await install("@team/sample@99.0.0");
          expect(missing.result.code).not.toBe(0);
          expect(missing.result.stderr).toContain("ETARGET");
          expect(registry.requests.map(decodeURIComponent).some(url => url.includes("@team/sample"))).toBe(false);
          const other = await install(`${leaf}@2.0.0`);
          if (mode === "enforce") {
            expect(other.result.code).not.toBe(0);
            expect(other.result.stderr).toContain("ETARGET");
            const build = await install("@team/sample@1.0.1");
            expect(build.result.code, build.result.stderr).toBe(0);
            expect(await readInstalledVersion(build.cwd, "@team/sample")).toBe("v1.0.1+build.2");
          } else {
            expect(other.result.code, other.result.stderr).toBe(0);
            expect(await readInstalledVersion(other.cwd, leaf)).toBe("2.0.0");
          }
        } finally {
          await server.app.close();
        }
        if (mode === "enforce") {
          const generated = await generateAllowlist({ cwd: root, logsPath: log, outPath: path.join(root, "observed.json") });
          expect(Object.keys(generated.packages)).toEqual([leaf]);
          const events = (await readFile(log, "utf8")).trim().split("\n").map(line => JSON.parse(line));
          expect(events).toContainEqual(expect.objectContaining({
            event: "tarball_allowed", upstream: "local", package: "@team/sample", version: "1.0.0"
          }));
          expect(events).toContainEqual(expect.objectContaining({
            event: "tarball_allowed", upstream: "local", package: "@team/sample",
            version: "1.0.1", requestedSpec: "1.0.1"
          }));
        } else {
          await expect(readFile(log)).rejects.toMatchObject({ code: "ENOENT" });
        }
      }
    } finally {
      await registry.close();
    }
  }, 120000);

  it("uses generated shared pins with real npm and pnpm clients and stops a changed archive before npm ci", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "miopa-shared-pins-"));
    cleanupPaths.push(root);
    const name = "fixture-shared-pin";
    const registry = await createFixtureRegistry(root, [{ name, versions: ["1.0.0"] }]);
    const realFetch = globalThis.fetch;
    async function client() {
      const cwd = await createProject(root, name);
      return { cwd, env: getBaseEnv(cwd, path.join(cwd, "cache"), path.join(cwd, ".npmrc")) };
    }
    async function generate(cwd: string, file: string) {
      return generateAllowlist({ cwd, lockfilePath: path.join(cwd, file), outPath: path.join(cwd, "pins.json") });
    }
    try {
      const seed = await client();
      const flags = ["--ignore-scripts", "--no-audit", "--registry"];
      const result = await runCommand("npm", ["install", "--package-lock-only", ...flags, registry.baseUrl], seed);
      expect(result.code, result.stderr).toBe(0);
      const allowlist = await generate(seed.cwd, "package-lock.json");
      expect(allowlist.packages[name].generated[0].integrity).toMatch(/^sha512-/);
      const archived: string[] = [];
      let changed = false;
      vi.stubEnv("GH_TOKEN", "shared-policy-fixture");
      vi.stubEnv("MIOPA_POLICY_CACHE_DIR", path.join(root, "policies"));
      vi.stubGlobal("fetch", async (input: URL, init: RequestInit) => {
        const url = new URL(input);
        if (url.href === "https://api.github.com/repos/team/controls/contents/miopa.policy.json") {
          return Response.json({ schemaVersion: 1, revision: 7, allowlist });
        }
        expect(url.origin).toBe(new URL(registry.baseUrl).origin);
        expect(new Headers(init.headers).has("authorization")).toBe(false);
        const response = await realFetch(input, init);
        if (url.pathname.endsWith(".tgz")) {
          archived.push(url.pathname);
          if (changed) {
            const bytes = new Uint8Array(await response.arrayBuffer());
            bytes[0] ^= 1;
            return new Response(bytes);
          }
        }
        return response;
      });
      const app = await createServer({
        configPath: "", cwd: root, mode: "through", host: "127.0.0.1", port: 0,
        exposeRequestIdHeader: false, upstreamRegistry: registry.baseUrl, sharedPolicy: { repository: "team/controls" }
      });
      try {
        const gate = await app.listen({ host: "127.0.0.1", port: 0 });
        const npm = await client();
        const install = await runCommand("npm", ["install", ...flags, gate], npm);
        expect(install.code, install.stderr).toBe(0);
        expect(await readInstalledVersion(npm.cwd, name)).toBe("1.0.0");
        expect(await generate(npm.cwd, "package-lock.json")).toEqual(allowlist);
        const pnpm = await client();
        await installWithPnpm(gate, pnpm);
        expect(await readInstalledVersion(pnpm.cwd, name)).toBe("1.0.0");
        expect(await generate(pnpm.cwd, "pnpm-lock.yaml")).toEqual(allowlist);
        expect(archived.length).toBeGreaterThanOrEqual(2);

        // Use a fresh client cache and the lockfile that points to Miopa.
        const replay = await client();
        await copyFile(path.join(npm.cwd, "package-lock.json"), path.join(replay.cwd, "package-lock.json"));
        changed = true;
        const ci = await runCommand("npm", ["ci", ...flags, gate], replay);
        expect(ci.code).not.toBe(0);
        expect(ci.stderr).toContain("E502");
        await expect(readInstalledVersion(replay.cwd, name)).rejects.toMatchObject({ code: "ENOENT" });
      } finally { await app.close(); }
    } finally {
      vi.unstubAllGlobals();
      vi.unstubAllEnvs();
      await registry.close();
    }
  }, 120000);

  it("replays two local versions with npm ci and pnpm and records only unrelated public pins", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "miopa-replay-"));
    cleanupPaths.push(root);
    const folder = path.join(root, "vendor");
    await mkdir(folder);
    vi.stubEnv("MIOPA_POLICY_CACHE_DIR", path.join(root, "policies"));
    const localName = "@team/local-tool";
    const publicName = "fixture-public";
    const sharedName = "fixture-shared";
    const tool = await createPackedPackage(root, localName, "1.0.0", { [sharedName]: "2.0.0", [publicName]: "2.0.0" });
    const localShared = await createPackedPackage(root, sharedName, "1.0.0");
    await writeFile(path.join(folder, "tool.tgz"), tool.tarballBuffer);
    await writeFile(path.join(folder, "shared.tgz"), localShared.tarballBuffer);
    const transitive = await createPackedPackage(root, sharedName, "2.0.0");
    await writeFile(path.join(folder, "transitive.tgz"), transitive.tarballBuffer);
    const registry = await createFixtureRegistry(root, [
      { name: sharedName, versions: ["2.0.0", "99.0.0"] }, { name: publicName, versions: ["2.0.0"] }
    ]);
    const log = path.join(root, "record.jsonl");

    async function client(name: string) {
      const cwd = path.join(root, name);
      await mkdir(cwd);
      await writeFile(path.join(cwd, "package.json"), JSON.stringify({
        name: "consumer", private: true, dependencies: { [localName]: "1.0.0", [sharedName]: "1.0.0" }
      }));
      return { cwd, env: getBaseEnv(cwd, path.join(cwd, "cache"), path.join(cwd, ".npmrc")) };
    }
    function expectInstalledGraph(cwd: string) {
      const fromConsumer = createRequire(path.join(cwd, "package.json"));
      expect(fromConsumer(localName)).toBe("1.0.0");
      expect(fromConsumer(sharedName)).toBe("1.0.0");
      const fromTool = createRequire(fromConsumer.resolve(localName));
      expect(fromTool(sharedName)).toBe("2.0.0");
      expect(fromTool(publicName)).toBe("2.0.0");
    }

    try {
      const server = await createMiopaServer(path.join(root, "server"), "record", registry.baseUrl, log, undefined, folder);
      try {
        const npmArgs = ["--registry", server.baseUrl, "--ignore-scripts", "--no-audit"];
        const initial = await client("initial");
        const install = await runCommand("npm", ["install", "--package-lock=true", ...npmArgs], initial);
        expect(install.code, install.stderr).toBe(0);
        expectInstalledGraph(initial.cwd);
        const lockPath = path.join(initial.cwd, "package-lock.json");
        const lock = JSON.parse(await readFile(lockPath, "utf8"));
        expect(lock.packages[`node_modules/${localName}`]).toMatchObject({
          integrity: tool.integrity, resolved: expect.stringContaining(`${server.baseUrl}/${localName}/-/miopa-local/`)
        });
        expect(Object.values(lock.packages)).toContainEqual(expect.objectContaining({
          version: "2.0.0", integrity: transitive.integrity,
          resolved: expect.stringContaining(`${server.baseUrl}/${sharedName}/-/miopa-local/`)
        }));
        expect(Object.values(lock.packages)).toContainEqual(expect.objectContaining({
          version: "2.0.0", resolved: `${server.baseUrl}/${publicName}/-/${publicName}-2.0.0.tgz`
        }));

        const replay = await client("clean-ci");
        await copyFile(lockPath, path.join(replay.cwd, "package-lock.json"));
        const ci = await runCommand("npm", ["ci", ...npmArgs], replay);
        expect(ci.code, ci.stderr).toBe(0);
        expectInstalledGraph(replay.cwd);

        const pnpm = await client("clean-pnpm");
        await installWithPnpm(server.baseUrl, pnpm);
        expectInstalledGraph(pnpm.cwd);
      } finally {
        await server.app.close();
      }
      const generated = await generateAllowlist({ cwd: root, logsPath: log, outPath: path.join(root, "pins.json") });
      expect(generated.packages).toEqual({ [publicName]: { generated: [{ kind: "pin", value: "2.0.0" }] } });
      expect(registry.requests.map(decodeURIComponent).some(url => url.includes(sharedName) || url.includes(localName))).toBe(false);
    } finally {
      await registry.close();
    }
  }, 120000);

  it("runs allowlist generation, archive imports, installs and workspace routing checks through the packaged CLI", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "miopa-cli-package-"));
    cleanupPaths.push(root);
    const project = path.resolve(__dirname, "..");
    const env = getBaseEnv(root, path.join(root, "cache"), path.join(root, ".npmrc"));
    const pack = await runCommand("npm", ["pack", "--silent", "--pack-destination", root], { cwd: project, env });
    expect(pack.code, pack.stderr).toBe(0);
    const filename = pack.stdout.trim().split(/\r?\n/).at(-1)!;
    await extract({ cwd: root, file: path.join(root, filename) });
    const packaged = path.join(root, "package");
    const pkg = JSON.parse(await readFile(path.join(packaged, "package.json"), "utf8"));
    expect(pkg.name).toBe("miopa");
    expect(Object.keys(pkg.bin)).toEqual(["miopa"]);
    const fromPackage = createRequire(path.join(packaged, "package.json"));
    const schema = fromPackage("miopa/miopa.allowlist.schema.json");
    expect(schema.$id).toBe("./miopa.allowlist.schema.json");
    expect(fromPackage("miopa/miopa.allowlist.example.json").$schema).toBe(schema.$id);
    const bin = path.resolve(packaged, pkg.bin.miopa);
    const cli = (args: string[]) => promisify(execFile)(process.execPath, [bin, ...args], {
      cwd: root, env: { ...env, NODE_PATH: path.join(project, "node_modules") }, timeout: 10000, windowsHide: true
    });
    expect((await cli(["--version"])).stdout.trim()).toBe(pkg.version);
    const help = await cli(["--help"]);
    const commands = (text: string) => text.split(/\r?\n/).map(line => line.trim())
      .filter(line => line.startsWith("miopa ")).sort();
    for (const file of ["cli.md", "cli.ja.md"]) {
      const guide = await readFile(path.join(packaged, "docs", file), "utf8");
      expect(commands(guide), file).toEqual(commands(help.stderr));
    }
    for (const command of ["start", "generate-allowlist", "generate-metadata", "refresh", "import", "doctor", "check", "diff",
      "release verify", "release impact", "policy add github", "cache prepare", "doctor --upgrade", "policy validate"]) {
      expect(help.stderr).toContain("miopa " + command + " ");
    }

    await writeFile(path.join(root, "record.jsonl"), JSON.stringify({
      event: "tarball_allowed", upstream: "https://registry.example.test", package: "sample", version: "1.0.0"
    }));
    await cli(["generate-allowlist", "--logs", "record.jsonl"]);
    const policy = JSON.parse(await readFile(path.join(root, "miopa.allowlist.json"), "utf8"));
    expect(policy.$schema).toBe(schema.$id);
    expect(policy.packages.sample.generated).toEqual([{ kind: "pin", value: "1.0.0" }]);
    await mkdir(path.join(root, "vendor"));
    await writeFile(path.join(root, "vendor", "invalid.tgz"), "not an archive");
    await expect(cli(["start", "--local-dir", "vendor"])).rejects.toMatchObject({
      code: 1, stderr: expect.stringMatching(/Cannot index .*invalid\.tgz.*gzip/)
    });
    const client = path.join(root, "consumer");
    const member = path.join(client, "packages/member");
    await mkdir(member, { recursive: true });
    await writeFile(path.join(client, "package.json"), JSON.stringify({ name: "root", private: true, workspaces: ["packages/*"] }));
    await writeFile(path.join(member, "package.json"), '{"name":"member","version":"1.0.0"}');
    await writeFile(path.join(root, "miopa.config.json"), '{"packageSources":{"@team/*":"local"}}');
    await writeFile(path.join(client, ".npmrc"), "registry=http://127.0.0.1:4873/\n");
    const args = ["doctor", "@team/widget", "--project", member, "--server-dir", root, "--manager", "npm"];
    expect((await cli(args)).stdout).toContain("gate policy @team/* -> local");
    await writeFile(path.join(client, ".npmrc"), "registry=http://127.0.0.1:4873/\n@team:registry=https://repo.example.test/\n");
    await expect(cli(args)).rejects.toMatchObject({ code: 1, stdout: expect.stringContaining("BYPASS @team/widget") });
    await writeFile(path.join(client, "package-lock.json"), '{"lockfileVersion":3,"packages":false}');
    await expect(cli(args)).rejects.toMatchObject({ code: 2, stderr: expect.stringContaining("packages") });

    const name = "imported-tool";
    const dependency = "@internal/imported-leaf";
    const local = await createPackedPackage(root, name, "1.2.3", { [dependency]: "*" });
    const leaf = await createPackedPackage(root, dependency, "1.0.0");
    await writeFile(path.join(root, "delivery.tgz"), local.tarballBuffer);
    await writeFile(path.join(root, "leaf.tgz"), leaf.tarballBuffer);
    const upstream = await createFixtureRegistry(root, [
      { name, versions: ["9.0.0"] }, { name: dependency, versions: ["9.0.0"] }
    ]);
    function checkInstalledTree(cwd: string) {
      const consumer = createRequire(path.join(cwd, "package.json"));
      expect(consumer(name)).toBe("1.2.3");
      expect(createRequire(consumer.resolve(name))(dependency)).toBe("1.0.0");
    }
    let gate: Awaited<ReturnType<typeof createServer>> | undefined;
    try {
      await writeFile(path.join(root, "imports.json"), JSON.stringify({ mode: "through", upstreamRegistry: upstream.baseUrl }));
      const register = ["import", "delivery.tgz", "--config", "imports.json"];
      const attempts = await Promise.all([cli(register), cli(register)]);
      expect(attempts.map(attempt => attempt.stdout)).toEqual(expect.arrayContaining([
        expect.stringMatching(/^Registered imported-tool@1\.2\.3 as local/),
        expect.stringMatching(/^Already registered imported-tool@1\.2\.3 as local/)
      ]));
      await cli(["import", "leaf.tgz", "--config", "imports.json"]);
      gate = await createServer(await resolveStartCommandOptions(["--config", "imports.json"], root));
      const gateUrl = await gate.listen({ host: "127.0.0.1", port: 0 });
      for (const spec of [name, name + "@1.2.3", name + "@9.0.0"]) {
        const cwd = await mkdtemp(path.join(root, "npm-"));
        const consumer = { cwd, env: getBaseEnv(cwd, path.join(cwd, "cache"), path.join(cwd, "user.npmrc")) };
        await writeFile(path.join(cwd, "package.json"), '{"name":"consumer","private":true}');
        await writeFile(path.join(cwd, ".npmrc"), "registry=" + gateUrl + "/\n");
        const result = await runCommand("npm", ["install", "--no-audit", "--no-fund", "--ignore-scripts", "--package-lock=false", spec], consumer);
        if (spec.endsWith("@9.0.0")) {
          expect(result.code).not.toBe(0);
          expect(result.stderr).toContain("ETARGET");
        } else {
          expect(result.code, result.stderr).toBe(0);
          checkInstalledTree(cwd);
        }
        if (spec === name + "@1.2.3") {
          const generated = await runCommand("npm", ["install", "--package-lock-only", "--no-audit", "--ignore-scripts", spec], consumer);
          expect(generated.code, generated.stderr).toBe(0);
          const preflight = ["check", "--project", cwd, "--config", "imports.json", "--gate-url", gateUrl, "--offline", "--json"];
          expect(JSON.parse((await cli(preflight)).stdout).summary).toMatchObject({ total: 2, PASS: 2 });
          await writeFile(path.join(root, "projects.json"), JSON.stringify({
            projects: [{ name: "consumer", lockfile: path.relative(root, path.join(cwd, "package-lock.json")) }]
          }));
          const inputs = ["--projects", "projects.json", "--config", "imports.json", "--json"];
          const upgrade = await cli(["doctor", "--upgrade", "--from", pkg.version, ...inputs,
            "--require-command", "check --offline --require-local", "--require-command", "cache prepare --plan --until"]);
          expect(JSON.parse(upgrade.stdout)).toMatchObject({ status: "COMPATIBLE", clientVersion: pkg.version,
            requiredVersion: "0.18.0", checks: expect.arrayContaining([
              expect.objectContaining({ source: "command", index: 1, status: "COMPATIBLE" }),
              expect.objectContaining({ source: "command", index: 2, status: "COMPATIBLE" })
            ]) });
          const planned = JSON.parse((await cli(["cache", "prepare", "--plan", ...inputs])).stdout);
          expect(planned).toMatchObject({ entries: [], committed: false, exitCode: 0 });
          const prepared = await cli(["cache", "prepare", "--apply", planned.planId, ...inputs]);
          expect(JSON.parse(prepared.stdout)).toMatchObject({ apply: true, committed: false, exitCode: 0 });
          const stats = await cli(["check", "--offline", "--stats", "--gate-url", gateUrl, ...inputs]);
          expect(JSON.parse(stats.stdout)).toMatchObject({
            summary: { packages: { total: 2, PASS: 2 } }, stats: { github: { requests: 0 } }
          });
          const clean = await runCommand("npm", ["ci", "--no-audit", "--ignore-scripts"], {
            cwd, env: getBaseEnv(cwd, path.join(cwd, "ci-cache"), path.join(cwd, "user.npmrc"))
          });
          expect(clean.code, clean.stderr).toBe(0);
          checkInstalledTree(cwd);

          const git = (...args: string[]) => promisify(execFile)("git", args, {
            cwd, windowsHide: true, env: {
              ...Object.fromEntries(Object.entries(env).filter(([key]) => !/^git_/i.test(key))),
              GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1", GIT_TERMINAL_PROMPT: "0"
            }
          });
          await git("init", "-q");
          await git("add", "package.json", "package-lock.json", ".npmrc");
          await git("-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-qm", "baseline");
          const compare = ["diff", "--project", cwd, "--base", "HEAD", "--json"];
          expect(JSON.parse((await cli(compare)).stdout).changes).toEqual([]);
          const lockfile = path.join(cwd, "package-lock.json");
          await copyFile(lockfile, path.join(root, "npm-consumer.json"));
          const lock = JSON.parse(await readFile(lockfile, "utf8"));
          lock.packages["node_modules/" + dependency].integrity = "sha512-mismatch";
          await writeFile(lockfile, JSON.stringify(lock));
          await expect(cli(compare)).rejects.toMatchObject({ code: 1, stdout: expect.stringContaining('"code":"INTEGRITY"') });
          await expect(cli(preflight)).rejects.toMatchObject({ code: 1, stdout: expect.stringContaining('"status":"BLOCK"') });
        }
        if (spec === name) {
          const diagnostic = await cli(["doctor", name, "--project", cwd, "--manager", "npm", "--config", "imports.json", "--gate-url", gateUrl]);
          expect(diagnostic.stdout).toContain("gate policy imported-tool -> local (imported in ");
          const mixedCaseName = "@Internal/imported-leaf";
          await writeFile(path.join(cwd, ".npmrc"), `registry=${upstream.baseUrl}/\n@Internal:registry=${gateUrl}/\n`);
          const view = await runCommand("npm", ["view", mixedCaseName, "version", "--json"], {
            cwd, env: getBaseEnv(cwd, path.join(cwd, "view-cache"), path.join(cwd, "user.npmrc"))
          });
          expect(view.code, view.stderr).toBe(0);
          // npm 11 returns a string and npm 12 can return a one-element array.
          expect(["1.0.0", ["1.0.0"]]).toContainEqual(JSON.parse(view.stdout));
          const route = await cli(["doctor", mixedCaseName, "--project", cwd, "--manager", "npm", "--config", "imports.json", "--gate-url", gateUrl]);
          expect(route.stdout).toContain("gate policy @internal/imported-leaf -> local (imported in ");
        }
      }
      expect(upstream.requests).toEqual([]);
      const pnpmDir = await mkdtemp(path.join(root, "pnpm-"));
      await writeFile(path.join(pnpmDir, "package.json"), JSON.stringify({ private: true, dependencies: { [name]: "^1" } }));
      await writeFile(path.join(pnpmDir, ".npmrc"), "registry=" + gateUrl + "/\n");
      await installWithPnpm(undefined, { cwd: pnpmDir, env: getBaseEnv(pnpmDir, path.join(pnpmDir, "cache"), path.join(pnpmDir, "user.npmrc")) });
      checkInstalledTree(pnpmDir);
      const pnpmReport = await cli(["check", "--lockfile", path.join(pnpmDir, "pnpm-lock.yaml"),
        "--config", "imports.json", "--gate-url", gateUrl, "--offline", "--json"]);
      expect(JSON.parse(pnpmReport.stdout).summary).toMatchObject({ total: 2, PASS: 2 });
      // Inspect real locks with the packaged CLI, including the indirect dependency.
      await writeFile(path.join(root, "projects.json"), JSON.stringify({ projects: [
        { name: "npm", lockfile: "npm-consumer.json" },
        { name: "pnpm", lockfile: path.relative(root, path.join(pnpmDir, "pnpm-lock.yaml")) }
      ] }));
      const impact = (version: string) => cli(["release", "impact", dependency + "@" + version,
        "--projects", "projects.json", "--json"]);
      await expect(impact("1.0.0")).rejects.toMatchObject({ code: 1, stdout: expect.stringContaining('"affected":2') });
      expect(JSON.parse((await impact("9.0.0")).stdout).summary).toEqual({ total: 2, affected: 0, unknown: 0 });
      // pnpm may look up its own version. Only that unrelated request is allowed through.
      expect(upstream.requests.filter(url => url !== "/pnpm")).toEqual([]);
    } finally {
      await gate?.close();
      await upstream.close();
    }
  }, 120000);

  it(
    "supports npm and pnpm install across record -> generate-allowlist -> enforce",
    async () => {
      const packageName = "fixture-tool";
      const workspaceRoot = await mkdtemp(path.join(os.tmpdir(), "miopa-e2e-install-"));
      cleanupPaths.push(workspaceRoot);

      const registry = await createFixtureRegistry(workspaceRoot, [{ name: packageName }]);
      const recordLogPath = path.join(workspaceRoot, "record.log.jsonl");
      const recordServer = await createMiopaServer(
        path.join(workspaceRoot, "record-server"),
        "record",
        registry.baseUrl,
        recordLogPath
      );

      const npmHome = path.join(workspaceRoot, "npm-home");
      const npmCache = path.join(workspaceRoot, "npm-cache");
      const npmUserConfig = path.join(npmHome, ".npmrc");
      await mkdir(npmHome, { recursive: true });
      await writeFile(npmUserConfig, "", "utf8");

      const recordProject = await createProject(workspaceRoot, packageName);
      const npmInstallRecord = await runCommand(
        getExecutable("npm"),
        ["install", "--ignore-scripts", "--no-audit", "--registry", recordServer.baseUrl],
        {
          cwd: recordProject,
          env: getBaseEnv(npmHome, npmCache, npmUserConfig)
        }
      );

      expect(npmInstallRecord.code).toBe(0);
      expect(await readInstalledVersion(recordProject, packageName)).toBe("1.0.0");

      await recordServer.app.close();

      const allowlistPath = path.join(workspaceRoot, "miopa.allowlist.json");
      await generateAllowlist({
        cwd: workspaceRoot,
        logsPath: recordLogPath,
        outPath: allowlistPath
      });

      const generatedAllowlist = JSON.parse(await readFile(allowlistPath, "utf8")) as {
        packages: Record<string, { generated: Array<{ kind: string; value: string }> }>;
      };
      expect(generatedAllowlist.packages[packageName].generated).toEqual([
        { kind: "pin", value: "1.0.0" }
      ]);

      const enforceServer = await createMiopaServer(
        path.join(workspaceRoot, "enforce-server"),
        "enforce",
        registry.baseUrl,
        path.join(workspaceRoot, "enforce.log.jsonl"),
        allowlistPath
      );

      const enforceNpmProject = await createProject(workspaceRoot, packageName);
      const npmInstallEnforce = await runCommand(
        getExecutable("npm"),
        ["install", "--ignore-scripts", "--no-audit", "--registry", enforceServer.baseUrl],
        {
          cwd: enforceNpmProject,
          env: getBaseEnv(npmHome, npmCache, npmUserConfig)
        }
      );

      expect(npmInstallEnforce.code).toBe(0);
      expect(await readInstalledVersion(enforceNpmProject, packageName)).toBe("1.0.0");

      const pnpmHome = path.join(workspaceRoot, "pnpm-home");
      const pnpmCache = path.join(workspaceRoot, "pnpm-cache");
      const pnpmUserConfig = path.join(pnpmHome, ".npmrc");
      await mkdir(pnpmHome, { recursive: true });
      await writeFile(pnpmUserConfig, "", "utf8");
      const enforcePnpmProject = await createProject(workspaceRoot, packageName);
      await installWithPnpm(enforceServer.baseUrl, {
        cwd: enforcePnpmProject,
        env: getBaseEnv(pnpmHome, pnpmCache, pnpmUserConfig)
      });
      expect(await readInstalledVersion(enforcePnpmProject, packageName)).toBe("1.0.0");

      await enforceServer.app.close();
      await registry.close();

      const recordEvents = (await readFile(recordLogPath, "utf8"))
        .trim()
        .split(/\r?\n/)
        .map((line) => JSON.parse(line) as { event: string; requestedSpec?: string | null; version: string | null });
      const enforceEvents = (await readFile(path.join(workspaceRoot, "enforce.log.jsonl"), "utf8"))
        .trim()
        .split(/\r?\n/)
        .map((line) => JSON.parse(line) as { event: string; requestedSpec?: string | null; version: string | null });

      expect(recordEvents.find((event) => event.event === "metadata_allowed")?.requestedSpec).toBeNull();
      expect(recordEvents.find((event) => event.event === "tarball_allowed")).toMatchObject({
        requestedSpec: "1.0.0",
        version: "1.0.0"
      });
      expect(enforceEvents.find((event) => event.event === "metadata_allowed")?.requestedSpec).toBeNull();
      expect(enforceEvents.find((event) => event.event === "tarball_allowed")).toMatchObject({
        requestedSpec: "1.0.0",
        version: "1.0.0"
      });
    },
    120000
  );

  it(
    "supports npx and npm exec for allowed versions and rejects blocked versions",
    async () => {
      const packageName = "fixture-tool";
      const workspaceRoot = await mkdtemp(path.join(os.tmpdir(), "miopa-e2e-exec-"));
      cleanupPaths.push(workspaceRoot);

      const registry = await createFixtureRegistry(workspaceRoot, [{ name: packageName }]);
      const allowlistPath = path.join(workspaceRoot, "miopa.allowlist.json");
      await writeFile(
        allowlistPath,
        JSON.stringify(
          {
            $schema: "./miopa.allowlist.schema.json",
            packages: {
              [packageName]: {
                generated: [{ kind: "pin", value: "1.0.0" }]
              }
            }
          },
          null,
          2
        ),
        "utf8"
      );

      const enforceServer = await createMiopaServer(
        path.join(workspaceRoot, "enforce-server"),
        "enforce",
        registry.baseUrl,
        path.join(workspaceRoot, "enforce.log.jsonl"),
        allowlistPath
      );

      const execHome = path.join(workspaceRoot, "exec-home");
      const execCache = path.join(workspaceRoot, "exec-cache");
      const execUserConfig = path.join(execHome, ".npmrc");
      await mkdir(execHome, { recursive: true });
      await writeFile(execUserConfig, "", "utf8");
      const env = getBaseEnv(execHome, execCache, execUserConfig);
      const blockedInstallProject = await createProject(workspaceRoot, packageName);
      await writeFile(
        path.join(blockedInstallProject, "package.json"),
        JSON.stringify(
          {
            name: "fixture-project",
            private: true,
            version: "1.0.0"
          },
          null,
          2
        ),
        "utf8"
      );

      const npxAllowed = await runCommand(
        getExecutable("npx"),
        ["--yes", "--registry", enforceServer.baseUrl, `${packageName}@1.0.0`],
        {
          cwd: workspaceRoot,
          env
        }
      );
      const npmExecAllowed = await runCommand(
        getExecutable("npm"),
        [
          "exec",
          "--yes",
          "--registry",
          enforceServer.baseUrl,
          `--package=${packageName}@1.0.0`,
          packageName
        ],
        {
          cwd: workspaceRoot,
          env
        }
      );
      const npxBlocked = await runCommand(
        getExecutable("npx"),
        ["--yes", "--registry", enforceServer.baseUrl, `${packageName}@2.0.0`],
        {
          cwd: workspaceRoot,
          env
        }
      );
      const npmExecBlocked = await runCommand(
        getExecutable("npm"),
        [
          "exec",
          "--yes",
          "--registry",
          enforceServer.baseUrl,
          `--package=${packageName}@2.0.0`,
          packageName
        ],
        {
          cwd: workspaceRoot,
          env
        }
      );
      const npmInstallBlocked = await runCommand(
        getExecutable("npm"),
        [
          "install",
          `${packageName}@2.0.0`,
          "--ignore-scripts",
          "--no-audit",
          "--registry",
          enforceServer.baseUrl
        ],
        {
          cwd: blockedInstallProject,
          env
        }
      );

      expect(npxAllowed.code).toBe(0);
      expect(npxAllowed.stdout).toContain("1.0.0");
      expect(npmExecAllowed.code).toBe(0);
      expect(npmExecAllowed.stdout).toContain("1.0.0");
      expect(npxBlocked.code).not.toBe(0);
      expect(npxBlocked.stderr).toContain("code ETARGET");
      expect(npxBlocked.stderr).toContain(`No matching version found for ${packageName}@2.0.0`);
      expect(npmExecBlocked.code).not.toBe(0);
      expect(npmExecBlocked.stderr).toContain("code ETARGET");
      expect(npmExecBlocked.stderr).toContain(`No matching version found for ${packageName}@2.0.0`);
      expect(npmInstallBlocked.code).not.toBe(0);
      expect(npmInstallBlocked.stderr).toContain("code ETARGET");
      expect(npmInstallBlocked.stderr).toContain(`No matching version found for ${packageName}@2.0.0`);

      await enforceServer.app.close();
      await registry.close();

      const events = (await readFile(path.join(workspaceRoot, "enforce.log.jsonl"), "utf8"))
        .trim()
        .split(/\r?\n/)
        .map((line) => JSON.parse(line) as {
          event: string;
          package: string | null;
          requestedSpec?: string | null;
          version: string | null;
        });
      const tarballAllowedEvents = events.filter(
        (event) => event.event === "tarball_allowed" && event.package === packageName
      );
      const metadataEvents = events.filter(
        (event) =>
          (event.event === "metadata_allowed" || event.event === "metadata_blocked") &&
          event.package === packageName
      );

      expect(tarballAllowedEvents).toContainEqual(
        expect.objectContaining({
          requestedSpec: "1.0.0",
          version: "1.0.0"
        })
      );
      expect(metadataEvents.every((event) => event.requestedSpec === null)).toBe(true);
    },
    120000
  );

  it(
    "applies an empty allowlist to miopa itself for npx, npm exec and npm install",
    async () => {
      const workspaceRoot = await mkdtemp(path.join(os.tmpdir(), "miopa-e2e-bootstrap-"));
      cleanupPaths.push(workspaceRoot);

      const registry = await createFixtureRegistry(workspaceRoot, [
        { name: "miopa", versions: ["1.0.0"] },
        { name: "fixture-tool", versions: ["1.0.0"] }
      ]);
      const allowlistPath = path.join(workspaceRoot, "miopa.allowlist.json");
      await writeFile(
        allowlistPath,
        JSON.stringify(
          {
            $schema: "./miopa.allowlist.schema.json",
            packages: {}
          },
          null,
          2
        ),
        "utf8"
      );

      const enforceServer = await createMiopaServer(
        path.join(workspaceRoot, "enforce-server"),
        "enforce",
        registry.baseUrl,
        path.join(workspaceRoot, "enforce.log.jsonl"),
        allowlistPath
      );

      const execHome = path.join(workspaceRoot, "exec-home");
      const execCache = path.join(workspaceRoot, "exec-cache");
      const execUserConfig = path.join(execHome, ".npmrc");
      await mkdir(execHome, { recursive: true });
      await writeFile(execUserConfig, "", "utf8");
      const env = getBaseEnv(execHome, execCache, execUserConfig);

      const npxMiopa = await runCommand(
        getExecutable("npx"),
        ["--yes", "--registry", enforceServer.baseUrl, "miopa"],
        {
          cwd: workspaceRoot,
          env
        }
      );
      const npmExecMiopa = await runCommand(
        getExecutable("npm"),
        ["exec", "--yes", "--registry", enforceServer.baseUrl, "--package=miopa", "miopa"],
        {
          cwd: workspaceRoot,
          env
        }
      );
      const npxOtherPackage = await runCommand(
        getExecutable("npx"),
        ["--yes", "--registry", enforceServer.baseUrl, "fixture-tool"],
        {
          cwd: workspaceRoot,
          env
        }
      );
      const installProject = await createProject(workspaceRoot, "miopa");
      await writeFile(
        path.join(installProject, "package.json"),
        JSON.stringify(
          {
            name: "fixture-project",
            private: true,
            version: "1.0.0"
          },
          null,
          2
        ),
        "utf8"
      );
      const npmInstallMiopa = await runCommand(
        getExecutable("npm"),
        ["install", "miopa", "--ignore-scripts", "--no-audit", "--registry", enforceServer.baseUrl],
        {
          cwd: installProject,
          env
        }
      );

      expect(npxMiopa.code).not.toBe(0);
      expect(npxMiopa.stderr).toContain("No versions available for miopa");
      expect(npmExecMiopa.code).not.toBe(0);
      expect(npmExecMiopa.stderr).toContain("No versions available for miopa");
      expect(npxOtherPackage.code).not.toBe(0);
      expect(npxOtherPackage.stderr).toContain("code ENOVERSIONS");
      expect(npxOtherPackage.stderr).toContain("No versions available for fixture-tool");
      expect(npmInstallMiopa.code).not.toBe(0);
      expect(npmInstallMiopa.stderr).toContain("code ENOVERSIONS");
      expect(npmInstallMiopa.stderr).toContain("No versions available for miopa");

      await enforceServer.app.close();
      await registry.close();
    },
    120000
  );

  it(
    "surfaces integrity mismatch as E502 for npm install while blocked versions stay ETARGET",
    async () => {
      const packageName = "fixture-tool";
      const workspaceRoot = await mkdtemp(path.join(os.tmpdir(), "miopa-e2e-integrity-"));
      cleanupPaths.push(workspaceRoot);

      const registry = await createFixtureRegistry(workspaceRoot, [
        {
          mismatchIntegrityVersions: ["1.0.0"],
          name: packageName,
          versions: ["1.0.0"]
        }
      ]);
      const allowlistPath = path.join(workspaceRoot, "miopa.allowlist.json");
      await writeFile(
        allowlistPath,
        JSON.stringify(
          {
            $schema: "./miopa.allowlist.schema.json",
            packages: {
              [packageName]: {
                generated: [{ kind: "pin", value: "1.0.0" }]
              }
            }
          },
          null,
          2
        ),
        "utf8"
      );

      const enforceServer = await createMiopaServer(
        path.join(workspaceRoot, "enforce-server"),
        "enforce",
        registry.baseUrl,
        path.join(workspaceRoot, "enforce.log.jsonl"),
        allowlistPath
      );

      const installHome = path.join(workspaceRoot, "install-home");
      const installCache = path.join(workspaceRoot, "install-cache");
      const installUserConfig = path.join(installHome, ".npmrc");
      await mkdir(installHome, { recursive: true });
      await writeFile(installUserConfig, "", "utf8");
      const installProject = await createProject(workspaceRoot, packageName);
      const npmInstall = await runCommand(
        getExecutable("npm"),
        ["install", "--ignore-scripts", "--no-audit", "--registry", enforceServer.baseUrl],
        {
          cwd: installProject,
          env: getBaseEnv(installHome, installCache, installUserConfig)
        }
      );

      expect(npmInstall.code).not.toBe(0);
      expect(npmInstall.stderr).toContain("code E502");
      expect(npmInstall.stderr).toContain("integrity mismatch");

      await enforceServer.app.close();
      await registry.close();
    },
    120000
  );
});
