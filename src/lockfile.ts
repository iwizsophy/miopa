import { readFile } from "node:fs/promises";
import path from "node:path";
import { isPinIntegrity } from "./allowlist";
import { parseInspectionLock, type LockedPackage } from "./inspection-lock";

export { derivePackageNameFromPackagePath, extractPackageNameFromPnpmPackageKey } from "./lockfile-names";

function pinDigest(key: string, integrity: string, seen: Map<string, string>): string | undefined {
  const digests = new Map<string, string>();
  for (const item of integrity.trim().split(/\s+/)) {
    const token = item.split("?", 1)[0];
    const algorithm = token.split("-", 1)[0];
    if (algorithm === "sha1") {
      // Check legacy SHA-1 for conflicts, but never promote it to a pin.
      const digest = Buffer.from(token.slice(5), "base64");
      if (digest.length !== 20 || "sha1-" + digest.toString("base64") !== token) {
        throw new Error("Invalid lockfile integrity for " + key);
      }
    } else if (!isPinIntegrity(token)) throw new Error("Invalid lockfile integrity for " + key);
    // Copies may agree on the strongest digest but contradict another claim.
    const identity = algorithm + ":" + key;
    if (seen.has(identity) && seen.get(identity) !== token) {
      throw new Error("Conflicting lockfile integrity values for " + key);
    }
    seen.set(identity, token);
    digests.set(algorithm, token);
  }
  return digests.get("sha512") ?? digests.get("sha384") ?? digests.get("sha256");
}

function collect(rows: LockedPackage[], integrities?: Map<string, string>): Map<string, Set<string>> {
  const observed = new Map<string, Set<string>>();
  const seen = new Map<string, string>();
  for (const { name, version, kind, integrity } of rows) {
    if (kind !== "registry" || !version) continue;
    const versions = observed.get(name) ?? new Set<string>();
    versions.add(version);
    observed.set(name, versions);
    if (!integrities || !integrity) continue;
    const key = name + "@" + version;
    const digest = pinDigest(key, integrity, seen);
    if (!digest) continue;
    if (integrities.has(key) && integrities.get(key) !== digest) {
      throw new Error("Conflicting lockfile integrity values for " + key);
    }
    integrities.set(key, digest);
  }
  return observed;
}

async function readVersions(file: string, format: string, integrities?: Map<string, string>) {
  const content = (await readFile(file, "utf8")).replace(/^\uFEFF/, "");
  return collect(parseInspectionLock(format, content, "generation"), integrities);
}

export async function collectVersionsFromNpmLockfile(lockfilePath: string): Promise<Map<string, Set<string>>> {
  return readVersions(lockfilePath, "package-lock.json");
}

export async function collectVersionsFromPnpmLockfile(lockfilePath: string): Promise<Map<string, Set<string>>> {
  return readVersions(lockfilePath, "pnpm-lock.yaml");
}

function formatFor(lockfilePath: string) {
  const fileName = path.basename(lockfilePath).toLowerCase();
  if (!/\.(?:json|ya?ml)$/.test(fileName)) {
    throw new Error("Unsupported lockfile format: " + fileName);
  }
  return fileName;
}

export async function collectVersionsFromLockfile(lockfilePath: string): Promise<Map<string, Set<string>>> {
  return readVersions(lockfilePath, formatFor(lockfilePath));
}

export async function collectPinCandidates(lockfilePath: string) {
  const integrities = new Map<string, string>();
  const versions = await readVersions(lockfilePath, formatFor(lockfilePath), integrities);
  return { versions, integrities };
}
