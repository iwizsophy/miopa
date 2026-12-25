import { afterEach, describe, expect, it, vi } from "vitest";
import { GitHubReleases, githubToken } from "../src/github-releases";
import { sha256 } from "../src/release-cache";

describe("GitHub Releases API", () => {
  afterEach(() => { vi.unstubAllGlobals(); vi.unstubAllEnvs(); });
  const bytes = Buffer.from("release");
  const asset = { id: 8, name: "x.tgz", state: "uploaded", size: bytes.length, digest: sha256(bytes) };
  const repo = "team/repo";

  it("uses the runtime token in preference to the fallback token", async () => {
    vi.stubEnv("GH_TOKEN", "primary"); vi.stubEnv("GITHUB_TOKEN", "fallback");
    expect(await githubToken()).toBe("primary");
    vi.stubEnv("GH_TOKEN", "");
    expect(await githubToken()).toBe("fallback");
  });

  it("handles direct asset bytes for anonymous public releases", async () => {
    const fetcher = vi.fn(async (_: URL, init: RequestInit) => {
      expect(new Headers(init.headers).has("authorization")).toBe(false);
      expect(new Headers(init.headers).get("accept")).toBe("application/octet-stream");
      return new Response(bytes);
    });
    vi.stubGlobal("fetch", fetcher);
    expect(await new GitHubReleases().download(repo, asset)).toEqual(bytes);
    expect(fetcher.mock.calls[0][0].href).toBe("https://api.github.com/repos/team/repo/releases/assets/8");
  });

  it("uses anonymous access when no token or GitHub CLI is available", async () => {
    vi.stubEnv("GH_TOKEN", undefined);
    vi.stubEnv("GITHUB_TOKEN", undefined);
    vi.stubEnv("PATH", "");
    expect(await githubToken()).toBeUndefined();
  });

  it.each([
    ["oversized", () => new Response(Buffer.concat([bytes, bytes])), /size/],
    ["truncated", () => new Response(bytes.subarray(1)), /size/],
    ["changed", () => new Response(Buffer.alloc(bytes.length)), /SHA-256/],
    ["missing body", () => new Response(null, { status: 204 }), /HTTP 204/],
    ["partial", () => new Response(bytes, { headers: { "content-range": "bytes 0-6/7" } }), /HTTP/],
    ["unavailable", () => new Response(null, { status: 403 }), /HTTP 403/],
    ["untrusted redirect", () => Response.redirect("https://example.test/signed?secret=test"), /Unexpected/],
    ["plaintext redirect", () => Response.redirect("http://objects.githubusercontent.com/a"), /Unexpected/],
    ["redirect loop", () => Response.redirect("https://objects.githubusercontent.com/a"), /Too many/]
  ] as const)("rejects %s without revealing signed URLs", async (_, respond, error) => {
    const fetcher = vi.fn(respond);
    vi.stubGlobal("fetch", fetcher);
    await expect(new GitHubReleases("secret").download(repo, asset)).rejects.toThrow(error);
    if (error.source === "Unexpected") expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it.each([
    [() => new Response(null, { status: 403 }), /HTTP 403/],
    [() => new Response("broken json"), /Invalid/],
    [() => Response.json({}), /Invalid/],
    [() => Response.json([{ id: 1, tag_name: "v1.0.0" }]), /Invalid/]
  ] as const)("reports an incomplete listing", async (respond, error) => {
    vi.stubGlobal("fetch", vi.fn(respond));
    await expect(new GitHubReleases().tags(repo)).rejects.toThrow(error);
  });

  it("shares a repository catalog across rules and accepts stable tags with or without v", async () => {
    const fetcher = vi.fn(() => Response.json(["not-semver", "v1.0.1", "1.0.2", "2.0.0-beta.1"].map((tag_name, index) =>
      ({ id: index + 1, tag_name, draft: false, prerelease: false }))));
    vi.stubGlobal("fetch", fetcher);
    const client = new GitHubReleases();
    const [tags, repeated] = await Promise.all([client.tags(repo), client.tags(repo)]);
    expect(tags.map(tag => tag.version)).toEqual(["1.0.1", "1.0.2"]);
    expect(repeated).toBe(tags);
    expect(fetcher).toHaveBeenCalledOnce();
  });

  it("uses GitHub's next-page parameters and counts overlapping release IDs only once", async () => {
    const row = { id: 7, tag_name: "v1.0.1", draft: false, prerelease: false };
    const fetcher = vi.fn(async (url: URL) => {
      expect(url.pathname).toBe("/repos/team/repo/releases");
      if (url.searchParams.get("after") === "cursor7") {
        return Response.json([row, { ...row, id: 8, tag_name: "v1.0.2" }]);
      }
      expect(url.searchParams.get("page")).toBe("1");
      return Response.json([row], { headers: { link: '<https://api.github.com/repositories/12/releases?after=cursor7>; rel="next"' } });
    });
    vi.stubGlobal("fetch", fetcher);
    expect(await new GitHubReleases("fixture").tags(repo)).toEqual([
      { id: 7, version: "1.0.1", tagName: "v1.0.1" }, { id: 8, version: "1.0.2", tagName: "v1.0.2" }
    ]);
    expect(fetcher).toHaveBeenCalledTimes(2);
  });

  it.each([
    ['<?per_page=100&page=1>; rel="next"', /Repeated/],
    ['<https://elsewhere.example/releases?page=2>; rel="next"', /Invalid/]
  ])("stops on an invalid continuation without making another request", async (link, error) => {
    const fetcher = vi.fn(() => Response.json([], { headers: { link } }));
    vi.stubGlobal("fetch", fetcher);
    await expect(new GitHubReleases("fixture").tags(repo)).rejects.toThrow(error);
    expect(fetcher).toHaveBeenCalledOnce();
  });

  it("reports an inconsistent listing instead of combining two revisions of the same release", async () => {
    const release = { id: 3, draft: false, prerelease: false };
    vi.stubGlobal("fetch", vi.fn()
      .mockResolvedValueOnce(Response.json([{ ...release, tag_name: "v1.0.0" }], { headers: { link: '<?page=2>; rel="next"' } }))
      .mockResolvedValueOnce(Response.json([{ ...release, tag_name: "v1.1.0" }])));
    await expect(new GitHubReleases().tags(repo)).rejects.toThrow("changed during pagination");
  });

  it("keeps transport diagnostics out of the warning when an asset stream is interrupted", async () => {
    vi.stubGlobal("fetch", vi.fn(() => new Response(new ReadableStream({
      start(controller) { controller.error(new Error("private transport details")); }
    }))));
    await expect(new GitHubReleases().download(repo, asset)).rejects.toThrow(/^Could not read the GitHub release asset\.$/);
  });
});
