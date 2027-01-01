import { hash } from "node:crypto";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { create } from "tar";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { verifyReleaseStatement } from "../src/release-attestation";
import { runGenerateMetadata } from "../src/release-metadata";
import { runReleaseVerify } from "../src/release-verify";

vi.mock("../src/release-attestation", async importOriginal => ({
  ...await importOriginal<typeof import("../src/release-attestation")>(), verifyReleaseStatement: vi.fn()
}));

const version = "1.2.3";
const repository = "team/tools";
const tag = { id: 1, tag_name: "v1.2.3", prerelease: false, draft: false, immutable: true };
const commit = "a".repeat(40);
const args = ["verify", "dist", "--policy-file", "policy.json", "--tag", tag.tag_name, "--published"];
const api = "https://api.github.com/repos/" + repository;
const rule = { repository, versionRange: "1.x", assetPattern: "widget-*.tgz" };
const fetcher = vi.fn<typeof fetch>();
let root: string;
let tags: typeof tag[];
type Asset = { id: number; name: string; state: string; digest: string; size: number };
let assets: Asset[];
const bytes = new Map<number, Buffer>();

async function policy(githubReleases: object, extra = {}) {
  await writeFile(path.join(root, "policy.json"), JSON.stringify({ schemaVersion: 1, revision: 1, githubReleases, ...extra }));
}

async function pack(name: string) {
  const archive = path.join(root, "dist", name + "-" + version + ".tgz");
  await writeFile(path.join(root, "package", "package.json"), JSON.stringify({ name, version }));
  await create({ cwd: root, file: archive, gzip: true }, ["package/package.json"]);
  for (const file of [archive, await runGenerateMetadata([archive], root)]) {
    const data = await readFile(file);
    const id = assets.length + 10;
    bytes.set(id, data);
    assets.push({ id, name: path.basename(file), state: "uploaded", size: data.length,
      digest: "sha256:" + hash("sha256", data) });
  }
}

async function check(code: number, argv = args) {
  const result = await runReleaseVerify([...argv, "--json"], root);
  expect(result.exitCode, result.lines[0]).toBe(code);
  expect(result.lines[0]).not.toMatch(/test-token|secret-detail/);
  return JSON.parse(result.lines[0]);
}

beforeEach(async () => {
  root = await mkdtemp(path.join(tmpdir(), "miopa-live-release-"));
  vi.stubEnv("GH_TOKEN", "test-token");
  vi.stubEnv("MIOPA_RELEASE_CACHE_DIR", path.join(root, "cache"));
  await mkdir(path.join(root, "package"));
  await mkdir(path.join(root, "dist"));
  tags = [{ ...tag }];
  assets = [];
  bytes.clear();
  await policy({ widget: rule });
  await pack("widget");
  vi.stubGlobal("fetch", fetcher.mockReset().mockImplementation(async (input, opts) => {
    const url = new URL(String(input));
    expect(new Headers(opts?.headers).get("authorization")).toBe("Bearer test-token");
    const endpoint = url.origin + url.pathname;
    if (endpoint === api + "/releases") return Response.json(tags);
    if (endpoint === api + "/releases/1/assets") return Response.json(assets);
    if (endpoint === api + "/commits/tags/" + tag.tag_name) return new Response(commit);
    if (endpoint.startsWith(api + "/releases/assets/")) {
      const content = bytes.get(Number(endpoint.split("/").at(-1)));
      return content ? new Response(new Uint8Array(content)) : new Response("", { status: 404 });
    }
    throw Error("Unexpected endpoint");
  }));
});

afterEach(async () => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.mocked(verifyReleaseStatement).mockReset();
  const entries = await readdir(root);
  await rm(root, { recursive: true, force: true });
  expect(entries.sort()).toEqual(["dist", "package", "policy.json"]);
});

describe("miopa release verify --published", () => {
  it("compares just the targeted bytes, using one tag and asset listing per repository", async () => {
    await policy({ widget: rule, core: { ...rule, assetPattern: "core-*.tgz" } });
    await pack("core");
    tags.push({ ...tag, id: 2, tag_name: "v1.9.0" });
    const report = await check(0, [...args, "--repository", "TEAM/TOOLS"]);
    expect(report.packages.map((p: { name: string }) => p.name)).toEqual(["core", "widget"]);
    expect(report.packages[1].published).toEqual({ tag: "v1.2.3", releaseId: 1, archiveDigest: assets[0].digest,
      metadataDigest: assets[1].digest, attestationVerified: false });
    expect(fetcher).toHaveBeenCalledTimes(6);
    fetcher.mockClear();
    const single = await runReleaseVerify(["verify", "dist/widget-1.2.3.tgz", ...args.slice(2)], root);
    expect(single.lines.join(" ")).toContain("Verified both published files at team/tools@v1.2.3");
    expect(fetcher).toHaveBeenCalledTimes(4);
  });

  it("bypasses no local or policy checks and keeps simulations separate", async () => {
    for (const extra of [["--projects", "list.json"], ["--check-dependencies"], ["--published"]]) {
      expect((await check(2, [...args, ...extra])).reasonCode).toBe("INVALID_OPTIONS");
    }
    expect((await check(1, [...args, "--repository", "other/tools"])).packages[0].reasonCode).toBe("RELEASE_REPOSITORY_MISMATCH");
    await writeFile(path.join(root, "dist", assets[1].name), "broken");
    expect((await check(1)).packages[0].reasonCode).toBe("RELEASE_METADATA_INVALID");
    expect(fetcher).not.toHaveBeenCalled();
  });

  it("never reports an unverified local pair as published when a sibling failed", async () => {
    await policy({ widget: rule, core: { ...rule, assetPattern: "core-*.tgz" } });
    await pack("core");
    await writeFile(path.join(root, "dist", assets[1].name), "broken");
    const { packages } = await check(1);
    expect(packages).toMatchObject([
      { name: "core", status: "SKIPPED", reasonCode: "RELEASE_PUBLISHED_SKIPPED" },
      { name: "widget", status: "FAIL", reasonCode: "RELEASE_METADATA_INVALID" }
    ]);
    expect(packages[0].published).toBeUndefined();
    const human = await runReleaseVerify(args, root);
    expect(human.lines.join(" ")).toMatch(/^SKIPPED .*RELEASE_PUBLISHED_SKIPPED/);
    expect(human.lines.join(" ")).not.toContain("PASS");
    expect(fetcher).not.toHaveBeenCalled();
  });

  it("reports a known mismatch before any attestation or download can obscure it", async () => {
    await policy({ widget: { ...rule, requireAttestation: true } });
    assets[1].digest = "sha256:" + "e".repeat(64);
    expect((await check(1)).packages[0].reasonCode).toBe("RELEASE_TAG_CONFLICT");
    expect(verifyReleaseStatement).not.toHaveBeenCalled();
    expect(fetcher).toHaveBeenCalledTimes(2);
  });

  it("distinguishes missing exact tags, drafts, prereleases and conflicting aliases", async () => {
    for (const patch of [{ draft: true }, { prerelease: true }, { tag_name: version }]) {
      tags = [{ ...tag, ...patch }];
      expect((await check(1)).packages[0].reasonCode).toBe("GITHUB_RELEASE_MISSING");
    }
    tags.push(tag);
    tags[0] = { ...tags[0], id: 2 };
    expect((await check(1)).packages[0].reasonCode).toBe("GITHUB_RELEASE_AMBIGUOUS");
    expect(fetcher).toHaveBeenCalledTimes(4);
  });

  it("rejects missing, duplicated or substituted assets before archive download", async () => {
    const [a, m] = assets;
    for (const [listing, reason] of [
      [[m], "GITHUB_ARCHIVE_MISSING"], [[a], "GITHUB_METADATA_MISSING"],
      [[a, m, { ...a, id: 12 }], "GITHUB_ASSETS_INVALID"], [[a, m, { ...m, id: 13 }], "GITHUB_ASSETS_INVALID"],
      [[a, { ...m, size: m.size + 1 }], "RELEASE_TAG_CONFLICT"],
      [[{ ...a, digest: "sha256:" + "b".repeat(64) }, m], "RELEASE_TAG_CONFLICT"]
    ] as [Asset[], string][]) {
      assets = listing;
      expect((await check(1)).packages[0].reasonCode).toBe(reason);
    }
    expect(fetcher).toHaveBeenCalledTimes(12);
  });

  it.each([10, 11])("rejects corrupted or vanished bytes even with matching API digests (%i)", async id => {
    bytes.set(id, Buffer.alloc(bytes.get(id)!.length));
    expect((await check(1)).packages[0].reasonCode).toBe("GITHUB_INTEGRITY_MISMATCH");
    bytes.delete(id);
    expect((await check(1)).packages[0].status).toBe("FAIL");
  });

  it("requires immutable releases and verifies the signed pair before reporting success", async () => {
    await policy({ widget: { ...rule, requireAttestation: true } });
    tags[0].immutable = false;
    expect((await check(1)).packages[0].reasonCode).toBe("GITHUB_ATTESTATION_MISSING");
    tags[0].immutable = true;
    const proof = { repository, tag: tag.tag_name, id: "1", commit, files: new Map(assets.map(a => [a.name, a.digest])) };
    vi.mocked(verifyReleaseStatement).mockResolvedValueOnce({ ...proof, commit: "f".repeat(40) }).mockResolvedValue(proof);
    expect((await check(1)).packages[0].reasonCode).toBe("GITHUB_ATTESTATION_INVALID");
    fetcher.mockClear();
    expect((await check(0)).packages[0].published.attestationVerified).toBe(true);
    expect(fetcher).toHaveBeenCalledTimes(5);
  });

  it("keeps the failed pair and prioritizes incomplete checks across packages", async () => {
    await policy({ widget: rule, core: { ...rule, assetPattern: "core-*.tgz" } });
    await pack("core");
    assets[2].digest = "sha256:" + "d".repeat(64);
    fetcher.mockResolvedValueOnce(Response.json(tags)).mockResolvedValueOnce(Response.json(assets))
      .mockResolvedValueOnce(new Response("secret-detail", { status: 503 }));
    expect((await check(2)).packages).toMatchObject([
      { name: "core", status: "FAIL", reasonCode: "RELEASE_TAG_CONFLICT" },
      { name: "widget", status: "ERROR", reasonCode: "GITHUB_UNAVAILABLE" }
    ]);
  });

  it("stops before the next request if the policy expired during verification", async () => {
    const deadline = Date.now() + 60000;
    await policy({ widget: rule }, { expiresAt: new Date(deadline).toISOString() });
    const clock = vi.spyOn(Date, "now");
    try {
      fetcher.mockImplementationOnce(async () => {
        clock.mockReturnValue(deadline);
        return Response.json(tags);
      });
      expect((await check(2)).reasonCode).toBe("POLICY_EXPIRED");
      expect(fetcher).toHaveBeenCalledTimes(1);
    } finally {
      clock.mockRestore();
    }
  });

  it.each([[401, "GITHUB_ACCESS_DENIED"], [429, "GITHUB_RATE_LIMIT"], [503, "GITHUB_UNAVAILABLE"]])(
    "reports HTTP %i without exposing credentials or treating it as a missing release", async (status, reasonCode) => {
      fetcher.mockResolvedValueOnce(new Response("secret-detail", { status }));
      expect((await check(2)).packages[0]).toMatchObject({ status: "ERROR", reasonCode });
    });

  it("does not misclassify a private-repository 404 when access cannot be confirmed", async () => {
    fetcher.mockResolvedValueOnce(new Response("", { status: 404 })).mockResolvedValueOnce(new Response("", { status: 404 }));
    expect((await check(2)).packages[0].reasonCode).toBe("GITHUB_ACCESS_DENIED");
  });
});
