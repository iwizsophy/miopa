import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { expect, it, vi } from "vitest";
import { runDoctor } from "../src/doctor";
import { eligibleRelease, releasePolicies, selectReleases, standardReleaseVersion } from "../src/github-release-policy";

const settings = {
  repository: "team/framework", assetPattern: "dist-*.tgz", versionRange: "2.x",
  keepVersions: ["1.0.2", "0.9.x"]
};

it("requires an explicit boolean per package and preserves startup selection", () => {
  const rules = releasePolicies({ old: settings, core: { ...settings, onDemand: true } });
  const old = rules.get("old")!;
  const core = rules.get("core")!;
  expect(old.onDemand).toBe(false);
  expect(core.onDemand).toBe(true);
  expect(standardReleaseVersion(old, "/-/old-2.0.1.tgz")).toBeUndefined();
  const tags = ["1.0.2", "2.0.0", "2.0.1"].map((version, id) => ({ id, version }));
  expect(selectReleases(core, tags)).toEqual([tags[0], tags[2]]);
  expect(selectReleases(old, tags)).toEqual(selectReleases(core, tags));
  for (const onDemand of ["false", null, 1, {}, []]) {
    expect(() => releasePolicies({ core: { ...settings, onDemand } })).toThrow(/onDemand/);
  }
});

it("permits only canonical stable release versions in tracking or protected ranges", () => {
  const rule = releasePolicies({ core: { ...settings, keepVersions: [...settings.keepVersions, "3.0.0-beta.1"] } }).get("core")!;
  for (const version of ["2.0.0", "2.10.11", "1.0.2", "0.9.12"]) expect(eligibleRelease(rule, version)).toBe(true);
  for (const version of ["1.0.1", "3.0.0", "3.0.0-beta.1", "v2.0.0", "2.0.0+build.1", " 2.0.0", "2.0.0 ",
    "02.0.0", "2.x", "^2.0.0", "2.0", "", "latest"]) expect(eligibleRelease(rule, version)).toBe(false);
});

it("parses only the configured npm basename and eligible version in standard tarball paths", () => {
  const config = { ...settings, onDemand: true };
  const rules = releasePolicies({ "@team/core-lib": config, "core-lib": config });
  for (const rule of rules.values()) {
    expect(standardReleaseVersion(rule, "/-/core-lib-2.0.1.tgz")).toBe("2.0.1");
    expect(standardReleaseVersion(rule, "/-/core-lib-1.0.2.tgz")).toBe("1.0.2");
    for (const suffix of ["/-/core-lib-3.0.0.tgz", "/-/core-lib-2.0.1+build.tgz", "/-/Core-lib-2.0.1.tgz",
      "/-/core-lib-2.0.1.tgz.bak", "/-/core-lib-2.0.1.tgz/file.tgz", "/-/core-lib-2.0.1%2ftest.tgz",
      "/-/team-core-lib-2.0.1.tgz", "/-/dist-2.0.1.tgz", "/-/core-lib-v2.0.1.tgz"]) {
      expect(standardReleaseVersion(rule, suffix)).toBeUndefined();
    }
  }
});

it("checks locked archive routes with real npm settings without contacting GitHub", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "miopa-on-demand-doctor-"));
  const gate = "http://127.0.0.1:4873/";
  const enabled = { ...settings, onDemand: true };
  const fetcher = vi.fn();
  try {
    vi.spyOn(os, "homedir").mockReturnValue(root);
    vi.stubGlobal("fetch", fetcher);
    vi.stubEnv("MIOPA_CONFIG", undefined);
    vi.stubEnv("npm_config_userconfig", path.join(root, "user.npmrc"));
    vi.stubEnv("npm_config_globalconfig", path.join(root, "global.npmrc"));
    vi.stubEnv("npm_config_registry", undefined);
    const writeJson = (file: string, data: unknown) => writeFile(path.join(root, file), JSON.stringify(data));
    await writeFile(path.join(root, ".npmrc"), "registry=" + gate + "\n");
    await writeJson("package.json", { name: "consumer", private: true });
    await writeJson("miopa.config.json", {
      githubReleases: { "@team/core": enabled, foo: enabled, startup: settings, restricted: enabled, wrong: enabled, legacy: settings,
        frozen: settings, changed: enabled, active: enabled, malformed: enabled }
    });
    const locked = (location: string) => ({ version: "1.0.2", resolved: gate + location });
    const digest = "A".repeat(86) + ".tgz";
    await writeJson("package-lock.json", { lockfileVersion: 3, packages: {
      "node_modules/active": locked("active/-/miopa-local/1.0.2/" + digest),
      "node_modules/frozen": locked("frozen/-/miopa-local/1.0.2/" + digest),
      "node_modules/changed": locked("changed/-/miopa-local/1.1.0/" + digest),
      "node_modules/@team/core": locked("@team%2fcore/-/core-1.0.2.tgz"),
      "node_modules/foo": locked("foo/-/foo-1.0.2.tgz"),
      "node_modules/startup": locked("startup/-/startup-1.0.2.tgz"),
      "node_modules/restricted": { version: "1.0.1", resolved: gate + "restricted/-/restricted-1.0.1.tgz" },
      "node_modules/wrong": locked("other/-/wrong-1.0.2.tgz"),
      "node_modules/legacy": locked("legacy/-/miopa-local/" + digest),
      "node_modules/malformed": locked("malformed/-/miopa-local/" + "a".repeat(86) + ".tgz")
    } });
    const report = await runDoctor(["--manager", "npm"], root);
    expect(report.exitCode).toBe(1);
    expect(report.lines.filter(line => line.startsWith("REVIEW")).map(line => line.split(" ")[1]))
      .toEqual(["changed", "frozen", "malformed", "restricted", "startup", "wrong"]);
    expect(report.lines).toContain("Routing findings: 6");
    expect(fetcher).not.toHaveBeenCalled();
  } finally {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    await rm(root, { recursive: true, force: true });
  }
}, 15000);
