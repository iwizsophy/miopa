import { validTimestamp } from "./timestamp";
import semver from "semver";
import { isInstallablePackageName } from "./package-name";
import type { OsvStore } from "./osv-store";

// Internal only. JSON configuration cannot supply a shorter per-version
// interval. Losing these overrides in serialization retains the longer wait.
export const partialReleaseWaits = Symbol("partialReleaseWaits");
type PartialWaits = { [partialReleaseWaits]?: ReadonlyMap<string, number> };

export type SecurityOptions = PartialWaits & {
  denylist?: Record<string, string>;
  releaseAge?: { minimumDays: number; exclude?: string[] };
  malware?: {
    enabled: boolean;
    providers?: ["osv"];
    action?: "block" | "warn";
    refreshHours?: number;
    maxAgeHours?: number;
    historyDays?: number;
  };
};

export type MalwarePolicy = Required<Omit<NonNullable<SecurityOptions["malware"]>, "historyDays">> & {
  historyDays?: number;
};
// Only the compiled policy needs a matcher. Do not expose semver's
// implementation type through the declarations for StartCommandOptions.
type DeniedRange = { readonly raw: string; test(version: string): boolean };

export type SecurityPolicy = PartialWaits & {
  denylist: ReadonlyMap<string, DeniedRange>;
  minimumMs: number;
  exceptions: Set<string>;
  malware?: MalwarePolicy;
};

export type SecurityBlock = {
  code: "MIOPA_PIN_MISMATCH" | "MIOPA_DENYLIST_BLOCKED" | "MIOPA_MALWARE_BLOCKED" | "MIOPA_RELEASE_TIME_UNKNOWN" | "MIOPA_RELEASE_TOO_NEW" | "MIOPA_OSV_UNAVAILABLE";
  message: string;
  status: 403 | 503;
};

function keys(value: unknown, path: string, allowed: string[]): void {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error(`Expected an object for ${path}.`);
  for (const key of Object.keys(value)) {
    if (!allowed.includes(key)) throw new Error(`Unknown setting ${path}.${key}.`);
  }
}

const day = 86_400_000;
function interval(value: number, unit: number, key: string, min: number): number {
  if (!Number.isSafeInteger(value) || value < min || !Number.isSafeInteger(value * unit)) {
    throw new Error(`Invalid security setting ${key}. Expected a whole number >= ${min}.`);
  }
  return value;
}

export function securityPolicy(options?: SecurityOptions): SecurityPolicy | undefined {
  if (options === undefined) return;
  keys(options, "security", ["denylist", "releaseAge", "malware"]);
  const denylist = new Map<string, semver.Range>();
  if (options.denylist !== undefined) {
    const input = options.denylist;
    if (!input || typeof input !== "object" || Array.isArray(input)) {
      throw new Error("security.denylist must map package names to SemVer ranges.");
    }
    for (const [name, range] of Object.entries(input)) {
      const key = name.toLowerCase();
      if (!isInstallablePackageName(name) || denylist.has(key)) {
        throw new Error("Invalid or duplicate package name in security.denylist.");
      }
      // An empty alternative in node-semver means '*', which could block every version.
      if (typeof range !== "string" || range.split("||").some(part => !part.trim()) ||
          !semver.validRange(range, { includePrerelease: true })) {
        throw new Error(`Invalid SemVer range in security.denylist for ${name}.`);
      }
      denylist.set(key, new semver.Range(range, { includePrerelease: true }));
    }
  }
  const { releaseAge, malware } = options;
  const exceptions = new Set<string>();
  let minimumMs = 0;
  if (releaseAge !== undefined) {
    keys(releaseAge, "security.releaseAge", ["minimumDays", "exclude"]);
    minimumMs = interval(releaseAge.minimumDays, day, "minimumDays", 0) * day;
    const exclude = releaseAge.exclude === undefined ? [] : releaseAge.exclude;
    if (!Array.isArray(exclude)) throw new Error("security.releaseAge.exclude must be an array.");
    for (const item of exclude) {
      const at = typeof item === "string" ? item.lastIndexOf("@") : -1;
      const version = at > 0 ? item.slice(at + 1) : "";
      if (at < 1 || !isInstallablePackageName(item.slice(0, at)) || semver.valid(version) !== version.split("+", 1)[0] ||
          item.trim() !== item) throw new Error("security.releaseAge.exclude requires exact name@version entries.");
      exceptions.add(item.slice(0, at).toLowerCase() + item.slice(at));
    }
  }
  let policy: MalwarePolicy | undefined;
  if (malware !== undefined) {
    keys(malware, "security.malware", ["enabled", "providers", "action", "refreshHours", "maxAgeHours", "historyDays"]);
    const { enabled, providers = ["osv"], action = "block", refreshHours = 1, maxAgeHours = 24 } = malware;
    if (typeof enabled !== "boolean") throw new Error("security.malware.enabled must be a boolean.");
    if (!Array.isArray(providers) || providers.length !== 1 || providers[0] !== "osv") {
      throw new Error('security.malware.providers must be ["osv"].');
    }
    if (action !== "warn" && action !== "block") throw new Error("Invalid security.malware.action.");
    interval(refreshHours, day / 24, "refreshHours", 1);
    interval(maxAgeHours, day / 24, "maxAgeHours", 1);
    if (maxAgeHours < refreshHours) throw new Error("maxAgeHours must be at least refreshHours.");
    const { historyDays = 30 } = malware;
    interval(historyDays, day, "historyDays", 0);
    if (!Number.isSafeInteger(Date.now() + historyDays * day)) throw new Error("Invalid historyDays.");
    if (enabled) policy = { enabled, providers, action, refreshHours, maxAgeHours, historyDays };
  }
  if (denylist.size || minimumMs || policy) {
    const result: SecurityPolicy = { denylist, minimumMs, exceptions, malware: policy };
    if (options[partialReleaseWaits]) result[partialReleaseWaits] = options[partialReleaseWaits];
    return result;
  }
}

export function publicNpm(registry: URL): boolean {
  return registry.hostname.toLowerCase().replace(/\.$/, "") === "registry.npmjs.org";
}

export type VersionDecision = { block?: SecurityBlock; warning?: string; warnedId?: string };

export function denylistBlock(policy: SecurityPolicy, name: string, version: string): SecurityBlock | undefined {
  const range = policy.denylist.get(name.toLowerCase());
  if (range && (range.raw.trim() === "*" || range.test(version))) {
    return {
      status: 403, code: "MIOPA_DENYLIST_BLOCKED",
      message: `${name}@${version} is blocked by security.denylist (${range.raw}).`
    };
  }
}

export function checkVersion(policy: SecurityPolicy, store: OsvStore | undefined,
  name: string, version: string, time: unknown, now: number): VersionDecision {
  const denied = denylistBlock(policy, name, version);
  if (denied) return { block: denied };
  const malware = checkMalware(policy, store, name, version);
  if (malware.block) return malware;
  const age = checkReleaseAge(policy, name, version, time, now);
  return age.block ? age : malware;
}

export function checkMalware(policy: SecurityPolicy, store: OsvStore | undefined,
  name: string, version: string): VersionDecision {
  const spec = name + "@" + version;
  if (policy.malware) {
    try {
      if (!store) throw new Error("Missing OSV store");
      const id = store.find(name, version);
      if (id) {
        const message = `OSV reports malicious code in ${spec} (${id}).`;
        if (policy.malware.action === "block") return { block: { status: 403, code: "MIOPA_MALWARE_BLOCKED", message } };
        return { warning: message, warnedId: id };
      }
    } catch {
      return { block: { status: 503, code: "MIOPA_OSV_UNAVAILABLE", message: "No current OSV database. Run miopa update-osv." } };
    }
  }
  return {};
}

export function checkReleaseAge(policy: SecurityPolicy, name: string, version: string, time: unknown,
  now: number): VersionDecision & { remainingMs?: number } {
  const spec = name + "@" + version;
  const minimumMs = policy[partialReleaseWaits]?.get(spec) ?? policy.minimumMs;
  if (minimumMs && !policy.exceptions.has(spec)) {
    const stamp = time && typeof time === "object" && Object.hasOwn(time, version)
      ? (time as Record<string, unknown>)[version] : undefined;
    const published = validTimestamp(stamp) ? Date.parse(stamp) : NaN;
    if (!Number.isFinite(published)) {
      return { block: { status: 403, code: "MIOPA_RELEASE_TIME_UNKNOWN", message: `No valid publication time for ${spec}.` } };
    }
    if (now - published < minimumMs) {
      return {
        remainingMs: minimumMs - (now - published),
        block: { status: 403, code: "MIOPA_RELEASE_TOO_NEW", message: `${spec} is inside the release waiting period.` }
      };
    }
  }
  return {};
}
