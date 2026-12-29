import os from "node:os";
import path from "node:path";
import { readFile } from "node:fs/promises";

import type { NpmAuthEntry, NpmConfig } from "./types";

const DEFAULT_REGISTRY = "https://registry.npmjs.org/";

type LoadNpmConfigOptions = {
  ignoredRegistries?: string[];
  upstreamRegistry?: string;
  credentialVariables?: Set<string>;
};

type MutableNpmConfig = {
  defaultRegistry?: string;
  scopeRegistries: Record<string, string>;
  authEntries: Map<string, NpmAuthEntry>;
  credentialVariables?: Set<string>;
};

export function normalizeRegistryUrl(value: string): string {
  const url = URL.canParse(value) ? new URL(value) : undefined;
  if (!url || !/^https?:$/.test(url.protocol) || url.username || url.password || url.search || url.hash) {
    throw new Error("Expected an HTTP(S) registry base URL without credentials, query or fragment.");
  }
  if (!url.pathname.endsWith("/")) {
    url.pathname = `${url.pathname}/`;
  }

  return url.toString();
}

function normalizeRegistryKey(value: string): string {
  if (value.startsWith("//")) {
    const url = new URL(`https:${value}`);
    return `${url.host}${url.pathname}`;
  }

  if (value.startsWith("http://") || value.startsWith("https://")) {
    const url = new URL(value);
    return `${url.host}${url.pathname}`;
  }

  throw new Error("Invalid registry authentication key in .npmrc.");
}

function buildIgnoredRegistryState(ignoredRegistries: string[] | undefined): {
  registryKeys: Set<string>;
  registryUrls: Set<string>;
} {
  const registryKeys = new Set<string>();
  const registryUrls = new Set<string>();

  for (const registry of ignoredRegistries ?? []) {
    const normalizedUrl = normalizeRegistryUrl(registry);
    registryUrls.add(new URL(normalizedUrl).origin);
    registryKeys.add(normalizeRegistryKey(normalizedUrl));
  }

  return {
    registryKeys,
    registryUrls
  };
}

function setAuthProperty(
  config: MutableNpmConfig,
  registryKey: string,
  property: keyof NpmAuthEntry,
  value: string | boolean
): void {
  const normalizedRegistryKey = normalizeRegistryKey(registryKey);
  const entry = config.authEntries.get(normalizedRegistryKey) ?? {
    registryKey: normalizedRegistryKey
  };
  (entry as Record<string, unknown>)[property] = value;
  config.authEntries.set(normalizedRegistryKey, entry);
}

function expandNpmrcValue(value: string, credentialVariables?: Set<string>): string {
  return value.replace(/\$\{([a-zA-Z_][a-zA-Z_0-9]*)(\?)?\}/g, (_, key: string, optional?: string) => {
    credentialVariables?.add(key.toLowerCase());
    const replacement = process.env[key];
    if (replacement !== undefined || optional) return replacement ?? "";
    throw new Error(`Missing environment variable ${key} used in .npmrc.`);
  });
}

function parseLine(
  config: MutableNpmConfig,
  line: string,
  ignoredRegistries: {
    registryKeys: Set<string>;
    registryUrls: Set<string>;
  }
): void {
  const trimmed = line.trim();
  if (!trimmed || trimmed.startsWith("#") || trimmed.startsWith(";")) {
    return;
  }

  const separatorIndex = trimmed.indexOf("=");
  if (separatorIndex <= 0) {
    return;
  }

  const key = trimmed.slice(0, separatorIndex).trim();
  const value = trimmed.slice(separatorIndex + 1).trim();

  if (key === "registry") {
    const normalizedRegistryUrl = normalizeRegistryUrl(expandNpmrcValue(value));
    if (!ignoredRegistries.registryUrls.has(new URL(normalizedRegistryUrl).origin)) {
      config.defaultRegistry = normalizedRegistryUrl;
    }
    return;
  }

  if (key.endsWith(":registry") && key.startsWith("@")) {
    const normalizedRegistryUrl = normalizeRegistryUrl(expandNpmrcValue(value));
    if (!ignoredRegistries.registryUrls.has(new URL(normalizedRegistryUrl).origin)) {
      const scope = key.slice(0, key.indexOf(":")).toLowerCase();
      config.scopeRegistries[scope] = normalizedRegistryUrl;
    }
    return;
  }

  const properties = { _authToken: "token", _auth: "auth", username: "username", _password: "password" } as const;
  const colon = key.lastIndexOf(":");
  const field = key.slice(colon + 1);
  if (colon < 0 || !Object.hasOwn(properties, field)) return;
  const registryKey = key.slice(0, colon);
  const normalized = normalizeRegistryKey(registryKey);
  if (![...ignoredRegistries.registryKeys].some(base => normalized.startsWith(base))) {
    setAuthProperty(config, registryKey, properties[field as keyof typeof properties], expandNpmrcValue(value, config.credentialVariables));
  }
}

async function mergeNpmrcInto(
  config: MutableNpmConfig,
  filePath: string,
  ignoredRegistries: {
    registryKeys: Set<string>;
    registryUrls: Set<string>;
  }
): Promise<void> {
  let content: string;
  try { content = await readFile(filePath, "utf8"); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw error;
  }
  for (const line of content.split(/\r?\n/)) {
    parseLine(config, line, ignoredRegistries);
  }
}

export async function loadNpmConfig(
  cwd: string,
  options?: LoadNpmConfigOptions
): Promise<NpmConfig> {
  const config: MutableNpmConfig = {
    scopeRegistries: {},
    credentialVariables: options?.credentialVariables,
    authEntries: new Map<string, NpmAuthEntry>()
  };
  const ignoredRegistries = buildIgnoredRegistryState(options?.ignoredRegistries);

  await mergeNpmrcInto(config, path.join(os.homedir(), ".npmrc"), ignoredRegistries);
  await mergeNpmrcInto(config, path.join(cwd, ".npmrc"), ignoredRegistries);

  if (options?.upstreamRegistry) {
    config.defaultRegistry = normalizeRegistryUrl(options.upstreamRegistry);
  }

  return {
    defaultRegistry: config.defaultRegistry ?? DEFAULT_REGISTRY,
    scopeRegistries: config.scopeRegistries,
    authEntries: [...config.authEntries.values()]
  };
}

export function resolveRegistryForPackage(npmConfig: NpmConfig, packageName: string): URL {
  const scope = packageName.startsWith("@") ? packageName.slice(0, packageName.indexOf("/")) : null;
  const registry = scope && (npmConfig.scopeRegistries[scope] ?? npmConfig.scopeRegistries[scope.toLowerCase()]);
  return new URL(registry || npmConfig.defaultRegistry);
}

function getRegistryLookupKey(url: URL): string {
  const pathname = url.pathname.endsWith("/") ? url.pathname : `${url.pathname}/`;
  return `${url.host}${pathname}`;
}

export function resolveAuthorizationHeader(npmConfig: NpmConfig, url: URL): string | undefined {
  const requestKey = getRegistryLookupKey(url);
  const matchingEntry = [...npmConfig.authEntries]
    .filter((entry) => requestKey.startsWith(entry.registryKey.endsWith("/") ? entry.registryKey : `${entry.registryKey}/`))
    .sort((left, right) => right.registryKey.length - left.registryKey.length)[0];

  if (!matchingEntry) {
    return undefined;
  }

  if (matchingEntry.token) {
    return `Bearer ${matchingEntry.token}`;
  }

  if (matchingEntry.auth) {
    return `Basic ${matchingEntry.auth}`;
  }

  if (matchingEntry.username && matchingEntry.password) {
    const decodedPassword = Buffer.from(matchingEntry.password, "base64").toString("utf8");
    const encodedCredentials = Buffer.from(
      `${matchingEntry.username}:${decodedPassword}`,
      "utf8"
    ).toString("base64");
    return `Basic ${encodedCredentials}`;
  }

  return undefined;
}
