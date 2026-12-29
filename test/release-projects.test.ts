import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { gunzipSync } from "node:zlib";
import { create } from "tar";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { distribution } from "./distribution-fixture";
import { runGenerateMetadata } from "../src/release-metadata";
import { runReleaseVerify } from "../src/release-verify";

const base = ["verify", "dist", "--tag", "v2.2.0", "--policy-file", "policy.json"];
const args = [...base, "--projects", "list/projects.json"];
const core = "@team/core";
const rule = { repository: "team/lib", assetPattern: "core-*.tgz", versionRange: "2.x" };
const old = { id: 9, tag_name: "v2.1.0", draft: false, prerelease: false };
const file = { id: 11, name: "core-2.1.0.tgz", size: 300, state: "uploaded", digest: "sha256:" + "c".repeat(64) };
const token = "private-fixture";
const request = vi.fn<typeof fetch>();
let root: string;

async function save(name: string, data: unknown) {
  await writeFile(path.join(root, name), typeof data === "string" ? data : JSON.stringify(data));
}

async function policy(options = {}, siblings = {}, extra = {}) {
  await save("policy.json", { schemaVersion: 1, revision: 1, githubReleases: {
    [core]: { ...rule, ...options }, ...siblings
  }, ...extra });
}

async function pack(name = core, fields = {}) {
  const file = "dist/" + name.split("/")[1] + "-2.2.0.tgz";
  await save("package/package.json", { name, version: "2.2.0", ...fields });
  await create({ cwd: root, file: path.join(root, file), gzip: true }, ["package/package.json"]);
  await runGenerateMetadata([file], root);
}

async function projects(entries: Record<string, string>) {
  await save("list/projects.json", { projects: Object.entries(entries).map(([name, lockfile]) => ({ name, lockfile })) });
}

function github(tags = [old], assets = [file]) {
  request.mockImplementation(async input => Response.json(new URL(String(input)).pathname.endsWith("/releases") ? tags : assets));
}

async function verify(expected: number, argv = args) {
  const { lines, exitCode } = await runReleaseVerify([...argv, "--json"], root);
  expect(exitCode, lines.join("\n")).toBe(expected);
  expect(lines).toHaveLength(1);
  expect(lines[0]).not.toMatch(/private-fixture|private-dir|node_modules|secret\.test/);
  const report = JSON.parse(lines[0]);
  expect(report.exitCode).toBe(expected);
  return report;
}

beforeEach(async () => {
  root = await realpath(await mkdtemp(path.join(os.tmpdir(), "miopa-projects-")));
  for (const folder of ["package", "dist", "list"]) await mkdir(path.join(root, folder));
  vi.stubEnv("GH_TOKEN", token);
  vi.stubEnv("MIOPA_RELEASE_CACHE_DIR", path.join(root, "cache"));
  vi.stubGlobal("fetch", request.mockReset().mockRejectedValue(new Error(token)));
  await policy();
  await pack();
  await projects({ Web: "../npm.json", Tools: "pnpm-lock.yaml" });
  await save("npm.json", { lockfileVersion: 3, packages: {
    "node_modules/ui/node_modules/@team/core": { version: "2.1.0", resolved: "https://secret.test/" + token },
    "node_modules/@team/core": { version: "2.1.0" }
  } });
  await save("list/pnpm-lock.yaml", "lockfileVersion: '9.0'\npackages:\n  '@team/core@2.1.0': {}\n");
  github();
});

afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  const files = await readdir(root);
  await rm(root, { recursive: true, force: true });
  expect(files.sort()).toEqual(["dist", "list", "npm.json", "package", "policy.json"]);
  for (const [input] of request.mock.calls) {
    const url = new URL(String(input));
    expect(url.origin).toBe("https://api.github.com");
    expect(url.pathname).toMatch(/^\/repos\/team\/lib\/releases(\/\d+\/assets)?$/);
  }
});

describe("release verify --projects", () => {
  it("uses attested metadata for published releases and the local files for an unpublished proposal", async () => {
    const { state, release, paths, api, verify: proof, integrity } = await distribution(path.join(root, "package"), core, "2.1.0");
    await policy({ ...release, versionRange: "2.x", assetPattern: "*.tgz", requireAttestation: true });
    await save("npm.json", { lockfileVersion: 3, packages: {
      "node_modules/@team/core": { version: "2.1.0", integrity: "sha512-" + Buffer.alloc(64).toString("base64") }
    } });
    expect(integrity).not.toEqual("sha512-" + Buffer.alloc(64).toString("base64"));
    const result = await verify(0);
    expect(result.projects[0].packages[0]).toMatchObject({ change: "EXISTING",
      before: { reasonCode: "GITHUB_INTEGRITY_MISMATCH" }, after: { reasonCode: "GITHUB_INTEGRITY_MISMATCH" } });
    expect(result.projects[1].packages[0].change).toBe("UNCHANGED");
    expect(proof).toHaveBeenCalledOnce();
    expect(paths.filter(p => p === api + "/assets/12")).toHaveLength(1);
    state.immutable = false;
    expect((await verify(0)).projects[1].packages[0].after.reasonCode).toBe("GITHUB_ATTESTATION_MISSING");
    state.immutable = true;
    state.unavailable = true;
    expect((await verify(2)).projects[1].packages[0].after.reasonCode).toBe("GITHUB_ATTESTATION_UNAVAILABLE");
    state.unavailable = false;
    state.commit = "1a".repeat(20);
    expect((await verify(0)).projects[1].packages[0].after.reasonCode).toBe("GITHUB_ATTESTATION_INVALID");
    expect(paths).not.toContain(api + "/assets/11");
    expect(paths.join()).not.toContain("v2.2.0");
  });

  it("finds cold-start regressions in npm and pnpm without changing locks or downloading bodies", async () => {
    const before = await readFile(path.join(root, "npm.json"));
    const report = await verify(1);
    expect(report.summary).toEqual({ total: 2, affected: 2, errors: 0 });
    expect(report.projects.map((p: { name: string }) => p.name)).toEqual(["Web", "Tools"]);
    for (const p of report.projects) {
      expect(p.status).toBe("IMPACT");
      expect(p.packages).toMatchObject([{ name: core, version: "2.1.0", before: { status: "AVAILABLE" }, change: "LOST",
        after: { status: "MISSING", reasonCode: "GITHUB_NOT_SELECTED", suggestions: [expect.stringContaining("onDemand"), expect.stringContaining("keepVersions")] } }]);
    }
    expect(request).toHaveBeenCalledTimes(2);
    expect(await readFile(path.join(root, "npm.json"))).toEqual(before);
    const text = (await runReleaseVerify(args, root)).lines.join("\n");
    expect(text).toContain("IMPACT Web");
    expect(text).toContain("@team/core@2.1.0 AVAILABLE -> MISSING");
    expect(text).toContain("GITHUB_NOT_SELECTED");
    expect(text).toContain("keepVersions");
    expect(text).not.toContain(token);
  });

  it.each([{ keepVersions: ["2.1.0"] }, { onDemand: true }])("preserves access with %j", async settings => {
    await policy(settings);
    const report = await verify(0);
    expect(report.summary.affected).toBe(0);
    expect(report.projects[1]).toMatchObject({ status: "OK", packages: [{ before: { status: "AVAILABLE" }, after: { status: "AVAILABLE" }, change: "UNCHANGED" }] });
    expect(request).toHaveBeenCalledTimes(2);
  });

  it("distinguishes existing suspensions from a regression without accessing GitHub", async () => {
    await policy({}, {}, { suspendedVersions: { [core]: { "2.1.0": { reason: "Investigating" } } } });
    const report = await verify(0);
    for (const project of report.projects) expect(project.packages[0]).toMatchObject({
      change: "EXISTING", before: { reasonCode: "VERSION_SUSPENDED" }, after: { reasonCode: "VERSION_SUSPENDED" }
    });
    expect(request).not.toHaveBeenCalled();
  });

  it("shows existing issues and newly available packages without attributing an old failure to the new release", async () => {
    await save("npm.json", { lockfileVersion: 1, dependencies: {
      alias: { version: "npm:@team/core@2.2.0" }, [core]: { version: "1.0.0" }
    } });
    github([]);
    const { projects, summary } = await verify(0);
    expect(summary.affected).toBe(0);
    expect(projects[0].packages).toContainEqual(expect.objectContaining({ version: "2.2.0", before: expect.objectContaining({ status: "MISSING" }), after: expect.objectContaining({ status: "AVAILABLE" }), change: "GAINED" }));
    expect(projects[0].packages).toContainEqual(expect.objectContaining({ version: "1.0.0", change: "EXISTING", after: expect.objectContaining({ reasonCode: "GITHUB_POLICY_BLOCK" }) }));
    expect(projects[1].packages[0]).toMatchObject({ change: "EXISTING", after: { reasonCode: "GITHUB_RELEASE_MISSING" } });
  });

  it("counts an unreadable lock as an error and keeps later findings", async () => {
    await projects({ Broken: "../private-dir.json", Tools: "pnpm-lock.yaml" });
    const report = await verify(2);
    expect(report.summary).toEqual({ total: 2, affected: 1, errors: 1 });
    expect(report.projects).toMatchObject([{ status: "ERROR", reasonCode: "LOCKFILE_INVALID" }, { status: "IMPACT" }]);
  });

  it("does not contact GitHub for unrelated locks or non-registry packages", async () => {
    await save("npm.json", { lockfileVersion: 3, packages: {
      "node_modules/external": { version: "2.1.0" }, "node_modules/@team/core": { version: "2.1.0", link: true, resolved: "libs/core" }
    } });
    await projects({ Other: "../npm.json" });
    expect((await verify(0)).projects).toMatchObject([{ name: "Other", status: "OK", packages: [] }]);
    expect(request).not.toHaveBeenCalled();
  });

  it("distinguishes unreadable GitHub listings from missing releases", async () => {
    request.mockImplementation(async () => new Response(token, { status: 401 }));
    const report = await verify(2);
    expect(report.summary).toEqual({ total: 2, affected: 0, errors: 2 });
    expect(request).toHaveBeenCalledTimes(1);
    expect(report.projects[0].packages).toMatchObject([{ change: "UNKNOWN", after: { reasonCode: "GITHUB_ACCESS_DENIED" } }]);
  });

  it("compares each locked integrity independently and checks the proposed file", async () => {
    const wrong = "sha512-" + Buffer.alloc(64).toString("base64");
    await save("npm.json", { lockfileVersion: 1, dependencies: {
      [core]: { version: "2.2.0", integrity: wrong },
      other: { version: "npm:@team/core@2.1.0", integrity: "sha256-" + Buffer.alloc(32).toString("base64") }
    } });
    const { projects, summary } = await verify(1);
    expect(summary.affected).toBe(1);
    expect(projects[0].packages).toContainEqual(expect.objectContaining({ version: "2.2.0", after: expect.objectContaining({ status: "BLOCK", reasonCode: "GITHUB_INTEGRITY_MISMATCH" }) }));
    expect(projects[0].packages).toContainEqual(expect.objectContaining({ version: "2.1.0", before: expect.objectContaining({ status: "BLOCK" }), change: "EXISTING" }));
  });

  it("compares the proposed release with the boot .tgz hash and the project tar hash", async () => {
    await projects({ Tools: "pnpm-lock.yaml" });
    const bytes = await readFile(path.join(root, "dist/core-2.2.0.tgz"));
    const hash = (body: Buffer) => "sha512-" + createHash("sha512").update(body).digest("base64");
    const entry = (group: string, integrity: string, target: string) => "---\n" + JSON.stringify({
      lockfileVersion: "9.0", settings: { integrityTarget: target }, importers: { ".": { [group]: { [core]: "2.2.0" } } },
      packages: { [core + "@2.2.0"]: { resolution: { integrity } } }
    }) + "\n";
    const boot = entry("configDependencies", hash(bytes), "resource");
    const lock = (digest: string) => save("list/pnpm-lock.yaml", boot + entry("dependencies", digest, "tar"));
    await lock(hash(gunzipSync(bytes)));
    expect((await verify(0)).projects[0].packages).toMatchObject([{ change: "GAINED" }]);
    await lock(hash(bytes));
    const packages = (await verify(0)).projects[0].packages;
    expect(packages).toHaveLength(2);
    expect(packages).toContainEqual(expect.objectContaining({
      after: expect.objectContaining({ status: "BLOCK", reasonCode: "GITHUB_INTEGRITY_MISMATCH" })
    }));
  });

  it("does not report false losses for missing or broken assets in the old startup batch", async () => {
    github([old], []);
    const { projects } = await verify(0);
    expect(projects[0].packages[0]).toMatchObject({
      before: { status: "MISSING", reasonCode: "GITHUB_ARCHIVE_MISSING" },
      after: { status: "MISSING", reasonCode: "GITHUB_NOT_SELECTED" }, change: "EXISTING"
    });
    const text = (await runReleaseVerify(args, root)).lines.join("\n");
    expect(text).toContain("Before");
    expect(text).toContain("GITHUB_ARCHIVE_MISSING");
    expect(text).toContain("After");
    expect(text).toContain("GITHUB_NOT_SELECTED");
    github([old], [file, { ...file, id: 12 }]);
    expect((await verify(0)).projects[0].packages[0].before.status).toBe("BLOCK");
  });

  it("models colliding tag spellings, an idempotent tag, and an older proposed release", async () => {
    await policy({ keepVersions: ["2.1.0"] });
    github([old, { ...old, id: 10, tag_name: "2.2.0" }]);
    expect((await verify(1)).projects[0].packages[0]).toMatchObject({ change: "LOST", after: { reasonCode: "GITHUB_RELEASE_AMBIGUOUS" } });
    github([old, { ...old, id: 10, tag_name: "v2.2.0" }]);
    expect((await verify(1)).packages[0].reasonCode).toBe("RELEASE_TAG_CONFLICT");
    github([old, { ...old, id: 12, tag_name: "v2.3.0" }]);
    expect((await verify(0)).projects[0].packages[0].change).toBe("UNCHANGED");
  });

  it("reuses the snapshot for joint releases and combined flags", async () => {
    await policy({}, { "@team/ui": { ...rule, assetPattern: "ui-*.tgz" } });
    await pack("@team/ui", { dependencies: { [core]: "^2" } });
    const result = await verify(1, [...args, "--check-dependencies"]);
    expect(result.dependencies).toMatchObject([{ name: core, version: "2.2.0", status: "PASS" }]);
    expect(result.summary.affected).toBe(2);
    expect(request).toHaveBeenCalledTimes(2);
  });

  it("fails before network access on bad lists, duplicate flags, incomplete releases and invalid files", async () => {
    await verify(2, [...args, "--projects", "list/projects.json"]);
    await projects({});
    expect((await verify(2, [...args, "--check-dependencies"])).reasonCode).toBe("PROJECT_LIST_INVALID");
    await projects({ Web: "../npm.json" });
    await policy({}, { "@team/ui": { ...rule, assetPattern: "ui-*.tgz" } });
    const single = [...args];
    single[1] = "dist/core-2.2.0.tgz";
    expect((await verify(1, single)).packages).toContainEqual(expect.objectContaining({ reasonCode: "RELEASE_INCOMPLETE" }));
    await save("dist/core-2.2.0.tgz.metadata.json", "{}");
    expect((await verify(1)).projects).toBeUndefined();
    expect(request).not.toHaveBeenCalled();
  });

  it("handles missing and ambiguous on-demand archives without downloading bodies", async () => {
    await policy({ onDemand: true });
    github([old], []);
    expect((await verify(0)).projects[0].packages[0]).toMatchObject({ change: "EXISTING", after: { reasonCode: "GITHUB_ARCHIVE_MISSING" } });
    github([old, { ...old, id: 13, tag_name: "2.1.0" }]);
    expect((await verify(0)).projects[0].packages[0]).toMatchObject({ change: "EXISTING", after: { reasonCode: "GITHUB_RELEASE_AMBIGUOUS" } });
  });

  it.each(["sha1", "sha384"])("checks %s against the verified proposal and honors the strongest digest", async algorithm => {
    const bytes = await readFile(path.join(root, "dist/core-2.2.0.tgz"));
    const hash = (name: string, buffer: Buffer) => name + "-" + createHash(name).update(buffer).digest("base64");
    const bad = hash(algorithm, Buffer.from("different"));
    await save("npm.json", { lockfileVersion: 1, dependencies: {
      [core]: { version: "2.2.0", integrity: bad },
      alias: { version: "npm:@team/core@2.2.0", integrity: bad + " " + hash("sha512", bytes) }
    } });
    github([]);
    expect((await verify(0)).projects[0].packages).toMatchObject([
      { change: "EXISTING", after: { status: "BLOCK", reasonCode: "GITHUB_INTEGRITY_MISMATCH" } },
      { change: "GAINED", after: { status: "AVAILABLE" } }
    ]);
  });

  it("reuses confirmed missing assets for both snapshots and all projects", async () => {
    await policy({ onDemand: true });
    let reads = 0;
    request.mockImplementation(async input => {
      if (new URL(String(input)).pathname.endsWith("/releases")) return Response.json([old]);
      return ++reads === 1 ? new Response(null, { status: 404 }) : Response.json([file]);
    });
    const result = await verify(0);
    for (const project of result.projects) expect(project.packages).toMatchObject([{ change: "EXISTING" }]);
    expect(reads).toBe(1);
  });

  it("compares the same existing tag symmetrically and rejects changed files", async () => {
    const tag = { ...old, tag_name: "v2.2.0" };
    const archive = "core-2.2.0.tgz";
    const files = await Promise.all([archive, archive + ".metadata.json"].map(async (name, i) => {
      const bytes = await readFile(path.join(root, "dist", name));
      return { ...file, id: 11 + i, name, size: bytes.length, digest: "sha256:" + createHash("sha256").update(bytes).digest("hex") };
    }));
    github([tag], files);
    await save("npm.json", { lockfileVersion: 1, dependencies: {
      [core]: { version: "2.2.0", integrity: "sha512-" + Buffer.alloc(64).toString("base64") }
    } });
    expect((await verify(0)).projects[0].packages).toMatchObject([{
      change: "EXISTING", before: { status: "BLOCK" }, after: { status: "BLOCK" }
    }]);
    for (const changed of files) {
      github([tag], files.map(item => item === changed ? { ...item, digest: file.digest } : item));
      const failure = await verify(1);
      expect(failure.packages[0]).toMatchObject({ status: "FAIL", reasonCode: "RELEASE_TAG_CONFLICT" });
      expect(failure.projects).toBeUndefined();
    }
  });

  it("never turns a failed startup asset lookup into an apparent improvement", async () => {
    request.mockImplementation(async input => new URL(String(input)).pathname.endsWith("/assets")
      ? new Response(token, { status: 503 }) : Response.json([old]));
    expect((await verify(2)).projects[0].packages[0]).toMatchObject({ change: "UNKNOWN", before: { reasonCode: "GITHUB_UNAVAILABLE" }, after: { reasonCode: "GITHUB_NOT_SELECTED" } });
  });

  it("does not downgrade an incomplete inspection when the target tag conflicts", async () => {
    await projects({ Web: "../npm.json", Broken: "../private-dir.json" });
    github([{ ...old, tag_name: "v2.2.0" }]);
    const report = await verify(2);
    expect(report.projects[1].reasonCode).toBe("LOCKFILE_INVALID");
  });

  it("reports denied read access to an existing tag instead of a conflict", async () => {
    await policy({ onDemand: true });
    request.mockImplementation(async input => new URL(String(input)).pathname.endsWith("/assets")
      ? new Response(token, { status: 403 }) : Response.json([{ ...old, tag_name: "v2.2.0" }]));
    expect((await verify(2)).packages[0]).toMatchObject({ status: "ERROR", reasonCode: "GITHUB_ACCESS_DENIED" });
  });

  it("stops before the next request if the shared policy expires during pagination", async () => {
    const start = Date.now();
    await policy({}, {}, { expiresAt: new Date(start + 60_000).toISOString() });
    const time = vi.spyOn(Date, "now").mockReturnValue(start);
    try {
      request.mockImplementation(async () => {
        time.mockReturnValue(start + 65_000);
        return Response.json([old], { headers: {
          link: '<https://api.github.com/repos/team/lib/releases?per_page=100&page=2>; rel="next"'
        } });
      });
      expect((await verify(2)).reasonCode).toBe("POLICY_EXPIRED");
      expect(request).toHaveBeenCalledTimes(1);
    } finally {
      time.mockRestore();
    }
  });
});
