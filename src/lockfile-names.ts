import semver from "semver";

export function derivePackageNameFromPackagePath(packagePath: string): string | undefined {
  if (!packagePath.includes("node_modules/")) {
    return undefined;
  }

  const pathSegments = packagePath.split("node_modules/").filter(Boolean);
  const packageName = pathSegments[pathSegments.length - 1];
  return packageName?.trim() || undefined;
}

function stripTrailingPeerSuffix(reference: string): string {
  let nextReference = reference.trim();
  while (true) {
    const match = nextReference.match(/\([^()]+\)$/);
    if (!match) {
      return nextReference;
    }

    nextReference = nextReference.slice(0, match.index).trimEnd();
  }
}

export function extractPackageNameFromPnpmPackageKey(reference: string): string | undefined {
  const normalizedReference = stripTrailingPeerSuffix(reference).replace(/^\//, "");
  const slashSegments = normalizedReference.split("/");
  if (slashSegments[0]?.startsWith("@")) {
    const scopedVersion = slashSegments[2];
    if (scopedVersion && semver.valid(scopedVersion)) {
      return `${slashSegments[0]}/${slashSegments[1]}`;
    }
  } else {
    const unscopedVersion = slashSegments[1];
    if (unscopedVersion && semver.valid(unscopedVersion)) {
      return slashSegments[0];
    }
  }

  const versionSeparator = normalizedReference.lastIndexOf("@");
  if (versionSeparator > 0) {
    const version = normalizedReference.slice(versionSeparator + 1);
    if (semver.valid(version)) {
      return normalizedReference.slice(0, versionSeparator);
    }
  }

  return undefined;
}
