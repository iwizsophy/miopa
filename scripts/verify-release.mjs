import assert from "node:assert/strict";
import { hash } from "node:crypto";
import { once } from "node:events";
import { lstatSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import semver from "semver";
import { list } from "tar";

const schema = "miopa.allowlist.schema.json";
const example = "miopa.allowlist.example.json";
const readJson = file => JSON.parse(readFileSync(file, "utf8"));

function verifyProject() {
  const pkg = readJson("package.json");
  assert.equal(pkg.name, "miopa", "Incorrect package name");
  assert(!Object.hasOwn(pkg, "publishConfig"), "Remove publishConfig before release");
  assert(!pkg.private, "Cannot release a private package");
  assert(pkg.version && semver.valid(pkg.version) === pkg.version, "Expected a canonical package version");
  assert.equal(pkg.repository?.url, "git+https://github.com/iwizsophy/miopa.git", "Incorrect repository URL");
  assert.equal(pkg.license, "MIT");
  assert.match(readFileSync("LICENSE", "utf8"), /^MIT License\r?\n/);
  assert.deepEqual(pkg.bin, { miopa: "./dist/cli.js" });
  assert.match(readFileSync("dist/cli.js", "utf8"), /^#!\/usr\/bin\/env node\r?\n/);
  assert.equal(pkg.main, "./dist/index.js");
  assert.equal(pkg.types, "./dist/index.d.ts");
  assert.deepEqual(pkg.exports["."], { types: pkg.types, require: pkg.main, default: pkg.main });
  for (const file of [schema, example, "package.json"]) {
    assert.equal(pkg.exports["./" + file], "./" + file, `Incorrect export for ${file}`);
  }
  assert.equal(readJson(schema).$id, "./" + schema);
  assert.equal(readJson(example).$schema, "./" + schema);

  const lock = readJson("package-lock.json");
  const root = lock.packages[""];
  assert.equal(lock.name, pkg.name, "Incorrect lockfile name");
  assert.equal(lock.version, pkg.version, "Incorrect lockfile version");
  assert.deepEqual(root.bin, { miopa: "dist/cli.js" }, "Incorrect lockfile bin");
  for (const key of ["name", "version", "license", "engines", "dependencies", "devDependencies"]) {
    assert.deepEqual(root[key], pkg[key], `Incorrect lockfile root ${key}`);
  }
  return pkg;
}

async function verifyArchive(bytes, developmentManifest) {
  assert(bytes[0] === 0x1f && bytes[1] === 0x8b, "Expected a gzip-compressed npm archive");
  // Match tsc's outputs to sources so stale files in dist cannot enter a release.
  const expected = new Set([
    "package.json", "LICENSE", "README.md", "README.ja.md", "OSV.md", "POLICY.md", "CHANGELOG.md",
    "THIRD-PARTY-NOTICES.md", "CONTRIBUTING.md", "SECURITY.md", "CODE_OF_CONDUCT.md", schema, example,
    "dist/cli.js", "dist/index.js", "dist/index.d.ts"
  ]);
  // Require both languages and reject any other file that happens to be in docs/.
  for (const topic of [
    "getting-started", "configuration", "cli", "allowlist", "internal-packages", "github-releases",
    "security", "shared-policy", "verification", "cache", "troubleshooting"
  ]) {
    expected.add(`docs/${topic}.md`);
    expected.add(`docs/${topic}.ja.md`);
  }
  for (const source of readdirSync("src", { recursive: true })) {
    if (!source.endsWith(".ts") || source.endsWith(".d.ts")) continue;
    const base = "dist/" + source.slice(0, -3).replaceAll("\\", "/");
    expected.add(base + ".js");
    expected.add(base + ".d.ts");
  }

  const entries = [];
  const parser = list({ strict: true, onReadEntry(entry) {
    const chunks = [];
    entries.push({ path: entry.path, type: entry.type, chunks });
    entry.on("data", chunk => chunks.push(chunk));
  } });
  parser.on("ignoredEntry", entry => entries.push(entry));
  const ended = once(parser, "end");
  parser.end(bytes);
  await ended;
  for (const { path, type, chunks } of entries) {
    const file = path.slice("package/".length);
    assert(type === "File" && path.startsWith("package/") && expected.delete(file),
      `Unexpected, duplicate or non-regular archive entry: ${path}`);
    const packed = Buffer.concat(chunks);
    if (file === "package.json" && developmentManifest) {
      const json = new TextDecoder("utf-8", { fatal: true }).decode(packed);
      assert(isDeepStrictEqual(JSON.parse(json), developmentManifest), "Packed package.json differs from the development manifest");
    } else {
      assert(packed.equals(readFileSync(file)), `Packed ${file} differs from the checkout`);
    }
  }
  assert(!expected.size, `Missing packed files: ${[...expected].join(", ")}`);
}

async function verifyRelease(directory, runId) {
  const project = verifyProject();
  let developmentManifest;
  if (runId) {
    assert(!semver.prerelease(project.version), "Development archives require a stable project version");
    const version = `${project.version}-dev.${runId}`;
    assert(semver.valid(version) === version, "Invalid development version");
    developmentManifest = { ...project, version };
  }
  const manifest = developmentManifest ?? project;
  const name = `miopa-${manifest.version}.tgz`;
  const sidecar = name + ".metadata.json";
  assert.deepEqual(readdirSync(directory).sort(), [name, sidecar], "Expected only the archive and matching metadata");
  const archive = join(directory, name);
  const metadata = join(directory, sidecar);
  assert(lstatSync(archive).isFile() && lstatSync(metadata).isFile(), "Expected regular release files");
  assert(lstatSync(metadata).size <= 1024 * 1024, "Release metadata exceeds 1 MiB");
  const bytes = readFileSync(archive);
  await verifyArchive(bytes, developmentManifest);
  const sha256 = "sha256:" + hash("sha256", bytes);
  const integrity = "sha512-" + hash("sha512", bytes, "base64");
  const json = new TextDecoder("utf-8", { fatal: true }).decode(readFileSync(metadata));
  assert(isDeepStrictEqual(JSON.parse(json), {
    schemaVersion: 1, archive: { name, size: bytes.length, sha256, integrity }, manifest
  }), "Release metadata does not match the packed archive and manifest");
  console.log(`Verified ${name} (${sha256}) and ${sidecar}`);
}

try {
  const args = process.argv.slice(2);
  const [directory, flag, runId] = args;
  const development = args.length === 3 && flag === "--development" && /^[1-9][0-9]*$/.test(runId);
  assert(directory && !directory.startsWith("-") && (args.length === 1 || development),
    "Usage: node scripts/verify-release.mjs <directory> [--development <run-id>]");
  await verifyRelease(directory, runId);
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
