import { parsePolicyJson } from "./policy-json";
import Ajv2020, { type ErrorObject, type ValidateFunction } from "ajv/dist/2020";
import semver from "semver";
import { readFile } from "node:fs/promises";
import path from "node:path";

import type {
  AllowDecision,
  Allowlist,
  AllowlistPackageEntry,
  AllowlistRule,
  ManualRule,
  PinRule
} from "./types";
import { canonicalizePackageName } from "./package-name";

const ajv = new Ajv2020({
  allErrors: true,
  allowUnionTypes: true
});

let validateAllowlistCache: ValidateFunction<Allowlist> | undefined;

async function getAllowlistValidator(): Promise<ValidateFunction<Allowlist>> {
  if (validateAllowlistCache) {
    return validateAllowlistCache;
  }

  const schemaPath = path.resolve(__dirname, "..", "miopa.allowlist.schema.json");
  const schema = JSON.parse(await readFile(schemaPath, "utf8")) as object;
  validateAllowlistCache = ajv.compile<Allowlist>(schema);
  return validateAllowlistCache;
}

// A reviewed pin binds exactly one digest. Lockfile SRI lists are reduced
// to a single canonical digest before being offered for review.
export function isPinIntegrity(value: unknown): value is string {
  if (typeof value !== "string") return false;
  const match = /^sha(256|384|512)-([A-Za-z0-9+/]{43,86}={0,2})$/.exec(value);
  if (!match) return false;
  const bytes = Buffer.from(match[2], "base64");
  return bytes.length * 8 === Number(match[1]) && bytes.toString("base64") === match[2];
}

export class PinConflictError extends Error {
  constructor(readonly key: string, message: string) { super(message); }
}

function approvedDigests(name: string, entry: AllowlistPackageEntry): Map<string, string> {
  const approvals = new Map<string, string>();
  for (const rule of [...(entry.manual ?? []), ...entry.generated]) {
    if (!Object.hasOwn(rule, "integrity")) continue;
    if (rule.kind !== "pin" || !isPinIntegrity(rule.integrity)) {
      throw new Error("Invalid integrity for " + name + ". Expected one SHA-256, SHA-384 or SHA-512 SRI on a pin.");
    }
    if (canonicalizePackageName(name) !== name || rule.value.trim() !== rule.value ||
        semver.valid(rule.value) !== rule.value.split("+", 1)[0]) {
      throw new Error("An integrity pin requires a canonical package name and exact version.");
    }
    const previous = approvals.get(rule.value);
    if (previous && previous !== rule.integrity) {
      throw new Error("Conflicting integrity pins for " + name + "@" + rule.value);
    }
    approvals.set(rule.value, rule.integrity);
  }
  return approvals;
}

export function pinnedIntegrity(allowlist: Allowlist | undefined, name: string, version: string): string | undefined {
  const entry = getPackageEntry(allowlist, name);
  if (!entry) return;
  // A range, pass or digest-free pin may match first but cannot erase the
  // exact version's digest. Conflicting pins were rejected while loading.
  for (const rule of entry.manual ?? []) {
    if (rule.kind === "pin" && rule.value === version && rule.integrity) return rule.integrity;
  }
  return entry.generated.find(rule => rule.value === version && rule.integrity)?.integrity;
}

function validateRules(allowlist: Allowlist): void {
  for (const [packageName, entry] of Object.entries(allowlist.packages)) {
    canonicalizePackageName(packageName);
    approvedDigests(packageName, entry);

    for (const rule of [...(entry.manual ?? []), ...entry.generated]) {
      if ((rule.kind === "pin" || rule.kind === "range") && !rule.value) {
        throw new Error(`Rule for ${packageName} is missing a value.`);
      }

      if (rule.kind === "pin" && !semver.valid(rule.value)) {
        throw new Error(`Invalid pin version for ${packageName}: ${rule.value}`);
      }

      if (rule.kind === "range" && !semver.validRange(rule.value)) {
        throw new Error(`Invalid semver range for ${packageName}: ${rule.value}`);
      }
    }
  }
}

export async function loadAllowlist(filePath: string): Promise<Allowlist> {
  return parseAllowlist(await readFile(filePath, "utf8"));
}

export async function parseAllowlist(text: string): Promise<Allowlist> {
  const raw = parsePolicyJson(text);
  const validate = await getAllowlistValidator();
  if (!validate(raw)) {
    const details = validate.errors
      ?.map((error: ErrorObject) => error.message)
      .join(", ");
    throw new Error(`Allowlist validation failed: ${details ?? "unknown error"}`);
  }

  validateRules(raw);
  return raw;
}

export function getPackageEntry(
  allowlist: Allowlist | undefined,
  packageName: string
): AllowlistPackageEntry | undefined {
  if (!allowlist) {
    return undefined;
  }

  const name = canonicalizePackageName(packageName);
  return Object.hasOwn(allowlist.packages, name) ? allowlist.packages[name] : undefined;
}

export function hasPassRule(entry: AllowlistPackageEntry | undefined): boolean {
  return Boolean(entry?.manual?.some((rule) => rule.kind === "pass"));
}

export function evaluatePackageVersion(
  allowlist: Allowlist | undefined,
  packageName: string,
  version: string
): AllowDecision {
  const normalizedPackageName = canonicalizePackageName(packageName);
  const entry = getPackageEntry(allowlist, normalizedPackageName);
  if (!allowlist || !entry) {
    return {
      allowed: false,
      packageName: normalizedPackageName
    };
  }

  if (pinnedIntegrity(allowlist, normalizedPackageName, version)) {
    return { allowed: true, matchedRule: "pin:" + version, matchedRuleKind: "pin", packageName: normalizedPackageName };
  }
  const rules: AllowlistRule[] = [...(entry.manual ?? []), ...entry.generated];
  for (const rule of rules) {
    if (rule.kind === "pass") {
      return {
        allowed: true,
        matchedRule: "pass",
        matchedRuleKind: "pass",
        packageName: normalizedPackageName
      };
    }

    if (rule.kind === "pin" && rule.value === version) {
      return {
        allowed: true,
        matchedRule: `pin:${rule.value}`,
        matchedRuleKind: "pin",
        packageName: normalizedPackageName
      };
    }

    if (rule.kind === "range" && semver.satisfies(version, rule.value)) {
      return {
        allowed: true,
        matchedRule: `range:${rule.value}`,
        matchedRuleKind: "range",
        packageName: normalizedPackageName
      };
    }
  }

  return {
    allowed: false,
    packageName: normalizedPackageName
  };
}

export function collectAllowedVersions(
  allowlist: Allowlist | undefined,
  packageName: string,
  versions: string[]
): {
  allowedVersions: string[];
  hasPass: boolean;
} {
  const entry = getPackageEntry(allowlist, packageName);
  const pass = hasPassRule(entry);
  if (!allowlist) {
    return {
      allowedVersions: [],
      hasPass: false
    };
  }

  if (pass) {
    return {
      allowedVersions: versions,
      hasPass: true
    };
  }

  return {
    allowedVersions: versions.filter((version) =>
      evaluatePackageVersion(allowlist, packageName, version).allowed
    ),
    hasPass: false
  };
}

function compareVersions(left: string, right: string): number {
  if (semver.valid(left) && semver.valid(right)) {
    return semver.compare(left, right);
  }

  return left.localeCompare(right);
}

export function buildGeneratedAllowlist(
  observedVersions: Map<string, Set<string>>,
  existingAllowlist?: Allowlist,
  integrities: ReadonlyMap<string, string> = new Map()
): Allowlist {
  const root: Allowlist = existingAllowlist
    ? structuredClone(existingAllowlist)
    : {
        $schema: "./miopa.allowlist.schema.json",
        packages: {}
      };

  const packageNames = new Set<string>([
    ...Object.keys(root.packages),
    ...observedVersions.keys()
  ]);
  const sortedPackageNames = [...packageNames].sort((left, right) => left.localeCompare(right));

  const sortedPackages: Allowlist["packages"] = Object.create(null);
  for (const packageName of sortedPackageNames) {
    const existing = Object.hasOwn(root.packages, packageName) ? root.packages[packageName] : undefined;
    const approved = existing ? approvedDigests(packageName, existing) : new Map<string, string>();
    const versions = new Set(observedVersions.get(packageName));
    const previous = new Map<string, PinRule>();
    for (const rule of existing?.generated ?? []) {
      previous.set(rule.value, { ...previous.get(rule.value), ...rule });
      // Removing the hash while a broader manual rule still allows the same
      // version would weaken the policy on a partial log or lockfile refresh.
      if (rule.integrity && existing?.manual?.some(manual => manual.kind === "pass" ||
          (manual.kind === "range" ? semver.satisfies(rule.value, manual.value) : manual.value === rule.value))) {
        versions.add(rule.value);
      }
    }
    const generated = [...versions].sort(compareVersions).map((version): PinRule => {
      const key = packageName + "@" + version;
      const digest = integrities.get(key);
      const approvedDigest = approved.get(version);
      if (digest !== undefined && approvedDigest !== undefined && digest !== approvedDigest) {
        throw new PinConflictError(key, "Lockfile integrity differs from the approved pin for " + key + ". Review the archive before changing the pin.");
      }
      return { ...previous.get(version), kind: "pin", value: version, ...(digest !== undefined && { integrity: digest }) };
    });
    sortedPackages[packageName] = { ...existing, generated };
  }
  root.$schema ??= "./miopa.allowlist.schema.json";
  root.packages = sortedPackages;
  validateRules(root);
  return root;
}

export function sortManualRules(rules: ManualRule[] | undefined): ManualRule[] | undefined {
  if (!rules) {
    return undefined;
  }

  return [...rules];
}
