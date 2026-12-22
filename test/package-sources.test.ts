import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { gzipSync } from "node:zlib";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { resolveStartCommandOptions } from "../src/config";
import { loadPackageSources, matchPackageSource } from "../src/package-sources";
import { createServer } from "../src/server";
import type { MiopaMode } from "../src/types";

const privateRegistry = "https://repos.example.test/private/";
const publicRegistry = "https://repos.example.test/public/";
const packageName = "@team/widget";
const archivePath = "/@team/widget/-/miopa-registry/1.0.0.tgz";
const metadataUrl = privateRegistry + "@team%2Fwidget";

describe("package source routing", () => {
  let cwd: string;
  let server: Awaited<ReturnType<typeof createServer>> | undefined;

  beforeEach(async () => {
    cwd = await mkdtemp(path.join(os.tmpdir(), "miopa-sources-"));
    await writeFile(path.join(cwd, ".npmrc"), [
      `registry=${publicRegistry}`, `@team:registry=${publicRegistry}`,
      "//repos.example.test/private/:_authToken=private-fixture",
      "//repos.example.test/public/:_authToken=public-fixture"
    ].join("\n"));
  });
  afterEach(async () => {
    await server?.close();
    server = undefined;
    vi.unstubAllGlobals();
    await rm(cwd, { recursive: true, force: true });
  });

  async function start(mode: MiopaMode = "through", sources: Record<string, string> = { "@team/*": privateRegistry, reserved: "local" }) {
    await writeFile(path.join(cwd, "miopa.config.json"), JSON.stringify({ mode, packageSources: sources }));
    await writeFile(path.join(cwd, "miopa.allowlist.json"), JSON.stringify({ packages: {
      [packageName]: { generated: [{ kind: "pin", value: "1.0.0" }] },
      reserved: { manual: [{ kind: "pass" }], generated: [] }
    } }));
    server = await createServer(await resolveStartCommandOptions(["--config", "miopa.config.json"], cwd));
    return server;
  }

  function metadata(tarball = "objects/archive-one", name = packageName) {
    return Response.json({ name, "dist-tags": { latest: "2.0.0" }, versions: {
      "1.0.0": { name, version: "1.0.0", dist: { tarball } },
      "2.0.0": { name, version: "2.0.0", dist: { tarball: "objects/archive-two" } }
    } });
  }

  it("selects an exact name before its scope and keeps similar scope names independent", () => {
    const sources = loadPackageSources({
      "@Team/*": privateRegistry, "@team/one": "local", legacy: privateRegistry, constructor: "local"
    }, []);
    expect(matchPackageSource(sources, "@team/one")).toBe("local");
    expect(matchPackageSource(sources, packageName)?.toString()).toBe(privateRegistry);
    expect(matchPackageSource(sources, "legacy")?.toString()).toBe(privateRegistry);
    expect(matchPackageSource(sources, "constructor")).toBe("local");
    expect(matchPackageSource(sources, "@team-extra/one")).toBeUndefined();
    expect(matchPackageSource(sources, "other")).toBeUndefined();
    expect(loadPackageSources(undefined, []).size).toBe(0);
  });

  it("rejects an invalid selector, source or missing explicitly requested configuration at startup", async () => {
    for (const input of [null, [], "local", { "*": "local" }, { "bad/name": "local" }, { "legacy@1": "local" },
      { "@team/x*": "local" }, { ONE: "local", one: "local" }, { name: null }, { name: "file:///repo" },
      { name: "/relative" }, { name: "https://user:password@repos.example.test" },
      { name: privateRegistry + "?key=x" }, { name: privateRegistry + "#fragment" }, { name: "http://localhost:4873/repo/" }]) {
      expect(() => loadPackageSources(input, ["http://localhost:4873/"])).toThrow(/packageSources/);
    }
    await expect(resolveStartCommandOptions(["--config", "missing.json"], cwd)).rejects.toMatchObject({ code: "ENOENT" });
    await expect(resolveStartCommandOptions(["--config"], cwd)).rejects.toThrow("--config");
    await writeFile(path.join(cwd, "miopa.config.json"), '{"mode":"through","packageSources":{"name":42}}');
    await expect(createServer(await resolveStartCommandOptions([], cwd))).rejects.toThrow("packageSources");
  });

  it.each(["through", "record", "enforce"] as const)("keeps registered reads at one source in %s", async mode => {
    const calls: { url: string; method: string; auth: string | null }[] = [];
    vi.stubGlobal("fetch", async (url: URL, init: RequestInit) => {
      const headers = new Headers(init.headers);
      calls.push({ url: url.href, method: init.method!, auth: headers.get("authorization") });
      if (url.href === metadataUrl) {
        expect(headers.has("if-none-match")).toBe(false);
        return metadata();
      }
      if (url.pathname.endsWith("/objects/archive-one")) return new Response("fixture bytes");
      return new Response(null, { status: 404 });
    });
    const app = await start(mode);
    const result = await app.inject({ url: "/@team%2fwidget", headers: { "if-none-match": "old-source" } });
    const payload = result.json();
    expect(result.headers["cache-control"]).toBe("no-store");
    expect(Object.keys(payload.versions)).toEqual(mode === "enforce" ? ["1.0.0"] : ["1.0.0", "2.0.0"]);
    expect(new URL(payload.versions["1.0.0"].dist.tarball).pathname).toBe(archivePath);
    expect((await app.inject(archivePath)).body).toBe("fixture bytes");
    expect((await app.inject({ method: "HEAD", url: archivePath })).statusCode).toBe(200);
    expect((await app.inject({ method: "HEAD", url: "/@team/widget" })).statusCode).toBe(200);
    if (mode === "enforce") {
      expect((await app.inject(archivePath.replace("1.0.0", "2.0.0"))).statusCode).toBe(403);
    }
    expect((await app.inject("/@team%2fmissing")).statusCode).toBe(404);
    expect((await app.inject("/reserved")).statusCode).toBe(404);
    expect((await app.inject("/reserved/-/old.tgz")).statusCode).toBe(404);
    expect(calls.every(call => call.url.startsWith(privateRegistry) && call.auth === "Bearer private-fixture")).toBe(true);
    expect(calls.filter(call => call.url === metadataUrl).every(call => call.method === "GET")).toBe(true);
    expect((await app.inject("/public-example")).statusCode).toBe(404);
    expect(calls.at(-1)).toMatchObject({ url: publicRegistry + "public-example", auth: "Bearer public-fixture" });
  });

  it("stops unrouteable operations before forwarding package names or audit inventories", async () => {
    const upstream = vi.fn(async () => new Response("ok"));
    vi.stubGlobal("fetch", upstream);
    const app = await start();
    for (const url of ["/reserved/1.0.0", "/@team/widget/latest", "/-/package/@team%2fwidget/dist-tags",
      "/-/v1/search?text=reserved"]) {
      expect((await app.inject(url)).json().code).toBe("MIOPA_SOURCE_RESTRICTED");
    }
    expect((await app.inject({ method: "PUT", url: "/reserved", payload: {} })).statusCode).toBe(403);
    for (const audit of ["advisories/bulk", "audits/quick"]) {
      const result = await app.inject({ method: "POST", url: "/-/npm/v1/security/" + audit,
        headers: { "content-encoding": "gzip", "content-type": "application/json" },
        payload: gzipSync(JSON.stringify({ reserved: ["1.0.0"] })) });
      expect(result.statusCode).toBe(403);
      expect(result.json().code).toBe("MIOPA_SOURCE_RESTRICTED");
    }
    expect(upstream).not.toHaveBeenCalled();
    expect((await app.inject("/-/whoami")).statusCode).toBe(200);
    expect(upstream).toHaveBeenCalledOnce();
  });

  it.each(["through", "record", "enforce"] as const)("handles conditional and partial archive reads in %s", async mode => {
    const app = await start(mode);
    vi.stubGlobal("fetch", async (url: URL, init: RequestInit) => {
      const headers = new Headers(init.headers);
      if (url.href === metadataUrl) {
        expect(headers.has("range") || headers.has("if-none-match")).toBe(false);
        return metadata();
      }
      expect(headers.has("if-none-match")).toBe(mode === "through");
      return headers.has("range")
        ? new Response("part", { status: 206, headers: { "content-range": "bytes 0-3/12" } })
        : new Response("full archive");
    });
    const response = await app.inject({ url: archivePath, headers: { range: "bytes=0-3", "if-none-match": "old" } });
    expect([response.statusCode, response.body]).toEqual(mode === "through" ? [206, "part"] : [200, "full archive"]);
  });

  it("follows redirects inside the assigned repository and applies credentials for each path", async () => {
    await writeFile(path.join(cwd, ".npmrc"), "//repos.example.test/private/files/:_authToken=file-fixture");
    const calls: (string | null)[] = [];
    vi.stubGlobal("fetch", async (url: URL, init: RequestInit) => {
      calls.push(new Headers(init.headers).get("authorization"));
      if (url.href === metadataUrl) return metadata();
      if (url.pathname.endsWith("/archive-one")) return Response.redirect(privateRegistry + "files/final", 302);
      return new Response("approved bytes");
    });
    const app = await start();
    expect((await app.inject(archivePath)).body).toBe("approved bytes");
    expect(calls).toEqual([null, null, "Bearer file-fixture"]);
  });

  it("keeps metadata redirects, archive URLs and archive redirects inside the assigned origin and path", async () => {
    const app = await start();
    for (const outside of [publicRegistry + "archive", "https://storage.example.test/archive"]) {
      for (const stage of ["metadata redirect", "archive URL", "archive redirect"]) {
        const calls: string[] = [];
        vi.stubGlobal("fetch", async (url: URL, init: RequestInit) => {
          calls.push(url.href);
          expect(init.redirect).toBe("manual");
          if (url.href === metadataUrl && stage !== "metadata redirect") {
            return metadata(stage === "archive URL" ? outside : undefined);
          }
          return Response.redirect(outside, 307);
        });
        const res = await app.inject(stage === "metadata redirect" ? "/@team/widget" : archivePath);
        expect(res.statusCode).toBe(502);
        expect(res.json().code).toBe("MIOPA_SOURCE_UNAVAILABLE");
        expect(calls).toEqual(stage === "archive redirect" ? [metadataUrl, privateRegistry + "objects/archive-one"] : [metadataUrl]);
      }
    }
  });

  it("returns the assigned registry's errors and reports unreachable sources without retrying elsewhere", async () => {
    const app = await start();
    for (const status of [401, 404, 503]) {
      const upstream = vi.fn(async () => new Response("registry error", { status }));
      vi.stubGlobal("fetch", upstream);
      const result = await app.inject("/@team/widget");
      expect([result.statusCode, result.body]).toEqual([status, "registry error"]);
      expect(upstream).toHaveBeenCalledOnce();
    }
    const offline = vi.fn(async () => { throw new Error("offline"); });
    vi.stubGlobal("fetch", offline);
    expect((await app.inject("/@team/widget")).json().code).toBe("MIOPA_SOURCE_UNAVAILABLE");
    expect(offline).toHaveBeenCalledOnce();
  });

  it("rejects invalid responses and redirect loops at the selected registry", async () => {
    const app = await start();
    for (const respond of [() => new Response("invalid JSON"), () => new Response(null, { status: 302 }),
      () => Response.redirect(metadataUrl)]) {
      const upstream = vi.fn(respond);
      vi.stubGlobal("fetch", upstream);
      const result = await app.inject("/@team/widget");
      expect(result.statusCode).toBe(502);
      expect(result.json().code).toBe("MIOPA_SOURCE_UNAVAILABLE");
      expect(upstream.mock.calls.length).toBeLessThanOrEqual(11);
    }
    vi.stubGlobal("fetch", async () => metadata("https://["));
    expect((await app.inject(archivePath)).statusCode).toBe(502);
  });

  it("resolves standard archive paths from existing lockfiles at the assigned registry", async () => {
    const app = await start();
    const calls: string[] = [];
    vi.stubGlobal("fetch", async (url: URL) => {
      calls.push(url.href);
      return url.href === metadataUrl ? metadata(privateRegistry + "@team/widget/-/widget-1.0.0.tgz") : new Response("bytes");
    });
    expect((await app.inject("/@team/widget/-/widget-1.0.0.tgz")).body).toBe("bytes");
    expect((await app.inject("/@team%2fwidget/-/widget-1.0.0.tgz")).body).toBe("bytes");
    expect((await app.inject("/@team/widget/-/miopa-local/old.tgz")).statusCode).toBe(403);
    expect((await app.inject("/old-name/-/miopa-registry/1.0.0.tgz")).statusCode).toBe(403);
    const upstreamArchive = privateRegistry + "@team/widget/-/widget-1.0.0.tgz";
    expect(calls).toEqual([metadataUrl, upstreamArchive, metadataUrl, upstreamArchive]);
  });

  it.each(["through", "record", "enforce"] as const)("blocks malformed Miopa archive URLs without contacting an upstream in %s", async mode => {
    const app = await start(mode, {});
    const upstream = vi.fn(async () => new Response("unexpected upstream request"));
    vi.stubGlobal("fetch", upstream);
    const digest = "A".repeat(86) + ".tgz";
    for (const url of [
      "/private/-/%6diopa-local/" + digest,
      "/@team%2Fwidget/-/Miopa%2Dlocal%2F" + digest,
      "/private/%252D/miopa-registry/1.0.0.tgz",
      "/private/%2D/miopa-registry/1.0.0.tgz",
      "/private/-/miopa%2dlocal/" + digest,
      "/private/-/miopa-local/incomplete"
    ]) {
      const response = await app.inject(url);
      expect(response.statusCode, url).toBe(403);
      expect(response.json().code, url).toBe("MIOPA_SOURCE_RESTRICTED");
      expect((await app.inject({ method: "HEAD", url })).statusCode, url).toBe(403);
    }
    expect(upstream).not.toHaveBeenCalled();
  });

  it("keeps exec on its assigned local source and accepts names inherited by plain objects", async () => {
    const app = await start("enforce", { miopa: "local", constructor: privateRegistry });
    const upstream = vi.fn(async () => metadata(undefined, "constructor"));
    vi.stubGlobal("fetch", upstream);
    expect((await app.inject({ url: "/miopa", headers: { "npm-command": "exec" } })).statusCode).toBe(404);
    expect(upstream).not.toHaveBeenCalled();
    const result = await app.inject("/constructor");
    expect(result.statusCode).toBe(200);
    expect(result.json().versions).toEqual({});
  });

  it("keeps credentials scoped to a repository directory on a shared host", async () => {
    await writeFile(path.join(cwd, ".npmrc"), "//repos.example.test/private:_authToken=private-fixture");
    const app = await start("through", { first: privateRegistry, second: "https://repos.example.test/private-tools/" });
    const auth: (string | null)[] = [];
    vi.stubGlobal("fetch", async (_url: URL, init: RequestInit) => {
      auth.push(new Headers(init.headers).get("authorization"));
      return metadata();
    });
    await app.inject("/first");
    await app.inject("/second");
    expect(auth).toEqual(["Bearer private-fixture", null]);
  });

  it("identifies invalid assigned metadata as an upstream failure for both metadata and archive reads", async () => {
    const app = await start();
    for (const body of [{ name: "unrelated", versions: {} }, { versions: [] }, { versions: { "1.0.0": null } },
      { versions: { "1.0.0": { version: "2.0.0", dist: { tarball: "one" } } } },
      { versions: { "1.0.0": { dist: {} } } }]) {
      const upstream = vi.fn(async () => Response.json(body));
      vi.stubGlobal("fetch", upstream);
      for (const url of ["/@team%2fwidget", archivePath]) {
        const response = await app.inject(url);
        expect(response.statusCode).toBe(502);
        expect(response.json().code).toBe("MIOPA_SOURCE_UNAVAILABLE");
      }
      expect(upstream.mock.calls).toHaveLength(2);
    }
  });

  it("applies the allowlist to an explicitly assigned miopa executable", async () => {
    const app = await start("enforce", { miopa: privateRegistry });
    vi.stubGlobal("fetch", async () => metadata(undefined, "miopa"));
    const headers = { "npm-command": "exec" };
    expect((await app.inject({ url: "/miopa", headers })).json().versions).toEqual({});
    expect((await app.inject({ url: "/miopa/-/miopa-registry/1.0.0.tgz", headers })).statusCode).toBe(403);
  });

  it("builds upstream requests with repository credentials and strips client credentials and forwarding context", async () => {
    const app = await start();
    const captured: Headers[] = [];
    vi.stubGlobal("fetch", async (_url: URL, init: RequestInit) => { captured.push(new Headers(init.headers)); return metadata(); });
    const response = await app.inject({ url: "/@team/widget", headers: {
      authorization: "Bearer client-fixture", "proxy-authorization": "Basic fixture", cookie: "session=fixture", "npm-otp": "fixture",
      "npm-scope": "@team", forwarded: "host=gate.example.test", "x-forwarded-host": "gate.example.test",
      connection: "keep-alive, x-one-hop", "x-one-hop": "fixture", "if-none-match": "fixture", range: "bytes=0-127"
    } });
    expect(response.statusCode).toBe(200);
    expect(captured[0].get("authorization")).toBe("Bearer private-fixture");
    for (const key of ["proxy-authorization", "cookie", "npm-otp", "npm-scope", "forwarded", "x-forwarded-host", "x-one-hop", "if-none-match", "range"]) {
      expect(captured[0].has(key), key).toBe(false);
    }
  });
});
