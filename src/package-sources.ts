import path from "node:path";
import type { EffectiveOptions } from "./policy-document";
import { loadNpmConfig, normalizeRegistryUrl, resolveAuthorizationHeader } from "./npmrc";
import { isRegistryPackageName } from "./package-name";
import { releasePolicies } from "./github-release-policy";
import { importStoreDirectory, readImportedArchives } from "./import-store";
import { loadLocalPackages, localTarballMarker, type LocalPackages } from "./local-packages";
import type { NpmConfig, StartCommandOptions } from "./types";

export type PackageSource = "local" | URL;
export type PackageSources = ReadonlyMap<string, PackageSource>;
export class RegistrySourceError extends Error {}
export class AttestationLocalError extends Error {
  constructor(readonly packageName: string) {
    super("Local archive conflicts with a required GitHub release attestation: " + packageName);
  }
}

const MAX_REGISTRY_REDIRECTS = 10;
export const registryTarballMarker = "/-/miopa-registry/";

// Do not forward malformed Miopa archive routes to an upstream registry.
export function hasInvalidArchiveMarker(pathname: string, archiveSuffix: string): boolean {
  // Normalize ASCII escapes in the marker even if another segment is malformed.
  // %25 can wrap an escape when a client encodes a previously escaped URL.
  const normalized = pathname.replace(/%(?:25)*([0-9a-f]{2})/gi, (_, hex: string) =>
    String.fromCharCode(Number.parseInt(hex, 16))).replaceAll("\\", "/");
  return /\/-\/miopa-(?:local|registry)\//i.test(normalized) &&
    !archiveSuffix.startsWith(localTarballMarker) && !archiveSuffix.startsWith(registryTarballMarker);
}

export function isWithinRegistry(registry: URL, target: URL): boolean {
  if (target.origin !== registry.origin || target.username || target.password ||
      !target.pathname.startsWith(registry.pathname)) {
    return false;
  }
  // Registry servers may decode escaped separators before normalizing paths.
  try {
    const pathname = decodeURIComponent(target.pathname);
    return !pathname.includes("\\") && !/%[0-9a-f]{2}/i.test(pathname) &&
      !pathname.split("/").some((part) => part === "." || part === "..");
  } catch {
    return false;
  }
}

export function loadPackageSources(input: unknown, selfRegistryUrls: string[]): PackageSources {
  const sources = new Map<string, PackageSource>();
  if (input === undefined) return sources;
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    throw new Error("packageSources must be an object mapping package names or @scope/* to sources.");
  }
  const selfOrigins = new Set(selfRegistryUrls.map((value) => new URL(value).origin));
  for (const [selector, value] of Object.entries(input)) {
    const key = selector.toLowerCase();
    const scoped = key.startsWith("@") && key.endsWith("/*");
    if (!isRegistryPackageName(scoped ? key.slice(0, -1) + "x" : key) || key === "-" || sources.has(key)) {
      throw new Error(`Invalid or duplicate packageSources selector: ${selector}`);
    }
    if (value === "local") {
      sources.set(key, "local");
      continue;
    }
    let registry: URL;
    try {
      if (typeof value !== "string" || !/^https?:\/\//i.test(value)) throw new Error();
      registry = new URL(normalizeRegistryUrl(value));
      if (registry.search || registry.hash || !isWithinRegistry(registry, registry)) throw new Error();
    } catch {
      throw new Error(`packageSources[${selector}] must be "local" or an HTTP(S) registry base URL without credentials, query or fragment.`);
    }
    if (selfOrigins.has(registry.origin)) {
      throw new Error(`packageSources[${selector}] cannot point to Miopa itself.`);
    }
    sources.set(key, registry);
  }
  return sources;
}

export function matchPackageSelector(sources: PackageSources, name: string): string | undefined {
  if (sources.has(name)) return name;
  const scope = name.slice(0, name.indexOf("/")) + "/*";
  return name.startsWith("@") && sources.has(scope) ? scope : undefined;
}

export function matchPackageSource(sources: PackageSources, name: string): PackageSource | undefined {
  const selector = matchPackageSelector(sources, name);
  return selector === undefined ? undefined : sources.get(selector);
}

export function assertLocalAssignment(sources: PackageSources, npmConfig: NpmConfig, name: string): void {
  const selector = matchPackageSelector(sources, name);
  const source = selector && sources.get(selector);
  if (source === "local") return;
  const scope = name.startsWith("@") ? name.split("/")[0] : undefined;
  const registry = source instanceof URL ? source.href : scope && npmConfig.scopeRegistries[scope];
  if (registry) {
    throw new Error(`Local registration for ${name} conflicts with ${selector ?? scope + ":registry"} -> ${registry}. Check the package source assignment.`);
  }
}

export function assertSharedArchives(options: EffectiveOptions, local: LocalPackages): void {
  for (const name of options.sharedReleaseNames ?? []) {
    if (local.byName.has(name)) throw new Error("Local archive conflicts with a shared GitHub release: " + name);
  }
  for (const [name, mapping] of Object.entries(options.githubReleases ?? {})) {
    if (mapping.requireAttestation && local.byName.has(name.toLowerCase())) {
      throw new AttestationLocalError(name.toLowerCase());
    }
  }
}

export async function loadRegistryRouting(options: EffectiveOptions) {
  const hosts = new Set([options.host]);
  if (["0.0.0.0", "::", "127.0.0.1", "localhost", "::1", "[::1]"].includes(options.host)) {
    for (const host of ["127.0.0.1", "localhost", "::1"]) hosts.add(host);
  }
  const selfRegistryUrls = options.port <= 0 ? [] : [...hosts].map(host => {
    const formatted = host.includes(":") && !host.startsWith("[") ? `[${host}]` : host;
    return normalizeRegistryUrl(`http://${formatted}:${options.port}/`);
  });
  const upstreamOrigin = options.upstreamRegistry ? new URL(normalizeRegistryUrl(options.upstreamRegistry)).origin : undefined;
  if (upstreamOrigin && selfRegistryUrls.some(base => new URL(base).origin === upstreamOrigin)) {
    throw new Error("Upstream registry cannot point to Miopa itself.");
  }
  const configured = loadPackageSources(options.packageSources, selfRegistryUrls);
  const credentialVariables = new Set<string>();
  const npmConfig = await loadNpmConfig(options.cwd, {
    ignoredRegistries: selfRegistryUrls, upstreamRegistry: options.upstreamRegistry, credentialVariables
  });
  const importDirectory = importStoreDirectory(options.cwd, options.configPath);
  const imports = await readImportedArchives(importDirectory);
  const releases = releasePolicies(options.githubReleases, options.suspendedVersions);
  // Freeze .npmrc and the manual index at startup. Only release names and
  // source assignments may change when a new shared revision takes effect.
  const manualNames = new Set(imports.map(entry => entry.name));
  function bindLocal(sources: PackageSources, names: Iterable<string>): PackageSources {
    const bound = new Map(sources);
    for (const name of [...manualNames, ...names]) {
      assertLocalAssignment(sources, npmConfig, name);
      bound.set(name, "local");
    }
    return bound;
  }
  const reassign = (input: StartCommandOptions["packageSources"], names: Iterable<string>) =>
    bindLocal(loadPackageSources(input, selfRegistryUrls), names);
  let archives: Promise<LocalPackages> | undefined;
  function loadArchives() {
    return archives ??= loadLocalPackages(options.localDir && path.resolve(options.cwd, options.localDir),
      { directory: importDirectory, archives: imports });
  }
  if (options.localDir) {
    // Use the same snapshot for routing, policy reloads and durable reservations.
    const { directoryNames } = await loadArchives();
    for (const name of directoryNames) manualNames.add(name);
    if (options.unreserve?.some(name => directoryNames.has(name))) {
      throw new Error("Remove the archive from localDir before using unreserve for its name.");
    }
  }
  if (releases.size && (options.localDir || imports.length)) {
    assertSharedArchives(options, await loadArchives());
  }
  return { npmConfig, credentialVariables, packageSources: bindLocal(configured, releases.keys()), reassign, selfRegistryUrls,
    importDirectory, imports, releases, loadArchives, suspendedVersions: options.suspendedVersions };
}

// npm addresses scoped names with either an encoded or a literal slash.
export function packageNameForRouting(pathname: string): string | null {
  const segments = decodeURIComponent(pathname).toLowerCase().split("/").filter(Boolean);
  if (segments[0] === "-" && segments[1] === "package") segments.splice(0, 2);
  const [first, second] = segments;
  if (!first || first === "-") return null;
  const name = first.startsWith("@") ? `${first}/${second ?? ""}` : first;
  return isRegistryPackageName(name) ? name : null;
}

function standardTarballPrefix(packageName: string): string {
  return "/" + packageName + "/-/" + packageName.slice(packageName.lastIndexOf("/") + 1) + "-";
}

export function standardTarballPath(packageName: string, version: string): string {
  return standardTarballPrefix(packageName) + version + ".tgz";
}

export function standardTarballVersion(packageName: string, pathname: string): string | undefined {
  const prefix = standardTarballPrefix(packageName);
  if (pathname.startsWith(prefix) && pathname.endsWith(".tgz")) {
    return decodeURIComponent(pathname.slice(prefix.length, -4));
  }
}

export function registryTarballPath(packageName: string, version: string): string {
  return `/${packageName}${registryTarballMarker}${encodeURIComponent(version)}.tgz`;
}

export async function fetchFromAssignedRegistry(
  registry: URL, initialUrl: URL, init: RequestInit, npmConfig: NpmConfig
): Promise<Response> {
  let target = initialUrl;
  const headers = new Headers(init.headers);
  for (let redirects = 0; redirects <= MAX_REGISTRY_REDIRECTS; redirects++) {
    if (!isWithinRegistry(registry, target)) {
      throw new RegistrySourceError("Requested resource is outside the assigned registry.");
    }
    const auth = resolveAuthorizationHeader(npmConfig, target);
    if (auth) headers.set("authorization", auth);
    else headers.delete("authorization");
    let response: Response;
    try {
      response = await fetch(target, { ...init, headers, redirect: "manual" });
    } catch {
      throw new RegistrySourceError("The assigned registry is unreachable.");
    }
    if (response.status < 300 || response.status >= 400 || response.status === 304) return response;
    const location = response.headers.get("location");
    await response.body?.cancel();
    if (!location || ![301, 302, 303, 307, 308].includes(response.status) || !URL.canParse(location, target)) {
      throw new RegistrySourceError("The assigned registry returned an invalid redirect.");
    }
    target = new URL(location, target);
  }
  throw new RegistrySourceError("Too many redirects from the assigned registry.");
}
