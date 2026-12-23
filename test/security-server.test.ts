import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { create } from "tar";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import * as osvStore from "../src/osv-store";
import { createServer } from "../src/server";
import type { AuditEvent, StartCommandOptions } from "../src/types";

const npm = "https://registry.npmjs.org/";
const internal = "https://registry.npmjs.org.example.test/internal/";
const old = "2020-01-01T00:00:00.000Z";
const recent = () => new Date().toISOString();
const tarball = (version: string) => `/pkg/-/pkg-${version}.tgz`;
const malwareId = "MAL-2026-12345";

function malware(action: "block" | "warn" = "block"): NonNullable<StartCommandOptions["security"]> {
  return { malware: { enabled: true, providers: ["osv"], action } };
}

function mockStore() {
  const find = vi.fn((name: string, version: string) => name === "pkg" && version === "1.0.0" ? malwareId : undefined);
  const close = vi.fn();
  vi.spyOn(osvStore, "openOsvStore").mockResolvedValue({ find, close });
  return { find, close };
}

describe("security policies for public npm downloads", () => {
  let cwd: string;
  let server: Awaited<ReturnType<typeof createServer>> | undefined;

  beforeEach(async () => {
    cwd = await mkdtemp(path.join(os.tmpdir(), "miopa-security-"));
    vi.spyOn(process.stdout, "write").mockImplementation(() => true);
  });

  afterEach(async () => {
    try {
      await server?.close();
    } finally {
      server = undefined;
      vi.restoreAllMocks();
      vi.unstubAllGlobals();
      await rm(cwd, { recursive: true, force: true });
    }
  });

  function registry(versions: string[], time?: Record<string, string>,
    tags: Record<string, string> = { latest: versions[0] }, base = npm) {
    const requests: string[] = [];
    const metadata = {
      name: "pkg", time, "dist-tags": tags,
      versions: Object.fromEntries(versions.map(version => [version, {
        name: "pkg", version, dist: { tarball: base + tarball(version).slice(1) }
      }]))
    };
    vi.stubGlobal("fetch", async (url: URL) => {
      requests.push(url.href);
      if (url.href === base + "pkg") return Response.json(metadata);
      if (url.href.startsWith(base + "pkg/-/")) return new Response("fixture");
      throw new Error("Unexpected request: " + url.href);
    });
    return requests;
  }

  it.each(["package", "name", "version", "range"])("rejects inconsistent public %s before evaluating policy", async field => {
    const version = field === "range" ? "1.x" : "1.0.0";
    const metadata = {
      name: field === "package" ? "other" : "pkg", time: { [version]: old },
      versions: { [version]: {
        name: field === "name" ? "other" : "pkg", version: field === "version" ? "2.0.0" : version,
        dist: { tarball: npm + "pkg/-/pkg-1.0.0.tgz" }
      } }
    };
    const get = vi.fn(async () => Response.json(metadata));
    vi.stubGlobal("fetch", get);
    const app = await start();
    for (const url of ["/pkg", tarball("1.0.0")]) {
      const reply = await app.inject(url);
      expect(reply.statusCode).toBe(502);
      expect(reply.json().code).toBe("MIOPA_SOURCE_UNAVAILABLE");
    }
    expect(get).toHaveBeenCalledTimes(2);
  });

  async function localArchive() {
    const localDir = path.join(cwd, "vendor");
    const file = path.join(localDir, "renamed.tgz");
    await mkdir(localDir);
    await mkdir(path.join(cwd, "package"));
    await writeFile(path.join(cwd, "package/package.json"), JSON.stringify({ name: "pkg", version: "1.0.0" }));
    await create({ cwd, file, gzip: true }, ["package/package.json"]);
    return { localDir, file };
  }

  async function start(options: Partial<StartCommandOptions> = {}) {
    const allowlistPath = path.join(cwd, "miopa.allowlist.json");
    await writeFile(allowlistPath, JSON.stringify({ packages: { pkg: { generated: [], manual: [{ kind: "pass" }] } } }));
    server = await createServer({
      cwd, configPath: "", host: "127.0.0.1", port: 0, exposeRequestIdHeader: false,
      mode: "record", upstreamRegistry: npm, allowlistPath, security: { releaseAge: { minimumDays: 3 } }, ...options
    });
    return server;
  }

  it.each(["record", "enforce", "through"] as const)("filters versions and tags and checks direct GET and HEAD in %s", async mode => {
    const requests = registry(
      ["3.0.0", "1.0.0", "2.0.0", "4.0.0-beta.1", "5.0.0"],
      { "1.0.0": old, "2.0.0": old, "3.0.0": recent(), "4.0.0-beta.1": old },
      { latest: "3.0.0", legacy: "1.0.0", beta: "4.0.0-beta.1", preview: "5.0.0" }
    );
    const app = await start({ mode });
    for (const [version, code] of [["3.0.0", "MIOPA_RELEASE_TOO_NEW"], ["5.0.0", "MIOPA_RELEASE_TIME_UNKNOWN"]]) {
      const url = tarball(version);
      const get = await app.inject(url);
      expect(get.statusCode).toBe(403);
      expect(get.json().code).toBe(code);
      expect((await app.inject({ method: "HEAD", url })).statusCode).toBe(403);
    }
    const response = await app.inject("/pkg");
    expect(response.statusCode).toBe(200);
    const metadata = response.json();
    expect(Object.keys(metadata.versions).sort()).toEqual(["1.0.0", "2.0.0", "4.0.0-beta.1"]);
    expect(metadata["dist-tags"]).toEqual({ latest: "2.0.0", legacy: "1.0.0", beta: "4.0.0-beta.1" });
    expect(new Set(requests)).toEqual(new Set([npm + "pkg"]));
    expect((await app.inject(tarball("2.0.0"))).body).toBe("fixture");
  });

  it.each([
    { time: { "1.0.0": recent() }, code: "MIOPA_RELEASE_TOO_NEW" },
    { time: undefined, code: "MIOPA_RELEASE_TIME_UNKNOWN" },
    { time: { "1.0.0": "not a timestamp" }, code: "MIOPA_RELEASE_TIME_UNKNOWN" }
  ])("denies metadata with no usable version ($code)", async ({ time, code }) => {
    registry(["1.0.0"], time);
    const response = await (await start()).inject("/pkg");
    expect(response.statusCode).toBe(403);
    expect(response.json().code).toBe(code);
  });

  it("does not enable release checks implicitly or open a malware store without a policy", async () => {
    mockStore();
    registry(["1.0.0"]);
    const app = await start({ security: undefined });
    expect((await app.inject("/pkg")).statusCode).toBe(200);
    expect((await app.inject(tarball("1.0.0"))).body).toBe("fixture");
    expect(osvStore.openOsvStore).not.toHaveBeenCalled();
  });

  it("keeps registry search and signing keys available without forwarding unchecked package reads", async () => {
    const requests: string[] = [];
    vi.stubGlobal("fetch", async (url: URL) => {
      requests.push(url.href);
      return Response.json({ ok: true });
    });
    const app = await start();
    for (const path of ["/-/v1/search?text=pkg", "/-/npm/v1/keys", "/-/ping"]) {
      expect((await app.inject(path)).statusCode).toBe(200);
      expect((await app.inject({ method: "HEAD", url: path })).statusCode).toBe(200);
    }
    for (const path of ["/pkg/1.0.0", "/-/package/pkg/dist-tags", "/-/v1/search/pkg.tgz", "/-/npm/v1/keys/pkg.tgz"]) {
      const response = await app.inject(path);
      expect(response.statusCode).toBe(403);
      expect(response.json().code).toBe("MIOPA_SOURCE_RESTRICTED");
      expect((await app.inject({ method: "HEAD", url: path })).statusCode).toBe(403);
    }
    expect(requests).toEqual(["-/v1/search?text=pkg", "-/npm/v1/keys", "-/ping"].flatMap(path => [npm + path, npm + path]));
  });

  it.each([
    { fallback: npm, scoped: internal, withSources: true },
    { fallback: internal, scoped: npm, withSources: false },
    { fallback: internal, scoped: "https://other.example/", withSources: true }
  ])("refuses unchecked scoped reads without leaking them to $fallback (scope $scoped)", async ({ fallback, scoped, withSources }) => {
    await writeFile(path.join(cwd, ".npmrc"), `@team:registry=${scoped}\n`);
    const fetcher = vi.fn().mockImplementation(async () => Response.json({}));
    vi.stubGlobal("fetch", fetcher);
    const app = await start({ upstreamRegistry: fallback, packageSources: withSources ? { reserved: "local" } : undefined });
    for (const url of ["/@team/core/latest", "/%40team%2Fcore/1.0.0", "/-/package/@team%2Fcore/dist-tags"]) {
      for (const method of ["GET", "HEAD"] as const) {
        expect((await app.inject({ method, url })).statusCode).toBe(403);
      }
    }
    expect(fetcher).not.toHaveBeenCalled();
  });

  it("protects scoped names without a security policy and leaves unrelated reads available", async () => {
    await writeFile(path.join(cwd, ".npmrc"), `@team:registry=${internal}\n`);
    const requests: string[] = [];
    vi.stubGlobal("fetch", async (url: URL) => {
      requests.push(url.href);
      return Response.json({});
    });
    const app = await start({ security: undefined });
    expect((await app.inject("/@team/core/latest")).statusCode).toBe(403);
    expect((await app.inject("/pkg/latest")).statusCode).toBe(200);
    expect(requests).toEqual([npm + "pkg/latest"]);
  });

  it("keeps registry-wide reads restricted when package source routing is active", async () => {
    const requests = registry(["1.0.0"]);
    const app = await start({ packageSources: { reserved: "local" } });
    for (const path of ["/-/v1/search?text=reserved", "/-/npm/v1/keys"]) {
      expect((await app.inject(path)).statusCode).toBe(403);
    }
    expect(requests).toEqual([]);
  });

  it("allows a locked download exactly 72 hours after publication, even across a month boundary", async () => {
    const requests = registry(["1.0.0"], { "1.0.0": "2026-01-30T12:00:00.000Z" });
    const app = await start();
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      vi.setSystemTime(new Date("2026-02-02T11:59:59.999Z"));
      expect((await app.inject(tarball("1.0.0"))).statusCode).toBe(403);
      expect(requests).toEqual([npm + "pkg"]);
      vi.setSystemTime(new Date("2026-02-02T12:00:00.000Z"));
      expect((await app.inject(tarball("1.0.0"))).body).toBe("fixture");
    } finally {
      vi.useRealTimers();
    }
  });

  it("intersects release age with existing pins on both metadata and direct downloads", async () => {
    const requests = registry(["3.0.0", "2.0.0", "1.0.0"], { "1.0.0": old, "2.0.0": recent(), "3.0.0": old });
    const allowlistPath = path.join(cwd, "pinned.json");
    const generated = ["1.0.0", "2.0.0"].map(value => ({ kind: "pin", value }));
    await writeFile(allowlistPath, JSON.stringify({ packages: { pkg: { generated } } }));
    const app = await start({ mode: "enforce", allowlistPath });
    const metadata = (await app.inject("/pkg")).json();
    expect(Object.keys(metadata.versions)).toEqual(["1.0.0"]);
    expect(metadata["dist-tags"]).toEqual({ latest: "1.0.0" });
    expect((await app.inject(tarball("2.0.0"))).json().code).toBe("MIOPA_RELEASE_TOO_NEW");
    expect((await app.inject(tarball("3.0.0"))).json().code).toBe("MIOPA_TARBALL_BLOCKED");
    expect(new Set(requests)).toEqual(new Set([npm + "pkg"]));
  });

  it("uses the assigned public origin and limits the age exception to the requested version", async () => {
    const requests = registry(["1.0.1", "1.0.0"], { "1.0.0": recent(), "1.0.1": recent() });
    const app = await start({
      upstreamRegistry: internal, packageSources: { pkg: npm },
      security: { releaseAge: { minimumDays: 3, exclude: ["pkg@1.0.0"] } }
    });
    const metadata = (await app.inject("/pkg")).json();
    expect(Object.keys(metadata.versions)).toEqual(["1.0.0"]);
    const blocked = await app.inject("/pkg/-/miopa-registry/1.0.1.tgz");
    expect(blocked.statusCode).toBe(403);
    expect(blocked.json().code).toBe("MIOPA_RELEASE_TOO_NEW");
    expect(new Set(requests)).toEqual(new Set([npm + "pkg"]));
    expect((await app.inject(new URL(metadata.versions["1.0.0"].dist.tarball).pathname)).body).toBe("fixture");
  });

  it.each(["record", "enforce", "through"] as const)("applies a denylist range to metadata and locked archives in %s", async mode => {
    const requests = registry(["1.1.0", "1.2.0-rc.1", "1.0.0"], {
      "1.1.0": old, "1.2.0-rc.1": old, "1.0.0": old
    }, { latest: "1.1.0", beta: "1.2.0-rc.1", prior: "1.0.0" });
    const app = await start({ mode, security: { denylist: { Pkg: ">=1.1.0 <2.0.0" } } });
    const metadata = (await app.inject("/pkg")).json();
    expect(Object.keys(metadata.versions)).toEqual(["1.0.0"]);
    expect(metadata["dist-tags"]).toEqual({ latest: "1.0.0", prior: "1.0.0" });
    expect(metadata.time).toEqual({ "1.0.0": old });
    for (const version of ["1.1.0", "1.2.0-rc.1"]) {
      const url = tarball(version);
      const response = await app.inject(url);
      expect(response.statusCode).toBe(403);
      expect(response.json().code).toBe("MIOPA_DENYLIST_BLOCKED");
      expect((await app.inject({ method: "HEAD", url })).statusCode).toBe(403);
    }
    expect(requests.every(url => url === npm + "pkg")).toBe(true);
    expect((await app.inject(tarball("1.0.0"))).body).toBe("fixture");
  });

  it("denies all versions from a public source despite allowlist pass, age exemption and unavailable OSV", async () => {
    const { find } = mockStore();
    find.mockImplementation(() => { throw new Error("OSV unavailable"); });
    const requests = registry(["1.0.0", "0.9.0-rc.1"], { "1.0.0": recent() });
    const app = await start({
      mode: "enforce", upstreamRegistry: internal, packageSources: { pkg: npm },
      security: { ...malware(), denylist: { pkg: "*" }, releaseAge: { minimumDays: 3, exclude: ["pkg@1.0.0"] } }
    });
    for (const url of ["/pkg", "/pkg/-/miopa-registry/1.0.0.tgz", "/pkg/-/miopa-registry/0.9.0-rc.1.tgz"]) {
      const response = await app.inject(url);
      expect(response.statusCode).toBe(403);
      expect(response.json().code).toBe("MIOPA_DENYLIST_BLOCKED");
      expect((await app.inject({ method: "HEAD", url })).statusCode).toBe(403);
    }
    expect(requests.every(url => url === npm + "pkg")).toBe(true);
    expect(find).not.toHaveBeenCalled();
  });

  it("serves the local copy of a denied public release without reopening its public archive route", async () => {
    const { localDir, file } = await localArchive();
    const requests = registry(["1.0.0", "2.0.0"]);
    const app = await start({ localDir, security: { denylist: { pkg: "*" } } });
    const metadata = (await app.inject("/pkg")).json();
    expect(Object.keys(metadata.versions)).toEqual(["1.0.0"]);
    const localPath = new URL(metadata.versions["1.0.0"].dist.tarball).pathname;
    expect((await app.inject(localPath)).rawPayload).toEqual(await readFile(file));
    const response = await app.inject(tarball("1.0.0"));
    expect(response.statusCode).toBe(403);
    expect(response.json().code).toBe("MIOPA_DENYLIST_BLOCKED");
    expect(requests.every(url => url === npm + "pkg")).toBe(true);
  });

  it("never applies public policies to an assigned private registry with a similar hostname", async () => {
    const { find } = mockStore();
    const requests = registry(["1.0.0"], undefined, { latest: "1.0.0" }, internal);
    const app = await start({
      packageSources: { pkg: internal }, security: { ...malware(), denylist: { pkg: "*" }, releaseAge: { minimumDays: 3 } }
    });
    const metadata = (await app.inject("/pkg")).json();
    expect((await app.inject(new URL(metadata.versions["1.0.0"].dist.tarball).pathname)).body).toBe("fixture");
    expect(find).not.toHaveBeenCalled();
    expect(new Set(requests)).toEqual(new Set([internal + "pkg", internal + "pkg/-/pkg-1.0.0.tgz"]));
  });

  it("serves an assigned local archive without contacting public npm or looking up the public package", async () => {
    const { find } = mockStore();
    const requests = registry(["1.0.0"]);
    const { localDir, file } = await localArchive();
    const app = await start({
      localDir, packageSources: { pkg: "local" }, security: { ...malware(), releaseAge: { minimumDays: 3 } }
    });
    const metadata = (await app.inject("/pkg")).json();
    const url = new URL(metadata.versions["1.0.0"].dist.tarball).pathname;
    expect((await app.inject(url)).rawPayload).toEqual(await readFile(file));
    expect(find).not.toHaveBeenCalled();
    expect(requests).toEqual([]);
  });

  it("blocks known malware even when the version has a release-age exception and an allowlist pass", async () => {
    const { find, close } = mockStore();
    const requests = registry(["1.0.0", "0.9.0"], { "1.0.0": recent(), "0.9.0": old });
    const app = await start({
      mode: "enforce", security: { ...malware(), releaseAge: { minimumDays: 3, exclude: ["pkg@1.0.0"] } }
    });
    const metadata = (await app.inject("/pkg")).json();
    expect(Object.keys(metadata.versions)).toEqual(["0.9.0"]);
    expect(metadata["dist-tags"]).toEqual({ latest: "0.9.0" });
    const blocked = await app.inject(tarball("1.0.0"));
    expect(blocked.statusCode).toBe(403);
    expect(blocked.json().code).toBe("MIOPA_MALWARE_BLOCKED");
    expect((await app.inject({ method: "HEAD", url: tarball("1.0.0") })).statusCode).toBe(403);
    expect(find).toHaveBeenCalledWith("pkg", "1.0.0");
    expect(new Set(requests)).toEqual(new Set([npm + "pkg"]));
    await app.close();
    server = undefined;
    expect(close).toHaveBeenCalledOnce();
  });

  it("refuses the entire packument when every version is known malware", async () => {
    mockStore();
    const requests = registry(["1.0.0"]);
    const app = await start({ mode: "through", security: malware() });
    const response = await app.inject("/pkg");
    expect(response.statusCode).toBe(403);
    expect(response.json().code).toBe("MIOPA_MALWARE_BLOCKED");
    expect(requests).toEqual([npm + "pkg"]);
  });

  it("warns without hiding the release and records the advisory on the download", async () => {
    mockStore();
    registry(["1.0.0"]);
    const logFilePath = path.join(cwd, "requests.jsonl");
    const app = await start({ security: malware("warn"), logFilePath });
    const metadata = (await app.inject("/pkg")).json();
    expect(metadata["dist-tags"].latest).toBe("1.0.0");
    expect(metadata.versions["1.0.0"]).toBeDefined();
    expect((await app.inject(tarball("1.0.0"))).body).toBe("fixture");
    await app.close();
    server = undefined;
    const events: AuditEvent[] = (await readFile(logFilePath, "utf8")).trim().split("\n").map(line => JSON.parse(line));
    expect(events).toContainEqual(expect.objectContaining({
      event: "tarball_allowed", package: "pkg", version: "1.0.0", reason: expect.stringContaining(malwareId)
    }));
  });

  it("keeps only local archives when the OSV snapshot expires partway through a public version list", async () => {
    const { find } = mockStore();
    find.mockReturnValueOnce(undefined).mockImplementation(() => { throw new Error("snapshot expired"); });
    const requests = registry(["2.0.0", "3.0.0", "4.0.0"],
      { "2.0.0": old, "3.0.0": old, "4.0.0": old }, { latest: "2.0.0", legacy: "1.0.0" });
    const { localDir, file } = await localArchive();
    const app = await start({ localDir, security: malware() });
    const response = await app.inject("/pkg");
    expect(response.statusCode).toBe(200);
    const metadata = response.json();
    expect(Object.keys(metadata.versions)).toEqual(["1.0.0"]);
    expect(metadata["dist-tags"]).toEqual({ latest: "1.0.0" });
    expect(metadata.time).toBeUndefined();
    expect(find).toHaveBeenCalledTimes(2);
    const url = new URL(metadata.versions["1.0.0"].dist.tarball).pathname;
    expect((await app.inject(url)).rawPayload).toEqual(await readFile(file));
    expect((await app.inject(tarball("2.0.0"))).statusCode).toBe(503);
    expect(new Set(requests)).toEqual(new Set([npm + "pkg"]));
  });

  it("fails closed if the OSV snapshot expires between metadata and archive requests", async () => {
    const { find } = mockStore();
    const requests = registry(["2.0.0"]);
    const app = await start({ mode: "through", security: malware() });
    expect((await app.inject("/pkg")).statusCode).toBe(200);
    find.mockImplementation(() => { throw new Error("snapshot expired"); });
    for (const url of [tarball("2.0.0"), "/pkg"]) {
      const response = await app.inject(url);
      expect(response.statusCode).toBe(503);
      expect(response.json().code).toBe("MIOPA_OSV_UNAVAILABLE");
    }
    expect(new Set(requests)).toEqual(new Set([npm + "pkg"]));
  });
});
