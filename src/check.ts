import path from "node:path";
import semver from "semver";
import { advice, checkError, type CheckReasonCode } from "./check-advice";
import { compareVerification } from "./check-verification";
import { PolicyPreviews, previewFailure, type PolicyPreview } from "./policy-preview";
import { PolicySignatureError } from "./policy-signature";
import { CheckGitHubClients, GitHubCheck } from "./check-github";
import { checkResult, projectsReport, singleReport, type CheckResult, type Decision, type PackageResult, type ProjectResult } from "./check-report";
import { eligibleRelease } from "./github-release-policy";
import { readImpactLock } from "./policy-impact";
import { readProjects } from "./policy-projects";
import { clientRegistry, httpUrl, lockedUrl, registryUrl } from "./client-routing";
import { resolveInspectionBase, resolveInspectionOptions } from "./config";
import { readReviewFile } from "./diff-git";
import { applyPolicy, parsePolicy, policyReadOptions, type PolicyDocument } from "./policy-document";
import { previewReservations, workstationNames } from "./policy-store";
import { inspectClient } from "./doctor-client";
import { parseDependencySpec } from "./doctor-inputs";
import { inspectionArgs, inspectionOptions, projectInput, readProjectLock } from "./inspection";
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

export const checkUsage = "miopa check [--projects <path> | [--lockfile <path>] [--project <dir>] [--manager npm|pnpm]] [--server-dir <dir>] [--config <path>] [--gate-url <url>] [--registry <url>] [--policy-file <path> [--check-npm]] [--check-github] [--fresh-github] [--preview-verification] [--verify-archives] [--offline] [--json]";

type Context = {
  client: Awaited<ReturnType<typeof inspectClient>>;
  routing: Pick<Awaited<ReturnType<typeof loadRegistryRouting>>, "npmConfig" | "packageSources" | "releases" | "suspendedVersions">;
  local: LocalPackages;
  policy: Awaited<ReturnType<typeof openRegistryCheck>>;
  github: GitHubCheck;
  gates: URL[];
  verifyArchives: boolean;
  signal?: AbortSignal;
  previous?: PackageResult[];
};

const bypass = (code: CheckReasonCode, reason: string): Decision => ({ status: "BYPASS", source: "external", reason, ...advice(code) });
const wrongPath: Decision = { status: "BLOCK", source: "unknown", ...advice("ARCHIVE_PATH_CONFLICT"),
  reason: "Archive path conflicts with the locked package, version or source." };

async function inspectPackage(row: LockedPackage, context: Context): Promise<Decision> {
  const { name, version, alias, resolved, integrity } = row;
  if (row.kind === "local") return { status: "SKIP", source: "workspace", reason: "Workspace link or bundled dependency." };
  if (row.kind === "external") return bypass("DIRECT_DEPENDENCY", "Direct dependency outside registry resolution.");
  if (!version) throw new Error();

  const { client, gates, routing, local, policy, github } = context;
  const source = matchPackageSource(routing.packageSources, name);
  const aliasSource = alias && matchPackageSource(routing.packageSources, alias);
  if (aliasSource && String(aliasSource) !== String(source)) return bypass("ALIAS_CONFLICT", "Alias conflicts with its source assignment.");

  let selected = clientRegistry(client.registries, row.clientName ?? name);
  if (row.routeSpec) {
    const { parsed, prefix } = parseDependencySpec({ name: alias ?? name, from: "lockfile", spec: row.routeSpec },
      client.manager, client.settings, client.registries);
    if (!parsed?.registry || (parsed.type === "alias" && parsed.subSpec.name?.toLowerCase() !== name)) {
      return bypass("CLIENT_ROUTE_UNKNOWN", "Cannot establish a registry route for the pnpm dependency.");
    }
    if (prefix) selected = registryUrl(prefix);
  }
  const lockedRegistry = row.registry && registryUrl(row.registry).href;
  if (lockedRegistry && !gates.some(gate => gate.href === lockedRegistry)) {
    return bypass("LOCKED_ROUTE_BYPASS", "Locked registry bypasses Miopa.");
  }
  if (!gates.some(gate => gate.href === selected.href)) return bypass("CLIENT_REGISTRY_BYPASS", "Client registry bypasses Miopa.");
  let suffix: string | undefined;
  if (resolved) {
    // Full URL replacements vary by npm version. Do not claim a verified
    // route when one client might rewrite an in-gate archive to another host.
    const replacement = client.manager === "npm" && httpUrl(client.registries.replaceRegistryHost);
    if (replacement && httpUrl(resolved)?.hostname === replacement.hostname) {
      const prefix = replacement.pathname.replace(/\/$/, "");
      const location = new URL(resolved);
      if (location.pathname === prefix || location.pathname.startsWith(prefix + "/")) {
        return { status: "ERROR", source: "unknown", ...advice("HOST_REPLACEMENT_UNKNOWN"),
          reason: "URL-prefix replacement depends on the installed npm version." };
      }
    }
    const url = lockedUrl(resolved, selected, client.registries, client.manager);
    const gate = url && gates.find(base => isWithinRegistry(base, url));
    if (!gate || !url) return bypass("LOCKED_ROUTE_BYPASS", "Locked archive bypasses Miopa.");
    const pathname = "/" + url.pathname.slice(gate.pathname.length);
    suffix = pathname.slice(pathname.indexOf("/-/"));
    if (extractTarballPackageName(pathname) !== name || hasInvalidArchiveMarker(pathname, suffix)) return wrongPath;
  }

  const archive = local.byName.get(name)?.get(version);
  const localPath = suffix?.startsWith(localTarballMarker);
  if (source === "local" || (!source && localPath)) {
    const rule = routing.releases.get(name);
    if (rule && !archive) {
      // releasePath also filters by policy. Let inspect report a rejected
      // version consistently for locks with and without a pinned URL.
      let hash: string | undefined;
      if (suffix && eligibleRelease(rule, version)) {
        const route = releasePath(rule, suffix);
        hash = route?.hash ?? localArchiveHash(suffix);
        if (!route && !hash) return wrongPath;
        if (route?.version && route.version !== version) return wrongPath;
      }
      return { source: "github", ...await github.inspect(rule, version, integrity, hash) };
    }
    if (routing.suspendedVersions?.[name]?.[version]) return { status: "BLOCK", source: "local",
      ...advice("VERSION_SUSPENDED"), reason: "Internal version suspended by shared policy." };
    if (!archive) return { status: "MISSING", source: "local", ...advice("LOCAL_ARCHIVE_MISSING"),
      reason: "No local archive for this version." };
    if (suffix && archive.pathname !== "/" + name + suffix) {
      const route = rule && releasePath(rule, suffix);
      if (route?.version !== version || (route.hash && !archive.pathname.endsWith("/" + route.hash + ".tgz"))) return wrongPath;
    }
    const bytes = await readRegularFile(archive.file);
    if (!await matchesLockIntegrity(bytes, archive.integrity) || (integrity && !await matchesLockIntegrity(bytes, integrity))) {
      return { status: "BLOCK", source: "local", ...advice("INTEGRITY_MISMATCH"),
        reason: "Local archive integrity mismatch." };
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

function uniqueRows(entries: LockedPackage[]) {
  // Keep different routes and digests for the same name/version. Never print raw input fields.
  const unique = new Map<string, LockedPackage>();
  for (const row of entries) {
    const key = JSON.stringify([row.name, row.version, row.alias, row.kind, row.resolved,
      row.registry, row.routeSpec, row.clientName, row.integrity]);
    unique.set(key, row);
  }
  return [...unique.entries()].sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0).map(([, row]) => row);
}

async function batch(rows: LockedPackage[], context: Context, candidate?: PolicyDocument) {
  const results: PackageResult[] = [];
  let next = 0;
  async function worker() {
    // Let in-flight checks settle before closing their read-only databases.
    while (next < rows.length && !context.signal?.aborted && !expired(candidate)) {
      const index = next++;
      const row = rows[index];
      const baseline = context.previous?.[index];
      if (baseline && baseline.source !== "github") {
        results[index] = baseline;
        continue;
      }
      const identity = { name: row.name, version: row.version, alias: row.alias };
      try {
        results[index] = { ...identity, ...await inspectPackage(row, context) };
      } catch {
        results[index] = { ...identity, status: "ERROR", source: "unknown", ...advice("SOURCE_UNCONFIRMED"),
          reason: "Could not verify package source or policy." };
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(context.verifyArchives ? 2 : 6, rows.length) }, worker));
  context.signal?.throwIfAborted();
  return next === rows.length ? results : undefined;
}

function checkOptions(args: string[]) {
  const values = inspectionArgs(args, {
    ...inspectionOptions, projects: { type: "string" }, "gate-url": { type: "string" }, registry: { type: "string" },
    "policy-file": { type: "string" }, "check-npm": { type: "boolean" },
    "preview-verification": { type: "boolean" }, "check-github": { type: "boolean" }, "fresh-github": { type: "boolean" },
    "verify-archives": { type: "boolean" }, offline: { type: "boolean" }
  });
  if (values["preview-verification"] && (values.offline || values["policy-file"] || values["fresh-github"] ||
      values.registry || values["gate-url"])) throw new Error();
  if (values.projects && (values.project || values.lockfile || values.manager)) throw new Error();
  if (values["verify-archives"] && (values.offline || values["policy-file"])) throw new Error();
  if (values.offline && (values["fresh-github"] || values["check-github"] || values["check-npm"])) throw new Error();
  if (values["check-npm"] && !values["policy-file"]) throw new Error();
  return values;
}

const expiredPolicy = checkError("POLICY_EXPIRED", "Candidate shared policy has expired.");
function expired(candidate?: PolicyDocument) {
  return !!candidate?.expiresAt && Date.parse(candidate.expiresAt) <= Date.now();
}

type Run = {
  cwd: string;
  values: ReturnType<typeof checkOptions>;
  clients: CheckGitHubClients;
  previews: PolicyPreviews;
  candidate?: PolicyDocument;
};

async function checkProject({ cwd, values, clients, previews, candidate }: Run, input: ReturnType<typeof projectInput>): Promise<CheckResult> {
  let failure = checkError("LOCKFILE_INVALID", "Missing, invalid or unsupported lockfile. Check the project list.");
  try {
    if (expired(candidate)) return expiredPolicy;
    // Listed files use the same regular-file and link checks as policy diff
    // and release impact, before any client is launched in that directory.
    const listed = values.projects && input.file ? await readImpactLock(input.file) : undefined;
    failure = checkError("CLIENT_UNAVAILABLE", "Could not inspect the project or installed package manager. Check the project directory and client.");
    const client = await inspectClient(input.project, input.manager);
    if (values.registry) client.registries.registry = registryUrl(values.registry).href;
    failure = checkError("LOCKFILE_INVALID", "Missing, invalid or unsupported lockfile. Check --lockfile.");
    const rows = listed ?? [];
    if (!listed) {
      for (const dir of input.file ? [input.project] : client.lockDirs) {
        const lock = await readProjectLock(dir, client.manager, input.file);
        for (const row of parseInspectionLock(lock.file, lock.content)) rows.push(row);
      }
    }
    const verifyArchives = !!values["verify-archives"];
    failure = checkError("CONFIG_INVALID", "Could not load Miopa configuration or package sources. Check --config, --gate-url and --server-dir. For shared policies run miopa update-policy.");
    if (values["preview-verification"]) {
      let preview: PolicyPreview;
      try { preview = await previews.resolve(await resolveInspectionBase(cwd, values, client.root)); }
      catch (error) {
        if (!(error instanceof PolicySignatureError)) throw error;
        const rejected = previewFailure(error.code, error.message, "BLOCK");
        preview = { current: rejected, required: rejected };
      }
      const selected = uniqueRows(rows);
      return await compareVerification(selected, client, preview, async ({ options, routing, gates, previous }) => {
        const local = await routing.loadArchives();
        const policy = await openRegistryCheck(options, routing.npmConfig, false, verifyArchives);
        const github = new GitHubCheck(options, true, verifyArchives, false, clients);
        return inspectRows(selected, { client, routing, gates, local, policy, github, verifyArchives, previous });
      });
    }
    // Apply exactly one shared revision. Retained names still apply. Do not
    // activate the candidate or change the accepted revision.
    if (candidate) failure = checkError("POLICY_CONFLICT", "Cannot simulate the policy. Check local sources, imports, archives and configuration conflicts.");
    const base = candidate && await workstationNames(await resolveInspectionBase(cwd, values, client.root));
    const options = candidate && base
      ? applyPolicy(base, await previewReservations(base, candidate))
      : await resolveInspectionOptions(cwd, values, client.root);
    const routing = await loadRegistryRouting(options);
    const gates = (values["gate-url"] ? [values["gate-url"]] : routing.selfRegistryUrls).map(registryUrl);
    if (!gates.length) throw new Error();
    failure = checkError("LOCAL_ARCHIVES_INVALID", "Could not verify local archives or imports.");
    const local = await routing.loadArchives();
    failure = candidate
      ? checkError("POLICY_CONFLICT", "Check the local allowlist and conflicting integrity pins in the candidate policy.")
      : checkError("REGISTRY_POLICY_INVALID", "Could not load registry policy. Enforce mode requires a valid allowlist.");
    // A proposed removal of a private mapping can make its name public.
    // Require a separate opt-in before sending any such name to npm.
    const offline = candidate && !values["check-npm"] && !values.offline ? "simulation" : !!values.offline;
    const policy = await openRegistryCheck(options, routing.npmConfig, offline, verifyArchives);
    const github = new GitHubCheck(options, verifyArchives || !!values["check-github"], verifyArchives, !!values["fresh-github"], clients);
    failure = checkError("SOURCE_UNCONFIRMED", "Could not complete the package checks.");
    return await checkLockedPackages(rows, { client, routing, gates, local, policy, github, verifyArchives }, options.policyRevision, candidate);
  } catch (error) {
    if (error instanceof PolicySignatureError) return checkError(error.code, error.message);
    return failure;
  }
}

// Both check and onboarding use the same decisions, expiry checks and cleanup.
// The caller supplies one resolved client, policy and GitHub listing session.
export async function checkLockedPackages(rows: LockedPackage[], context: Context, revision?: number, candidate?: PolicyDocument) {
  const packages = await inspectRows(uniqueRows(rows), context, candidate);
  return packages ? checkResult(packages, revision) : expiredPolicy;
}

async function inspectRows(rows: LockedPackage[], context: Context, candidate?: PolicyDocument) {
  try {
    if (expired(candidate)) return;
    const packages = await batch(rows, context, candidate);
    if (!expired(candidate)) return packages;
  } finally {
    try { context.github.close(); } finally { context.policy.close(); }
  }
}

export async function runCheck(args: string[], cwd: string) {
  let failure = checkError("INVALID_OPTIONS", checkUsage);
  try {
    const values = checkOptions(args);
    const input = projectInput(cwd, values);
    for (const name of ["gate-url", "registry"] as const) {
      const value = values[name];
      if (value && !httpUrl(value)) {
        return singleReport(checkError("INVALID_OPTIONS", "--" + name + " requires an HTTP(S) URL."), {}, !!values.json);
      }
    }
    let candidate: PolicyDocument | undefined;
    if (values["policy-file"]) {
      failure = checkError("POLICY_FILE_INVALID", "Cannot read --policy-file. Check the path, UTF-8 encoding and 1 MiB limit.");
      const text = await readReviewFile(path.resolve(cwd, values["policy-file"]), policyReadOptions);
      if (text === undefined) throw new Error();
      failure = checkError("POLICY_FILE_INVALID", "Invalid candidate shared policy. Run miopa policy validate --file <path>.");
      candidate = await parsePolicy(text);
      if (expired(candidate)) return singleReport(expiredPolicy, { simulation: true }, !!values.json);
    }
    const context = { cwd, values, clients: new CheckGitHubClients(!!values["preview-verification"]), previews: new PolicyPreviews(), candidate };
    const mode = { simulation: candidate ? true : undefined, freshGithub: values["fresh-github"],
      verificationPreview: values["preview-verification"] };
    if (!values.projects) return singleReport(await checkProject(context, input), mode, !!values.json);

    failure = checkError("PROJECT_LIST_INVALID", "Cannot inspect --projects. Supply a nonempty list of unique project names and relative lockfile paths.");
    const file = path.resolve(cwd, values.projects);
    const projects: ProjectResult[] = [];
    // Keep each project's worker limit and release its database handles before
    // starting the next client. Preserve list order even when an input fails.
    for (const { name, lockfile } of await readProjects(file)) {
      const project = projectInput(path.dirname(file), { lockfile });
      const result = await checkProject(context, project);
      const status = result.exitCode === 2 ? "ERROR" : result.exitCode === 1 ? "FAIL" : "OK";
      projects.push({ name, status, ...result });
    }
    return projectsReport(projects, mode, !!values.json);
  } catch {
    return singleReport(failure, {}, args.includes("--json"));
  }
}
