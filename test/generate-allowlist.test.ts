import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { resolveGenerateAllowlistCommandOptions } from "../src/config";
import { generateAllowlist } from "../src/generate-allowlist";
import { loadAllowlist } from "../src/allowlist";
import { collectVersionsFromLockfile, collectVersionsFromNpmLockfile, collectVersionsFromPnpmLockfile } from "../src/lockfile";

const digest = (name: string, algorithm = "sha512") =>
  algorithm + "-" + createHash(algorithm).update(name).digest("base64");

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
        "      integrity: " + digest("axios"),
        "  debug@4.3.7:",
        "    resolution:",
        "      integrity: " + digest("debug"),
        "  '@scope/pkg@2.1.0(peer@1.0.0)':",
        "    resolution:",
        "      integrity: " + digest("scoped"),
        "  /legacy/1.2.3:",
        "    resolution:",
        "      integrity: " + digest("legacy"),
        "  /@legacy/scope/3.4.5:",
        "    resolution:",
        "      integrity: " + digest("legacy-scope"),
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

    expect(result.packages.axios.generated).toEqual([{ kind: "pin", value: "1.7.0", integrity: digest("axios") }]);
    expect(result.packages.debug.generated).toEqual([{ kind: "pin", value: "4.3.7", integrity: digest("debug") }]);
    expect(result.packages["@scope/pkg"].generated).toEqual([{ kind: "pin", value: "2.1.0", integrity: digest("scoped") }]);
    expect(result.packages.legacy.generated).toEqual([{ kind: "pin", value: "1.2.3", integrity: digest("legacy") }]);
    expect(result.packages["@legacy/scope"].generated).toEqual([{ kind: "pin", value: "3.4.5", integrity: digest("legacy-scope") }]);
    expect(result.packages["workspace-pkg"]).toBeUndefined();
    expect(result.packages["local-pkg"]).toBeUndefined();
    expect(await loadAllowlist(outPath)).toEqual(result);
  });

  describe("archive integrity", () => {
    let cwd: string;
    let lockfilePath: string;
    let outPath: string;
    const version = "1.2.3";
    const pin = { kind: "pin", value: version };
    const sha1 = digest("archive", "sha1");
    const sha256 = digest("archive", "sha256");
    const sha384 = digest("archive", "sha384");
    const sha512 = digest("archive");
    const save = async (integrity?: string, second?: string) => writeFile(lockfilePath, JSON.stringify({
      lockfileVersion: 3, packages: {
        "node_modules/pkg": { version, integrity }, ...(second && { "node_modules/outer/node_modules/pkg": { version, integrity: second } })
      }
    }));
    const generate = () => generateAllowlist({ cwd, lockfilePath, outPath });
    const previous = (entry: object) => writeFile(outPath, JSON.stringify({ packages: { pkg: entry } }));
    beforeEach(async () => {
      cwd = await mkdtemp(path.join(os.tmpdir(), "miopa-hash-"));
      outPath = path.join(cwd, "allowlist.json");
      lockfilePath = path.join(cwd, "package-lock.json");
    });
    afterEach(async () => { await rm(cwd, { recursive: true, force: true }); });

    it("uses the strongest available lockfile digest, retains metadata and deduplicates nested versions", async () => {
      await previous({ generated: [{ ...pin, owner: "build" }] });
      await save([sha384, sha1, sha256, sha512 + "?option", sha512].join(" "), sha512);
      const result = await generate();
      expect(result.packages.pkg.generated).toEqual([{ ...pin, owner: "build", integrity: sha512 }]);
      expect(await loadAllowlist(outPath)).toEqual(result);
      expect(await generate()).toEqual(result);
      expect(await collectVersionsFromLockfile(lockfilePath)).toEqual(new Map([["pkg", new Set([version])]]));
      expect(await collectVersionsFromNpmLockfile(lockfilePath)).toEqual(await collectVersionsFromLockfile(lockfilePath));
    });

    it("accepts npm wildcard requests and skips unresolved dependencies of linked local projects", async () => {
      await writeFile(lockfilePath, JSON.stringify({ lockfileVersion: 3, packages: {
        "": { dependencies: { pkg: "", local: "file:../local" } },
        "node_modules/pkg": { version, integrity: sha512 },
        "node_modules/local": { resolved: "../local", link: true },
        "../local": { devDependencies: { tool: "^2" } }
      } }));
      expect((await generate()).packages).toEqual({ pkg: { generated: [{ ...pin, integrity: sha512 }] } });
      expect(await collectVersionsFromNpmLockfile(lockfilePath)).toEqual(new Map([["pkg", new Set([version])]]));
    });

    it("rejects missing registry entries and invalid npm requirements during generation", async () => {
      for (const packages of [
        { "": { dependencies: { missing: "*" } } },
        { "": { dependencies: { missing: "*" } }, "node_modules/self": { resolved: "./", link: true } },
        { "node_modules/pkg": { version, integrity: sha512, dependencies: { missing: "*" } } },
        { "": { dependencies: { pkg: false } }, "node_modules/pkg": { version, integrity: sha512 } }
      ]) {
        await writeFile(lockfilePath, JSON.stringify({ lockfileVersion: 3, packages }));
        await expect(generate()).rejects.toThrow(/Invalid.*lockfile/);
      }
    });

    it("rejects duplicate JSON keys in npm lockfiles before overwriting any approval", async () => {
      await previous({ generated: [pin] });
      const contents = await readFile(outPath);
      await writeFile(lockfilePath, '{"lockfileVersion":3,"packages":{"node_modules/pkg":{"version":"' + version +
        '","integrity":"' + sha512 + '","integr\\u0069ty":"' + digest("other") + '"}}}');
      await expect(generate()).rejects.toThrow(/Invalid.*lockfile/);
      expect(await readFile(outPath)).toEqual(contents);
    });

    it("rejects conflicting weaker digests even when all copies agree on SHA-512", async () => {
      await previous({ generated: [pin] });
      const contents = await readFile(outPath);
      for (const [weak, algorithm] of [[sha384, "sha384"], [sha256, "sha256"], [sha1, "sha1"]]) {
        await save(sha512 + " " + weak, digest("other", algorithm) + " " + sha512);
        await expect(generate()).rejects.toThrow(/Conflicting lockfile integrity/);
        expect(await readFile(outPath)).toEqual(contents);
      }
    });

    it("pins npm aliases to their actual names and treats SHA-1 alone as version-only", async () => {
      lockfilePath = path.join(cwd, "npm-shrinkwrap.json");
      await writeFile(lockfilePath, JSON.stringify({ dependencies: {
        alias: { version: "npm:@team/actual@1.2.3", integrity: sha384 },
        pkg: { version, integrity: sha1, dependencies: { nested: { version, integrity: sha256 } } }
      } }));
      const { packages } = await generate();
      expect(packages["@team/actual"].generated).toEqual([{ ...pin, integrity: sha384 }]);
      expect(packages.alias).toBeUndefined();
      expect(packages.pkg.generated).toEqual([pin]);
      expect(packages.nested.generated).toEqual([{ ...pin, integrity: sha256 }]);
    });

    it("checks each pnpm peer context and refuses conflicting copies without touching the approved file", async () => {
      lockfilePath = path.join(cwd, "pnpm-lock.yaml");
      const lock = (other: string) => writeFile(lockfilePath, JSON.stringify({
        lockfileVersion: "9.0", importers: { ".": { dependencies: { alias: "pkg@1.2.3" } } },
        packages: {
          "pkg@1.2.3(p@1.0.0)": { resolution: { integrity: sha256 } },
          "pkg@1.2.3(p@2.0.0)": { resolution: { integrity: other } }
        }
      }));
      await lock(sha256);
      const expected = new Map([["pkg", new Set([version])]]);
      expect(await collectVersionsFromPnpmLockfile(lockfilePath)).toEqual(expected);
      expect(await collectVersionsFromLockfile(lockfilePath)).toEqual(expected);
      expect((await generate()).packages).toEqual({ pkg: { generated: [{ ...pin, integrity: sha256 }] } });
      const contents = await readFile(outPath);
      await lock(digest("other", "sha256"));
      await expect(generate()).rejects.toThrow(/Conflicting lockfile integrity/);
      expect(await readFile(outPath)).toEqual(contents);
    });

    it("keeps prior hashes when only logs, SHA-1 or version-only entries remain", async () => {
      const approved = { ...pin, owner: "reviewed", integrity: sha256 };
      await previous({ generated: [approved] });
      await save();
      expect((await generate()).packages.pkg.generated).toEqual([approved]);
      await save(sha1);
      expect((await generate()).packages.pkg.generated).toEqual([approved]);
      const logsPath = path.join(cwd, "log.jsonl");
      await writeFile(logsPath, JSON.stringify({ event: "tarball_allowed", package: "pkg", version }));
      expect((await generateAllowlist({ cwd, logsPath, outPath })).packages.pkg.generated).toEqual([approved]);
      await save(sha256);
      expect((await generateAllowlist({ cwd, logsPath, lockfilePath, outPath })).packages.pkg.generated).toEqual([approved]);
    });

    it.each([{ kind: "pass" }, { kind: "range", value: "1.x" }, pin])(
      "keeps a generated digest if %j still grants the omitted version", async manual => {
        const approved = { ...pin, integrity: sha512 };
        await previous({ manual: [manual], generated: [approved] });
        await writeFile(lockfilePath, JSON.stringify({ lockfileVersion: 3, packages: {} }));
        expect((await generate()).packages.pkg.generated).toEqual([approved]);
        await previous({ manual: [{ kind: "range", value: "2.x" }], generated: [approved] });
        expect((await generate()).packages.pkg.generated).toEqual([]);
      });

    it.each(["manual", "generated"])("rejects a changed %s digest before rewriting", async section => {
      await previous({ generated: [], [section]: [{ ...pin, integrity: sha512 }] });
      const contents = await readFile(outPath);
      await save(digest("tampered"));
      await expect(generate()).rejects.toThrow(/approved pin/);
      await save(sha256);
      await expect(generate()).rejects.toThrow(/approved pin/);
      expect(await readFile(outPath)).toEqual(contents);
    });

    it("fails closed on malformed or ambiguous SRI instead of generating unpinned grants", async () => {
      for (const [sri, other] of [
        [sha512 + " " + digest("other")], [sha256, sha512], ["sha512-bad " + sha1], ["sha1-bad"], ["md5-SECRET"]
      ]) {
        await save(sri, other);
        await expect(generate()).rejects.toThrow(/lockfile integrity.*pkg@1\.2\.3/i);
        await expect(readFile(outPath)).rejects.toMatchObject({ code: "ENOENT" });
      }
      lockfilePath = path.join(cwd, "unrecognized.txt");
      await expect(generate()).rejects.toThrow(/Unsupported lockfile format/);
    });
  });
});
