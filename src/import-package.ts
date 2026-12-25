import { realpath } from "node:fs/promises";
import path from "node:path";
import { parseArgs } from "node:util";

import { cachedOptions } from "./policy-store";
import { resolveStartCommandOptions } from "./config";
import { publishImport } from "./import-store";
import { ReleaseCache, sha256 } from "./release-cache";
import { assertNoLocalConflict, inspectArchive, loadLocalPackages, readRegularFile } from "./local-packages";
import { assertLocalAssignment, loadRegistryRouting } from "./package-sources";

export const importUsage = "miopa import <file.tgz> [--config <path>] [--local-dir <folder>]";

export async function runImport(args: string[], cwd: string) {
  const { positionals, values } = parseArgs({ args, allowPositionals: true, options: {
    config: { type: "string", multiple: true }, "local-dir": { type: "string", multiple: true }
  } });
  if (positionals.length !== 1 || !/\.tgz$/i.test(positionals[0])) throw new Error(importUsage);
  const startArgs = Object.entries(values).flatMap(([key, items]) => items.map(value => `--${key}=${value}`));
  const options = await cachedOptions(await resolveStartCommandOptions(startArgs, cwd));
  const input = path.resolve(cwd, positionals[0]);
  const file = path.join(await realpath(path.dirname(input)), path.basename(input));
  const bytes = await readRegularFile(file);
  const { manifest, integrity } = await inspectArchive(file, bytes);
  const { name, version } = manifest;
  if (options.sharedReleaseNames?.has(name)) {
    throw new Error("Cannot import a package managed by a shared GitHub release: " + name);
  }
  const registration = { name, version, integrity };
  const { npmConfig, packageSources, importDirectory, imports, releases } = await loadRegistryRouting(options);
  assertLocalAssignment(packageSources, npmConfig, name);
  const releaseRule = releases.get(name);
  if (options.localDir) {
    const loose = await loadLocalPackages(options.localDir, { directory: importDirectory });
    for (const existing of imports) assertNoLocalConflict(loose.byName, existing);
    assertNoLocalConflict(loose.byName, registration);
  }
  if (releaseRule) {
    const digest = sha256(bytes);
    const cache = await ReleaseCache.open(options);
    try {
      const created = await publishImport(importDirectory, registration, bytes,
        publish => cache.publishManual(releaseRule, version, digest, publish));
      return { name, version, created, importDirectory };
    } finally { cache.close(); }
  }
  const created = await publishImport(importDirectory, registration, bytes);
  return { name, version, created, importDirectory };
}
