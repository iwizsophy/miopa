import { loadPackageSources, matchPackageSelector, matchPackageSource } from "./package-sources";
import { partialReleaseWaits, securityPolicy, type SecurityOptions, type SecurityPolicy } from "./security-policy";

// Normalize both inputs separately, so a duplicate selector cannot hide a
// conflict. The server also checks the merged result against its own URLs.
export function mergeSources(local?: Record<string, string>, shared?: Record<string, string>): Record<string, string> | undefined {
  const workstation = loadPackageSources(local, []);
  const central = loadPackageSources(shared, []);
  for (const [selector, source] of workstation) {
    const assigned = matchPackageSource(central, selector);
    if (assigned && String(assigned) !== String(source)) throw new Error("Conflicting package source assignments.");
  }
  for (const [selector, source] of central) {
    const fallback = matchPackageSelector(workstation, selector);
    if (!fallback) continue;
    // The shared policy can narrow a registry scope. An exception that
    // sends a local name to a registry must also exist on the workstation.
    const localSource = workstation.get(fallback);
    if ((localSource === "local" || !central.has(fallback)) && String(localSource) !== String(source)) {
      throw new Error("Conflicting package source assignments.");
    }
  }
  if (!central.size && !workstation.size) return;
  return Object.fromEntries([...workstation, ...central].map(([key, value]) => [key, String(value)]));
}

export function mergeSecurity(local?: SecurityOptions, shared?: SecurityOptions): SecurityOptions | undefined {
  const policies = [securityPolicy(local), securityPolicy(shared)].filter((p): p is SecurityPolicy => !!p);
  if (shared?.malware?.historyDays !== undefined) throw new Error("Shared policy cannot configure local OSV history.");
  if (!shared) return local;
  if (!policies.length) return;
  const result: SecurityOptions = {};
  const denied = new Map<string, string>();
  for (const policy of policies) {
    for (const [name, range] of policy.denylist) {
      const previous = denied.get(name);
      const value = range.raw.trim();
      if (!previous || previous === value) denied.set(name, value);
      else denied.set(name, previous === "*" || value === "*" ? "*" : previous + " || " + value);
    }
  }
  if (denied.size) result.denylist = Object.fromEntries(denied);

  const waits = policies.filter(policy => policy.minimumMs > 0);
  if (waits.length) {
    const longest = Math.max(...waits.map(policy => policy.minimumMs));
    const exclude: string[] = [];
    const partial = new Map<string, number>();
    // A local exception cannot remove the shared minimum, or vice versa.
    for (const spec of new Set(waits.flatMap(policy => [...policy.exceptions]))) {
      const duration = Math.max(...waits.map(policy => policy.exceptions.has(spec) ? 0 : policy.minimumMs));
      if (duration === 0) exclude.push(spec);
      else if (duration < longest) partial.set(spec, duration);
    }
    result.releaseAge = { minimumDays: longest / 86_400_000, exclude };
    if (partial.size) result[partialReleaseWaits] = partial;
  }

  const enabled = policies.flatMap(policy => policy.malware ?? []);
  if (enabled.length) {
    result.malware = {
      enabled: true,
      action: enabled.some(settings => settings.action === "block") ? "block" : "warn",
      refreshHours: Math.min(...enabled.map(settings => settings.refreshHours)),
      maxAgeHours: Math.min(...enabled.map(settings => settings.maxAgeHours)),
      historyDays: local?.malware?.historyDays ?? (local?.malware?.enabled ? 30 : 0)
    };
  }
  return result;
}
