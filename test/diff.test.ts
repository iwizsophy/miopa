import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { runDiff } from "../src/diff";
import * as git from "../src/diff-git";

const cwd = path.resolve("example");
const npm = "https://registry.npmjs.org/";
const locked = (name: string, version: string, extra = {}) => ({
  version, resolved: npm + name + "/-/" + name.split("/").at(-1) + "-" + version + ".tgz",
  integrity: "sha512-" + version, ...extra
});
const lock = (packages: object) => ({ lockfileVersion: 3, packages });
const pkg = "node_modules/pkg";
const version = "1.0.0";

describe("miopa diff", () => {
  let previous: Record<string, unknown>;
  let current: Record<string, unknown>;
  const read = (files: Record<string, unknown>) => async (file: string) => {
    const value = files[path.relative(cwd, file).split(path.sep).join("/")];
    return typeof value === "string" ? value : JSON.stringify(value);
  };
  const save = (a: object, b: object, file = "package-lock.json") => {
    previous[file] = a;
    current[file] = b;
  };
  async function json(code: number, ...args: string[]) {
    const result = await runDiff([...args, "--json"], cwd);
    expect(result.exitCode, result.lines.join("\n")).toBe(code);
    expect(result.lines).toHaveLength(1);
    expect(result.lines[0]).not.toContain("SECRET");
    const report = JSON.parse(result.lines[0]);
    expect(report.exitCode).toBe(code);
    return report;
  }
  beforeEach(() => {
    previous = {};
    current = {};
    vi.spyOn(git, "openComparison").mockImplementation(async () => ({ before: read(previous), after: read(current) }));
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("No network access expected.")));
  });
  afterEach(() => {
    expect(fetch).not.toHaveBeenCalled();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("groups versions of transitive dependencies and ignores ordinary archive filename changes", async () => {
    const root = { dependencies: { pkg: "*" } };
    save(lock({
      "": root, [pkg]: locked("pkg", version), "node_modules/old": { version },
      "node_modules/nested": locked("nested", "1.2.0"),
      [pkg + "/node_modules/nested"]: locked("nested", "1.10.0")
    }), lock({
      "": root, [pkg]: locked("pkg", "2.0.0"), "node_modules/@team/new": locked("@team/new", version),
      [pkg + "/node_modules/nested"]: locked("nested", "1.10.0"),
      "node_modules/nested": locked("nested", "1.9.0")
    }));
    const { changes, summary } = await json(0, "--base", "origin/main");
    expect(git.openComparison).toHaveBeenCalledWith(cwd, "origin/main");
    expect(summary).toEqual({ ADDED: 1, UPDATED: 2, REMOVED: 1, REVIEW: 0, declarations: 0 });
    expect(changes).toMatchObject([
      { change: "ADDED", name: "@team/new", before: [], after: [{ direct: false }] },
      { change: "UPDATED", name: "nested", before: [{ version: "1.2.0" }, { version: "1.10.0" }],
        after: [{ version: "1.9.0" }, { version: "1.10.0" }] },
      { change: "REMOVED", name: "old", after: [] },
      { change: "UPDATED", name: "pkg", after: [{ version: "2.0.0", direct: true }] }
    ]);
    const result = await runDiff([], cwd);
    expect(result.lines.join("\n")).toContain("UPDATED pkg 1.0.0 (direct) -> 2.0.0 (direct)");
    expect(git.openComparison).toHaveBeenLastCalledWith(cwd, "HEAD");
  });

  it("shows adding or removing a pnpm boot use even when the same package is in the project", async () => {
    const record = (group: string, integrity: string) => JSON.stringify({ lockfileVersion: "9.0",
      importers: { ".": { [group]: { pkg: { specifier: "1", version } } } },
      packages: { ["pkg@" + version]: { resolution: { integrity } } } });
    const app = record("dependencies", "old-SECRET");
    const paired = (digest: string) => "---\n" + record("configDependencies", digest) + "\n---\n" + app;
    const file = "pnpm-lock.yaml";
    previous[file] = app;
    current[file] = paired("old-SECRET");
    const both = [{ version, direct: true, pnpmBoot: true }, { version, direct: true }];
    expect((await json(0)).changes).toMatchObject([{ name: "pkg", change: "UPDATED", after: both }]);
    expect((await runDiff([], cwd)).lines[0]).toContain("1.0.0 (direct, pnpm boot)");
    previous[file] = current[file];
    expect((await json(0)).changes).toEqual([]);
    current[file] = app;
    expect((await json(0)).changes).toMatchObject([{ name: "pkg", change: "UPDATED", before: both }]);
    current[file] = paired("new-SECRET");
    expect((await json(1)).reviews).toMatchObject([{ code: "INTEGRITY", subject: "pkg@" + version }]);
  });

  it("reviews a changed hash or target without comparing an added boot .tgz with a project tar", async () => {
    const doc = (group: string, integrity: string, integrityTarget: string) => JSON.stringify({
      lockfileVersion: "9.0", settings: { integrityTarget }, importers: { ".": { [group]: { pkg: version } } },
      packages: { ["pkg@" + version]: { resolution: { integrity } } }
    });
    const file = "pnpm-lock.yaml";
    const boot = "---\n" + doc("configDependencies", "gzip-SECRET", "resource") + "\n---\n";
    const app = doc("dependencies", "tar-SECRET", "tar");
    previous[file] = app;
    current[file] = boot + app;
    expect((await json(0)).changes).toMatchObject([{ name: "pkg", change: "UPDATED" }]);
    previous[file] = boot + app;
    current[file] = app;
    expect((await json(0)).reviews).toEqual([]);
    current[file] = boot + doc("dependencies", "other-SECRET", "tar");
    expect((await json(1)).reviews).toMatchObject([{ code: "INTEGRITY" }]);
    current[file] = boot + doc("dependencies", "tar-SECRET", "resource");
    expect((await json(1)).reviews).toMatchObject([{ code: "INTEGRITY" }]);
  });

  it.each(["2.0.0", "3.0.0"])("reviews pnpm alias, source and script changes when boot upgrades to %s", async targetVersion => {
    const doc = (group: string, target: string, registry: string, v: string) => JSON.stringify({
      lockfileVersion: "9.0",
      importers: { ".": { [group]: { tool: { version: target + "@" + version }, lib: { version: v } } } },
      packages: { [target + "@" + version]: {}, ["lib@" + v]: { resolution: { registry }, requiresBuild: v !== version } }
    });
    const file = "pnpm-lock.yaml";
    const other = "https://other.example.test/";
    const app = doc("dependencies", "second", other, "3.0.0");
    previous[file] = "---\n" + doc("configDependencies", "first", npm, "1.0.0") + "\n---\n" + app;
    current[file] = "---\n" + doc("configDependencies", "second", other, targetVersion) + "\n---\n" + app;
    expect((await json(1)).reviews).toEqual(expect.arrayContaining([
      expect.objectContaining({ code: "ALIAS_TARGET", subject: "tool -> second" }),
      expect.objectContaining({ code: "SOURCE", subject: "lib" }),
      expect.objectContaining({ code: "INSTALL_SCRIPT", subject: "lib" })
    ]));
  });

  it("reviews changed or removed same-version integrity, new scripts and changed sources without leaking URLs", async () => {
    save(lock({ [pkg]: locked("pkg", version), "node_modules/lib": locked("lib", version),
      "node_modules/core": locked("core", version) }), lock({
      [pkg]: locked("pkg", version, { integrity: "sha512-SECRET", hasInstallScript: true }),
      "node_modules/lib": { version, resolved: "https://user:SECRET@private.invalid/lib/-/lib-1.0.0.tgz?SECRET" },
      "node_modules/core": locked("core", "2.0.0", { resolved: "https://internal.invalid/core/-/core-2.0.0.tgz" })
    }));
    const report = await json(1);
    expect(report.summary).toMatchObject({ UPDATED: 3, REVIEW: 5 });
    expect(report.reviews).toMatchObject([
      { code: "INSTALL_SCRIPT", subject: "pkg" }, { code: "INTEGRITY", subject: "lib@1.0.0" },
      { code: "INTEGRITY", subject: "pkg@1.0.0" }, { code: "SOURCE", subject: "core" }, { code: "SOURCE", subject: "lib" }
    ]);
    const lines = (await runDiff([], cwd)).lines.join("\n");
    expect(lines).toContain("REVIEW INTEGRITY lib@1.0.0");
    expect(lines).not.toContain("SECRET");
  });

  it("detects a swap of two installed copies even if the aggregate hashes and sources are identical", async () => {
    const x = locked("pkg", version);
    const y = locked("pkg", version, { integrity: "sha512-SECRET", resolved: "https://private.invalid/pkg/-/pkg-1.0.0.tgz" });
    const nested = "node_modules/parent/node_modules/pkg";
    save(lock({ [pkg]: x, [nested]: y }), lock({ [nested]: x, [pkg]: y }));
    expect((await json(1)).reviews).toMatchObject([{ code: "INTEGRITY" }, { code: "SOURCE" }]);
    save(lock({ [pkg]: x, [nested]: y }), lock({ [nested]: y, [pkg]: x }));
    expect((await json(0)).changes).toEqual([]);
  });

  it("reviews a swap of alias targets at existing paths even if both targets were already present", async () => {
    const nested = "node_modules/parent/node_modules/pkg";
    const one = { version, name: "@team/one" };
    const two = { version, name: "@team/two" };
    save(lock({ "": {}, [pkg]: one, [nested]: two }), lock({ "": {}, [pkg]: two, [nested]: one }));
    const report = await json(1);
    expect(report.summary.UPDATED).toBe(2);
    expect(report.reviews).toMatchObject([
      { code: "ALIAS_TARGET", subject: "pkg -> @team/one" },
      { code: "ALIAS_TARGET", subject: "pkg -> @team/two" }
    ]);
  });

  it("reports version swaps at unchanged installation paths without flagging ordinary upgrades", async () => {
    const nested = "node_modules/parent/node_modules/pkg";
    const one = locked("pkg", version);
    const two = locked("pkg", "2.0.0");
    save(lock({ "": {}, [pkg]: one, [nested]: two }), lock({ "": {}, [pkg]: two, [nested]: one }));
    expect((await json(0)).changes).toMatchObject([{ name: "pkg", change: "UPDATED" }]);
    two.resolved = "https://internal.invalid/pkg/-/pkg-2.0.0.tgz";
    expect((await json(1)).reviews).toMatchObject([{ code: "SOURCE" }]);
  });

  it("reviews query-only archive changes without exposing query parameters", async () => {
    const row = (id: string) => lock({ [pkg]: { version, resolved: npm + "pkg/-/pkg-1.0.0.tgz?id=SECRET" + id } });
    save(row("1"), row("2"));
    expect((await json(1)).reviews).toMatchObject([{ code: "SOURCE" }]);
  });

  it("distinguishes scope spelling changes that can alter client registry selection", async () => {
    save(lock({ "node_modules/@Team/lib": { version } }), lock({ "node_modules/@team/lib": { version } }));
    expect((await json(1)).reviews).toMatchObject([{ code: "SOURCE" }]);
  });

  it("reports newly introduced scripts but not an existing script on an ordinary upgrade", async () => {
    const before = (hasInstallScript: boolean) => lock({ [pkg]: { version, hasInstallScript } });
    const after = lock({ [pkg]: { version: "2.0.0", hasInstallScript: true } });
    save(before(true), after);
    expect((await json(0)).summary.UPDATED).toBe(1);
    save(before(false), after);
    expect((await json(1)).reviews).toMatchObject([{ code: "INSTALL_SCRIPT" }]);
    const pnpm = (v: string) => ({ lockfileVersion: "9.0", packages: { ["pkg@" + v]: { requiresBuild: true } } });
    save(pnpm(version), pnpm("2.0.0"), "pnpm-lock.yaml");
    expect((await json(0, "--manager", "pnpm")).summary.UPDATED).toBe(1);
  });

  it.each(["org/project#SECRET", "git@github.com:org/SECRET.git", "SECRET.tgz", "../SECRET", "link:../SECRET",
    "npm:other@1", "corp:^1", "corp:@team/other@1"])("reviews non-registry sources or redirects in the manifest alone %#", async spec => {
    save(lock({}), lock({}));
    save({ dependencies: { pkg: "^1" } }, { dependencies: { pkg: spec } }, "package.json");
    expect((await json(1)).reviews).toMatchObject([{ code: "DIRECT_SPEC", subject: "pkg" }]);
  });

  it.each([["1", "latest"], ["workspace:*", "workspace:^"], ["^1", "catalog:default"],
    ["npm:@team/other@1", "npm:@team/other@2"], ["corp:^1", "corp:next"],
    ["corp:other@1", "corp:other@2"]])("keeps ordinary declaration updates informational %#", async (a, b) => {
    save(lock({}), lock({}));
    save({ dependencies: { pkg: a } }, { dependencies: { pkg: b } }, "package.json");
    expect((await json(0)).summary.declarations).toBe(1);
  });

  it.each([["npm:old@1", "npm:new@1"], ["npm:old@1", "1"], ["corp:^1", "other:^1"],
    ["corp:old@1", "corp:new@1"]])("reviews manifest alias and named registry target changes %#", async (a, b) => {
    save(lock({}), lock({}));
    save({ dependencies: { pkg: a } }, { dependencies: { pkg: b } }, "package.json");
    expect((await json(1)).reviews).toMatchObject([{ code: "DIRECT_SPEC" }]);
  });

  it("identifies a switch between pnpm named registries with no explicit archive URL", async () => {
    const data = (specifier: string) => ({ lockfileVersion: 9, importers: { ".": {
      dependencies: { pkg: { specifier, version } } } }, packages: { "pkg@1.0.0": {} } });
    save(data("internal:^1"), data("another:^1"), "pnpm-lock.yaml");
    expect((await json(1)).reviews).toMatchObject([{ code: "SOURCE" }]);
  });

  it("finds an alias redirect and new non-registry references", async () => {
    save(lock({ [pkg]: { name: "@team/a", version } }), lock({
      [pkg]: { name: "@team/b", version }, "node_modules/z": { version: "file:../SECRET.tgz" }
    }));
    const report = await json(1);
    expect(report.reviews).toMatchObject([{ code: "ALIAS_TARGET" }, { code: "SOURCE" }]);
    const text = (await runDiff([], cwd)).lines.join("\n");
    expect(text).toContain("ADDED @team/b (alias pkg)");
    expect(text).toContain("ADDED z - -> external");
    expect(text).not.toContain("SECRET");
  });

  it("compares pnpm peer groups, including build flags, and recognizes a workspace link", async () => {
    const yaml = (peer: string, requiresBuild: boolean) => ({
      lockfileVersion: "9.0", importers: { ".": { dependencies: { pkg: { version: version + peer }, local: "link:../app" } } },
      packages: { ["pkg@" + version + peer]: { resolution: { integrity: "sha512-abc" } } },
      snapshots: { ["pkg@" + version + peer]: { requiresBuild } }
    });
    save(yaml("(a@1.0.0)", false), yaml("(a@2.0.0)", false), "pnpm-lock.yaml");
    expect((await json(0)).changes).toEqual([]);
    current["pnpm-lock.yaml"] = yaml("(a@2.0.0)", true);
    expect((await json(1, "--manager", "pnpm")).reviews).toMatchObject([{ code: "INSTALL_SCRIPT", subject: "pkg" }]);
  });

  it("reports changed manifest ranges without exposing declarations, lifecycle commands or overrides", async () => {
    save(lock({ [pkg]: { version } }), lock({ [pkg]: { version } }));
    save({ dependencies: { pkg: "^1", old: "*" } }, { dependencies: { pkg: "~1" }, devDependencies: { tool: "*" } }, "package.json");
    const report = await json(0);
    expect(report.changes).toEqual([]);
    expect(report.declarations).toEqual([
      { group: "dependencies", name: "old", change: "REMOVED" },
      { group: "dependencies", name: "pkg", change: "UPDATED" },
      { group: "devDependencies", name: "tool", change: "ADDED" }
    ]);
    current["package.json"] = { dependencies: { pkg: "https://SECRET@host/SECRET" },
      scripts: { postinstall: "echo SECRET" }, pnpm: { overrides: { pkg: "SECRET" } } };
    expect((await json(1)).reviews).toMatchObject([{ code: "DIRECT_SPEC" }, { code: "LIFECYCLE" }, { code: "OVERRIDES" }]);
    const result = await runDiff([], cwd);
    expect(result.lines.join("\n")).toContain("UPDATED package.json dependencies pkg");
    expect(result.lines.join("\n")).not.toContain("SECRET");
  });

  it("selects explicit files and compares project and separate server policies even if the lock did not change", async () => {
    save(lock({}), lock({}), "app/custom.json");
    save({ mode: "enforce" }, { mode: "record" }, "gate/settings.json");
    current["app/.npmrc"] = "registry=https://user:SECRET@registry.invalid/\n";
    const report = await json(1, "--lockfile", "app/custom.json", "--server-dir", "gate", "--config", "settings.json");
    expect(git.openComparison).toHaveBeenCalledWith(path.join(cwd, "app"), "HEAD");
    expect(report.reviews).toMatchObject([{ code: "ENFORCE_DISABLED" }, { code: "REGISTRY_CHANGED" }]);
  });

  it("distinguishes a new, replaced or removed lock from two missing files", async () => {
    expect((await json(2)).error).toContain("lockfile");
    current["package-lock.json"] = lock({ [pkg]: { version } });
    expect((await json(0)).summary.ADDED).toBe(1);
    previous["package-lock.json"] = current["package-lock.json"];
    current["npm-shrinkwrap.json"] = lock({});
    expect((await json(1)).reviews).toMatchObject([{ code: "LOCKFILE" }]);
    delete current["npm-shrinkwrap.json"];
    delete current["package-lock.json"];
    expect((await json(1)).summary).toMatchObject({ REMOVED: 1, REVIEW: 1 });
  });

  it("rejects duplicate base revisions or config paths before consulting Git", async () => {
    save(lock({}), lock({}));
    expect((await json(2, "--base=SECRET", "--base", "HEAD")).error).toContain("miopa diff");
    expect((await json(2, "--config=a.json", "--config=b.json")).error).toContain("miopa diff");
    expect(git.openComparison).not.toHaveBeenCalled();
  });

  it("fails safely on ambiguous managers and broken, missing or untrusted inputs", async () => {
    for (const args of [["--bad-SECRET"], ["--base", " "], ["--manager", "unknown"], ["--project", ""]]) {
      expect((await json(2, ...args)).error).toContain("miopa diff");
    }
    vi.mocked(git.openComparison).mockRejectedValueOnce(new Error("SECRET"));
    expect((await json(2)).error).toContain("Git");
    save(lock({}), lock({}));
    current["pnpm-lock.yaml"] = "SECRET";
    expect((await json(2)).error).toContain("ambiguous");
    expect((await json(0, "--manager", "npm")).reviews).toEqual([]);
    delete current["pnpm-lock.yaml"];
    expect((await json(2, "--config", "missing.json")).error).toContain("configuration");
    current["package.json"] = { dependencies: { key: { bad: "SECRET" } } };
    expect((await json(2)).error).toContain("package.json");
    current["package.json"] = { dependencies: { "user:SECRET@host": "*" } };
    expect((await json(2)).error).toContain("package.json");
    current["package-lock.json"] = "{SECRET";
    expect((await json(2)).error).toContain("lockfile");
  });
});
