import { mkdtemp, writeFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import os from "node:os";
import path from "node:path";
import { AddressInfo } from "node:net";
import { gzipSync } from "node:zlib";

import Fastify from "fastify";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { createServer } from "../src/server";

async function createUpstreamServer() {
  const tarballBuffer = Buffer.from("left-pad-tarball", "utf8");
  const integrity = `sha512-${createHash("sha512").update(tarballBuffer).digest("base64")}`;
  const upstream = Fastify();
  let baseUrl = "";

  upstream.get("/left-pad", async (_request, reply) => {
    reply.header("cache-control", "max-age=60");
    return {
      description: "keep me",
      name: "left-pad",
      "dist-tags": {
        latest: "2.0.0",
        legacy: "1.0.0"
      },
      versions: {
        "1.0.0": {
          dist: {
            integrity,
            tarball: `${baseUrl}left-pad/-/left-pad-1.0.0.tgz`
          },
          version: "1.0.0"
        },
        "1.1.0": {
          dist: {
            tarball: `${baseUrl}left-pad/-/left-pad-1.1.0.tgz`
          },
          version: "1.1.0"
        },
        "2.0.0": {
          dist: {
            tarball: `${baseUrl}left-pad/-/left-pad-2.0.0.tgz`
          },
          version: "2.0.0"
        }
      }
    };
  });

  upstream.get("/left-pad/-/:file", async (_request, reply) => {
    reply.header("content-type", "application/octet-stream");
    return tarballBuffer;
  });

  upstream.get("/gzip-metadata", async (_request, reply) => {
    const gzippedBody = gzipSync(
      JSON.stringify({
        name: "gzip-metadata",
        "dist-tags": {
          latest: "1.0.0"
        },
        versions: {
          "1.0.0": {
            dist: {
              tarball: `${baseUrl}gzip-metadata/-/gzip-metadata-1.0.0.tgz`
            },
            version: "1.0.0"
          }
        }
      })
    );

    reply.header("cache-control", "max-age=120");
    reply.header("content-encoding", "gzip");
    reply.header("content-type", "application/json");
    reply.header("etag", '"gzip-metadata"');
    reply.send(gzippedBody);
  });

  upstream.get("/gzip-metadata/-/:file", async (_request, reply) => {
    reply.header("content-type", "application/octet-stream");
    return tarballBuffer;
  });

  upstream.get("/-/whoami", async (_request, reply) => {
    reply.header("etag", "\"whoami\"");
    return {
      username: "alice"
    };
  });

  await upstream.listen({
    host: "127.0.0.1",
    port: 0
  });

  const address = upstream.server.address() as AddressInfo;
  baseUrl = `http://127.0.0.1:${address.port}/`;

  return {
    baseUrl,
    close: () => upstream.close(),
    integrity,
    tarballBuffer
  };
}

async function createScopedPrefixedUpstream() {
  const tarballBuffer = Buffer.from("scoped-prefixed-tarball", "utf8");
  const upstream = Fastify();
  let registryBaseUrl = "";
  const requestPaths: string[] = [];

  upstream.get("/*", async (request, reply) => {
    const requestPath = (request.raw.url ?? "").split("?")[0] ?? "";
    requestPaths.push(requestPath);

    if (requestPath === "/repository/npm-hosted/@polyfit%2Flogging") {
      return {
        name: "@polyfit/logging",
        "dist-tags": {
          latest: "1.20.0"
        },
        versions: {
          "1.20.0": {
            dist: {
              tarball: `${registryBaseUrl}@polyfit/logging/-/logging-1.20.0.tgz`
            },
            version: "1.20.0"
          }
        }
      };
    }

    if (requestPath === "/repository/npm-hosted/@polyfit/logging/-/logging-1.20.0.tgz") {
      reply.header("content-type", "application/octet-stream");
      return tarballBuffer;
    }

    reply.code(404);
    return {
      requestPath
    };
  });

  await upstream.listen({
    host: "127.0.0.1",
    port: 0
  });

  const address = upstream.server.address() as AddressInfo;
  registryBaseUrl = `http://127.0.0.1:${address.port}/repository/npm-hosted/`;

  return {
    close: () => upstream.close(),
    registryBaseUrl,
    requestPaths
  };
}

describe("server metadata and passthrough", () => {
  beforeEach(() => {
    vi.spyOn(process.stdout, "write").mockImplementation(() => true);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("filters metadata, rewrites tarball URLs from request host, and exposes request ids when configured", async () => {
    const upstream = await createUpstreamServer();
    const cwd = await mkdtemp(path.join(os.tmpdir(), "miopa-server-meta-"));
    const allowlistPath = path.join(cwd, "miopa.allowlist.json");

    await writeFile(path.join(cwd, ".npmrc"), `registry=${upstream.baseUrl}\n`, "utf8");
    await writeFile(
      allowlistPath,
      JSON.stringify(
        {
          $schema: "./miopa.allowlist.schema.json",
          packages: {
            "left-pad": {
              manual: [{ kind: "range", value: "^1.0.0" }],
              generated: []
            }
          }
        },
        null,
        2
      ),
      "utf8"
    );

    const app = await createServer({
      allowlistPath,
      configPath: path.join(cwd, "miopa.config.json"),
      cwd,
      exposeRequestIdHeader: true,
      host: "127.0.0.1",
      logFilePath: undefined,
      mode: "enforce",
      port: 4873
    });

    const response = await app.inject({
      headers: {
        host: "proxy.local"
      },
      method: "GET",
      url: "/left-pad"
    });

    const body = response.json();

    expect(response.statusCode).toBe(200);
    expect(response.headers["cache-control"]).toBe("no-store");
    expect(response.headers["x-miopa-request-id"]).toBeTruthy();
    expect(body.description).toBe("keep me");
    expect(Object.keys(body.versions)).toEqual(["1.0.0", "1.1.0"]);
    expect(body["dist-tags"]).toEqual({
      latest: "1.1.0",
      legacy: "1.0.0"
    });
    expect(body.versions["1.0.0"].dist.tarball).toBe(
      "http://proxy.local/left-pad/-/left-pad-1.0.0.tgz"
    );

    await app.close();
    await upstream.close();
  });

  it("rewrites tarball URLs from X-Forwarded-Host and X-Forwarded-Proto when present", async () => {
    const upstream = await createUpstreamServer();
    const cwd = await mkdtemp(path.join(os.tmpdir(), "miopa-server-forwarded-host-"));
    const allowlistPath = path.join(cwd, "miopa.allowlist.json");

    await writeFile(path.join(cwd, ".npmrc"), `registry=${upstream.baseUrl}\n`, "utf8");
    await writeFile(
      allowlistPath,
      JSON.stringify(
        {
          $schema: "./miopa.allowlist.schema.json",
          packages: {
            "left-pad": {
              manual: [{ kind: "range", value: "^1.0.0" }],
              generated: []
            }
          }
        },
        null,
        2
      ),
      "utf8"
    );

    const app = await createServer({
      allowlistPath,
      configPath: path.join(cwd, "miopa.config.json"),
      cwd,
      exposeRequestIdHeader: false,
      host: "127.0.0.1",
      logFilePath: undefined,
      mode: "enforce",
      port: 4873
    });

    const response = await app.inject({
      headers: {
        host: "internal.proxy.local:4873",
        "x-forwarded-host": "packages.example.com",
        "x-forwarded-proto": "https"
      },
      method: "GET",
      url: "/left-pad"
    });

    expect(response.statusCode).toBe(200);
    expect(response.json().versions["1.0.0"].dist.tarball).toBe(
      "https://packages.example.com/left-pad/-/left-pad-1.0.0.tgz"
    );

    await app.close();
    await upstream.close();
  });

  it("drops upstream compression headers when metadata is decoded and rewritten", async () => {
    const upstream = await createUpstreamServer();
    const cwd = await mkdtemp(path.join(os.tmpdir(), "miopa-server-gzip-meta-"));
    const allowlistPath = path.join(cwd, "miopa.allowlist.json");

    await writeFile(path.join(cwd, ".npmrc"), `registry=${upstream.baseUrl}\n`, "utf8");
    await writeFile(
      allowlistPath,
      JSON.stringify(
        {
          $schema: "./miopa.allowlist.schema.json",
          packages: {
            "gzip-metadata": {
              generated: [{ kind: "pin", value: "1.0.0" }]
            }
          }
        },
        null,
        2
      ),
      "utf8"
    );

    const app = await createServer({
      allowlistPath,
      configPath: path.join(cwd, "miopa.config.json"),
      cwd,
      exposeRequestIdHeader: false,
      host: "127.0.0.1",
      logFilePath: undefined,
      mode: "enforce",
      port: 4873
    });

    const response = await app.inject({
      method: "GET",
      url: "/gzip-metadata"
    });

    expect(response.statusCode).toBe(200);
    expect(response.headers["cache-control"]).toBe("no-store");
    expect(response.headers["content-encoding"]).toBeUndefined();
    expect(response.headers.etag).toBeUndefined();
    expect(response.json()).toMatchObject({
      name: "gzip-metadata",
      versions: {
        "1.0.0": {
          version: "1.0.0"
        }
      }
    });

    await app.close();
    await upstream.close();
  });

  it("rewrites scoped tarball URLs from registries with base paths and serves the matching tarball", async () => {
    const upstream = await createScopedPrefixedUpstream();
    const cwd = await mkdtemp(path.join(os.tmpdir(), "miopa-server-scoped-prefix-"));
    const allowlistPath = path.join(cwd, "miopa.allowlist.json");

    await writeFile(
      path.join(cwd, ".npmrc"),
      `@polyfit:registry=${upstream.registryBaseUrl}\n`,
      "utf8"
    );
    await writeFile(
      allowlistPath,
      JSON.stringify(
        {
          $schema: "./miopa.allowlist.schema.json",
          packages: {
            "@polyfit/logging": {
              generated: [{ kind: "pin", value: "1.20.0" }]
            }
          }
        },
        null,
        2
      ),
      "utf8"
    );

    const app = await createServer({
      allowlistPath,
      configPath: path.join(cwd, "miopa.config.json"),
      cwd,
      exposeRequestIdHeader: false,
      host: "127.0.0.1",
      logFilePath: undefined,
      mode: "enforce",
      port: 4873
    });

    const metadataResponse = await app.inject({
      headers: {
        host: "proxy.local"
      },
      method: "GET",
      url: "/@polyfit%2Flogging"
    });
    const tarballResponse = await app.inject({
      method: "GET",
      url: "/@polyfit/logging/-/logging-1.20.0.tgz"
    });

    expect(metadataResponse.statusCode).toBe(200);
    expect(metadataResponse.json().versions["1.20.0"].dist.tarball).toBe(
      "http://proxy.local/@polyfit/logging/-/logging-1.20.0.tgz"
    );
    expect(tarballResponse.statusCode).toBe(200);
    expect(upstream.requestPaths).toEqual([
      "/repository/npm-hosted/@polyfit%2Flogging",
      "/repository/npm-hosted/@polyfit%2Flogging",
      "/repository/npm-hosted/@polyfit/logging/-/logging-1.20.0.tgz"
    ]);

    await app.close();
    await upstream.close();
  });

  it("prefers Forwarded host and proto over X-Forwarded-* and Host", async () => {
    const upstream = await createUpstreamServer();
    const cwd = await mkdtemp(path.join(os.tmpdir(), "miopa-server-forwarded-header-"));
    const allowlistPath = path.join(cwd, "miopa.allowlist.json");

    await writeFile(path.join(cwd, ".npmrc"), `registry=${upstream.baseUrl}\n`, "utf8");
    await writeFile(
      allowlistPath,
      JSON.stringify(
        {
          $schema: "./miopa.allowlist.schema.json",
          packages: {
            "left-pad": {
              manual: [{ kind: "range", value: "^1.0.0" }],
              generated: []
            }
          }
        },
        null,
        2
      ),
      "utf8"
    );

    const app = await createServer({
      allowlistPath,
      configPath: path.join(cwd, "miopa.config.json"),
      cwd,
      exposeRequestIdHeader: false,
      host: "127.0.0.1",
      logFilePath: undefined,
      mode: "enforce",
      port: 4873
    });

    const response = await app.inject({
      headers: {
        forwarded: 'for=192.0.2.10; proto=https; host="public.registry.example"',
        host: "internal.proxy.local:4873",
        "x-forwarded-host": "fallback.example.com",
        "x-forwarded-proto": "http"
      },
      method: "GET",
      url: "/left-pad"
    });

    expect(response.statusCode).toBe(200);
    expect(response.json().versions["1.0.0"].dist.tarball).toBe(
      "https://public.registry.example/left-pad/-/left-pad-1.0.0.tgz"
    );

    await app.close();
    await upstream.close();
  });

  it("returns empty metadata when no versions match the allowlist", async () => {
    const upstream = await createUpstreamServer();
    const cwd = await mkdtemp(path.join(os.tmpdir(), "miopa-server-empty-"));
    const allowlistPath = path.join(cwd, "miopa.allowlist.json");

    await writeFile(path.join(cwd, ".npmrc"), `registry=${upstream.baseUrl}\n`, "utf8");
    await writeFile(
      allowlistPath,
      JSON.stringify(
        {
          $schema: "./miopa.allowlist.schema.json",
          packages: {
            "left-pad": {
              generated: [{ kind: "pin", value: "9.9.9" }]
            }
          }
        },
        null,
        2
      ),
      "utf8"
    );

    const app = await createServer({
      allowlistPath,
      configPath: path.join(cwd, "miopa.config.json"),
      cwd,
      exposeRequestIdHeader: false,
      host: "127.0.0.1",
      logFilePath: undefined,
      mode: "enforce",
      port: 4873
    });

    const response = await app.inject({
      method: "GET",
      url: "/left-pad"
    });

    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({
      name: "left-pad",
      versions: {},
      "dist-tags": {}
    });

    await app.close();
    await upstream.close();
  });

  it("passes through non-controlled npm endpoints and writes audit logs in record mode", async () => {
    const upstream = await createUpstreamServer();
    const cwd = await mkdtemp(path.join(os.tmpdir(), "miopa-server-pass-"));
    const logFilePath = path.join(cwd, "miopa.log.jsonl");

    await writeFile(path.join(cwd, ".npmrc"), `registry=${upstream.baseUrl}\n`, "utf8");

    const app = await createServer({
      allowlistPath: undefined,
      configPath: path.join(cwd, "miopa.config.json"),
      cwd,
      exposeRequestIdHeader: false,
      host: "127.0.0.1",
      logFilePath,
      mode: "record",
      port: 4873
    });

    const response = await app.inject({
      method: "GET",
      url: "/-/whoami"
    });

    expect(response.statusCode).toBe(200);
    expect(response.headers.etag).toBe("\"whoami\"");
    expect(response.json()).toEqual({
      username: "alice"
    });

    await app.close();
    await upstream.close();

    const logText = await (await import("node:fs/promises")).readFile(logFilePath, "utf8");
    expect(logText).toContain("\"event\":\"passthrough\"");
    expect(logText).toContain("\"mode\":\"record\"");
  });

  it("ignores self-targeted .npmrc registry entries and falls back to the upstream registry", async () => {
    const upstream = await createUpstreamServer();
    const homeDir = await mkdtemp(path.join(os.tmpdir(), "miopa-server-home-"));
    const cwd = await mkdtemp(path.join(os.tmpdir(), "miopa-server-self-"));
    const allowlistPath = path.join(cwd, "miopa.allowlist.json");

    vi.spyOn(os, "homedir").mockReturnValue(homeDir);

    await writeFile(path.join(homeDir, ".npmrc"), `registry=${upstream.baseUrl}\n`, "utf8");
    await writeFile(path.join(cwd, ".npmrc"), "registry=http://127.0.0.1:4873\n", "utf8");
    await writeFile(
      allowlistPath,
      JSON.stringify(
        {
          $schema: "./miopa.allowlist.schema.json",
          packages: {
            "left-pad": {
              manual: [{ kind: "range", value: "^1.0.0" }],
              generated: []
            }
          }
        },
        null,
        2
      ),
      "utf8"
    );

    const app = await createServer({
      allowlistPath,
      configPath: path.join(cwd, "miopa.config.json"),
      cwd,
      exposeRequestIdHeader: false,
      host: "127.0.0.1",
      logFilePath: undefined,
      mode: "enforce",
      port: 4873
    });

    const response = await app.inject({
      method: "GET",
      url: "/left-pad"
    });

    expect(response.statusCode).toBe(200);
    expect(Object.keys(response.json().versions)).toEqual(["1.0.0", "1.1.0"]);

    await app.close();
    await upstream.close();
  });
});
