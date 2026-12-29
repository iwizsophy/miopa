import { spawnSync } from "node:child_process";
import { hash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { create } from "tar";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { runGenerateMetadata } from "../src/release-metadata";

const script = resolve("scripts/verify-release.mjs");
const pkg = JSON.parse(readFileSync("package.json", "utf8"));
const archive = `miopa-${pkg.version}.tgz`;
const output = "release";
const metadata = join(output, archive + ".metadata.json");
const files = [
  "package.json", "LICENSE", ...pkg.files.filter((file: string) => file !== "dist" && file !== "docs/*.md"),
  ...readdirSync("docs").filter(file => file.endsWith(".md")).map(file => `docs/${file}`),
  "dist/cli.js", "dist/cli.d.ts", "dist/index.js", "dist/index.d.ts"
];

it("limits npm install scripts to the pinned pnpm used by the integration tests", () => {
  const lock = JSON.parse(readFileSync("package-lock.json", "utf8"));
  const version = lock.packages["node_modules/pnpm"].version;
  expect(pkg.devDependencies.pnpm).toBe(version);
  expect(pkg.allowScripts).toEqual({ [`pnpm@${version}`]: true });
});

it("keeps third-party notices consistent with the lockfile and installed license texts", () => {
  const notices = readFileSync("THIRD-PARTY-NOTICES.md", "utf8");
  const rows = notices.split("\n").filter(line => line.startsWith("| ["));
  const lock = JSON.parse(readFileSync("package-lock.json", "utf8"));
  const names = Object.keys(pkg.dependencies);
  expect(rows).toHaveLength(names.length);
  for (const name of names) {
    const { version, license } = lock.packages["node_modules/" + name];
    const row = rows.find(line => line.startsWith(`| [${name}](`));
    expect(row, name).toContain(` | ${version} | ${license} | `);
    const file = license === "BlueOak-1.0.0" ? "LICENSE.md" : "LICENSE";
    const text = readFileSync(join("node_modules", name, file), "utf8");
    if (license === "BlueOak-1.0.0") {
      const url = "https://blueoakcouncil.org/license/1.0.0";
      expect(text).toContain(url);
      expect(notices).toContain(url);
      continue;
    }
    for (const line of text.match(/^Copyright .+$/gm) ?? []) {
      expect(notices).toContain(`\`${name}\` — \`${line}\``);
    }
    const terms = text.match(/^Permission [\s\S]+/m)?.[0];
    expect(terms, name).toBeDefined();
    expect(notices.replace(/\s+/g, " ")).toContain(terms!.trim().replace(/\s+/g, " "));
  }
});

describe("release verification", () => {
  let root: string;
  function write(file: string, content: string | Buffer) {
    mkdirSync(dirname(join(root, file)), { recursive: true });
    writeFileSync(join(root, file), content);
  }

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "miopa-release-"));
    mkdirSync(join(root, output));
    write("package-lock.json", readFileSync("package-lock.json"));
    write("src/index.ts", "export {}");
    write("src/cli.ts", "export {}");
    for (const file of files) {
      write(file, file.startsWith("dist/") || file.endsWith(".md") ? "fixture" : readFileSync(file));
    }
    write("dist/cli.js", "#!/usr/bin/env node\n");
  });

  afterEach(() => rmSync(root, { recursive: true, force: true }));

  async function pack(entries = files, name = archive) {
    const file = join(root, output, name);
    await create({ file, cwd: root, prefix: "package", gzip: true }, entries);
    await runGenerateMetadata([file], root);
  }

  function verify(...args: string[]) {
    const result = spawnSync(process.execPath, [script, output, ...args], { cwd: root, encoding: "utf8" });
    if (result.error) throw result.error;
    return { status: result.status, stdout: result.stdout, stderr: result.stderr };
  }

  it("accepts the matching archive and generated metadata", async () => {
    await pack();
    expect(verify()).toEqual({ status: 0, stdout: expect.stringContaining(archive), stderr: "" });
  });

  it("still requires an exact byte match for the production manifest", async () => {
    await pack();
    write("package.json", JSON.stringify(pkg));
    expect(verify()).toMatchObject({ status: 1, stderr: expect.stringContaining("Packed package.json differs") });
  });

  describe("development archive", () => {
    const runId = "12345678901";
    const version = `${pkg.version}-dev.${runId}`;
    const name = `miopa-${version}.tgz`;

    async function packDevelopment(changes = {}) {
      write("package.json", JSON.stringify({ ...pkg, version, ...changes }));
      await pack(files, name);
      write("package.json", readFileSync("package.json"));
    }

    it("accepts the unscoped package with only a development version for its run", async () => {
      await packDevelopment();
      expect(verify("--development", runId)).toEqual({ status: 0, stdout: expect.stringContaining(name), stderr: "" });
      expect(verify("--development", "42").status).toBe(1);
      expect(verify().status).toBe(1);
    });

    it.each([
      { name: "@other/miopa" }, { name: "other" }, { version: `${pkg.version}-dev.42` },
      { dependencies: {} }, { scripts: {} }, { publishConfig: { registry: "https://example.org/" } }
    ])("rejects a manifest override %j despite matching metadata", async changes => {
      await packDevelopment(changes);
      expect(verify("--development", runId)).toMatchObject({
        status: 1, stderr: expect.stringContaining("Packed package.json differs")
      });
    });

    it("checks metadata against the development version and compares other files byte for byte", async () => {
      await packDevelopment();
      const sidecar = join(output, name + ".metadata.json");
      const json = JSON.parse(readFileSync(join(root, sidecar), "utf8"));
      write(sidecar, JSON.stringify({ ...json, manifest: pkg }));
      expect(verify("--development", runId)).toMatchObject({ status: 1, stderr: expect.stringContaining("metadata does not match") });
      write(sidecar, JSON.stringify(json));
      write("dist/index.js", "different");
      expect(verify("--development", runId)).toMatchObject({ status: 1, stderr: expect.stringContaining("Packed dist/index.js differs") });
    });

    it("requires a stable project version even with a matching lockfile", () => {
      const unstable = pkg.version + "-rc.1";
      const lock = JSON.parse(readFileSync("package-lock.json", "utf8"));
      lock.version = unstable;
      lock.packages[""].version = unstable;
      write("package.json", JSON.stringify({ ...pkg, version: unstable }));
      write("package-lock.json", JSON.stringify(lock));
      expect(verify("--development", runId)).toMatchObject({ status: 1, stderr: expect.stringContaining("stable") });
    });

    it.each([
      ["--development"], ["--dev", runId], ["--development", "0"], ["--development", "01"],
      ["--development", "1.2"], ["--development", runId, "extra"]
    ])("rejects invalid arguments %s %s", (...args) => {
      expect(verify(...args)).toMatchObject({ status: 1, stderr: expect.stringContaining("Usage:") });
    });
  });

  it("checks the lockfile root separately from its top-level version", () => {
    const lock = JSON.parse(readFileSync("package-lock.json", "utf8"));
    lock.packages[""].version = "stale";
    write("package-lock.json", JSON.stringify(lock));
    expect(verify()).toMatchObject({ status: 1, stderr: expect.stringContaining("lockfile root version") });
    expect(verify("--development", "42")).toMatchObject({ status: 1, stderr: expect.stringContaining("lockfile root version") });
  });

  it("rejects an unrelated repository even for a matching package name", () => {
    write("package.json", JSON.stringify({ ...pkg, repository: { url: "git+https://example.org/other.git" } }));
    expect(verify()).toMatchObject({ status: 1, stderr: expect.stringContaining("repository URL") });
  });

  it.each([
    { publishConfig: { registry: "https://example.org/" } },
    { private: true }
  ])("rejects unsafe publication settings %j", settings => {
    write("package.json", JSON.stringify({ ...pkg, ...settings }));
    expect(verify()).toMatchObject({ status: 1, stderr: expect.stringContaining(Object.keys(settings)[0]) });
  });

  it.each(["LICENSE", "OSV.md", "POLICY.md", "docs/cli.md", "docs/cli.ja.md", "THIRD-PARTY-NOTICES.md", "dist/cli.js", "miopa.allowlist.schema.json"])("requires %s", async file => {
    await pack(files.filter(entry => entry !== file));
    expect(verify()).toMatchObject({ status: 1, stderr: expect.stringContaining("Missing packed files: " + file) });
  });

  it.each(["docs/unreviewed.md", "dist/stale.js", ".npmrc", "node_modules/extra/index.js", "src/cli.ts", "README.md"])(
    "rejects unexpected or duplicate entry %s even with fresh metadata", async file => {
      write(file, "fixture");
      await pack([...files, file]);
      expect(verify()).toMatchObject({ status: 1, stderr: expect.stringContaining("Unexpected, duplicate") });
    });

  it.each(["LICENSE", "package.json", "docs/shared-policy.ja.md", "dist/index.js"])("checks packed %s against the checkout", async file => {
    const original = readFileSync(join(root, file));
    write(file, file === "package.json" ? JSON.stringify({ ...pkg, description: "other" }) : "different");
    await pack();
    write(file, original);
    expect(verify()).toMatchObject({ status: 1, stderr: expect.stringContaining(`Packed ${file} differs`) });
  });

  it.each(["name", "size", "sha256", "integrity", "manifest", "schemaVersion"])(
    "rejects incorrect metadata %s", async key => {
      await pack();
      const json = JSON.parse(readFileSync(join(root, metadata), "utf8"));
      if (key === "manifest") json.manifest.dependencies = {};
      else if (key === "schemaVersion") json.schemaVersion = 2;
      else if (key === "size") json.archive.size++;
      else if (key === "integrity") json.archive.integrity = "sha512-" + hash("sha512", "other", "base64");
      else if (key === "sha256") json.archive.sha256 = "sha256:" + hash("sha256", "other");
      else json.archive.name = "other.tgz";
      write(metadata, JSON.stringify(json));
      expect(verify()).toMatchObject({ status: 1, stderr: expect.stringContaining("metadata does not match") });
    });

  it("rejects leftover files in the upload directory", async () => {
    await pack();
    write(join(output, "stale.tgz"), "stale");
    expect(verify()).toMatchObject({ status: 1, stderr: expect.stringContaining("Expected only the archive") });
  });
});
