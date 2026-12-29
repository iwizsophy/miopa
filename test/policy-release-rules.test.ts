import { expect, it } from "vitest";
import { releasePolicies } from "../src/github-release-policy";
import { applyPolicy, parsePolicy } from "../src/policy-document";
import { policySource } from "../src/policy-source";
import type { StartCommandOptions } from "../src/types";

const rule = { repository: "Org/lib", assetPattern: "*.tgz", versionRange: "1.x" };
const mapping = { "@Team/SDK": rule };
const options: StartCommandOptions = {
  cwd: ".", configPath: "miopa.config.json", host: "localhost", port: 4873, exposeRequestIdHeader: false,
  mode: "record", sharedPolicy: { repository: "org/policies" }
};
const document = (githubReleases: unknown, extra = {}) =>
  parsePolicy(JSON.stringify({ schemaVersion: 1, revision: 1, githubReleases, ...extra }));

it("keeps local and shared release settings separate and normalizes only the effective names", async () => {
  const doc = await document(mapping);
  const local = { other: { ...rule, keepLatest: 7 } };
  for (const keepLatest of [undefined, 1, 6]) {
    const source = { repository: "org/policies", keepLatest };
    expect(policySource(source).keepLatest).toBe(keepLatest);
    const effective = applyPolicy({ ...options, sharedPolicy: source, githubReleases: local }, doc);
    const rules = releasePolicies(effective.githubReleases);
    expect(rules.get("@team/sdk")).toMatchObject({ repository: "org/lib", keepLatest: keepLatest ?? 3 });
    expect(rules.get("other")?.keepLatest).toBe(7);
    expect(effective.packageSources).toEqual({ "@team/sdk": "local" });
    expect(effective.sharedReleaseNames).toEqual(new Set(["@team/sdk"]));
  }
  expect(doc.githubReleases).toEqual(mapping);
  expect(local.other.keepLatest).toBe(7);
});

it("rejects malformed documents, duplicate names and attempts to assign workstation settings", async () => {
  for (const value of [null, [], "pkg", { pkg: null }, { ...mapping, "@team/sdk": rule },
    { "invalid name": rule }, { pkg: { ...rule, keepLatest: 3 } }, { pkg: { ...rule, token: "credential" } },
    { pkg: { ...rule, assetPattern: "../unsafe" } }, { pkg: { ...rule, offlineGraceHours: 73 } }]) {
    await expect(document(value)).rejects.toThrow(/Invalid shared policy/);
  }
  for (const name of ["bad:name", "Widget", "@TEAM/lib"]) {
    const allowlist = { packages: { [name]: { manual: [{ kind: "pass" }], generated: [] } } };
    await expect(document(mapping, { allowlist })).rejects.toThrow(/Invalid shared policy/);
  }
  for (const keepLatest of [0, -1, 0.1, Infinity, Number.MAX_SAFE_INTEGER + 1, "3", null]) {
    expect(() => policySource({ repository: "org/policies", keepLatest: keepLatest as number })).toThrow(/keepLatest/);
  }
});

it("rejects overlapping registry routes and duplicate workstation releases regardless of case", async () => {
  const doc = await document(mapping);
  for (const selector of ["@team/*", "@team/sdk"]) {
    const packageSources = { [selector]: "https://packages.example.org" };
    await expect(document(mapping, { packageSources })).rejects.toThrow(/Invalid shared policy/);
    expect(() => applyPolicy({ ...options, packageSources }, doc)).toThrow(/conflict/);
  }
  expect(() => applyPolicy({ ...options, githubReleases: { "@team/SDK": rule } }, doc)).toThrow(/conflict/);
  const packageSources = { "@team/*": "https://packages.example.org", "@team/sdk": "local" };
  expect(applyPolicy(options, await document(mapping, { packageSources })).packageSources)
    .toMatchObject({ "@team/sdk": "local" });
});

it("requires attestations when either the workstation or the shared release requires them", async () => {
  for (const local of [true, false]) {
    for (const remote of [true, false]) {
      const doc = await document({ pkg: { ...rule, requireAttestation: remote } });
      const effective = applyPolicy({ ...options, sharedPolicy: { ...options.sharedPolicy!, requireAttestation: local } }, doc);
      expect(releasePolicies(effective.githubReleases).get("pkg")?.requireAttestation).toBe(local || remote);
      expect(doc.githubReleases!.pkg.requireAttestation).toBe(remote);
    }
  }
  expect(() => policySource({ repository: "a/b", requireAttestation: "true" as any })).toThrow(/requireAttestation/);
});
