import { createHash } from "node:crypto";
import { mkdtemp, mkdir, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { parsePolicy } from "../src/policy-document";
import { policyImpact } from "../src/policy-impact";

const version = "1.0.0";
const publicRegistry = "https://registry.npmjs.org/";
const policy = (data: object) => parsePolicy(JSON.stringify({ schemaVersion: 1, revision: 1, ...data }));
const empty = () => policy({ security: {} });
const restricted = () => policy({ allowlist: { packages: {} } });
const sri = (value: string) => "sha512-" + createHash("sha512").update(value).digest("base64");
const pinned = () => policy({ allowlist: { packages: { lib: {
  generated: [{ kind: "pin", value: version, integrity: sri("approved") }], manual: [{ kind: "pass" }]
} } } });

describe("shared policy lockfile impact", () => {
  let root: string;
  let file: string;
  const lock = (packages: object) => writeFile(file, JSON.stringify({ lockfileVersion: 3, packages }));
  const fetcher = vi.fn<typeof fetch>();
  beforeEach(async () => {
    root = await mkdtemp(path.join(os.tmpdir(), "miopa-policy-impact-"));
    file = path.join(root, "package-lock.json");
    vi.stubGlobal("fetch", fetcher.mockReset().mockRejectedValue(new Error("Unexpected network access")));
  });
  afterEach(async () => {
    vi.unstubAllGlobals();
    await rm(root, { recursive: true, force: true });
    expect(fetcher).not.toHaveBeenCalled();
  });

  it("projects shared allowlist additions and removals for distinct registry versions only", async () => {
    await lock({
      "node_modules/z": { version },
      "node_modules/z/node_modules/a": { version },
      "node_modules/a": { version },
      "node_modules/alias": { name: "a", version: "2.0.0", resolved: "https://SECRET:credential@example.org/path" },
      "node_modules/link": { link: true, resolved: "packages/link" },
      "node_modules/bundle": { inBundle: true, version },
      "node_modules/git": { version: "git+ssh://SECRET@host/lib" },
      "node_modules/file": { version, resolved: "file:../lib" }
    });
    const changed = [
      { name: "a", version, before: "ALLOW", after: "BLOCK allowlist" },
      { name: "a", version: "2.0.0", before: "ALLOW", after: "BLOCK allowlist" },
      { name: "z", version, before: "ALLOW", after: "BLOCK allowlist" }
    ];
    expect(await policyImpact(file, undefined, await restricted())).toEqual(changed);
    expect(await policyImpact(file, await restricted(), await empty())).toEqual(
      changed.map(row => ({ ...row, before: row.after, after: row.before })));
    expect(await policyImpact(file, await restricted(), await restricted())).toEqual([]);
  });

  it("compares every digest for one version, including behind a pass, and keeps distinct outcomes", async () => {
    await lock({
      "node_modules/lib": { version, integrity: sri("approved") },
      "node_modules/a/node_modules/lib": { version, integrity: sri("other") },
      "node_modules/b/node_modules/lib": { version, integrity: sri("other") + " " + sri("approved") },
      "node_modules/c/node_modules/lib": { version, integrity: "sha1-old" },
      "node_modules/d/node_modules/lib": { version },
      "node_modules/e/node_modules/lib": { version: "2.0.0" }
    });
    const rows = await policyImpact(file, await empty(), await pinned());
    expect(rows).toEqual(["ALLOW pinned", "BLOCK integrity", "REVIEW integrity"].map(after =>
      ({ name: "lib", version, before: "ALLOW", after })));
  });

  it("uses exact source exceptions and applies a public denylist only when npm is known", async () => {
    await lock({
      "node_modules/@company/local": { version },
      "node_modules/@company/remote": { version: "1.0.0-beta.1" },
      "node_modules/@company/registry": { version },
      "node_modules/unknown": { version },
      "node_modules/alias": { name: "other", version }
    });
    const packageSources = {
      "@company/*": "local", "@company/remote": publicRegistry, "@company/registry": "https://internal.example.org/SECRET"
    };
    const denylist = { "@company/local": "*", "@company/remote": "1.x", "@company/registry": "*", unknown: "*" };
    expect(await policyImpact(file, await policy({ packageSources }), await policy({
      packageSources: { ...packageSources, alias: "local" }, security: { denylist }
    }))).toEqual([
      { name: "@company/remote", version: "1.0.0-beta.1", before: "ALLOW public", after: "BLOCK denylist" },
      { name: "other", version, before: "ALLOW", after: "REVIEW alias source" },
      { name: "unknown", version, before: "ALLOW", after: "REVIEW public denylist" }
    ]);
  });

  it("applies registry allowlists to private upstreams but not local assignments", async () => {
    await lock({ "node_modules/lib": { version }, "node_modules/private": { version } });
    const packageSources = { lib: "local", private: "https://private.example.org/SECRET" };
    expect(await policyImpact(file, await policy({ packageSources }), await policy({
      packageSources, allowlist: { packages: {} }
    }))).toEqual([{ name: "private", version, before: "ALLOW assigned", after: "BLOCK allowlist" }]);
  });

  it("checks GitHub release eligibility and protected versions for pnpm with peer contexts", async () => {
    const yaml = path.join(root, "pnpm-lock.yaml");
    await writeFile(yaml, [
      "lockfileVersion: '9.0'", "packages:", "  '@company/lib@1.0.0': {}", "  '@company/lib@1.2.0': {}",
      "  '@company/lib@2.0.0': {}", "  '@company/lib@2.0.1-beta.0': {}", "snapshots:",
      "  '@company/lib@1.0.0(peer@2.0.0)': {}"
    ].join("\n"));
    const next = await policy({
      githubReleases: { "@company/lib": {
        repository: "team/lib", assetPattern: "lib-*.tgz", versionRange: "2.x", keepVersions: ["1.2.0"]
      } },
      allowlist: { packages: {} }, security: { denylist: { "@company/lib": "*" } }
    });
    expect(await policyImpact(yaml, await policy({ packageSources: { "@company/*": "local" } }), next)).toEqual([
      { name: "@company/lib", version, before: "ALLOW local", after: "BLOCK GitHub version" },
      { name: "@company/lib", version: "1.2.0", before: "ALLOW local", after: "ALLOW GitHub" },
      { name: "@company/lib", version: "2.0.0", before: "ALLOW local", after: "ALLOW GitHub" },
      { name: "@company/lib", version: "2.0.1-beta.0", before: "ALLOW local", after: "BLOCK GitHub version" }
    ]);
  });

  it("marks dynamic checks for review without querying metadata or the OSV database", async () => {
    await lock({ "node_modules/a": { version }, "node_modules/b": { version }, "node_modules/c": { version } });
    const packageSources = { a: publicRegistry, c: "https://registry.example.org/" };
    const rules = (minimumDays: number) => policy({ packageSources, security: {
      releaseAge: { minimumDays, exclude: ["b@1.0.0"] }, malware: { enabled: true, action: "warn" }
    } });
    expect(await policyImpact(file, await rules(1), await rules(2))).toEqual([{
      name: "a", version, before: "REVIEW age=1d OSV=warn", after: "REVIEW age=2d OSV=warn"
    }]);
    expect(await policyImpact(file, await policy({ packageSources }), await rules(2))).toContainEqual({
      name: "b", version, before: "ALLOW", after: "REVIEW public OSV=warn"
    });
  });

  it("flags changed effective sources, ignoring equivalent spellings and unaffected scopes", async () => {
    await lock({
      "node_modules/@org/lib": { version }, "node_modules/@org/exception": { version },
      "node_modules/github": { version }, "node_modules/pattern": { version },
      "node_modules/stable": { version }, "node_modules/blocked": { version: "2.0.0" }
    });
    const release = { repository: "org/old", assetPattern: "*.tgz", versionRange: "1.x" };
    const sources = (changed: boolean) => policy({
      packageSources: {
        "@org/*": changed ? "https://new.example.org/SECRET" : "https://old.example.org/SECRET",
        "@org/exception": changed ? "https://FIXED.example.org/" : "https://fixed.example.org"
      },
      githubReleases: {
        github: { ...release, repository: changed ? "org/new" : release.repository },
        pattern: { ...release, assetPattern: changed ? "only-*.tgz" : release.assetPattern },
        stable: { ...release, repository: "ORG/old", versionRange: changed ? ">=1" : "1.x" },
        blocked: { ...release, repository: changed ? "org/new" : release.repository }
      }
    });
    expect(await policyImpact(file, await sources(false), await sources(true))).toEqual([
      { name: "@org/lib", version, before: "ALLOW assigned", after: "REVIEW source" },
      { name: "github", version, before: "ALLOW GitHub", after: "REVIEW source" },
      { name: "pattern", version, before: "ALLOW GitHub", after: "REVIEW source" }
    ]);
  });

  it("flags locked GitHub URLs when on-demand resolution is disabled", async () => {
    const url = "http://127.0.0.1:4873/lib/-/miopa-local/1.0.0/" + "a".repeat(86) + ".tgz";
    await lock({ "node_modules/lib": { version, resolved: url } });
    const mapped = (onDemand: boolean) => policy({ githubReleases: {
      lib: { repository: "org/pkg", assetPattern: "*.tgz", versionRange: "1.x", onDemand }
    } });
    expect(await policyImpact(file, await mapped(true), await mapped(false))).toEqual([
      { name: "lib", version, before: "ALLOW GitHub", after: "REVIEW source" }
    ]);
  });

  it("preserves lockfile pin evidence alongside dynamic checks", async () => {
    await lock({ "node_modules/lib": { version, integrity: sri("approved") } });
    const config = { security: { releaseAge: { minimumDays: 2 } } };
    const before = await policy(config);
    const after = await policy({ ...config, allowlist: (await pinned()).allowlist });
    expect(await policyImpact(file, before, after)).toEqual([
      { name: "lib", version, before: "REVIEW public age=2d", after: "REVIEW pinned public age=2d" }
    ]);
  });

  it("rejects unreadable, malformed and linked lockfiles without exposing their contents or location", async () => {
    const next = await empty();
    const invalid = async (target: string) => {
      await expect(policyImpact(target, undefined, next)).rejects.toThrow(/^Invalid, unreadable or unsupported lockfile/);
    };
    await invalid(file);
    await invalid(root);
    await writeFile(file, '{"dependencies":{},"dependencies":{"SECRET":{}}}');
    await invalid(file);
    await writeFile(file, Buffer.from([0x80]));
    await invalid(file);
    const dir = path.join(root, "actual");
    await mkdir(dir);
    await writeFile(path.join(dir, "lock.json"), '{"dependencies":{}}');
    const link = path.join(root, "link");
    await symlink(dir, link, process.platform === "win32" ? "junction" : "dir");
    await invalid(path.join(link, "lock.json"));
  });
});
