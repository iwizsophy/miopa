import path from "node:path";
import { compatibilityReport, configFeatures, feature, releaseFeatures, type CompatibilityInput } from "./compatibility";
import { commandRequirement } from "./command-compatibility";
import { resolveInspectionBase } from "./config";
import { readReviewFile } from "./diff-git";
import { releasePolicies } from "./github-release-policy";
import { inspectionArgs, inspectionError, projectInput, projectLock } from "./inspection";
import { parseInspectionLock, validatePnpmInventory } from "./inspection-lock";
import { loadPackageSources, matchPackageSource } from "./package-sources";
import { pnpmDocuments } from "./pnpm-lock";
import { applyPolicy, parsePolicy, policyReadOptions } from "./policy-document";
import { readProjects } from "./policy-projects";
import { previewReservations, readSnapshot, workstationNames } from "./policy-store";
import type { StartCommandOptions } from "./types";

export const upgradeUsage = "miopa doctor --upgrade --from <version> [--server-dir <dir>] [--config <path>] [--policy-file <path>] [--projects <path> | --project <dir> | --lockfile <path>] [--require-command <names>]... [--json]";

function lockFeatures(file: string, content: string) {
  if (![".yaml", ".yml"].includes(path.extname(file).toLowerCase())) {
    parseInspectionLock(file, content);
    return [];
  }
  const docs = pnpmDocuments(content, file);
  const features = docs.length === 2 ? [feature("PNPM_DOCUMENTS", "boot + project")] : [];
  for (const doc of docs) {
    validatePnpmInventory(doc);
    const prefix = doc.part === "single" ? "" : doc.part + ".";
    const settings = doc.lock.settings as Record<string, unknown> | undefined;
    if (settings?.integrityTarget === "tar") features.push(feature("PNPM_TAR", prefix + "settings.integrityTarget"));
    // A revision (including zero) implies tar hashing even if the default
    // integrity target is resource. Never print package keys from a lockfile.
    const packages = doc.lock.packages as Record<string, { resolution?: { revision?: number } }> | undefined;
    if (Object.values(packages ?? {}).some(entry => entry.resolution?.revision !== undefined)) {
      features.push(feature("PNPM_TAR", prefix + "packages.*.resolution.revision"));
    }
  }
  return features;
}

async function checkLock(input: ReturnType<typeof projectInput>, project?: string): Promise<CompatibilityInput> {
  try {
    const lock = await projectLock(input, readReviewFile);
    if (!lock) throw new Error();
    return { source: "lockfile", project, features: lockFeatures(lock.file, lock.content) };
  } catch {
    return { source: "lockfile", project, features: [],
      error: "Missing, ambiguous or invalid lockfile. Specify a valid npm or pnpm lockfile." };
  }
}

function validateSources(options: StartCommandOptions) {
  const sources = loadPackageSources(options.packageSources, []);
  for (const name of releasePolicies(options.githubReleases).keys()) {
    if (matchPackageSource(sources, name) instanceof URL) throw new Error();
  }
}

// Check the supplied formats, not the result of installing dependencies.
// In particular, do not run npm, pnpm, gh or any other Miopa version.
export async function runUpgrade(args: string[], cwd: string) {
  let error = upgradeUsage;
  try {
    const values = inspectionArgs(args, {
      upgrade: { type: "boolean" }, "require-command": { type: "string", multiple: true }, from: { type: "string" }, "server-dir": { type: "string" },
      config: { type: "string" }, "policy-file": { type: "string" }, projects: { type: "string" },
      project: { type: "string" }, lockfile: { type: "string" }, json: { type: "boolean" }
    });
    if (!values.upgrade || !values.from || [values.project, values.lockfile, values.projects].filter(Boolean).length > 1) {
      throw new Error();
    }
    const inputs: CompatibilityInput[] = [];
    let base: StartCommandOptions | undefined;
    try {
      const options = await resolveInspectionBase(cwd, values);
      validateSources(options);
      // Like check --policy-file, retain both owners' name reservations.
      // Neither a preview nor a compatibility check may update this history.
      base = await workstationNames(options);
      inputs.push({ source: "config", features: configFeatures(options) });
    } catch {
      inputs.push({ source: "config", features: [], error: "Check --config, --server-dir and the local release settings." });
    }
    const file = values["policy-file"];
    if (file || base?.sharedPolicy) {
      const source = file ? "policy" : "cachedPolicy";
      try {
        const doc = file ? await parsePolicy(await readReviewFile(path.resolve(cwd, file), policyReadOptions) ?? "")
          : (await readSnapshot(base!)).document;
        if (doc.expiresAt && Date.parse(doc.expiresAt) <= Date.now()) throw new Error();
        if (base) validateSources(applyPolicy(base, file ? await previewReservations(base, doc) : doc));
        inputs.push({ source, revision: doc.revision, features: releaseFeatures(doc) });
      } catch {
        inputs.push({ source, features: [], error: file
          ? "Check the candidate policy, expiration and local source conflicts."
          : "No usable shared policy. Check the policy cache, trust settings and local sources, or specify --policy-file." });
      }
    }
    if (values.projects) {
      error = "Cannot inspect --projects. Supply a nonempty list with unique names and relative lockfile paths.";
      const list = path.resolve(cwd, values.projects);
      for (const { name, lockfile } of await readProjects(list)) {
        inputs.push(await checkLock(projectInput(path.dirname(list), { lockfile }), name));
      }
    } else if (values.project || values.lockfile) {
      inputs.push(await checkLock(projectInput(cwd, values)));
    }
    values["require-command"]?.forEach((text, i) => inputs.push(commandRequirement(text, i + 1)));
    error = "Supply an exact Miopa version for --from, for example 0.15.0.";
    return compatibilityReport(values.from, inputs, !!values.json);
  } catch {
    return inspectionError(args, error);
  }
}
