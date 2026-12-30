import { createHash } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import { describe, expect, it, onTestFinished } from "vitest";
import { stringify } from "yaml";
import { cacheProjects } from "../src/cache-projects";
import { invalidLockfile, parseInspectionLock, type LockEdge } from "../src/inspection-lock";
import { compatibleLockIntegrity, matchesLockIntegrity, proposalIntegrity } from "../src/lock-integrity";
import { pinCandidates } from "../src/lockfile";
import { pnpmDocuments } from "../src/pnpm-lock";
import { policyImpact } from "../src/policy-impact";
import { references } from "../src/release-recovery";

const file = "pnpm-lock.yaml";
const version = "1.0.0";
const boot = {
  lockfileVersion: "9.0",
  importers: { ".": {
    configDependencies: { config: { specifier: "npm:@team/config@^1", version: "@team/config@1.0.0" } },
    packageManagerDependencies: { pnpm: { specifier: "12.23.0", version: "12.23.0" } }
  } },
  packages: { "@team/config@1.0.0": {}, "pnpm@12.23.0": {}, "@pnpm/exe.win32-x64@12.23.0": {} },
  snapshots: {
    "@team/config@1.0.0": {}, "pnpm@12.23.0": { optionalDependencies: { "@pnpm/exe.win32-x64": "12.23.0" } },
    "@pnpm/exe.win32-x64@12.23.0": { optional: true }
  }
};
const project = {
  lockfileVersion: "9.0",
  importers: { ".": {}, "apps/web": { dependencies: { app: { specifier: "^1", version } } } },
  packages: { "app@1.0.0": {} },
  snapshots: { "app@1.0.0": {} }
};
const stream = (...parts: unknown[]) => parts.map(part => "---\n" + stringify(part)).join("");

describe("pnpm mapping keys", () => {
  it.each([
    'extra: [{ name: A, "na\\u006de": SECRET }]',
    'extra:\n  entry:\n    resolution: one\n    "resolution": SECRET',
    'extra: {1: one, 01: SECRET}',
    'extra: {true: one, TRUE: SECRET}',
    'extra: {null: one, ~: SECRET}',
    'extra: {1: one, "1": SECRET}',
    'extra: {true: one, "true": SECRET}',
    'extra: {null: one, "": SECRET}',
    'field: &name resolution\nextra: {resolution: one, *name : SECRET}'
  ])("rejects duplicate scalar keys before converting nested mappings to objects (%s)", entry => {
    expect(() => pnpmDocuments("lockfileVersion: 9\n" + entry)).toThrow(/^Invalid YAML in pnpm-lock.yaml\.$/);
  });

  it.each(["extra: {[one, two]: value}", "field: &key [one, two]\nextra: {*key : value}"])(
    "rejects collection keys before conversion (%s)", entry => {
      expect(() => pnpmDocuments("lockfileVersion: 9\n" + entry)).toThrow(/^Invalid YAML in pnpm-lock.yaml\.$/);
    });

  it("keeps distinct scalar aliases and shared values", () => {
    const [doc] = pnpmDocuments("lockfileVersion: 9\nfield: &name resolution\nextra: {*name : &v 1, other: *v}");
    expect(doc.lock.extra).toEqual({ resolution: 1, other: 1 });
  });

  it("checks even the last key of a large mapping and keeps different maps independent", () => {
    const packages = Array.from({ length: 2000 }, (_, i) => "  pkg-" + i + "@1.0.0: {}").join("\n");
    const content = "lockfileVersion: 9\npackages:\n" + packages + "\nsnapshots:\n" + packages + "\n";
    const [doc] = pnpmDocuments(content);
    expect(Object.keys(doc.lock.packages as object)).toHaveLength(2000);
    expect(doc.lock.snapshots).toEqual(doc.lock.packages);
    expect(() => pnpmDocuments(content + "  'pkg-0@1.0.0': {}\n")).toThrow(/Invalid YAML/);
  });
});

describe("pnpm 12 boot and project documents", () => {
  it("reads both direct groups, aliases, optional binaries and workspace dependencies", () => {
    const content = "\uFEFF# lockfile\n" + stream(boot, project).replaceAll("\n", "\r\n");
    expect(parseInspectionLock(file, content)).toMatchObject([
      { name: "@team/config", alias: "config", direct: true, pnpmBoot: true },
      { name: "pnpm", version: "12.23.0", direct: true, pnpmBoot: true },
      { name: "@pnpm/exe.win32-x64", version: "12.23.0", direct: false, pnpmBoot: true },
      { name: "app", version, direct: true }
    ]);
    expect(parseInspectionLock(file, stream(boot, { lockfileVersion: 9, importers: { ".": {} } })))
      .toHaveLength(3);
  });

  it("compares hashes only for the same bytes and never pins a tar hash as a .tgz", async () => {
    // pnpm 12.23.0 writes the config package's .tgz digest in the boot
    // document even when the same project's lockfile.integrityTarget is tar.
    const tar = Buffer.from("package contents");
    const tgz = gzipSync(tar);
    const sri = (bytes: Buffer, algorithm = "sha512") => algorithm + "-" + createHash(algorithm).update(bytes).digest("base64");
    const packages = (integrity: string) => ({ "app@1.0.0": { resolution: { integrity } } });
    const config = { lockfileVersion: "9.0", importers: { ".": { configDependencies: { app: version } } },
      packages: packages(sri(tgz)), snapshots: project.snapshots };
    const app = { ...project, settings: { integrityTarget: "tar" }, packages: packages(sri(tar)) };
    const rows = parseInspectionLock(file, stream(config, app), "generation");
    const pins = pinCandidates();
    pins.add(rows.slice(1));
    expect(pins.versions.get("app")).toEqual(new Set([version]));
    expect(pins.integrities.size).toBe(0);
    pins.add(rows);
    expect(pins.integrities.get("app@1.0.0")).toBe(sri(tgz));
    expect(() => pins.add(parseInspectionLock(file, stream({ ...app, packages: packages(sri(tgz)) }))))
      .toThrow("Conflicting lockfile integrity");
    expect(() => pins.add(parseInspectionLock(file, stream({ ...app, packages: packages("sha512-invalid") }))))
      .toThrow("Invalid lockfile integrity");

    const digest = "sha256:" + createHash("sha256").update(tgz).digest("hex");
    const hash = createHash("sha512").update(tgz).digest("base64url");
    const matches = await proposalIntegrity(tgz, digest, sri(tgz));
    for (const row of rows) {
      expect(compatibleLockIntegrity(row.integrity!, digest, hash)).toBe(true);
      expect(matches(row.integrity!)).toBe(true);
      expect(await matchesLockIntegrity(tgz, row.integrity!)).toBe(true);
    }
    expect(await matchesLockIntegrity(gzipSync(tar, { level: 1 }), rows[1].integrity!)).toBe(true);
    expect(await matchesLockIntegrity(gzipSync(Buffer.from("different")), rows[1].integrity!)).toBe(false);
    expect(await matchesLockIntegrity(tar, rows[1].integrity!)).toBe(false);
    expect(matches({ tar: sri(tgz) })).toBe(false);
    expect(matches({ tar: "unknown-digest" })).toBe(false);
    expect(compatibleLockIntegrity({ tar: sri(tar, "sha256") }, digest, hash)).toBe(true);
    expect(compatibleLockIntegrity({ tar: "sha512-invalid" }, digest, hash)).toBe(false);
  });

  it("keeps both policy outcomes when only one document can confirm a .tgz pin", async () => {
    const dir = await mkdtemp(join(tmpdir(), "miopa-pnpm-"));
    onTestFinished(() => rm(dir, { force: true, recursive: true }));
    const lock = join(dir, file);
    const integrity = "sha512-" + createHash("sha512").update("tgz").digest("base64");
    const tar = "sha512-" + createHash("sha512").update("tar").digest("base64");
    const config = { ...project, importers: { ".": { configDependencies: { app: version } } },
      packages: { "app@1.0.0": { resolution: { integrity } } } };
    const app = { ...project, settings: { integrityTarget: "tar" },
      packages: { "app@1.0.0": { resolution: { integrity: tar } } } };
    await writeFile(lock, stream(config, app));
    const changes = await policyImpact(lock, undefined, { schemaVersion: 1, revision: 1,
      allowlist: { packages: { app: { generated: [{ kind: "pin", value: version, integrity }] } } } });
    expect(changes.map(change => change.after).sort()).toEqual(["ALLOW pinned", "REVIEW integrity"]);
  });

  it("uses tar hashes for registry revisions even under the default resource setting", () => {
    for (const revision of [0, 1]) {
      const packages = { "app@1.0.0": { resolution: { integrity: "sha512-value", revision } } };
      const rows = parseInspectionLock(file, stream(boot, { ...project, settings: { integrityTarget: "resource" }, packages }));
      expect(rows.at(-1)?.integrity).toEqual({ tar: "sha512-value" });
    }
  });

  it("keeps single documents with YAML markers and literal separators intact", () => {
    const content = "---\n# lockfile\nnote: |\n  ---\n" + stringify(project) + "...\n";
    expect(parseInspectionLock(file, content)).toEqual(parseInspectionLock(file, stringify(project)));
  });

  it("does not splice two identical peer contexts into one dependency path", () => {
    const graph = (root: string, leaf: string, group: string) => ({
      lockfileVersion: "9.0",
      importers: { ".": { [group]: { [root]: { specifier: "^1", version } } } },
      packages: { [root + "@1.0.0"]: {}, "shared@1.0.0": {}, [leaf + "@1.0.0"]: {} },
      snapshots: {
        [root + "@1.0.0"]: { dependencies: { shared: "1.0.0(peer@1.0.0)" } },
        "shared@1.0.0(peer@1.0.0)": { dependencies: { [leaf]: version } }
      }
    });
    const edges: LockEdge[] = [];
    const rows = parseInspectionLock(file, stream(graph("plugin", "first", "configDependencies"),
      graph("app", "last", "dependencies")), "inspection", edges);
    for (const [root, leaf] of [["plugin", "first"], ["app", "last"]]) {
      expect(references(rows.filter(row => row.name === leaf), edges))
        .toEqual([{ dependencyPath: [root + "@1.0.0", "shared@1.0.0", leaf + "@1.0.0"] }]);
    }
  });

  it("protects both inventories in cache cleanup and shared policy changes", async () => {
    const dir = await mkdtemp(join(tmpdir(), "miopa-pnpm-"));
    onTestFinished(() => rm(dir, { force: true, recursive: true }));
    const list = join(dir, "projects.json");
    const lock = join(dir, file);
    await writeFile(list, JSON.stringify({ projects: [{ name: "web", lockfile: file }] }));
    await writeFile(lock, stream(boot, project));
    const { used, unknown } = await cacheProjects(list);
    expect(unknown).toEqual([]);
    expect([...used.keys()].sort()).toEqual(["@pnpm/exe.win32-x64@12.23.0", "@team/config@1.0.0", "app@1.0.0", "pnpm@12.23.0"]);
    const changes = await policyImpact(lock, undefined, { schemaVersion: 1, revision: 1, allowlist: { packages: {} } });
    expect(changes.map(row => row.name).sort()).toEqual(["@pnpm/exe.win32-x64", "@team/config", "app", "pnpm"]);
    await writeFile(lock, stream(boot, project) + "---\n");
    expect(await cacheProjects(list)).toEqual({ used: new Map(), unknown: ["web"] });
  });

  it.each([
    ["empty stream", "# no entries"],
    ["boot without project", stream(boot)],
    ["wrong order", stream(project, boot)],
    ["two projects", stream(project, project)],
    ["two boot documents", stream(boot, boot)],
    ["trailing empty document", stream(boot, project) + "---\n"],
    ["third document", stream(boot, project, project)],
    ["empty project document", stream(boot, null)],
    ["empty boot document", stream(null, project)],
    ["different versions", stream(boot, { ...project, lockfileVersion: "9.1" })],
    ["legacy pair", stream({ ...boot, lockfileVersion: "6.0" }, { ...project, lockfileVersion: "6.0" })],
    ["unknown integrity target", stream(boot, { ...project, settings: { integrityTarget: "unknown" } })],
    ["invalid revision", stream(boot, { ...project, packages: { "app@1.0.0": { resolution: { revision: -1 } } } })],
    ["missing project importers", stream(boot, { ...project, importers: {} })],
    ["boot without dependency groups", stream({ ...boot, importers: { ".": { configDependencies: {} } } }, project)],
    ["boot group on document root", stream({ ...boot, configDependencies: {} }, project)],
    ["project dependencies on document root", stream(boot, { ...project, dependencies: {} })],
    ["misplaced importer", stream({ ...boot, importers: { other: boot.importers["."] } }, project)],
    ["mixed importer", stream({ ...boot, importers: { ".": { ...boot.importers["."], dependencies: {} } } }, project)],
    ["invalid boot registry", stream({ ...boot, packages: { ...boot.packages,
      "pnpm@12.23.0": { resolution: { registry: "file:///fixture" } } } }, project)],
    ["missing manager resolution", stream({ ...boot, packages: {} }, project)],
    ["bad config reference", stream({ ...boot, importers: { ".": { configDependencies: { config: 42 } } } }, project)],
    ["cross-document resolution", stream(boot, { ...project, packages: {}, snapshots: {},
      importers: { ".": { dependencies: { pnpm: "12.23.0" } } } })],
    ["duplicate key in boot", stream(boot, project).replace("importers:", "lockfileVersion: 9\nimporters:")],
    ["duplicate key in project", stream(boot, project) + "packages: {}\n"],
    ["warning in boot", stream(boot, project).replace("importers:", "note: !unknown SECRET\nimporters:")],
    ["malformed final document", stream(boot, project) + "invalid: [SECRET"],
    ["invalid version in project", stream(boot, { ...project, packages: { "app@1.0.0": {}, "bad@1": {} } })]
  ])("rejects %s without retaining partial graph evidence", (_, text) => {
    const edges: LockEdge[] = [];
    expect(() => parseInspectionLock(file, text, "inspection", edges)).toThrow(new Error(invalidLockfile));
    expect(edges).toEqual([]);
  });
});
