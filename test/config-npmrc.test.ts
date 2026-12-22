import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import { resolveGenerateAllowlistCommandOptions, resolveStartCommandOptions } from "../src/config";
import {
  loadNpmConfig,
  resolveAuthorizationHeader,
  resolveRegistryForPackage
} from "../src/npmrc";

describe("config and .npmrc", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
  });

  it("applies CLI > env > config > default priority", async () => {
    const tempDir = await mkdtemp(path.join(os.tmpdir(), "miopa-config-"));
    await writeFile(
      path.join(tempDir, "miopa.config.json"),
      JSON.stringify(
        {
          host: "0.0.0.0",
          logFilePath: "./from-config.log",
          mode: "record",
          port: 4100,
          upstreamRegistry: "https://registry.example.test/from-config/"
        },
        null,
        2
      ),
      "utf8"
    );

    vi.stubEnv("MIOPA_PORT", "4200");
    vi.stubEnv("MIOPA_LOG_FILE", "./from-env.log");
    vi.stubEnv("MIOPA_EXPOSE_REQUEST_ID_HEADER", "true");
    vi.stubEnv("MIOPA_UPSTREAM_REGISTRY", "https://registry.example.test/from-env/");

    const options = await resolveStartCommandOptions(
      [
        "--mode",
        "enforce",
        "--port",
        "4300",
        "--log-file",
        "./from-cli.log",
        "--upstream-registry",
        "https://registry.example.test/from-cli/"
      ],
      tempDir
    );

    expect(options.mode).toBe("enforce");
    expect(options.port).toBe(4300);
    expect(options.host).toBe("0.0.0.0");
    expect(options.logFilePath).toBe(path.join(tempDir, "from-cli.log"));
    expect(options.exposeRequestIdHeader).toBe(true);
    expect(options.upstreamRegistry).toBe("https://registry.example.test/from-cli/");
  });

  it("ignores unrelated environment variables for server options and allowlist generation", async ({ onTestFinished }) => {
    const cwd = await mkdtemp(path.join(os.tmpdir(), "miopa-env-"));
    onTestFinished(() => rm(cwd, { recursive: true, force: true }));
    for (const key of ["CONFIG", "MODE", "UPSTREAM_REGISTRY", "LOCAL_DIR", "ALLOWLIST", "OUT", "LOGS", "LOCKFILE"]) {
      vi.stubEnv(`MIOPA_${key}`, undefined);
      vi.stubEnv(`OTHER_${key}`, "unused");
    }

    const options = await resolveStartCommandOptions([], cwd);
    expect(options.configPath).toBe(path.join(cwd, "miopa.config.json"));
    expect(options.mode).toBe("enforce");
    expect(options.upstreamRegistry).toBeUndefined();
    expect(options.localDir).toBeUndefined();
    expect(options.allowlistPath).toBe(path.join(cwd, "miopa.allowlist.json"));
    expect(resolveGenerateAllowlistCommandOptions([], cwd)).toEqual({
      cwd, logsPath: path.join(cwd, "miopa.log.jsonl"), lockfilePath: undefined, outPath: options.allowlistPath
    });
  });

  it("uses MIOPA environment variables for start and generate-allowlist", async () => {
    const cwd = await mkdtemp(path.join(os.tmpdir(), "miopa-config-env-"));
    await writeFile(path.join(cwd, "custom.json"), JSON.stringify({ mode: "through", port: 4100 }));
    vi.stubEnv("MIOPA_CONFIG", "custom.json");
    vi.stubEnv("MIOPA_MODE", "record");
    vi.stubEnv("MIOPA_HOST", "localhost");
    vi.stubEnv("MIOPA_ALLOWLIST", "policy.json");
    vi.stubEnv("MIOPA_PORT", "4200");
    vi.stubEnv("MIOPA_LOG_FILE", "record.jsonl");
    vi.stubEnv("MIOPA_UPSTREAM_REGISTRY", "https://registry.example.test/");
    const options = await resolveStartCommandOptions([], cwd);
    expect(options).toMatchObject({
      configPath: path.join(cwd, "custom.json"),
      mode: "record",
      host: "localhost",
      allowlistPath: path.join(cwd, "policy.json"),
      port: 4200,
      logFilePath: path.join(cwd, "record.jsonl"),
      upstreamRegistry: "https://registry.example.test/"
    });

    vi.stubEnv("MIOPA_LOGS", "record.jsonl");
    vi.stubEnv("MIOPA_LOCKFILE", "package-lock.json");
    vi.stubEnv("MIOPA_OUT", "policy.json");
    expect(resolveGenerateAllowlistCommandOptions([], cwd)).toMatchObject({
      logsPath: options.logFilePath,
      lockfilePath: path.join(cwd, "package-lock.json"),
      outPath: options.allowlistPath
    });
  });

  it("resolves the local archive directory from CLI, environment, or configuration", async () => {
    const cwd = await mkdtemp(path.join(os.tmpdir(), "miopa-config-local-"));
    await writeFile(path.join(cwd, "miopa.config.json"), JSON.stringify({ localDir: "configured" }));
    expect((await resolveStartCommandOptions([], cwd)).localDir).toBe(path.join(cwd, "configured"));
    vi.stubEnv("MIOPA_LOCAL_DIR", "environment");
    expect((await resolveStartCommandOptions([], cwd)).localDir).toBe(path.join(cwd, "environment"));
    expect((await resolveStartCommandOptions(["--local-dir", "cli"], cwd)).localDir).toBe(path.join(cwd, "cli"));
    await expect(resolveStartCommandOptions(["--local-dir"], cwd)).rejects.toThrow("--local-dir");
    vi.stubEnv("MIOPA_LOCAL_DIR", "   ");
    await expect(resolveStartCommandOptions([], cwd)).rejects.toThrow("--local-dir requires a directory path");
    vi.stubEnv("MIOPA_LOCAL_DIR", undefined);
    await writeFile(path.join(cwd, "miopa.config.json"), JSON.stringify({ localDir: 42 }));
    await expect(resolveStartCommandOptions([], cwd)).rejects.toThrow("--local-dir requires a directory path");
  });

  it("accepts through mode in CLI options", async () => {
    const tempDir = await mkdtemp(path.join(os.tmpdir(), "miopa-config-through-mode-"));

    const options = await resolveStartCommandOptions(["--mode", "through"], tempDir);

    expect(options.mode).toBe("through");
  });

  it("rejects unknown or invalid routing configuration, duplicate options and self-referential upstream paths", async () => {
    const cwd = await mkdtemp(path.join(os.tmpdir(), "miopa-routing-config-"));
    const file = path.join(cwd, "miopa.config.json");
    for (const config of [[], null, { packageSource: {} }, { port: "4123" }, { host: false }, { packageSources: [] }]) {
      await writeFile(file, JSON.stringify(config));
      await expect(resolveStartCommandOptions([], cwd)).rejects.toThrow();
    }
    await writeFile(file, "{}");
    for (const args of [["--mod", "through"], ["--mode", "record", "--mode", "through"], ["--port", "65536"], ["--upstream-registry"]]) {
      await expect(resolveStartCommandOptions(args, cwd)).rejects.toThrow();
    }
    expect((await resolveStartCommandOptions(["--mode=through"], cwd)).mode).toBe("through");
    const { loadRegistryRouting } = await import("../src/package-sources");
    const options = await resolveStartCommandOptions(["--upstream-registry", "http://localhost:4873/nested/"], cwd);
    await expect(loadRegistryRouting(options)).rejects.toThrow("cannot point to Miopa");
  });

  it("expands server-side npmrc registry and token variables, and fails on a missing required variable", async () => {
    const cwd = await mkdtemp(path.join(os.tmpdir(), "miopa-routing-env-"));
    vi.spyOn(os, "homedir").mockReturnValue(cwd);
    vi.stubEnv("MIOPA_FIXTURE_REG", "https://repo.example.test/internal/");
    vi.stubEnv("MIOPA_FIXTURE_TOKEN", "fixture-token");
    try {
      await writeFile(path.join(cwd, ".npmrc"), "registry=\${MIOPA_FIXTURE_REG}\n//repo.example.test/internal/:_authToken=\${MIOPA_FIXTURE_TOKEN}\n");
      const config = await loadNpmConfig(cwd);
      expect(resolveAuthorizationHeader(config, new URL(config.defaultRegistry))).toBe("Bearer fixture-token");
      vi.stubEnv("MIOPA_FIXTURE_TOKEN", undefined);
      await expect(loadNpmConfig(cwd)).rejects.toThrow("Missing environment variable MIOPA_FIXTURE_TOKEN");
    } finally { vi.unstubAllEnvs(); }
  });

  it("uses an optional empty credential for just its repository and rejects an invalid registry base", async () => {
    const cwd = await mkdtemp(path.join(os.tmpdir(), "miopa-optional-auth-"));
    vi.spyOn(os, "homedir").mockReturnValue(cwd);
    vi.stubEnv("MIOPA_FIXTURE_OPTIONAL", undefined);
    const file = path.join(cwd, ".npmrc");
    try {
      await writeFile(file, [
        "registry=https://repo.example.test/private",
        "//repo.example.test/:_authToken=general",
        "//repo.example.test/private/:_authToken=${MIOPA_FIXTURE_OPTIONAL?}"
      ].join("\n"));
      const config = await loadNpmConfig(cwd);
      expect(config.defaultRegistry).toBe("https://repo.example.test/private/");
      expect(resolveAuthorizationHeader(config, new URL("pkg", config.defaultRegistry))).toBeUndefined();
      expect(resolveAuthorizationHeader(config, new URL("https://repo.example.test/public/pkg"))).toBe("Bearer general");
      for (const base of ["not-a-url", "file:///local", "https://repo.example.test/private?token=fixture"]) {
        await writeFile(file, "registry=" + base);
        await expect(loadNpmConfig(cwd)).rejects.toThrow(/^Expected an HTTP\(S\) registry base URL/);
      }
    } finally { vi.unstubAllEnvs(); }
  });

  it("loads cwd and home .npmrc files with cwd precedence and registry-specific auth", async () => {
    const homeDir = await mkdtemp(path.join(os.tmpdir(), "miopa-home-"));
    const cwd = await mkdtemp(path.join(os.tmpdir(), "miopa-cwd-"));

    await writeFile(
      path.join(homeDir, ".npmrc"),
      [
        "registry=https://registry.example.test/home/",
        "@scope:registry=https://registry.example.test/home-scope/",
        "//registry.example.test/home/:_authToken=home-token"
      ].join("\n"),
      "utf8"
    );
    await writeFile(
      path.join(cwd, ".npmrc"),
      [
        "registry=https://registry.example.test/cwd/",
        "@Scope:registry=https://registry.example.test/cwd-scope/",
        "//registry.example.test/cwd/:username=alice",
        `//registry.example.test/cwd/:_password=${Buffer.from("secret", "utf8").toString("base64")}`,
        "//registry.example.test/cwd-scope/:_authToken=scoped-token"
      ].join("\n"),
      "utf8"
    );

    vi.spyOn(os, "homedir").mockReturnValue(homeDir);

    const npmConfig = await loadNpmConfig(cwd);
    const defaultRegistry = resolveRegistryForPackage(npmConfig, "left-pad");
    const scopedRegistry = resolveRegistryForPackage(npmConfig, "@scope/pkg");

    expect(defaultRegistry.toString()).toBe("https://registry.example.test/cwd/");
    expect(scopedRegistry.toString()).toBe("https://registry.example.test/cwd-scope/");
    expect(resolveRegistryForPackage(npmConfig, "@SCOPE/pkg").href).toBe(scopedRegistry.href);
    expect(resolveAuthorizationHeader(npmConfig, defaultRegistry)).toBe(
      `Basic ${Buffer.from("alice:secret", "utf8").toString("base64")}`
    );
    expect(resolveAuthorizationHeader(npmConfig, scopedRegistry)).toBe("Bearer scoped-token");
  });

  it("ignores self-targeted registry entries and can override the default upstream registry", async () => {
    const homeDir = await mkdtemp(path.join(os.tmpdir(), "miopa-home-self-"));
    const cwd = await mkdtemp(path.join(os.tmpdir(), "miopa-cwd-self-"));

    await writeFile(
      path.join(homeDir, ".npmrc"),
      [
        "registry=https://registry.example.test/home/",
        "//registry.example.test/home/:_authToken=home-token"
      ].join("\n"),
      "utf8"
    );
    await writeFile(
      path.join(cwd, ".npmrc"),
      [
        "registry=http://127.0.0.1:4873",
        "//127.0.0.1:4873/:_authToken=proxy-token",
        "@scope:registry=http://127.0.0.1:4873"
      ].join("\n"),
      "utf8"
    );

    vi.spyOn(os, "homedir").mockReturnValue(homeDir);

    const inheritedConfig = await loadNpmConfig(cwd, {
      ignoredRegistries: ["http://127.0.0.1:4873/"]
    });
    const overriddenConfig = await loadNpmConfig(cwd, {
      ignoredRegistries: ["http://127.0.0.1:4873/"],
      upstreamRegistry: "https://registry.example.test/override/"
    });

    expect(resolveRegistryForPackage(inheritedConfig, "left-pad").toString()).toBe(
      "https://registry.example.test/home/"
    );
    expect(resolveAuthorizationHeader(inheritedConfig, new URL("http://127.0.0.1:4873/"))).toBeUndefined();
    expect(resolveRegistryForPackage(inheritedConfig, "@scope/pkg").toString()).toBe(
      "https://registry.example.test/home/"
    );
    expect(resolveRegistryForPackage(overriddenConfig, "left-pad").toString()).toBe(
      "https://registry.example.test/override/"
    );
  });

  it("ignores always-auth entries as unsupported npmrc keys", async () => {
    const cwd = await mkdtemp(path.join(os.tmpdir(), "miopa-cwd-unsupported-"));

    await writeFile(
      path.join(cwd, ".npmrc"),
      [
        "registry=https://registry.example.test/cwd/",
        "always-auth=true",
        "//registry.example.test/cwd/:always-auth=true",
        "//registry.example.test/cwd/:_authToken=scoped-token"
      ].join("\n"),
      "utf8"
    );

    const npmConfig = await loadNpmConfig(cwd);
    const registry = resolveRegistryForPackage(npmConfig, "left-pad");

    expect(registry.toString()).toBe("https://registry.example.test/cwd/");
    expect(resolveAuthorizationHeader(npmConfig, registry)).toBe("Bearer scoped-token");
    expect(npmConfig).not.toHaveProperty("alwaysAuth");
    expect(npmConfig.authEntries[0]).not.toHaveProperty("alwaysAuth");
  });

  it("prefers the most specific registry auth entry and supports scoped _auth", async () => {
    const cwd = await mkdtemp(path.join(os.tmpdir(), "miopa-cwd-auth-specific-"));
    const pathScopedAuth = Buffer.from("path-user:path-pass", "utf8").toString("base64");

    await writeFile(
      path.join(cwd, ".npmrc"),
      [
        "registry=https://registry.example.test/root/",
        "//registry.example.test/:_authToken=host-token",
        `//registry.example.test/root/:_auth=${pathScopedAuth}`
      ].join("\n"),
      "utf8"
    );

    const npmConfig = await loadNpmConfig(cwd);

    expect(resolveAuthorizationHeader(npmConfig, new URL("https://registry.example.test/other/pkg"))).toBe(
      "Bearer host-token"
    );
    expect(resolveAuthorizationHeader(npmConfig, new URL("https://registry.example.test/root/pkg"))).toBe(
      `Basic ${pathScopedAuth}`
    );
  });
});
