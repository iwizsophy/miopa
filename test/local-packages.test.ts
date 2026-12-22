import { createHash } from "node:crypto";
import { copyFile, link, mkdir, mkdtemp, readFile, realpath, rename, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { gzipSync } from "node:zlib";
import { create } from "tar";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { loadLocalPackages } from "../src/local-packages";
import { createServer } from "../src/server";
import type { MiopaMode } from "../src/types";

describe("local registry packages", () => {
  let root: string;
  let localDir: string;
  let server: Awaited<ReturnType<typeof createServer>> | undefined;

  beforeEach(async () => {
    root = await mkdtemp(path.join(os.tmpdir(), "miopa-archives-"));
    localDir = path.join(root, "vendor");
    await mkdir(localDir);
  });
  afterEach(async () => {
    vi.unstubAllGlobals();
    await server?.close();
    server = undefined;
    await rm(root, { recursive: true, force: true });
  });

  async function archive(manifest: Record<string, unknown>, fileName = "renamed.tgz") {
    const directory = path.join(root, "package");
    await mkdir(directory, { recursive: true });
    await writeFile(path.join(directory, "package.json"), "\uFEFF" + JSON.stringify(manifest));
    const file = path.join(localDir, fileName);
    await create({ cwd: root, file, gzip: true }, ["package/package.json"]);
    return file;
  }

  async function start(mode: MiopaMode, packages = {}) {
    const allowlistPath = path.join(root, "miopa.allowlist.json");
    await writeFile(allowlistPath, JSON.stringify({ packages }));
    server = await createServer({
      cwd: root, configPath: "", host: "127.0.0.1", port: 0, exposeRequestIdHeader: true,
      localDir, mode, allowlistPath, upstreamRegistry: "https://registry.example.test/"
    });
    return server;
  }

  it("merges only visible public versions and serves local bytes for overlapping versions", async () => {
    const manifest = { name: "sample", version: "1.0.0", dependencies: { dep: "^2" } };
    const file = await archive(manifest);
    const bytes = await readFile(file);
    const versions = ["1.0.0", "2.0.0", "3.0.0"].map(version => [version, {
      name: "sample", version, dist: { tarball: `https://registry.example.test/sample/-/sample-${version}.tgz` }
    }]);
    const upstream = vi.fn(async () => Response.json({
      name: "sample", versions: Object.fromEntries(versions),
      "dist-tags": { latest: "3.0.0", legacy: "1.0.0", hidden: "3.0.0" }
    }));
    vi.stubGlobal("fetch", upstream);
    const app = await start("enforce", { sample: { generated: [{ kind: "pin", value: "2.0.0" }] } });
    const response = await app.inject({ url: "/sample", headers: { "if-none-match": '"upstream-only"' } });
    const data = response.json();
    expect(response.headers["cache-control"]).toBe("no-store");
    expect(data["dist-tags"]).toEqual({ latest: "2.0.0", legacy: "1.0.0" });
    expect(Object.keys(data.versions).sort()).toEqual(["1.0.0", "2.0.0"]);
    expect(data.versions["1.0.0"]).toMatchObject({ ...manifest, dist: {
      integrity: `sha512-${createHash("sha512").update(bytes).digest("base64")}`
    } });
    const tarball = new URL(data.versions["1.0.0"].dist.tarball).pathname;
    expect((await app.inject(tarball)).rawPayload).toEqual(bytes);
    const head = await app.inject({ method: "HEAD", url: tarball });
    expect(head.statusCode).toBe(200);
    expect(head.headers["content-length"]).toBe(String(bytes.length));
    expect(head.rawPayload.length).toBe(0);
    expect((await app.inject(tarball.replace(/[^/]+$/, "missing.tgz"))).statusCode).toBe(404);
    await writeFile(file, "changed after startup");
    expect((await app.inject(tarball)).statusCode).toBe(502);
    expect(upstream).toHaveBeenCalledTimes(1);
    expect((await app.inject("/sample/-/sample-1.0.0.tgz")).statusCode).toBe(403);
  });

  it.each(["enforce", "record", "through"] as const)("serves a local prerelease with an unavailable upstream in %s", async mode => {
    await archive({ name: "@team/sample", version: "1.0.0-beta.2" });
    await archive({ name: "@team/sample", version: "1.0.0-beta.10" }, "other.tgz");
    const upstream = vi.fn(async () => { throw new Error("offline"); });
    vi.stubGlobal("fetch", upstream);
    const app = await start(mode);
    const data = (await app.inject("/@team%2fsample")).json();
    expect(data["dist-tags"].latest).toBe("1.0.0-beta.10");
    const tarball = new URL(data.versions["1.0.0-beta.10"].dist.tarball);
    expect((await app.inject(tarball.pathname)).statusCode).toBe(200);
    expect(upstream).toHaveBeenCalledTimes(mode === "enforce" ? 0 : 1);
  });

  const publicVersions = ["1.0.0", "2.0.0", "3.0.0", "4.0.0-beta.1"];
  const allTags = { latest: "3.0.0", next: "4.0.0-beta.1" };
  it.each([
    { policy: "record", mode: "record", manual: [], visible: publicVersions, tags: allTags },
    { policy: "through", mode: "through", manual: [], visible: publicVersions, tags: allTags },
    { policy: "manual pass", mode: "enforce", manual: [{ kind: "pass" }], visible: publicVersions, tags: allTags },
    { policy: "manual range", mode: "enforce", manual: [{ kind: "range", value: ">=1 <3" }],
      visible: ["1.0.0", "2.0.0"], tags: { latest: "2.0.0" } }
  ] as const)("prefers a local copy among the public versions allowed by $policy", async ({ mode, manual, visible, tags }) => {
    const file = await archive({ name: "sample", version: "1.0.0", description: "local copy" });
    const upstream = vi.fn(async () => Response.json({
      name: "sample", "dist-tags": { latest: "1.0.0", next: "4.0.0-beta.1" },
      versions: Object.fromEntries(publicVersions.map(version => [version, {
        name: "sample", version, dist: { tarball: `https://registry.example.test/sample/-/sample-${version}.tgz` }
      }]))
    }));
    vi.stubGlobal("fetch", upstream);
    const app = await start(mode, { sample: { generated: [], manual } });
    const metadata = (await app.inject("/sample")).json();
    expect(metadata["dist-tags"]).toEqual(tags);
    expect(Object.keys(metadata.versions).sort()).toEqual(visible);
    expect(metadata.versions["1.0.0"].description).toBe("local copy");
    expect(new URL(metadata.versions["2.0.0"].dist.tarball).pathname).toBe("/sample/-/sample-2.0.0.tgz");
    expect((await app.inject(new URL(metadata.versions["1.0.0"].dist.tarball).pathname)).rawPayload).toEqual(await readFile(file));
  });

  it("deduplicates identical archives and refuses ambiguous local content", async () => {
    const manifest = { name: "sample", version: "1.0.0" };
    const file = await archive(manifest);
    await copyFile(file, path.join(localDir, "copy.tgz"));
    expect((await loadLocalPackages(localDir)).byPath.size).toBe(1);
    await archive({ ...manifest, description: "different" }, "different.tgz");
    await expect(loadLocalPackages(localDir)).rejects.toThrow(/Conflicting bytes for sample@1\.0\.0/);
  });

  it("uses npm registry versions for metadata and duplicate detection", async () => {
    const file = await archive({ name: "sample", version: "v1.2.3-RC.1+build.2" });
    const app = await start("enforce");
    const metadata = (await app.inject("/sample")).json();
    expect(Object.keys(metadata.versions)).toEqual(["1.2.3-RC.1"]);
    expect(metadata["dist-tags"].latest).toBe("1.2.3-RC.1");
    const record = metadata.versions["1.2.3-RC.1"];
    expect(record.version).toBe("1.2.3-RC.1");
    expect((await app.inject(new URL(record.dist.tarball).pathname)).rawPayload).toEqual(await readFile(file));

    await archive({ name: "sample", version: "1.2.3-RC.1" }, "second.tgz");
    await expect(loadLocalPackages(localDir)).rejects.toThrow("Conflicting bytes for sample@1.2.3-RC.1");
  });

  it("indexes regular archives in subdirectories and ignores directory links and unrelated files", async () => {
    const outside = path.join(root, "other-packages");
    const nested = path.join(localDir, "nested");
    await mkdir(outside);
    await mkdir(nested);
    const other = await archive({ name: "outside", version: "1.0.0" });
    await rename(other, path.join(outside, "other.tgz"));
    await symlink(outside, path.join(localDir, "shortcut"), process.platform === "win32" ? "junction" : "dir");
    await writeFile(path.join(nested, "notes.txt"), "packaging notes");
    await archive({ name: "inside", version: "1.0.0" }, "nested/renamed.TGZ");

    const packages = await loadLocalPackages(localDir);
    expect([...packages.byName.keys()]).toEqual(["inside"]);
    expect(packages.byName.get("inside")?.get("1.0.0")?.file).toBe(await realpath(path.join(nested, "renamed.TGZ")));
  });

  it("serves distinct scopes when archive filenames and package versions match", async () => {
    const scopes = ["@one", "@two"];
    for (const scope of scopes) {
      await mkdir(path.join(localDir, scope));
      await archive({ name: `${scope}/sample`, version: "1.0.0" }, `${scope}/sample.tgz`);
    }
    const upstream = vi.fn();
    vi.stubGlobal("fetch", upstream);
    const app = await start("enforce");
    for (const scope of scopes) {
      const metadata = (await app.inject(`/${scope}%2fsample`)).json();
      const manifest = metadata.versions["1.0.0"];
      expect(manifest.name).toBe(`${scope}/sample`);
      const bytes = await readFile(path.join(localDir, scope, "sample.tgz"));
      const response = await app.inject(new URL(manifest.dist.tarball).pathname);
      expect(response.statusCode).toBe(200);
      expect(response.rawPayload).toEqual(bytes);
    }
    expect(upstream).not.toHaveBeenCalled();
  });

  it("keeps the root manifest when a packed payload contains long paths and nested manifests", async () => {
    const nested = path.join(root, "package", "bundled");
    await mkdir(nested, { recursive: true });
    await writeFile(path.join(nested, "package.json"), JSON.stringify({ name: "bundled", version: "9.0.0" }));
    await writeFile(path.join(nested, "x".repeat(110)), "asset");
    await writeFile(path.join(root, "package", "package.json"), JSON.stringify({ name: "sample", version: "1.0.0" }));
    await create({ cwd: root, file: path.join(localDir, "bundle.tgz"), gzip: true }, ["./package"]);

    const index = await loadLocalPackages(localDir);
    expect([...index.byName.keys()]).toEqual(["sample"]);
    expect([...index.byName.get("sample")!.keys()]).toEqual(["1.0.0"]);
  });

  it.each([
    ["missing", ["package/alternate.json"]],
    ["duplicated", ["package/package.json", "package/package.json"]],
    ["a hard-link entry", ["package/alternate.json", "package/package.json"]]
  ] as const)("rejects an archive whose root manifest is %s", async (_problem, entries) => {
    const directory = path.join(root, "package");
    await mkdir(directory);
    const alternate = path.join(directory, "alternate.json");
    await writeFile(alternate, JSON.stringify({ name: "sample", version: "1.0.0" }));
    await link(alternate, path.join(directory, "package.json"));
    const tarFile = path.join(root, "fixture.tar");
    create({ cwd: root, file: tarFile, sync: true }, [...entries]);
    await writeFile(path.join(localDir, "invalid.tgz"), gzipSync(await readFile(tarFile)));

    await expect(start("through")).rejects.toThrow(/invalid\.tgz.*exactly one regular package\/package\.json/);
  });

  it("keeps an indexed digest until restart and rejects a replaced archive in through mode", async () => {
    const upstream = vi.fn(async () => new Response(null, { status: 404 }));
    vi.stubGlobal("fetch", upstream);
    const manifest = { name: "sample", version: "1.0.0" };
    await archive(manifest);
    const originalServer = await start("through");
    const metadata = (await originalServer.inject("/sample")).json();
    const oldUrl = new URL(metadata.versions["1.0.0"].dist.tarball).pathname;

    const replacement = await archive({ ...manifest, description: "repacked" });
    await archive({ ...manifest, version: "2.0.0" }, "new-version.tgz");
    expect((await originalServer.inject("/sample")).json()).toEqual(metadata);
    const changed = await originalServer.inject(oldUrl);
    expect(changed.statusCode).toBe(502);
    expect(changed.json()).toEqual({
      statusCode: 502, code: "MIOPA_INTEGRITY_MISMATCH", error: "local tarball unavailable",
      message: "Restore the indexed archive or restart Miopa to reindex."
    });
    await originalServer.close();

    const restarted = await start("through");
    const updated = (await restarted.inject("/sample")).json();
    expect(updated["dist-tags"].latest).toBe("2.0.0");
    const newUrl = new URL(updated.versions["1.0.0"].dist.tarball).pathname;
    expect(newUrl).not.toBe(oldUrl);
    expect((await restarted.inject(newUrl)).rawPayload).toEqual(await readFile(replacement));
    const expired = await restarted.inject(oldUrl);
    expect(expired.statusCode).toBe(404);
    expect(expired.json()).toEqual({
      statusCode: 404, code: "MIOPA_LOCAL_TARBALL_NOT_FOUND", error: "not found",
      message: "Local tarball is not in the current index."
    });
    await rm(replacement);
    const deleted = await restarted.inject(newUrl);
    expect(deleted.statusCode).toBe(502);
    expect(deleted.json().code).toBe("MIOPA_INTEGRITY_MISMATCH");
    expect(upstream).toHaveBeenCalledTimes(3);
  });

  it("rejects a download when the indexed directory has been replaced by a link", async () => {
    const directory = path.join(localDir, "originals");
    await mkdir(directory);
    await archive({ name: "sample", version: "1.0.0" }, "originals/file.tgz");
    const app = await start("enforce");
    const metadata = (await app.inject("/sample")).json();
    const url = new URL(metadata.versions["1.0.0"].dist.tarball).pathname;
    const moved = path.join(root, "moved");
    await rename(directory, moved);
    await symlink(moved, directory, process.platform === "win32" ? "junction" : "dir");

    const result = await app.inject(url);
    expect(result.statusCode).toBe(502);
    expect(result.json().code).toBe("MIOPA_INTEGRITY_MISMATCH");
  });

  it.each([
    ["returns HTTP 503", () => new Response(null, { status: 503 })],
    ["returns unreadable JSON", () => new Response("{")],
    ["returns an unusable tarball URL", () => Response.json({
      name: "sample", versions: { "2.0.0": { dist: { tarball: "" } } }, "dist-tags": { latest: "2.0.0" }
    })]
  ] as const)("still serves local bytes when an enabled upstream %s", async (_problem, response) => {
    const file = await archive({ name: "sample", version: "1.0.0" });
    const upstream = vi.fn(async () => response());
    vi.stubGlobal("fetch", upstream);
    const app = await start("enforce", { sample: { manual: [{ kind: "pin", value: "2.0.0" }], generated: [] } });

    const result = await app.inject("/sample");
    expect(result.statusCode).toBe(200);
    const metadata = result.json();
    expect(Object.keys(metadata.versions)).toEqual(["1.0.0"]);
    expect(metadata["dist-tags"]).toEqual({ latest: "1.0.0" });
    const localUrl = new URL(metadata.versions["1.0.0"].dist.tarball).pathname;
    expect((await app.inject(localUrl)).rawPayload).toEqual(await readFile(file));
    expect(upstream).toHaveBeenCalledTimes(1);
  });

  it("serves merged GET and HEAD metadata behind a proxy without reusing upstream validators", async () => {
    const file = await archive({ name: "@team/sample", version: "1.0.0" });
    const bytes = await readFile(file);
    const clientFetch = fetch;
    const upstream = vi.fn<typeof fetch>(async () => Response.json({
      name: "@team/sample",
      versions: {
        "2.0.0": { version: "2.0.0", dist: { tarball: "https://registry.example.test/@team/sample/-/sample-2.0.0.tgz" } }
      }
    }, { headers: { etag: '"upstream"', "last-modified": "Mon, 01 Jun 2026 00:00:00 GMT" } }));
    vi.stubGlobal("fetch", upstream);
    const app = await start("record");
    const baseUrl = await app.listen({ host: "127.0.0.1", port: 0 });
    const url = new URL("/@team%2fsample", baseUrl);
    const headers = {
      forwarded: "host=packages.example.test;proto=https",
      "if-none-match": '"upstream"', "if-modified-since": "Mon, 01 Jun 2026 00:00:00 GMT"
    };
    const get = await clientFetch(url, { headers });
    const body = await get.text();
    const head = await clientFetch(url, { method: "HEAD", headers });
    for (const result of [get, head]) {
      expect(result.status).toBe(200);
      expect(result.headers.get("cache-control")).toBe("no-store");
      expect(result.headers.has("etag")).toBe(false);
      expect(result.headers.has("last-modified")).toBe(false);
      expect(Number(result.headers.get("content-length"))).toBe(Buffer.byteLength(body));
    }
    expect((await head.arrayBuffer()).byteLength).toBe(0);
    const versions = JSON.parse(body).versions;
    const digest = createHash("sha512").update(bytes).digest("base64url");
    expect(versions["1.0.0"].dist.tarball).toBe(`https://packages.example.test/@team/sample/-/miopa-local/${digest}.tgz`);
    expect(versions["2.0.0"].dist.tarball).toBe("https://packages.example.test/@team/sample/-/sample-2.0.0.tgz");
    expect(upstream).toHaveBeenCalledTimes(2);
    for (const [, options] of upstream.mock.calls) {
      expect(options?.method).toBe("GET");
      const headers = new Headers(options?.headers);
      expect(headers.has("if-none-match")).toBe(false);
      expect(headers.has("if-modified-since")).toBe(false);
    }
  });

  it("identifies malformed archives and invalid manifests at startup", async () => {
    await writeFile(path.join(localDir, "renamed.tgz"), "invalid archive");
    await expect(loadLocalPackages(localDir)).rejects.toThrow(/renamed.tgz.*gzip/);
    await writeFile(path.join(localDir, "renamed.tgz"), gzipSync("not a tar file"));
    await expect(loadLocalPackages(localDir)).rejects.toThrow(/Cannot index .*renamed\.tgz/);
    await archive({ name: "@team/invalid/path", version: "1.0.0" });
    await expect(loadLocalPackages(localDir)).rejects.toThrow("Invalid npm package name");
    await archive({ name: "sample", version: "latest" });
    await expect(loadLocalPackages(localDir)).rejects.toThrow("Invalid npm package version");
    await archive({ name: "sample" });
    await expect(loadLocalPackages(localDir)).rejects.toThrow("Invalid npm package version");
  });

  it("uses the same approved local miopa archive for exec and install", async () => {
    await archive({ name: "miopa", version: "1.0.0" });
    const upstream = vi.fn(async () => Response.json({
      name: "miopa", "dist-tags": { latest: "2.0.0" },
      versions: { "2.0.0": { name: "miopa", version: "2.0.0", dist: {
        tarball: "https://registry.example.test/miopa/-/miopa-2.0.0.tgz"
      } } }
    }));
    vi.stubGlobal("fetch", upstream);
    const app = await start("enforce", { miopa: { manual: [], generated: [] } });
    const exec = await app.inject({ url: "/miopa", headers: { "npm-command": "exec" } });
    expect(Object.keys(exec.json().versions)).toEqual(["1.0.0"]);
    expect(exec.json()["dist-tags"].latest).toBe("1.0.0");
    const install = await app.inject({ url: "/miopa", headers: { "npm-command": "install" } });
    expect(Object.keys(install.json().versions)).toEqual(["1.0.0"]);
    expect(upstream).not.toHaveBeenCalled();
  });
});
