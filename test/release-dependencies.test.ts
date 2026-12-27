import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readdir, realpath, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { create } from "tar";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { runGenerateMetadata } from "../src/release-metadata";
import { runReleaseVerify } from "../src/release-verify";

const parent = "@team/ui";
const core = "@team/core";
const version = "2.0.0";
const uiRule = { repository: "team/ui", assetPattern: "ui-*.tgz", versionRange: "*" };
const coreRule = { repository: "team/lib", assetPattern: "core-*.tgz", versionRange: "*" };
const together = { ...coreRule, repository: uiRule.repository };
const args = ["verify", "dist", "--tag", "v" + version, "--policy-file", "policy.json"];
const check = [...args, "--check-dependencies"];
const secret = "mock-private-credential";
const request = vi.fn<typeof fetch>();
const old = { id: 1, tag_name: "v1.2.0", draft: false, prerelease: false };
const recent = { ...old, id: 2, tag_name: "v1.5.0" };
const asset = { id: 10, name: "core-release.tgz", size: 521, state: "uploaded", digest: "sha256:" + "a".repeat(64) };
let root: string;

async function policy(rules: object = { [core]: coreRule }, sources: object = {}) {
  await writeFile(path.join(root, "policy.json"), JSON.stringify({
    schemaVersion: 1, revision: 1, githubReleases: { [parent]: uiRule, ...rules }, packageSources: sources
  }));
}

async function pack(fields: object, name = parent) {
  const file = path.join(root, "dist", name.split("/").at(-1) + "-" + version + ".tgz");
  await writeFile(path.join(root, "package/package.json"), JSON.stringify({ name, version, ...fields }));
  await create({ cwd: root, file, gzip: true }, ["package/package.json"]);
  return runGenerateMetadata([file], root);
}

type Published = {
  tag: typeof old; assets: (typeof asset)[]; bodies: Map<number, Buffer>;
};

function published(tag = old, assets = [asset], fields: object = {}): Published {
  const bodies = new Map<number, Buffer>();
  const files = [...assets];
  for (const file of assets) {
    if (!file.name.endsWith(".tgz") || assets.some(a => a.name === file.name + ".metadata.json")) continue;
    const id = tag.id * 100 + file.id;
    const name = "@team/" + file.name.split(/[-.]/)[0];
    const bytes = Buffer.from(JSON.stringify({
      schemaVersion: 1,
      archive: { name: file.name, size: file.size, sha256: file.digest, integrity: "sha512-" + Buffer.alloc(64).toString("base64") },
      manifest: { name, version: tag.tag_name.replace(/^v/, ""), ...fields }
    }));
    files.push({ id, name: file.name + ".metadata.json", state: "uploaded", size: bytes.length,
      digest: "sha256:" + createHash("sha256").update(bytes).digest("hex") });
    bodies.set(id, bytes);
  }
  return { tag, assets: files, bodies };
}

function serve(repos: Record<string, Published[]>) {
  request.mockImplementation(async input => {
    const [, , , repo, , id, part] = new URL(String(input)).pathname.split("/");
    const releases = repos[repo] ?? [];
    if (!id) return Response.json(releases.map(row => row.tag));
    if (id !== "assets") return Response.json(releases.find(row => row.tag.id === Number(id))!.assets);
    const data = releases.find(row => row.bodies.has(Number(part)))?.bodies.get(Number(part));
    if (!data) throw new Error("Unexpected download");
    return new Response(new Uint8Array(data));
  });
}

function listings(tags = [old], assets = [asset]) {
  const releases = tags.map(tag => published(tag, assets));
  serve({ lib: releases, ui: releases });
}

async function verify(code: number, argv = check) {
  const result = await runReleaseVerify([...argv, "--json"], root);
  expect(result.lines).toHaveLength(1);
  expect(result.lines[0]).not.toContain(secret);
  expect(result.exitCode, result.lines[0]).toBe(code);
  const report = JSON.parse(result.lines[0]);
  expect(report.exitCode).toBe(code);
  return report;
}

beforeEach(async () => {
  root = await realpath(await mkdtemp(path.join(os.tmpdir(), "miopa-release-deps-")));
  vi.stubEnv("GH_TOKEN", secret);
  vi.stubEnv("MIOPA_RELEASE_CACHE_DIR", path.join(root, "releases"));
  vi.stubEnv("MIOPA_POLICY_CACHE_DIR", path.join(root, "policies"));
  vi.stubGlobal("fetch", request.mockReset().mockRejectedValue(new Error(secret)));
  await mkdir(path.join(root, "dist"));
  await mkdir(path.join(root, "package"));
  await policy();
});

afterEach(async () => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  const entries = await readdir(root);
  await rm(root, { recursive: true, force: true });
  expect(entries.sort()).toEqual(["dist", "package", "policy.json"]);
  for (const [input, init] of request.mock.calls) {
    const url = new URL(String(input));
    expect(url.origin).toBe("https://api.github.com");
    expect(url.pathname).toMatch(/^\/repos\/team\/(ui|lib|common)\/releases(\/\d+\/assets|\/assets\/\d+)?$/);
    expect(new Headers(init?.headers).get("authorization")).toBe("Bearer " + secret);
    const download = /\/assets\/(\d+)$/.exec(url.pathname);
    if (download) expect(Number(download[1])).toBeGreaterThan(100); // Never download a .tgz.
    expect(new Headers(init?.headers).get("accept")).toBe(download ? "application/octet-stream" : "application/vnd.github+json");
  }
});

describe("miopa release verify --check-dependencies", () => {
  it("requires explicit opt-in and a complete, verified local release before accessing GitHub", async () => {
    const metadata = await pack({ dependencies: { [core]: "^1" } });
    expect((await verify(0, args)).dependencies).toBeUndefined();
    await verify(2, [...check, "--check-dependencies"]);
    await verify(1, [...check, "--repository", "team/lib"]);
    await policy({ [core]: coreRule, sibling: { ...uiRule, assetPattern: "sibling-*.tgz" } });
    await verify(1);
    await policy();
    await writeFile(metadata, "{}");
    await verify(1);
    await rm(metadata);
    await verify(1);
    expect(request).not.toHaveBeenCalled();
  });

  it("ignores dev dependencies and names with no distribution assignment", async () => {
    await pack({ devDependencies: { [core]: "*" }, dependencies: { unrelated: "1", alias: "npm:public@2" } });
    expect((await verify(0)).dependencies).toEqual([]);
    expect(request).not.toHaveBeenCalled();
  });

  it("excludes suspended tags before selecting startup dependencies and explains blocked ranges", async () => {
    await writeFile(path.join(root, "policy.json"), JSON.stringify({ schemaVersion: 1, revision: 2,
      githubReleases: { [parent]: uiRule, [core]: coreRule },
      suspendedVersions: { [core]: { "1.5.0": { reason: "Investigating" } } } }));
    await pack({ dependencies: { [core]: "^1", legacy: "npm:" + core + "@1.5.0" }, peerDependencies: { [core]: "~1.5" } });
    listings([old, recent], [asset]);
    const rows = (await verify(1)).dependencies;
    expect(rows).toMatchObject([{ status: "PASS", version: "1.2.0" },
      { status: "FAIL", reasonCode: "VERSION_SUSPENDED" }, { status: "FAIL", reasonCode: "VERSION_SUSPENDED" }]);
  });

  it("resolves npm aliases and shares the repository listing and asset checks across dependencies", async () => {
    const util = "@team/util";
    await policy({ [core]: coreRule, [util]: { ...coreRule, assetPattern: "util.tgz" } });
    await pack({ dependencies: { legacy: "npm:" + core + "@^1", [util]: "1.x" }, peerDependencies: { [core]: "~1.2.0" } });
    listings([old], [asset, { ...asset, id: 11, name: "util.tgz" }]);
    const rows = (await verify(0)).dependencies;
    expect(rows).toHaveLength(3);
    for (const [name, kind] of [[core, "dependencies"], [util, "dependencies"], [core, "peerDependencies"]]) {
      expect(rows).toContainEqual(expect.objectContaining({ parent, name, kind, optional: false, status: "PASS", version: "1.2.0" }));
    }
    expect(request.mock.calls.map(([input]) => new URL(String(input)).pathname))
      .toEqual(["/repos/team/lib/releases", "/repos/team/lib/releases/1/assets",
        "/repos/team/lib/releases/assets/110", "/repos/team/lib/releases/assets/111"]);
  });

  it("requires the whole release for a dependency check when one tag covers multiple packages", async () => {
    await policy({ [core]: together });
    await pack({ dependencies: { [core]: "^1" } });
    const single = [...args];
    single[1] = "dist/ui-" + version + ".tgz";
    listings();
    await verify(0, single);
    const result = await verify(1, [...single, "--check-dependencies"]);
    expect(result.packages).toContainEqual(expect.objectContaining({ name: core, status: "FAIL" }));
    expect(result.dependencies).toBeUndefined();
    expect(request).not.toHaveBeenCalled();
    // This repository also ships core, but only for tags outside this release.
    await policy({ [core]: { ...together, versionRange: "1.x" } });
    expect((await verify(0, [...single, "--check-dependencies"])).dependencies)
      .toMatchObject([{ name: core, version: "1.2.0", status: "PASS" }]);
  });

  it.each([true, false])("preserves tag collisions when projecting the release (onDemand=%s)", async onDemand => {
    await policy({ [core]: { ...together, onDemand } });
    await pack({ dependencies: { [core]: "^2" } });
    await pack({}, core);
    const existing = { ...old, tag_name: "v" + version };
    const alternate = { ...recent, tag_name: version };
    listings([existing]);
    expect((await verify(1)).packages).toContainEqual(expect.objectContaining({ reasonCode: "RELEASE_TAG_CONFLICT" }));
    listings([alternate]);
    expect((await verify(1)).dependencies).toMatchObject([{ name: core, status: "FAIL" }]);
    listings([existing, alternate]);
    expect((await verify(1)).packages).toContainEqual(expect.objectContaining({ reasonCode: "RELEASE_TAG_CONFLICT" }));
  });

  it("checks tags but needs no remote assets for a verified on-demand sibling", async () => {
    await policy({ [core]: { ...together, onDemand: true } });
    await pack({ dependencies: { [core]: "^2" } });
    await pack({}, core);
    listings();
    expect((await verify(0)).dependencies).toMatchObject([{ parent, name: core, status: "PASS", version }]);
    expect(request).toHaveBeenCalledTimes(1);
  });

  it("checks the other selected releases before accepting a protected startup sibling", async () => {
    await policy({ [core]: { ...together, versionRange: "1.x", keepVersions: [version] } });
    await pack({ dependencies: { [core]: "^2" } });
    await pack({}, core);
    listings();
    expect((await verify(0)).dependencies).toMatchObject([{ name: core, status: "PASS", version }]);
    expect(request.mock.calls.map(([input]) => new URL(String(input)).pathname))
      .toEqual(["/repos/team/ui/releases", "/repos/team/ui/releases/1/assets"]);
    listings([old], []);
    expect((await verify(1)).dependencies).toMatchObject([{ name: core, status: "FAIL" }]);
  });

  it("fails the whole startup batch if another selected version has duplicate tags or an invalid archive", async () => {
    await policy({ [core]: { ...coreRule, keepVersions: ["1.2.0"] } });
    await pack({ dependencies: { [core]: "1.5.0" } });
    listings([recent, old, { ...old, id: 3, tag_name: "1.2.0" }]);
    expect((await verify(1)).dependencies).toMatchObject([{ name: core, status: "FAIL" }]);
    serve({ lib: [published(recent), published(old, [{ ...asset, size: 0 }])] });
    expect((await verify(1)).dependencies).toMatchObject([{ name: core, status: "FAIL" }]);
    // On demand, the unrelated damaged release cannot invalidate the requested version.
    await policy({ [core]: { ...coreRule, onDemand: true, keepVersions: ["1.2.0"] } });
    expect((await verify(0)).dependencies).toMatchObject([{ name: core, status: "PASS", version: "1.5.0" }]);
  });

  it("accepts an empty npm dependency spec as the wildcard range", async () => {
    await pack({ dependencies: { [core]: "" } });
    listings();
    expect((await verify(0)).dependencies).toMatchObject([{ name: core, status: "PASS", version: "1.2.0" }]);
  });

  it("simulates the proposed version displacing the previous startup version on a clean install", async () => {
    await policy({ [core]: together });
    await pack({ dependencies: { [core]: "^1" } });
    await pack({}, core);
    listings();
    expect((await verify(1)).dependencies).toMatchObject([{ name: core, status: "FAIL" }]);
    await policy({ [core]: { ...together, keepVersions: ["1.x"] } });
    expect((await verify(0)).dependencies).toMatchObject([{ name: core, status: "PASS", version: "1.2.0" }]);
  });

  it("distinguishes cold startup, explicit pins, on-demand lookup and out-of-policy tags", async () => {
    await pack({ dependencies: { [core]: "1.2.0" } });
    listings([old, recent]);
    expect((await verify(1)).dependencies).toMatchObject([{ status: "FAIL" }]);
    for (const settings of [{ keepVersions: ["1.2.0"] }, { onDemand: true }]) {
      await policy({ [core]: { ...coreRule, ...settings } });
      expect((await verify(0)).dependencies).toMatchObject([{ status: "PASS", version: "1.2.0" }]);
    }
    await policy({ [core]: { ...coreRule, versionRange: ">=1.5.0", onDemand: true } });
    expect((await verify(1)).dependencies).toMatchObject([{ status: "FAIL" }]);
  });

  it("distinguishes optional overrides and optional peers from required peers", async () => {
    await pack({
      dependencies: { [core]: "^1" }, optionalDependencies: { [core]: "^2" },
      peerDependencies: { [core]: "^3" }, peerDependenciesMeta: { [core]: { optional: true } }
    });
    listings();
    const rows = (await verify(0)).dependencies;
    expect(rows).toHaveLength(2);
    for (const kind of ["optionalDependencies", "peerDependencies"]) {
      expect(rows).toContainEqual(expect.objectContaining({ kind, name: core, optional: true, status: "WARN" }));
    }
  });

  it("gives advice specific to reserved aliases", async () => {
    await pack({ dependencies: { [core]: "npm:public@1" } });
    expect((await verify(1)).dependencies[0].suggestions.join(" ")).toContain("unassigned alias");
  });

  it("suggests selecting a matching version for a range", async () => {
    await pack({ dependencies: { [core]: "~1.2" } });
    listings([old, recent]);
    const row = (await verify(1)).dependencies[0];
    expect(row.reasonCode).toBe("GITHUB_NOT_SELECTED");
    expect(row.suggestions.join(" ")).toContain("matching version");
  });

  it.each([null, [], { peer: [] }, { peer: { optional: "true" } }])(
    "rejects invalid peer metadata when packing a release (%j)", async peerDependenciesMeta => {
      await expect(pack({ peerDependenciesMeta })).rejects.toThrow("Invalid peerDependenciesMeta");
    }
  );

  it("rejects a malformed optional peer flag in an indirect dependency", async () => {
    await pack({ dependencies: { [core]: "*" } });
    serve({ lib: [published(old, [asset], { peerDependenciesMeta: { other: { optional: "false" } } })] });
    expect((await verify(1)).dependencies[0]).toMatchObject({ reasonCode: "GITHUB_METADATA_INVALID" });
  });

  it("requires peers unless explicitly marked optional", async () => {
    listings();
    await pack({ peerDependencies: { [core]: "^3" } });
    expect((await verify(1)).dependencies).toMatchObject([{ kind: "peerDependencies", optional: false, status: "FAIL" }]);
  });

  it("reports separate reviews for local and registry-only assignments and never contacts their URLs", async () => {
    await policy({}, { "@team/*": "local", internal: "https://private.example.test/npm/" });
    await pack({ dependencies: { [core]: "1", internal: "2" }, optionalDependencies: { "@team/unused": "1" } });
    const rows = (await verify(1)).dependencies;
    expect(rows).toHaveLength(3);
    for (const name of [core, "internal"]) expect(rows).toContainEqual(expect.objectContaining({ name, status: "REVIEW" }));
    expect(rows).toContainEqual(expect.objectContaining({ name: "@team/unused", status: "WARN" }));
    expect(request).not.toHaveBeenCalled();
  });

  it.each([
    [core, "npm:public@*"], [core, "https://user:" + secret + "@outside.example.test/example.tgz"],
    [core, "npm:invalid@@@"], ["broken/name", "1.x"]
  ])("rejects unsafe dependency declarations (%s) without logging the supplied URL", async (name, spec) => {
    await pack({ dependencies: { [name]: spec } });
    expect((await verify(1)).dependencies).toMatchObject([{ status: "FAIL" }]);
    expect(request).not.toHaveBeenCalled();
  });

  it("only counts a startup sibling if its proposed tag would be selected", async () => {
    await policy({ [core]: together });
    await pack({ dependencies: { [core]: "^2" } });
    await pack({}, core);
    listings();
    expect((await verify(0)).dependencies).toMatchObject([{ status: "PASS", version }]);
    listings([{ ...recent, tag_name: "v3.0.0" }]);
    expect((await verify(1)).dependencies).toMatchObject([{ status: "FAIL" }]);
  });

  it("checks repository access before treating a vanished asset listing as a missing dependency", async () => {
    await pack({ dependencies: { [core]: "1.2.0" } });
    request.mockImplementation(async input => new URL(String(input)).pathname.endsWith("/assets")
      ? new Response(null, { status: 404 }) : Response.json([old]));
    expect((await verify(1)).dependencies).toMatchObject([{ name: core, status: "FAIL" }]);
    expect(request).toHaveBeenCalledTimes(3);
  });

  it("preserves an inconclusive result when the release asset list is not readable", async () => {
    await pack({ dependencies: { [core]: "1.2.0" } });
    request.mockResolvedValueOnce(Response.json([old]));
    expect((await verify(2)).dependencies).toMatchObject([{ name: core, status: "ERROR" }]);
  });

  it.each([
    { scenario: "draft", tags: [{ ...old, draft: true }] },
    { scenario: "prerelease", tags: [{ ...old, prerelease: true }] },
    { scenario: "duplicate tag", tags: [old, { ...recent, tag_name: "1.2.0" }] },
    { scenario: "missing archive", assets: [] },
    { scenario: "multiple archives", assets: [asset, { ...asset, id: 11, name: "core-second.tgz" }] },
    { scenario: "invalid digest", assets: [{ ...asset, digest: "invalid" }] },
    { scenario: "invalid metadata listing", assets: [asset, { ...asset, id: 12, name: asset.name + ".metadata.json", size: 0 }] }
  ])("rejects a $scenario instead of reporting the dependency as available", async ({ tags, assets }) => {
    await policy({ [core]: { ...coreRule, onDemand: true } });
    await pack({ dependencies: { [core]: "^1" } });
    listings(tags, assets);
    expect((await verify(1)).dependencies).toMatchObject([{ parent, name: core, status: "FAIL" }]);
  });

  it.each([401, 503, "unreachable"])("distinguishes an inaccessible GitHub source (%s) from a missing version", async status => {
    await pack({ dependencies: { [core]: "^1" } });
    if (typeof status === "number") request.mockImplementation(async () => new Response(secret, { status }));
    expect((await verify(2)).dependencies).toMatchObject([{ parent, name: core, status: "ERROR" }]);
    const result = await runReleaseVerify(check, root);
    expect(result.exitCode).toBe(2);
    const text = result.lines.join("\n");
    expect(text).toContain(core);
    expect(text).toContain("ERROR");
    expect(text).not.toContain(secret);
  });
});

describe("release dependency closure", () => {
  const common = "@team/common";
  const commonRule = { repository: "team/common", assetPattern: "common-*.tgz", versionRange: "*" };
  const commonAsset = { ...asset, name: "common-1.2.0.tgz" };
  const needsCommon = { dependencies: { [common]: "^1" } };

  beforeEach(async () => policy({ [core]: coreRule, [common]: commonRule }));

  it("detects missing indirect packages and confirms a complete graph with metadata only", async () => {
    await pack({ dependencies: { [core]: "^1" } });
    const lib = [published(old, [asset], needsCommon)];
    serve({ lib });
    expect((await verify(1)).dependencies).toContainEqual(expect.objectContaining({ parent: core, name: common, status: "FAIL" }));
    serve({ lib, common: [published(old, [commonAsset])] });
    expect((await verify(0)).dependencies).toMatchObject([{ name: core, status: "PASS" }, { name: common, status: "PASS" }]);
  });

  it("follows verified local siblings and terminates cycles without hiding other edges", async () => {
    await policy({ [core]: together, [common]: commonRule });
    await pack({ dependencies: { [core]: "^2" } });
    await pack({ dependencies: { [parent]: "^2", [common]: "^1" } }, core);
    serve({ ui: [] });
    const rows = (await verify(1)).dependencies;
    expect(rows).toContainEqual(expect.objectContaining({ name: common, status: "FAIL" }));
    expect(rows.some((row: { cycle?: boolean }) => row.cycle)).toBe(true);
    expect(rows.length).toBeLessThan(9);
  });

  it("reuses the same remote metadata on independent required and optional paths", async () => {
    await pack({ dependencies: { oldcore: "npm:" + core + "@1" }, optionalDependencies: { [core]: "1" } });
    serve({ lib: [published(old, [asset], needsCommon)] });
    const rows = (await verify(1)).dependencies;
    expect(rows.filter((row: { name: string }) => row.name === common)).toMatchObject([
      { status: "FAIL", optional: false, dependencyPath: [{ name: parent }, { alias: "oldcore", kind: "dependencies" }, { name: common }] },
      { status: "WARN", optional: true, dependencyPath: [{ name: parent }, { kind: "optionalDependencies", optional: true }, { name: common }] }
    ]);
    expect(request.mock.calls.filter(([url]) => String(url).includes("/assets/110"))).toHaveLength(1);
  });

  it("honors optional peers, aliases and internal-only assignments within metadata", async () => {
    await policy({ [core]: coreRule, [common]: commonRule }, { "assigned": "local" });
    await pack({ dependencies: { [core]: "1" } });
    serve({ lib: [published(old, [asset], {
      dependencies: { external: "*", assigned: "^1" }, devDependencies: { [parent]: "1" },
      peerDependencies: { legacy: "npm:" + common + "@^1" }, peerDependenciesMeta: { legacy: { optional: true } }
    })] });
    const rows = (await verify(1)).dependencies;
    expect(rows).toMatchObject([{ name: core }, { name: "assigned", status: "REVIEW" },
      { name: common, alias: "legacy", optional: true, status: "WARN" }]);
  });

  it("requires review if the sidecar is absent, even on startup-only sources", async () => {
    await pack({ dependencies: { [core]: "1" } });
    serve({ lib: [{ tag: old, assets: [asset], bodies: new Map() }] });
    expect((await verify(1)).dependencies).toMatchObject([{ status: "REVIEW", version: "1.2.0" }]);
  });

  it("rejects unverifiable sidecars and distinguishes network failure", async () => {
    await pack({ dependencies: { [core]: "1" } });
    const bad = published(old, [asset], { version: "9.0.0" });
    serve({ lib: [bad] });
    expect((await verify(1)).dependencies).toMatchObject([{ status: "FAIL" }]);
    bad.bodies.set(110, Buffer.from("different"));
    expect((await verify(1)).dependencies).toMatchObject([{ status: "FAIL" }]);
    bad.bodies.clear();
    expect((await verify(2)).dependencies).toMatchObject([{ status: "ERROR" }]);
  });

  it("requires review when only one of several visible versions has a viable dependency tree", async () => {
    await policy({ [core]: { ...coreRule, onDemand: true }, [common]: commonRule });
    await pack({ dependencies: { [core]: "1" } });
    serve({ lib: [published(recent), published(old, [asset], needsCommon)] });
    const rows = (await verify(1)).dependencies;
    expect(rows).toContainEqual(expect.objectContaining({ name: core, version: "1.2.0", status: "REVIEW" }));
    expect(rows).toContainEqual(expect.objectContaining({ name: core, version: "1.5.0", status: "PASS" }));
    expect(rows.some((row: { status: string }) => row.status === "FAIL")).toBe(false);
    expect(rows.find((row: { version: string }) => row.version === "1.2.0").suggestions.join(" ")).toContain("candidate");
  });

  it("reports resolved paths, missing ranges and actionable advice in both formats", async () => {
    await pack({ dependencies: { legacy: "npm:" + core + "@1" } });
    serve({ lib: [published(old, [asset], needsCommon)] });
    const rows = (await verify(1)).dependencies;
    expect(rows).toMatchObject([
      { reasonCode: "DEPENDENCY_FAILED", alias: "legacy", dependencyPath: [{ name: parent, version: "2.0.0" }, { name: core, version: "1.2.0", alias: "legacy" }] },
      { reasonCode: "GITHUB_RELEASE_MISSING", dependencyPath: [{ name: parent, version: "2.0.0" }, { name: core, version: "1.2.0", alias: "legacy" }, { name: common, range: "^1" }],
        suggestions: [expect.any(String)] }
    ]);
    const text = (await runReleaseVerify(check, root)).lines.join("\n");
    expect(text).toContain("@team/ui@2.0.0 -> @team/core@1.2.0 (alias legacy) -> @team/common@^1");
    expect(text).toContain(rows[1].reasonCode);
    expect(text).toContain(rows[1].suggestions[0]);
    expect(text).not.toContain(secret);
    serve({ lib: [published(old, [asset], { dependencies: { [common]: "https://" + secret + "@example.test/" } })] });
    expect((await verify(1)).dependencies[1]).toMatchObject({ reasonCode: "DEPENDENCY_SPEC_INVALID" });
    expect((await runReleaseVerify(check, root)).lines.join("\n")).not.toContain(secret);
  });

  it.each([
    [401, "GITHUB_ACCESS_DENIED"], [429, "GITHUB_RATE_LIMIT"], [503, "GITHUB_UNAVAILABLE"]
  ] as const)("preserves a safe error and retry advice on GitHub %s", async (status, reasonCode) => {
    await pack({ optionalDependencies: { [core]: "*" } });
    request.mockImplementation(async () => new Response(secret, { status }));
    expect((await verify(2)).dependencies).toMatchObject([{ status: "ERROR", reasonCode, suggestions: [expect.any(String)] }]);
  });

  it("reports a vanished metadata file only when a fresh probe establishes read access", async () => {
    await pack({ dependencies: { [core]: "^1" } });
    const release = published();
    for (const [status, expected] of [[200, 1], [404, 2]] as const) {
      request.mockResolvedValueOnce(Response.json([old])).mockResolvedValueOnce(Response.json(release.assets))
        .mockResolvedValueOnce(new Response(null, { status: 404 }))
        .mockResolvedValueOnce(Response.json([old], { status }));
      const row = (await verify(expected)).dependencies[0];
      expect(row.reasonCode).toBe(status === 200 ? "GITHUB_METADATA_MISSING" : "GITHUB_ACCESS_DENIED");
    }
  });

  it("prints a terminating cycle and still checks a different version of the same package", async () => {
    await policy({ [core]: { ...coreRule, onDemand: true } });
    await pack({ dependencies: { [core]: "1.5.0" } });
    serve({ lib: [published(recent, [asset], { dependencies: { [core]: "1.2.0" } }),
      published(old, [asset], { dependencies: { [core]: "1.5.0" } })] });
    const rows = (await verify(0)).dependencies;
    expect(rows).toHaveLength(3);
    expect(rows[2]).toMatchObject({ cycle: true, dependencyPath: [
      { name: parent, version }, { name: core, version: "1.5.0" }, { name: core, version: "1.2.0" }, { name: core, version: "1.5.0" }
    ] });
    expect((await runReleaseVerify(check, root)).lines.join("\n")).toContain("(cycle)");
  });

  it("stops a deep traversal with an error instead of granting a partial pass", async () => {
    await policy({ [core]: { ...coreRule, onDemand: true } });
    await pack({ dependencies: { [core]: ">=1" }, peerDependencies: { [core]: "^1" } });
    serve({ lib: Array.from({ length: 65 }, (_, i) => published({ ...old, id: i + 1, tag_name: "v1.0." + i },
      [asset], { dependencies: { [core]: "1.0." + (i - 1) } })) });
    const result = await verify(2);
    expect(result.dependencies.at(-1)).toMatchObject({ status: "ERROR", reasonCode: "DEPENDENCY_LIMIT" });
    expect(result.dependencies).toHaveLength(65);
  });

  it("counts paths separately even when they reuse the same releases and stops within a range", async () => {
    await policy({ [core]: { ...coreRule, onDemand: true } });
    const dependencies = Object.fromEntries(Array.from({ length: 111 }, (_, i) => ["alias" + i, "npm:" + core + "@*"]));
    await pack({ dependencies });
    // 109 full ranges plus 81 candidates from the next one reach 10,000.
    serve({ lib: Array.from({ length: 91 }, (_, i) => published({ ...old, id: i + 1, tag_name: "v1.0." + i })) });
    const rows = (await verify(2)).dependencies;
    expect(rows).toHaveLength(10_001);
    expect(rows.at(-2)).toMatchObject({ alias: "alias109", status: "PASS" });
    expect(rows.at(-1)).toMatchObject({ alias: "alias109", status: "ERROR", reasonCode: "DEPENDENCY_LIMIT" });
    expect(request.mock.calls.filter(([url]) => String(url).includes("/releases/assets/"))).toHaveLength(91);
  });

  it("allows exactly 32 MiB of verified metadata but never requests the next body", async () => {
    await policy({ [core]: { ...coreRule, onDemand: true } });
    await pack({ optionalDependencies: { [core]: "*" } });
    const releases = Array.from({ length: 34 }, (_, i) => {
      const release = published({ ...old, id: i + 1, tag_name: "v1.0." + i });
      const metadata = release.assets[1];
      // Pad valid JSON without changing the dependency manifest.
      const bytes = Buffer.alloc(1024 * 1024, 0x20);
      release.bodies.get(metadata.id)!.copy(bytes);
      metadata.size = bytes.length;
      metadata.digest = "sha256:" + createHash("sha256").update(bytes).digest("hex");
      release.bodies.set(metadata.id, bytes);
      return release;
    });
    serve({ lib: releases });
    const rows = (await verify(2)).dependencies;
    expect(rows).toHaveLength(33);
    expect(rows.slice(0, 32).every((row: { status: string }) => row.status === "PASS")).toBe(true);
    expect(rows.at(-1)).toMatchObject({ status: "ERROR", reasonCode: "DEPENDENCY_LIMIT" });
    expect(request.mock.calls.filter(([url]) => String(url).includes("/releases/assets/"))).toHaveLength(32);
  });
});
