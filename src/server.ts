import Fastify, { type FastifyInstance, type FastifyReply, type FastifyRequest } from "fastify";
import { createHash, randomUUID } from "node:crypto";
import path from "node:path";
import semver from "semver";

import { managedRuntime } from "./policy-runtime";
import type { EffectiveOptions } from "./policy-document";
import { comparePin, registryRules, type RegistryRules } from "./registry-rules";
import { checkVersion, publicNpm, securityPolicy, type SecurityBlock } from "./security-policy";
import { registryMetadata } from "./registry-metadata";
import { openOsvStore } from "./osv-store";
import { AuditLogger, NoopAuditLogger } from "./logger";
import { loadLocalPackages, localTarballMarker, readRegularFile, type LocalArchive } from "./local-packages";
import { syncGitHubReleases } from "./release-sync";
import {
  fetchFromAssignedRegistry, hasInvalidArchiveMarker, loadRegistryRouting, matchPackageSource, packageNameForRouting,
  RegistrySourceError, registryTarballMarker, registryTarballPath, standardTarballPath, standardTarballVersion
} from "./package-sources";
import {
  resolveAuthorizationHeader,
  resolveRegistryForPackage
} from "./npmrc";
import {
  encodeMetadataRequestPath,
  extractMetadataPackageName,
  extractRequestPackageName,
  extractTarballPackageName
} from "./package-name";
import type {
  AuditEvent,
  NpmConfig,
  RuntimeContext,
  StartCommandOptions
} from "./types";

type JsonObject = Record<string, unknown>;

type TarballResolution = {
  integrity?: unknown;
  packageName: string;
  tarballUrl: string;
  version: string;
};

function buildRequestId(): string {
  return `req_${randomUUID()}`;
}

function getRequestUserAgent(request: FastifyRequest): string | null {
  const header = request.headers["user-agent"];
  if (Array.isArray(header)) {
    return header.join(", ");
  }

  return header ?? null;
}

function getRequestPath(request: FastifyRequest): string {
  return request.raw.url ?? request.url;
}

function splitHeaderValues(headerValue: string, separator: string): string[] {
  const values: string[] = [];
  let current = "";
  let inQuotes = false;

  for (const character of headerValue) {
    if (character === "\"") {
      inQuotes = !inQuotes;
      current += character;
      continue;
    }

    if (character === separator && !inQuotes) {
      const value = current.trim();
      if (value.length > 0) {
        values.push(value);
      }
      current = "";
      continue;
    }

    current += character;
  }

  const lastValue = current.trim();
  if (lastValue.length > 0) {
    values.push(lastValue);
  }

  return values;
}

function getFirstHeaderValue(header: string | string[] | undefined): string | undefined {
  if (Array.isArray(header)) {
    return header.find((value) => value.trim().length > 0);
  }

  return header?.trim() ? header.trim() : undefined;
}

function getFirstForwardedToken(header: string | string[] | undefined): string | undefined {
  const value = getFirstHeaderValue(header);
  if (!value) {
    return undefined;
  }

  return splitHeaderValues(value, ",")[0];
}

function getFirstProxyHopValue(header: string | string[] | undefined): string | undefined {
  const value = getFirstHeaderValue(header);
  if (!value) {
    return undefined;
  }

  return value.split(",")[0]?.trim() || undefined;
}

function unquoteHeaderValue(value: string): string {
  if (value.startsWith("\"") && value.endsWith("\"")) {
    return value.slice(1, -1);
  }

  return value;
}

function parseForwardedOrigin(header: string | string[] | undefined): {
  host?: string;
  proto?: string;
} {
  const firstForwardedEntry = getFirstForwardedToken(header);
  if (!firstForwardedEntry) {
    return {};
  }

  const origin: {
    host?: string;
    proto?: string;
  } = {};

  for (const parameter of splitHeaderValues(firstForwardedEntry, ";")) {
    const separatorIndex = parameter.indexOf("=");
    if (separatorIndex === -1) {
      continue;
    }

    const name = parameter.slice(0, separatorIndex).trim().toLowerCase();
    const value = unquoteHeaderValue(parameter.slice(separatorIndex + 1).trim());
    if (!value) {
      continue;
    }

    if (name === "host" && !origin.host) {
      origin.host = value;
    }

    if (name === "proto" && !origin.proto) {
      origin.proto = value;
    }
  }

  return origin;
}

function getRequestOrigin(request: FastifyRequest): string {
  const forwardedOrigin = parseForwardedOrigin(request.headers.forwarded);
  const protocol =
    forwardedOrigin.proto ||
    getFirstProxyHopValue(request.headers["x-forwarded-proto"]) ||
    request.protocol ||
    "http";
  const hostHeader =
    forwardedOrigin.host ||
    getFirstProxyHopValue(request.headers["x-forwarded-host"]) ||
    request.headers.host;
  if (!hostHeader) {
    throw new Error("Missing Host header.");
  }

  return `${protocol}://${hostHeader}`;
}

function getMetadataRequestedSpec(_request: FastifyRequest, _packageName: string): string | null {
  // npm/pnpm/npx metadata fetches currently do not expose the original semver/tag selector.
  // Keep this explicit so logs distinguish "unknown selector" from a concrete requested version.
  return null;
}

function buildProxyRequestHeaders(
  request: FastifyRequest,
  authorizationHeader?: string
): Headers {
  const headers = new Headers();
  const localHeaders = new Set([
    "host", "content-length", "connection", "keep-alive", "transfer-encoding", "upgrade", "te", "trailer",
    "authorization", "proxy-authorization", "proxy-connection", "cookie", "npm-otp", "npm-scope", "referer", "forwarded",
    ...(request.headers.connection ?? "").toLowerCase().split(",").map(name => name.trim())
  ]);
  for (const [name, value] of Object.entries(request.headers)) {
    if (value === undefined) {
      continue;
    }

    const normalizedName = name.toLowerCase();
    if (localHeaders.has(normalizedName) || normalizedName.startsWith("x-forwarded-")) {
      continue;
    }

    headers.set(normalizedName, Array.isArray(value) ? value.join(", ") : value);
  }

  if (authorizationHeader) {
    headers.set("authorization", authorizationHeader);
  }

  return headers;
}

function copyResponseHeaders(
  reply: FastifyReply,
  upstreamHeaders: Headers,
  options?: {
    skipContentEncoding?: boolean;
    skipContentLength?: boolean;
    skipHeaders?: string[];
  }
): void {
  const skippedHeaders = new Set(
    (options?.skipHeaders ?? []).map((headerName) => headerName.toLowerCase())
  );
  for (const [name, value] of upstreamHeaders.entries()) {
    const normalizedName = name.toLowerCase();
    if (
      normalizedName === "connection" ||
      normalizedName === "transfer-encoding" ||
      (options?.skipContentLength && normalizedName === "content-length") ||
      (options?.skipContentEncoding && normalizedName === "content-encoding") ||
      skippedHeaders.has(normalizedName)
    ) {
      continue;
    }

    reply.header(name, value);
  }
}

function hasEncodedBody(headers: Headers): boolean {
  return headers.has("content-encoding");
}

function getDecodedBodyHeaderCopyOptions(headers: Headers): {
  skipContentEncoding: boolean;
  skipContentLength: boolean;
  skipHeaders: string[];
} {
  return {
    skipContentEncoding: hasEncodedBody(headers),
    skipContentLength: true,
    skipHeaders: hasEncodedBody(headers) ? ["content-md5", "digest", "etag"] : []
  };
}

async function sendResponseBody(reply: FastifyReply, response: Response): Promise<void> {
  if (!response.body) {
    reply.send("");
    return;
  }

  reply.send(Buffer.from(await response.arrayBuffer()));
}

function logEvent(runtime: RuntimeContext, event: Omit<AuditEvent, "timestamp">): void {
  runtime.logger.log({
    ...event,
    timestamp: new Date().toISOString()
  });
}

function sendMiopaError(
  reply: FastifyReply,
  requestId: string,
  options: StartCommandOptions,
  statusCode: 400 | 403 | 404 | 502 | 503,
  code:
    | SecurityBlock["code"]
    | "MIOPA_INVALID_REQUEST"
    | "MIOPA_INVALID_TARBALL_REQUEST"
    | "MIOPA_TARBALL_BLOCKED"
    | "MIOPA_LOCAL_TARBALL_NOT_FOUND"
    | "MIOPA_LOCAL_PACKAGE_NOT_FOUND"
    | "MIOPA_SOURCE_RESTRICTED"
    | "MIOPA_SOURCE_UNAVAILABLE"
    | "MIOPA_POLICY_UNAVAILABLE"
    | "MIOPA_INTEGRITY_MISMATCH",
  error: string,
  message: string
): void {
  if (options.exposeRequestIdHeader) {
    reply.header("x-miopa-request-id", requestId);
  }

  reply.code(statusCode).send({
    code,
    error,
    message,
    statusCode
  });
}

function denyVersion(
  request: FastifyRequest, reply: FastifyReply, runtime: RuntimeContext, requestId: string,
  registry: URL, name: string, version: string | null, block: SecurityBlock
): void {
  reply.header("cache-control", "no-store");
  sendMiopaError(reply, requestId, runtime.options, block.status, block.code,
    block.status === 503 ? "unavailable" : "blocked", block.message);
  logEvent(runtime, {
    event: version === null ? "metadata_blocked" : "tarball_blocked",
    package: name, version, mode: runtime.mode, requestId,
    requestPath: new URL(getRequestPath(request), "http://miopa.local").pathname,
    requestedSpec: version, statusCode: block.status, userAgent: getRequestUserAgent(request),
    upstream: registry.origin, reason: block.message
  });
}

function resolveProxyTarballPathname(tarballUrl: string, registryUrl: URL): string {
  const upstreamUrl = new URL(tarballUrl);
  if (extractTarballPackageName(upstreamUrl.pathname)) {
    return upstreamUrl.pathname;
  }

  if (upstreamUrl.origin !== registryUrl.origin || registryUrl.pathname === "/") {
    return upstreamUrl.pathname;
  }

  const registryBasePath = registryUrl.pathname.endsWith("/")
    ? registryUrl.pathname
    : `${registryUrl.pathname}/`;
  if (!upstreamUrl.pathname.startsWith(registryBasePath)) {
    return upstreamUrl.pathname;
  }

  const strippedPathname = `/${upstreamUrl.pathname.slice(registryBasePath.length)}`;
  return extractTarballPackageName(strippedPathname) ? strippedPathname : upstreamUrl.pathname;
}

function rewriteTarballUrl(request: FastifyRequest, registryUrl: URL, tarballUrl: string): string {
  const upstreamUrl = new URL(tarballUrl);
  const target = new URL(getRequestOrigin(request));
  target.pathname = resolveProxyTarballPathname(tarballUrl, registryUrl);
  target.search = upstreamUrl.search;
  return target.href;
}

function cloneVersionRecord(
  request: FastifyRequest,
  registryUrl: URL,
  versionRecord: JsonObject,
  versionPath?: string
): JsonObject {
  const nextRecord = structuredClone(versionRecord);
  const dist = nextRecord.dist;
  if (dist && typeof dist === "object" && typeof (dist as JsonObject).tarball === "string") {
    (dist as JsonObject).tarball = versionPath
      ? new URL(versionPath, getRequestOrigin(request)).href
      : rewriteTarballUrl(request, registryUrl, (dist as JsonObject).tarball as string);
  }

  return nextRecord;
}

function pinMismatch(name: string, version: string): SecurityBlock {
  return { status: 403, code: "MIOPA_PIN_MISMATCH", message: name + "@" + version + " conflicts with its integrity pin." };
}

function buildMetadataPayload(
  request: FastifyRequest,
  registryUrl: URL,
  upstreamMetadata: JsonObject,
  packageName: string,
  runtime: RuntimeContext,
  assignedRegistry: boolean
): {
  allowedCount: number;
  matchedRule?: string;
  payload: JsonObject;
  block?: SecurityBlock;
  note?: string;
} {
  const { rules, security, osv } = runtime;
  const nextMetadata = structuredClone(upstreamMetadata);
  const versions = (upstreamMetadata.versions ?? {}) as Record<string, JsonObject>;
  const availableVersions = Object.keys(versions);
  const pass = rules.enforced && rules.passesAll(packageName);
  let block: SecurityBlock | undefined;
  const candidates = availableVersions.filter(version => {
    if (rules.enforced && !rules.match(packageName, version)) return false;
    const pin = rules.pin(packageName, version);
    if (pin && comparePin(pin, (versions[version].dist as JsonObject | undefined)?.integrity) === "conflict") {
      block ??= pinMismatch(packageName, version);
      if (nextMetadata.time && typeof nextMetadata.time === "object") delete (nextMetadata.time as JsonObject)[version];
      return false;
    }
    return true;
  });
  let warning: string | undefined;
  let allowedVersions = candidates;
  if (security && publicNpm(registryUrl)) {
    const now = Date.now();
    allowedVersions = [];
    for (const version of candidates) {
      const decision = checkVersion(security, osv, packageName, version, upstreamMetadata.time, now);
      if (decision.block?.status === 503) {
        // An expired snapshot invalidates the whole public list, even if local archives can still be served.
        return {
          allowedCount: 0, block: decision.block, note: decision.block.message,
          payload: { name: packageName, versions: {}, "dist-tags": {} }
        };
      }
      if (decision.block) {
        block ??= decision.block;
        const times = nextMetadata.time;
        if (times && typeof times === "object") delete (times as JsonObject)[version];
        continue;
      }
      warning ??= decision.warning;
      allowedVersions.push(version);
    }
  }
  const allowedVersionSet = new Set(allowedVersions);

  // Bind every sibling of a pinned release to its own URL. A registry
  // alias can move between the metadata request and the subsequent GET.
  const versionPath = assignedRegistry ? registryTarballPath :
    rules.hasPinnedVersions(packageName) ? standardTarballPath : undefined;
  const nextVersions: Record<string, JsonObject> = {};
  for (const version of availableVersions) {
    if (!allowedVersionSet.has(version)) {
      continue;
    }

    nextVersions[version] = cloneVersionRecord(request, registryUrl, versions[version],
      versionPath?.(packageName, version));
    const pin = rules.pin(packageName, version);
    const dist = nextVersions[version].dist;
    if (pin && dist && typeof dist === "object") (dist as JsonObject).integrity = pin;
  }

  nextMetadata.versions = nextVersions;

  const upstreamDistTags = ((upstreamMetadata["dist-tags"] ?? {}) as Record<string, string>) ?? {};
  const preserveTags = !rules.enforced || pass;
  if (preserveTags && !block) {
    nextMetadata["dist-tags"] = structuredClone(upstreamDistTags);
    return {
      allowedCount: allowedVersions.length,
      matchedRule: pass ? "pass" : undefined,
      note: warning,
      payload: nextMetadata
    };
  }

  const filteredTags: Record<string, string> = {};
  for (const [tagName, resolvedVersion] of Object.entries(upstreamDistTags)) {
    if (tagName === "latest") {
      continue;
    }

    if (allowedVersionSet.has(resolvedVersion)) {
      filteredTags[tagName] = resolvedVersion;
    }
  }

  if (allowedVersions.length > 0) {
    const sorted = allowedVersions.filter(v => semver.valid(v)).sort(semver.rcompare);
    const latest = preserveTags && allowedVersionSet.has(upstreamDistTags.latest)
      ? upstreamDistTags.latest
      : block ? sorted.find(v => !semver.prerelease(v)) : sorted[0];
    if (latest) filteredTags.latest = latest;
  }
  nextMetadata["dist-tags"] = filteredTags;
  return {
    allowedCount: allowedVersions.length,
    matchedRule: pass ? "pass" : undefined,
    block, note: block?.message ?? warning,
    payload: nextMetadata
  };
}

function buildUpstreamUrl(baseUrl: URL, pathname: string, search: string): URL {
  const upstream = new URL(baseUrl);
  upstream.pathname += pathname.slice(1);
  upstream.search = search;
  return upstream;
}

function mergeLocalVersions(
  metadata: JsonObject,
  localVersions: Map<string, LocalArchive>,
  upstreamTags: Record<string, string>,
  origin: string
): void {
  const versions = metadata.versions as Record<string, JsonObject>;
  for (const [version, archive] of localVersions) {
    versions[version] = {
      ...archive.manifest,
      dist: { integrity: archive.integrity, tarball: new URL(archive.pathname, origin).href }
    };
  }
  const visibleTags = Object.entries(upstreamTags).filter(([, version]) => Object.hasOwn(versions, version));
  const sorted = Object.keys(versions).filter((version) => semver.valid(version)).sort(semver.rcompare);
  metadata["dist-tags"] = {
    ...Object.fromEntries(visibleTags),
    latest: sorted.find((version) => !semver.prerelease(version)) ?? sorted[0]
  };
}

async function readRegistryMetadata(
  response: Response, packageName: string, registry: URL, runtime: RuntimeContext, assigned?: URL
): Promise<JsonObject> {
  const pinned = runtime.rules.hasPinnedVersions(packageName);
  const checked = assigned || runtime.rules.enforced || (runtime.security && publicNpm(registry));
  try {
    const metadata = registryMetadata(await response.json(), checked ? packageName : undefined, Boolean(assigned));
    if (runtime.rules.enforced) {
      for (const [version, entry] of Object.entries((metadata.versions ?? {}) as Record<string, JsonObject>)) {
        // Loose SemVer spellings would match ranges while missing the exact digest.
        if (pinned && (version.trim() !== version || semver.valid(version) !== version.split("+", 1)[0])) throw new Error();
        if (assigned) continue;
        const tarball = (entry.dist as JsonObject | undefined)?.tarball;
        if (tarball === undefined && !runtime.rules.pin(packageName, version)) continue;
        if (typeof tarball !== "string") throw new Error();
        const path = resolveProxyTarballPathname(tarball, registry);
        const target = extractTarballPackageName(path);
        if (target && target !== packageName) throw new Error();
        if (!pinned) continue;
        const suffix = path.slice(path.indexOf("/-/"));
        if (!target || path.startsWith("//") || suffix.startsWith(localTarballMarker) ||
            suffix.startsWith(registryTarballMarker) || hasInvalidArchiveMarker(path, suffix)) throw new Error();
      }
    }
    return metadata;
  } catch (error) {
    if (assigned) throw new RegistrySourceError("The assigned registry returned invalid metadata.");
    if (checked) throw new RegistrySourceError("The upstream registry returned invalid metadata.");
    throw error;
  }
}

async function sendUpstreamError(
  reply: FastifyReply,
  response: Response,
  requestId: string,
  options: StartCommandOptions
): Promise<void> {
  if (options.exposeRequestIdHeader) {
    reply.header("x-miopa-request-id", requestId);
  }

  copyResponseHeaders(reply, response.headers, getDecodedBodyHeaderCopyOptions(response.headers));
  reply.code(response.status);
  await sendResponseBody(reply, response);
}

function verifyIntegrity(buffer: Buffer, integrity: unknown): boolean {
  if (typeof integrity !== "string") return false;
  const hashes = integrity.trim().split(/\s+/).map(token => token.split("?", 1)[0]);
  for (const algorithm of ["sha512", "sha384", "sha256"]) {
    if (!hashes.some(hash => hash.startsWith(algorithm + "-"))) continue;
    const digest = createHash(algorithm).update(buffer).digest("base64");
    return hashes.includes(`${algorithm}-${digest}`);
  }
  return false;
}

function resolveTarballFromMetadata(
  packageName: string,
  requestPathname: string,
  upstreamMetadata: JsonObject,
  registryUrl: URL,
  assignedRegistry: boolean,
  rules: RegistryRules
): TarballResolution | null {
  const canonicalPath = `/${packageName}${requestPathname.slice(requestPathname.indexOf("/-/"))}`;
  const assignedPath = assignedRegistry && canonicalPath.startsWith(`/${packageName}${registryTarballMarker}`);
  const versions = (upstreamMetadata.versions ?? {}) as Record<string, JsonObject>;
  const bound = rules.hasPinnedVersions(packageName);
  const owners = new Map<string, string | null>();
  let selected: (TarballResolution & { path: string }) | undefined;

  for (const [version, record] of Object.entries(versions)) {
    const dist = record.dist as JsonObject | undefined;
    if (typeof dist?.tarball !== "string") continue;
    const versionPath = assignedPath ? registryTarballPath(packageName, version) : standardTarballPath(packageName, version);
    if (!bound && assignedPath && versionPath !== canonicalPath) continue;
    if (assignedRegistry && !URL.canParse(dist.tarball, registryUrl)) {
      throw new RegistrySourceError("The assigned registry returned an invalid archive URL.");
    }
    const tarballUrl = new URL(dist.tarball, assignedRegistry ? registryUrl : undefined).href;
    const archive = { integrity: dist.integrity, packageName, tarballUrl, version };
    if (!bound && assignedPath) return archive;

    const advertised = resolveProxyTarballPathname(tarballUrl, registryUrl);
    const path = extractTarballPackageName(advertised) === packageName
      ? "/" + packageName + advertised.slice(advertised.indexOf("/-/")) : advertised;
    if (!bound) {
      if (path === canonicalPath) return archive;
      continue;
    }

    // Both the version-bound client path and the underlying registry path
    // need a unique owner, including when an unlisted version claims them.
    owners.set(path, owners.has(path) ? null : version);
    if (versionPath !== canonicalPath) continue;
    if (assignedRegistry && !assignedPath && path !== canonicalPath) return null;
    selected = { ...archive, path };
  }

  if (!selected || owners.get(selected.path) !== selected.version) return null;
  if (owners.has(canonicalPath) && owners.get(canonicalPath) !== selected.version) return null;
  // An alias is permitted upstream, but never borrow another version's
  // standard filename, even after that release disappears from metadata.
  const claimedVersion = standardTarballVersion(packageName, selected.path);
  if (claimedVersion !== selected.version && semver.valid(claimedVersion)) return null;
  return selected;
}

function incompleteUpstreamResponse(): Response {
  return Response.json({
    code: "MIOPA_INCOMPLETE_UPSTREAM_RESPONSE", error: "incomplete upstream response",
    message: "The upstream registry did not return a complete response.", statusCode: 502
  }, { status: 502, headers: { "cache-control": "no-store" } });
}

async function fetchUpstream(
  request: FastifyRequest,
  upstreamUrl: URL,
  npmConfig: NpmConfig,
  purpose: "metadata" | "archive" | "passthrough" = "passthrough",
  assignedRegistry?: URL
): Promise<Response> {
  const method = purpose === "metadata" ? "GET" : request.method;
  const hasRequestBody = method !== "GET" && method !== "HEAD";
  const auth = assignedRegistry ? undefined : resolveAuthorizationHeader(npmConfig, upstreamUrl);
  const headers = buildProxyRequestHeaders(request, auth);
  if (purpose !== "passthrough") {
    for (const header of ["range", "if-range", "if-match", "if-none-match", "if-modified-since", "if-unmodified-since"]) headers.delete(header);
  }
  if (purpose === "metadata") headers.set("accept", "application/json");
  const init = {
    body: hasRequestBody ? (request.raw as never) : undefined,
    duplex: hasRequestBody ? "half" : undefined,
    headers,
    method,
    redirect: "follow"
  } as RequestInit & {
    duplex?: "half";
  };

  const response = assignedRegistry
    ? await fetchFromAssignedRegistry(assignedRegistry, upstreamUrl, init, npmConfig)
    : await fetch(upstreamUrl, init);
  if (purpose !== "passthrough" && (response.ok || response.status === 304) &&
      (response.status !== 200 || response.headers.has("content-range") || (method !== "HEAD" && !response.body))) {
    await response.body?.cancel();
    return incompleteUpstreamResponse();
  }
  return response;
}

async function handleMetadataRequest(
  request: FastifyRequest,
  reply: FastifyReply,
  runtime: RuntimeContext,
  requestId: string,
  packageName: string,
  assignedRegistry?: URL
): Promise<void> {
  const url = new URL(getRequestPath(request), "http://miopa.local");
  const registryUrl = assignedRegistry ?? resolveRegistryForPackage(runtime.npmConfig, packageName);
  const requestedSpec = getMetadataRequestedSpec(request, packageName);
  const upstreamUrl = buildUpstreamUrl(registryUrl, encodeMetadataRequestPath(packageName), url.search);
  const localVersions = assignedRegistry ? undefined : runtime.localPackages.byName.get(packageName);
  const hasUpstreamRule = runtime.rules.grantsAny(packageName);
  const prepareMetadata = (metadata: JsonObject) => {
    const result = buildMetadataPayload(
      request, registryUrl, metadata, packageName, runtime,
      Boolean(assignedRegistry)
    );
    if (localVersions) {
      const tags = result.block?.status === 503 ? {} : (metadata["dist-tags"] ?? {}) as Record<string, string>;
      mergeLocalVersions(result.payload, localVersions, tags, getRequestOrigin(request));
    }
    return result;
  };
  let response: Response | undefined;
  let localFallback: string | undefined;
  let upstreamPayload: ReturnType<typeof buildMetadataPayload> | undefined;
  if (!localVersions || hasUpstreamRule) {
    try {
      response = await fetchUpstream(
        request, upstreamUrl, runtime.npmConfig, "metadata", assignedRegistry
      );
      if (response.ok) {
        upstreamPayload = prepareMetadata(await readRegistryMetadata(response, packageName, registryUrl, runtime, assignedRegistry));
      } else if (localVersions) {
        localFallback = `upstream returned ${response.status}`;
        await response.body?.cancel();
        response = undefined;
      }
    } catch (error) {
      if (!localVersions) {
        throw error;
      }
      localFallback = error instanceof Error ? error.message : "upstream unavailable";
      response = undefined;
    }
  }

  if (response && !response.ok) {
    logEvent(runtime, {
      event: "metadata_blocked",
      mode: runtime.mode,
      package: packageName,
      reason: `upstream returned ${response.status}`,
      requestId,
      requestPath: url.pathname,
      statusCode: response.status,
      upstream: registryUrl.toString(),
      userAgent: getRequestUserAgent(request),
      version: null,
      requestedSpec
    });
    await sendUpstreamError(reply, response, requestId, runtime.options);
    return;
  }

  const payload = upstreamPayload ?? prepareMetadata({ name: packageName, versions: {}, "dist-tags": {} });
  if (!localVersions && payload.block && !payload.allowedCount) {
    denyVersion(request, reply, runtime, requestId, registryUrl, packageName, null, payload.block);
    return;
  }

  if (runtime.options.exposeRequestIdHeader) {
    reply.header("x-miopa-request-id", requestId);
  }

  if (response) {
    copyResponseHeaders(reply, response.headers, {
      skipContentEncoding: true,
      skipContentLength: true,
      skipHeaders: ["content-md5", "content-type", "digest", "etag", "last-modified"]
    });
  }
  // Upstream cache validators describe the original metadata. This response contains the gate's policy and URLs.
  reply.header("cache-control", "no-store");
  reply.code(200).send(payload.payload);

  const event = !localVersions && payload.allowedCount === 0 && runtime.rules.enforced ? "metadata_blocked" : "metadata_allowed";
  const reason =
    event === "metadata_blocked"
      ? "no versions matched allowlist"
      : runtime.mode === "record"
        ? "record mode forwarded metadata"
        : runtime.mode === "through"
          ? "through mode forwarded metadata"
        : "filtered metadata returned";

  logEvent(runtime, {
    event,
    matchedRule: payload.matchedRule,
    mode: runtime.mode,
    package: packageName,
    reason: payload.note ?? (localVersions ? `local archives included${localFallback ? ` (${localFallback})` : ""}` : reason),
    requestId,
    requestPath: url.pathname,
    statusCode: 200,
    upstream: response ? registryUrl.toString() : "local",
    userAgent: getRequestUserAgent(request),
    version: null,
    requestedSpec
  });
}

async function sendLocalMetadata(
  request: FastifyRequest, reply: FastifyReply, runtime: RuntimeContext, requestId: string, packageName: string
): Promise<void> {
  const releases = runtime.releaseCache?.resolvers.get(packageName);
  const archives = releases ? await releases.metadata() : runtime.localPackages.byName.get(packageName);
  const audit = {
    mode: runtime.mode, package: packageName, requestId, requestPath: getRequestPath(request),
    requestedSpec: null, upstream: "local", userAgent: getRequestUserAgent(request), version: null
  };
  reply.header("cache-control", "no-store");
  if (!archives?.size) {
    sendMiopaError(reply, requestId, runtime.options, 404, "MIOPA_LOCAL_PACKAGE_NOT_FOUND",
      "not found", "No indexed local archive for this package.");
    logEvent(runtime, { ...audit, event: "metadata_blocked", reason: "no indexed local archive", statusCode: 404 });
    return;
  }
  const payload = { name: packageName, versions: {}, "dist-tags": {} };
  mergeLocalVersions(payload, archives, {}, getRequestOrigin(request));
  if (runtime.options.exposeRequestIdHeader) reply.header("x-miopa-request-id", requestId);
  reply.send(payload);
  logEvent(runtime, { ...audit, event: "metadata_allowed", reason: "assigned local archives", statusCode: 200 });
}

async function sendLocalTarball(
  request: FastifyRequest,
  reply: FastifyReply,
  runtime: RuntimeContext,
  requestId: string,
  packageName: string,
  pathname: string
): Promise<void> {
  const suffix = pathname.slice(pathname.indexOf("/-/"));
  const archive = runtime.localPackages.byPath.get(`/${packageName}${suffix}`) ??
    await runtime.releaseCache?.resolvers.get(packageName)?.tarball(suffix);
  const audit = {
    mode: runtime.mode,
    package: packageName,
    requestId,
    requestPath: pathname,
    requestedSpec: archive?.manifest.version ?? null,
    upstream: "local",
    userAgent: getRequestUserAgent(request),
    version: archive?.manifest.version ?? null
  };
  if (!archive) {
    sendMiopaError(reply, requestId, runtime.options, 404, "MIOPA_LOCAL_TARBALL_NOT_FOUND",
      "not found", "Local tarball is not in the current index.");
    logEvent(runtime, { ...audit, event: "tarball_blocked", reason: "unknown local tarball", statusCode: 404 });
    return;
  }
  let bytes: Buffer;
  try {
    bytes = archive.readBytes ? archive.readBytes() : await readRegularFile(archive.file);
    if (!verifyIntegrity(bytes, archive.integrity)) {
      throw new Error("archive contents changed");
    }
  } catch (error) {
    sendMiopaError(reply, requestId, runtime.options, 502, "MIOPA_INTEGRITY_MISMATCH",
      "local tarball unavailable", "Restore the indexed archive or restart Miopa to reindex.");
    logEvent(runtime, { ...audit, event: "tarball_blocked", reason: String(error), statusCode: 502 });
    return;
  }
  if (runtime.options.exposeRequestIdHeader) {
    reply.header("x-miopa-request-id", requestId);
  }
  reply.type("application/octet-stream")
    .header("content-length", bytes.length)
    .send(request.method === "HEAD" ? undefined : bytes);
  logEvent(runtime, { ...audit, event: request.method === "HEAD" ? "tarball_head" : "tarball_allowed", reason: "indexed local archive", statusCode: 200 });
}

async function handleTarballRequest(
  request: FastifyRequest,
  reply: FastifyReply,
  runtime: RuntimeContext,
  requestId: string,
  packageName: string,
  assignedRegistry?: URL
): Promise<void> {
  const url = new URL(getRequestPath(request), "http://miopa.local");
  const registryUrl = assignedRegistry ?? resolveRegistryForPackage(runtime.npmConfig, packageName);
  const metadataUrl = buildUpstreamUrl(registryUrl, encodeMetadataRequestPath(packageName), "");
  const metadataResponse = await fetchUpstream(
    request,
    metadataUrl,
    runtime.npmConfig, "metadata", assignedRegistry
  );

  if (!metadataResponse.ok) {
    logEvent(runtime, {
      event: "tarball_blocked",
      mode: runtime.mode,
      package: packageName,
      reason: `metadata lookup failed with ${metadataResponse.status}`,
      requestId,
      requestPath: url.pathname,
      statusCode: metadataResponse.status,
      upstream: registryUrl.toString(),
      userAgent: getRequestUserAgent(request),
      version: null,
      requestedSpec: null
    });
    await sendUpstreamError(reply, metadataResponse, requestId, runtime.options);
    return;
  }

  const upstreamMetadata = await readRegistryMetadata(metadataResponse, packageName, registryUrl, runtime, assignedRegistry);
  const tarballResolution = resolveTarballFromMetadata(
    packageName,
    url.pathname,
    upstreamMetadata,
    registryUrl,
    Boolean(assignedRegistry),
    runtime.rules
  );
  if (!tarballResolution) {
    sendMiopaError(
      reply,
      requestId,
      runtime.options,
      400,
      "MIOPA_INVALID_TARBALL_REQUEST",
      "invalid request",
      "Tarball path could not be resolved."
    );
    logEvent(runtime, {
      event: "tarball_blocked",
      mode: runtime.mode,
      package: packageName,
      reason: "tarball path could not be resolved",
      requestId,
      requestPath: url.pathname,
      statusCode: 400,
      upstream: registryUrl.toString(),
      userAgent: getRequestUserAgent(request),
      version: null,
      requestedSpec: null
    });
    return;
  }

  const matchedRule = runtime.rules.match(packageName, tarballResolution.version);
  if (runtime.rules.enforced) {
    if (!matchedRule) {
      sendMiopaError(
        reply,
        requestId,
        runtime.options,
        403,
        "MIOPA_TARBALL_BLOCKED",
        "blocked",
        "Tarball version is not allowlisted."
      );
      logEvent(runtime, {
        event: "tarball_blocked",
        mode: runtime.mode,
        package: tarballResolution.packageName,
        reason: "allowlist denied version",
        requestId,
        requestPath: url.pathname,
        statusCode: 403,
        upstream: registryUrl.toString(),
        userAgent: getRequestUserAgent(request),
        version: tarballResolution.version,
        requestedSpec: tarballResolution.version
      });
      return;
    }
  }

  const pin = runtime.rules.pin(packageName, tarballResolution.version);
  if (pin && comparePin(pin, tarballResolution.integrity) === "conflict") {
    denyVersion(request, reply, runtime, requestId, registryUrl, packageName, tarballResolution.version,
      pinMismatch(packageName, tarballResolution.version));
    return;
  }

  // Lockfiles can go straight to an archive without requesting the version list.
  const decision = runtime.security && publicNpm(registryUrl)
    ? checkVersion(runtime.security, runtime.osv, packageName, tarballResolution.version, upstreamMetadata.time, Date.now())
    : undefined;
  if (decision?.block) {
    denyVersion(request, reply, runtime, requestId, registryUrl, packageName, tarballResolution.version, decision.block);
    return;
  }
  if (decision?.warning) console.warn(decision.warning);

  const tarballUrl = new URL(tarballResolution.tarballUrl);
  const verifyBody = runtime.mode !== "through" || !!pin;
  let tarballResponse = await fetchUpstream(
    request,
    tarballUrl,
    runtime.npmConfig, verifyBody ? "archive" : "passthrough", assignedRegistry
  );

  let archive: Buffer | undefined;
  if (tarballResponse.ok && request.method !== "HEAD" && verifyBody) {
    const bytes = await tarballResponse.arrayBuffer().catch(() => undefined);
    if (bytes?.byteLength) archive = Buffer.from(bytes);
    else tarballResponse = incompleteUpstreamResponse();
  }
  if (!tarballResponse.ok) {
    logEvent(runtime, {
      event: "tarball_blocked",
      mode: runtime.mode,
      package: tarballResolution.packageName,
      reason: `upstream returned ${tarballResponse.status}`,
      requestId,
      requestPath: url.pathname,
      statusCode: tarballResponse.status,
      upstream: tarballUrl.origin,
      userAgent: getRequestUserAgent(request),
      version: tarballResolution.version,
      requestedSpec: tarballResolution.version
    });
    await sendUpstreamError(reply, tarballResponse, requestId, runtime.options);
    return;
  }

  if (runtime.options.exposeRequestIdHeader) {
    reply.header("x-miopa-request-id", requestId);
  }

  if (request.method === "HEAD") {
    copyResponseHeaders(reply, tarballResponse.headers, hasEncodedBody(tarballResponse.headers) ? getDecodedBodyHeaderCopyOptions(tarballResponse.headers) : undefined);
    reply.code(tarballResponse.status).send();
  } else if (archive) {
    if ((pin && !verifyIntegrity(archive, pin)) ||
        (tarballResolution.integrity !== undefined && !verifyIntegrity(archive, tarballResolution.integrity))) {
      sendMiopaError(
        reply,
        requestId,
        runtime.options,
        502,
        "MIOPA_INTEGRITY_MISMATCH",
        "integrity mismatch",
        "Upstream tarball integrity check failed."
      );
      logEvent(runtime, {
        event: "tarball_blocked",
        mode: runtime.mode,
        package: tarballResolution.packageName,
        reason: "integrity mismatch",
        requestId,
        requestPath: url.pathname,
        statusCode: 502,
        upstream: tarballUrl.origin,
        userAgent: getRequestUserAgent(request),
        version: tarballResolution.version,
        requestedSpec: tarballResolution.version
      });
      return;
    }

    copyResponseHeaders(reply, tarballResponse.headers, getDecodedBodyHeaderCopyOptions(tarballResponse.headers));
    reply.code(tarballResponse.status);
    reply.send(archive);
  } else {
    copyResponseHeaders(reply, tarballResponse.headers, getDecodedBodyHeaderCopyOptions(tarballResponse.headers));
    reply.code(tarballResponse.status);
    await sendResponseBody(reply, tarballResponse);
  }

  if (request.method === "GET" && runtime.mode !== "through" && runtime.osv && publicNpm(registryUrl)) {
    try { runtime.osv.observe?.(packageName, tarballResolution.version, decision?.warnedId); }
    catch { console.warn("Could not record the download for future OSV checks."); }
  }

  logEvent(runtime, {
    event: request.method === "HEAD" ? "tarball_head" : "tarball_allowed",
    matchedRule: matchedRule || undefined,
    mode: runtime.mode,
    package: tarballResolution.packageName,
    reason: decision?.warning ?? (runtime.mode === "record"
        ? "record mode allowed tarball"
        : runtime.mode === "through"
          ? "through mode forwarded tarball"
        : "matched allowlist"),
    requestId,
    requestPath: url.pathname,
    statusCode: tarballResponse.status,
    upstream: tarballUrl.origin,
    registryOrigin: registryUrl.origin,
    userAgent: getRequestUserAgent(request),
    version: tarballResolution.version,
    requestedSpec: tarballResolution.version
  });
}

function restrictedPassthroughRead(runtime: RuntimeContext, pathname: string): boolean {
  // Unrecognized reads have no metadata or tarball name, so passthrough uses the default registry.
  const fallback = new URL(runtime.npmConfig.defaultRegistry);
  if (runtime.options.sharedPolicy || runtime.rules.hasPins || (runtime.security && publicNpm(fallback))) return true;
  const name = packageNameForRouting(pathname);
  return name !== null && resolveRegistryForPackage(runtime.npmConfig, name).href !== fallback.href;
}

async function handlePassthroughRequest(
  request: FastifyRequest,
  reply: FastifyReply,
  runtime: RuntimeContext,
  requestId: string
): Promise<void> {
  const url = new URL(getRequestPath(request), "http://miopa.local");
  const packageName = extractRequestPackageName(url.pathname);
  const registryUrl = packageName
    ? resolveRegistryForPackage(runtime.npmConfig, packageName)
    : new URL(runtime.npmConfig.defaultRegistry);
  const upstreamUrl = buildUpstreamUrl(registryUrl, url.pathname, url.search);
  const response = await fetchUpstream(
    request,
    upstreamUrl,
    runtime.npmConfig
  );

  if (runtime.options.exposeRequestIdHeader) {
    reply.header("x-miopa-request-id", requestId);
  }

  copyResponseHeaders(reply, response.headers, getDecodedBodyHeaderCopyOptions(response.headers));
  reply.code(response.status);
  await sendResponseBody(reply, response);

  logEvent(runtime, {
    event: "passthrough",
    mode: runtime.mode,
    package: packageName,
    reason: "request forwarded without filtering",
    requestId,
    requestPath: url.pathname,
    statusCode: response.status,
    upstream: registryUrl.toString(),
    userAgent: getRequestUserAgent(request),
    version: null,
    requestedSpec: null
  });
}

async function buildRuntime(options: EffectiveOptions): Promise<RuntimeContext> {
  const security = securityPolicy(options.security);
  const rules = await registryRules(options);

  const { npmConfig, packageSources, reassign, imports, importDirectory, releases } = await loadRegistryRouting(options);
  const localPackages = await loadLocalPackages(options.localDir && path.resolve(options.cwd, options.localDir),
    { directory: importDirectory, archives: imports });
  const releaseCache = await syncGitHubReleases(options, releases, localPackages);
  let osv;
  try {
    if (security?.malware) osv = await openOsvStore(security.malware);
  } catch (error) {
    await releaseCache?.close();
    throw error;
  }
  return {
    security,
    osv,
    rules,
    packageSources,
    reassign,
    localPackages,
    releaseCache,
    logger: options.mode === "through" ? new NoopAuditLogger() : new AuditLogger(options.logFilePath),
    mode: options.mode,
    npmConfig,
    options
  };
}

export async function createServer(options: StartCommandOptions): Promise<FastifyInstance> {
  const manager = await managedRuntime(options, buildRuntime);
  const app = Fastify({
    logger: false
  });

  app.addHook("onClose", async () => manager.close());

  const handler = async (request: FastifyRequest, reply: FastifyReply): Promise<void> => {
    const requestId = buildRequestId();
    const runtime = await manager.acquire();
    if (!runtime) {
      sendMiopaError(reply.header("cache-control", "no-store"), requestId, options, 503, "MIOPA_POLICY_UNAVAILABLE",
        "shared policy unavailable", "Delivery is suspended until a valid shared policy is available.");
      return;
    }
    let url: URL | undefined;
    let packageName: string | null = null;
    try {
      url = new URL(getRequestPath(request), "http://miopa.local");
      const readable = request.method === "GET" || request.method === "HEAD";
      packageName = runtime.packageSources.size ? packageNameForRouting(url.pathname) : extractRequestPackageName(url.pathname);
      const source = packageName ? matchPackageSource(runtime.packageSources, packageName) : undefined;
      const tarballPackageName = readable ? extractTarballPackageName(url.pathname) : null;
      const metadataPackageName = readable && !tarballPackageName ? extractMetadataPackageName(url.pathname) : null;
      const registryInfo = readable && !url.search && ["/", "/-/ping", "/-/whoami"].includes(url.pathname);
      const archiveSuffix = tarballPackageName ? url.pathname.slice(url.pathname.indexOf("/-/")) : "";
      const localTarball = archiveSuffix.startsWith(localTarballMarker);
      const wrongArchiveSource = (localTarball && source instanceof URL) ||
        (archiveSuffix.startsWith(registryTarballMarker) && !(source instanceof URL));
      // Permit known registry APIs without opening alternate package or archive paths.
      const registryApi = !runtime.packageSources.size &&
        (url.pathname === "/-/v1/search" || (url.pathname === "/-/npm/v1/keys" && !url.search));
      const restrictedRead = readable && !registryInfo && !registryApi &&
        !tarballPackageName && !metadataPackageName && restrictedPassthroughRead(runtime, url.pathname);
      if ((!readable && options.sharedPolicy) || restrictedRead || hasInvalidArchiveMarker(url.pathname, archiveSuffix) || (source && !tarballPackageName && !metadataPackageName) ||
          wrongArchiveSource || (runtime.packageSources.size && !packageName && !registryInfo)) {
        const reason = restrictedRead && !runtime.packageSources.size
          ? "This request cannot be checked against the security policy or routed to the configured registry."
          : "No forwarding for this operation under package source routing.";
        sendMiopaError(reply, requestId, options, 403, "MIOPA_SOURCE_RESTRICTED", "blocked", reason);
        logEvent(runtime, { event: "source_blocked", mode: runtime.mode, package: packageName,
          reason, requestId, requestPath: url.pathname, statusCode: 403, upstream: "n/a",
          userAgent: getRequestUserAgent(request), version: null });
        return;
      }
      if (tarballPackageName && (source === "local" || (!source && localTarball))) {
        await sendLocalTarball(request, reply, runtime, requestId, tarballPackageName, url.pathname);
        return;
      }
      if (tarballPackageName && source !== "local") {
        await handleTarballRequest(request, reply, runtime, requestId, tarballPackageName, source);
        return;
      }

      if (metadataPackageName) {
        if (source === "local") await sendLocalMetadata(request, reply, runtime, requestId, metadataPackageName);
        else await handleMetadataRequest(request, reply, runtime, requestId, metadataPackageName, source);
        return;
      }

      await handlePassthroughRequest(request, reply, runtime, requestId);
    } catch (error) {
      const sourceFailure = error instanceof RegistrySourceError;
      sendMiopaError(
        reply,
        requestId,
        options,
        sourceFailure ? 502 : 400,
        sourceFailure ? "MIOPA_SOURCE_UNAVAILABLE" : "MIOPA_INVALID_REQUEST",
        sourceFailure ? "assigned registry unavailable" : "invalid request",
        sourceFailure ? error.message : "Request path could not be handled."
      );

      logEvent(runtime, {
        event: sourceFailure ? "source_blocked" : "tarball_blocked",
        mode: runtime.mode,
        package: packageName,
        reason: error instanceof Error ? error.message : "invalid request",
        requestId,
        requestPath: url?.pathname ?? "/",
        statusCode: sourceFailure ? 502 : 400,
        upstream: "n/a",
        userAgent: getRequestUserAgent(request),
        version: null,
        requestedSpec: null
      });
    } finally {
      await manager.release(runtime);
    }
  };

  if (manager.restrictWrites) {
    // Decide whether to forward a write or audit inventory before parsing its (possibly compressed) body.
    app.addHook("onRequest", async (request, reply) => {
      if (request.method === "GET" || request.method === "HEAD") return;
      await handler(request, reply);
      return reply;
    });
  }
  app.all("/", handler);
  app.all("/*", handler);

  return app;
}

export async function startServer(options: StartCommandOptions): Promise<FastifyInstance> {
  const app = await createServer(options);
  try {
    await app.listen({ host: options.host, port: options.port });
  } catch (error) { await app.close(); throw error; }
  console.error(`miopa listening on http://${options.host}:${options.port}`);
  return app;
}
