import path from "node:path";
import semver from "semver";
import { GitHubCheck } from "./check-github";
import { clientRegistry, httpUrl, lockedUrl, registryUrl } from "./client-routing";
import { resolveInspectionBase, resolveInspectionOptions } from "./config";
import { readReviewFile } from "./diff-git";
import { applyPolicy, parsePolicy, policyReadOptions, type PolicyDocument } from "./policy-document";
import { previewReservations, workstationNames } from "./policy-store";
import { inspectClient } from "./doctor-client";
import { parseDependencySpec } from "./doctor-inputs";
import { inspectionArgs, inspectionError, inspectionOptions, projectInput, readProjectLock } from "./inspection";
import { parseInspectionLock, type LockedPackage } from "./inspection-lock";
import { type LocalPackages, localTarballMarker, readRegularFile } from "./local-packages";
import { matchesLockIntegrity } from "./lock-integrity";
import { resolveRegistryForPackage } from "./npmrc";
import { extractTarballPackageName } from "./package-name";
import {
  hasInvalidArchiveMarker, isWithinRegistry, loadRegistryRouting, matchPackageSource,
  registryTarballMarker, registryTarballPath, standardTarballPath, standardTarballVersion
} from "./package-sources";
import { openRegistryCheck } from "./registry-check";
import { localArchiveHash, releasePath } from "./release-archive";

export const checkUsage = "miopa check [--lockfile <path>] [--project <dir>] [--server-dir <dir>] [--config <path>] [--manager npm|pnpm] [--gate-url <url>] [--registry <url>] [--policy-file <path> [--check-npm]] [--check-github] [--verify-archives] [--offline] [--json]";

type Decision = {
  status: "PASS" | "WARN" | "REMOTE" | "SKIP" | "BLOCK" | "MISSING" | "BYPASS" | "ERROR";
  source: "registry" | "assigned" | "github" | "local" | "external" | "workspace" | "unknown";
  reason: string;
  checks?: Record<string, string>;
};

type Context = {
  client: Awaited<ReturnType<typeof inspectClient>>;
  routing: Awaited<ReturnType<typeof loadRegistryRouting>>;
  local: LocalPackages;
  policy: Awaited<ReturnType<typeof openRegistryCheck>>;
  github: GitHubCheck;
  gates: URL[];
  verifyArchives: boolean;
};

const bypass = (reason: string): Decision => ({ status: "BYPASS", source: "external", reason });
const wrongPath: Decision = { status: "BLOCK", source: "unknown", reason: "Archive path conflicts with the locked package, version or source." };

async function inspectPackage(row: LockedPackage, context: Context): Promise<Decision> {
  const { name, version, alias, resolved, integrity } = row;
  if (row.kind === "local") return { status: "SKIP", source: "workspace", reason: "Workspace link or bundled dependency." };
  if (row.kind === "external") return bypass("Direct dependency outside registry resolution.");
  if (!version) throw new Error();

  const { client, gates, routing, local, policy, github } = context;
  const source = matchPackageSource(routing.packageSources, name);
  const aliasSource = alias && matchPackageSource(routing.packageSources, alias);
  if (aliasSource && String(aliasSource) !== String(source)) return bypass("Alias conflicts with its source assignment.");

  let selected = clientRegistry(client.registries, row.clientName ?? name);
  if (row.routeSpec) {
    const { parsed, prefix } = parseDependencySpec({ name: alias ?? name, from: "lockfile", spec: row.routeSpec },
      client.manager, client.settings, client.registries);
    if (!parsed?.registry || (parsed.type === "alias" && parsed.subSpec.name?.toLowerCase() !== name)) {
      return bypass("Cannot establish a registry route for the pnpm dependency.");
    }
    if (prefix) selected = registryUrl(prefix);
  }
  const lockedRegistry = row.registry && registryUrl(row.registry).href;
  if (lockedRegistry && !gates.some(gate => gate.href === lockedRegistry)) {
    return bypass("Locked registry bypasses Miopa.");
  }
  if (!gates.some(gate => gate.href === selected.href)) return bypass("Client registry bypasses Miopa.");
  let suffix: string | undefined;
  if (resolved) {
    // Full URL replacements vary by npm version. Do not claim a verified
    // route when one client might rewrite an in-gate archive to another host.
    const replacement = client.manager === "npm" && httpUrl(client.registries.replaceRegistryHost);
    if (replacement && httpUrl(resolved)?.hostname === replacement.hostname) {
      const prefix = replacement.pathname.replace(/\/$/, "");
      const location = new URL(resolved);
      if (location.pathname === prefix || location.pathname.startsWith(prefix + "/")) {
        return { status: "ERROR", source: "unknown", reason: "URL-prefix replacement depends on the installed npm version." };
      }
    }
    const url = lockedUrl(resolved, selected, client.registries, client.manager);
    const gate = url && gates.find(base => isWithinRegistry(base, url));
    if (!gate || !url) return bypass("Locked archive bypasses Miopa.");
    const pathname = "/" + url.pathname.slice(gate.pathname.length);
    suffix = pathname.slice(pathname.indexOf("/-/"));
    if (extractTarballPackageName(pathname) !== name || hasInvalidArchiveMarker(pathname, suffix)) return wrongPath;
  }

  // A locked standard registry URL still goes upstream even when localDir has an unassigned copy.
  const archive = local.byName.get(name)?.get(version);
  const localPath = suffix?.startsWith(localTarballMarker);
  if (source === "local" || (!source && (localPath || (!suffix && archive)))) {
    const rule = routing.releases.get(name);
    if (rule && !archive) {
      const route = suffix && releasePath(rule, suffix);
      const hash = (suffix && localArchiveHash(suffix)) || undefined;
      if (suffix && !hash && !route) return wrongPath;
      if (route && route.version && route.version !== version) return wrongPath;
      return { source: "github", ...await github.inspect(rule, version, integrity, route ? route.hash : hash) };
    }
    if (!archive) return { status: "MISSING", source: "local", reason: "No local archive for this version." };
    if (suffix && archive.pathname !== "/" + name + suffix) {
      const route = rule && releasePath(rule, suffix);
      if (route?.version !== version || (route.hash && !archive.pathname.endsWith("/" + route.hash + ".tgz"))) return wrongPath;
    }
    const bytes = await readRegularFile(archive.file);
    if (!matchesLockIntegrity(bytes, archive.integrity) || (integrity && !matchesLockIntegrity(bytes, integrity))) {
      return { status: "BLOCK", source: "local", reason: "Local archive integrity mismatch." };
    }
    if (rule) {
      const conflict = await github.inspectLocalHistory(rule, version, bytes);
      if (conflict) return { source: "local", ...conflict };
    }
    return { status: "PASS", source: "local", reason: "Local archive verified." };
  }

  if (suffix) {
    const assigned = suffix.startsWith(registryTarballMarker);
    const archivePath = "/" + name + suffix;
    if (assigned) {
      if (!(source instanceof URL) || archivePath !== registryTarballPath(name, version)) return wrongPath;
    } else if (archivePath !== standardTarballPath(name, version)) {
      // Only a live comparison with the actual registry metadata can
      // establish ownership of an unversioned custom filename.
      if (!context.verifyArchives || source || localPath || semver.valid(standardTarballVersion(name, archivePath))) {
        return wrongPath;
      }
    }
  }
  const registry = source instanceof URL ? source : resolveRegistryForPackage(routing.npmConfig, name);
  return { source: source ? "assigned" : "registry", ...await policy.evaluate(name, version, registry, {
    integrity, assigned: source instanceof URL, pathname: suffix && "/" + name + suffix
  }) };
}

async function batch(entries: LockedPackage[], context: Context) {
  // Keep different routes and digests for the same name/version. Never print raw input fields.
  const unique = new Map<string, LockedPackage>();
  for (const row of entries) {
    const key = JSON.stringify([row.name, row.version, row.alias, row.kind, row.resolved,
      row.registry, row.routeSpec, row.clientName, row.integrity]);
    unique.set(key, row);
  }
  const rows = [...unique.entries()].sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0).map(([, row]) => row);
  const results: (Decision & Pick<LockedPackage, "name" | "alias" | "version">)[] = [];
  let next = 0;
  async function worker() {
    while (next < rows.length) {
      const index = next++;
      const row = rows[index];
      const identity = { name: row.name, version: row.version, alias: row.alias };
      try {
        results[index] = { ...identity, ...await inspectPackage(row, context) };
      } catch {
        results[index] = { ...identity, status: "ERROR", source: "unknown", reason: "Could not verify package source or policy." };
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(context.verifyArchives ? 2 : 6, rows.length) }, worker));
  return results;
}

export async function runCheck(args: string[], cwd: string) {
  let error = checkUsage;
  try {
    const values = inspectionArgs(args, {
      ...inspectionOptions, "gate-url": { type: "string" }, registry: { type: "string" },
      "policy-file": { type: "string" }, "check-npm": { type: "boolean" },
      "check-github": { type: "boolean" }, "verify-archives": { type: "boolean" }, offline: { type: "boolean" }
    });
    const verifyArchives = !!values["verify-archives"];
    if (verifyArchives && (values.offline || values["policy-file"])) throw new Error();
    if (values.offline && (values["check-github"] || values["check-npm"])) throw new Error();
    if (values["check-npm"] && !values["policy-file"]) throw new Error();
    const input = projectInput(cwd, values);
    let candidate: PolicyDocument | undefined;
    if (values["policy-file"]) {
      error = "Cannot read --policy-file. Check the path, UTF-8 encoding and 1 MiB limit.";
      const text = await readReviewFile(path.resolve(cwd, values["policy-file"]), policyReadOptions);
      if (text === undefined) throw new Error();
      error = "Invalid candidate shared policy. Run miopa policy validate --file <path>.";
      candidate = await parsePolicy(text);
      if (candidate.expiresAt && Date.parse(candidate.expiresAt) <= Date.now()) {
        return inspectionError(args, "Candidate shared policy has expired.");
      }
    }
    error = "Could not inspect the project or installed package manager. Check --project and --manager.";
    const client = await inspectClient(input.project, input.manager);
    if (values.registry) client.registries.registry = registryUrl(values.registry).href;
    error = "Missing, invalid or unsupported lockfile. Check --lockfile.";
    const rows: LockedPackage[] = [];
    for (const dir of input.file ? [input.project] : client.lockDirs) {
      const lock = await readProjectLock(dir, client.manager, input.file);
      for (const row of parseInspectionLock(lock.file, lock.content)) rows.push(row);
    }
    error = "Could not load Miopa configuration or package sources. Check --config, --gate-url and --server-dir. For shared policies run miopa update-policy.";
    // Apply exactly one shared revision. Retained names still apply. Do not
    // activate the candidate or change the accepted revision.
    if (candidate) error = "Cannot simulate the policy. Check local sources, imports, archives and configuration conflicts.";
    const base = candidate && await workstationNames(await resolveInspectionBase(cwd, values, client.root));
    const options = candidate && base
      ? applyPolicy(base, await previewReservations(base, candidate))
      : await resolveInspectionOptions(cwd, values, client.root);
    const routing = await loadRegistryRouting(options);
    const gates = (values["gate-url"] ? [values["gate-url"]] : routing.selfRegistryUrls).map(registryUrl);
    if (!gates.length) throw new Error();
    error = "Could not verify local archives or imports.";
    const local = await routing.loadArchives();
    error = candidate ? "Check the local allowlist and conflicting integrity pins in the candidate policy."
      : "Could not load registry policy. Enforce mode requires a valid allowlist.";
    // A proposed removal of a private mapping can make its name public.
    // Require a separate opt-in before sending any such name to npm.
    const offline = candidate && !values["check-npm"] && !values.offline ? "simulation" : !!values.offline;
    const policy = await openRegistryCheck(options, routing.npmConfig, offline, verifyArchives);
    const github = new GitHubCheck(options, verifyArchives || !!values["check-github"], verifyArchives);
    try {
      const packages = await batch(rows, { client, routing, gates, local, policy, github, verifyArchives });
      const summary = { total: packages.length, PASS: 0, REMOTE: 0, WARN: 0, SKIP: 0, BLOCK: 0, BYPASS: 0, MISSING: 0, ERROR: 0 };
      for (const { status } of packages) summary[status]++;
      const exitCode = summary.ERROR ? 2 : summary.BLOCK || summary.BYPASS || summary.MISSING ? 1 : 0;
      const policyRevision = options.policyRevision;
      const lines = values.json ? [JSON.stringify({ packages, summary, exitCode, policyRevision, simulation: candidate ? true : undefined })] : [
        ...(policyRevision ? [(candidate ? "Simulation: " : "") + "Shared policy revision " + policyRevision] : []),
        ...packages.map(pkg => pkg.status + " " + pkg.name + (pkg.version ? "@" + pkg.version : "") +
          (pkg.alias ? " (alias " + pkg.alias + ")" : "") + " [" + pkg.source + "] " + pkg.reason),
        Object.entries(summary).map(([key, count]) => key + "=" + count).join(" ")
      ];
      return { lines, exitCode };
    } finally {
      try { github.close(); } finally { policy.close(); }
    }
  } catch {
    return inspectionError(args, error);
  }
}
