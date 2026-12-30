import { advice, type CheckReasonCode } from "./check-advice";
import type { Decision } from "./check-report";
import { clientRegistry, httpUrl, lockedUrl, registryUrl } from "./client-routing";
import type { InspectedClient } from "./doctor-client";
import { parseDependencySpec } from "./doctor-inputs";
import { eligibleRelease, type ReleasePolicy } from "./github-release-policy";
import type { LockedPackage } from "./inspection-lock";
import { extractTarballPackageName } from "./package-name";
import { hasInvalidArchiveMarker, isWithinRegistry, matchPackageSource, type PackageSource, type PackageSources } from "./package-sources";
import { localArchiveHash, releasePath } from "./release-archive";

const bypass = (code: CheckReasonCode, reason: string): Decision => ({ status: "BYPASS", source: "external", reason, ...advice(code) });
export const wrongPath: Decision = { status: "BLOCK", source: "unknown", ...advice("ARCHIVE_PATH_CONFLICT"),
  reason: "Archive path conflicts with the locked package, version or source." };

// Both preflight and offline preparation must agree on the effective client route.
export function lockedRoute(row: LockedPackage, context: {
  client: InspectedClient; gates: URL[]; routing: { packageSources: PackageSources };
}): Decision | { source: PackageSource | undefined; suffix?: string; version: string } {
  const { name, version, alias, resolved } = row;
  if (row.kind === "local") return { status: "SKIP", source: "workspace", reason: "Workspace link or bundled dependency." };
  if (row.kind === "external") return bypass("DIRECT_DEPENDENCY", "Direct dependency outside registry resolution.");
  if (!version) throw new Error();

  const { client, gates, routing } = context;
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
  return { source, suffix, version };
}

export function releaseConstraint(rule: ReleasePolicy, version: string, suffix?: string): Decision | { hash?: string } {
  // releasePath also filters by policy. Let inspect report a rejected
  // version consistently for locks with and without a pinned URL.
  let hash: string | undefined;
  if (suffix && eligibleRelease(rule, version)) {
    const route = releasePath(rule, suffix);
    hash = route?.hash ?? localArchiveHash(suffix);
    if (!route && !hash) return wrongPath;
    if (route?.version && route.version !== version) return wrongPath;
  }
  return { hash };
}
