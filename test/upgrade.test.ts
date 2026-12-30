import { generateKeyPairSync } from "node:crypto";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { version } from "../package.json";
import { resolveInspectionBase } from "../src/config";
import { runDoctor } from "../src/doctor";
import { runPolicyReview } from "../src/policy-review";
import { policyFile, updatePolicy, workstationNames } from "../src/policy-store";

const mapping = { repository: "team/SECRET", assetPattern: "lib-*.tgz", versionRange: "1.x" };
const sharedPolicy = { repository: "team/policy" };
const policy = (fields: object) => ({ schemaVersion: 1, revision: 2, githubReleases: { "@org/lib": { ...mapping, ...fields } } });
const npm = { lockfileVersion: 3, packages: { "node_modules/lib": { version: "1.0.0" } } };
const boot = "lockfileVersion: 9\nimporters:\n  .:\n    configDependencies: {lib: 1.0.0}\npackages: {lib@1.0.0: {}}\n";
const project = "lockfileVersion: '9.0'\nimporters: {.: {}}\n";
const joined = boot + "---\n" + project;
const validate = ["validate", "--min-client"];
const upgrade = ["--upgrade", "--from", "0.15.0"];
const fetcher = vi.fn<typeof fetch>();
let root: string;
const save = (name: string, data: object | string) =>
  writeFile(path.join(root, name), typeof data === "string" ? data : JSON.stringify(data));

async function doctor(...args: string[]) {
  const report = await runDoctor([...upgrade, ...args, "--json"], root);
  expect(report.lines[0]).not.toContain("SECRET");
  const data = JSON.parse(report.lines[0]);
  expect(data.exitCode).toBe(report.exitCode);
  return data;
}

beforeEach(async () => {
  root = await mkdtemp(path.join(os.tmpdir(), "miopa-upgrade-"));
  for (const key of Object.keys(process.env)) if (key.startsWith("MIOPA_")) vi.stubEnv(key, undefined);
  vi.stubEnv("MIOPA_POLICY_CACHE_DIR", path.join(root, "cache"));
  vi.stubEnv("GH_TOKEN", "SECRET");
  vi.stubGlobal("fetch", fetcher.mockReset().mockRejectedValue(new Error("Unexpected network call")));
});
afterEach(async () => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  await rm(root, { recursive: true, force: true });
  expect(fetcher).not.toHaveBeenCalled();
});

describe("policy validate --min-client", () => {
  it.each([undefined, false, true])("handles requireAttestation=%s by presence", async value => {
    await save("miopa.policy.json", policy({ requireAttestation: value }));
    const ordinary = await runPolicyReview(["validate", "--json"], root);
    expect(JSON.parse(ordinary.lines[0])).toEqual({ revision: 2, expiresAt: null, exitCode: 0 });
    for (const baseline of ["0.15.0", "0.16.0", "0.17.0", version]) {
      const result = await runPolicyReview([...validate, baseline, "--json"], root);
      const incompatible = value !== undefined && baseline === "0.15.0";
      expect(result.exitCode).toBe(incompatible ? 1 : 0);
      expect(JSON.parse(result.lines[0])).toMatchObject({
        clientVersion: version, baseline, revision: 2, expiresAt: null,
        status: incompatible ? "INCOMPATIBLE" : "COMPATIBLE",
        requiredVersion: value === undefined ? null : "0.16.0",
        checks: [{ source: "policy", features: value === undefined ? [] : [
          { code: "RELEASE_ATTESTATION", path: "githubReleases.@org/lib.requireAttestation", requiredVersion: "0.16.0" }
        ] }]
      });
    }
  });

  it("preserves schema, expiration and command option checks", async () => {
    for (const invalid of [policy({ requireAttestation: "SECRET" }), { ...policy({}), expiresAt: "2000-01-01T00:00:00Z" }]) {
      await save("miopa.policy.json", invalid);
      const report = await runPolicyReview([...validate, "0.16.0", "--json"], root);
      expect(report.exitCode).toBe(2);
      expect(report.lines.join()).not.toContain("SECRET");
    }
    await save("miopa.policy.json", policy({}));
    for (const args of [["diff", "--base", "HEAD", "--min-client", "0.15.0"], [...validate, "0.16.x"],
      [...validate, "0.15.0", "--min-client", "0.16.0"]]) expect((await runPolicyReview(args, root)).exitCode).toBe(2);
  });

  it.each(["0.14.0", "0.15.1", "0.16.0-rc.1", "0.17.1", "0.17.0-rc.1", "99.0.0"])("does not infer compatibility with %s", async baseline => {
    await save("candidate.json", policy({ requireAttestation: false }));
    const result = await runPolicyReview([...validate, baseline, "--file", "candidate.json", "--json"], root);
    expect(JSON.parse(result.lines[0])).toMatchObject({ status: "UNCONFIRMED", requiredVersion: "0.16.0", exitCode: 2 });
  });
});

it("recognizes its own develop build even before the release version bump", async () => {
  const development = "0.16.0-dev.1234";
  vi.resetModules();
  vi.doMock("../package.json", () => ({ version: development }));
  try {
    const { compatibilityReport, feature } = await import("../src/compatibility.js");
    const report = compatibilityReport(development, [{
      source: "lockfile", features: [feature("PNPM_DOCUMENTS", "boot + project")]
    }], true);
    expect(JSON.parse(report.lines[0])).toMatchObject({
      clientVersion: development, status: "COMPATIBLE", requiredVersion: "0.16.0", actions: [], exitCode: 0
    });
  } finally {
    vi.doUnmock("../package.json");
    vi.resetModules();
  }
});

describe("doctor --upgrade", () => {
  it("locates trust settings and checks a local candidate independently of the policy cache", async () => {
    const key = generateKeyPairSync("ed25519").publicKey.export({ type: "spki", format: "der" }).toString("base64");
    await mkdir(path.join(root, "server"));
    await save("server/custom.json", {
      githubReleases: { pkg: { ...mapping, requireAttestation: false } },
      sharedPolicy: { ...sharedPolicy, trustedKeys: [key], requireSignature: true, requireAttestation: false }
    });
    await save("candidate.json", policy({ requireAttestation: true }));
    const args = ["--server-dir", "server", "--config", "custom.json", "--policy-file", "candidate.json"];
    const result = await doctor(...args);
    expect(result.status).toBe("INCOMPATIBLE");
    expect(result.checks[0].features.map((f: { path: string }) => f.path)).toEqual([
      "sharedPolicy.requireSignature", "sharedPolicy.trustedKeys", "sharedPolicy.requireAttestation", "githubReleases.pkg.requireAttestation"
    ]);
    expect(result.checks[1]).toMatchObject({ source: "policy", status: "INCOMPATIBLE", revision: 2 });
    expect(JSON.stringify(result)).not.toContain(key);
    const text = (await runDoctor([...upgrade, ...args], root)).lines.join("\n");
    expect(text).toMatch(/INCOMPATIBLE.*config[\s\S]*sharedPolicy\.trustedKeys requires 0\.16\.0[\s\S]*1\. Update.*CI[\s\S]*2\. Recheck/);
    expect(text).not.toContain("SECRET");
    expect((await runDoctor(["--upgrade", "--from", "0.16.0", ...args], root)).exitCode).toBe(0);
    expect(await readdir(root)).toEqual(expect.arrayContaining(["candidate.json", "server"]));
    expect(await readdir(root)).toHaveLength(2);
  });

  it("keeps 0.17.0 as an exact upgrade baseline after the version bump", async () => {
    await save("miopa.config.json", { sharedPolicy: { ...sharedPolicy, requireAttestation: false } });
    await save("candidate.json", policy({ requireAttestation: true }));
    await save("pnpm-lock.yaml", joined + "settings: {integrityTarget: tar}\n");
    const report = await runDoctor(["--upgrade", "--from", "0.17.0", "--policy-file", "candidate.json",
      "--lockfile", "pnpm-lock.yaml", "--json"], root);
    expect(JSON.parse(report.lines[0])).toMatchObject({
      baseline: "0.17.0", clientVersion: version, status: "COMPATIBLE", requiredVersion: "0.16.0", exitCode: 0,
      checks: [
        { source: "config", features: [{ code: "SHARED_TRUST" }] },
        { source: "policy", features: [{ code: "RELEASE_ATTESTATION" }] },
        { source: "lockfile", features: [{ code: "PNPM_DOCUMENTS" }, { code: "PNPM_TAR" }] }
      ]
    });
    expect(report.exitCode).toBe(0);
  });

  it("requires an existing server directory even when the configuration is optional", async () => {
    await save("file", "{}");
    for (const dir of ["SECRET", "file"]) {
      expect(await doctor("--server-dir", dir)).toMatchObject({
        status: "UNCONFIRMED", exitCode: 2, checks: [{ source: "config", status: "UNCONFIRMED" }]
      });
    }
    await mkdir(path.join(root, "empty"));
    expect((await doctor("--server-dir", "empty")).status).toBe("COMPATIBLE");
  });

  it.each(["workstation", "shared"])("honors %s reservations without activating the candidate", async owner => {
    const name = "@org/lib";
    await save("miopa.config.json", { sharedPolicy });
    const options = await resolveInspectionBase(root, {});
    if (owner === "workstation") {
      await workstationNames({ ...options, packageSources: { [name]: "local" } }, true);
    } else {
      fetcher.mockResolvedValueOnce(Response.json(policy({})));
      await updatePolicy(options);
      fetcher.mockClear();
    }
    const candidate = { schemaVersion: 1, revision: 3, packageSources: { [name]: "https://test.invalid/" } };
    const args = ["--policy-file", "candidate.json"];
    await save("candidate.json", candidate);
    expect(await doctor(...args)).toMatchObject({ exitCode: 2,
      checks: [{ status: "COMPATIBLE" }, { source: "policy", status: "UNCONFIRMED" }] });
    if (owner === "shared") await save("candidate.json", { ...candidate, unreserve: [name] });
    else await save("miopa.config.json", { sharedPolicy, unreserve: [name] });
    expect((await doctor(...args)).exitCode).toBe(0);
    await save("miopa.config.json", { sharedPolicy });
    await save("candidate.json", candidate);
    expect((await doctor(...args)).exitCode).toBe(2);
  });

  it("uses only the current validated cache unless a candidate was requested", async () => {
    await save("miopa.config.json", { sharedPolicy });
    expect(await doctor()).toMatchObject({ exitCode: 2, checks: [{ status: "COMPATIBLE" },
      { source: "cachedPolicy", status: "UNCONFIRMED" }] });
    expect(await readdir(root)).toEqual(["miopa.config.json"]);
    const options = await resolveInspectionBase(root, {});
    fetcher.mockResolvedValueOnce(Response.json(policy({ requireAttestation: false })));
    await updatePolicy(options);
    fetcher.mockClear();
    const file = policyFile(options);
    const bytes = await readFile(file);
    expect(await doctor()).toMatchObject({ exitCode: 1, checks: [{}, { source: "cachedPolicy", revision: 2 }] });
    await save("miopa.config.json", { sharedPolicy: { ...sharedPolicy, requireSignature: true,
      trustedKeys: [generateKeyPairSync("ed25519").publicKey.export({ type: "spki", format: "der" }).toString("base64")] } });
    expect(await doctor()).toMatchObject({ exitCode: 2, checks: [{ status: "INCOMPATIBLE" }, { status: "UNCONFIRMED" }] });
    expect(await readFile(file)).toEqual(bytes);
  });

  it("keeps per-project results and rejects broken inventories without echoing input", async () => {
    await mkdir(path.join(root, "locks"));
    await save("locks/projects.json", { projects: [
      { name: "api", lockfile: "api.json" }, { name: "missing", lockfile: "SECRET.json" },
      { name: "cli", lockfile: "cli.yml" }, { name: "web", lockfile: "../pnpm-lock.yaml" }
    ] });
    await save("locks/api.json", npm);
    await save("locks/cli.yml", joined + "SECRET: [");
    await save("pnpm-lock.yaml", joined);
    expect(await doctor("--projects", "locks/projects.json")).toMatchObject({
      status: "UNCONFIRMED", exitCode: 2, requiredVersion: "0.16.0",
      checks: [{ source: "config" }, { project: "api", status: "COMPATIBLE" },
        { project: "missing", status: "UNCONFIRMED" }, { project: "cli", status: "UNCONFIRMED" },
        { project: "web", status: "INCOMPATIBLE", features: [{ code: "PNPM_DOCUMENTS" }] }]
    });
    expect(await doctor("--project", ".")).toMatchObject({ exitCode: 1 });
    await save("package-lock.json", npm);
    expect(await doctor("--project", ".")).toMatchObject({ exitCode: 2 });
    expect(await doctor("--lockfile", "package-lock.json")).toMatchObject({ exitCode: 0, actions: [] });
    expect((await runDoctor(["--upgrade", "--from", "0.16.0", "--lockfile", "pnpm-lock.yaml"], root)).exitCode).toBe(0);
  });

  it("identifies tar hashes including revision zero and leaves resource hashes alone", async () => {
    await save(".yaml", project);
    expect((await doctor("--lockfile", ".yaml")).exitCode).toBe(2);
    await save("pnpm-lock.yaml", project + "settings: {integrityTarget: resource}\n");
    expect((await doctor("--lockfile", "pnpm-lock.yaml")).exitCode).toBe(0);
    await save("pnpm-lock.yaml", project + "settings: {integrityTarget: tar}\npackages: {lib@1.0.0: {resolution: {revision: 0}}}\n");
    expect(await doctor("--project", ".")).toMatchObject({ exitCode: 1, checks: [{}, { features: [
      { code: "PNPM_TAR", path: "settings.integrityTarget" }, { code: "PNPM_TAR", path: "packages.*.resolution.revision" }
    ] }] });
  });

  it("separates a missing candidate from a readable one with a broken server configuration", async () => {
    const args = ["--policy-file", "candidate.json"];
    expect(await doctor(...args)).toMatchObject({
      status: "UNCONFIRMED", exitCode: 2, checks: [{ status: "COMPATIBLE" }, { source: "policy", status: "UNCONFIRMED" }]
    });
    await save("miopa.config.json", { mode: "SECRET" });
    await save("candidate.json", policy({ requireAttestation: false }));
    expect(await doctor(...args)).toMatchObject({
      status: "UNCONFIRMED", exitCode: 2, checks: [{ status: "UNCONFIRMED" }, { source: "policy", status: "INCOMPATIBLE" }]
    });
  });

  it("never treats unreadable inputs, conflicts or mixed modes as compatible", async () => {
    for (const args of [[], ["--from", "1.x"], ["--from", "0.16.0", "--setup"], ["--from", "0.16.0", "--plan"],
      ["--from", "0.15.0", "--project", ".", "--lockfile", "x"], ["--from", "0.16.0", "--projects", "SECRET"]]) {
      const report = await runDoctor(["--upgrade", ...args, "--json"], root);
      expect(report.exitCode).toBe(2);
      expect(report.lines.join()).not.toContain("SECRET");
    }
    expect((await doctor("--project", ".")).exitCode).toBe(2);
    await save("miopa.config.json", { githubReleases: { lib: { ...mapping, requireAttestation: "SECRET" } } });
    expect((await doctor()).exitCode).toBe(2);
    await save("miopa.config.json", { githubReleases: { lib: mapping }, packageSources: { lib: "https://test.invalid/" } });
    expect((await doctor()).exitCode).toBe(2);
    await save("miopa.config.json", { githubReleases: { "@org/lib": mapping } });
    await save("candidate.json", policy({}));
    expect((await doctor("--policy-file", "candidate.json")).exitCode).toBe(2);
    await save("candidate.json", { ...policy({}), expiresAt: "2000-01-01T00:00:00Z" });
    expect((await doctor("--policy-file", "candidate.json")).exitCode).toBe(2);
  });
});

it.each([{ args: [] }, { args: ["--json"] }])("handles --version with $args", async ({ args: rest }) => {
  const argv = process.argv;
  const status = process.exitCode;
  const log = vi.spyOn(console, "log").mockImplementation(() => {});
  const error = vi.spyOn(console, "error").mockImplementation(() => {});
  try {
    vi.resetModules();
    process.argv = [process.execPath, "miopa", "--version", ...rest];
    process.exitCode = 0;
    await import("../src/cli.js");
    await vi.dynamicImportSettled();
    if (rest.length) {
      expect(log).not.toHaveBeenCalled();
      expect(error).toHaveBeenCalledExactlyOnceWith("Usage: miopa --version");
      expect(process.exitCode).toBe(2);
    } else {
      expect(log).toHaveBeenCalledExactlyOnceWith(version);
      expect(process.exitCode).toBe(0);
    }
  } finally {
    process.argv = argv;
    process.exitCode = status;
    log.mockRestore();
    error.mockRestore();
  }
});
