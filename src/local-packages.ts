import { createHash } from "node:crypto";
import { once } from "node:events";
import { lstat, readdir, readFile, realpath } from "node:fs/promises";
import path from "node:path";
import semver from "semver";
import { list } from "tar";

import { parsePolicyJson } from "./policy-json";
import { canonicalizePackageName, isInstallablePackageName } from "./package-name";
import type { ImportedArchive, Registration } from "./import-store";

type Manifest = Record<string, unknown> & { name: string; version: string };

export type LocalArchive = {
  file: string;
  readBytes?: () => Buffer;
  integrity: string;
  manifest: Manifest;
  pathname: string;
};

export type LocalPackages = {
  directoryNames: ReadonlySet<string>;
  byName: Map<string, Map<string, LocalArchive>>;
  byPath: Map<string, LocalArchive>;
};

export const localTarballMarker = "/-/miopa-local/";

export async function readRegularFile(file: string): Promise<Buffer> {
  if (path.relative(file, await realpath(file)) || !(await lstat(file)).isFile()) {
    throw new Error(`Expected a regular file: ${file}`);
  }
  return readFile(file);
}

type Inspection = "local" | "directory" | "release" | "registry";

async function readManifest(bytes: Buffer, inspection: Inspection): Promise<Manifest> {
  if (bytes[0] !== 0x1f || bytes[1] !== 0x8b) {
    throw new Error("Expected a gzip-compressed npm archive.");
  }
  const chunks: Buffer[] = [];
  let manifestCount = 0;
  let regularManifest = false;
  const parser = list({
    strict: true,
    filter: (name) => name.replace(/^(?:\.\/)+/, "") === "package/package.json",
    onReadEntry(entry) {
      manifestCount++;
      if (manifestCount === 1 && (entry.type === "File" || entry.type === "OldFile")) {
        regularManifest = true;
        entry.on("data", (chunk: Buffer) => chunks.push(chunk));
      }
    }
  });
  const ended = once(parser, "end");
  parser.end(bytes);
  await ended;
  if (manifestCount !== 1 || !regularManifest) {
    throw new Error("Expected exactly one regular package/package.json.");
  }
  const json = new TextDecoder("utf-8", { fatal: inspection !== "local" }).decode(Buffer.concat(chunks));
  const manifest = (inspection === "local" ? JSON.parse(json) : parsePolicyJson(json)) as Manifest;
  const name = manifest?.name;
  if (!isInstallablePackageName(name)) {
    throw new Error("Invalid npm package name in package/package.json.");
  }
  const version = typeof manifest.version === "string" ? semver.clean(manifest.version) : null;
  if (!version) {
    throw new Error("Invalid npm package version in package/package.json.");
  }
  // Local and GitHub indexes use normalized SemVer. A registry lock and
  // its exact policy pin also identify the build suffix discarded by clean().
  const exactVersion = inspection === "registry" ? manifest.version : version;
  return { ...manifest, name: canonicalizePackageName(name), version: exactVersion };
}

async function* archiveFiles(directory: string, storeDirectory?: string): AsyncGenerator<string> {
  if (storeDirectory) {
    const relative = path.relative(storeDirectory, directory);
    if (!path.isAbsolute(relative) && relative.split(path.sep)[0] !== "..") return;
  }
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const file = path.join(directory, entry.name);
    if (entry.isDirectory()) {
      yield* archiveFiles(file, storeDirectory);
    } else if (entry.isFile() && entry.name.toLowerCase().endsWith(".tgz")) {
      yield file;
    }
  }
}

export async function inspectArchive(file: string, bytes: Buffer, inspection: Inspection = "local"): Promise<LocalArchive> {
  const manifest = await readManifest(bytes, inspection);
  return describeArchive(file, manifest, createHash("sha512").update(bytes).digest());
}

export function describeArchive(file: string, manifest: Manifest, digest: Buffer): LocalArchive {
  return { file, manifest, integrity: `sha512-${digest.toString("base64")}`,
    pathname: `/${manifest.name}${localTarballMarker}${digest.toString("base64url")}.tgz` };
}

export function assertNoLocalConflict(byName: LocalPackages["byName"], { name, version, integrity }: Registration): void {
  const previous = byName.get(name)?.get(version);
  if (previous && previous.integrity !== integrity) {
    throw new Error(`Conflicting bytes for ${name}@${version} in ${previous.file}`);
  }
}

export function indexLocalArchive(packages: LocalPackages, archive: LocalArchive): void {
  const { name, version } = archive.manifest;
  assertNoLocalConflict(packages.byName, { name, version, integrity: archive.integrity });
  const versions = packages.byName.get(name) ?? new Map<string, LocalArchive>();
  versions.set(version, archive);
  packages.byName.set(name, versions);
  packages.byPath.set(archive.pathname, archive);
}

export async function loadLocalPackages(directory?: string, store?: { directory: string; archives?: readonly ImportedArchive[] }): Promise<LocalPackages> {
  const byName: LocalPackages["byName"] = new Map();
  const byPath: LocalPackages["byPath"] = new Map();
  const directoryNames = new Set<string>();
  const packages = { byName, byPath, directoryNames };
  async function index(file: string, expected?: ImportedArchive) {
    try {
      // Loose archives define a durable routing decision. Reject ambiguous
      // manifests before trusting any name from the directory snapshot.
      const archive = await inspectArchive(file, await readRegularFile(file), expected ? "local" : "directory");
      const { name, version } = archive.manifest;
      if (expected && (expected.name !== name || expected.version !== version || expected.integrity !== archive.integrity)) {
        throw new Error(`Archive does not match the registration for ${expected.name}@${expected.version}.`);
      }
      indexLocalArchive(packages, archive);
      if (!expected) directoryNames.add(name);
    } catch (error) {
      throw new Error(`Cannot index ${file}: ${error instanceof Error ? error.message : error}`, { cause: error });
    }
  }
  if (directory !== undefined) {
    // Exclude even a store being created by the first concurrent import.
    const excluded = store && path.join(await realpath(path.dirname(store.directory)), path.basename(store.directory));
    for await (const file of archiveFiles(await realpath(directory), excluded)) await index(file);
  }
  for (const entry of store?.archives ?? []) await index(entry.file, entry);
  return packages;
}
