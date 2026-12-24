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

function validateRules(allowlist: Allowlist): void {
  for (const [packageName, entry] of Object.entries(allowlist.packages)) {
    canonicalizePackageName(packageName);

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
  const raw = JSON.parse(text) as unknown;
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
  existingAllowlist?: Allowlist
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

  const sortedPackages: Allowlist["packages"] = {};
  for (const packageName of sortedPackageNames) {
    const existingEntry = root.packages[packageName];
    const generatedVersions = [...(observedVersions.get(packageName) ?? new Set<string>())].sort(
      compareVersions
    );
    const generated: PinRule[] = generatedVersions.map((version) => ({
      kind: "pin",
      value: version
    }));

    sortedPackages[packageName] = {
      ...(existingEntry ?? {}),
      generated
    };

    if (!sortedPackages[packageName].generated) {
      sortedPackages[packageName].generated = [];
    }
  }

  return {
    ...root,
    $schema: root.$schema ?? "./miopa.allowlist.schema.json",
    packages: sortedPackages
  };
}

export function sortManualRules(rules: ManualRule[] | undefined): ManualRule[] | undefined {
  if (!rules) {
    return undefined;
  }

  return [...rules];
}
