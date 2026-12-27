import { mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { create } from "tar";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { runGenerateMetadata } from "../src/release-metadata";
import { runReleaseVerify } from "../src/release-verify";

const name = "@team/widget";
const version = "1.2.3";
const filename = "widget-1.2.3.tgz";
const rule = { repository: "Team/Packages", assetPattern: "widget-*.tgz", versionRange: "1.x" };
const other = { ...rule, assetPattern: "core-*.tgz" };
const args = ["verify", "./dist", "--tag", "v1.2.3", "--policy-file", "policy.json"];
const fetcher = vi.fn<typeof fetch>();
let root: string;

async function policy(githubReleases: object) {
  await writeFile(path.join(root, "policy.json"), JSON.stringify({ schemaVersion: 1, revision: 1, githubReleases }));
}

async function pack(file = filename, packageName = name) {
  const archive = path.join(root, "dist", file);
  const manifest = { name: packageName, version, dependencies: { util: "^2.0.0" } };
  await writeFile(path.join(root, "package", "package.json"), JSON.stringify(manifest));
  await create({ cwd: root, file: archive, gzip: true }, ["package/package.json"]);
  const metadata = await runGenerateMetadata([archive], root);
  return { archive, metadata };
}

async function verify(expected: number, argv = args) {
  const result = await runReleaseVerify([...argv, "--json"], root);
  expect(result.exitCode, result.lines.join("\n")).toBe(expected);
  expect(result.lines).toHaveLength(1);
  const report = JSON.parse(result.lines[0]);
  expect(report.exitCode).toBe(expected);
  if (expected === 2) expect(report).toMatchObject({
    error: expect.any(String), reasonCode: expect.any(String), suggestions: expect.arrayContaining([expect.any(String)])
  });
  for (const item of report.packages ?? []) {
    if (item.status === "FAIL") expect(item).toMatchObject({
      reasonCode: expect.any(String), suggestions: expect.arrayContaining([expect.any(String)])
    });
    else expect(item).not.toHaveProperty("suggestions");
  }
  if (expected === 1) expect(report.packages).toContainEqual(expect.objectContaining({ status: "FAIL" }));
  return report;
}

beforeEach(async () => {
  root = await realpath(await mkdtemp(path.join(os.tmpdir(), "miopa-release-verify-")));
  vi.stubGlobal("fetch", fetcher.mockReset().mockRejectedValue(new Error("Unexpected network access")));
  vi.stubEnv("MIOPA_POLICY_CACHE_DIR", path.join(root, "policies"));
  vi.stubEnv("MIOPA_RELEASE_CACHE_DIR", path.join(root, "releases"));
  await mkdir(path.join(root, "dist"));
  await mkdir(path.join(root, "package"));
  await policy({ [name]: rule });
});

afterEach(async () => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  const entries = await readdir(root);
  await rm(root, { recursive: true, force: true });
  expect(fetcher).not.toHaveBeenCalled();
  expect(entries.sort()).toEqual(["dist", "package", "policy.json"]);
});

describe("miopa release verify", () => {
  it("verifies all direct assets for one repository without reading nested files or rewriting metadata", async () => {
    await policy({ [name]: rule, core: other, unused: { ...rule, repository: "other/project" } });
    const { metadata } = await pack();
    const original = await readFile(metadata);
    await pack("core-1.2.3.tgz", "core");
    await writeFile(path.join(root, "dist", "SHA256SUMS"), "other asset");
    await mkdir(path.join(root, "dist", "nested"));
    await writeFile(path.join(root, "dist", "nested", "bad.tgz"), "invalid");
    const report = await verify(0, [...args, "--repository", "TEAM/packages"]);
    expect(report.packages).toHaveLength(2);
    for (const pkg of [name, "core"]) {
      expect(report.packages).toContainEqual(expect.objectContaining({ name: pkg, version, status: "PASS" }));
    }
    expect(await readFile(metadata)).toEqual(original);
  });

  it("blocks publication of a suspended version even with matching sidecar and tag", async () => {
    await pack();
    await writeFile(path.join(root, "policy.json"), JSON.stringify({ schemaVersion: 1, revision: 2,
      githubReleases: { [name]: rule }, suspendedVersions: { [name]: { [version]: { reason: "Hold" } } } }));
    expect((await verify(1)).packages[0].reasonCode).toBe("VERSION_SUSPENDED");
  });

  it("accepts a single archive and an unprefixed tag covered only by keepVersions", async () => {
    await policy({ [name]: { ...rule, versionRange: "2.x", keepVersions: [version] } });
    await pack();
    await writeFile(path.join(root, "dist", "broken.tgz"), "invalid");
    const result = await runReleaseVerify(["verify", "dist/" + filename, "--tag", version, "--policy-file", "policy.json"], root);
    expect(result.exitCode, result.lines.join("\n")).toBe(0);
    expect(result.lines.join("\n")).toContain(name);
  });

  it("rejects absent arguments, invalid tags and malformed repository names as usage errors", async () => {
    await pack();
    await verify(2, args.slice(0, 4));
    await verify(2, ["verify", "dist", "--policy-file", "policy.json"]);
    await verify(2, [...args, "--repository", "team/repo/extra"]);
    await verify(2, [...args, "--unknown"]);
    for (const tag of ["v1.2", "v1.2.3-beta.1", "1.2.3+build", "v01.2.3", "vv1.2.3"]) {
      await verify(2, ["verify", "./dist", "--tag", tag, "--policy-file", "policy.json"]);
    }
  });

  it("reports a missing or empty input directory and invalid policy as input errors", async () => {
    await verify(2, ["verify", "missing", ...args.slice(2)]);
    await verify(2);
    await pack();
    const sidecar = await verify(2, ["verify", "dist/" + filename + ".metadata.json", ...args.slice(2)]);
    expect(sidecar.reasonCode).toBe("RELEASE_INPUT_INVALID");
    await policy({});
    expect((await verify(2)).reasonCode).toBe("POLICY_FILE_INVALID");
    await policy({ [name]: { ...rule, repository: "invalid" } });
    await verify(2);
  });

  it("requires an existing sidecar and does not generate it on the publisher's behalf", async () => {
    const { metadata } = await pack();
    await rm(metadata);
    await verify(1);
    expect(await readdir(path.join(root, "dist"))).toEqual([filename]);
  });

  it("requires exact sidecar capitalization even on a case-insensitive filesystem", async () => {
    const { metadata } = await pack();
    await rename(metadata, metadata.replace(".metadata.json", ".Metadata.json"));
    await verify(1, ["verify", "dist/" + filename, ...args.slice(2)]);
  });

  it("reports a sidecar left behind without an archive", async () => {
    const { archive } = await pack();
    await rm(archive);
    await verify(1);
  });

  it("fails the release if one archive is corrupt while still verifying its valid sibling", async () => {
    await policy({ [name]: rule, core: other });
    await pack();
    const { archive } = await pack("core-1.2.3.tgz", "core");
    await writeFile(archive, "invalid gzip");
    const report = await verify(1);
    expect(report.packages).toContainEqual(expect.objectContaining({ name, status: "PASS" }));
  });

  it("checks both hashes, archive identity and dependencies against the actual tarball", async () => {
    const { metadata } = await pack();
    const original = JSON.parse(await readFile(metadata, "utf8"));
    const { archive, manifest } = original;
    for (const replacement of [
      { archive: { ...archive, sha256: "sha256:" + "0".repeat(64) } },
      { archive: { ...archive, integrity: "sha512-" + Buffer.alloc(64).toString("base64") } },
      { archive: { ...archive, size: archive.size + 1 } },
      { archive: { ...archive, name: "wrong.tgz" } },
      { manifest: { ...manifest, dependencies: { util: "^3.0.0" } } },
      { manifest: { ...manifest, name: "different" } }
    ]) {
      await writeFile(metadata, JSON.stringify({ ...original, ...replacement }));
      await verify(1);
    }
    await writeFile(metadata, "{broken");
    await verify(1);
  });

  it("rejects ambiguous metadata even if the final value matches the archive", async () => {
    const { metadata } = await pack();
    const original = await readFile(metadata, "utf8");
    for (const conflict of [
      original.replace('"sha256":', '"sha256":"wrong","sha256":'),
      original.replace('"util":', '"\\u0075til":"^9","util":')
    ]) {
      await writeFile(metadata, conflict);
      await verify(1);
    }
  });

  it("checks the tag against the manifest even when both versions are eligible", async () => {
    await pack();
    await verify(1, ["verify", "dist", "--tag", "v1.2.4", "--policy-file", "policy.json"]);
  });

  it("rejects unconfigured packages, ineligible versions and unmatched asset names", async () => {
    await pack();
    await policy({ core: rule });
    await verify(1);
    await policy({ [name]: { ...rule, versionRange: "2.x" } });
    await verify(1);
    await policy({ [name]: other });
    await verify(1);
  });

  it("rejects a repository mismatch or a directory spanning two repositories", async () => {
    await pack();
    await verify(1, [...args, "--repository", "other/packages"]);
    await policy({ [name]: rule, core: { ...other, repository: "other/packages" } });
    await pack("core-1.2.3.tgz", "core");
    await verify(1);
  });

  it("uses the entire asset list to detect ambiguous selectors across different packages", async () => {
    await policy({ [name]: { ...rule, assetPattern: "*.tgz" }, core: other });
    await pack();
    await pack("core-1.2.3.tgz", "core");
    await verify(1);
  });

  it("requires the complete set of eligible packages only for a directory", async () => {
    await pack();
    await policy({ [name]: rule, core: other });
    const report = await verify(1);
    expect(report.packages).toContainEqual(expect.objectContaining({ name: "core", status: "FAIL" }));
    await verify(0, ["verify", "dist/" + filename, ...args.slice(2)]);
    await policy({ [name]: rule, core: { ...other, versionRange: "2.x" } });
    await verify(0);
  });

  it("rejects expired policies, repeated flags and oversized sidecars", async () => {
    const { metadata } = await pack();
    await verify(2, [...args, "--tag", version]);
    await writeFile(metadata, " ".repeat(1024 * 1024 + 1));
    await verify(1);
    await writeFile(path.join(root, "policy.json"), JSON.stringify({
      schemaVersion: 1, revision: 1, expiresAt: "2000-01-01T00:00:00Z", githubReleases: { [name]: rule }
    }));
    await verify(2);
  });

  it("rejects a duplicate package under two filenames", async () => {
    await pack();
    await pack("widget-copy.tgz");
    await verify(1);
  });
});

it("explains command and policy input errors without echoing arguments in text", async () => {
  const invalid = await runReleaseVerify(["other", "private-path"], root);
  expect(invalid.exitCode).toBe(2);
  expect(invalid.lines.join("\n")).toContain("INVALID_OPTIONS");
  expect(invalid.lines.join("\n")).not.toContain("private-path");
  await writeFile(path.join(root, "policy.json"), "");
  const result = await runReleaseVerify(args, root);
  expect(result.lines.join("\n")).toContain("POLICY_FILE_INVALID");
});
