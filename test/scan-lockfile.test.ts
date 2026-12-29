import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { scanLockfile } from "../src/scan-lockfile";
import { loadPackageSources } from "../src/package-sources";

const npm = "https://registry.npmjs.org/";
const gate = "http://127.0.0.1:4873/";
const internal = "https://registry.npmjs.org.example.test/";
const routing: Parameters<typeof scanLockfile>[1] = {
  npmConfig: { defaultRegistry: npm, scopeRegistries: { "@internal": internal }, authEntries: [] },
  selfRegistryUrls: [gate],
  packageSources: new Map(loadPackageSources({ local: "local", "@company/*": internal, "@company/public": npm }, [gate])),
  imports: [], importDirectory: "", releases: new Map()
};

describe("retrospective lockfile source selection", () => {
  let cwd: string;

  beforeEach(async () => {
    cwd = await mkdtemp(join(tmpdir(), "miopa-scan-lock-"));
    vi.stubGlobal("fetch", vi.fn(() => { throw new Error("No network during lockfile scans"); }));
  });

  afterEach(async () => {
    expect(fetch).not.toHaveBeenCalled();
    vi.unstubAllGlobals();
    await rm(cwd, { recursive: true, force: true });
  });

  async function scan(contents: unknown, filename = "package-lock.json") {
    const file = join(cwd, filename);
    await writeFile(file, typeof contents === "string" ? contents : JSON.stringify(contents));
    const found: string[] = [];
    await scanLockfile(file, routing, (name, version) => found.push(name + "@" + version));
    return found.sort();
  }

  it.each([2, 3])("uses resolved npm v%i records, real alias names and distinct transitive versions", async lockfileVersion => {
    expect(await scan({ lockfileVersion, packages: {
      "": { name: "project", version: "1.0.0" },
      "packages/workspace": { name: "workspace", version: "1.0.0" },
      "node_modules/alias": { name: "@Scope/Real", version: "1.2.3" },
      "node_modules/root/node_modules/@scope/real": { version: "1.2.3" },
      "node_modules/root/node_modules/child/node_modules/@scope/real": { version: "2.0.0-rc.1" },
      "node_modules/git": { version: "1.0.0", resolved: "git+https://example.test/a" },
      "node_modules/file": { version: "1.0.0", resolved: "file:../f" },
      "node_modules/link": { link: true, resolved: "packages/workspace" },
      "node_modules/bundled": { inBundle: true }
    }, dependencies: { alias: { version: "1.2.3" } } })).toEqual(["@scope/real@1.2.3", "@scope/real@2.0.0-rc.1"]);
  });

  it("traverses legacy shrinkwrap dependencies, including npm aliases", async () => {
    expect(await scan({ lockfileVersion: 1, dependencies: {
      alias: { version: "npm:@scope/pkg@2.0.0", dependencies: { child: { version: "3.0.0" } } },
      localLink: { version: "file:../local" }, bundled: { bundled: true },
      direct: { version: "https://example.test/other.tgz" }
    } }, "npm-shrinkwrap.json")).toEqual(["@scope/pkg@2.0.0", "child@3.0.0"]);
  });

  it("does not infer identities from npm v1 tarball filenames or silently skip public URLs", async () => {
    const from = (version: string) => scan({ lockfileVersion: 1, dependencies: {
      ok: { version: "1.0.0" }, alias: { version }
    } });
    for (const base of [npm, gate]) {
      await expect(from(base + "target/-/target-1.2.3.tgz")).rejects.toThrow(/lockfile/);
    }
    expect(await from(internal + "target.tgz")).toEqual(["ok@1.0.0"]);
    expect(await from(gate + "alias/-/miopa-local/file.tgz")).toEqual(["ok@1.0.0"]);
  });

  it("uses explicit public URLs first, but applies current assignments to Miopa and missing origins", async () => {
    const version = "1.2.3";
    expect(await scan({ dependencies: {
      local: { version }, "@company/private": { version }, "@internal/hidden": { version },
      "@company/past": { version, resolved: npm + "@company/past/-/past.tgz" },
      "@company/public": { version, resolved: gate + "@company/public/-/miopa-registry/1.2.3.tgz" },
      "@company/alias": { version, resolved: gate + "@company/alias/-/miopa-registry/1.2.3.tgz" },
      "@internal/other": { version, resolved: gate + "@internal/other/-/other.tgz" },
      plain: { version, resolved: gate + "plain/-/plain.tgz" },
      imported: { version, resolved: gate + "imported/-/miopa-local/file.tgz" },
      encoded: { version, resolved: gate + "encoded/%2d/miopa%2dlocal/file.tgz" },
      mirror: { version, resolved: internal + "mirror/-/mirror.tgz" },
      ftp: { version, resolved: "ftp://registry.npmjs.org/other" }
    } })).toEqual(["@company/past@1.2.3", "@company/public@1.2.3", "plain@1.2.3"]);
  });

  it.each(["5.4", "6.0", "9.0"])("uses public pnpm %s resolutions without double-counting importer aliases", async version => {
    const text = [
      "lockfileVersion: '" + version + "'",
      "importers:",
      "  .:",
      "    dependencies:",
      "      alias: { version: other@1.0.0 }",
      "      private: { version: 2.0.0 }",
      "packages:",
      "  /old/4.0.0_peer@2.0.0: {}",
      "  /@scope/old/1.2.3: {}",
      "  '/@scope/name@1.2.3(peer@4.0.0)': {}",
      "  other@1.0.0: { resolution: { integrity: sha512-fixture } }",
      "  private@2.0.0: { resolution: { registry: '" + internal + "', tarball: 'private.tgz' } }",
      "  '@company/past@2.0.0': { resolution: { registry: '" + npm + "' } }",
      "  alternate@1.0.0: { resolution: { tarball: '" + internal + "file.tgz' } }",
      "  git@1.0.0: { resolution: { type: git, repo: 'git+ssh://example.test/foo' } }",
      "  subdir@1.0.0: { resolution: { type: directory, directory: ../subdir } }",
      "  sibling@file:../sibling: {}"
    ].join("\n");
    expect(await scan(text, "pnpm-lock.yaml")).toEqual([
      "@company/past@2.0.0", "@scope/name@1.2.3", "@scope/old@1.2.3", "old@4.0.0", "other@1.0.0"
    ]);
  });

  it("distinguishes git as a package name from SSH references and preserves legacy registry prefixes", async () => {
    expect(await scan({ lockfileVersion: "5.4", packages: {
      "git@1.0.0": {},
      "git@github.test:user/repo.git": {},
      "private.test:8080/private/1.2.3": {},
      "registry.npmjs.org/@internal/public/1.0.0": {},
      "dotted.name/1.0.0": {}
    } }, "pnpm-lock.yaml")).toEqual(["@internal/public@1.0.0", "dotted.name@1.0.0", "git@1.0.0"]);
  });

  it("identifies scoped and unscoped direct tarballs by URL key when the name is omitted", async () => {
    const direct = npm + "@company/past/-/past-1.0.0.tgz";
    const privateUrl = internal + "other.tgz";
    const lock = { lockfileVersion: "9.0", packages: {
      ["@company/past@" + direct]: { version: "1.0.0", resolution: { tarball: direct } },
      ["mirror@" + privateUrl]: { version: "1.1.0", resolution: { tarball: privateUrl } },
      ["@scope/hidden@" + privateUrl]: { version: "2.0.0" },
      "unrelated@2.3.4": {}
    } };
    expect(await scan(lock, "pnpm-lock.yaml")).toEqual(["@company/past@1.0.0", "unrelated@2.3.4"]);
  });

  it.each(["5.4", "6.0", "9.0"])("requires exact public importer records in a partial pnpm %s lock", async version => {
    const legacy = version === "5.4";
    const ref = legacy ? "/@scope/target/1.0.0_peer@3.0.0" : "@scope/target@1.0.0(peer@3.0.0)";
    const groups = {
      dependencies: { alias: legacy ? ref : { version: ref }, private: "2.0.0", ws: "link:../ws" },
      devDependencies: { git: "git+https://git.example/repo", localFile: "file:../local.tgz" },
      optionalDependencies: { optional: legacy ? "1.2.3_peer@1.0.0" : "1.2.3(peer@1.0.0)" }
    };
    const target = legacy ? ref : version === "6.0" ? "/" + ref : "@scope/target@1.0.0";
    const lock = {
      lockfileVersion: version, ...(legacy ? groups : { importers: { ".": groups } }),
      packages: {
        "private.example:8080/private/2.0.0": {}, "@scope/target@2.0.0": {},
        [legacy ? "/optional/1.2.3_peer@1.0.0" : "optional@1.2.3"]: {}
      },
      snapshots: version === "9.0" ? { "@scope/target@2.0.0": {} } : {}
    };
    await expect(scan(lock, "pnpm-lock.yaml")).rejects.toThrow(/lockfile/);
    expect(await scan({ ...lock, packages: { ...lock.packages, [target]: {} } }, "pnpm-lock.yaml"))
      .toEqual(["@scope/target@1.0.0", "@scope/target@2.0.0", "optional@1.2.3"]);
  });

  it("checks missing pnpm importer resolutions without treating private or linked packages as public", async () => {
    const from = (dependencies: Record<string, unknown>) => scan({
      lockfileVersion: "9.0", importers: { ".": { dependencies } },
      packages: { "other@1.0.0": {} }, snapshots: { "other@1.0.0": {} }
    }, "pnpm-lock.yaml");
    await expect(from({ pkg: { specifier: "^1.2.3", version: "1.2.3" } })).rejects.toThrow(/lockfile/);
    await expect(from({ alias: "npm:pkg@1.2.3" })).rejects.toThrow(/lockfile/);
    expect(await from({ "@internal/pkg": "1.2.3", local: "1.0.0", ws: "workspace:*" })).toEqual(["other@1.0.0"]);
  });

  it("refuses an incomplete snapshot index even if other package records exist", async () => {
    const lock = { lockfileVersion: "9.0", packages: { "other@1.0.0": {} }, snapshots: {
      "other@1.0.0": {}, "@scope/missing@2.1.0(peer@3.0.0)": {}
    } };
    await expect(scan(lock, "pnpm-lock.yaml")).rejects.toThrow(/lockfile/);
  });

  it("matches normalized peer snapshots without treating a local peer as the package source", async () => {
    const lock = { lockfileVersion: "9.0", packages: {
      "@scope/pkg@1.0.0": {}, "other@1.2.3(peer@file:../peer)": {}
    }, snapshots: {
      "@scope/pkg@1.0.0(peer@1.0.0(nested@2.0.0))": {},
      "other@1.2.3(peer@file:../peer)": {},
      "ws@link:../ws": {}
    } };
    expect(await scan(lock, "pnpm-lock.yaml")).toEqual(["@scope/pkg@1.0.0", "other@1.2.3"]);
  });

  it("handles pnpm importer-only files, skipping workspace links and retaining the real target of aliases", async () => {
    expect(await scan({ lockfileVersion: 9, importers: { ".": { dependencies: {
      foo: { version: "1.2.3(peer@3.0.0)" }, bar: "workspace:*", link: "link:../foo",
      alias: { version: "@team/target@2.0.0" }
    } } } }, "example.yml")).toEqual(["@team/target@2.0.0", "foo@1.2.3"]);
    expect(await scan({ lockfileVersion: 5, devDependencies: { foo: "2.0.0_peer@1.0.0" } }, "legacy.yml")).toEqual(["foo@2.0.0"]);
  });

  it.each([2, 3])("falls back to resolved npm v%i dependencies when there are no installed package records", async lockfileVersion => {
    const dependencies = { one: { version: "1.2.3", dependencies: { child: { version: "1.0.0" } } } };
    for (const packages of [{}, { "": { name: "root" } }]) {
      expect(await scan({ lockfileVersion, packages, dependencies })).toEqual(["child@1.0.0", "one@1.2.3"]);
    }
    expect(await scan({ lockfileVersion, packages: {} })).toEqual([]);
    expect(await scan({ lockfileVersion, packages: {}, dependencies: { ws: { version: "file:../ws" } } })).toEqual([]);
  });

  it("checks locked references in pnpm root groups and importers even when packages is empty", async () => {
    const empty = { lockfileVersion: 9, packages: {} };
    expect(await scan(empty, "pnpm-lock.yaml")).toEqual([]);
    expect(await scan({ ...empty, dependencies: { one: "1.2.3" } }, "pnpm-lock.yaml")).toEqual(["one@1.2.3"]);
    expect(await scan({ ...empty, importers: { ".": {
      devDependencies: { two: { version: "2.0.0" } }
    } } }, "pnpm-lock.yaml")).toEqual(["two@2.0.0"]);
    expect(await scan({ ...empty, importers: { ".": {
      dependencies: { ws: { version: "link:../ws" } }
    } }, snapshots: { "ws@link:../ws": {} } }, "pnpm-lock.yaml")).toEqual([]);
  });

  it("rejects pnpm snapshots without corresponding registry records", async () => {
    await expect(scan({ lockfileVersion: 9, packages: {}, snapshots: {
      "one@1.2.3": { dependencies: { two: "2.0.0" } }
    } }, "pnpm-lock.yaml")).rejects.toThrow(/lockfile/);
  });

  it.each([
    ["{}", "package-lock.json"], ["{ secret-token", "bad.json"], ["{}", "bad.txt"],
    ["{ \"lockfileVersion\": 99, \"packages\": {} }", "bad.json"],
    ["{ \"lockfileVersion\": 3, \"packages\": [] }", "bad.json"],
    ["{ \"dependencies\": { \"a\": { \"version\": 2 } } }", "bad.json"],
    ["{ \"dependencies\": { \"a\": { \"version\": \"^1\" } } }", "bad.json"],
    ["{ \"dependencies\": { \"bad name\": { \"version\": \"1.0.0\" } } }", "bad.json"],
    ["{ \"dependencies\": { \"a\": { \"version\": \"1.0.0\", \"resolved\": \"https://secret-token@/pkg\" } } }", "bad.json"],
    ["lockfileVersion: [9]", "bad.yaml"], ["lockfileVersion: 7", "bad.yaml"], ["lockfileVersion: 9", "bad.yaml"],
    ["lockfileVersion: 9\npackages: [secret-token", "bad.yaml"]
  ])("rejects malformed or unsupported files without echoing the source %#", async (body, filename) => {
    await expect(scan(body, filename)).rejects.toThrow(/^Invalid, unreadable or unsupported lockfile\./);
  });

  it("keeps unrelated metadata and private dependency declarations out of retrospective validation", async () => {
    expect(await scan({ lockfileVersion: 3, packages: {
      "node_modules/plain": { version: "1.0.0" },
      "node_modules/local": { version: "1.0.0", integrity: null, hasInstallScript: "unknown",
        dependencies: { missing: "*" } }
    } })).toEqual(["plain@1.0.0"]);
    expect(await scan({ lockfileVersion: 9, packages: {
      "plain@1.0.0": {}, "pkg@work:1.0.0": { resolution: { registry: internal, integrity: null } }
    }, snapshots: { "pkg@work:1.0.0": { requiresBuild: "unknown" } } }, "pnpm-lock.yaml"))
      .toEqual(["plain@1.0.0"]);
  });

  it("scans public boot and project packages once and rejects an invalid second document before emitting", async () => {
    const boot = JSON.stringify({ lockfileVersion: "9.0", importers: { ".": {
      packageManagerDependencies: { pnpm: { version: "12.23.0" } },
      configDependencies: { "@company/config": "2.0.0", plugin: "1.0.0" }
    } }, packages: { "pnpm@12.23.0": {}, "@company/config@2.0.0": {}, "plugin@1.0.0": {} } });
    const app = JSON.stringify({ lockfileVersion: "9.0", importers: { ".": {} },
      packages: { "plugin@1.0.0": {}, "pkg@1.2.3": {} } });
    const paired = "---\n" + boot + "\n---\n" + app;
    expect(await scan(paired, "pnpm-lock.yaml")).toEqual(["pkg@1.2.3", "plugin@1.0.0", "pnpm@12.23.0"]);
    const file = join(cwd, "pnpm-lock.yaml");
    await writeFile(file, paired + "\n---\nSECRET");
    const add = vi.fn();
    await expect(scanLockfile(file, routing, add)).rejects.toThrow(/^Invalid, unreadable or unsupported lockfile/);
    expect(add).not.toHaveBeenCalled();
  });

  it("never reports a partial result if the lockfile has a malformed entry", async () => {
    const file = join(cwd, "package-lock.json");
    await writeFile(file, JSON.stringify({ dependencies: { first: { version: "1.2.3" }, second: null } }));
    const add = vi.fn();
    await expect(scanLockfile(file, routing, add)).rejects.toThrow(/lockfile/);
    expect(add).not.toHaveBeenCalled();
  });
});
