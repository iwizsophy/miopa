import { createHash } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { gzipSync } from "node:zlib";

import Fastify from "fastify";
import { describe, expect, it, onTestFinished, vi } from "vitest";

import { createServer } from "../src/server";

const version = "1.1.0";
const previous = "1.0.0";
const approved = gzipSync("approved download");
const changed = gzipSync("different download");

function sri(algorithm: string, bytes: Buffer) {
  return algorithm + "-" + createHash(algorithm).update(bytes).digest("base64");
}

async function setup(algorithm: string, assigned = false) {
  const cwd = await mkdtemp(path.join(os.tmpdir(), "miopa-registry-integrity-"));
  onTestFinished(() => rm(cwd, { recursive: true, force: true }));
  const output = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
  onTestFinished(() => { output.mockRestore(); });

  const name = assigned ? "@team/widget" : "widget";
  const prefix = assigned ? "/private" : "";
  const metadata = "/" + name.replaceAll("/", "%2f");
  const archive = (value: string) => "/" + name + "/-/widget-" + value + ".tgz";
  const route = assigned ? "/" + name + "/-/miopa-registry/" + version + ".tgz" : archive(version);
  const pin = { kind: "pin", value: version, integrity: sri(algorithm, approved) };
  const entry = assigned
    ? { manual: [{ kind: "range", value: "1.x" }, pin], generated: [] }
    : { manual: [{ kind: "pass" }], generated: [pin] };
  const allowlistPath = path.join(cwd, "miopa.allowlist.json");
  await writeFile(allowlistPath, JSON.stringify({ packages: { [name]: entry } }));

  const current: {
    integrity?: string; bytes: Buffer; sharedPath?: string; key?: string;
    pinnedPath?: string; previousPath?: string; withdrawn?: boolean;
  } = { integrity: pin.integrity, bytes: approved };
  const upstreamPath = (value: string) =>
    current.sharedPath ?? (value === version ? current.pinnedPath : current.previousPath) ?? archive(value);
  const requests: string[] = [];
  const upstream = Fastify();
  upstream.get("/*", async (req, reply) => {
    const url = decodeURIComponent(req.url);
    requests.push(url);
    if (!current.withdrawn && url === prefix + upstreamPath(version)) return current.bytes;
    if (url === prefix + upstreamPath(previous)) return changed;
    if (url !== prefix + "/" + name) return reply.code(404).send();
    const record = (value: string, integrity?: string) => ({
      name, version: value, dist: { integrity, tarball: base + prefix + upstreamPath(value) }
    });
    return {
      name, "dist-tags": { latest: version, next: version, stable: previous },
      time: { [previous]: "2024-02-01T00:00:00Z", [version]: "2024-03-01T00:00:00Z" },
      versions: {
        [previous]: record(previous, sri(algorithm, changed)),
        ...(!current.withdrawn && { [current.key ?? version]: record(current.key ?? version, current.integrity) })
      }
    };
  });
  const base = await upstream.listen({ host: "127.0.0.1", port: 0 });
  onTestFinished(() => upstream.close());
  const app = await createServer({
    cwd, allowlistPath, configPath: "", mode: "enforce", host: "127.0.0.1", port: 0, exposeRequestIdHeader: false,
    upstreamRegistry: base + "/", packageSources: assigned ? { "@team/*": base + "/private/" } : undefined
  });
  onTestFinished(() => app.close());
  return { app, current, requests, metadata, route, archive };
}

describe("registry archive integrity pins", () => {
  it.each([
    { assigned: false, algorithm: "sha512", rule: "pass" },
    { assigned: true, algorithm: "sha384", rule: "range" }
  ])("enforces a $algorithm pin even after a matching $rule rule", async ({ algorithm, assigned }) => {
    const { app, current, requests, metadata, route, archive } = await setup(algorithm, assigned);
    const listed = (await app.inject(metadata)).json().versions[version];
    expect(new URL(listed.dist.tarball).pathname).toBe(route);
    expect((await app.inject(route)).rawPayload).toEqual(approved);

    // A previously issued URL must not authorize a replaced version.
    current.integrity = sri(algorithm, changed);
    current.bytes = changed;
    requests.length = 0;
    for (const url of new Set([route, archive(version)])) {
      for (const method of ["GET", "HEAD"] as const) {
        const blocked = await app.inject({ method, url });
        expect(blocked.statusCode).toBe(403);
        if (method === "GET") expect(blocked.json().code).toBe("MIOPA_PIN_MISMATCH");
      }
    }
    const filtered = await app.inject(metadata);
    expect(filtered.statusCode).toBe(200);
    const body = filtered.json();
    expect(Object.keys(body.versions)).toEqual([previous]);
    expect(body["dist-tags"]).toEqual({ latest: previous, stable: previous });
    expect(Object.keys(body.time)).toEqual([previous]);
    expect(requests.some(url => url.endsWith(".tgz"))).toBe(false);
    expect((await app.inject(archive(previous))).rawPayload).toEqual(changed);
    if (assigned) expect(requests.every(url => url.startsWith("/private/"))).toBe(true);
  });

  it.each(["widget-1.1.0.tgz", "opaque.tgz"])("rejects ambiguous %s with the unpinned version listed first", async file => {
    const { app, current, requests } = await setup("sha512");
    current.sharedPath = "/widget/-/" + file;
    current.bytes = changed;
    const result = await app.inject(current.sharedPath);
    expect(result.statusCode).toBe(400);
    expect(result.json().code).toBe("MIOPA_INVALID_TARBALL_REQUEST");
    expect(requests).toEqual(["/widget"]);
  });

  it.each([false, true])("binds opaque archives to stable versions (assigned=%s)", async assigned => {
    const { app, current, requests, metadata, route, archive } = await setup("sha512", assigned);
    const name = assigned ? "@team/widget" : "widget";
    const alias = "/" + name + "/-/latest.tgz";
    current.pinnedPath = alias;
    current.previousPath = "/" + name + "/-/other.tgz";
    const listed = (await app.inject(metadata)).json().versions;
    expect(new URL(listed[version].dist.tarball).pathname).toBe(route);
    const previousRoute = assigned ? "/" + name + "/-/miopa-registry/" + previous + ".tgz" : archive(previous);
    expect(new URL(listed[previous].dist.tarball).pathname).toBe(previousRoute);
    expect((await app.inject(route)).rawPayload).toEqual(approved);
    expect((await app.inject(previousRoute)).rawPayload).toEqual(changed);
    // The upstream can reassign an opaque name. Only the version-bound URL stays valid.
    current.previousPath = alias;
    current.pinnedPath = "/" + name + "/-/stable.tgz";
    expect((await app.inject(route)).rawPayload).toEqual(approved);
    requests.length = 0;
    for (const method of ["GET", "HEAD"] as const) {
      expect((await app.inject({ method, url: alias })).statusCode).toBe(400);
    }
    expect(requests.some(url => url.endsWith(".tgz"))).toBe(false);
  });

  it("accepts encoded scope separators in a version-bound assigned path", async () => {
    const { app, route, archive } = await setup("sha512", true);
    for (const url of [route, archive(version)]) {
      expect((await app.inject(url.replace("@team/", "@team%2F"))).rawPayload).toEqual(approved);
    }
  });

  it.each([false, true])("rejects old version URLs claimed by another release (withdrawn=%s)", async withdrawn => {
    const { app, current, requests, route, archive } = await setup("sha512");
    current.withdrawn = withdrawn;
    current.previousPath = route;
    current.pinnedPath = "/widget/-/stable.tgz";
    for (const method of ["GET", "HEAD"] as const) {
      expect((await app.inject({ method, url: route })).statusCode).toBe(400);
      expect((await app.inject({ method, url: archive(previous) })).statusCode).toBe(400);
    }
    expect(requests).toEqual(Array(4).fill("/widget"));
  });

  it.each([false, true])("rejects duplicate upstream paths even on version-bound routes (assigned=%s)", async assigned => {
    const { app, current, requests, route } = await setup("sha512", assigned);
    current.sharedPath = (assigned ? "/@team" : "") + "/widget/-/same.tgz";
    for (const method of ["GET", "HEAD"] as const) {
      expect((await app.inject({ method, url: route })).statusCode).toBe(400);
    }
    expect(requests.some(url => url.endsWith(".tgz"))).toBe(false);
  });

  it.each(["v1.1.0", "1.1.0 "])("rejects noncanonical version %s even with a pass", async key => {
    const { app, current, metadata, route } = await setup("sha512");
    current.key = key;
    current.sharedPath = route;
    expect((await app.inject(metadata)).statusCode).toBe(502);
    expect((await app.inject(route)).statusCode).toBe(502);
  });

  it("rejects a conflicting digest even alongside the approved digest and a stronger algorithm", async () => {
    const { app, current, route, requests } = await setup("sha256");
    const good = sri("sha512", approved) + " " + sri("sha256", approved) + "?fixture";
    current.integrity = good;
    expect((await app.inject(route)).rawPayload).toEqual(approved);

    requests.length = 0;
    current.integrity = good + " " + sri("sha256", changed);
    expect((await app.inject(route)).statusCode).toBe(403);
    expect(requests).toEqual(["/widget"]);
  });

  it.each(["sha512", "sha384", "sha256"])("checks a %s pin when dist.integrity is absent", async algorithm => {
    const { app, current, route, metadata } = await setup(algorithm, algorithm === "sha256");
    delete current.integrity;
    const list = (await app.inject(metadata)).json();
    expect(list.versions[version].dist.integrity).toBe(sri(algorithm, approved));
    expect((await app.inject(route)).rawPayload).toEqual(approved);
    current.bytes = changed;
    const response = await app.inject({ url: route, headers: { range: "bytes=0-3", "if-none-match": "stale" } });
    expect(response.statusCode).toBe(502);
    expect(response.json().code).toBe("MIOPA_INTEGRITY_MISMATCH");
    expect(response.rawPayload.includes(changed)).toBe(false);
  });

  it.each(["//outside.example/widget/-/widget.tgz", "/other/-/other.tgz"])("rejects an archive path outside the pinned package: %s", async path => {
    const { app, current, metadata } = await setup("sha512");
    current.sharedPath = path;
    expect((await app.inject(metadata)).statusCode).toBe(502);
  });

  it("requires both the pin and a different upstream algorithm to match the bytes", async () => {
    const { app, current, route } = await setup("sha256");
    current.integrity = sri("sha512", approved);
    expect((await app.inject(route)).rawPayload).toEqual(approved);

    current.integrity = sri("sha512", changed);
    // Only the local pin matches first, then only the stronger registry digest matches.
    for (const bytes of [approved, changed]) {
      current.bytes = bytes;
      const response = await app.inject(route);
      expect(response.statusCode).toBe(502);
      expect(response.json().code).toBe("MIOPA_INTEGRITY_MISMATCH");
      expect(response.rawPayload.includes(bytes)).toBe(false);
    }
  });
});

describe("registry metadata under a hash-free allowlist", () => {
  it.each(["enforce", "through", "record"] as const)("checks package and version identity in %s mode", async mode => {
    const cwd = await mkdtemp(path.join(os.tmpdir(), "miopa-registry-identity-"));
    onTestFinished(() => rm(cwd, { recursive: true, force: true }));
    vi.stubEnv("MIOPA_POLICY_CACHE_DIR", path.join(cwd, "cache"));
    vi.stubEnv("GH_TOKEN", "fixture");
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    onTestFinished(() => { vi.restoreAllMocks(); vi.unstubAllEnvs(); });
    const name = "widget";
    const allowlist = { packages: { [name]: { generated: [{ kind: "pin", value: version }] } } };
    const allowlistPath = path.join(cwd, "local.json");
    await writeFile(allowlistPath, JSON.stringify(allowlist));
    const route = "/widget/-/widget-" + version + ".tgz";
    const record = { name, version, dist: { tarball: "https://registry.example" + route } };
    let body: object = {};
    const archiveRequests: string[] = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async input => {
      const url = new URL(String(input));
      if (url.hostname === "api.github.com") return Response.json({ schemaVersion: 1, revision: 1, allowlist });
      if (url.pathname === "/widget") return Response.json(body);
      archiveRequests.push(url.pathname);
      return new Response("unverified");
    });
    const app = await createServer({
      cwd, configPath: "", mode, allowlistPath, host: "127.0.0.1", port: 0, exposeRequestIdHeader: false,
      upstreamRegistry: "https://registry.example/",
      sharedPolicy: mode === "enforce" ? undefined : { repository: "team/policy" }
    });
    onTestFinished(() => app.close());
    for (body of [
      { name: "different", versions: { [version]: record } },
      { name, versions: { [version]: { ...record, name: "different" } } },
      { name, versions: { [version]: { ...record, version: previous } } },
      { name, versions: { [version]: { ...record, dist: { tarball: "https://registry.example/other/-/file.tgz" } } } }
    ]) {
      for (const url of ["/widget", route]) {
        const response = await app.inject(url);
        expect(response.statusCode).toBe(502);
        expect(response.json().code).toBe("MIOPA_SOURCE_UNAVAILABLE");
        expect((await app.inject({ url, method: "HEAD" })).statusCode).toBe(502);
      }
    }
    expect(archiveRequests).toEqual([]);
    const alias = "/widget/-/latest.tgz";
    body = { name, versions: { [version]: { ...record, dist: { tarball: "https://registry.example" + alias } } } };
    const metadata = (await app.inject("/widget")).json();
    expect(new URL(metadata.versions[version].dist.tarball).pathname).toBe(alias);
    expect((await app.inject(alias)).statusCode).toBe(200);
  });
});
