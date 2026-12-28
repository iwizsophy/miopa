import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { cacheProjects } from "../src/cache-projects";
import { parseInspectionLock } from "../src/inspection-lock";

let cwd: string;
let list: string;
beforeEach(async () => {
  cwd = await mkdtemp(path.join(os.tmpdir(), "miopa-cache-projects-"));
  await mkdir(path.join(cwd, "lists"));
  list = path.join(cwd, "lists", "projects.json");
});
afterEach(async () => { await rm(cwd, { recursive: true, force: true }); });

async function projects(entries: Record<string, unknown>) {
  const projects = [];
  for (const [file, value] of Object.entries(entries)) {
    projects.push({ name: path.parse(file).name, lockfile: "../" + file });
    if (value !== undefined) await writeFile(path.join(cwd, file), JSON.stringify(value));
  }
  await writeFile(list, JSON.stringify({ projects }));
  return cacheProjects(list);
}

it("protects each registry version once per project across aliases, nested installs and peer contexts", async () => {
  const url = "https://internal.example/private.tgz?token=secret";
  const { used, unknown } = await projects({
    "Web.json": { lockfileVersion: 3, packages: {
      "": { dependencies: { old: "npm:@Team/Core@1", direct: url }, optionalDependencies: { absent: "*" } },
      "node_modules/old": { version: "1.2.3", resolved: url },
      "node_modules/ui": { version: "2.0.0" },
      "node_modules/ui/node_modules/@team/core": { version: "1.2.3" },
      "node_modules/@team/core": { version: "1.2.4" },
      "node_modules/direct": { version: "1.2.3", resolved: url },
      "node_modules/bundled": { version: "1.2.3", inBundle: true },
      "node_modules/ws": { link: true, resolved: "packages/ws" }
    } },
    "App.yaml": { lockfileVersion: "9.0", importers: { ".": { dependencies: {
      compat: { specifier: "npm:@team/core@^1", version: "@team/core@1.2.3(peer@2.0.0)" },
      ws: { specifier: "workspace:*", version: "link:../ws" }
    } } }, packages: { "@team/core@1.2.3": {}, "leaf@3.0.0": {} }, snapshots: {
      "@team/core@1.2.3(peer@2.0.0)": { dependencies: { leaf: "3.0.0" } },
      "@team/core@1.2.3(peer@3.0.0)": {}
    } },
    "Legacy.json": { lockfileVersion: 1, dependencies: {
      ui: { version: "2.0.0", requires: { old: "npm:@team/core@1" } }, old: { version: "npm:@team/core@1.2.3" }
    } },
    "Empty.json": { lockfileVersion: 2, packages: {}, dependencies: {} }
  });
  expect(unknown).toEqual([]);
  expect(used).toEqual(new Map([
    ["@team/core@1.2.3", new Set(["Web", "App", "Legacy"])],
    ["@team/core@1.2.4", new Set(["Web"])], ["ui@2.0.0", new Set(["Web", "Legacy"])],
    ["leaf@3.0.0", new Set(["App"])]
  ]));
  expect([...used.get("@team/core@1.2.3")!]).toEqual(["Web", "App", "Legacy"]);
});

it("keeps valid results after unknown projects without exposing paths or counting a partial lock", async () => {
  expect(await projects({
    "Missing.json": undefined,
    "Invalid.json": { lockfileVersion: 3, packages: {
      "node_modules/good": { version: "1.0.0" }, "node_modules/bad": { version: "^1" }
    } },
    "Partial.yml": { lockfileVersion: 9, importers: { ".": { dependencies: { missing: "1.0.0" } } },
      packages: { "other@1.0.0": {} } },
    "Unsupported.lock": {},
    "Last.json": { lockfileVersion: 2, packages: { "node_modules/ok": { version: "1.2.3" } } }
  })).toEqual({ used: new Map([["ok@1.2.3", new Set(["Last"])]]),
    unknown: ["Missing", "Invalid", "Partial", "Unsupported"] });
});

it("requires unambiguous resolutions for pruning while preserving ordinary inspection", async () => {
  const locks = {
    "Legacy.json": { lockfileVersion: 1, dependencies: { ui: { version: "1.0.0", requires: { omitted: "*" } } } },
    "Fallback.json": { lockfileVersion: 2, packages: { "": { dependencies: { absent: "^1" } } }, dependencies: {} },
    "Conflict.json": { lockfileVersion: 2, packages: {}, dependencies: { ui: { version: "1.0.0" } } },
    "Alias.yaml": { lockfileVersion: 9, importers: { ".": { dependencies: {
      alternate: { specifier: "npm:real@^1", version: "alternate@1.2.3" }
    } } }, packages: { "alternate@1.2.3": {} } },
    "Mixed.json": { lockfileVersion: 3, packages: {
      "": { dependencies: { shared: "^1" } },
      "node_modules/ui": { version: "2.0.0", dependencies: { shared: "https://example.test/pkg.tgz" } },
      "node_modules/shared": { version: "1.0.0" }
    } }
  };
  for (const [file, value] of Object.entries(locks)) {
    expect(() => parseInspectionLock(file, JSON.stringify(value))).not.toThrow();
  }
  expect(await projects(locks)).toEqual({ used: new Map(), unknown: ["Legacy", "Fallback", "Conflict", "Alias", "Mixed"] });
});

it("rejects missing or conflicting references only when selecting cache entries for removal", async () => {
  const hash = Buffer.alloc(64).toString("base64url") + ".tgz";
  const url = "https://gate.example/core/-/miopa-local/1.2.3/" + hash;
  const packages = { "node_modules/ui": { version: "2.0.0" } };
  const core = { version: "1.2.3" };
  const alias = { version: "2.0.0", dependencies: { core: "npm:real@1" } };
  const root = { dependencies: { core: "1.2.3" } };
  const redirect = { version: "1.2.3", resolution: { tarball: "https://other.example/core.tgz" } };
  const locks = {
    "Omitted.json": { lockfileVersion: 2, packages, dependencies: {
      ui: { version: "2.0.0", dependencies: { core } }
    } },
    "OmittedUrl.json": { lockfileVersion: 2, packages, dependencies: { core: { version: url } } },
    "StaleUrl.json": { lockfileVersion: 2, packages: {
      "": { dependencies: { core: redirect.resolution.tarball } },
      "node_modules/core": { ...core, resolved: redirect.resolution.tarball }
    }, dependencies: { core: { version: url } } },
    "Stale.json": { lockfileVersion: 2, packages, dependencies: { ui: { version: "1.0.0" } } },
    "Shared.json": { lockfileVersion: 3, packages: {
      "": root, "node_modules/core": core, "node_modules/ui": alias
    } },
    "Reversed.json": { lockfileVersion: 2, packages: {
      "node_modules/ui": alias, "node_modules/core": core, "": root
    } },
    "Optional.json": { lockfileVersion: 3, packages: { "": { optionalDependencies: { core: url } } } },
    "Tarball.json": { lockfileVersion: 3, packages: {
      "": { optionalDependencies: { core: "https://gate.example/core/-/core-1.2.3.tgz" } }
    } },
    "Redirect.yaml": { lockfileVersion: 9, importers: { ".": { dependencies: {
      core: { specifier: url, version: url }
    } } }, packages: { ["core@" + url]: redirect } },
    "Specifier.yaml": { lockfileVersion: 9, importers: { ".": { dependencies: {
      core: { specifier: url, version: "1.2.3" }
    } } }, packages: { "core@1.2.3": redirect } },
    "Transitive.yaml": { lockfileVersion: 9, packages: { "ui@2.0.0": {}, ["core@" + url]: redirect },
      snapshots: { "ui@2.0.0": { dependencies: { core: url } }, ["core@" + url]: {} } }
  };
  for (const [file, value] of Object.entries(locks)) {
    expect(() => parseInspectionLock(file, JSON.stringify(value))).not.toThrow();
  }
  expect(await projects(locks)).toEqual({ used: new Map(), unknown: [
    "Omitted", "OmittedUrl", "StaleUrl", "Stale", "Shared", "Reversed", "Optional", "Tarball",
    "Redirect", "Specifier", "Transitive"
  ] });
});

it("matches legacy npm records by release across workspace links and repeated aliases", async () => {
  const dependencies = { compat: "npm:core@1" };
  expect(await projects({
    "Web.json": { lockfileVersion: 2, packages: {
      "": { dependencies, optionalDependencies: { missing: "^2" } },
      "node_modules/compat": { name: "core", version: "1.2.3" },
      "node_modules/ws": { link: true, resolved: "packages/ws" },
      "packages/ws": { dependencies: { ...dependencies, ui: "2" } },
      "packages/ws/node_modules/ui": { version: "2.0.0" }
    }, dependencies: {
      compat: { version: "npm:core@1.2.3" },
      ws: { version: "file:packages/ws", dependencies: { ui: { version: "2.0.0" } } }
    } }
  })).toEqual({ used: new Map([["core@1.2.3", new Set(["Web"])], ["ui@2.0.0", new Set(["Web"])]]), unknown: [] });
});

it("accepts alternate hosts when every recorded URL identifies the same archive", async () => {
  const request = "https://gate.example/core/-/core-1.2.3.tgz";
  const resolved = "https://mirror.example/core/-/core-1.2.3.tgz";
  expect(await projects({
    "Npm.json": { lockfileVersion: 2, packages: {
      "": { dependencies: { core: request } }, "node_modules/core": { version: "1.2.3", resolved }
    }, dependencies: { core: { version: request } } },
    "Pnpm.yaml": { lockfileVersion: 9, importers: { ".": { dependencies: {
      core: { specifier: request, version: request }
    } } }, packages: { ["core@" + request]: { version: "1.2.3", resolution: { tarball: resolved } } } }
  })).toEqual({ used: new Map([["core@1.2.3", new Set(["Npm", "Pnpm"])]]), unknown: [] });
});

it("protects the matching release even when the lock records build metadata", async () => {
  expect(await projects({
    "Build.json": { lockfileVersion: 3, packages: { "node_modules/ui": { version: "1.2.3+build.4" } } }
  })).toEqual({ used: new Map([["ui@1.2.3", new Set(["Build"])]]), unknown: [] });
});

it("protects explicit Miopa URLs by the requested package, including aliases and legacy hash URLs", async () => {
  const hash = Buffer.alloc(64).toString("base64url") + ".tgz";
  const url = "http://127.0.0.1:4873/@team/core/-/miopa-local/1.2.3/" + hash;
  const legacy = "https://gate.example/@team%2Fcore/-/miopa-local/" + hash;
  expect(await projects({
    "Npm.json": { lockfileVersion: 3, packages: {
      "": { dependencies: { "@team/core": url } },
      "node_modules/@team/core": { version: "1.2.3", resolved: url }
    } },
    "Pnpm.yaml": { lockfileVersion: 9, importers: { ".": { dependencies: {
      "@team/core": { specifier: url, version: url }
    } } }, packages: { ["@team/core@" + url]: { version: "1.2.3", resolution: { tarball: url } } } },
    "Alias.json": { lockfileVersion: 2, packages: {
      "": { dependencies: { renamed: legacy } },
      "node_modules/renamed": { version: "1.2.3", resolved: legacy }
    } },
    "Legacy.json": { lockfileVersion: 1, dependencies: { renamed: { version: url } } }
  })).toEqual({ used: new Map([["@team/core@1.2.3", new Set(["Npm", "Pnpm", "Alias", "Legacy"])]]), unknown: [] });
});

it("does not infer a Miopa version from ambiguous or incomplete direct URLs", async () => {
  const hash = Buffer.alloc(64).toString("base64url") + ".tgz";
  const base = "https://gate.example/core/-/miopa-local/";
  const direct = (url: string, version: string) => ({ lockfileVersion: 3, packages: {
    "": { dependencies: { alias: url } }, "node_modules/sibling": { version: "2.0.0" },
    "node_modules/alias": { version, resolved: url }
  } });
  expect(await projects({
    "Conflict.json": direct(base + "1.0.0/" + hash, "1.2.3"),
    "Legacy.json": { lockfileVersion: 1, dependencies: { alias: { version: base + hash } } },
    "Invalid.json": direct(base + "1.2.3/private.tgz", "1.2.3"),
    "Redirect.json": { lockfileVersion: 3, packages: {
      "": { dependencies: { alias: base + "1.2.3/" + hash } },
      "node_modules/alias": { version: "1.2.3", resolved: "https://elsewhere.example/core.tgz" }
    } }
  })).toEqual({ used: new Map(), unknown: ["Conflict", "Legacy", "Invalid", "Redirect"] });
});

it("rejects an invalid project list before trying any lockfiles", async () => {
  await writeFile(list, JSON.stringify({ projects: [
    { name: "App", lockfile: "../missing.json" }, { name: "app", lockfile: "other.yaml" }
  ] }));
  await expect(cacheProjects(list)).rejects.toThrow();
});
