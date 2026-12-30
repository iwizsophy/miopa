import path from "node:path";
import { parseArgs } from "node:util";
import { resolveInspectionBase, resolveInspectionOptions } from "./config";
import { prepareGitHubDiagnosis, diagnoseReleases, doctorPreview } from "./doctor-github";
import { runUpgrade, upgradeUsage } from "./doctor-upgrade";
import { runSetup } from "./doctor-setup";
import { inspectionError } from "./inspection";
import { routeFinding, routePlan, planLines, type RouteFinding } from "./doctor-plan";
import type { EffectiveOptions } from "./policy-document";
import { PolicySignatureError } from "./policy-signature";
import { ClientRootError, inspectClient, object, requireObject, type Manager, type InspectedClient } from "./doctor-client";
import { clientRegistry, httpUrl, lockedRoute, registryUrl } from "./client-routing";
import { manifestInputs, overrideInputs, parseDependencySpec, readDoctorLock, type DependencyInput } from "./doctor-inputs";
import { localArchiveHash, releasePath } from "./release-archive";
import { resolveRegistryForPackage } from "./npmrc";
import { extractTarballPackageName, isRegistryPackageName } from "./package-name";
import { localTarballMarker } from "./local-packages";
import { hasInvalidArchiveMarker, isWithinRegistry, loadRegistryRouting, matchPackageSelector, matchPackageSource, registryTarballMarker } from "./package-sources";

export const doctorUsage = "miopa doctor [package] [--project <dir>] [--server-dir <dir>] [--config <path>] [--gate-url <url>] [--manager npm|pnpm] [--registry <url>] [--check-github [--preview-verification [--json]] | --plan [--json] | --setup [--check-npm] [--require-running] [--json]]" +
  "\n  " + upgradeUsage;

export async function runDoctor(args: string[], cwd: string): Promise<{ lines: string[]; exitCode: number }> {
  if (args.includes("--upgrade")) return runUpgrade(args, cwd);
  if (!args.some(arg => ["--preview-verification", "--plan", "--setup", "--json", "--check-npm", "--require-running"].includes(arg))) return diagnose(args, cwd, () => {});
  let failure = doctorUsage;
  try {
    return await diagnose(args, cwd, message => { failure = message; });
  } catch (error) {
    if (error instanceof PolicySignatureError && args.includes("--preview-verification")) {
      return doctorPreview({ authSource: "not checked", exitCode: 1,
        lines: ["BLOCK [" + error.code + "] " + error.message] }, args.includes("--json"));
    }
    return inspectionError(args, advice(error, failure));
  }
}

// Never echo parser input, option values, npmrc contents or subprocess errors.
function advice(error: unknown, fallback: string) {
  if (!(error instanceof Error)) return fallback;
  if (error instanceof ClientRootError) return error.message;
  const message = error.message;
  if (message.startsWith("Invalid numeric value:") || message.startsWith("Invalid port in ")) {
    return "Set port in miopa.config.json or MIOPA_PORT to an integer from 1 to 65535.";
  }
  if (message.startsWith("--mode must") || message.startsWith("Invalid mode in ")) {
    return "Check mode in miopa.config.json and MIOPA_MODE. Use enforce, record or through.";
  }
  if (message.startsWith("Unknown setting in ")) return "Unknown Miopa configuration field. Check spelling and supported keys.";
  if (message.startsWith("Both npm and pnpm")) return "Both npm and pnpm files exist. Select --manager npm or --manager pnpm.";
  if (message.startsWith('Could not read pnpm settings with "pnpm list ')) {
    return "Check pnpm-workspace.yaml and run pnpm list --recursive --depth=-1 to locate invalid member lockfiles.";
  }
  if (message.startsWith("Cannot find npm ") || message.startsWith("Cannot find pnpm ")) {
    return "Install the selected package manager and check PATH or select --manager npm or --manager pnpm.";
  }
  if (message.includes("requireAttestation")) return "Set requireAttestation to true or false.";
  if (message.includes("sharedPolicy.trustedKeys") || message.includes("sharedPolicy.requireSignature")) {
    return "Set sharedPolicy.requireSignature to a boolean and supply distinct trustedKeys (base64 Ed25519 SPKI public keys).";
  }
  if (message.includes("sharedPolicy")) return "Check sharedPolicy.repository (owner/repo), path, ref and refresh settings.";
  if (message.startsWith("Invalid JSON in ")) return "Check Miopa configuration JSON syntax and the selected --config file.";
  return fallback;
}

async function diagnose(args: string[], cwd: string, stage: (message: string) => void) {
  const { positionals, values, tokens } = parseArgs({ args, tokens: true, allowPositionals: true, options: {
    project: { type: "string" }, "server-dir": { type: "string" }, config: { type: "string" },
    "gate-url": { type: "string" }, manager: { type: "string" }, registry: { type: "string" },
    "check-github": { type: "boolean" }, "preview-verification": { type: "boolean" }, plan: { type: "boolean" }, json: { type: "boolean" },
    setup: { type: "boolean" }, "require-running": { type: "boolean" }, "check-npm": { type: "boolean" }
  } });
  const focus = positionals[0];
  const flags = tokens.flatMap(t => t.kind === "option" ? [t.name] : []);
  if (new Set(flags).size !== flags.length || [values.plan, values.setup, values["check-github"]].filter(Boolean).length > 1 ||
      (values["preview-verification"] && !values["check-github"]) ||
      (values.json && !values.plan && !values.setup && !values["preview-verification"]) || (values.setup && focus !== undefined) ||
      (!values.setup && (values["check-npm"] || values["require-running"]))) throw new Error(doctorUsage);
  if (positionals.length > 1 || (focus !== undefined && !isRegistryPackageName(focus))) throw new Error(doctorUsage);
  if (values.manager && values.manager !== "npm" && values.manager !== "pnpm") throw new Error("--manager must be npm or pnpm.");
  if (Object.values(values).some(value => typeof value === "string" && !value.trim())) throw new Error("Doctor options require a nonempty value.");
  stage("Check the project directory, workspace configuration and installed package manager.");
  const project = path.resolve(cwd, values.project ?? ".");
  const client = await inspectClient(project, values.manager as Manager | undefined);
  stage("Check --registry and --gate-url. Use an HTTP(S) client address without wildcard hosts, credentials, query or fragment.");
  if (values.registry) {
    client.registries.registry = registryUrl(values.registry).href;
    client.origins.set("registry", "--registry");
  }
  if ((values.plan || values.setup) && values["gate-url"]) validateGate(values["gate-url"]);
  if (values.setup) {
    stage("Check Miopa configuration and the server directory.");
    const base = await resolveInspectionBase(cwd, values, client.root);
    stage("Could not complete setup checks. Check the client version and local Miopa settings.");
    return runSetup(base, client, values, ({ options, routing }, locks) => {
      const gates = clientGates(routing.selfRegistryUrls, values["gate-url"]);
      const evaluate = (input: InspectedClient) => diagnoseRoutes(input, locks, options, routing, gates).issues;
      return { gates, plan: routePlan(client, gates[0].href, evaluate(client), evaluate) };
    });
  }
  stage("Check Miopa configuration, package sources and reservations. For a shared policy, run miopa update-policy first.");
  const online = values["check-github"]
    ? await prepareGitHubDiagnosis(await resolveInspectionBase(cwd, values, client.root), false, !!values["preview-verification"]) : undefined;
  if (online && !online.setup) return values["preview-verification"] ? doctorPreview(online, !!values.json) : online;
  const options = online?.setup?.options ?? await resolveInspectionOptions(cwd, values, client.root);
  const serverDir = options.cwd;
  const routing = online?.setup?.routing ?? await loadRegistryRouting(options);
  const gates = clientGates(routing.selfRegistryUrls, values["gate-url"]);
  stage("Check lockfile syntax and version for the selected package manager.");
  const locks = await Promise.all(client.lockDirs.map(dir => readDoctorLock(dir, client.manager)));
  const lockFiles = locks.flatMap(lock => lock.file ? [lock.file] : []);
  stage("Check registry URLs, dependency names and source assignments in the client, lockfile and Miopa settings.");
  const evaluate = (input: InspectedClient) => diagnoseRoutes(input, locks, options, routing, gates, focus);
  const { findings, notes, selection, issues } = evaluate(client);
  if (online && values["preview-verification"]) return doctorPreview(online, !!values.json, selection, issues);
  if (values.plan) {
    const plan = routePlan(client, gates[0].href, issues, input => evaluate(input).issues);
    const exitCode = issues.length ? 1 : 0;
    const report = { ...plan, policyRevision: options.policyRevision, exitCode };
    return { lines: values.json ? [JSON.stringify(report)] : planLines(plan), exitCode };
  }
  const lines = [
    `Client: ${client.manager} (project root: ${client.root})`,
    `Gate: ${gates[0].href} (server directory: ${serverDir}; config: ${options.configPath})`,
    `Lockfile: ${lockFiles.join(", ") || "none"}`,
    ...(online ? online.lines : options.policyRevision ? ["Shared policy revision " + options.policyRevision] : []),
    ...client.ignoredConfigs.map(file => `INFO npm ignores nested project configuration: ${file}`)
  ];
  const diagnostics = online?.setup && await diagnoseReleases(online.setup, selection);
  if (diagnostics) lines.push(...diagnostics.lines);
  return {
    lines: [...lines, ...[...notes].sort(), ...[...findings].sort(), `Routing findings: ${findings.size}`],
    exitCode: Math.max(diagnostics?.exitCode ?? 0, findings.size ? 1 : 0)
  };
}

function isWildcard(url: URL) {
  return url.hostname === "0.0.0.0" || url.hostname === "[::]";
}

function clientGates(self: string[], override?: string) {
  if (override) return [registryUrl(override)];
  const bindings = self.map(registryUrl);
  const gates = bindings.filter(url => !isWildcard(url));
  // The server's wildcard listen address is not a client destination.
  if (bindings[0].hostname === "[::]") gates.sort((a, b) => Number(b.hostname === "[::1]") - Number(a.hostname === "[::1]"));
  validateGate(gates[0].href);
  return gates;
}

function validateGate(value: string) {
  const url = new URL(value);
  if (isWildcard(url) || url.username || url.password || url.search || url.hash || /[\s$`\\]/.test(value)) throw new Error();
  registryUrl(value);
}

function diagnoseRoutes(client: InspectedClient, locks: Awaited<ReturnType<typeof readDoctorLock>>[],
  options: EffectiveOptions, routing: Awaited<ReturnType<typeof loadRegistryRouting>>, gates: URL[], focus?: string) {
  const { packageSources, npmConfig, imports, importDirectory, releases } = routing;
  const importedNames = new Set(imports.map(entry => entry.name));
  const canonicalFocus = focus?.toLowerCase();
  const findings = new Set<string>();
  const issues: RouteFinding[] = [];
  function issue(text: string, code: RouteFinding["code"], name?: string, from?: string, rewritten = false) {
    if (findings.has(text)) return;
    findings.add(text);
    issues.push(routeFinding(client, text.startsWith("REVIEW") ? "REVIEW" : "BYPASS", code, name, from, rewritten));
  }
  const notes = new Set<string>();
  const checked = new Set<string>();
  const selection = canonicalFocus ? new Set([canonicalFocus]) : undefined;
  let foundFocus = false;
  const throughGate = (url: URL) => gates.some(gate => gate.href === url.href);

  function checkRegistry(clientName: string, registry = clientRegistry(client.registries, clientName), from?: string, conditional = false, explicit = false) {
    const name = clientName.toLowerCase();
    const label = (clientName || "(default)") + (from ? ` (${from})` : "");
    const key = label + "\n" + registry.href;
    if (checked.has(key)) return;
    checked.add(key);
    const selector = matchPackageSelector(packageSources, name);
    const source = selector && packageSources.get(selector);
    let policy: string;
    const release = releases.get(name);
    if (release) policy = `local (GitHub Releases: ${release.repository})`;
    else if (importedNames.has(name)) policy = `local (imported in ${importDirectory})`;
    else if (source === "local") policy = `local (${options.localDir ?? "no localDir configured"})`;
    else if (source instanceof URL) policy = source.href;
    else {
      const upstream = resolveRegistryForPackage(npmConfig, name);
      policy = registryUrl(upstream.href).href;
    }
    const message = `${label}: client ${registry.href}; gate policy ${selector ?? "(unassigned)"} -> ${policy}`;
    if (!throughGate(registry)) issue(`${conditional ? "REVIEW" : "BYPASS"} ${message}`, explicit ? "PREFIX" : "REGISTRY", clientName, from);
    else if (focus || selector || !name) notes.add(`OK ${message}`);
  }

  function inspect(input: DependencyInput) {
    if (input.review) {
      issue(`REVIEW ${input.from}: ${input.review}`, "SPEC", undefined, input.from);
      return;
    }
    const { spec, prefix, parsed } = parseDependencySpec(input, client.manager, client.settings, client.registries);
    const clientName = parsed?.type === "alias" ? parsed.subSpec.name ?? input.name : input.name;
    const name = clientName.toLowerCase();
    if (focus) {
      const spellings = [clientName, input.name, input.alias];
      if (!spellings.some(spelling => spelling?.toLowerCase() === canonicalFocus)) return;
      selection?.add(name);
      if (spellings.includes(focus)) foundFocus = true;
    }
    if (!isRegistryPackageName(name)) throw new Error(`Invalid dependency name in ${input.from}.`);
    const from = input.conditional ? "conditional " + input.from : input.from;
    const where = `${name} (${from})`;
    const severity = input.conditional ? "REVIEW" : "BYPASS";
    if (input.local || parsed?.type === "file" || parsed?.type === "directory" ||
        (client.manager === "pnpm" && /^(?:workspace|link):/i.test(spec)) ||
        (input.resolved && /^(?:file:|link:)/i.test(input.resolved))) {
      notes.add(`LOCAL ${where}: workspace or filesystem dependency`);
      return;
    }
    if (parsed?.type === "git" || spec === "git:" || (input.resolved && /^(git[+:]|ssh:|git@)/i.test(input.resolved))) {
      issue(`${severity} ${where}: direct Git dependency`, "GIT", name, from);
      return;
    }
    const declaredName = (input.alias ?? input.name).toLowerCase();
    const declaredSource = matchPackageSource(packageSources, declaredName);
    if (declaredName !== name && declaredSource && declaredSource.toString() !== matchPackageSource(packageSources, name)?.toString()) {
      issue(`REVIEW ${where}: alias ${declaredName} has a different source assignment from target ${name}`, "ALIAS", name, from);
    }
    const directUrl = parsed?.type === "remote" ? parsed.fetchSpec : undefined;
    if (!parsed) issue(`REVIEW ${where}: dependency needs a source check`, "SPEC", name, from);
    const location = directUrl ?? input.resolved;
    const archiveRegistry = input.registry ?? prefix;
    const selected = archiveRegistry ? registryUrl(archiveRegistry) : clientRegistry(client.registries, clientName);
    if (parsed && !directUrl) checkRegistry(clientName, selected, archiveRegistry || input.conditional ? from : undefined, input.conditional, !!archiveRegistry);
    if (!location) return;
    if (client.manager === "npm" && !directUrl && /^https?:\/\//i.test(client.registries.replaceRegistryHost) &&
        httpUrl(location)?.hostname === httpUrl(client.registries.replaceRegistryHost)?.hostname) {
      issue(`REVIEW ${where}: URL-prefix lockfile replacement depends on the installed npm version`, "HOST", name, from);
      return;
    }
    const { url, rewritten } = directUrl ? { url: httpUrl(location), rewritten: false }
      : lockedRoute(location, selected, client.registries, client.manager);
    if (!url) {
      issue(`REVIEW ${where}: unrecognized archive location`, "SPEC", name, from);
      return;
    }
    const gate = gates.find(base => isWithinRegistry(base, url));
    if (!gate) {
      issue(`${severity} ${where}: ${directUrl ? "direct URL" : "locked archive"} at ${url.origin} outside the gate`, directUrl ? "URL" : "LOCK", name, from, rewritten);
    } else {
      const pathname = "/" + url.pathname.slice(gate.pathname.length);
      const source = matchPackageSource(packageSources, name);
      const suffix = pathname.slice(pathname.indexOf("/-/"));
      const release = releases.get(name);
      const localFile = localArchiveHash(suffix);
      const releaseFile = release && releasePath(release, suffix);
      if (hasInvalidArchiveMarker(pathname, suffix) || (source && extractTarballPackageName(pathname) !== name) ||
          (source === "local" && !localFile && !releaseFile) ||
          (source instanceof URL && suffix.startsWith(localTarballMarker)) ||
          (!(source instanceof URL) && suffix.startsWith(registryTarballMarker))) {
        issue(`REVIEW ${where}: archive path does not match the package's source at the gate`, "ARCHIVE", name, from);
      }
    }
  }

  if (!focus) {
    checkRegistry("");
    for (const selector of packageSources.keys()) checkRegistry(selector);
    for (const scope of client.registries.configuredScopes) checkRegistry(`${scope}/*`);
  }
  const root = client.manifests[0];
  const overrides = overrideInputs(client.manager, root.data, client.settings,
    client.manager === "npm" ? root.label + " overrides" : "pnpm overrides");
  for (const entry of overrides) inspect(entry);
  if (client.manager === "pnpm") {
    const extensions = client.settings.packageExtensions;
    if (extensions !== undefined) {
      for (const manifest of Object.values(requireObject(extensions, "pnpm packageExtensions"))) {
        for (const entry of manifestInputs(requireObject(manifest, "pnpm packageExtensions"), "pnpm packageExtensions")) {
          inspect({ ...entry, conditional: true });
        }
      }
    }
  }
  const directOverrides = object(client.settings.overrides);
  for (const manifest of client.manifests) {
    for (const entry of manifestInputs(manifest.data, manifest.label)) {
      if (client.manager === "pnpm" && Object.hasOwn(directOverrides, entry.name)) continue;
      inspect(entry);
    }
  }
  for (const lock of locks) for (const entry of lock.inputs) inspect(entry);
  if (focus && !foundFocus) checkRegistry(focus);
  return { findings, notes, selection, issues };
}
