import { afterEach, describe, expect, it, vi } from "vitest";
import { MissingReleaseArchive } from "../src/github-release-policy";
import { GitHubAccessError, GitHubIntegrityError, GitHubReleases, GitHubSession } from "../src/github-releases";
import { sha256 } from "../src/release-cache";

const repository = "example/tools";
const api = "https://api.github.com/repos/example/tools/releases";
const row = { id: 10, tag_name: "v1.0.0", draft: false, prerelease: false };
const tag = { id: row.id, version: "1.0.0", tagName: row.tag_name };
const bytes = Buffer.from("fixture");
const tgz = { id: 9, name: "tool.tgz", state: "uploaded", digest: sha256(bytes), size: bytes.length };
const metadata = { ...tgz, id: 11, name: "tool.tgz.metadata.json" };
const token = "fixture-secret";
const client = () => new GitHubReleases(token);
const status = (code: number, headers?: HeadersInit) => new Response(null, { status: code, headers });
const notFound = () => status(404);
const missingRequest = (probe: () => Response) => {
  const request = vi.fn().mockImplementationOnce(notFound).mockImplementationOnce(probe);
  vi.stubGlobal("fetch", request);
  return request;
};

afterEach(() => vi.unstubAllGlobals());

describe("GitHub repository access checks", () => {
  it.each([
    ["credentials", () => status(401), "denied"],
    ["permissions", () => status(403), "denied"],
    ["primary limit", () => status(403, { "x-ratelimit-remaining": "0" }), "offline"],
    ["retry delay", () => status(403, { "retry-after": "42" }), "offline"],
    ["secondary limit", () => Response.json({ message: "You have exceeded a secondary rate limit" },
      { status: 403, headers: { "x-ratelimit-remaining": "8" } }), "offline"],
    ["throttling", () => status(429), "offline"],
    ["outage", () => status(503), "offline"],
    ["timeout", () => { throw new DOMException("URL with secrets", "TimeoutError"); }, "offline"],
    ["DNS error", () => { throw new Error("fetch failed", { cause: { code: "ENOTFOUND" } }); }, "offline"],
    ["certificate", () => { throw new Error("fetch failed", { cause: { code: "CERT_HAS_EXPIRED" } }); }, "uncertain"],
    ["unexpected failure", () => { throw new Error(token); }, "uncertain"],
    ["unclassified failure", () => { throw new Error("offline"); }, "uncertain"],
    ["broken response", () => new Response("not JSON"), "uncertain"],
    ["partial list", () => Response.json([], { headers: { "content-range": "bytes 0-1/99" } }), "uncertain"]
  ] as const)("classifies %s without logging the credentials", async (_, reply, kind) => {
    vi.stubGlobal("fetch", vi.fn(reply));
    const error = await client().tags(repository).catch(error => error);
    expect(error).toBeInstanceOf(GitHubAccessError);
    expect(error.kind).toBe(kind);
    expect(error.message).not.toContain(token);
  });

  it("redacts interrupted responses while honoring a received authentication status", async () => {
    const interrupted = (code: number) => new Response(new ReadableStream({
      start(controller) { controller.error(Object.assign(new Error(token), { code: "ECONNRESET" })); }
    }), { status: code });
    vi.stubGlobal("fetch", vi.fn().mockReturnValueOnce(interrupted(200)).mockReturnValueOnce(interrupted(401)));
    await expect(client().tags(repository)).rejects.toMatchObject({
      kind: "offline", message: "Could not read the GitHub release response."
    });
    await expect(client().tags(repository)).rejects.toMatchObject({
      kind: "denied", message: "GitHub release listing returned HTTP 401"
    });
  });

  it("ignores an unusable summary and does not infer a withdrawal from an invalid asset list", async () => {
    const check = client();
    vi.stubGlobal("fetch", vi.fn()
      .mockResolvedValueOnce(Response.json([{ ...row, assets: [null] }]))
      .mockResolvedValueOnce(Response.json([{ id: 9, state: "uploaded" }])));
    expect(await check.tags(repository)).toEqual([tag]);
    await expect(check.assets(repository, tag)).rejects.toMatchObject({ kind: "uncertain" });
  });

  it("discards in-memory listings for subsequent package rules after a denied download", async () => {
    const check = client();
    const fetcher = vi.fn()
      .mockResolvedValueOnce(Response.json([row]))
      .mockResolvedValueOnce(Response.json([tgz]))
      .mockResolvedValueOnce(status(401))
      .mockResolvedValueOnce(status(401))
      .mockResolvedValueOnce(status(401));
    vi.stubGlobal("fetch", fetcher);
    expect(await check.tags(repository)).toEqual([tag]);
    expect(await check.assets(repository, tag)).toEqual([tgz]);
    await expect(check.download(repository, tgz)).rejects.toMatchObject({ kind: "denied" });
    await expect(check.assets(repository, tag)).rejects.toMatchObject({ kind: "denied" });
    await expect(check.tags(repository)).rejects.toMatchObject({ kind: "denied" });
    expect(fetcher).toHaveBeenCalledTimes(5);
  });

  it("does not send malformed credentials", async () => {
    const fetcher = vi.fn();
    vi.stubGlobal("fetch", fetcher);
    await expect(new GitHubReleases("test\ninvalid").tags(repository)).rejects.toMatchObject({ kind: "uncertain" });
    expect(fetcher).not.toHaveBeenCalled();
  });

  it.each([
    ["archive", () => client().download(repository, tgz)],
    ["asset info", () => client().confirmArchive(repository, tgz)],
    ["asset list", () => client().assets(repository, tag)]
  ] as const)("confirms a missing %s using the same credentials on the same repository", async (_, run) => {
    const fetcher = missingRequest(() => Response.json([row]));
    await expect(run()).rejects.toBeInstanceOf(MissingReleaseArchive);
    expect(fetcher).toHaveBeenCalledTimes(2);
    const [url, init] = fetcher.mock.calls[1];
    expect(url.href).toBe(api + "?per_page=1");
    const headers = new Headers(init.headers);
    expect(headers.get("authorization")).toBe("Bearer " + token);
    expect(headers.get("accept")).toBe("application/vnd.github+json");
    expect(headers.has("if-none-match")).toBe(false);
  });

  it.each([
    ["a second 404", notFound, "denied"],
    ["repository gone", () => status(410), "denied"],
    ["unauthorized", () => status(401), "denied"],
    ["permissions", () => status(403), "denied"],
    ["throttling", () => status(429), "uncertain"],
    ["outage", () => status(502), "uncertain"],
    ["connection failure", () => { throw new Error("offline"); }, "uncertain"],
    ["invalid response", () => Response.json({}), "uncertain"],
    ["invalid release", () => Response.json([{ id: 1 }]), "uncertain"],
    ["partial response", () => Response.json([], { headers: { "content-range": "bytes 0-1/99" } }), "uncertain"]
  ] as const)("does not permit offline fallback after 404 and %s", async (_, probe, kind) => {
    missingRequest(probe);
    await expect(client().confirmArchive(repository, tgz)).rejects.toMatchObject({ kind });
  });

  it("confirms a repository 404 and never treats a contradictory probe as an empty catalog", async () => {
    missingRequest(notFound);
    await expect(client().tags(repository)).rejects.toMatchObject({ kind: "denied" });
    missingRequest(() => Response.json([]));
    await expect(client().tags(repository)).rejects.toMatchObject({ kind: "uncertain" });
  });

  it("distinguishes a missing optional metadata file from a missing archive", async () => {
    missingRequest(() => Response.json([row]));
    await expect(client().download(repository, metadata)).rejects.toMatchObject({ kind: "uncertain" });
    missingRequest(notFound);
    await expect(client().download(repository, metadata)).rejects.toMatchObject({ kind: "denied" });
  });

  it.each([403, 404])("never uses a CDN %i to infer revoked access to the repository", async code => {
    const fetcher = vi.fn()
      .mockResolvedValueOnce(Response.redirect("https://release-assets.githubusercontent.com/fixture?signature=private"))
      .mockResolvedValueOnce(status(code));
    vi.stubGlobal("fetch", fetcher);
    await expect(client().download(repository, tgz)).rejects.toMatchObject({ kind: "uncertain" });
    expect(fetcher).toHaveBeenCalledTimes(2);
    expect(new Headers(fetcher.mock.calls[1][1].headers).has("authorization")).toBe(false);
  });

  it("distinguishes invalid JSON, inconsistent asset information, and changed bytes", async () => {
    vi.stubGlobal("fetch", vi.fn()
      .mockResolvedValueOnce(new Response("not json"))
      .mockResolvedValueOnce(Response.json({ ...tgz, name: "changed.tgz" }))
      .mockResolvedValueOnce(new Response(Buffer.alloc(bytes.length))));
    await expect(client().confirmArchive(repository, tgz)).rejects.toMatchObject({ kind: "uncertain" });
    await expect(client().confirmArchive(repository, tgz)).rejects.toBeInstanceOf(GitHubIntegrityError);
    await expect(client().download(repository, tgz)).rejects.toBeInstanceOf(GitHubIntegrityError);
  });
});

describe("GitHub conditional checks", () => {
  it.each([['W/"abc"', '"abc"'], ['"abc"', 'W/"abc"']])("accepts weakly equivalent %s and %s", async (first, next) => {
    const validators = new GitHubSession();
    const fetcher = vi.fn()
      .mockResolvedValueOnce(Response.json([row], { headers: { etag: first } }))
      .mockResolvedValueOnce(status(304, { etag: next }));
    vi.stubGlobal("fetch", fetcher);
    await new GitHubReleases(token, validators).tags(repository);
    expect(await new GitHubReleases(token, validators).tags(repository)).toEqual([tag]);
    expect(new Headers(fetcher.mock.calls[1][1].headers).get("if-none-match")).toBe(first);
  });

  it("revalidates every release page when a 304 omits its pagination link", async () => {
    const validators = new GitHubSession();
    const fetcher = vi.fn()
      .mockResolvedValueOnce(Response.json([row], { headers: { etag: '"one"', link: '<?page=2>; rel="next"' } }))
      .mockResolvedValueOnce(Response.json([{ ...row, id: 11, tag_name: "v1.1.0" }], { headers: { etag: 'W/"two"' } }))
      .mockResolvedValueOnce(status(304))
      .mockResolvedValueOnce(Response.json([], { headers: { etag: '"new"' } }));
    vi.stubGlobal("fetch", fetcher);
    expect(await new GitHubReleases(token, validators).tags(repository)).toHaveLength(2);
    expect(await new GitHubReleases(token, validators).tags(repository)).toEqual([tag]);
    expect(fetcher.mock.calls.map(([, init]) => new Headers(init.headers).get("if-none-match")))
      .toEqual([null, null, '"one"', 'W/"two"']);
    expect(fetcher.mock.calls[3][0].search).toBe("?page=2");
  });

  it("rechecks a shared client's listings after a different gate revoked access", async () => {
    const fetcher = vi.fn()
      .mockResolvedValueOnce(Response.json([row]))
      .mockResolvedValueOnce(Response.json([tgz]))
      .mockResolvedValueOnce(Response.json([]))
      .mockResolvedValueOnce(Response.json([]));
    vi.stubGlobal("fetch", fetcher);
    const check = client();
    expect(await check.tags(repository, 1)).toEqual([tag]);
    expect(await check.assets(repository, tag)).toEqual([tgz]);
    expect(await check.tags(repository, 2)).toEqual([]);
    expect(await check.assets(repository, tag)).toEqual([]);
    expect(fetcher).toHaveBeenCalledTimes(4);
  });

  it.each([
    [403, { "retry-after": "23", "x-ratelimit-remaining": "0", "x-ratelimit-reset": "900" }, 23],
    [403, { "x-ratelimit-remaining": "0", "x-ratelimit-reset": "1090" }, 90],
    [429, {}, 60]
  ] as const)("observes the GitHub %i retry window %j across repositories", async (code, headers, seconds) => {
    const session = new GitHubSession();
    const read = (credential = token, repo = repository) => new GitHubReleases(credential, session).tags(repo);
    const fetcher = vi.fn()
      .mockResolvedValueOnce(status(code, headers))
      .mockResolvedValueOnce(Response.json([row]))
      .mockResolvedValueOnce(Response.json([]));
    vi.stubGlobal("fetch", fetcher);
    const time = vi.spyOn(Date, "now").mockReturnValue(1_000_000);
    try {
      await expect(read()).rejects.toMatchObject({ kind: "offline" });
      time.mockReturnValue(1_000_000 + seconds * 1000 - 1);
      await expect(read(token, "other/repo")).rejects.toMatchObject({ kind: "offline" });
      expect(fetcher).toHaveBeenCalledOnce();
      expect(await read("different")).toEqual([tag]);
      time.mockReturnValue(1_000_000 + seconds * 1000);
      expect(await read()).toEqual([]);
      expect(fetcher).toHaveBeenCalledTimes(3);
    } finally { time.mockRestore(); }
  });

  it("backs off repeated secondary limits and resets the wait after success", async () => {
    const session = new GitHubSession();
    const read = () => new GitHubReleases(undefined, session).tags(repository);
    const fetcher = vi.fn().mockResolvedValueOnce(status(429)).mockResolvedValueOnce(status(429))
      .mockResolvedValueOnce(Response.json([])).mockResolvedValueOnce(status(429)).mockResolvedValueOnce(Response.json([]));
    vi.stubGlobal("fetch", fetcher);
    const time = vi.spyOn(Date, "now").mockReturnValue(0);
    try {
      await expect(read()).rejects.toMatchObject({ kind: "offline" });
      time.mockReturnValue(60_000);
      await expect(read()).rejects.toMatchObject({ kind: "offline" });
      time.mockReturnValue(179_999);
      await expect(read()).rejects.toMatchObject({ kind: "offline" });
      expect(fetcher).toHaveBeenCalledTimes(2);
      time.mockReturnValue(180_000);
      expect(await read()).toEqual([]);
      await expect(read()).rejects.toMatchObject({ kind: "offline" });
      time.mockReturnValue(240_000);
      expect(await read()).toEqual([]);
    } finally { time.mockRestore(); }
  });

  it("coalesces asset requests within one check and validates the next check independently", async () => {
    const validators = new GitHubSession();
    const fetcher = vi.fn()
      .mockResolvedValueOnce(status(503))
      .mockResolvedValueOnce(Response.json([tgz], { headers: { etag: '"asset"' } }))
      .mockResolvedValueOnce(status(304, { etag: '"asset"' }));
    vi.stubGlobal("fetch", fetcher);
    const first = new GitHubReleases(token, validators);
    await expect(first.assets(repository, tag)).rejects.toMatchObject({ kind: "offline" });
    const [assets, concurrent] = await Promise.all([first.assets(repository, tag), first.assets(repository, tag)]);
    expect(concurrent).toBe(assets);
    expect(await first.assets(repository, tag)).toBe(assets);
    expect(await new GitHubReleases(token, validators).assets(repository, tag)).toEqual([tgz]);
    expect(fetcher).toHaveBeenCalledTimes(3);
    expect(new Headers(fetcher.mock.calls[2][1].headers).get("if-none-match")).toBe('"asset"');
  });

  it("never resends a wildcard validator or reuses a page after access was denied", async () => {
    const validators = new GitHubSession();
    const fetcher = vi.fn()
      .mockResolvedValueOnce(Response.json([row], { headers: { etag: "*" } }))
      .mockResolvedValueOnce(Response.json([row], { headers: { etag: '"valid"' } }))
      .mockResolvedValueOnce(status(401))
      .mockResolvedValueOnce(status(304));
    vi.stubGlobal("fetch", fetcher);
    const get = () => new GitHubReleases(token, validators);
    await get().tags(repository);
    await get().tags(repository);
    await expect(get().assets(repository, tag)).rejects.toMatchObject({ kind: "denied" });
    await expect(get().tags(repository)).rejects.toMatchObject({ kind: "uncertain" });
    expect(fetcher.mock.calls.every(([, init]) => !new Headers(init.headers).has("if-none-match"))).toBe(true);
  });

  it("rejects an unsolicited or mismatched 304, including after a credential change", async () => {
    const validators = new GitHubSession();
    const fetcher = vi.fn()
      .mockResolvedValueOnce(Response.json([row], { headers: { etag: '"first"' } }))
      .mockResolvedValueOnce(status(304))
      .mockResolvedValueOnce(status(304, { etag: '"second"' }))
      .mockResolvedValueOnce(status(304));
    vi.stubGlobal("fetch", fetcher);
    const read = (credential: string) => new GitHubReleases(credential, validators).tags(repository);
    await read(token);
    await expect(read("different")).rejects.toMatchObject({ kind: "uncertain" });
    await expect(read(token)).rejects.toMatchObject({ kind: "uncertain" });
    await expect(read(token)).rejects.toMatchObject({ kind: "uncertain" });
    expect(fetcher.mock.calls.map(([, init]) => new Headers(init.headers).get("if-none-match")))
      .toEqual([null, null, '"first"', null]);
  });
});
