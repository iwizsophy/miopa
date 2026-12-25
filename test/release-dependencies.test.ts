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

function listings(tags = [old], assets = [asset]) {
  request.mockImplementation(async input => {
    const url = new URL(String(input));
    return Response.json(url.pathname.endsWith("/releases") ? tags : assets);
  });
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
    expect(url.pathname).toMatch(/^\/repos\/team\/(ui|lib)\/releases(\/\d+\/assets)?$/);
    expect(new Headers(init?.headers).get("authorization")).toBe("Bearer " + secret);
    expect(new Headers(init?.headers).get("accept")).toBe("application/vnd.github+json");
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
      .toEqual(["/repos/team/lib/releases", "/repos/team/lib/releases/1/assets"]);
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
    expect((await verify(0)).dependencies).toMatchObject([{ name: core, status: "PASS", version }]);
    listings([alternate]);
    expect((await verify(1)).dependencies).toMatchObject([{ name: core, status: "FAIL" }]);
    listings([existing, alternate]);
    expect((await verify(1)).dependencies).toMatchObject([{ name: core, status: "FAIL" }]);
    expect(request.mock.calls.every(([url]) => String(url).includes("/releases?"))).toBe(true);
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
    request.mockImplementation(async input => {
      const pathname = new URL(String(input)).pathname;
      if (pathname.endsWith("/releases")) return Response.json([recent, old]);
      return Response.json(pathname.endsWith("/1/assets") ? [{ ...asset, size: 0 }] : [asset]);
    });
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
