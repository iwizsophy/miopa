import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { githubToken } from "../src/github-releases";
import { fetchPolicy, maxPolicyBytes, PolicyOffline, policySource, type SharedPolicySource } from "../src/policy-source";

vi.mock("../src/github-releases", () => ({ githubToken: vi.fn() }));

const repository = "My-Org/Team.Tools_v1";
const defaults = policySource({ repository });

describe("shared policy settings", () => {
  it("normalizes only the repository, applies defaults and accepts the interval limits", () => {
    expect(defaults).toEqual({ repository: "my-org/team.tools_v1", path: "miopa.policy.json",
      ref: undefined, refreshMinutes: 5, maxAgeHours: 24 });
    for (const [refreshMinutes, maxAgeHours] of [[1, 1], [60, 72]]) {
      const settings = { path: ".github/Security/RULES.json", ref: "releases/v1.0", refreshMinutes, maxAgeHours };
      expect(policySource({ repository, ...settings })).toEqual({ repository: defaults.repository, ...settings });
    }
  });

  it("rejects malformed settings, remote credentials and alternate hosts", () => {
    for (const input of [null, 1, [], repository, {}, { repository, token: "secret" }, { repository, url: "https://example.test" }]) {
      expect(() => policySource(input as SharedPolicySource)).toThrow(/sharedPolicy/);
    }
    for (const value of [null, 1, "", "org", "owner/.", "owner/..", "/repo", "owner/", "owner/repo/other",
      "https://github.com/a/b", "owner:secret@host/repo", "owner/repo?ref=x", "a\\b", "a/%2e%2e"]) {
      expect(() => policySource({ repository: value as string })).toThrow(/repository/);
    }
  });

  it.each(["path", "ref"])("rejects traversal, URL components and oversized %s", field => {
    const limit = field === "path" ? 1024 : 255;
    expect(() => policySource({ repository, [field]: "a".repeat(limit) })).not.toThrow();
    for (const value of [null, false, 1, "", ".", "..", "/file", "file/", "x//y", "x/./y", "x/../y", "x\\y",
      "%2f", "file#suffix", "file?ref=main", "host:port", "file\nname", "a".repeat(limit + 1)]) {
      expect(() => policySource({ repository, [field]: value })).toThrow(new RegExp(field));
    }
  });

  it.each(["refreshMinutes", "maxAgeHours"])("requires a bounded integer for %s", field => {
    for (const value of [null, false, "1", -1, 0, 1.5, NaN, Infinity, field === "refreshMinutes" ? 61 : 73]) {
      expect(() => policySource({ repository, [field]: value })).toThrow(/sharedPolicy/);
    }
  });
});

describe("GitHub shared policy transport", () => {
  const fetcher = vi.fn<typeof fetch>();
  const token = "fixture-secret";
  beforeEach(() => {
    vi.mocked(githubToken).mockReset().mockResolvedValue(token);
    vi.stubGlobal("fetch", fetcher.mockReset());
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("requests raw content on the GitHub API with a private credential, an explicit ref and no redirects", async () => {
    const source = policySource({ repository, path: "Rules/Policy.json", ref: "teams/Stable" });
    const text = '{"team":"München"}';
    fetcher.mockResolvedValueOnce(new Response(text));
    expect(await fetchPolicy(source)).toBe(text);
    expect(fetcher).toHaveBeenCalledOnce();
    const [url, init] = fetcher.mock.calls[0];
    expect(String(url)).toBe("https://api.github.com/repos/my-org/team.tools_v1/contents/Rules/Policy.json?ref=teams%2FStable");
    expect(init?.redirect).toBe("manual");
    expect(init?.signal).toBeInstanceOf(AbortSignal);
    const headers = new Headers(init?.headers);
    expect(headers.get("authorization")).toBe("Bearer " + token);
    expect(headers.get("accept")).toBe("application/vnd.github.raw+json");
    expect(headers.get("cache-control")).toBe("no-cache");
    expect(headers.get("user-agent")).toBe("miopa");
  });

  it("omits authentication and ref for anonymous reads of the default branch", async () => {
    vi.mocked(githubToken).mockResolvedValueOnce(undefined);
    fetcher.mockResolvedValueOnce(new Response("{}"));
    expect(await fetchPolicy(defaults)).toBe("{}");
    const [url, init] = fetcher.mock.calls[0];
    expect(String(url)).toBe("https://api.github.com/repos/my-org/team.tools_v1/contents/miopa.policy.json");
    expect(new Headers(init?.headers).has("authorization")).toBe(false);
  });

  it("rejects malformed credentials before sending a request, without disclosing the credential", async () => {
    for (const suffix of [" extra", "\r\nx-test: 1", "\u0000", "\u007f", "é"]) {
      vi.mocked(githubToken).mockResolvedValueOnce(token + suffix);
      await expect(fetchPolicy(defaults)).rejects.toThrow(/^Invalid GitHub credential\.$/);
    }
    expect(fetcher).not.toHaveBeenCalled();
  });

  it.each([301, 302, 304, 401, 403, 404, 410, 422])("does not reuse cached access or expose the body for HTTP %i", async status => {
    const response = new Response(status === 304 ? null : token, { status, headers: { location: "https://example.test/" + token } });
    fetcher.mockResolvedValueOnce(response);
    const result = fetchPolicy(defaults);
    await expect(result).rejects.not.toBeInstanceOf(PolicyOffline);
    await expect(result).rejects.toThrow("HTTP " + status);
    await expect(result).rejects.not.toThrow(token);
    expect(fetcher).toHaveBeenCalledOnce();
    if (response.body) expect(response.bodyUsed).toBe(true);
  });

  it("does not grant offline policy access from a 403 response message alone", async () => {
    fetcher.mockResolvedValueOnce(Response.json({ message: "You have exceeded a secondary rate limit." }, { status: 403 }));
    const result = fetchPolicy(defaults);
    await expect(result).rejects.not.toBeInstanceOf(PolicyOffline);
    await expect(result).rejects.toThrow("HTTP 403");
  });

  it("treats explicit rate limiting and service failures as temporary", async () => {
    for (const response of [
      new Response(null, { status: 403, headers: { "retry-after": "60" } }),
      new Response(null, { status: 403, headers: { "x-ratelimit-remaining": "0" } }),
      ...[429, 500, 502, 503, 504].map(status => new Response(null, { status }))
    ]) {
      fetcher.mockResolvedValueOnce(response);
      await expect(fetchPolicy(defaults)).rejects.toBeInstanceOf(PolicyOffline);
    }
  });

  it("limits the request to 30 seconds and treats a connection timeout as temporary", async () => {
    const timeout = vi.spyOn(AbortSignal, "timeout").mockReturnValueOnce(AbortSignal.abort(new DOMException(token, "TimeoutError")));
    fetcher.mockImplementationOnce(async (_, init) => {
      init?.signal?.throwIfAborted();
      throw new Error("expected the request to time out");
    });
    await expect(fetchPolicy(defaults)).rejects.toBeInstanceOf(PolicyOffline);
    expect(timeout).toHaveBeenCalledWith(30_000);
  });

  it("recognizes direct network errors and nested fetch failures, excluding TLS and unknown errors", async () => {
    for (const code of ["ENOTFOUND", "EAI_AGAIN", "ENETUNREACH", "ECONNRESET", "UND_ERR_CONNECT_TIMEOUT", "UND_ERR_SOCKET"]) {
      const cause = Object.assign(new Error(token), { code });
      for (const error of [cause, new TypeError(token, { cause })]) {
        fetcher.mockRejectedValueOnce(error);
        const result = fetchPolicy(defaults);
        await expect(result).rejects.toBeInstanceOf(PolicyOffline);
        await expect(result).rejects.not.toThrow(token);
      }
    }
    for (const cause of [new TypeError(token, { cause: { code: "CERT_HAS_EXPIRED" } }), new Error(token), token, null]) {
      fetcher.mockRejectedValueOnce(cause);
      const result = fetchPolicy(defaults);
      await expect(result).rejects.not.toBeInstanceOf(PolicyOffline);
      await expect(result).rejects.toThrow(/^Could not verify the GitHub policy connection\.$/);
    }
  });

  it("rejects missing, partial or declared oversized bodies before decoding", async () => {
    for (const response of [new Response(null), new Response("{}", { status: 206 }),
      new Response("{}", { headers: { "content-range": "bytes 0-1/3" } }),
      new Response("{}", { headers: { "content-length": String(maxPolicyBytes + 1) } })]) {
      fetcher.mockResolvedValueOnce(response);
      await expect(fetchPolicy(defaults)).rejects.toThrow(/complete shared policy/);
      if (response.body) expect(response.bodyUsed).toBe(true);
    }
  });

  it("checks declared sizes against bytes, allowing decoded compression and preserving a BOM for JSON validation", async () => {
    const text = '\uFEFF{"team":"München"}';
    const bytes = Buffer.byteLength(text);
    for (const headers of [
      new Headers({ "content-length": String(bytes) }),
      new Headers({ "content-length": "100", "content-encoding": "gzip" })
    ]) {
      fetcher.mockResolvedValueOnce(new Response(text, { headers }));
      expect(await fetchPolicy(defaults)).toBe(text);
    }
    for (const length of ["-1", "NaN", "0", String(text.length), String(bytes + 1)]) {
      fetcher.mockResolvedValueOnce(new Response(text, { headers: { "content-length": length, "content-encoding": "Identity" } }));
      await expect(fetchPolicy(defaults)).rejects.toThrow(/complete/);
    }
  });

  it("never treats a failed cancellation as an authorization or availability signal", async () => {
    const body = new ReadableStream<Uint8Array>({ cancel() { throw new Error(token); } });
    fetcher.mockResolvedValueOnce(new Response(body, { status: 401 }));
    await expect(fetchPolicy(defaults)).rejects.toThrow(/HTTP 401/);
  });

  it("allows exactly 1 MiB and cancels a chunked stream that exceeds the limit by one byte", async () => {
    expect(maxPolicyBytes).toBe(1024 * 1024);
    const text = "x".repeat(maxPolicyBytes);
    fetcher.mockResolvedValueOnce(new Response(text));
    expect((await fetchPolicy(defaults)).length).toBe(maxPolicyBytes);
    const cancel = vi.fn();
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array(maxPolicyBytes));
        controller.enqueue(new Uint8Array(1));
      },
      cancel
    });
    fetcher.mockResolvedValueOnce(new Response(body));
    await expect(fetchPolicy(defaults)).rejects.toThrow(/1 MiB/);
    expect(cancel).toHaveBeenCalledOnce();
    expect(body.locked).toBe(false);
  });

  it("rejects invalid UTF-8 and interrupted bodies even if a valid prefix was received", async () => {
    const interrupted = new ReadableStream<Uint8Array>({
      start(controller) { controller.enqueue(Buffer.from("{}")); },
      pull(controller) { controller.error(new DOMException(token, "TimeoutError")); }
    });
    for (const response of [new Response(new Uint8Array([0xc3, 0x28])), new Response(interrupted)]) {
      fetcher.mockResolvedValueOnce(response);
      const result = fetchPolicy(defaults);
      await expect(result).rejects.not.toBeInstanceOf(PolicyOffline);
      await expect(result).rejects.toThrow(/Invalid or incomplete/);
      await expect(result).rejects.not.toThrow(token);
      expect(response.body?.locked).toBe(false);
    }
  });
});
