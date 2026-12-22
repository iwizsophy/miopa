import { mkdir, mkdtemp, realpath, rm, rmdir, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { resolveStartCommandOptions } from "../src/config";
import { generateAllowlist } from "../src/generate-allowlist";
import { createServer } from "../src/server";

function buildStartOptions(cwd: string, allowlistPath?: string) {
  return {
    allowlistPath,
    configPath: path.join(cwd, "miopa.config.json"),
    cwd,
    exposeRequestIdHeader: false,
    host: "127.0.0.1",
    logFilePath: path.join(cwd, "miopa.log.jsonl"),
    mode: "enforce" as const,
    port: 0
  };
}

describe("startup validation and fail-fast behavior", () => {
  const cleanupPaths: string[] = [];

  afterEach(async () => {
    delete process.env.MIOPA_CONFIG;
    delete process.env.MIOPA_MODE;
    delete process.env.MIOPA_PORT;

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

  it("fails enforce startup when the allowlist file cannot be resolved", async () => {
    const cwd = await mkdtemp(path.join(os.tmpdir(), "miopa-startup-missing-"));
    cleanupPaths.push(cwd);

    await expect(
      createServer(buildStartOptions(cwd, path.join(cwd, "missing.allowlist.json")))
    ).rejects.toThrow("Enforce mode requires a readable allowlist file.");
  });

  it("fails enforce startup for invalid allowlist files", async () => {
    const cases = [
      {
        allowlist: {
          $schema: "./miopa.allowlist.schema.json",
          packages: {
            axios: {}
          }
        },
        message: /Allowlist validation failed/
      },
      {
        allowlist: {
          $schema: "./miopa.allowlist.schema.json",
          packages: {
            "bad/name": {
              generated: []
            }
          }
        },
        message: /Allowlist validation failed/
      },
      {
        allowlist: {
          $schema: "./miopa.allowlist.schema.json",
          packages: {
            axios: {
              generated: [{ kind: "pin", value: "not-a-semver" }]
            }
          }
        },
        message: "Invalid pin version for axios: not-a-semver"
      },
      {
        allowlist: {
          packages: { axios: { manual: [{ kind: "range", value: "release-candidate" }], generated: [] } }
        },
        message: "Invalid semver range for axios: release-candidate"
      }
    ];

    for (const [index, testCase] of cases.entries()) {
      const cwd = await mkdtemp(path.join(os.tmpdir(), `miopa-startup-invalid-${index}-`));
      cleanupPaths.push(cwd);

      const allowlistPath = path.join(cwd, "miopa.allowlist.json");
      await writeFile(allowlistPath, JSON.stringify(testCase.allowlist, null, 2), "utf8");

      await expect(createServer(buildStartOptions(cwd, allowlistPath))).rejects.toThrow(
        testCase.message
      );
    }
  });

  it("ignores unrelated configuration and imports even if the Miopa defaults are absent", async () => {
    const cwd = await mkdtemp(path.join(os.tmpdir(), "miopa-config-only-"));
    cleanupPaths.push(cwd);
    await writeFile(path.join(cwd, "other.config.json"), "invalid JSON");
    const other = path.join(cwd, "other.config.json.imports");
    await mkdir(other);
    await writeFile(path.join(other, "unexpected"), "unrelated");

    const options = await resolveStartCommandOptions(["--mode", "through"], cwd);
    expect(options.configPath).toBe(path.join(cwd, "miopa.config.json"));
    expect(options.packageSources).toBeUndefined();
    const app = await createServer(options);
    await app.close();

    const config = path.join(cwd, "miopa.config.json");
    await writeFile(config, JSON.stringify({ packageSources: { internal: "local" } }));
    await expect(resolveStartCommandOptions(["--config", config], path.dirname(cwd)))
      .resolves.toMatchObject({ packageSources: { internal: "local" } });
  });

  it("does not use empty defaults when the configuration is a dangling link", async () => {
    const cwd = await mkdtemp(path.join(os.tmpdir(), "miopa-broken-config-"));
    cleanupPaths.push(cwd);
    const config = path.join(cwd, "miopa.config.json");
    const target = path.join(cwd, "missing");
    await mkdir(target);
    await symlink(target, config, process.platform === "win32" ? "junction" : "dir");
    await rmdir(target);
    await expect(resolveStartCommandOptions([], cwd)).rejects.toMatchObject({ code: "ENOENT", path: config });
  });

  it("fails option resolution when miopa.config.json is malformed JSON", async () => {
    const cwd = await mkdtemp(path.join(os.tmpdir(), "miopa-config-invalid-json-"));
    cleanupPaths.push(cwd);

    await writeFile(path.join(cwd, "miopa.config.json"), "{\n", "utf8");

    await expect(resolveStartCommandOptions(["--mode", "record"], cwd)).rejects.toBeInstanceOf(
      SyntaxError
    );
  });

  it("fails startup for a missing local directory or a regular file used as a directory", async () => {
    const cwd = await realpath(await mkdtemp(path.join(os.tmpdir(), "miopa-local-dir-")));
    cleanupPaths.push(cwd);
    const folder = path.join(cwd, "vendor");
    const options = await resolveStartCommandOptions(["--mode", "through", "--local-dir", "vendor"], cwd);
    await expect(createServer(options)).rejects.toMatchObject({ code: "ENOENT", path: folder });
    await writeFile(folder, "not a directory");
    await expect(createServer(options)).rejects.toMatchObject({ code: "ENOTDIR", path: folder });
  });

  it("fails option resolution for invalid mode and invalid numeric values", async () => {
    const cwd = await mkdtemp(path.join(os.tmpdir(), "miopa-config-invalid-options-"));
    cleanupPaths.push(cwd);

    await expect(resolveStartCommandOptions(["--mode", "broken"], cwd)).rejects.toThrow(
      '--mode must be "record", "enforce", or "through".'
    );
    await expect(resolveStartCommandOptions(["--mode", "record", "--port", "0"], cwd)).rejects.toThrow(
      "Invalid numeric value: 0"
    );

    process.env.MIOPA_PORT = "abc";
    await expect(resolveStartCommandOptions(["--mode", "record"], cwd)).rejects.toThrow(
      "Invalid numeric value: abc"
    );
  });

  it("fails generate-allowlist on malformed JSON lines and invalid package names", async () => {
    const cwd = await mkdtemp(path.join(os.tmpdir(), "miopa-generate-invalid-"));
    cleanupPaths.push(cwd);

    const malformedLogsPath = path.join(cwd, "malformed.log.jsonl");
    const malformedOutPath = path.join(cwd, "malformed.allowlist.json");
    await writeFile(malformedLogsPath, "{bad json\n", "utf8");

    await expect(
      generateAllowlist({
        cwd,
        logsPath: malformedLogsPath,
        outPath: malformedOutPath
      })
    ).rejects.toBeInstanceOf(SyntaxError);

    const invalidPackageLogsPath = path.join(cwd, "invalid-package.log.jsonl");
    const invalidPackageOutPath = path.join(cwd, "invalid-package.allowlist.json");
    await writeFile(
      invalidPackageLogsPath,
      `${JSON.stringify({
        event: "tarball_allowed",
        package: "bad/name",
        version: "1.0.0"
      })}\n`,
      "utf8"
    );

    await expect(
      generateAllowlist({
        cwd,
        logsPath: invalidPackageLogsPath,
        outPath: invalidPackageOutPath
      })
    ).rejects.toThrow("Invalid package name: bad/name");
  });
});
