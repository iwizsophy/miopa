import { readFile, writeFile } from "node:fs/promises";

import { buildGeneratedAllowlist, loadAllowlist } from "./allowlist";
import { collectVersionsFromLockfile } from "./lockfile";
import { canonicalizePackageName } from "./package-name";
import type { Allowlist, AuditEvent, GenerateAllowlistCommandOptions } from "./types";

function collectObservedVersions(lines: string[]): Map<string, Set<string>> {
  const observed = new Map<string, Set<string>>();
  for (const line of lines) {
    if (!line.trim()) {
      continue;
    }

    const event = JSON.parse(line) as Partial<AuditEvent>;
    if (event.event !== "tarball_allowed" || event.upstream === "local" || !event.package || !event.version) {
      continue;
    }

    const packageName = canonicalizePackageName(event.package);
    const versions = observed.get(packageName) ?? new Set<string>();
    versions.add(event.version);
    observed.set(packageName, versions);
  }

  return observed;
}

function mergeObservedVersions(
  ...sources: Array<Map<string, Set<string>>>
): Map<string, Set<string>> {
  const merged = new Map<string, Set<string>>();
  for (const source of sources) {
    for (const [packageName, versions] of source) {
      const nextVersions = merged.get(packageName) ?? new Set<string>();
      for (const version of versions) {
        nextVersions.add(version);
      }
      merged.set(packageName, nextVersions);
    }
  }

  return merged;
}

export async function generateAllowlist(
  options: GenerateAllowlistCommandOptions
): Promise<Allowlist> {
  const logObservedVersions = options.logsPath
    ? collectObservedVersions((await readFile(options.logsPath, "utf8")).split(/\r?\n/))
    : new Map<string, Set<string>>();
  const lockfileObservedVersions = options.lockfilePath
    ? await collectVersionsFromLockfile(options.lockfilePath)
    : new Map<string, Set<string>>();
  const observedVersions = mergeObservedVersions(logObservedVersions, lockfileObservedVersions);

  let existingAllowlist: Allowlist | undefined;
  try {
    existingAllowlist = await loadAllowlist(options.outPath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      throw error;
    }
  }

  const nextAllowlist = buildGeneratedAllowlist(observedVersions, existingAllowlist);
  await writeFile(`${options.outPath}`, `${JSON.stringify(nextAllowlist, null, 2)}\n`, "utf8");
  return nextAllowlist;
}
