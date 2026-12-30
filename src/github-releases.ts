import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import path from "node:path";
import { isDeepStrictEqual, promisify } from "node:util";
import semver from "semver";
import { githubCli } from "./github-cli";
import { bindAttestation, requireImmutable, verifyReleaseStatement, type VerifiedStatement } from "./release-attestation";
import type { ReleaseFiles } from "./release-metadata";
import { MissingReleaseArchive, type CheckedAsset, type ReleaseAsset, type ReleaseTag } from "./github-release-policy";

const api = "https://api.github.com";
const timeoutMs = 30_000;

export async function githubToken(): Promise<string | undefined> {
  return (await githubAuthentication()).token;
}

export async function githubAuthentication() {
  if (process.env.GH_TOKEN) return { source: "GH_TOKEN", token: process.env.GH_TOKEN };
  if (process.env.GITHUB_TOKEN) return { source: "GITHUB_TOKEN", token: process.env.GITHUB_TOKEN };
  try {
    const executable = await githubCli();
    const result = await promisify(execFile)(executable, ["auth", "token", "--hostname", "github.com"],
      { cwd: path.dirname(executable), timeout: 5_000, windowsHide: true, encoding: "utf8" });
    const token = result.stdout.trim();
    if (token) return { source: "GitHub CLI", token };
  } catch {
    // GitHub allows anonymous reads of public releases.
  }
  return { source: "anonymous", token: undefined };
}

type AccessFailure = "offline" | "denied" | "uncertain";

export class GitHubAccessError extends Error {
  constructor(readonly kind: AccessFailure, message: string, readonly unresolvedProbe = false) { super(message); }
}

export class GitHubRateLimitError extends GitHubAccessError {
  constructor(message: string, unresolvedProbe = false) {
    super(unresolvedProbe ? "uncertain" : "offline", message, unresolvedProbe);
  }
}

export class GitHubIntegrityError extends Error {}

type Page = { etag: string; json: string; link: string | null };

// Only reuse a representation after a conditional request succeeds. Bound the
// number of pages held by a long-running process as releases and cursors change.
export class GitHubSession {
  private readonly pages = new Map<string, Page>();
  private readonly limits = new Map<string, { until: number; backoff: number }>();
  // A temporary install shares the session with startup. An interrupted
  // listing may contain a contradiction that never reached the caller.
  // Remember only repository names, never discarded response bodies.
  readonly interruptedListings = new Set<string>();
  private static readonly initialDelay = 60_000;
  private static readonly maxBackoff = 60 * 60_000;

  // A package lookup creates a fresh API client. Share rate limits with other
  // lookups in the same gate, including background checks using this credential.
  checkRateLimit(credential: string) {
    const limit = this.limits.get(credential);
    if (limit && Date.now() < limit.until) {
      throw new GitHubRateLimitError("GitHub API requests are temporarily rate limited.");
    }
  }

  succeeded(credential: string) {
    const limit = this.limits.get(credential);
    if (limit && Date.now() >= limit.until) this.limits.delete(credential);
  }

  defer(credential: string, headers: Headers) {
    const now = Date.now();
    const previous = this.limits.get(credential);
    const backoff = previous ? Math.min(previous.backoff * 2, GitHubSession.maxBackoff) : GitHubSession.initialDelay;
    const delay = Number(headers.get("retry-after"));
    const reset = Number(headers.get("x-ratelimit-reset")) * 1000;
    let until = now + backoff;
    if (Number.isSafeInteger(delay) && delay > 0) until = now + delay * 1000;
    else if (headers.get("x-ratelimit-remaining") === "0" && Number.isSafeInteger(reset) && reset > now) until = reset;
    this.limits.set(credential, { until: Math.max(previous?.until ?? 0, until), backoff });
  }
  private static readonly maxPages = 128;

  get(key: string) { return this.pages.get(key); }

  forget(repository: string) {
    const prefix = api + "/repos/" + repository + "/releases";
    for (const key of this.pages.keys()) {
      if (key.startsWith(prefix)) this.pages.delete(key);
    }
  }

  set(key: string, page?: Page) {
    this.pages.delete(key);
    // A wildcard If-None-Match could validate changed content indefinitely.
    if (page && /^(?:W\/)?"[^"\x00-\x20\x7f]*"$/.test(page.etag)) {
      this.pages.set(key, page);
      if (this.pages.size > GitHubSession.maxPages) this.pages.delete(this.pages.keys().next().value!);
    }
  }
}

async function discard(response: Response) {
  try { await response.body?.cancel(); }
  catch { /* A broken body cannot change a status already received. */ }
}

// A 403 can be a rate limit even if the primary quota is still positive.
// Never put GitHub's error body, credentials, or signed URLs in diagnostics.
export function hasRateLimitMessage(error: unknown): boolean {
  return !!error && typeof error === "object" && "message" in error &&
    typeof error.message === "string" && /rate limit|abuse detection/i.test(error.message);
}

async function failureKind(response: Response): Promise<AccessFailure> {
  const { status, headers } = response;
  if (status === 403) {
    const limited = hasRateLimitMessage(await response.json().catch(() => null));
    if (headers.has("retry-after") || headers.get("x-ratelimit-remaining") === "0" || limited) return "offline";
    return "denied";
  }
  await discard(response);
  if (status === 401) return "denied";
  return status === 429 || status >= 500 ? "offline" : "uncertain";
}

// Treat transient reachability errors as offline. Credential and TLS
// validation failures are not permission to keep serving without a check.
const offlineCodes = new Set([
  "ENOTFOUND", "EAI_AGAIN", "ENETUNREACH", "ENETDOWN", "EHOSTUNREACH", "EHOSTDOWN", "ECONNREFUSED",
  "ECONNRESET", "ETIMEDOUT", "EPIPE", "UND_ERR_CONNECT_TIMEOUT", "UND_ERR_HEADERS_TIMEOUT", "UND_ERR_BODY_TIMEOUT",
  "UND_ERR_SOCKET"
]);

function transportFailure(error: unknown, message: string): GitHubAccessError {
  const cause = error instanceof Error ? error.cause ?? error : error;
  const code = (cause as NodeJS.ErrnoException | undefined)?.code;
  const offline = error instanceof Error && error.name === "TimeoutError" ||
    (code !== undefined && offlineCodes.has(code));
  return new GitHubAccessError(offline ? "offline" : "uncertain", message);
}

async function readText(response: Response): Promise<string> {
  try { return await response.text(); }
  catch (error) { throw transportFailure(error, "Could not read the GitHub release response."); }
}

function parseListing(json: string): { id: number }[] {
  let items: unknown;
  try { items = JSON.parse(json); }
  catch { throw new GitHubAccessError("uncertain", "Invalid GitHub release listing."); }
  if (!Array.isArray(items) || !items.every(item => item && Number.isSafeInteger(item.id) && item.id >= 1)) {
    throw new GitHubAccessError("uncertain", "Invalid GitHub release listing.");
  }
  return items;
}

function hasAssetIdentity(item: Partial<ReleaseAsset> | null): boolean {
  return typeof item?.name === "string" && typeof item.state === "string";
}

// Optional, invocation-local counters. Count asset attempts separately from
// HTTP requests (which include redirects) and bytes read from asset bodies.
export type ReleaseTraffic = {
  requests: number; releasePages: number; assetPages: number; archives: number; metadata: number;
  archiveBytes: number; metadataBytes: number;
};

export class GitHubReleases {
  private readonly catalogs = new Map<string, Promise<ReleaseTag[]>>();
  private readonly revisions = new Map<string, number>();
  private readonly statements = new Map<string, Promise<{ statement: VerifiedStatement; commit: string }>>();
  private readonly metadataDownloads = new Map<string, Promise<Buffer>>();
  private readonly assetLists = new Map<string, Promise<ReleaseAsset[]>>();
  readonly credential: string;

  constructor(private readonly token?: string, private readonly session = new GitHubSession(),
    private readonly beforeRequest?: () => void, private readonly traffic?: ReleaseTraffic) {
    this.credential = createHash("sha256").update(token ?? "").digest("hex");
  }

  interruptedListing(repository: string) {
    return this.session.interruptedListings.has(repository);
  }

  private async request(url: URL, accept: string, etag?: string): Promise<Response> {
    this.beforeRequest?.();
    const headers: Record<string, string> = { accept, "user-agent": "miopa" };
    if (url.origin === api) this.session.checkRateLimit(this.credential);
    if (url.origin === api && this.token) {
      if (/[^\x21-\x7e]/.test(this.token)) throw new GitHubAccessError("uncertain", "Invalid GitHub credential.");
      headers.authorization = "Bearer " + this.token;
    }
    if (etag) headers["if-none-match"] = etag;
    try {
      if (this.traffic) this.traffic.requests++;
      const response = await fetch(url, { headers, redirect: "manual", signal: AbortSignal.timeout(timeoutMs) });
      if (url.origin === api && response.status < 400) this.session.succeeded(this.credential);
      return response;
    } catch (error) {
      throw transportFailure(error, "Could not reach GitHub Releases.");
    }
  }

  // The same Contents:read permission is required for the target and the probe.
  // A failed probe after a 404 must never turn a possible revocation into offline access.
  private async probe(repository: string): Promise<"readable" | "denied" | "uncertain" | "limited"> {
    const url = new URL("/repos/" + repository + "/releases?per_page=1", api);
    try {
      const response = await this.request(url, "application/vnd.github+json");
      if (response.status === 200 && !response.headers.has("content-range")) {
        const rows = parseListing(await readText(response));
        return rows.every(row => "tag_name" in row && typeof row.tag_name === "string") ? "readable" : "uncertain";
      }
      const { kind, rateLimited } = await this.classify(response, true);
      if (rateLimited) return "limited";
      if (kind === "denied" || response.status === 404 || response.status === 410) return "denied";
      return "uncertain";
    } catch (error) {
      if (error instanceof GitHubRateLimitError) return "limited";
      // Interrupted or malformed probes cannot establish repository access.
      return "uncertain";
    }
  }

  private async classify(response: Response, fromApi: boolean) {
    const kind = await failureKind(response);
    const rateLimited = fromApi && kind === "offline" && (response.status === 429 || response.status === 403);
    if (rateLimited) this.session.defer(this.credential, response.headers);
    return { kind, rateLimited };
  }

  private async reject(repository: string, response: Response, action: string,
    missing?: Error, fromApi = true): Promise<never> {
    const { status } = response;
    let { kind, rateLimited } = await this.classify(response, fromApi);
    let unresolvedProbe = false;
    if (!fromApi && kind === "denied") kind = "uncertain"; // A signed CDN URL can expire independently.
    if (fromApi && (status === 404 || status === 410)) {
      const access = await this.probe(repository);
      if (access === "readable" && missing) throw missing;
      kind = access === "denied" ? "denied" : "uncertain";
      rateLimited = access === "limited";
      unresolvedProbe = access === "uncertain" || rateLimited;
    }
    if (kind === "denied" || unresolvedProbe) this.forget(repository);
    const message = action + " returned HTTP " + status;
    if (rateLimited) throw new GitHubRateLimitError(message, unresolvedProbe);
    throw new GitHubAccessError(kind, message, unresolvedProbe);
  }

  private forget(repository: string) {
    this.session.forget(repository);
    this.catalogs.delete(repository);
    for (const entries of [this.statements, this.metadataDownloads]) {
      for (const key of entries.keys()) if (key.startsWith(repository + ":")) entries.delete(key);
    }
    for (const key of this.assetLists.keys()) {
      if (key.startsWith(repository + ":")) this.assetLists.delete(key);
    }
  }

  private async pages<T extends { id: number }>(repository: string, path: string, assets = false): Promise<T[]> {
    const entries = new Map<number, T>();
    try { return await this.collectPages(repository, path, assets, entries); }
    catch (error) {
      if (entries.size) this.session.interruptedListings.add(repository);
      throw error;
    }
  }

  private async collectPages<T extends { id: number }>(repository: string, path: string, assets: boolean,
    entries: Map<number, T>): Promise<T[]> {
    const url = new URL("/repos/" + repository + "/releases" + path, api);
    url.search = "?per_page=100&page=1";
    const visited = new Set<string>();
    while (!visited.has(url.search)) {
      visited.add(url.search);
      const key = url.href + ":" + this.credential;
      const saved = this.session.get(key);
      if (this.traffic) this.traffic[assets ? "assetPages" : "releasePages"]++;
      const response = await this.request(url, "application/vnd.github+json", saved?.etag);
      const etag = response.headers.get("etag");
      // RFC 9110 §13.1.2: If-None-Match uses weak comparison. GitHub can
      // return W/"tag" with 200 and "tag" with the subsequent 304.
      const unchanged = response.status === 304 && saved &&
        (etag === null || saved.etag.replace(/^W\//, "") === etag.replace(/^W\//, ""));
      if (!unchanged && (response.status !== 200 || response.headers.has("content-range"))) {
        this.session.set(key);
        const missing = assets && visited.size === 1 ? new MissingReleaseArchive("GitHub release is unavailable.") : undefined;
        return this.reject(repository, response, "GitHub release listing", missing);
      }
      const json = unchanged ? saved.json : await readText(response);
      // A 304 often omits Link. Revalidate every page, not just the first.
      const links = response.headers.get("link") ?? (unchanged ? saved.link : null);
      const items = parseListing(json) as T[];
      if (assets && !items.every(hasAssetIdentity)) {
        throw new GitHubAccessError("uncertain", "Invalid GitHub release asset listing.");
      }
      for (const item of items) {
        const previous = entries.get(item.id);
        if (previous && !isDeepStrictEqual(previous, item)) throw new Error("GitHub release listing changed during pagination.");
        entries.set(item.id, item);
      }
      const validator = unchanged ? saved.etag : etag;
      this.session.set(key, validator ? { etag: validator, json, link: links } : undefined);
      const next = /<([^>]+)>\s*;\s*rel="next"/i.exec(links ?? "");
      if (!next) return [...entries.values()];
      const link = URL.parse(next[1], url);
      if (!link || link.origin !== api || link.username || link.password || !link.search) {
        throw new Error("Invalid GitHub pagination link.");
      }
      // GitHub can use its numeric repository path in Link. Keep the configured
      // endpoint and copy just the pagination parameters.
      url.search = link.search;
    }
    throw new Error("Repeated GitHub pagination link.");
  }

  tags(repository: string, revision = 0): Promise<ReleaseTag[]> {
    // A shared client can outlive a revocation in another gate or package rule.
    if (this.revisions.has(repository) && this.revisions.get(repository) !== revision) this.forget(repository);
    this.revisions.set(repository, revision);
    let catalog = this.catalogs.get(repository);
    if (!catalog) {
      catalog = this.listTags(repository).catch(error => {
        // A failed page is not a reusable listing. Keep any session backoff
        // and leave a newer revision's in-flight request intact.
        if (this.catalogs.get(repository) === catalog) this.catalogs.delete(repository);
        throw error;
      });
      this.catalogs.set(repository, catalog);
    }
    return catalog;
  }

  private async listTags(repository: string): Promise<ReleaseTag[]> {
    const rows = await this.pages<{ id: number; tag_name: string; draft: boolean; prerelease: boolean; immutable?: boolean; assets?: ReleaseAsset[] }>(
      repository, "");
    const tags: ReleaseTag[] = [];
    for (const row of rows) {
      if (typeof row.draft !== "boolean" || typeof row.prerelease !== "boolean" ||
          typeof row.tag_name !== "string") throw new Error("Invalid GitHub release entry.");
      const tag = semver.parse(row.tag_name);
      if (!row.draft && !row.prerelease && tag && !tag.prerelease.length) {
        tags.push({ id: row.id, version: tag.version, tagName: row.tag_name, ...(row.immutable === true && { immutable: true }),
          ...(Array.isArray(row.assets) &&
          row.assets.every(hasAssetIdentity) && { assets: row.assets }) });
      }
    }
    return tags;
  }

  assets(repository: string, release: ReleaseTag): Promise<ReleaseAsset[]> {
    const key = repository + ":" + release.id;
    let listing = this.assetLists.get(key);
    if (!listing) {
      listing = this.pages<ReleaseAsset>(repository, "/" + release.id + "/assets", true)
        .catch(error => { this.assetLists.delete(key); throw error; });
      this.assetLists.set(key, listing);
    }
    return listing;
  }

  private async verifiedTag(repository: string, name: string) {
    // target_commitish can be a branch or unused when the tag already exists.
    const url = new URL("/repos/" + repository + "/commits/tags/" + encodeURIComponent(name), api);
    const response = await this.request(url, "application/vnd.github.sha");
    if (response.status !== 200 || response.headers.has("content-range")) {
      return this.reject(repository, response, "GitHub release commit", new GitHubIntegrityError("GitHub release tag missing."));
    }
    const commit = (await readText(response)).trim();
    if (!/^[0-9a-f]{40}$/.test(commit)) throw new GitHubIntegrityError("Invalid GitHub tag commit.");
    this.beforeRequest?.();
    const statement = await verifyReleaseStatement(repository, name, this.token);
    return { commit, statement };
  }

  async attest(repository: string, tag: ReleaseTag, files: ReleaseFiles) {
    const { name } = requireImmutable(tag, files);
    const key = repository + ":" + tag.id + ":" + name;
    let pending = this.statements.get(key);
    if (!pending) {
      pending = this.verifiedTag(repository, name).catch(error => {
        // Share an in-flight lookup, but let the next project retry a failure.
        if (this.statements.get(key) === pending) this.statements.delete(key);
        throw error;
      });
      this.statements.set(key, pending);
    }
    const { statement, commit } = await pending;
    return bindAttestation(statement, repository, tag, commit, files);
  }

  // Multiple packages or projects can use one release. Bound the memory for
  // shared JSON reads to 16 entries, each limited to 1 MiB by releaseFiles.
  publishedMetadata(repository: string, asset: CheckedAsset) {
    const key = repository + ":" + asset.id + ":" + asset.digest + ":" + asset.size;
    let pending = this.metadataDownloads.get(key);
    if (!pending) {
      pending = this.download(repository, asset, new GitHubIntegrityError("Published release metadata missing."))
        .catch(error => {
          if (this.metadataDownloads.get(key) === pending) this.metadataDownloads.delete(key);
          throw error;
        });
      if (this.metadataDownloads.size >= 16) this.metadataDownloads.delete(this.metadataDownloads.keys().next().value!);
      this.metadataDownloads.set(key, pending);
    }
    return pending;
  }

  // After a failed archive GET, the release and its asset list may still
  // agree on stale information. Check the individual asset without its bytes.
  async confirmArchive(repository: string, asset: CheckedAsset): Promise<void> {
    const url = new URL("/repos/" + repository + "/releases/assets/" + asset.id, api);
    const response = await this.request(url, "application/vnd.github+json");
    if (response.status !== 200 || response.headers.has("content-range")) {
      return this.reject(repository, response, "GitHub release asset lookup",
        new MissingReleaseArchive("GitHub release archive is unavailable.", asset.id));
    }
    const json = await readText(response);
    let current: ReleaseAsset;
    try { current = JSON.parse(json); }
    catch { throw new GitHubAccessError("uncertain", "Invalid GitHub release asset information."); }
    if (current?.id !== asset.id || current.state !== "uploaded" || current.name !== asset.name ||
        current.size !== asset.size || current.digest !== asset.digest) {
      throw new GitHubIntegrityError("GitHub archive details disagree with the release listing.");
    }
  }

  // The caller may distinguish a vanished sidecar from a missing archive.
  // Only a successful read-access probe after an API 404/410 can establish that.
  async download(repository: string, asset: ReleaseAsset & { digest: string }, missingMetadata?: Error): Promise<Buffer> {
    const archive = /\.tgz$/i.test(asset.name);
    if (this.traffic) this.traffic[archive ? "archives" : "metadata"]++;
    let url = new URL("/repos/" + repository + "/releases/assets/" + asset.id, api);
    for (let redirects = 0; redirects <= 5; redirects++) {
      const response = await this.request(url, "application/octet-stream");
      if (response.status === 200 && response.body && !response.headers.has("content-range")) {
        const chunks: Uint8Array[] = [];
        let received = 0;
        try {
          for await (const chunk of response.body) {
            received += chunk.length;
            if (this.traffic) this.traffic[archive ? "archiveBytes" : "metadataBytes"] += chunk.length;
            if (received > asset.size) break;
            chunks.push(chunk);
          }
        } catch (error) { throw transportFailure(error, "Could not read the GitHub release asset."); }
        if (received > asset.size) throw new GitHubIntegrityError("Release asset exceeds its advertised size.");
        const bytes = Buffer.concat(chunks);
        if (received !== asset.size || "sha256:" + createHash("sha256").update(bytes).digest("hex") !== asset.digest) {
          throw new GitHubIntegrityError("Release asset size or SHA-256 does not match GitHub.");
        }
        return bytes;
      }
      const location = response.headers.get("location");
      if (![301, 302, 303, 307, 308].includes(response.status) || !location || !URL.canParse(location, url)) {
        const missing = archive
          ? new MissingReleaseArchive("GitHub release archive returned HTTP " + response.status, asset.id) : missingMetadata;
        return this.reject(repository, response, "GitHub asset download", missing, url.origin === api);
      }
      await discard(response);
      url = new URL(location, url);
      if (url.protocol !== "https:" || url.port || url.username || url.password || !url.hostname.endsWith(".githubusercontent.com")) {
        throw new Error("Unexpected GitHub asset redirect.");
      }
    }
    throw new Error("Too many GitHub asset redirects.");
  }
}
