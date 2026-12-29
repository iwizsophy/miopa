import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { runReleaseImpact } from "../src/release-impact";
import { distribution } from "./distribution-fixture";

const target = "@team/core";
const args = [target + "@2.3.0", "--projects", "list.json", "--policy-file", "policy.json"];
const rule = { repository: "team/core", assetPattern: "core-*.tgz", versionRange: "2.x", keepVersions: ["2.3.0"] };
const hidden = "https://user:SECRET@example.test/private";
const policy = { schemaVersion: 1, revision: 7, githubReleases: { [target]: rule },
  suspendedVersions: { [target]: { "2.4.0": { reason: "SECRET" } } } };
const gh = vi.fn<typeof fetch>();
let cwd: string;
const save = (file: string, data: unknown) => writeFile(path.join(cwd, file), JSON.stringify(data));
async function check(expected: number) {
  const report = await runReleaseImpact([...args, "--json"], cwd);
  expect(report.lines[0]).not.toMatch(/SECRET|example\.test|node_modules|list\.json/);
  expect(report.exitCode, report.lines[0]).toBe(expected);
  return JSON.parse(report.lines[0]);
}

beforeEach(async () => {
  cwd = await mkdtemp(path.join(os.tmpdir(), "miopa-recovery-"));
  vi.stubEnv("GH_TOKEN", "SECRET");
  vi.stubGlobal("fetch", gh.mockReset().mockImplementation(async input => {
    const url = new URL(String(input));
    expect(url.origin).toBe("https://api.github.com");
    if (url.pathname === "/repos/team/core/releases") return Response.json(["2.1.0", "2.2.0", "2.3.0", "2.4.0"]
      .map((version, i) => ({ tag_name: "v" + version, id: i + 1, draft: false, prerelease: false })));
    if (/\/releases\/[12]\/assets$/.test(url.pathname)) return Response.json([
      { id: 10, state: "uploaded", name: "core-lib.tgz", size: 10, digest: "sha256:" + "a".repeat(64) }
    ]);
    throw new Error("Unexpected URL");
  }));
  await save("policy.json", policy);
  await save("list.json", { projects: [
    { name: "npm", lockfile: "app.json" }, { name: "pnpm", lockfile: "app.yaml" }
  ] });
  await save("app.json", { lockfileVersion: 3, packages: {
    "": { dependencies: { ui: "^1" } },
    "node_modules/ui": { version: "1.0.0", dependencies: { api: "1" } },
    "node_modules/api": { version: "1.2.0", dependencies: { ui: "^1", old: "npm:@team/core@^2.0.0" } },
    "node_modules/old": { name: target, version: "2.3.0", resolved: hidden }
  } });
  await save("app.yaml", { lockfileVersion: "9.0", importers: {
    ".": { dependencies: { [target]: { specifier: "2.3.0", version: "2.3.0" } } }
  }, packages: { "@team/core@2.3.0": {} } });
});
afterEach(async () => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  expect((await readdir(cwd)).sort()).toEqual(["app.json", "app.yaml", "list.json", "policy.json"]);
  await rm(cwd, { recursive: true, force: true });
});

it("preserves frozen-lock impact and checks one alternative for both projects, even for a hoisted alias behind a cycle", async () => {
  const report = await check(1);
  expect(report).toMatchObject({ policyRevision: 7, simulation: true, summary: { affected: 2, unknown: 0 }, projects: [
    { status: "IMPACT", recovery: [{ candidate: "2.2.0", satisfiesRange: true, range: "^2.0.0",
      dependencyPath: ["ui@1.0.0", "api@1.2.0", "@team/core@2.3.0 (alias old)"] }] },
    { status: "IMPACT", recovery: [{ candidate: "2.2.0", satisfiesRange: false, suggestion: expect.stringMatching(/parent/) }] }
  ] });
  expect(gh).toHaveBeenCalledTimes(2);
  const text = (await runReleaseImpact(args, cwd)).lines.join("\n");
  expect(text).toContain("api@1.2.0 -> @team/core@2.3.0 (alias old)");
  expect(text).toContain("candidate 2.2.0");
  expect(await readFile(path.join(cwd, "policy.json"), "utf8")).toBe(JSON.stringify(policy));
});

it("follows the pnpm peer context that actually depends on the suspended version", async () => {
  await save("app.yaml", { lockfileVersion: "9.0",
    importers: { ".": { dependencies: { left: "1.0.0", right: "1.0.0" } } },
    packages: { "left@1.0.0": {}, "right@1.0.0": {}, "ui@1.0.0": {}, "@team/core@2.3.0": {} },
    snapshots: {
      "left@1.0.0": { dependencies: { ui: "1.0.0(peer@1.0.0)" } },
      "right@1.0.0": { dependencies: { ui: "1.0.0(peer@2.0.0)" } },
      "ui@1.0.0(peer@1.0.0)": {},
      "ui@1.0.0(peer@2.0.0)": { dependencies: { [target]: "2.3.0" } }
    } });
  expect((await check(1)).projects[1].recovery[0].dependencyPath).toEqual(["right@1.0.0", "ui@1.0.0", "@team/core@2.3.0"]);
});

it("does not infer that a pinned pnpm snapshot reference was declared as an exact range", async () => {
  await save("app.yaml", { lockfileVersion: "9.0", packages: { "ui@1.0.0": {}, "@team/core@2.3.0": {} },
    snapshots: { "ui@1.0.0": { dependencies: { [target]: "2.3.0" } } } });
  const row = (await check(1)).projects[1].recovery[0];
  expect(row.dependencyPath).toEqual(["ui@1.0.0", "@team/core@2.3.0"]);
  expect(row.satisfiesRange).toBeUndefined();
  expect(row.suggestion).toMatch(/original/);
});

it("considers an older permitted on-demand version if the newest listing lacks the archive", async () => {
  await save("policy.json", { ...policy, githubReleases: { [target]: { ...rule, onDemand: true } } });
  const usual = gh.getMockImplementation()!;
  gh.mockImplementation((url, init) => String(url).includes("/2/assets") ? Promise.resolve(Response.json([])) : usual(url, init));
  expect((await check(1)).projects[0].recovery[0].candidate).toBe("2.1.0");
});

it("requires verified metadata before proposing a replacement, without downloading archive bodies", async () => {
  const fixture = await distribution(cwd, target, "2.2.0");
  try {
    const mapping = { ...fixture.release, versionRange: "2.x", requireAttestation: true };
    await save("policy.json", { ...policy, githubReleases: { [target]: mapping } });
    const ok = await check(1);
    expect(ok.projects[0].recovery[0].candidate).toBe("2.2.0");
    expect(fixture.paths.filter(url => url.endsWith("/assets/12"))).toHaveLength(1);
    fixture.state.immutable = false;
    expect((await check(1)).projects[0].recovery[0].candidate).toBeUndefined();
    fixture.state.immutable = true;
    fixture.state.unavailable = true;
    const outage = await check(2);
    expect(outage.recoveryError).toBe("GITHUB_ATTESTATION_UNAVAILABLE");
    expect(outage.projects[1].recovery[0].candidate).toBeUndefined();
    expect(fixture.paths.some(url => url.endsWith("/assets/11"))).toBe(false);
    expect(fixture.other).toEqual([]);
  } finally {
    fixture.verify.mockRestore();
    await rm(fixture.directory, { recursive: true, force: true });
  }
});

it("keeps confirmed lock matches when replacement evidence is unavailable", async () => {
  gh.mockRejectedValue(new Error(hidden));
  const report = await check(2);
  expect(report.recoveryError).toMatch(/^GITHUB_/);
  expect(report.projects.every((p: { status: string; recovery: { candidate?: string }[] }) => p.status === "IMPACT" && !p.recovery[0].candidate)).toBe(true);
  expect(gh).toHaveBeenCalledTimes(1);
});

it("does not invent a release when all the permitted versions are suspended", async () => {
  gh.mockImplementation(async () => Response.json([{ tag_name: "v2.3.0", id: 3, draft: false, prerelease: false }]));
  expect((await check(1)).projects[0].recovery[0].suggestion).toMatch(/No eligible/);
});

it("reports an incomplete startup batch and keeps legacy lock matches without path evidence", async () => {
  await save("app.json", { lockfileVersion: 1, dependencies: { [target]: { version: "2.3.0" } } });
  const usual = gh.getMockImplementation()!;
  gh.mockImplementation((url, init) => String(url).includes("/2/assets") ? Promise.resolve(Response.json([])) : usual(url, init));
  const report = await check(2);
  expect(report.recoveryError).toBe("GITHUB_ARCHIVE_MISSING");
  expect(report.projects[0].recovery[0].dependencyPath).toEqual(["@team/core@2.3.0"]);
  expect((await runReleaseImpact(args, cwd)).lines).toContain("ERROR GITHUB_ARCHIVE_MISSING");
});

it("uses npm v1 requires for a hoisted dependency and the closest nested copy", async () => {
  await save("app.json", { lockfileVersion: 1, dependencies: {
    ui: { version: "1.0.0", requires: { [target]: "^2" } },
    other: { version: "1.0.0", requires: { [target]: "2.1.0" }, dependencies: { [target]: { version: "2.1.0" } } },
    api: { version: "1.0.0", requires: { alt: "npm:@team/core@~2.3" },
      dependencies: { alt: { version: "npm:@team/core@2.3.0" } } },
    [target]: { version: "2.3.0" }
  } });
  const paths = (await check(1)).projects[0].recovery;
  expect(paths).toHaveLength(2);
  expect(paths).toEqual(expect.arrayContaining([
    expect.objectContaining({ dependencyPath: ["ui@1.0.0", "@team/core@2.3.0"], range: "^2", satisfiesRange: true }),
    expect.objectContaining({ dependencyPath: ["api@1.0.0", "@team/core@2.3.0 (alias alt)"], range: "~2.3", satisfiesRange: false })
  ]));
});

it("can simulate a prerelease only for a shared local source", async () => {
  const version = "2.3.0-rc.1";
  await save("app.json", { lockfileVersion: 3, packages: { "node_modules/@team/core": { version } } });
  const flags = [target + "@" + version, ...args.slice(1), "--json"];
  expect((await runReleaseImpact(flags, cwd)).exitCode).toBe(2);
  await save("policy.json", { schemaVersion: 1, revision: 8, packageSources: { "@team/*": "local" },
    suspendedVersions: { [target]: { [version]: { reason: "Testing" } } } });
  const result = await runReleaseImpact(flags, cwd);
  expect(JSON.parse(result.lines[0])).toMatchObject({ exitCode: 1, summary: { affected: 1 }, projects: [
    { status: "IMPACT", recovery: [{ dependencyPath: [target + "@" + version] }] }, { status: "OK" }
  ] });
  expect(gh).not.toHaveBeenCalled();
});

it("rejects invalid policy inputs and keeps local recovery offline", async () => {
  for (const doc of [{ ...policy, expiresAt: "2020-01-01T00:00:00Z" }, { schemaVersion: 1, revision: 8, security: {} }]) {
    await save("policy.json", doc);
    expect((await check(2)).error).toMatch(/policy/);
  }
  await save("policy.json", { schemaVersion: 1, revision: 8, packageSources: { "@team/*": "local" } });
  expect((await check(1)).projects[0].recovery[0].suggestion).toMatch(/local archives/);
  expect(gh).not.toHaveBeenCalled();
});
