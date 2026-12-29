import { createHash } from "node:crypto";
import { mkdtemp, readdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import * as attestation from "../src/release-attestation";
import { parsePolicy } from "../src/policy-document";
import { runPolicyReview } from "../src/policy-review";

const args = ["add", "github", "team/repo", "--version-range", "1.x"];
const name = "@team/widget";
const version = "1.2.0";
const rule = { repository: "team/repo", assetPattern: "widget-*.tgz", versionRange: "1.x", onDemand: true };
const tag = { id: 2, tag_name: "v" + version, draft: false, prerelease: false };
const root = "/repos/team/repo/releases";
const token = "fixture-credential";
const request = vi.fn<typeof fetch>();
const digest = (bytes: string) => "sha256:" + createHash("sha256").update(bytes).digest("hex");
const archive = { id: 11, name: "widget-1.2.0.tgz", size: 7, digest: digest("archive"), state: "uploaded" };
const manifest = { name, version };
const file = { name: archive.name, size: archive.size, sha256: archive.digest,
  integrity: "sha512-" + createHash("sha512").update("archive").digest("base64") };
const metadata = { schemaVersion: 1, archive: file, manifest };
const bytes = JSON.stringify(metadata);
const sidecar = { ...archive, id: 12, name: archive.name + ".metadata.json", size: bytes.length, digest: digest(bytes) };
let cwd: string;

function github(assets: object[] = [archive, sidecar], body = bytes, releases: object[] = [tag],
  older?: readonly object[]) {
  request.mockImplementation(async input => {
    const url = new URL(String(input));
    if (url.pathname === "/repos/team/repo/commits/tags/v1.2.0") return new Response("a".repeat(40));
    if (url.pathname === root) return Response.json(releases);
    if (url.pathname === root + "/2/assets") return Response.json(assets);
    if (older && url.pathname === root + "/1/assets") return Response.json(older);
    if (url.pathname === root + "/assets/12") return new Response(body);
    throw new Error("Unexpected request");
  });
}

async function reject(argv = args) {
  const report = await runPolicyReview(argv, cwd);
  expect(report.exitCode).toBe(2);
  expect(report.lines).toHaveLength(1);
  expect(JSON.stringify(report)).not.toMatch(/fixture-credential|private-label|https?:\/\//);
}

beforeEach(async () => {
  cwd = await realpath(await mkdtemp(path.join(os.tmpdir(), "miopa-policy-add-")));
  vi.stubEnv("GH_TOKEN", token);
  vi.stubEnv("MIOPA_RELEASE_CACHE_DIR", path.join(cwd, "releases"));
  vi.stubEnv("MIOPA_POLICY_CACHE_DIR", path.join(cwd, "policies"));
  vi.stubGlobal("fetch", request.mockReset());
  github();
});

afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  await rm(cwd, { recursive: true, force: true });
  for (const [input, init] of request.mock.calls) {
    const url = new URL(String(input));
    expect(url.origin).toBe("https://api.github.com");
    expect(["/repos/team/repo/commits/tags/v1.2.0", root, root + "/1/assets", root + "/2/assets", root + "/assets/12"]).toContain(url.pathname);
    expect(new Headers(init?.headers).get("authorization")).toBe("Bearer " + token);
  }
});

describe("miopa policy add github", () => {
  it("emits a required attestation only after verifying the immutable release", async () => {
    const strict = [...args, "--require-attestation"];
    await reject(strict);
    github(undefined, bytes, [{ ...tag, immutable: true }]);
    const verify = vi.spyOn(attestation, "verifyReleaseStatement").mockResolvedValue({
      repository: rule.repository, id: "2", tag: tag.tag_name, commit: "a".repeat(40),
      files: new Map([archive, sidecar].map(file => [file.name, file.digest]))
    });
    const result = await runPolicyReview(strict, cwd);
    expect(result.exitCode).toBe(0);
    expect(JSON.parse(result.lines[0]).githubReleases[name]).toEqual({ ...rule, requireAttestation: true });
    expect(verify).toHaveBeenCalledOnce();
  });

  it("builds a first revision from only the newest eligible stable release and its verified sidecar", async () => {
    github(undefined, bytes, [
      { ...tag, id: 3, tag_name: "v2.0.0" }, { ...tag, id: 4, tag_name: "v1.5.0", draft: true },
      { ...tag, id: 5, tag_name: "v1.4.0", prerelease: true }, { ...tag, id: 1, tag_name: "1.0.0" },
      tag, { ...tag, id: 6, tag_name: "1.8.0-rc.1" }
    ]);
    const report = await runPolicyReview(args, cwd);
    expect(report.exitCode, report.lines[0]).toBe(0);
    expect(report.lines).toHaveLength(1);
    expect(await parsePolicy(report.lines[0])).toEqual({ schemaVersion: 1, revision: 1, githubReleases: { [name]: rule } });
    expect(Reflect.get(report, "workstation")).toBeUndefined();
    expect(request.mock.calls.map(([input]) => new URL(String(input)).pathname)).toEqual([
      root, root + "/2/assets", root + "/assets/12"
    ]);
    expect(await readdir(cwd)).toEqual([]);
  });

  it("preserves a reviewed policy and separates workstation retention from the proposed revision", async () => {
    const existing = { schemaVersion: 1, revision: 9, packageSources: { "@team/*": "local" },
      githubReleases: { legacy: { ...rule, repository: "team/legacy" } } };
    const target = path.join(cwd, "review.json");
    await writeFile(target, JSON.stringify(existing));
    github([archive, sidecar, { ...archive, id: 20, name: "other-1.2.0.tgz" }]);
    const report = await runPolicyReview([...args, "--file", "review.json", "--package", name,
      "--asset-pattern", rule.assetPattern, "--keep-latest", "5"], cwd);
    expect(report.exitCode, report.lines[0]).toBe(0);
    expect(report).toMatchObject({ workstation: { sharedPolicy: { keepLatest: 5 } } });
    expect(await parsePolicy(report.lines[0])).toEqual({ ...existing, revision: 10,
      githubReleases: { ...existing.githubReleases, [name]: rule } });
    expect(await readFile(target, "utf8")).toBe(JSON.stringify(existing));
    expect(await readdir(cwd)).toEqual(["review.json"]);
  });

  it("rejects bad arguments and unreadable or expired policy input before contacting GitHub", async () => {
    for (const argv of [
      ["add", "gitlab", "team/repo"], ["add", "github", "team/repo"], ["add", "github", "https://private-label", "--version-range", "*"],
      ["add", "github", "team/repo", "--version-range", "no semver"], [...args, "--file", "missing.json"],
      [...args, "--keep-latest", "0"], [...args, "--keep-latest", "1.5"], [...args, "--version-range", "*"],
      [...args, "--package", "a/b/c"], [...args, "--asset-pattern", "../*.tgz"], [...args, "--unknown"]
    ]) await reject(argv);
    for (const content of ["{", JSON.stringify({ schemaVersion: 1, revision: Number.MAX_SAFE_INTEGER, packageSources: {} }),
      JSON.stringify({ schemaVersion: 1, revision: 1, packageSources: {}, expiresAt: "2020-01-01T00:00:00Z" })]) {
      await writeFile(path.join(cwd, "miopa.policy.json"), content);
      await reject();
    }
    expect(request).not.toHaveBeenCalled();
  });

  it("never overwrites mappings, registry assignments or explicit releases of a name", async () => {
    for (const conflict of [
      { githubReleases: { [name.toUpperCase()]: { ...rule, repository: "team/elsewhere" } } },
      { githubReleases: { another: rule } },
      { packageSources: { "@team/*": "https://private-label.test/" } },
      { packageSources: { [name]: "https://private-label.test/" } },
      { packageSources: {}, unreserve: [name] }
    ]) {
      const original = JSON.stringify({ schemaVersion: 1, revision: 2, ...conflict });
      const target = path.join(cwd, "miopa.policy.json");
      await writeFile(target, original);
      await reject();
      expect(await readFile(target, "utf8")).toBe(original);
    }
  });

  it("rejects overlapping selectors on older tags, including retained versions and ambiguous matches", async () => {
    const earlier = { ...tag, id: 1, tag_name: "v1.0.0" };
    const widget = { ...archive, id: 31, name: "widget-1.0.0.tgz" };
    const second = { ...archive, id: 32, name: "widget-alt-1.0.0.tgz" };
    const old = { ...rule, versionRange: "1.0.x" };
    for (const [mapping, assets] of [
      [old, [widget]],
      [{ ...old, versionRange: "2.x", keepVersions: ["1.0.0"], assetPattern: "*-1.0.0.tgz" }, [widget]],
      [{ ...old, assetPattern: "other-*.tgz" }, [widget, second]]
    ] as const) {
      await writeFile(path.join(cwd, "miopa.policy.json"),
        JSON.stringify({ schemaVersion: 1, revision: 3, githubReleases: { legacy: mapping } }));
      github(undefined, bytes, [earlier, tag], assets);
      await reject();
    }
    github(undefined, bytes, [earlier, tag, { ...earlier, id: 4, tag_name: "1.0.0" }], [widget]);
    await reject();
    expect(request.mock.calls.filter(([url]) => new URL(String(url)).pathname === root + "/1/assets")).toHaveLength(3);
  });

  it("inspects only shared versions, allowing separate files, nonoverlapping ranges and absent old assets", async () => {
    const existing = { schemaVersion: 1, revision: 3, githubReleases: {
      legacy: { ...rule, assetPattern: "legacy-*.tgz", versionRange: "1.0.x" },
      other: { ...rule, assetPattern: "other-*.tgz" },
      separate: { ...rule, versionRange: "2.x" }
    } };
    await writeFile(path.join(cwd, "miopa.policy.json"), JSON.stringify(existing));
    const older = [
      { ...archive, id: 31, name: "widget-1.0.0.tgz" },
      { ...archive, id: 32, name: "legacy-1.0.0.tgz" },
      { ...archive, id: 33, name: "widget-extra-1.0.0.tgz", state: "starter" }
    ];
    github(undefined, bytes, [tag, { ...tag, id: 1, tag_name: "1.0.0" }, { ...tag, id: 3, tag_name: "2.0.0" }], older);
    const report = await runPolicyReview(args, cwd);
    expect(report.exitCode, report.lines[0]).toBe(0);
    expect(await parsePolicy(report.lines[0])).toEqual({ ...existing, revision: 4,
      githubReleases: { ...existing.githubReleases, [name]: rule } });
    expect(request.mock.calls.map(([input]) => new URL(String(input)).pathname)).toEqual([
      root, root + "/2/assets", root + "/assets/12", root + "/1/assets"
    ]);
  });

  it("skips older tags not shared with another mapping, even if that package uses the same filename", async () => {
    const existing = { schemaVersion: 1, revision: 5, githubReleases: {
      old: { ...rule, versionRange: "0.x" }, elsewhere: { ...rule, repository: "team/other" }
    } };
    await writeFile(path.join(cwd, "miopa.policy.json"), JSON.stringify(existing));
    github(undefined, bytes, [tag, { ...tag, id: 1, tag_name: "1.1.0" }, { ...tag, id: 3, tag_name: "0.9.0" }]);
    const report = await runPolicyReview(args, cwd);
    expect(report.exitCode, report.lines[0]).toBe(0);
    expect(request.mock.calls.map(([input]) => new URL(String(input)).pathname)).toEqual([
      root, root + "/2/assets", root + "/assets/12"
    ]);
  });

  it("distinguishes a missing artifact on an older shared tag from a failed listing", async () => {
    await writeFile(path.join(cwd, "miopa.policy.json"), JSON.stringify({ schemaVersion: 1, revision: 1,
      githubReleases: { old: { ...rule, assetPattern: "old-*.tgz" } } }));
    const releases = [tag, { ...tag, id: 1, tag_name: "1.0.0" }];
    github(undefined, bytes, releases, [{ ...archive, id: 31, name: "old-1.0.0.tgz" }]);
    expect((await runPolicyReview(args, cwd)).exitCode).toBe(0);
    github(undefined, bytes, releases);
    await reject();
  });

  it("rechecks expiration before emitting the revision if it expires during GitHub access", async () => {
    const now = Date.now();
    const expiresAt = new Date(now + 5000).toISOString();
    await writeFile(path.join(cwd, "miopa.policy.json"),
      JSON.stringify({ schemaVersion: 1, revision: 1, expiresAt, packageSources: {} }));
    const clock = vi.spyOn(Date, "now").mockReturnValue(now);
    try {
      request.mockImplementationOnce(async () => {
        clock.mockReturnValue(now + 5000);
        return Response.json([tag]);
      });
      await reject();
      expect(request).toHaveBeenCalledTimes(3);
    } finally {
      clock.mockRestore();
    }
  });

  it("refuses absent or ambiguous releases, archives, filename patterns and mismatched names", async () => {
    github([], bytes, []);
    await reject();
    github(undefined, bytes, [tag, { ...tag, id: 12, tag_name: version }]);
    await reject();
    for (const assets of [[], [archive], [archive, sidecar, { ...archive, id: 13, name: "other.tgz" }],
      [archive, sidecar, { ...sidecar, id: 13 }], [{ ...archive, digest: null }, sidecar]]) {
      github(assets);
      await reject();
    }
    github();
    await reject([...args, "--package", "@team/other"]);
    await reject([...args, "--asset-pattern", "other-*.tgz"]);
  });

  it("accepts a constant literal filename but requires explicit patterns for ambiguous or glob filenames", async () => {
    for (const filename of ["widget-1.2.0-1.2.0.tgz", "widget-0.0.1.tgz", "widget-[1]-1.2.0.tgz", "widget.tgz"]) {
      const body = JSON.stringify({ ...metadata, archive: { ...file, name: filename } });
      github([{ ...archive, name: filename },
        { ...sidecar, name: filename + ".metadata.json", size: body.length, digest: digest(body) }], body);
      if (filename !== "widget.tgz") await reject();
      else {
        const report = await runPolicyReview(args, cwd);
        expect(report.exitCode, report.lines[0]).toBe(0);
        expect((await parsePolicy(report.lines[0])).githubReleases?.[name].assetPattern).toBe(filename);
      }
    }
  });

  it("rejects damaged metadata or a manifest inconsistent with the selected release", async () => {
    // Keep valid metadata of identical length while changing the announced identity.
    github(undefined, bytes.replace("@team/widget", "@team/gadget"));
    await reject();
    for (const body of [
      "{", bytes.replace('"schemaVersion":1', '"schemaVersion":1,"schemaVersion":1'),
      JSON.stringify({ ...metadata, archive: { ...file, sha256: digest("wrong") } }),
      JSON.stringify({ ...metadata, manifest: { ...manifest, version: "1.1.0" } }),
      JSON.stringify({ ...metadata, manifest: { ...manifest, name: "private-label/not/a/package" } }),
      JSON.stringify({ ...metadata, manifest: { ...manifest, name: "@Team/Widget" } }),
      JSON.stringify({ ...metadata, manifest: { ...manifest, dependencies: { broken: true } } })
    ]) {
      github([archive, { ...sidecar, size: body.length, digest: digest(body) }], body);
      await reject();
    }
  });

  it("does not echo remote errors or authentication details", async () => {
    request.mockResolvedValueOnce(new Response("private-label " + token, { status: 401 }));
    await reject();
    request.mockRejectedValueOnce(new Error("https://private-label.test/" + token));
    await reject();
  });
});
