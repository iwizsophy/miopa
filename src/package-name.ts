import npa from "npm-package-arg";

const CANONICAL_PACKAGE_NAME_PATTERN = /^(?:@[^/]+\/)?[^/]+$/;

export function isRegistryPackageName(name: unknown): name is string {
  return typeof name === "string" && name.length <= 214 &&
    /^(?:@[a-z0-9._~-]+\/)?[a-z0-9._~-]+$/i.test(name) &&
    !name.split("/").some((part) => part === "." || part === "..");
}

export function isInstallablePackageName(name: unknown): name is string {
  if (!isRegistryPackageName(name) || name === "-") return false;
  try {
    // Use npm's explicit name argument so the input cannot be interpreted as a spec.
    npa.resolve(name, "*");
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EINVALIDPACKAGENAME") return false;
    throw error;
  }
}

function ensureCanonicalPackageName(value: string): string {
  const normalized = value.trim().toLowerCase();
  if (!CANONICAL_PACKAGE_NAME_PATTERN.test(normalized)) {
    throw new Error(`Invalid package name: ${value}`);
  }

  return normalized;
}

export function canonicalizePackageName(value: string): string {
  return ensureCanonicalPackageName(value);
}

export function decodePackageName(value: string): string {
  try {
    return ensureCanonicalPackageName(decodeURIComponent(value));
  } catch (error) {
    throw new Error(`Invalid package encoding: ${value}`);
  }
}

function extractPackageNameFromSegments(segments: string[]): string | null {
  if (segments.length === 0) {
    return null;
  }

  if (segments.length === 1) {
    return decodePackageName(segments[0]);
  }

  if (segments.length === 2 && segments[0].startsWith("@")) {
    return canonicalizePackageName(
      `${decodeURIComponent(segments[0])}/${decodeURIComponent(segments[1])}`
    );
  }

  return null;
}

export function extractMetadataPackageName(pathname: string): string | null {
  if (!pathname.startsWith("/") || pathname === "/" || pathname.startsWith("/-/")) {
    return null;
  }

  const segments = pathname.slice(1).split("/").filter(Boolean);
  return extractPackageNameFromSegments(segments);
}

export function extractTarballPackageName(pathname: string): string | null {
  const tarballSeparatorIndex = pathname.indexOf("/-/");
  if (tarballSeparatorIndex <= 0 || !pathname.endsWith(".tgz")) {
    return null;
  }

  const packagePath = pathname.slice(1, tarballSeparatorIndex);
  return extractPackageNameFromSegments(packagePath.split("/").filter(Boolean));
}

export function extractRequestPackageName(pathname: string): string | null {
  return extractTarballPackageName(pathname) ?? extractMetadataPackageName(pathname);
}

export function encodeMetadataRequestPath(packageName: string): string {
  return packageName.startsWith("@")
    ? `/${packageName.replaceAll("/", "%2F")}`
    : `/${packageName}`;
}
