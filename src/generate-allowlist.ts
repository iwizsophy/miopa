import { open, readFile, rename, unlink, writeFile } from "node:fs/promises";
import path from "node:path";

import { buildGeneratedAllowlist, parseAllowlist } from "./allowlist";
import { allowlistPlan, digest, reviewContext, ReviewError, type ReviewContext } from "./allowlist-plan";
import { readReviewFile } from "./diff-git";
import { parseInspectionLock } from "./inspection-lock";
import { collectProjects } from "./allowlist-projects";
import { pinCandidates } from "./lockfile";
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

const serialize = (list: Allowlist) => JSON.stringify(list, null, 2) + "\n";

async function prepare(options: GenerateAllowlistCommandOptions, context?: ReviewContext) {
  const stamps: string[] = [];
  async function read(file: string, maxBytes?: number) {
    let value: string | undefined;
    if (context) value = await readReviewFile(file, { preserveBOM: true, maxBytes });
    else {
      try { value = await readFile(file, "utf8"); }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT" || file !== options.outPath) throw error; }
    }
    if (context) stamps.push(JSON.stringify([file, value === undefined ? null : digest(value)]));
    return value;
  }
  async function required(file: string, limit?: number) {
    if (path.relative(file, options.outPath) === "") throw new ReviewError("INPUT_CONFLICT", "Use a separate output file.");
    const value = await read(file, limit);
    if (value === undefined) throw new ReviewError("INPUT_MISSING", "A required input file is missing.");
    return value;
  }
  const { lockfilePath, logsPath, projectsPath, outPath } = options;
  const pins = pinCandidates();
  const use = projectsPath && context ? await collectProjects(projectsPath, required, context.routing, pins) : undefined;
  if (lockfilePath) {
    if (!/\.(?:json|ya?ml)$/i.test(lockfilePath)) throw new Error("Unsupported lockfile format.");
    pins.add(parseInspectionLock(lockfilePath, (await required(lockfilePath)).replace(/^\uFEFF/, ""), "generation"));
  }
  const observed = logsPath
    ? mergeObservedVersions(collectObservedVersions((await required(logsPath)).split(/\r?\n/)), pins.versions)
    : pins.versions;
  const original = await read(outPath);
  const before = original === undefined ? undefined : await parseAllowlist(original);
  const next = buildGeneratedAllowlist(observed, before, pins.integrities);
  return { stamps, before, next, use };
}

async function preview(options: GenerateAllowlistCommandOptions) {
  const context = await reviewContext(options);
  const { configPath, logFilePath } = context.options;
  const policy = options.policyFile && path.resolve(options.cwd, options.policyFile);
  if (path.basename(options.outPath).toLowerCase() === ".npmrc" ||
      [configPath, logFilePath, policy].some(file => file && !path.relative(file, options.outPath))) {
    throw new ReviewError("INPUT_CONFLICT", "Use an output file separate from the server settings, policy and log.");
  }
  const { stamps, before, next, use } = await prepare(options, context);
  const report = allowlistPlan(before, next, context, use);
  const planId = digest(JSON.stringify([stamps, context.contextId, next, report]));
  return { next, report: { ...report, planId } };
}

function stale() {
  return new ReviewError("PLAN_CHANGED", "Inputs or policy changed. Run --plan again and review the new plan ID.", 1);
}

// The exclusive sibling serializes reviewed writers. A failed write or a
// different second snapshot leaves the target intact. Never remove another
// process's pending file.
async function applyReviewed(options: GenerateAllowlistCommandOptions, next: Allowlist) {
  const pending = options.outPath + ".miopa-pending";
  const handle = await open(pending, "wx", 0o600).catch(error => {
    if (error.code !== "EEXIST") throw error;
    throw new ReviewError("PENDING_WRITE",
      "The .miopa-pending file exists. Check for another writer before removing a file left by an interrupted update.");
  });
  let replaced = false;
  try {
    try {
      await handle.writeFile(serialize(next));
      await handle.sync();
    } finally { await handle.close(); }
    if ((await preview(options)).report.planId !== options.apply) throw stale();
    await rename(pending, options.outPath);
    replaced = true;
  } finally {
    if (!replaced) await unlink(pending);
  }
}

export async function generateWithReport(options: GenerateAllowlistCommandOptions) {
  if (options.projectsPath !== undefined && (!options.projectsPath || (!options.plan && options.apply === undefined) ||
      options.logsPath || options.lockfilePath)) throw new Error("Review a project list separately.");
  if (options.plan || options.apply !== undefined) {
    if (options.plan && options.apply !== undefined) throw new Error("Cannot apply a preview.");
    const result = await preview(options);
    if (!options.plan) {
      if (options.apply !== result.report.planId) throw stale();
      await applyReviewed(options, result.next);
    }
    return result;
  }
  if (options.json || options.policyFile || options.config || options.serverDir) throw new Error("Choose --plan or --apply.");
  const { next } = await prepare(options);
  await writeFile(options.outPath, serialize(next), "utf8");
  return { next, report: undefined };
}

export async function generateAllowlist(options: GenerateAllowlistCommandOptions): Promise<Allowlist> {
  return (await generateWithReport(options)).next;
}
