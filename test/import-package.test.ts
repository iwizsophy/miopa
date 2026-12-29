import { mkdir, mkdtemp, readFile, readdir, rename, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { create } from "tar";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { resolveStartCommandOptions } from "../src/config";
import { runImport } from "../src/import-package";
import { readImportedArchives } from "../src/import-store";
import { createServer } from "../src/server";

vi.mock("node:fs/promises", async (original) => {
  const fs = await original<typeof import("node:fs/promises")>();
  return { ...fs, rename: vi.fn(fs.rename), writeFile: vi.fn(fs.writeFile) };
});

describe("local package imports", () => {
  let root: string;
  let gate: string;
  let store: string;
  let config: string;
  beforeEach(async () => {
    root = await mkdtemp(path.join(os.tmpdir(), "miopa-import-"));
    gate = path.join(root, "gate");
    await mkdir(gate);
    config = path.join(gate, "miopa.config.json");
    store = config + ".imports";
    vi.spyOn(os, "homedir").mockReturnValue(root);
    for (const key of ["MIOPA_CONFIG", "MIOPA_LOCAL_DIR", "MIOPA_UPSTREAM_REGISTRY"]) vi.stubEnv(key, undefined);
  });
  afterEach(async () => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    await rm(root, { recursive: true, force: true });
  });
  async function pack(name = "@team/tool", version = "1.0.0", description = "original") {
    const cwd = await mkdtemp(path.join(root, "input-"));
    await mkdir(path.join(cwd, "package"));
    await writeFile(path.join(cwd, "package/package.json"), JSON.stringify({ name, version, description }));
    const file = path.join(cwd, "renamed.tgz");
    await create({ cwd, gzip: true, file, portable: true }, ["package/package.json"]);
    return file;
  }
  const start = async (mode = "through") => createServer(await resolveStartCommandOptions(["--mode", mode], gate));

  it.each(["through", "record", "enforce"])("serves only registered local versions in %s, with no upstream requests", async mode => {
    const file = await pack("@Team/Tool", "v1.0.0+build.5");
    const upstream = vi.fn(() => { throw new Error("Unexpected upstream request"); });
    vi.stubGlobal("fetch", upstream);
    expect(await runImport([file], gate)).toMatchObject({ created: true, name: "@team/tool", version: "1.0.0" });
    expect(await runImport([file], gate)).toMatchObject({ created: false });
    const bytes = await readFile(file);
    await rm(file);
    await writeFile(path.join(gate, "miopa.allowlist.json"), '{"packages":{}}');
    const app = await start(mode);
    try {
      const meta = (await app.inject("/@team%2ftool")).json();
      expect(Object.keys(meta.versions)).toEqual(["1.0.0"]);
      expect(meta.versions["1.0.0"]).toMatchObject({ name: meta.name, version: "1.0.0" });
      const url = new URL(meta.versions["1.0.0"].dist.tarball).pathname;
      expect((await app.inject(url)).rawPayload).toEqual(bytes);
      expect((await app.inject({ method: "HEAD", url })).statusCode).toBe(200);
      expect((await app.inject("/@team/tool/-/tool-9.0.0.tgz")).statusCode).toBe(404);
      expect(upstream).not.toHaveBeenCalled();
    } finally { await app.close(); }
  });

  it("publishes only complete registrations and lets an interrupted operation be retried", async () => {
    const file = await pack();
    vi.mocked(rename).mockRejectedValueOnce(new Error("rename failed"));
    await expect(runImport([file], gate)).rejects.toThrow("rename failed");
    expect(await readdir(store)).toEqual([]);
    const pending = path.join(store, ".pending-interrupted");
    await mkdir(pending);
    await writeFile(path.join(pending, "package.tar.gz"), "unfinished");
    expect(await readImportedArchives(store)).toEqual([]);
    expect((await runImport([file], gate)).created).toBe(true);
    expect(await readImportedArchives(store)).toHaveLength(1);
  });

  it("keeps simultaneous retries, differing versions and competing uploads consistent", async () => {
    const one = await pack();
    const two = await pack("@team/tool", "2.0.0");
    const race = await Promise.all([one, two, one, two].map(file => runImport([file], gate)));
    expect(race.filter(result => result.created)).toHaveLength(2);
    const alternatives = await Promise.all([pack("third"), pack("third", "v1.0.0+different", "different")]);
    const results = await Promise.allSettled(alternatives.map(file => runImport([file], gate)));
    expect(results.filter(result => result.status === "fulfilled")).toHaveLength(1);
    expect(results.find(result => result.status === "rejected")?.reason.message).toMatch(/Conflicting bytes for third@1.0.0/);
    expect(await readImportedArchives(store)).toHaveLength(3);
    expect((await readdir(store)).every(name => !name.startsWith(".pending-"))).toBe(true);
  });

  it("keeps the last committed version available when writing a new registration fails", async () => {
    const first = await pack();
    const next = await pack("@team/tool", "2.0.0");
    await runImport([first], gate);
    const fs = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");
    vi.mocked(writeFile).mockImplementationOnce(fs.writeFile).mockRejectedValueOnce(new Error("No space for registration"));
    await expect(runImport([next], gate)).rejects.toThrow("No space for registration");
    expect(await readdir(store)).toHaveLength(1);
    const app = await start();
    try {
      const metadata = (await app.inject("/@team/tool")).json();
      expect(Object.keys(metadata.versions)).toEqual(["1.0.0"]);
      const url = new URL(metadata.versions["1.0.0"].dist.tarball).pathname;
      expect((await app.inject(url)).rawPayload).toEqual(await readFile(first));
    } finally { await app.close(); }
    expect((await runImport([next], gate)).created).toBe(true);
  });

  it("applies new versions on restart and rejects stored archive changes during serving, re-import and restart", async () => {
    const input = await pack();
    await runImport([input], gate);
    const app = await start();
    try {
      await runImport([await pack("@team/tool", "2.0.0")], gate);
      const initial = (await app.inject("/@team/tool")).json();
      expect(Object.keys(initial.versions)).toEqual(["1.0.0"]);
      const changed = await start();
      try { expect((await changed.inject("/@team/tool")).json()["dist-tags"].latest).toBe("2.0.0"); }
      finally { await changed.close(); }
      const entry = (await readImportedArchives(store)).find(item => item.version === "1.0.0")!;
      await writeFile(entry.file, await readFile(await pack("@team/tool", "1.0.0", "replacement")));
      expect((await app.inject(new URL(initial.versions["1.0.0"].dist.tarball).pathname)).statusCode).toBe(502);
      await expect(runImport([input], gate)).rejects.toThrow("Stored archive has changed");
      await expect(start()).rejects.toThrow("does not match the registration");
      await rm(entry.file);
      await expect(start()).rejects.toThrow("Cannot index");
    } finally { await app.close(); }
  });

  it("respects exact, scoped and server-side npm registry assignments at import and startup", async () => {
    const file = await pack();
    const registry = "https://internal.example.test/npm/";
    for (const selector of ["@team/tool", "@team/*"]) {
      const original = JSON.stringify({ packageSources: { [selector]: registry } });
      await writeFile(config, original);
      await expect(runImport([file], gate)).rejects.toThrow(selector + " -> " + registry);
      expect(await readFile(config, "utf8")).toBe(original);
      expect(await readImportedArchives(store)).toEqual([]);
    }
    await writeFile(config, "{}");
    await writeFile(path.join(gate, ".npmrc"), "@team:registry=" + registry);
    await expect(runImport([file], gate)).rejects.toThrow("@team:registry");
    await writeFile(path.join(gate, ".npmrc"), "@Team:registry=" + registry);
    await expect(runImport([file], gate)).rejects.toThrow(registry);
    await writeFile(config, JSON.stringify({ packageSources: { "@team/*": registry, "@team/tool": "local" } }));
    expect((await runImport([file], gate)).created).toBe(true);
    await writeFile(config, JSON.stringify({ packageSources: { "@team/*": registry } }));
    await expect(start()).rejects.toThrow("@team/* -> " + registry);
    await writeFile(config, "{}");
    await expect(start()).rejects.toThrow(registry);
  });

  it("leaves no registration when a GitHub rule requires proof for the package name", async () => {
    const rule = { repository: "example/tool", assetPattern: "tool-*.tgz", versionRange: "1.x", requireAttestation: true };
    await writeFile(config, JSON.stringify({ githubReleases: { "@team/tool": rule } }));
    const upstream = vi.fn(() => { throw new Error("Unexpected network request"); });
    vi.stubGlobal("fetch", upstream);
    for (const version of ["1.0.0", "2.0.0"]) {
      const input = await pack("@Team/Tool", version);
      await expect(runImport([input], gate)).rejects.toThrow("requiring GitHub release attestations: @team/tool");
    }
    await expect(readdir(store)).rejects.toHaveProperty("code", "ENOENT");
    expect(upstream).not.toHaveBeenCalled();
    expect(await runImport([await pack("@team/other")], gate)).toMatchObject({ created: true, name: "@team/other" });
  });

  it("checks loose archives for conflicts and isolates registrations for different config files", async () => {
    const file = await pack();
    const loose = path.join(gate, "vendor");
    await mkdir(loose);
    const looseFile = path.join(loose, "unrelated-filename.tgz");
    await writeFile(looseFile, await readFile(await pack("@team/tool", "1.0.0", "other")));
    await expect(runImport(["--local-dir", loose, file], gate)).rejects.toThrow("Conflicting bytes");
    expect(await readImportedArchives(store)).toEqual([]);
    await writeFile(looseFile, await readFile(file));
    await writeFile(config, '{"localDir":"vendor"}');
    expect((await runImport([file], gate)).created).toBe(true);
    await rm(looseFile);
    const alternate = path.join(gate, "alternate.json");
    await writeFile(alternate, '{"localDir":"."}');
    vi.stubEnv("MIOPA_CONFIG", alternate);
    vi.stubGlobal("fetch", vi.fn(async () => new Response(null, { status: 404 })));
    const app = await start();
    try { expect((await app.inject("/@team/tool")).statusCode).toBe(404); }
    finally { await app.close(); }
    expect((await runImport(["--config", config, file], gate)).created).toBe(false);
    expect((await runImport([file], gate)).importDirectory).toBe(alternate + ".imports");
  });

  it("rejects invalid inputs and malformed registrations without partially registering a package", async () => {
    const bad = path.join(root, "bad.tgz");
    await writeFile(bad, "not an archive");
    for (const args of [[], ["tool.zip"], [bad], [bad, bad], [bad, "--bad"], [bad, "--config", "one", "--config", "two"],
      [await pack("-")], [await pack("bad/name")], [await pack("tool", "bad")]]) {
      await expect(runImport(args, gate)).rejects.toThrow();
    }
    expect(await readImportedArchives(store)).toEqual([]);
    const good = await pack();
    await runImport([good], gate);
    const [entry] = await readImportedArchives(store);
    const record = path.join(path.dirname(entry.file), "registration.json");
    const saved = JSON.parse(await readFile(record, "utf8"));
    for (const change of [{ name: "wrong" }, { name: null }, { name: "@Team/Tool" }, { name: "-" },
      { version: "1" }, { version: null }, { integrity: null }, { integrity: "" }]) {
      await writeFile(record, JSON.stringify({ ...saved, ...change }));
      await expect(start()).rejects.toThrow("Invalid local registration");
    }
    await rm(record);
    await expect(start()).rejects.toThrow("Cannot read local registration");
  });

  it("rejects archive names that npm cannot request before publishing any registration", async () => {
    for (const name of ["node_modules", "favicon.ico", "_internal", "@team/.hidden"]) {
      const input = await pack(name);
      await expect(runImport([input], gate)).rejects.toThrow("Invalid npm package name");
    }
    expect(await readImportedArchives(store)).toEqual([]);
    expect((await runImport([await pack("@team/_internal")], gate)).created).toBe(true);
  });

  it("checks earlier registrations against loose archives before committing another version", async () => {
    const original = await pack();
    await runImport([original], gate);
    const vendor = path.join(gate, "vendor");
    await mkdir(vendor);
    await writeFile(config, JSON.stringify({ localDir: "vendor" }));
    const looseFile = path.join(vendor, "delivery.tgz");
    await writeFile(looseFile, await readFile(await pack("@team/tool", "1.0.0", "different")));
    const next = await pack("@team/tool", "2.0.0");
    await expect(runImport([next], gate)).rejects.toThrow("Conflicting bytes for @team/tool@1.0.0");
    expect((await readImportedArchives(store)).map(entry => entry.version)).toEqual(["1.0.0"]);
    await writeFile(looseFile, await readFile(original));
    expect((await runImport([next], gate)).created).toBe(true);
    const app = await start();
    try {
      expect(Object.keys((await app.inject("/@team/tool")).json().versions).sort()).toEqual(["1.0.0", "2.0.0"]);
    } finally { await app.close(); }
  });

  it("rejects a damaged registration directory before registering or starting", async () => {
    const input = await pack();
    await mkdir(store);
    await writeFile(path.join(store, "unexpected"), "broken");
    await expect(runImport([input], gate)).rejects.toThrow("Unexpected entry");
    await expect(start()).rejects.toThrow("Unexpected entry");
    expect(await readdir(store)).toEqual(["unexpected"]);
  });

  it("excludes incomplete registrations even when the loose directory contains the store", async () => {
    const input = await pack();
    const pending = path.join(store, ".pending-stopped");
    await mkdir(pending, { recursive: true });
    await writeFile(path.join(pending, "partial.tgz"), "incomplete");
    for (const localDir of [".", store, pending]) {
      await writeFile(config, JSON.stringify({ localDir }));
      await runImport([input], gate);
      const app = await start();
      try { expect(Object.keys((await app.inject("/@team/tool")).json().versions)).toEqual(["1.0.0"]); }
      finally { await app.close(); }
    }
  });

  it("does not follow linked input archives, registration directories or records", async () => {
    const file = await pack();
    const alias = path.join(root, "alias.tgz");
    // Windows can create directory junctions without the file symlink privilege.
    const linkToFile = (target: string, link: string) => process.platform === "win32"
      ? symlink(path.dirname(target), link, "junction") : symlink(target, link, "file");
    await linkToFile(file, alias);
    await expect(runImport([alias], gate)).rejects.toThrow("regular file");
    await symlink(path.dirname(file), store, "junction");
    await expect(runImport([file], gate)).rejects.toThrow("regular directory");
    await rm(store);
    await runImport([file], gate);
    const [entry] = await readImportedArchives(store);
    const record = path.join(path.dirname(entry.file), "registration.json");
    const moved = path.join(root, "moved.json");
    await rename(record, moved);
    await linkToFile(moved, record);
    await expect(start()).rejects.toThrow("Cannot read local registration");
  });
});
