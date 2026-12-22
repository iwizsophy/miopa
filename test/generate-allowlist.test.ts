import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { describe, expect, it } from "vitest";

import { resolveGenerateAllowlistCommandOptions } from "../src/config";
import { generateAllowlist } from "../src/generate-allowlist";
import { loadAllowlist } from "../src/allowlist";

describe("generate-allowlist", () => {
  it("updates generated pins, preserves manual entries, and produces a readable allowlist", async () => {
    const tempDir = await mkdtemp(path.join(os.tmpdir(), "miopa-generate-"));
    const logsPath = path.join(tempDir, "miopa.log.jsonl");
    const outPath = path.join(tempDir, "miopa.allowlist.json");

    await writeFile(
      logsPath,
      [
        JSON.stringify({
          event: "tarball_allowed",
          package: "axios",
          version: "1.0.1"
        }),
        JSON.stringify({
          event: "metadata_allowed",
          package: "axios",
          version: null
        }),
        JSON.stringify({
          event: "tarball_allowed",
          package: "axios",
          version: "1.0.0"
        }),
        JSON.stringify({
          event: "tarball_allowed",
          package: "@scope/pkg",
          version: "2.0.0"
        })
      ].join("\n"),
      "utf8"
    );

    await writeFile(
      outPath,
      JSON.stringify(
        {
          $schema: "./miopa.allowlist.schema.json",
          note: "keep-root",
          packages: {
            axios: {
              manual: [{ kind: "range", value: "^1.0.0" }],
              generated: [{ kind: "pin", value: "9.9.9" }],
              owner: "team-a"
            },
            legacy: {
              manual: [{ kind: "pass" }],
              generated: []
            }
          }
        },
        null,
        2
      ),
      "utf8"
    );

    const result = await generateAllowlist({
      cwd: tempDir,
      logsPath,
      outPath
    });
    const reloaded = await loadAllowlist(outPath);
    const fileText = await readFile(outPath, "utf8");

    expect(result.packages.axios.manual).toEqual([{ kind: "range", value: "^1.0.0" }]);
    expect(result.packages.axios.owner).toBe("team-a");
    expect(result.packages.axios.generated).toEqual([
      { kind: "pin", value: "1.0.0" },
      { kind: "pin", value: "1.0.1" }
    ]);
    expect(result.packages.legacy.generated).toEqual([]);
    expect(result.packages["@scope/pkg"].generated).toEqual([{ kind: "pin", value: "2.0.0" }]);
    expect(reloaded.packages.axios.generated).toEqual(result.packages.axios.generated);
    expect(fileText.endsWith("\n")).toBe(true);
  });

  it("bootstraps generated pins from package-lock data and unions them with record logs", async () => {
    const tempDir = await mkdtemp(path.join(os.tmpdir(), "miopa-generate-lockfile-"));
    const logsPath = path.join(tempDir, "miopa.log.jsonl");
    const lockfilePath = path.join(tempDir, "package-lock.json");
    const outPath = path.join(tempDir, "miopa.allowlist.json");

    await writeFile(
      logsPath,
      [
        JSON.stringify({
          event: "tarball_allowed",
          package: "chalk",
          version: "5.1.0"
        })
      ].join("\n"),
      "utf8"
    );

    await writeFile(
      lockfilePath,
      JSON.stringify(
        {
          lockfileVersion: 3,
          name: "fixture-app",
          packages: {
            "": {
              name: "fixture-app",
              version: "1.0.0"
            },
            "node_modules/@scope/pkg": {
              version: "2.1.0"
            },
            "node_modules/axios": {
              version: "1.0.0",
              resolved: "https://registry.npmjs.org/axios/-/axios-1.0.0.tgz"
            },
            "node_modules/chalk": {
              name: "chalk",
              version: "5.0.0"
            },
            "node_modules/local-pkg": {
              name: "local-pkg",
              version: "1.0.0",
              resolved: "file:../local-pkg"
            },
            "node_modules/workspace-pkg": {
              name: "workspace-pkg",
              version: "1.0.0",
              link: true
            }
          }
        },
        null,
        2
      ),
      "utf8"
    );

    await writeFile(
      outPath,
      JSON.stringify(
        {
          $schema: "./miopa.allowlist.schema.json",
          packages: {
            axios: {
              manual: [{ kind: "range", value: "^1.0.0" }],
              generated: []
            },
            legacy: {
              generated: [{ kind: "pin", value: "9.9.9" }]
            }
          }
        },
        null,
        2
      ),
      "utf8"
    );

    const result = await generateAllowlist({
      cwd: tempDir,
      lockfilePath,
      logsPath,
      outPath
    });

    expect(result.packages.axios.manual).toEqual([{ kind: "range", value: "^1.0.0" }]);
    expect(result.packages.axios.generated).toEqual([{ kind: "pin", value: "1.0.0" }]);
    expect(result.packages.chalk.generated).toEqual([
      { kind: "pin", value: "5.0.0" },
      { kind: "pin", value: "5.1.0" }
    ]);
    expect(result.packages["@scope/pkg"].generated).toEqual([{ kind: "pin", value: "2.1.0" }]);
    expect(result.packages.legacy.generated).toEqual([]);
    expect(result.packages["local-pkg"]).toBeUndefined();
    expect(result.packages["workspace-pkg"]).toBeUndefined();
  });

  it("supports npm shrinkwrap dependency trees without requiring a log file", async () => {
    const tempDir = await mkdtemp(path.join(os.tmpdir(), "miopa-generate-shrinkwrap-"));
    const lockfilePath = path.join(tempDir, "npm-shrinkwrap.json");
    const outPath = path.join(tempDir, "miopa.allowlist.json");

    await writeFile(
      lockfilePath,
      JSON.stringify(
        {
          dependencies: {
            "@scope/pkg": {
              version: "2.0.0"
            },
            axios: {
              dependencies: {
                debug: {
                  resolved: "https://registry.npmjs.org/debug/-/debug-4.3.7.tgz",
                  version: "4.3.7"
                },
                "file-only": {
                  resolved: "file:../file-only",
                  version: "1.0.0"
                }
              },
              resolved: "https://registry.npmjs.org/axios/-/axios-1.7.0.tgz",
              version: "1.7.0"
            },
            "git-only": {
              resolved: "git+https://example.com/repo.git",
              version: "1.0.0"
            }
          }
        },
        null,
        2
      ),
      "utf8"
    );

    const options = resolveGenerateAllowlistCommandOptions(
      ["--lockfile", "./npm-shrinkwrap.json", "--out", "./miopa.allowlist.json"],
      tempDir
    );
    const result = await generateAllowlist(options);

    expect(options.logsPath).toBeUndefined();
    expect(result.packages.axios.generated).toEqual([{ kind: "pin", value: "1.7.0" }]);
    expect(result.packages.debug.generated).toEqual([{ kind: "pin", value: "4.3.7" }]);
    expect(result.packages["@scope/pkg"].generated).toEqual([{ kind: "pin", value: "2.0.0" }]);
    expect(result.packages["file-only"]).toBeUndefined();
    expect(result.packages["git-only"]).toBeUndefined();
    expect(await loadAllowlist(outPath)).toEqual(result);
  });

  it("supports pnpm lockfiles for bootstrap and keeps local references out of generated pins", async () => {
    const tempDir = await mkdtemp(path.join(os.tmpdir(), "miopa-generate-pnpm-lockfile-"));
    const lockfilePath = path.join(tempDir, "pnpm-lock.yaml");
    const outPath = path.join(tempDir, "miopa.allowlist.json");

    await writeFile(
      lockfilePath,
      [
        "lockfileVersion: '9.0'",
        "importers:",
        "  .:",
        "    dependencies:",
        "      axios:",
        "        specifier: ^1.7.0",
        "        version: 1.7.0",
        "      '@scope/pkg':",
        "        specifier: ^2.0.0",
        "        version: 2.1.0(peer@1.0.0)",
        "      workspace-pkg:",
        "        specifier: workspace:*",
        "        version: link:../workspace-pkg",
        "packages:",
        "  axios@1.7.0:",
        "    resolution:",
        "      integrity: sha512-axios",
        "  debug@4.3.7:",
        "    resolution:",
        "      integrity: sha512-debug",
        "  '@scope/pkg@2.1.0(peer@1.0.0)':",
        "    resolution:",
        "      integrity: sha512-scoped",
        "  /legacy/1.2.3:",
        "    resolution:",
        "      integrity: sha512-legacy",
        "  /@legacy/scope/3.4.5:",
        "    resolution:",
        "      integrity: sha512-legacy-scope",
        "  local-pkg@file:../local-pkg:",
        "    resolution:",
        "      integrity: sha512-local"
      ].join("\n"),
      "utf8"
    );

    const result = await generateAllowlist({
      cwd: tempDir,
      lockfilePath,
      outPath
    });

    expect(result.packages.axios.generated).toEqual([{ kind: "pin", value: "1.7.0" }]);
    expect(result.packages.debug.generated).toEqual([{ kind: "pin", value: "4.3.7" }]);
    expect(result.packages["@scope/pkg"].generated).toEqual([{ kind: "pin", value: "2.1.0" }]);
    expect(result.packages.legacy.generated).toEqual([{ kind: "pin", value: "1.2.3" }]);
    expect(result.packages["@legacy/scope"].generated).toEqual([{ kind: "pin", value: "3.4.5" }]);
    expect(result.packages["workspace-pkg"]).toBeUndefined();
    expect(result.packages["local-pkg"]).toBeUndefined();
    expect(await loadAllowlist(outPath)).toEqual(result);
  });
});
