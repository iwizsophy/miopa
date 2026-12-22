import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { isDeepStrictEqual, promisify } from "node:util";
import semver from "semver";
import { MissingReleaseArchive, type CheckedAsset, type ReleaseAsset, type ReleaseTag } from "./github-release-policy";

const api = "https://api.github.com";
const timeoutMs = 30_000;

export async function githubToken(): Promise<string | undefined> {
  const token = process.env.GH_TOKEN || process.env.GITHUB_TOKEN;
  if (token) return token;
  try {
    const result = await promisify(execFile)("gh", ["auth", "token", "--hostname", "github.com"],
      { timeout: 5_000, windowsHide: true, encoding: "utf8" });
    return result.stdout.trim() || undefined;
  } catch {
    // GitHub allows anonymous reads of public releases.
    return undefined;
  }
}

export class GitHubReleases {
  private readonly catalogs = new Map<string, Promise<ReleaseTag[]>>();
  constructor(private readonly token?: string) {}

  private async request(url: URL, accept: string): Promise<Response> {
    const headers: Record<string, string> = { accept, "user-agent": "miopa" };
    if (url.origin === api && this.token) headers.authorization = "Bearer " + this.token;
    try {
      return await fetch(url, { headers, redirect: "manual", signal: AbortSignal.timeout(timeoutMs) });
    } catch {
      throw new Error("Could not reach GitHub Releases.");
    }
  }

  private async pages<T extends { id: number }>(endpoint: string, listing: "releases" | "assets"): Promise<T[]> {
    const entries = new Map<number, T>();
    const url = new URL(endpoint, api);
    url.search = "?per_page=100&page=1";
    const visited = new Set<string>();
    while (!visited.has(url.search)) {
      visited.add(url.search);
      const response = await this.request(url, "application/vnd.github+json");
      if (response.status !== 200) {
        await response.body?.cancel();
        if (listing === "assets" && visited.size === 1 && (response.status === 404 || response.status === 410)) {
          throw new MissingReleaseArchive("GitHub release is unavailable.");
        }
        throw new Error("GitHub release listing returned HTTP " + response.status);
      }
      const items: unknown = await response.json().catch(() => undefined);
      if (!Array.isArray(items)) throw new Error("Invalid GitHub release listing.");
      for (const item of items) {
        if (!item || !Number.isSafeInteger(item.id) || item.id < 1) throw new Error("Invalid GitHub release listing entry.");
        const previous = entries.get(item.id);
        if (previous && !isDeepStrictEqual(previous, item)) throw new Error("GitHub release listing changed during pagination.");
        entries.set(item.id, item);
      }
      const next = /<([^>]+)>\s*;\s*rel="next"/i.exec(response.headers.get("link") ?? "");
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

  tags(repository: string): Promise<ReleaseTag[]> {
    let catalog = this.catalogs.get(repository);
    if (!catalog) {
      catalog = this.listTags(repository);
      this.catalogs.set(repository, catalog);
    }
    return catalog;
  }

  private async listTags(repository: string): Promise<ReleaseTag[]> {
    const rows = await this.pages<{ id: number; tag_name: string; draft: boolean; prerelease: boolean; assets?: ReleaseAsset[] }>(
      "/repos/" + repository + "/releases", "releases");
    const tags: ReleaseTag[] = [];
    for (const row of rows) {
      if (typeof row.draft !== "boolean" || typeof row.prerelease !== "boolean" ||
          typeof row.tag_name !== "string") throw new Error("Invalid GitHub release entry.");
      const tag = semver.parse(row.tag_name);
      if (!row.draft && !row.prerelease && tag && !tag.prerelease.length) {
        tags.push({ id: row.id, version: tag.version, ...(Array.isArray(row.assets) && { assets: row.assets }) });
      }
    }
    return tags;
  }

  assets(repository: string, release: ReleaseTag): Promise<ReleaseAsset[]> {
    return this.pages("/repos/" + repository + "/releases/" + release.id + "/assets", "assets");
  }

  // After a failed archive GET, the release and its asset list may still
  // agree on stale information. Check the individual asset without its bytes.
  async confirmArchive(repository: string, asset: CheckedAsset): Promise<void> {
    const url = new URL("/repos/" + repository + "/releases/assets/" + asset.id, api);
    const response = await this.request(url, "application/vnd.github+json");
    if (response.status !== 200) {
      await response.body?.cancel();
      if (response.status === 404 || response.status === 410) {
        throw new MissingReleaseArchive("GitHub release archive is unavailable.", asset.id);
      }
      throw new Error("GitHub release asset lookup returned HTTP " + response.status);
    }
    const current = await response.json() as ReleaseAsset;
    if (current?.id !== asset.id || current.state !== "uploaded" || current.name !== asset.name ||
        current.size !== asset.size || current.digest !== asset.digest) {
      throw new Error("GitHub archive details disagree with the release listing.");
    }
  }

  async download(repository: string, asset: ReleaseAsset & { digest: string }): Promise<Buffer> {
    let url = new URL("/repos/" + repository + "/releases/assets/" + asset.id, api);
    for (let redirects = 0; redirects <= 5; redirects++) {
      const response = await this.request(url, "application/octet-stream");
      if (response.status === 200 && response.body && !response.headers.has("content-range")) {
        const chunks: Uint8Array[] = [];
        let received = 0;
        try {
          for await (const chunk of response.body) {
            received += chunk.length;
            if (received > asset.size) break;
            chunks.push(chunk);
          }
        } catch { throw new Error("Could not read the GitHub release asset."); }
        if (received > asset.size) throw new Error("Release asset exceeds its advertised size.");
        const bytes = Buffer.concat(chunks);
        if (received !== asset.size || "sha256:" + createHash("sha256").update(bytes).digest("hex") !== asset.digest) {
          throw new Error("Release asset size or SHA-256 does not match GitHub.");
        }
        return bytes;
      }
      const location = response.headers.get("location");
      await response.body?.cancel();
      if (url.origin === api && /\.tgz$/i.test(asset.name) && (response.status === 404 || response.status === 410)) {
        throw new MissingReleaseArchive("GitHub release archive returned HTTP " + response.status, asset.id);
      }
      if (![301, 302, 303, 307, 308].includes(response.status) || !location || !URL.canParse(location, url)) {
        throw new Error("GitHub asset download returned HTTP " + response.status);
      }
      url = new URL(location, url);
      if (url.protocol !== "https:" || url.port || url.username || url.password || !url.hostname.endsWith(".githubusercontent.com")) {
        throw new Error("Unexpected GitHub asset redirect.");
      }
    }
    throw new Error("Too many GitHub asset redirects.");
  }
}
