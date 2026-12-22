import path from "node:path";
import { parseArgs } from "node:util";
import { resolveStartCommandOptions } from "./config";
import { inspectClient, object, requireObject, type ClientRegistries, type Manager } from "./doctor-client";
import { manifestInputs, overrideInputs, parseDependencySpec, readDoctorLock, type DependencyInput } from "./doctor-inputs";
import { localArchiveHash, releasePath } from "./release-archive";
import { resolveRegistryForPackage } from "./npmrc";
import { extractTarballPackageName, isRegistryPackageName } from "./package-name";
import { localTarballMarker } from "./local-packages";
import { hasInvalidArchiveMarker, isWithinRegistry, loadRegistryRouting, matchPackageSelector, matchPackageSource, registryTarballMarker } from "./package-sources";

function httpUrl(value: string, base?: URL): URL | undefined {
  if (!URL.canParse(value, base)) return undefined;
  const url = new URL(value, base);
  return ["http:", "https:"].includes(url.protocol) ? url : undefined;
}

function registryUrl(value: string): URL {
  const url = httpUrl(value);
  if (!url) throw new Error("Expected an HTTP(S) registry URL in the configuration.");
  url.username = url.password = url.search = url.hash = "";
  if (!url.pathname.endsWith("/")) url.pathname += "/";
  return url;
}

function clientRegistry(client: ClientRegistries, name: string): URL {
  const scope = name.startsWith("@") ? name.split("/")[0] : "";
  return registryUrl(client.scopes.get(scope) ?? client.scopes.get(client.defaultScope ?? "") ?? client.registry);
}

function lockedUrl(value: string, selected: URL, client: ClientRegistries, manager: Manager): URL | undefined {
  const url = httpUrl(value, selected);
  if (!url || manager === "pnpm" || !/^https?:/i.test(value)) return url;
  const replace = client.replaceRegistryHost;
  const match = replace === "npmjs" ? "registry.npmjs.org" : replace;
  if (replace !== "never" && (replace === "always" || url.hostname === match)) {
    const registry = registryUrl(client.registry);
    // npm rebinds registry lock URLs to its default registry, independently of scope lookup.
    const prefix = registry.pathname;
    registry.pathname = url.pathname.startsWith(prefix) ? url.pathname : prefix + url.pathname.slice(1);
    return registry;
  }
  return url;
}

export const doctorUsage = "miopa doctor [package] [--project <dir>] [--server-dir <dir>] [--config <path>] [--gate-url <url>] [--manager npm|pnpm] [--registry <url>]";

export async function runDoctor(args: string[], cwd: string): Promise<{ lines: string[]; exitCode: number }> {
  const { positionals, values } = parseArgs({ args, allowPositionals: true, options: {
    project: { type: "string" }, "server-dir": { type: "string" }, config: { type: "string" },
    "gate-url": { type: "string" }, manager: { type: "string" }, registry: { type: "string" }
  } });
  const focus = positionals[0];
  const canonicalFocus = focus?.toLowerCase();
  if (positionals.length > 1 || (focus !== undefined && !isRegistryPackageName(focus))) throw new Error(doctorUsage);
  if (values.manager && values.manager !== "npm" && values.manager !== "pnpm") throw new Error("--manager must be npm or pnpm.");
  if (Object.values(values).some(value => !value?.trim())) throw new Error("Doctor options require a nonempty value.");
  const project = path.resolve(cwd, values.project ?? ".");
  const client = await inspectClient(project, values.manager as Manager | undefined);
  if (values.registry) client.registries.registry = registryUrl(values.registry).href;
  const explicitConfig = values.config ?? process.env.MIOPA_CONFIG;
  const config = explicitConfig === undefined ? undefined : path.resolve(cwd, values["server-dir"] ?? ".", explicitConfig);
  const serverDir = values["server-dir"] ? path.resolve(cwd, values["server-dir"]) : config ? path.dirname(config) : client.root;
  const options = await resolveStartCommandOptions(config ? ["--config", config] : [], serverDir);
  const { selfRegistryUrls, packageSources, npmConfig, imports, importDirectory, releases } = await loadRegistryRouting(options);
  const importedNames = new Set(imports.map(entry => entry.name));
  const gates = (values["gate-url"] ? [values["gate-url"]] : selfRegistryUrls).map(registryUrl);
  const locks = await Promise.all(client.lockDirs.map(dir => readDoctorLock(dir, client.manager)));
  const lockFiles = locks.flatMap(lock => lock.file ? [lock.file] : []);
  const lines = [
    `Client: ${client.manager} (project root: ${client.root})`,
    `Gate: ${gates[0].href} (server directory: ${serverDir}; config: ${options.configPath})`,
    `Lockfile: ${lockFiles.join(", ") || "none"}`,
    ...client.ignoredConfigs.map(file => `INFO npm ignores nested project configuration: ${file}`)
  ];
  const findings = new Set<string>();
  const notes = new Set<string>();
  const checked = new Set<string>();
  let foundFocus = false;
  const throughGate = (url: URL) => gates.some(gate => gate.href === url.href);

  function checkRegistry(clientName: string, registry = clientRegistry(client.registries, clientName), from?: string, conditional = false) {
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
      policy = registryUrl(upstream.href).href + (options.localDir ? " (local archives may also apply)" : "");
    }
    const message = `${label}: client ${registry.href}; gate policy ${selector ?? "(unassigned)"} -> ${policy}`;
    if (!throughGate(registry)) findings.add(`${conditional ? "REVIEW" : "BYPASS"} ${message}`);
    else if (focus || selector || !name) notes.add(`OK ${message}`);
  }

  function inspect(input: DependencyInput) {
    if (input.review) {
      findings.add(`REVIEW ${input.from}: ${input.review}`);
      return;
    }
    const { spec, prefix, parsed } = parseDependencySpec(input, client.manager, client.settings, client.registries);
    const clientName = parsed?.type === "alias" ? parsed.subSpec.name ?? input.name : input.name;
    const name = clientName.toLowerCase();
    if (focus) {
      const spellings = [clientName, input.name, input.alias];
      if (!spellings.some(spelling => spelling?.toLowerCase() === canonicalFocus)) return;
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
      findings.add(`${severity} ${where}: direct Git dependency`);
      return;
    }
    const declaredName = (input.alias ?? input.name).toLowerCase();
    const declaredSource = matchPackageSource(packageSources, declaredName);
    if (declaredName !== name && declaredSource && declaredSource.toString() !== matchPackageSource(packageSources, name)?.toString()) {
      findings.add(`REVIEW ${where}: alias ${declaredName} has a different source assignment from target ${name}`);
    }
    const directUrl = parsed?.type === "remote" ? parsed.fetchSpec : undefined;
    if (!parsed) findings.add(`REVIEW ${where}: dependency needs a source check`);
    const location = directUrl ?? input.resolved;
    const archiveRegistry = input.registry ?? prefix;
    const selected = archiveRegistry ? registryUrl(archiveRegistry) : clientRegistry(client.registries, clientName);
    if (parsed && !directUrl) checkRegistry(clientName, selected, archiveRegistry || input.conditional ? from : undefined, input.conditional);
    if (!location) return;
    if (client.manager === "npm" && !directUrl && /^https?:\/\//i.test(client.registries.replaceRegistryHost) &&
        httpUrl(location)?.hostname === httpUrl(client.registries.replaceRegistryHost)?.hostname) {
      findings.add(`REVIEW ${where}: URL-prefix lockfile replacement depends on the installed npm version`);
      return;
    }
    const url = directUrl ? httpUrl(location) : lockedUrl(location, selected, client.registries, client.manager);
    if (!url) {
      findings.add(`REVIEW ${where}: unrecognized archive location`);
      return;
    }
    const gate = gates.find(base => isWithinRegistry(base, url));
    if (!gate) {
      findings.add(`${severity} ${where}: ${directUrl ? "direct URL" : "locked archive"} at ${url.origin} outside the gate`);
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
        findings.add(`REVIEW ${where}: archive path does not match the package's source at the gate`);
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
  return {
    lines: [...lines, ...[...notes].sort(), ...[...findings].sort(), `Routing findings: ${findings.size}`],
    exitCode: findings.size ? 1 : 0
  };
}
