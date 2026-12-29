import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { compareSharedPolicy } from "../src/diff-policy";
import { type PolicyDocument, parsePolicy } from "../src/policy-document";
import { runPolicyReview } from "../src/policy-review";
import { maxPolicyBytes } from "../src/policy-source";

let temp: string;
let cwd: string;
let file: string;
const original = JSON.stringify({ schemaVersion: 1, revision: 5, security: {} });
const diff = ["diff", "--base", "origin/main"];
const release = { repository: "example/SECRET", versionRange: "1.x", assetPattern: "SECRET-*.tgz" };
const valid = { schemaVersion: 1, revision: 6, githubReleases: { "@corp/ui": release } };
const validText = JSON.stringify(valid);

beforeAll(async () => {
  temp = await mkdtemp(path.join(await realpath(os.tmpdir()), "miopa-policy-review-"));
  cwd = path.join(temp, "repo");
  file = path.join(cwd, "miopa.policy.json");
  await mkdir(cwd);
  const git = (...args: string[]) => execFileSync("git", args, {
    cwd, windowsHide: true,
    env: {
      ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^git_/i.test(key))),
      GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1", GIT_TERMINAL_PROMPT: "0"
    }
  });
  git("init", "-q", "-b", "main");
  git("config", "user.email", "test@example.invalid");
  git("config", "user.name", "Fixture");
  await writeFile(file, original);
  await writeFile(path.join(cwd, "releases.json"), JSON.stringify({
    schemaVersion: 1, revision: 1, githubReleases: { a: release, b: { ...release, versionRange: "2.x", requireAttestation: true } }
  }));
  await writeFile(path.join(cwd, "invalid"), "\ufeff" + original);
  await writeFile(path.join(cwd, "expired"), JSON.stringify({ ...valid, expiresAt: "2020-01-01T00:00:00Z" }));
  git("add", ".");
  git("commit", "-qm", "baseline");
  git("update-ref", "refs/remotes/origin/main", "HEAD");
  await writeFile(path.join(temp, "package-lock.json"), JSON.stringify({
    lockfileVersion: 3, packages: { "node_modules/a": { version: "1.0.0" } }
  }));
  await symlink(temp, path.join(cwd, "link"), "junction");
}, 30_000);

beforeEach(() => {
  vi.stubEnv("MIOPA_POLICY_CACHE_DIR", "invalid-relative-cache");
  vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("Unexpected network access.")));
});
afterEach(() => {
  expect(fetch).not.toHaveBeenCalled();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});
afterAll(async () => {
  if (temp) await rm(temp, { recursive: true, force: true });
});

async function json(exitCode: number, ...args: string[]) {
  const result = await runPolicyReview([...args, "--json"], cwd);
  expect(result.exitCode, result.lines.join("\n")).toBe(exitCode);
  expect(result.lines).toHaveLength(1);
  expect(result.lines[0]).not.toMatch(/SECRET|https:|sha512-/);
  const report = JSON.parse(result.lines[0]);
  expect(report.exitCode).toBe(exitCode);
  return report;
}

describe("miopa policy validate", () => {
  it("reads a standalone local policy without Git, network or cache", async () => {
    const candidate = path.join(temp, "custom.json");
    await writeFile(candidate, validText);
    vi.stubEnv("PATH", "");
    const plain = await runPolicyReview(["validate", "--file", "custom.json"], temp);
    expect(plain).toEqual({ exitCode: 0, lines: ["Valid shared policy revision 6."] });
    expect(await json(0, "validate", "--file", candidate)).toEqual({ revision: 6, expiresAt: null, exitCode: 0 });
    const expiresAt = "2999-12-31T12:00:00Z";
    await writeFile(file, JSON.stringify({ ...valid, expiresAt }));
    expect((await runPolicyReview(["validate"], cwd)).lines[0]).toContain(expiresAt);
    expect((await json(0, "validate")).expiresAt).toBe(expiresAt);
  });

  it("rejects invalid bytes, duplicate keys, invalid controls and expired documents", async () => {
    for (const data of [
      Buffer.from([0xff]), "\ufeff" + validText, original.padEnd(maxPolicyBytes + 1),
      original.replace('"revision":', '"revision":3,"revi\\u0073ion":'), "{SECRET",
      JSON.stringify({ ...valid, expiresAt: "2021-01-01T00:00:00Z" }),
      JSON.stringify({ ...valid, packageSources: { "@corp/*": "https://SECRET.example.org" } }),
      JSON.stringify({ ...valid, allowlist: { packages: { "secret:SECRET": { generated: [] } } } })
    ]) {
      await writeFile(file, data);
      expect((await json(2, "validate")).error).toBeTruthy();
    }
    expect((await json(2, "validate", "--file", "missing")).error).toMatch(/read/);
    expect((await json(2, "validate", "--file", "link/package-lock.json")).error).toMatch(/read/);
  });

  it("rejects omitted, ambiguous or misplaced options", async () => {
    for (const args of [
      [], ["unsupported"], ["validate", "--base", "HEAD"], ["validate", "--lockfile", "package-lock.json"],
      ["validate", "--unknown=SECRET"], ["validate", "--file", "a", "--file", "b"],
      ["diff"], ["diff", "--base="], [...diff, "--base", "HEAD"], [...diff, "--json"]
    ]) await json(2, ...args);
    expect((await runPolicyReview(["diff"], cwd)).lines[0]).toMatch(/^ERROR miopa policy diff/);
  });
});

describe("miopa policy diff --projects", () => {
  const list = "../lists/projects.json";
  const args = [...diff, "--projects", list];
  const app = { name: "Web app", lockfile: "../package-lock.json" };
  const shared = { name: "Command line", lockfile: "pnpm-lock.yaml" };
  const broken = { name: "Broken", lockfile: "../SECRET-lock.json" };
  const save = (data: unknown) => writeFile(path.resolve(cwd, list), JSON.stringify(data));

  beforeAll(async () => {
    const dir = path.dirname(path.resolve(cwd, list));
    await mkdir(dir);
    await writeFile(path.join(dir, "pnpm-lock.yaml"), "lockfileVersion: '9.0'\npackages:\n  'b@2.0.0': {}\n");
  });

  it("fails an invalid list without exposing its contents or location", async () => {
    await writeFile(file, validText);
    await save({ projects: [{ name: "SECRET", lockfile: "https://example.invalid/SECRET" }] });
    const report = await json(2, ...args);
    expect(report.error).toContain("--projects");
    expect(report.error).not.toContain("projects.json");
    expect(report).not.toHaveProperty("projects");
  }, 30_000);

  it("shows affected locks when only the shared attestation requirement changes, without assuming access", async () => {
    const candidate = (a: boolean, b: boolean) => JSON.stringify({
      schemaVersion: 1, revision: 2, githubReleases: {
        a: { ...release, requireAttestation: a }, b: { ...release, versionRange: "2.x", requireAttestation: b }
      }
    });
    const options = [...args, "--file", "releases.json"];
    await save({ projects: [app, shared] });
    const pathToPolicy = path.join(cwd, "releases.json");
    await writeFile(pathToPolicy, candidate(false, true));
    expect((await json(0, ...options)).summary.affected).toBe(0);
    await writeFile(pathToPolicy, candidate(true, false));
    const report = await json(1, ...options);
    expect(report.projects).toEqual([
      { name: app.name, status: "CHANGED", impact: [
        { name: "a", version: "1.0.0", before: "ALLOW GitHub", after: "REVIEW GitHub attestation" }
      ] },
      { name: shared.name, status: "CHANGED", impact: [
        { name: "b", version: "2.0.0", before: "REVIEW GitHub attestation", after: "ALLOW GitHub" }
      ] }
    ]);
    expect(report.summary).toEqual({ total: 2, affected: 2, newlyBlocked: 0, errors: 0 });
    expect(report.reviews.map((item: { code: string }) => item.code)).toEqual(["GITHUB_RELEASES_CHANGED", "GITHUB_RELEASES_CHANGED"]);
  }, 30_000);

  it("distinguishes suspension, resumption and reason changes without publishing notes", async () => {
    const policy = (reason: string) => ({ schemaVersion: 1 as const, revision: 6, packageSources: { a: "local" },
      suspendedVersions: { a: { "1.0.0": { reason } } } });
    const pause = policy("SECRET");
    await writeFile(file, JSON.stringify(pause));
    await save({ projects: [app, shared] });
    const report = await json(1, ...args);
    expect(report.reviews).toContainEqual(expect.objectContaining({ code: "VERSION_SUSPENDED", subject: "a@1.0.0" }));
    expect(report.projects[0].impact[0].after).toBe("BLOCK suspended");
    expect(report.summary.newlyBlocked).toBe(1);
    expect(compareSharedPolicy(pause, policy("Correction"))[0].code).toBe("SUSPENSION_REASON_CHANGED");
    expect(compareSharedPolicy(pause, { ...pause, suspendedVersions: {} })[0].code).toBe("VERSION_RESUMED");
  });

  it("resolves paths relative to the list, reports newly blocked projects and separates unchanged decisions", async () => {
    await writeFile(file, JSON.stringify({
      schemaVersion: 1, revision: 6, packageSources: { a: "https://registry.npmjs.org/" },
      security: { denylist: { a: "1.x" } }
    }));
    await save({ projects: [app, shared] });
    const report = await json(1, ...args);
    expect(report.projects).toEqual([
      { name: app.name, status: "CHANGED", impact: [
        { name: "a", version: "1.0.0", before: "ALLOW", after: "BLOCK denylist" }
      ] },
      { name: shared.name, status: "UNCHANGED", impact: [] }
    ]);
    expect(report.summary).toEqual({ total: 2, affected: 1, newlyBlocked: 1, errors: 0 });
    expect(report.reviews).toHaveLength(1);
    expect(report.projects[0].impact).toEqual((await json(1, ...diff, "--lockfile", "../package-lock.json")).impact);
    const text = (await runPolicyReview(args, cwd)).lines.join("\n");
    expect(text).toContain("CHANGED Web app\n  IMPACT a@1.0.0 ALLOW -> BLOCK denylist");
    expect(text).toContain("UNCHANGED Command line");
    expect(text).toContain("Projects affected: 1/2 (newly blocked: 1, errors: 0)");
    expect(text).not.toContain("package-lock.json");
  }, 30_000);

  it("returns 2 for unreadable or unsupported lockfiles without skipping subsequent projects", async () => {
    await writeFile(file, JSON.stringify({ schemaVersion: 1, revision: 6, githubReleases: { b: { ...release, versionRange: "2.x" } } }));
    await save({ projects: [broken, shared, app] });
    const report = await json(2, ...args);
    expect(report.projects).toMatchObject([
      { name: broken.name, status: "ERROR", error: expect.any(String) },
      { name: shared.name, status: "CHANGED", impact: [{ name: "b", after: "ALLOW GitHub" }] },
      { name: app.name, status: "UNCHANGED" }
    ]);
    expect(report.summary).toEqual({ total: 3, affected: 1, newlyBlocked: 0, errors: 1 });
    await writeFile(path.resolve(temp, "SECRET-lock.json"), "bad SECRET data");
    const plain = await runPolicyReview(args, cwd);
    expect(plain.exitCode).toBe(2);
    expect(plain.lines.join("\n")).toMatch(/ERROR Broken .*\nCHANGED Command line/);
    expect(plain.lines.join("\n")).not.toContain("SECRET");
  }, 30_000);

  it("distinguishes a clean run from policy-only changes", async () => {
    await save({ projects: [shared] });
    await writeFile(file, original);
    expect((await json(0, ...args)).summary).toEqual({ total: 1, affected: 0, newlyBlocked: 0, errors: 0 });
    await writeFile(file, validText);
    expect((await json(1, ...args)).summary.affected).toBe(0);
    await writeFile(file, original + " ");
    expect((await json(2, ...args)).error).toMatch(/Increase revision/);
  }, 30_000);

  it("rejects conflicting flags before reading the list", async () => {
    for (const invalid of [
      ["validate", "--projects", list], [...args, "--lockfile", "package-lock.json"],
      [...args, "--projects", list], [...diff, "--projects="]
    ]) expect((await json(2, ...invalid)).error).toMatch(/miopa policy/);
  });
});

describe("miopa policy diff", () => {
  it("compares raw working bytes with local Git, requiring a higher revision for any change", async () => {
    const index = path.join(cwd, ".git/index");
    const before = await readFile(index);
    await writeFile(file, original);
    expect(await json(0, ...diff)).toMatchObject({ revision: 5, baseRevision: 5, reviews: [], impact: [] });
    for (const text of [original + "\r\n", original.replace("5", "4")]) {
      await writeFile(file, text);
      expect((await json(2, ...diff)).error).toMatch(/Increase revision/);
    }
    await writeFile(file, validText);
    expect((await json(1, ...diff)).reviews).toMatchObject([{ code: "GITHUB_RELEASES_CHANGED", subject: "@corp/ui" }]);
    expect(await readFile(index)).toEqual(before);
  }, 30_000);

  it("distinguishes a new file from an invalid base, unsafe path or Git failure", async () => {
    await writeFile(path.join(cwd, "added"), validText);
    await writeFile(path.join(cwd, "invalid"), validText);
    expect(await json(1, ...diff, "--file", "added")).toMatchObject({ baseRevision: null, reviews: [{ code: "POLICY_ADDED" }] });
    expect((await json(2, ...diff, "--file", "invalid")).error).toMatch(/base commit/);
    for (const target of ["missing", "../package-lock.json", "link/package-lock.json"]) {
      expect((await json(2, ...diff, "--file", target)).error).toMatch(/read/);
    }
    expect((await json(2, "diff", "--base=--SECRET")).error).toMatch(/Git commit/);
  }, 30_000);

  it("allows renewing an expired base but rejects an expired proposal", async () => {
    const args = [...diff, "--file", "expired"];
    expect((await json(2, ...args)).error).toMatch(/expired/);
    await writeFile(path.join(cwd, "expired"), JSON.stringify({ ...valid, revision: 7 }));
    expect((await json(1, ...args)).reviews).toMatchObject([{ code: "EXPIRY_EXTENDED" }]);
  }, 30_000);

  it("reports impact for an explicit lockfile even outside the policy checkout", async () => {
    const args = [...diff, "--lockfile", "../package-lock.json"];
    await writeFile(file, JSON.stringify({ schemaVersion: 1, revision: 6, allowlist: { packages: {} } }));
    expect((await json(1, ...args)).impact).toEqual([{ name: "a", version: "1.0.0", before: "ALLOW", after: "BLOCK allowlist" }]);
    const lines = (await runPolicyReview(args, cwd)).lines;
    expect(lines[1]).toMatch(/^REVIEW ALLOWLIST_ENABLED/);
    expect(lines[2]).toBe("IMPACT a@1.0.0 ALLOW -> BLOCK allowlist");
    expect(lines[3]).toBe("REVIEW=1 IMPACT=1");
    // A newly blocked package is not a relaxation. Its impact still needs review.
    await writeFile(file, JSON.stringify({ schemaVersion: 1, revision: 6, security: { denylist: { a: "*" } } }));
    expect(await json(1, ...args)).toMatchObject({ reviews: [], impact: [{ after: "REVIEW public denylist" }] });
    expect((await json(2, ...diff, "--lockfile", "missing-SECRET")).error).toMatch(/lockfile/);
  }, 30_000);
});

describe("shared control changes", () => {
  function doc(options: Partial<PolicyDocument>) {
    return parsePolicy(JSON.stringify({ schemaVersion: 1, revision: 1, security: {}, ...options }));
  }

  it("detects route changes and removals, including relaxed security, without printing private URLs", async () => {
    const previous = await doc({
      packageSources: { "@corp/*": "local", tool: "https://SECRET.example.org" },
      githubReleases: { "@corp/a": release, "@corp/b": release },
      security: { denylist: { bad: "*" }, malware: { enabled: true }, releaseAge: { minimumDays: 5 } }
    });
    const next = await doc({
      packageSources: { "@corp/*": "local" },
      githubReleases: { "@corp/a": { ...release, repository: "corp/other" } },
      security: { denylist: { bad: "1.x" }, malware: { enabled: true, action: "warn" },
        releaseAge: { minimumDays: 5, exclude: ["a@1.0.0"] } }
    });
    const reviews = compareSharedPolicy(previous, next);
    expect(reviews.map(r => r.code + " " + r.subject)).toEqual([
      "DENYLIST_WEAKENED bad", "GITHUB_RELEASES_CHANGED @corp/a", "GITHUB_RELEASES_CHANGED @corp/b",
      "OSV_WEAKENED security.malware", "PACKAGE_SOURCE_CHANGED tool", "RELEASE_AGE_WEAKENED security.releaseAge"
    ]);
    expect(JSON.stringify(reviews)).not.toMatch(/SECRET|https/);
    expect(compareSharedPolicy(next, next)).toEqual([]);
  });

  it("preserves prerelease alternatives alongside a stable wildcard when comparing ranges", async () => {
    const ranges = (...values: string[]) => doc({ allowlist: { packages: { x: {
      generated: [], manual: values.map(value => ({ kind: "range" as const, value }))
    } } } });
    const combined = await ranges("*", "1.0.0-beta");
    expect(compareSharedPolicy(combined, combined)).toEqual([]);
    expect(compareSharedPolicy(await ranges("1.0.0-beta", "*"), combined)).toEqual([]);
    expect(compareSharedPolicy(await ranges("*"), combined).map(x => x.code)).toEqual(["ALLOWLIST_EXPANDED"]);
    expect(compareSharedPolicy(combined, await ranges("*")).map(x => x.code)).toEqual(["ALLOWLIST_RESTRICTED"]);
  });

  it("reports a newly required hash for an already allowed version without a lockfile", async () => {
    const pin = { kind: "pin" as const, value: "1.0.0" };
    const integrity = "sha512-" + Buffer.alloc(64, 1).toString("base64");
    const before = await doc({ allowlist: { packages: { a: { generated: [pin] } } } });
    const after = await doc({ allowlist: { packages: { a: { generated: [{ ...pin, integrity }] } } } });
    expect(compareSharedPolicy(before, after)).toMatchObject([{ code: "ALLOWLIST_INTEGRITY", subject: "a@1.0.0" }]);
    expect(compareSharedPolicy(after, after)).toEqual([]);
  });

  it("compares digest changes and removal, including revoked versions and removal of the entire allowlist", async () => {
    const pin = (n: number) => ({ kind: "pin" as const, value: "1.0.0", integrity: "sha512-" + Buffer.alloc(64, n).toString("base64") });
    const old = await doc({ allowlist: { packages: {
      a: { generated: [pin(1)] }, b: { generated: [pin(2)] }, c: { generated: [pin(3)] }
    } } });
    const next = await doc({ allowlist: { packages: {
      a: { generated: [pin(4)] }, b: { generated: [], manual: [{ kind: "pass" }] }
    } } });
    expect(compareSharedPolicy(old, next).map(r => r.code + " " + r.subject)).toEqual([
      "ALLOWLIST_EXPANDED b", "ALLOWLIST_INTEGRITY a@1.0.0", "ALLOWLIST_INTEGRITY b@1.0.0",
      "ALLOWLIST_INTEGRITY c@1.0.0", "ALLOWLIST_RESTRICTED c"
    ]);
    expect(compareSharedPolicy(old, await doc({})).map(r => r.code)).toEqual([
      "ALLOWLIST_INTEGRITY", "ALLOWLIST_INTEGRITY", "ALLOWLIST_INTEGRITY", "ALLOWLIST_REMOVED"
    ]);
    expect(compareSharedPolicy(old, old)).toEqual([]);
  });
});
