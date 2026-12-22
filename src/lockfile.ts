import { readFile } from "node:fs/promises";
import path from "node:path";

import semver from "semver";
import { parse as parseYaml } from "yaml";

import { canonicalizePackageName } from "./package-name";

type JsonObject = Record<string, unknown>;
type PnpmDependencyReference = {
  version?: string;
};

const SKIPPED_RESOLVER_PREFIXES = ["file:", "link:", "workspace:", "git:", "git+"];

function addObservedVersion(
  observedVersions: Map<string, Set<string>>,
  packageName: string,
  version: string
): void {
  const normalizedPackageName = canonicalizePackageName(packageName);
  const versions = observedVersions.get(normalizedPackageName) ?? new Set<string>();
  versions.add(version);
  observedVersions.set(normalizedPackageName, versions);
}

function shouldSkipLockfileEntry(entry: JsonObject): boolean {
  if (entry.link === true) {
    return true;
  }

  const resolved = entry.resolved;
  if (typeof resolved !== "string") {
    return false;
  }

  const normalizedResolved = resolved.toLowerCase();
  return SKIPPED_RESOLVER_PREFIXES.some((prefix) => normalizedResolved.startsWith(prefix));
}

function collectVersionFromEntry(
  observedVersions: Map<string, Set<string>>,
  packageName: string | undefined,
  entry: JsonObject
): void {
  if (!packageName || shouldSkipLockfileEntry(entry)) {
    return;
  }

  const version = entry.version;
  if (typeof version !== "string" || !semver.valid(version)) {
    return;
  }

  addObservedVersion(observedVersions, packageName, version);
}

export function derivePackageNameFromPackagePath(packagePath: string): string | undefined {
  if (!packagePath.includes("node_modules/")) {
    return undefined;
  }

  const pathSegments = packagePath.split("node_modules/").filter(Boolean);
  const packageName = pathSegments[pathSegments.length - 1];
  return packageName?.trim() || undefined;
}

function collectFromPackagesField(
  observedVersions: Map<string, Set<string>>,
  packages: JsonObject
): void {
  for (const [packagePath, rawEntry] of Object.entries(packages)) {
    if (packagePath === "") {
      continue;
    }

    if (!rawEntry || typeof rawEntry !== "object") {
      continue;
    }

    const entry = rawEntry as JsonObject;
    const packageName =
      typeof entry.name === "string" && entry.name.trim().length > 0
        ? entry.name
        : derivePackageNameFromPackagePath(packagePath);

    collectVersionFromEntry(observedVersions, packageName, entry);
  }
}

function collectFromDependencyTree(
  observedVersions: Map<string, Set<string>>,
  dependencies: JsonObject
): void {
  for (const [packageName, rawEntry] of Object.entries(dependencies)) {
    if (!rawEntry || typeof rawEntry !== "object") {
      continue;
    }

    const entry = rawEntry as JsonObject;
    collectVersionFromEntry(observedVersions, packageName, entry);

    const nestedDependencies = entry.dependencies;
    if (nestedDependencies && typeof nestedDependencies === "object") {
      collectFromDependencyTree(observedVersions, nestedDependencies as JsonObject);
    }
  }
}

function stripTrailingPeerSuffix(reference: string): string {
  let nextReference = reference.trim();
  while (true) {
    const match = nextReference.match(/\([^()]+\)$/);
    if (!match) {
      return nextReference;
    }

    nextReference = nextReference.slice(0, match.index).trimEnd();
  }
}

function extractVersionFromPnpmReference(reference: string): string | undefined {
  const normalizedReference = stripTrailingPeerSuffix(reference);
  const loweredReference = normalizedReference.toLowerCase();
  if (SKIPPED_RESOLVER_PREFIXES.some((prefix) => loweredReference.startsWith(prefix))) {
    return undefined;
  }

  if (semver.valid(normalizedReference)) {
    return normalizedReference;
  }

  const slashStyleReference = normalizedReference.replace(/^\//, "");
  const slashSegments = slashStyleReference.split("/");
  if (slashSegments[0]?.startsWith("@")) {
    const scopedVersion = slashSegments[2];
    if (scopedVersion && semver.valid(scopedVersion)) {
      return scopedVersion;
    }
  } else {
    const unscopedVersion = slashSegments[1];
    if (unscopedVersion && semver.valid(unscopedVersion)) {
      return unscopedVersion;
    }
  }

  const versionSeparator = normalizedReference.lastIndexOf("@");
  if (versionSeparator > 0) {
    const version = normalizedReference.slice(versionSeparator + 1);
    if (semver.valid(version)) {
      return version;
    }
  }

  return undefined;
}

export function extractPackageNameFromPnpmPackageKey(reference: string): string | undefined {
  const normalizedReference = stripTrailingPeerSuffix(reference).replace(/^\//, "");
  const slashSegments = normalizedReference.split("/");
  if (slashSegments[0]?.startsWith("@")) {
    const scopedVersion = slashSegments[2];
    if (scopedVersion && semver.valid(scopedVersion)) {
      return `${slashSegments[0]}/${slashSegments[1]}`;
    }
  } else {
    const unscopedVersion = slashSegments[1];
    if (unscopedVersion && semver.valid(unscopedVersion)) {
      return slashSegments[0];
    }
  }

  const versionSeparator = normalizedReference.lastIndexOf("@");
  if (versionSeparator > 0) {
    const version = normalizedReference.slice(versionSeparator + 1);
    if (semver.valid(version)) {
      return normalizedReference.slice(0, versionSeparator);
    }
  }

  return undefined;
}

function collectFromPnpmImporters(
  observedVersions: Map<string, Set<string>>,
  importers: JsonObject
): void {
  for (const importer of Object.values(importers)) {
    if (!importer || typeof importer !== "object") {
      continue;
    }

    const importerRecord = importer as JsonObject;
    for (const dependencyGroupName of ["dependencies", "devDependencies", "optionalDependencies"]) {
      const dependencyGroup = importerRecord[dependencyGroupName];
      if (!dependencyGroup || typeof dependencyGroup !== "object") {
        continue;
      }

      for (const [packageName, rawReference] of Object.entries(dependencyGroup as JsonObject)) {
        const reference =
          typeof rawReference === "string"
            ? rawReference
            : typeof (rawReference as PnpmDependencyReference).version === "string"
              ? (rawReference as PnpmDependencyReference).version
              : undefined;
        if (!reference) {
          continue;
        }

        const version = extractVersionFromPnpmReference(reference);
        if (version) {
          addObservedVersion(observedVersions, packageName, version);
        }
      }
    }
  }
}

function collectFromPnpmPackages(
  observedVersions: Map<string, Set<string>>,
  packages: JsonObject
): void {
  for (const [packageKey, rawEntry] of Object.entries(packages)) {
    if (!rawEntry || typeof rawEntry !== "object") {
      continue;
    }

    const entry = rawEntry as JsonObject;
    if (shouldSkipLockfileEntry(entry)) {
      continue;
    }

    const packageName =
      typeof entry.name === "string" && entry.name.trim().length > 0
        ? entry.name
        : extractPackageNameFromPnpmPackageKey(packageKey);
    const version =
      typeof entry.version === "string" && semver.valid(entry.version)
        ? entry.version
        : extractVersionFromPnpmReference(packageKey);
    if (packageName && version) {
      addObservedVersion(observedVersions, packageName, version);
    }
  }
}

export async function collectVersionsFromNpmLockfile(
  lockfilePath: string
): Promise<Map<string, Set<string>>> {
  const parsed = JSON.parse(await readFile(lockfilePath, "utf8")) as JsonObject;
  const observedVersions = new Map<string, Set<string>>();

  const packages = parsed.packages;
  if (packages && typeof packages === "object") {
    collectFromPackagesField(observedVersions, packages as JsonObject);
  }

  const dependencies = parsed.dependencies;
  if (dependencies && typeof dependencies === "object") {
    collectFromDependencyTree(observedVersions, dependencies as JsonObject);
  }

  return observedVersions;
}

export async function collectVersionsFromPnpmLockfile(
  lockfilePath: string
): Promise<Map<string, Set<string>>> {
  const parsed = parseYaml(await readFile(lockfilePath, "utf8")) as JsonObject;
  const observedVersions = new Map<string, Set<string>>();

  const importers = parsed.importers;
  if (importers && typeof importers === "object") {
    collectFromPnpmImporters(observedVersions, importers as JsonObject);
  }

  const packages = parsed.packages;
  if (packages && typeof packages === "object") {
    collectFromPnpmPackages(observedVersions, packages as JsonObject);
  }

  return observedVersions;
}

export async function collectVersionsFromLockfile(
  lockfilePath: string
): Promise<Map<string, Set<string>>> {
  const fileName = path.basename(lockfilePath).toLowerCase();
  if (fileName === "pnpm-lock.yaml" || fileName.endsWith(".yaml") || fileName.endsWith(".yml")) {
    return collectVersionsFromPnpmLockfile(lockfilePath);
  }

  if (fileName === "package-lock.json" || fileName === "npm-shrinkwrap.json" || fileName.endsWith(".json")) {
    return collectVersionsFromNpmLockfile(lockfilePath);
  }

  throw new Error(`Unsupported lockfile format: ${fileName}`);
}
