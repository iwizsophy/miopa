import { loadAllowlist, getPackageEntry, evaluatePackageVersion, hasPassRule, pinnedIntegrity } from "./allowlist";
import type { Allowlist } from "./types";
import type { EffectiveOptions } from "./policy-document";

export async function registryRules(options: EffectiveOptions): Promise<RegistryRules> {
  let local: Allowlist | undefined;
  if (options.mode === "enforce") {
    if (!options.allowlistPath) throw new Error("Enforce mode requires a readable allowlist file.");
    try { local = await loadAllowlist(options.allowlistPath); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") throw new Error("Enforce mode requires a readable allowlist file.");
      throw error;
    }
  }
  return new RegistryRules(local, options.policyAllowlist);
}

// Each list grants versions independently. A pass/range in one list never
// cancels an exact digest in this list or in the other one.
export class RegistryRules {
  private readonly lists: Allowlist[];
  private readonly pinned = new Set<string>();

  constructor(private readonly local?: Allowlist, shared?: Allowlist) {
    this.lists = [local, shared].filter((list): list is Allowlist => !!list);
    for (const list of this.lists) {
      for (const [name, entry] of Object.entries(list.packages)) {
        for (const rule of [...(entry.manual ?? []), ...entry.generated]) {
          if (rule.kind !== "pin" || !rule.integrity) continue;
          this.pinned.add(name);
          if (list === shared) {
            const existing = pinnedIntegrity(local, name, rule.value);
            if (existing && existing !== rule.integrity) throw new Error("Conflicting registry integrity pins.");
          }
        }
      }
    }
  }

  withShared(shared?: Allowlist) { return new RegistryRules(this.local, shared); }

  get enforced() { return this.lists.length > 0; }
  get hasPins() { return this.pinned.size > 0; }
  hasPinnedVersions(name: string) { return this.pinned.has(name); }

  grantsAny(name: string) {
    return this.lists.every(list => {
      const entry = getPackageEntry(list, name);
      return entry?.manual?.length || entry?.generated.length;
    });
  }

  passesAll(name: string) {
    return this.lists.every(list => hasPassRule(getPackageEntry(list, name)));
  }

  match(name: string, version: string): string | undefined {
    const matches = this.lists.map(list => evaluatePackageVersion(list, name, version).matchedRule);
    return matches.includes(undefined) ? undefined : matches.join(" and ");
  }

  pin(name: string, version: string): string | undefined {
    if (this.pinned.has(name)) {
      for (const list of this.lists) {
        const digest = pinnedIntegrity(list, name, version);
        if (digest) return digest;
      }
    }
  }
}

// Different algorithms cannot be compared without the archive. Never
// substitute a matching claim in metadata for verification of the bytes.
export function comparePin(pin: string, integrity: unknown): "match" | "conflict" | "unknown" {
  if (integrity === undefined) return "unknown";
  if (typeof integrity !== "string") return "conflict";
  const prefix = pin.split("-", 1)[0] + "-";
  const tokens = integrity.trim().split(/\s+/).map(token => token.split("?", 1)[0]);
  const comparable = tokens.filter(token => token.startsWith(prefix));
  if (!comparable.length) return "unknown";
  return comparable.every(token => token === pin) ? "match" : "conflict";
}
