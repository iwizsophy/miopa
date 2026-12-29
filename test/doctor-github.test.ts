import { mkdtemp, readdir, rm, unlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { runDoctor } from "../src/doctor";
import * as client from "../src/doctor-client";
import * as status from "../src/status-probe";
import { policyDigest } from "../src/policy-store";

const gh = vi.hoisted(() => vi.fn());
vi.mock("node:child_process", () => ({ execFile: gh }));
vi.mock("../src/github-cli", () => ({ githubCli: async () => path.resolve("mock-bin/gh") }));

const gate = "http://127.0.0.1:4873/";
const repo = "team/packages";
const listing = "/repos/" + repo + "/releases";
const assets = (id: number) => listing + "/" + id + "/assets";
const policyPath = "/repos/team/policy/contents/shared.json";
const sharedPolicy = { repository: "team/policy", path: "shared.json", ref: "production" };
const name = "@team/widget";
const rule = { repository: repo, assetPattern: "widget-*.tgz", versionRange: "1.x" };
const githubReleases = { [name]: rule };
const document = { schemaVersion: 1, revision: 17, githubReleases };
const tag = (id: number, version: string) => ({ id, tag_name: "v" + version, draft: false, prerelease: false });
const archive = (id: number, file: string) => ({
  id, name: file, state: "uploaded", size: 128, digest: "sha256:" + "a".repeat(64)
});
const widget = archive(11, "widget-1.0.0.tgz");
const token = "secret-credential";
const fetcher = vi.fn<typeof fetch>();
const urls = () => fetcher.mock.calls.map(([input]) => new URL(String(input)));
const paths = () => urls().map(url => url.pathname);
let root: string;
let routes: Record<string, unknown>;

const config = (values: object) => writeFile(path.join(root, "miopa.config.json"),
  JSON.stringify({ mode: "through", ...values }));

async function diagnose(code: number, ...args: string[]) {
  const result = await runDoctor(["--check-github", ...args], root);
  const text = result.lines.join("\n");
  expect(text).not.toMatch(/secret-credential|secret-fallback|secret-response/);
  expect(result.exitCode, text).toBe(code);
  return text;
}

beforeEach(async () => {
  root = await mkdtemp(path.join(os.tmpdir(), "miopa-doctor-github-"));
  vi.spyOn(os, "homedir").mockReturnValue(root);
  for (const key of Object.keys(process.env)) if (key.startsWith("MIOPA_")) vi.stubEnv(key, undefined);
  vi.stubEnv("MIOPA_POLICY_CACHE_DIR", path.join(root, "policies"));
  vi.stubEnv("MIOPA_RELEASE_CACHE_DIR", path.join(root, "releases"));
  gh.mockReset().mockImplementation(() => { throw new Error("GitHub CLI unavailable"); });
  vi.stubEnv("GH_TOKEN", token);
  vi.stubEnv("GITHUB_TOKEN", "secret-fallback");
  await writeFile(path.join(root, ".npmrc"), "registry=" + gate + "\n");
  const settings = { registry: gate };
  vi.spyOn(client, "inspectClient").mockImplementation(async dir => ({
    root: dir, manager: "npm", settings, version: async () => "12.0.0", origins: new Map(), registries: client.clientRegistries(settings, "npm"),
    lockDirs: [dir], ignoredConfigs: [], manifests: [{ label: "package.json", data: {} }]
  }));
  await config({ githubReleases });
  routes = { [policyPath]: document, [listing]: [tag(1, "1.0.0")], [assets(1)]: [widget] };
  vi.stubGlobal("fetch", fetcher.mockReset().mockImplementation(async input => {
    const entry = routes[new URL(String(input)).pathname];
    if (entry === undefined) throw new Error("Unexpected request");
    return typeof entry === "function" ? entry() : Response.json(entry);
  }));
});

afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  const files = await readdir(root);
  await rm(root, { recursive: true, force: true });
  expect(files.sort()).toEqual([".npmrc", "miopa.config.json"]);
  for (const [input, init] of fetcher.mock.calls) {
    const url = new URL(String(input));
    expect(url.origin).toBe("https://api.github.com");
    expect(url.pathname).not.toContain("/releases/assets/");
    expect(init?.redirect).toBe("manual");
    expect(new Headers(init?.headers).get("accept")).toBe(url.pathname === policyPath
      ? "application/vnd.github.raw+json" : "application/vnd.github+json");
  }
});

describe("miopa doctor --check-github", () => {
  it("checks the live policy and local mappings on a fresh machine, sharing listings across packages", async () => {
    const expiresAt = new Date(Date.now() + 600_000).toISOString();
    await config({ sharedPolicy, githubReleases: { other: { ...rule, assetPattern: "other-*.tgz" } } });
    routes[policyPath] = { ...document, expiresAt, allowlist: { packages: {} } };
    routes[assets(1)] = [widget, archive(12, "other-1.0.0.tgz")];
    const text = await diagnose(0);
    expect(text).toContain("GH_TOKEN");
    expect(text).toMatch(/revision 17/i);
    expect(text).toContain(expiresAt);
    expect(text).toMatch(/PASS .*@team\/widget.*team\/packages/);
    expect(text).toMatch(/PASS .*other.*team\/packages/);
    expect(paths()).toEqual([policyPath, listing, assets(1)]);
    expect(urls()[0].searchParams.get("ref")).toBe("production");
    for (const [, init] of fetcher.mock.calls) {
      expect(new Headers(init?.headers).get("authorization")).toBe("Bearer " + token);
    }
  });

  it("checks the actual GitHub source behind an npm alias even without a lockfile", async () => {
    vi.mocked(client.inspectClient).mockResolvedValueOnce({
      ...await client.inspectClient(root), manifests: [{ label: "package.json", data: {
        dependencies: { alias: "npm:@team/widget@^1" }
      } }]
    });
    routes[assets(1)] = [];
    expect(await diagnose(1, "alias")).toContain("FAIL @team/widget");
    expect(paths()).toEqual([listing, assets(1)]);
  });

  it("reports the missing local allowlist in enforce mode before querying releases", async () => {
    await config({ mode: "enforce", githubReleases });
    expect(await diagnose(2)).toContain("allowlist");
    expect(fetcher).not.toHaveBeenCalled();
  });

  it("keeps doctor local by default, restricts probes to the focus and still reports client bypasses", async () => {
    vi.stubEnv("GH_TOKEN", undefined);
    await config({ githubReleases: { ...githubReleases, unused: { ...rule, repository: "other/distribution" } } });
    expect((await runDoctor([], root)).exitCode).toBe(0);
    expect(fetcher).not.toHaveBeenCalled();
    const text = await diagnose(1, "--registry", "https://outside.example.test/", "@Team/widget");
    expect(text).toContain("BYPASS");
    expect(text).toContain("GITHUB_TOKEN");
    expect(text).toMatch(/PASS .*@team\/widget/i);
    expect(paths()).toEqual([listing, assets(1)]);
    expect(new Headers(fetcher.mock.calls[0][1]?.headers).get("authorization")).toBe("Bearer secret-fallback");
  });

  it("reports an unavailable release when a repository is readable but its asset listing vanished", async () => {
    routes[assets(1)] = () => new Response("secret-response", { status: 404 });
    expect(await diagnose(1)).toMatch(/disappeared/);
    expect(paths()).toEqual([listing, assets(1), listing]);
  });

  it("supports public releases anonymously when neither a token nor gh is available", async () => {
    vi.stubEnv("GH_TOKEN", undefined);
    vi.stubEnv("GITHUB_TOKEN", undefined);
    expect(await diagnose(0)).toMatch(/anonymous/i);
    expect(gh).toHaveBeenCalledTimes(1);
    expect(paths()).toEqual([listing, assets(1)]);
    for (const [, init] of fetcher.mock.calls) expect(new Headers(init?.headers).has("authorization")).toBe(false);
  });

  it("uses one GitHub CLI credential for both the shared policy and every listing", async () => {
    await config({ sharedPolicy });
    vi.stubEnv("GH_TOKEN", undefined);
    vi.stubEnv("GITHUB_TOKEN", undefined);
    gh.mockImplementationOnce((_file, _args, _options, done) => done(null, { stdout: token + "\n" }));
    expect(await diagnose(0)).toContain("GitHub CLI");
    expect(gh).toHaveBeenCalledTimes(1);
    expect(gh.mock.calls[0].slice(0, 2)).toEqual([path.resolve("mock-bin/gh"), ["auth", "token", "--hostname", "github.com"]]);
    expect(gh.mock.calls[0][2].cwd).toBe(path.resolve("mock-bin"));
    expect(paths()).toEqual([policyPath, listing, assets(1)]);
    for (const [, init] of fetcher.mock.calls) {
      expect(new Headers(init?.headers).get("authorization")).toBe("Bearer " + token);
    }
  });

  it("does not send malformed credentials or fall back to a different account", async () => {
    vi.stubEnv("GH_TOKEN", token + "\n");
    expect(await diagnose(2)).toMatch(/credential/i);
    expect(fetcher).not.toHaveBeenCalled();
    expect(gh).not.toHaveBeenCalled();
  });

  it("makes no repository requests when the focus has no GitHub mapping", async () => {
    expect(await diagnose(0, "other")).toMatch(/no GitHub Releases mapping/i);
    expect(fetcher).not.toHaveBeenCalled();
  });

  it.each([false, true])("checks startup selections and additional on-demand versions (onDemand=%s)", async onDemand => {
    await config({ githubReleases: { [name]: { ...rule, keepVersions: ["0.8.0"], onDemand } } });
    routes[listing] = [tag(1, "1.0.0"), tag(2, "1.1.0"), tag(3, "0.8.0"), tag(4, "2.0.0"),
      { ...tag(5, "1.2.0"), draft: true }, { ...tag(6, "1.3.0"), prerelease: true }];
    routes[assets(2)] = [archive(21, "widget-1.1.0.tgz"), archive(22, "widget-1.1.0.tgz.metadata.json")];
    routes[assets(3)] = [archive(31, "widget-0.8.0.tgz")];
    await diagnose(0);
    const expected = [listing, assets(2), assets(3)];
    if (onDemand) expected.push(assets(1));
    expect(paths().sort()).toEqual(expected.sort());
  });

  it.each([
    ["no matching stable version", [tag(1, "2.0.0")]],
    ["ambiguous release", [tag(1, "1.0.0"), { ...tag(2, "1.0.0"), tag_name: "1.0.0" }]]
  ] as const)("reports %s without inspecting arbitrary assets", async (_, tags) => {
    routes[listing] = tags;
    expect(await diagnose(1)).toMatch(/FAIL .*@team\/widget/);
    expect(paths()).toEqual([listing]);
  });

  it.each([
    ["missing archive", [archive(12, "other.tgz")]],
    ["multiple matching archives", [widget, { ...widget, id: 12, name: "widget-extra.tgz" }]],
    ["missing digest", [{ ...widget, digest: null }]],
    ["invalid metadata", [widget, { ...archive(12, widget.name + ".metadata.json"), size: 0 }]]
  ] as const)("reports %s using only the complete listing", async (_, entries) => {
    await config({ githubReleases: { [name]: { ...rule, onDemand: true } } });
    routes[listing] = [{ ...tag(1, "1.0.0"), assets: [widget] }];
    routes[assets(1)] = entries;
    expect(await diagnose(1)).toMatch(/FAIL .*@team\/widget/);
    expect(paths()).toEqual([listing, assets(1)]);
  });

  it.each([401, 403, 404])("reports inaccessible repositories (HTTP %s) and continues with the other rules", async status => {
    await config({ githubReleases: { hidden: { ...rule, repository: "team/private" }, ...githubReleases } });
    const hidden = "/repos/team/private/releases";
    routes[hidden] = () => Response.json({ message: "secret-response" }, { status });
    const text = await diagnose(1);
    expect(text).toMatch(/FAIL .*hidden/);
    expect(text).toMatch(/PASS .*@team\/widget/);
    expect(paths().filter(p => p !== hidden)).toEqual([listing, assets(1)]);
    expect(urls().filter(url => url.pathname === hidden).map(url => url.searchParams.get("per_page")))
      .toEqual(status === 404 ? ["100", "1"] : ["100"]);
  });

  it.each([false, true])("continues after an invalid asset and prioritizes incomplete diagnostics (onDemand=%s)", async onDemand => {
    await config({ githubReleases: { [name]: { ...rule, onDemand, keepVersions: ["1.0.0"] } } });
    routes[listing] = [tag(2, "1.1.0"), tag(1, "1.0.0")];
    routes[assets(2)] = [];
    routes[assets(1)] = () => new Response("secret-response", { status: 503 });
    const text = await diagnose(2);
    expect(text).toMatch(/FAIL .*1\.1\.0/);
    expect(text).toMatch(/ERROR .*1\.0\.0/);
    expect(paths()).toEqual([listing, assets(2), assets(1)]);
  });

  it("reports ambiguous startup tags and checks other selected versions", async () => {
    await config({ githubReleases: { [name]: { ...rule, keepVersions: ["1.0.0"] } } });
    routes[listing] = [tag(2, "1.1.0"), tag(3, "1.1.0"), tag(1, "1.0.0")];
    routes[assets(1)] = [{ ...widget, digest: null }];
    const text = await diagnose(1);
    expect(text).toMatch(/FAIL .*1\.1\.0/);
    expect(text).toMatch(/FAIL .*1\.0\.0/);
    expect(paths()).toEqual([listing, assets(1)]);
  });

  it("reports an ambiguous older on-demand version even when the latest release is usable", async () => {
    await config({ githubReleases: { [name]: { ...rule, onDemand: true } } });
    routes[listing] = [tag(1, "1.0.0"), tag(2, "1.0.0"), tag(3, "1.1.0")];
    routes[assets(3)] = [archive(31, "widget-1.1.0.tgz")];
    expect(await diagnose(1)).toMatch(/FAIL .*@team\/widget/);
    expect(paths()).not.toContain(assets(1));
    expect(paths()).not.toContain(assets(2));
  });

  it("does not infer denied access when a 404 probe cannot complete", async () => {
    let count = 0;
    routes[listing] = () => new Response("secret-response", { status: count++ ? 503 : 404 });
    expect(await diagnose(2)).toMatch(/ERROR .*@team\/widget/);
    expect(paths()).toEqual([listing, listing]);
  });

  it("reports a malformed release entry without printing remote data", async () => {
    routes[listing] = [{ id: 1, tag_name: "secret-response" }];
    expect(await diagnose(2)).toMatch(/ERROR .*@team\/widget/);
    expect(paths()).toEqual([listing]);
  });

  it.each([429, 503])("distinguishes temporary HTTP %s failures from missing releases", async status => {
    routes[listing] = () => new Response("secret-response", { status });
    await diagnose(2);
    expect(paths()).toEqual([listing]);
  });

  it.each([
    ["invalid", { ...document, schemaVersion: 0, secret: "secret-response" }],
    ["expired", { ...document, expiresAt: "2001-01-01T00:00:00Z" }]
  ] as const)("stops before probing releases when the policy is %s", async (_, policy) => {
    await config({ sharedPolicy });
    routes[policyPath] = policy;
    await diagnose(2);
    expect(paths()).toEqual([policyPath]);
  });

  it("recognizes a secondary rate limit on the shared policy even with primary quota left", async () => {
    await config({ sharedPolicy });
    routes[policyPath] = () => Response.json({ message: "secret-response: You have exceeded a secondary rate limit." },
      { status: 403, headers: { "x-ratelimit-remaining": "8" } });
    expect(await diagnose(2)).toMatch(/ERROR .*rate limited/);
    expect(paths()).toEqual([policyPath]);
  });

  it("ignores incomplete denial messages and respects explicit rate-limit headers", async () => {
    await config({ sharedPolicy });
    const message = { message: "secret-response: secondary rate limit" };
    routes[policyPath] = () => Response.json(message, { status: 403, headers: { "content-range": "bytes 0-60/70" } });
    expect(await diagnose(1)).toContain("Contents read access");
    routes[policyPath] = () => new Response(null, { status: 403, headers: { "retry-after": "30" } });
    expect(await diagnose(2)).toContain("rate limited");
  });

  it.each([[403, 1], [404, 1], [503, 2]])("stops on HTTP %s fetching the shared policy", async (status, code) => {
    await config({ sharedPolicy });
    routes[policyPath] = () => new Response("secret-response", { status });
    const text = await diagnose(code);
    expect(text).toMatch(/shared policy/i);
    expect(paths()).toEqual([policyPath]);
  });

  it("checks the live policy against local source assignments before contacting the release repository", async () => {
    await config({ sharedPolicy, githubReleases });
    await diagnose(2);
    expect(paths()).toEqual([policyPath]);
  });

  const setup = async (version?: string) => {
    const file = path.join(root, "package-lock.json");
    if (version) await writeFile(file, JSON.stringify({ lockfileVersion: 3,
      packages: { ["node_modules/" + name]: { version } } }));
    try {
      const result = await runDoctor(["--setup", "--json"], root);
      expect(result.lines).toHaveLength(1);
      expect(result.lines[0]).not.toMatch(/secret-credential|secret-fallback|secret-response|_authToken/);
      const report = JSON.parse(result.lines[0]);
      expect(report.exitCode).toBe(result.exitCode);
      return report;
    } finally {
      if (version) await unlink(file);
    }
  };

  it("uses one credential, document and listing session for setup with no snapshot and no cache writes", async () => {
    await config({ sharedPolicy });
    const report = await setup("1.0.0");
    expect(report).toMatchObject({ exitCode: 0, policy: { authSource: "GH_TOKEN", revision: 17 },
      lockStatus: "CHECKED", lockCheck: { policyRevision: 17, packages: [{ name, source: "github", status: "REMOTE" }] },
      github: { packages: [{ name, exitCode: 0 }] } });
    expect(paths()).toEqual([policyPath, listing, assets(1)]);
    for (const [, options] of fetcher.mock.calls) {
      expect(new Headers(options?.headers).get("authorization")).toBe("Bearer " + token);
    }
    expect(gh).not.toHaveBeenCalled();
  });

  it("reports an older locked version missing on first startup even when startup listings pass", async () => {
    await config({ sharedPolicy });
    routes[listing] = [tag(1, "1.0.0"), tag(2, "1.1.0")];
    routes[assets(2)] = [archive(22, "widget-1.1.0.tgz")];
    expect(await setup("1.0.0")).toMatchObject({ exitCode: 1, github: { exitCode: 0 },
      lockCheck: { summary: { MISSING: 1 }, packages: [{ reasonCode: "GITHUB_NOT_SELECTED" }] } });
  });

  it("honors remote suspensions before a first sync and avoids printing their private reason", async () => {
    await config({ sharedPolicy });
    routes[policyPath] = { ...document, suspendedVersions: { [name]: { "1.0.0": { reason: "secret-response" } } } };
    expect(await setup("1.0.0")).toMatchObject({ exitCode: 1, lockCheck: {
      packages: [{ status: "BLOCK", reasonCode: "VERSION_SUSPENDED" }] } });
  });

  it("never substitutes a cached or unprotected route when policy access fails", async () => {
    await config({ sharedPolicy });
    routes[policyPath] = () => new Response("secret-response", { status: 404 });
    const failure = await setup("1.0.0");
    expect(failure.exitCode).toBe(1);
    expect(failure.lockCheck).toBeUndefined();
    expect(failure.routing).toBeUndefined();
    expect(failure.policy.messages.join(" ")).toContain("Contents read");
    expect(paths()).toEqual([policyPath]);
  });

  it("compares both the revision and the actual document to the live policy", async () => {
    await config({ sharedPolicy });
    const live = { revision: 17, policyId: status.policyId(policyDigest(JSON.stringify(document))),
      checked: Date.now(), deadline: Date.now() + 60000, offline: false, suspendedCount: 0, delivery: "ACTIVE" as const };
    const probe = vi.spyOn(status, "probe").mockResolvedValue(live);
    expect(await setup()).toMatchObject({ exitCode: 0, server: { policy: "MATCH" } });
    probe.mockResolvedValue({ ...live, policyId: "0".repeat(64) });
    expect(await setup()).toMatchObject({ exitCode: 1, server: { policy: "DIFFERENT" } });
    probe.mockResolvedValue({ ...live, offline: true });
    expect(await setup()).toMatchObject({ exitCode: 1, server: { offline: true, message: expect.stringContaining("offline") } });
    probe.mockResolvedValue(live);
    routes[assets(1)] = () => {
      probe.mockResolvedValue({ ...live, delivery: "SUSPENDED" });
      return Response.json([widget]);
    };
    expect(await setup()).toMatchObject({ exitCode: 1, server: { delivery: "SUSPENDED" } });
  });

  it("fails the whole setup if the verified shared document expires during release checks", async () => {
    await config({ sharedPolicy });
    const now = Date.now();
    routes[policyPath] = { ...document, expiresAt: new Date(now + 60_000).toISOString() };
    routes[assets(1)] = () => {
      vi.spyOn(Date, "now").mockReturnValue(now + 61_000);
      return Response.json([widget]);
    };
    const report = await setup("1.0.0");
    expect(report).toMatchObject({ exitCode: 2, lockStatus: "ERROR", lockCheck: { reasonCode: "POLICY_EXPIRED" } });
    expect(report.errors.join(" ")).toContain("expired during inspection");
  });

  it("does not trust arbitrary text from a package manager version command", async () => {
    const inspected = await client.inspectClient(root);
    vi.mocked(client.inspectClient).mockResolvedValue({ ...inspected, version: async () => "secret-response" });
    expect(await setup()).toMatchObject({ exitCode: 2, runtime: { supported: false, version: null } });
  });
});
