import { describe, expect, it } from "vitest";
import { parseInspectionLock } from "../src/inspection-lock";

const npm = (value: unknown) => parseInspectionLock("npm-shrinkwrap.json", JSON.stringify(value));
const pnpm = (value: unknown) => parseInspectionLock("pnpm-lock.yaml", JSON.stringify(value));

describe("project dependency inspection", () => {
  it.each([2, 3])("preserves npm %i install paths, aliases, workspace dependencies and lifecycle evidence", lockfileVersion => {
    const packages = {
      "": { dependencies: { alias: "npm:@org/pkg@^1", ws: "workspace:*" } },
      "node_modules/alias": { name: "@org/pkg", version: "1.2.3", integrity: "sha512-demo",
        resolved: "https://registry.example/pkg.tgz", hasInstallScript: true },
      "node_modules/ws": { link: true, resolved: "packages/ws" },
      "packages/ws": { dependencies: { other: "^2" } },
      "node_modules/other": { version: "2.0.0" },
      "node_modules/leaf": { version: "4.0.0" },
      "node_modules/other/node_modules/leaf": { version: "3.0.0" },
      "node_modules/other/node_modules/nested": { inBundle: true }
    };
    expect(npm({ lockfileVersion, packages, dependencies: { alias: { version: "99.0.0" } } })).toMatchObject([
      { location: "node_modules/alias", name: "@org/pkg", alias: "alias", version: "1.2.3", direct: true,
        resolved: "https://registry.example/pkg.tgz", integrity: "sha512-demo", hasInstallScript: true, kind: "registry" },
      { name: "ws", kind: "local", direct: true },
      { name: "other", kind: "registry", direct: true },
      { name: "leaf", version: "4.0.0", direct: false },
      { name: "leaf", version: "3.0.0", direct: false, location: "node_modules/other/node_modules/leaf" },
      { name: "nested", kind: "local" }
    ]);
  });

  it.each([2, 3])("finds explicit external specs at the nearest installed npm v%i path", lockfileVersion => {
    const tarball = "https://registry.npmjs.org/d/-/d-1.0.0.tgz";
    const registry = { version: "1.0.0", resolved: tarball };
    const rows = npm({ lockfileVersion, packages: {
      "": { dependencies: { a: tarball, alias: "npm:@org/target@1" } },
      "node_modules/a": { ...registry, dependencies: { b: "^1" } },
      "node_modules/alias": { version: "1.0.0" },
      "node_modules/a/node_modules/b": { version: "1.0.0", dependencies: { d: tarball, git: "git+https://example.test" } },
      "node_modules/a/node_modules/d": registry,
      "node_modules/d": registry,
      "node_modules/git": registry,
      "packages/ws": { dependencies: { file: "file:../file.tgz" }, optionalDependencies: { absent: "*" } },
      "packages/ws/node_modules/file": { version: "1.0.0" }
    } });
    expect(rows).toMatchObject([
      { name: "a", kind: "external", direct: true },
      { name: "@org/target", alias: "alias", kind: "registry" },
      { name: "b", kind: "registry", direct: false },
      { name: "d", kind: "external", direct: false },
      { name: "d", kind: "registry" },
      { name: "git", kind: "external", direct: false },
      { name: "file", kind: "external", direct: true }
    ]);
    expect(() => npm({ lockfileVersion, packages: { "node_modules/a": { ...registry, dependencies: { missing: "*" } } } }))
      .toThrow(/Invalid/);
  });

  it("accepts npm wildcard requests but still checks required dependencies of linked projects", () => {
    const packages = {
      "": { dependencies: { pkg: "", local: "file:../local" } },
      "node_modules/pkg": { version: "1.0.0" },
      "node_modules/local": { resolved: "../local", link: true }
    };
    expect(npm({ lockfileVersion: 3, packages })).toMatchObject([
      { name: "pkg", kind: "registry", direct: true }, { name: "local", kind: "external" }
    ]);
    expect(() => npm({ lockfileVersion: 3, packages: {
      ...packages, "../local": { devDependencies: { missing: "*" } }
    } })).toThrow(/Invalid.*lockfile/);
  });

  it("walks legacy npm aliases and retains non-registry references for review", () => {
    expect(npm({ dependencies: {
      alias: { version: "npm:@org/pkg@1.0.0", dependencies: { leaf: { version: "2.0.0+build" } } },
      file: { version: "file:../x.tgz" }, git: { version: "1.0.0", resolved: "git+https://host/path" },
      direct: { version: "https://example.test/any.tgz" }, ws: { version: "workspace:*" },
      unsafe: { version: "1.0.0", resolved: "ftp://unrelated.test/f.tgz" }
    } })).toMatchObject([
      { name: "@org/pkg", alias: "alias", direct: true }, { name: "file", kind: "external" },
      { name: "git", kind: "external" }, { name: "direct", kind: "external" },
      { name: "ws", kind: "local" }, { name: "unsafe", kind: "external" },
      { location: "node_modules/alias/node_modules/leaf", name: "leaf", version: "2.0.0+build", direct: false }
    ]);
  });

  it.each(["5.4", "6.0", "9.0"])("retains real pnpm %s identities, registry prefixes, directness and peer flags", lockfileVersion => {
    const key = lockfileVersion === "5.4" ? "/@org/pkg/1.0.0_peer@2.0.0" : "@org/pkg@1.0.0(peer@2.0.0)";
    const unit = { resolution: { integrity: "sha512-abc", tarball: "pkg.tgz" } };
    const rows = pnpm({ lockfileVersion, importers: { ".": { dependencies: { alias: { version: key }, ws: "link:../ws" } } },
      packages: { [key]: unit, "@org/pkg@1.0.0(peer@3.0.0)": unit, "internal.example/leaf/1.2.0": { requiresBuild: true } },
      snapshots: { [key]: { requiresBuild: true, dependencies: { leaf: "1.2.0" } } }
    });
    expect(rows).toMatchObject([
      { name: "@org/pkg", alias: "alias", version: "1.0.0", location: "@org/pkg@1.0.0", integrity: "sha512-abc",
        resolved: "pkg.tgz", direct: true, hasInstallScript: true },
      { name: "leaf", registry: "https://internal.example", direct: false, hasInstallScript: true },
      { name: "ws", kind: "local", direct: true }
    ]);
  });

  it("recognizes pnpm URL, git, directory and importer-only packages without interpreting URLs as versions", () => {
    expect(pnpm({ lockfileVersion: 9, packages: {
      "pkg@https://example.test/direct.tgz": { version: "1.2.3" },
      "foo@file:../foo": { resolution: { type: "directory", directory: "../foo" } },
      "git@1.2.3": { resolution: { type: "git", repo: "git+https://host/path" } }
    } })).toMatchObject([
      { name: "pkg", kind: "external", resolved: "https://example.test/direct.tgz" },
      { name: "foo", kind: "external" }, { name: "git", kind: "external" }
    ]);
    expect(parseInspectionLock("x.yml", "lockfileVersion: 5.4\ndependencies: { alias: 'npm:other@1.2.3' }"))
      .toMatchObject([{ name: "other", alias: "alias", version: "1.2.3", direct: true }]);
  });

  it("preserves each direct and transitive pnpm alias for routing checks", () => {
    const rows = pnpm({ lockfileVersion: 9,
      importers: { ".": { dependencies: { a: "other@1.0.0", b: "npm:other@1.0.0",
        c: { specifier: "https://registry.npmjs.org/c/-/c-2.0.0.tgz", version: "2.0.0" } } } },
      packages: { "other@1.0.0": {}, "c@2.0.0": {} },
      snapshots: { "c@2.0.0": { dependencies: { d: "other@1.0.0" } } }
    });
    expect(rows).toMatchObject([
      { name: "other", alias: "a", direct: true },
      { name: "other", alias: "b", direct: true },
      { name: "other", alias: "d", direct: false },
      { name: "c", kind: "external", direct: true }
    ]);
  });

  it("preserves different registries of the same version rather than silently choosing one", () => {
    const rows = pnpm({ lockfileVersion: 5, packages: { "first.test/a/1.0.0": {}, "second.test/a/1.0.0": {} } });
    expect(rows.map(r => r.registry)).toEqual(["https://first.test", "https://second.test"]);
  });

  it("preserves case-sensitive client routes alongside canonical policy names", () => {
    expect(npm({ lockfileVersion: 3, packages: {
      "": { dependencies: { "@One/Lib": "1", alias: "npm:@Two/Lib@1" } },
      "node_modules/@One/Lib": { version: "1.0.0" }, "node_modules/alias": { version: "1.0.0" }
    } })).toMatchObject([
      { name: "@one/lib", clientName: "@One/Lib" }, { name: "@two/lib", clientName: "@Two/Lib", alias: "alias" }
    ]);
    expect(pnpm({ lockfileVersion: 9, packages: { "@One/Lib@1.0.0": {}, "@one/lib@1.0.0": {} } }))
      .toMatchObject([{ name: "@one/lib", clientName: "@One/Lib" }, { name: "@one/lib" }]);
  });

  it("keeps pnpm 12 named registry keys separate from identical default versions", () => {
    const rows = pnpm({ lockfileVersion: "9.0", importers: { ".": { dependencies: {
      alias: { specifier: "work:@org/lib@1.0.0", version: "@org/lib@work:1.0.0" },
      child: { specifier: "work:^1", version: "work:1.0.0" }
    } } }, packages: {
      "@org/lib@work:1.0.0": {}, "child@work:1.0.0": {}, "child@1.0.0": {}, "leaf@other:2.0.0": {}
    }, snapshots: {
      "@org/lib@work:1.0.0": { dependencies: { child: "1.0.0", leaf: "other:2.0.0" } },
      "child@work:1.0.0": {}, "child@1.0.0": {}, "leaf@other:2.0.0": {}
    } });
    expect(rows).toMatchObject([
      { name: "@org/lib", version: "1.0.0", alias: "alias", routeSpec: "work:1.0.0", direct: true },
      { name: "child", version: "1.0.0", routeSpec: "work:1.0.0", direct: true },
      { name: "child", version: "1.0.0", direct: false },
      { name: "leaf", version: "2.0.0", routeSpec: "other:2.0.0", direct: false }
    ]);
    expect(rows[2].routeSpec).toBeUndefined();
    expect(pnpm({ lockfileVersion: 9, dependencies: { child: "work:1.0.0" } }))
      .toMatchObject([{ name: "child", routeSpec: "work:1.0.0", version: "1.0.0" }]);
    expect(() => pnpm({ lockfileVersion: 9, dependencies: {
      child: { specifier: "wrong:^1", version: "work:1.0.0" }
    } })).toThrow(/Invalid/);
  });

  it("rejects unsupported or incomplete locks without exposing their contents", () => {
    for (const value of [
      () => parseInspectionLock("secret.txt", "SECRET"),
      () => parseInspectionLock("pnpm-lock.yaml", "lockfileVersion: 9\npackages: [SECRET"),
      () => npm({ lockfileVersion: 3, packages: { "node_modules/a": { version: "^1" } } }),
      () => npm({ lockfileVersion: 3, packages: { "": { dependencies: { a: "^1" } } } }),
      () => npm({ lockfileVersion: 99 }),
      () => npm({ dependencies: { a: { version: "1.0.0", resolved: "https://SECRET@/invalid" } } }),
      () => npm({ dependencies: { a: { version: "1.0.0", integrity: 7 } } }),
      () => npm({ dependencies: { a: { version: "1.0.0", hasInstallScript: "true" } } }),
      () => pnpm({ lockfileVersion: 9, importers: { ".": { dependencies: { a: "1.0.0" } } }, packages: { "b@1.0.0": {} } }),
      () => pnpm({ lockfileVersion: 9, packages: { "a@1.0.0": { version: "2.0.0" } } }),
      () => pnpm({ lockfileVersion: 9, packages: { "a@1.0.0": { name: "b" } } }),
      () => pnpm({ lockfileVersion: 9, snapshots: { "b@1.0.0": {} }, packages: {} }),
      () => pnpm({ lockfileVersion: 9, packages: { "a@1.0.0": { dependencies: { b: "2.0.0" } } } })
    ]) expect(value).toThrow(/^Invalid, unreadable or unsupported lockfile\. Expected an npm or pnpm lockfile\.$/);
  });
});
