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
    for (const baseline of ["0.15.0", "0.16.0", "0.17.0", "0.18.0", version]) {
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

it.each(["0.18.0", "0.19.0", "0.20.0"])("distinguishes the %s development build from stable releases", async base => {
  const development = base + "-dev.1234";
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
    const { commandRequirement } = await import("../src/command-compatibility.js");
    const requirements = [commandRequirement("release verify --published", 1)];
    expect(compatibilityReport(development, requirements, true).exitCode).toBe(0);
    expect(compatibilityReport("0.18.0", requirements, true).exitCode).toBe(1);
    expect(compatibilityReport("0.19.0", requirements, true).exitCode).toBe(0);
    expect(compatibilityReport("0.20.0", requirements, true).exitCode).toBe(0);
    expect(compatibilityReport(base + "-dev.1235", requirements, true).exitCode).toBe(2);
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

describe("doctor --upgrade --require-command", () => {
  async function diagnose(baseline: string, ...commands: string[]) {
    const result = await runDoctor(["--upgrade", "--from", baseline, "--json",
      ...commands.flatMap(command => ["--require-command", command])], root);
    expect(result.lines.join()).not.toContain("SECRET");
    return JSON.parse(result.lines[0]);
  }

  it("reports individual requirements alongside config, policy and project checks without executing input", async () => {
    await save("package-lock.json", npm);
    await save("policy.json", policy({ requireAttestation: true }));
    const args = ["--upgrade", "--from", "0.17.0", "--project", ".", "--policy-file", "policy.json",
      "--require-command", "miopa check --offline", "--require-command", "check --offline --require-local"];
    const result = await runDoctor([...args, "--json"], root);
    expect(JSON.parse(result.lines[0])).toMatchObject({
      status: "INCOMPATIBLE", exitCode: 1, requiredVersion: "0.18.0", checks: [
        { source: "config", status: "COMPATIBLE" }, { source: "policy", status: "COMPATIBLE" },
        { source: "lockfile", status: "COMPATIBLE" }, { source: "command", index: 1, status: "COMPATIBLE" },
        { source: "command", index: 2, command: "check --offline --require-local", status: "INCOMPATIBLE",
          features: [{ code: "CLI_COMMAND" }, { code: "CLI_OPTION", path: "check --require-local", requiredVersion: "0.18.0" }] }
      ]
    });
    expect((await runDoctor(args, root)).lines.join("\n")).toContain("check --require-local requires 0.18.0");
    expect(await diagnose("0.18.0", "check --offline --require-local")).toMatchObject({ exitCode: 0, status: "COMPATIBLE" });
  });

  it.each([
    ["0.15.0", "0.16.0", "check --preview-verification --check-github"],
    ["0.15.0", "0.16.0", "doctor --check-github --preview-verification --json"],
    ["0.15.0", "0.16.0", "policy verify --repository --public-key"],
    ["0.16.0", "0.17.0", "doctor --upgrade --from --json"],
    ["0.16.0", "0.17.0", "miopa --version"],
    ["0.16.0", "0.17.0", "cache prepare --projects --plan"],
    ["0.16.0", "0.17.0", "policy validate --min-client"],
    ["0.16.0", "0.17.0", "check --stats"],
    ["0.17.0", "0.18.0", "run --allow-cached-github"],
    ["0.17.0", "0.18.0", "cache prepare --projects --apply --until"]
  ])("distinguishes %s from %s for %s", async (older, minimum, requirement) => {
    expect(await diagnose(older, requirement)).toMatchObject({ exitCode: 1, requiredVersion: minimum });
    expect(await diagnose(minimum, requirement)).toMatchObject({ exitCode: 0, requiredVersion: minimum });
  });

  it.each([
    ["0.18.0", 1, "INCOMPATIBLE"], ["0.19.0", 0, "COMPATIBLE"], ["0.19.1", 2, "UNCONFIRMED"],
    ["0.20.0", 0, "COMPATIBLE"], ["0.20.1", 2, "UNCONFIRMED"]
  ] as const)("checks both 0.19.0 options against %s", async (baseline, exitCode, status) => {
    const result = await diagnose(baseline, "release verify --published --repository", "doctor --upgrade --require-command");
    expect(result).toMatchObject({ exitCode, status, requiredVersion: "0.19.0", checks: [
      {}, { status }, { status }
    ] });
  });

  it("accepts reviewed combinations back to the first known baseline", async () => {
    const commands = ["doctor --plan --json", "doctor --setup --require-running --check-npm", "run --project",
      "generate-allowlist --plan --projects --json", "cache verify", "cache repair --apply", "cache list --json",
      "cache prune --projects --keep-latest", "generate-metadata", "release verify --check-dependencies --projects",
      "release impact --projects", "check --lockfile --policy-file --check-npm", "policy diff --base --lockfile",
      "status --json", "diff --base --project"];
    expect(await diagnose("0.15.0", ...commands)).toMatchObject({ exitCode: 0, requiredVersion: "0.15.0" });
  });

  it.each(["check --require-local", "check --offline --check-github", "check --offline --offline",
    "check --offline --preview-verification", "check --projects --manager", "check --check-npm",
    "check --verify-archives --policy-file", "check --fresh-github --offline", "check --preview-verification --registry",
    "check --manager npm", "check --lockfile=SECRET", "check --config SECRET", "check --stats\nSECRET",
    "doctor --check-github --json", "doctor --preview-verification", "doctor --setup --plan",
    "doctor --upgrade --projects --project", "doctor --check-npm", "cache prepare --apply --plan",
    "release verify --published --check-dependencies", "release verify --published --projects",
    "generate-allowlist --projects", "generate-allowlist --plan --projects --logs", "policy diff --lockfile --projects", "cache unknown", "check --future",
    "miopa", "toString", "check --__proto__", "check ; echo SECRET", "check && touch SECRET",
    "run -- npm ci", "run $(touch SECRET)", "check --stats | echo SECRET"])("leaves %s unconfirmed", async input => {
    expect(await diagnose("0.15.0", "check --stats", input)).toMatchObject({
      exitCode: 2, status: "UNCONFIRMED", checks: [{}, { status: "INCOMPATIBLE" },
        { source: "command", index: 2, status: "UNCONFIRMED", features: [], error: expect.any(String) }]
    });
    expect(await readdir(root)).toEqual([]);
  });

  it("does not infer support for untested versions or relax validation for other options", async () => {
    const untested = await diagnose("0.18.1", "check --offline");
    expect(untested).toMatchObject({ status: "UNCONFIRMED", exitCode: 2 });
    expect(untested.actions.join()).not.toContain("Update Miopa");
    const repeated = await diagnose("0.18.0", "miopa   check --offline", "check --offline");
    expect(repeated.checks.slice(1)).toMatchObject([
      { command: "check --offline", index: 1 }, { command: "check --offline", index: 2 }
    ]);
    expect((await doctor("--require-command", " ")).exitCode).toBe(2);
    expect((await doctor("--require-command", "check", "--from", "0.18.0")).exitCode).toBe(2);
    expect((await doctor("--require-command", "check", "--config", "SECRET", "--config", "x")).exitCode).toBe(2);
  });
});
