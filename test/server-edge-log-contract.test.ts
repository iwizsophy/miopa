import { access, mkdtemp, readFile, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { AddressInfo } from "node:net";

import Fastify from "fastify";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { createServer } from "../src/server";

type RequestTrace = {
  authorization?: string;
  method: string;
  trace?: string;
  url: string;
  userAgent?: string;
};

async function createApp(
  cwd: string,
  baseUrl: string,
  options?: {
    allowlist?: Record<string, { generated: Array<{ kind: "pin"; value: string }> }>;
    exposeRequestIdHeader?: boolean;
    logFilePath?: string;
    mode?: "record" | "enforce" | "through";
    npmrcExtraLines?: string[];
  }
) {
  const mode = options?.mode ?? "enforce";
  const logFilePath = options?.logFilePath;
  const allowlistPath =
    mode === "enforce" ? path.join(cwd, "miopa.allowlist.json") : undefined;
  await writeFile(
    path.join(cwd, ".npmrc"),
    [`registry=${baseUrl}`, ...(options?.npmrcExtraLines ?? [])].join("\n"),
    "utf8"
  );

  if (allowlistPath) {
    await writeFile(
      allowlistPath,
      JSON.stringify(
        {
          $schema: "./miopa.allowlist.schema.json",
          packages: options?.allowlist ?? {}
        },
        null,
        2
      ),
      "utf8"
    );
  }

  return createServer({
    allowlistPath,
    configPath: path.join(cwd, "miopa.config.json"),
    cwd,
    exposeRequestIdHeader: options?.exposeRequestIdHeader ?? false,
    host: "127.0.0.1",
    logFilePath,
    mode,
    port: 4873
  });
}

async function createEdgeUpstream() {
  const upstream = Fastify();
  let baseUrl = "";

  upstream.get("/pkg401", async (_request, reply) => {
    reply.code(401);
    reply.header("www-authenticate", 'Bearer realm="registry"');
    return {
      error: "auth required"
    };
  });

  upstream.get("/pkg404", async (_request, reply) => {
    reply.code(404);
    reply.header("cache-control", "no-store");
    return {
      error: "missing"
    };
  });

  upstream.get("/pkg503", async (_request, reply) => {
    reply.code(503);
    reply.header("retry-after", "120");
    reply.type("text/plain");
    return "upstream unavailable";
  });

  upstream.get("/meta-fail", async (_request, reply) => {
    reply.code(503);
    reply.type("text/plain");
    return "metadata down";
  });

  upstream.get("/tarball-401", async () => ({
    name: "tarball-401",
    "dist-tags": {
      latest: "1.0.0"
    },
    versions: {
      "1.0.0": {
        dist: {
          tarball: `${baseUrl}tarball-401/-/tarball-401-1.0.0.tgz`
        },
        version: "1.0.0"
      }
    }
  }));

  upstream.get("/tarball-401/-/tarball-401-1.0.0.tgz", async (_request, reply) => {
    reply.code(401);
    reply.header("www-authenticate", 'Basic realm="tarball"');
    return {
      error: "tarball auth required"
    };
  });

  upstream.get("/array-pkg", async () => ["unexpected"]);

  upstream.get("/missing-dist", async () => ({
    name: "missing-dist",
    "dist-tags": {
      latest: "1.0.0"
    },
    versions: {
      "1.0.0": {
        version: "1.0.0"
      }
    }
  }));

  upstream.get("/invalid-url-pkg", async () => ({
    name: "invalid-url-pkg",
    "dist-tags": {
      latest: "1.0.0"
    },
    versions: {
      "1.0.0": {
        dist: {
          tarball: "not-a-url"
        },
        version: "1.0.0"
      }
    }
  }));

  upstream.get("/allowed", async () => ({
    name: "allowed",
    "dist-tags": {
      latest: "1.0.0"
    },
    versions: {
      "1.0.0": {
        dist: {
          tarball: `${baseUrl}allowed/-/allowed-1.0.0.tgz`
        },
        version: "1.0.0"
      }
    }
  }));

  upstream.get("/allowed/-/allowed-1.0.0.tgz", async (_request, reply) => {
    reply.type("application/octet-stream");
    return Buffer.from("allowed-tarball", "utf8");
  });

  upstream.get("/mismatch-integrity", async () => ({
    name: "mismatch-integrity",
    "dist-tags": {
      latest: "1.0.0"
    },
    versions: {
      "1.0.0": {
        dist: {
          integrity: "sha512-AAAAAAAA",
          tarball: `${baseUrl}mismatch-integrity/-/mismatch-integrity-1.0.0.tgz`
        },
        version: "1.0.0"
      }
    }
  }));

  upstream.get("/mismatch-integrity/-/mismatch-integrity-1.0.0.tgz", async (_request, reply) => {
    reply.type("application/octet-stream");
    return Buffer.from("mismatch-tarball", "utf8");
  });

  upstream.get("/blocked", async () => ({
    name: "blocked",
    "dist-tags": {
      latest: "1.0.0"
    },
    versions: {
      "1.0.0": {
        dist: {
          tarball: `${baseUrl}blocked/-/blocked-1.0.0.tgz`
        },
        version: "1.0.0"
      }
    }
  }));

  upstream.get("/blocked/-/blocked-1.0.0.tgz", async (_request, reply) => {
    reply.type("application/octet-stream");
    return Buffer.from("blocked-tarball", "utf8");
  });

  upstream.get("/-/whoami", async (_request, reply) => {
    reply.header("etag", '"whoami-edge"');
    return {
      username: "edge-user"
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
    close: () => upstream.close()
  };
}

async function createRedirectUpstreams() {
  const registryRequests: RequestTrace[] = [];
  const redirectTargetRequests: RequestTrace[] = [];

  const redirectTarget = Fastify();
  redirectTarget.get("/redirected/redirect-pkg-1.0.0.tgz", async (request, reply) => {
    redirectTargetRequests.push({
      authorization: request.headers.authorization,
      method: request.method,
      trace: request.headers["x-client-trace"] as string | undefined,
      url: request.url,
      userAgent: request.headers["user-agent"] as string | undefined
    });
    reply.type("application/octet-stream");
    return Buffer.from("redirected-tarball", "utf8");
  });

  await redirectTarget.listen({
    host: "127.0.0.1",
    port: 0
  });

  const redirectTargetAddress = redirectTarget.server.address() as AddressInfo;
  const redirectTargetBaseUrl = `http://127.0.0.1:${redirectTargetAddress.port}/`;

  const registry = Fastify();
  let registryBaseUrl = "";

  registry.addHook("onRequest", async (request) => {
    registryRequests.push({
      authorization: request.headers.authorization,
      method: request.method,
      trace: request.headers["x-client-trace"] as string | undefined,
      url: request.url,
      userAgent: request.headers["user-agent"] as string | undefined
    });
  });

  registry.get("/redirect-pkg", async () => ({
    name: "redirect-pkg",
    "dist-tags": {
      latest: "1.0.0"
    },
    versions: {
      "1.0.0": {
        dist: {
          tarball: `${registryBaseUrl}redirect-pkg/-/redirect-pkg-1.0.0.tgz`
        },
        version: "1.0.0"
      }
    }
  }));

  registry.get("/redirect-pkg/-/redirect-pkg-1.0.0.tgz", async (_request, reply) => {
    reply.redirect(`${redirectTargetBaseUrl}redirected/redirect-pkg-1.0.0.tgz`);
  });

  await registry.listen({
    host: "127.0.0.1",
    port: 0
  });

  const registryAddress = registry.server.address() as AddressInfo;
  registryBaseUrl = `http://127.0.0.1:${registryAddress.port}/`;

  return {
    close: async () => {
      await registry.close();
      await redirectTarget.close();
    },
    redirectTargetBaseUrl,
    redirectTargetRequests,
    registryBaseUrl,
    registryRequests
  };
}

describe("server upstream edge cases and audit log contracts", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("passes through metadata upstream 401, 404, and 503 responses with headers", async () => {
    vi.spyOn(process.stdout, "write").mockImplementation(() => true);

    const upstream = await createEdgeUpstream();
    const cwd = await mkdtemp(path.join(os.tmpdir(), "miopa-edge-metadata-"));
    const app = await createApp(cwd, upstream.baseUrl, {
      allowlist: {},
      exposeRequestIdHeader: true
    });

    const unauthorizedResponse = await app.inject({
      method: "GET",
      url: "/pkg401"
    });
    const missingResponse = await app.inject({
      method: "GET",
      url: "/pkg404"
    });
    const unavailableResponse = await app.inject({
      method: "GET",
      url: "/pkg503"
    });

    expect(unauthorizedResponse.statusCode).toBe(401);
    expect(unauthorizedResponse.headers["www-authenticate"]).toBe('Bearer realm="registry"');
    expect(unauthorizedResponse.headers["x-miopa-request-id"]).toBeTruthy();
    expect(unauthorizedResponse.json()).toEqual({
      error: "auth required"
    });

    expect(missingResponse.statusCode).toBe(404);
    expect(missingResponse.headers["cache-control"]).toBe("no-store");
    expect(missingResponse.json()).toEqual({
      error: "missing"
    });

    expect(unavailableResponse.statusCode).toBe(503);
    expect(unavailableResponse.headers["retry-after"]).toBe("120");
    expect(unavailableResponse.body).toBe("upstream unavailable");

    await app.close();
    await upstream.close();
  });

  it("passes through tarball metadata lookup and tarball upstream failures", async () => {
    vi.spyOn(process.stdout, "write").mockImplementation(() => true);

    const upstream = await createEdgeUpstream();
    const cwd = await mkdtemp(path.join(os.tmpdir(), "miopa-edge-tarball-errors-"));
    const app = await createApp(cwd, upstream.baseUrl, {
      allowlist: {
        "meta-fail": {
          generated: [{ kind: "pin", value: "1.0.0" }]
        },
        "tarball-401": {
          generated: [{ kind: "pin", value: "1.0.0" }]
        }
      }
    });

    const metadataFailureResponse = await app.inject({
      method: "GET",
      url: "/meta-fail/-/meta-fail-1.0.0.tgz"
    });
    const tarballFailureResponse = await app.inject({
      method: "GET",
      url: "/tarball-401/-/tarball-401-1.0.0.tgz"
    });

    expect(metadataFailureResponse.statusCode).toBe(503);
    expect(metadataFailureResponse.body).toBe("metadata down");

    expect(tarballFailureResponse.statusCode).toBe(401);
    expect(tarballFailureResponse.headers["www-authenticate"]).toBe('Basic realm="tarball"');
    expect(tarballFailureResponse.json()).toEqual({
      error: "tarball auth required"
    });

    await app.close();
    await upstream.close();
  });

  it("returns 400 for non-object metadata, missing tarball structure, and invalid tarball URLs", async () => {
    vi.spyOn(process.stdout, "write").mockImplementation(() => true);

    const upstream = await createEdgeUpstream();
    const recordCwd = await mkdtemp(path.join(os.tmpdir(), "miopa-edge-bad-metadata-record-"));
    const enforceCwd = await mkdtemp(path.join(os.tmpdir(), "miopa-edge-bad-metadata-enforce-"));
    const recordApp = await createApp(recordCwd, upstream.baseUrl, {
      mode: "record"
    });
    const enforceApp = await createApp(enforceCwd, upstream.baseUrl, {
      allowlist: {
        "missing-dist": {
          generated: [{ kind: "pin", value: "1.0.0" }]
        }
      }
    });

    const nonObjectMetadataResponse = await recordApp.inject({
      method: "GET",
      url: "/array-pkg"
    });
    const invalidTarballUrlResponse = await recordApp.inject({
      method: "GET",
      url: "/invalid-url-pkg"
    });
    const missingTarballStructureResponse = await enforceApp.inject({
      method: "GET",
      url: "/missing-dist/-/missing-dist-1.0.0.tgz"
    });

    expect(nonObjectMetadataResponse.statusCode).toBe(400);
    expect(nonObjectMetadataResponse.json()).toEqual({
      code: "MIOPA_INVALID_REQUEST",
      error: "invalid request",
      message: "Request path could not be handled.",
      statusCode: 400
    });

    expect(invalidTarballUrlResponse.statusCode).toBe(400);
    expect(invalidTarballUrlResponse.json()).toEqual({
      code: "MIOPA_INVALID_REQUEST",
      error: "invalid request",
      message: "Request path could not be handled.",
      statusCode: 400
    });

    expect(missingTarballStructureResponse.statusCode).toBe(400);
    expect(missingTarballStructureResponse.json()).toEqual({
      code: "MIOPA_INVALID_TARBALL_REQUEST",
      error: "invalid request",
      message: "Tarball path could not be resolved.",
      statusCode: 400
    });

    await recordApp.close();
    await enforceApp.close();
    await upstream.close();
  });

  it("follows redirects and does not forward registry auth to cross-origin redirect targets", async () => {
    vi.spyOn(process.stdout, "write").mockImplementation(() => true);

    const upstreams = await createRedirectUpstreams();
    const cwd = await mkdtemp(path.join(os.tmpdir(), "miopa-edge-redirect-"));
    const authToken = "registry-secret";
    const app = await createApp(cwd, upstreams.registryBaseUrl, {
      allowlist: {
        "redirect-pkg": {
          generated: [{ kind: "pin", value: "1.0.0" }]
        }
      },
      npmrcExtraLines: [`//${new URL(upstreams.registryBaseUrl).host}/:_authToken=${authToken}`]
    });

    const response = await app.inject({
      headers: {
        authorization: "Bearer caller-token",
        "x-client-trace": "trace-1"
      },
      method: "GET",
      url: "/redirect-pkg/-/redirect-pkg-1.0.0.tgz"
    });

    expect(response.statusCode).toBe(200);
    expect(response.rawPayload).toEqual(Buffer.from("redirected-tarball", "utf8"));
    expect(upstreams.registryRequests).toContainEqual(
      expect.objectContaining({
        authorization: "Bearer registry-secret",
        method: "GET",
        trace: "trace-1",
        url: "/redirect-pkg/-/redirect-pkg-1.0.0.tgz"
      })
    );
    expect(upstreams.redirectTargetRequests).toEqual([
      expect.objectContaining({
        authorization: undefined,
        method: "GET",
        url: "/redirected/redirect-pkg-1.0.0.tgz"
      })
    ]);

    await app.close();
    await upstreams.close();
  });

  it("writes identical stdout and log-file lines and fixes the event field contract", async () => {
    const stdoutChunks: string[] = [];
    vi.spyOn(process.stdout, "write").mockImplementation((chunk: string | Uint8Array) => {
      stdoutChunks.push(chunk.toString());
      return true;
    });

    const upstream = await createEdgeUpstream();
    const cwd = await mkdtemp(path.join(os.tmpdir(), "miopa-edge-logs-"));
    const logFilePath = path.join(cwd, "miopa.log.jsonl");
    const app = await createApp(cwd, upstream.baseUrl, {
      allowlist: {
        allowed: {
          generated: [{ kind: "pin", value: "1.0.0" }]
        },
        blocked: {
          generated: [{ kind: "pin", value: "9.9.9" }]
        }
      },
      logFilePath
    });

    const metadataAllowedResponse = await app.inject({
      method: "GET",
      url: "/allowed"
    });
    const metadataBlockedResponse = await app.inject({
      method: "GET",
      url: "/blocked"
    });
    const tarballAllowedResponse = await app.inject({
      method: "GET",
      url: "/allowed/-/allowed-1.0.0.tgz"
    });
    const tarballBlockedResponse = await app.inject({
      method: "GET",
      url: "/blocked/-/blocked-1.0.0.tgz"
    });
    const passthroughResponse = await app.inject({
      method: "GET",
      url: "/-/whoami"
    });

    expect(metadataAllowedResponse.statusCode).toBe(200);
    expect(metadataBlockedResponse.statusCode).toBe(200);
    expect(tarballAllowedResponse.statusCode).toBe(200);
    expect(tarballBlockedResponse.statusCode).toBe(403);
    expect(passthroughResponse.statusCode).toBe(200);

    await app.close();
    await upstream.close();

    const stdoutText = stdoutChunks.join("");
    const logFileText = await readFile(logFilePath, "utf8");
    expect(logFileText).toBe(stdoutText);

    const events = logFileText
      .trim()
      .split(/\r?\n/)
      .map((line) => JSON.parse(line) as Record<string, unknown>);
    const eventByName = new Map(events.map((event) => [event.event as string, event]));

    expect([...eventByName.keys()].sort()).toEqual([
      "metadata_allowed",
      "metadata_blocked",
      "passthrough",
      "tarball_allowed",
      "tarball_blocked"
    ]);

    for (const event of events) {
      expect(typeof event.timestamp).toBe("string");
      expect(typeof event.requestId).toBe("string");
      expect((event.requestId as string).startsWith("req_")).toBe(true);
      expect(typeof event.mode).toBe("string");
      expect(typeof event.upstream).toBe("string");
      expect(typeof event.reason).toBe("string");
      expect(typeof event.requestPath).toBe("string");
      expect(typeof event.statusCode).toBe("number");
      expect(event).toHaveProperty("package");
      expect(event).toHaveProperty("version");
      expect(event).toHaveProperty("requestedSpec");
    }

    expect(eventByName.get("metadata_allowed")).toMatchObject({
      event: "metadata_allowed",
      mode: "enforce",
      package: "allowed",
      requestPath: "/allowed",
      requestedSpec: null,
      statusCode: 200,
      version: null
    });
    expect(eventByName.get("metadata_blocked")).toMatchObject({
      event: "metadata_blocked",
      mode: "enforce",
      package: "blocked",
      reason: "no versions matched allowlist",
      requestPath: "/blocked",
      requestedSpec: null,
      statusCode: 200,
      version: null
    });
    expect(eventByName.get("tarball_allowed")).toMatchObject({
      event: "tarball_allowed",
      matchedRule: "pin:1.0.0",
      mode: "enforce",
      package: "allowed",
      reason: "matched allowlist",
      requestPath: "/allowed/-/allowed-1.0.0.tgz",
      requestedSpec: "1.0.0",
      statusCode: 200,
      version: "1.0.0"
    });
    expect(eventByName.get("tarball_blocked")).toMatchObject({
      event: "tarball_blocked",
      mode: "enforce",
      package: "blocked",
      reason: "allowlist denied version",
      requestPath: "/blocked/-/blocked-1.0.0.tgz",
      requestedSpec: "1.0.0",
      statusCode: 403,
      version: "1.0.0"
    });
    expect(eventByName.get("passthrough")).toMatchObject({
      event: "passthrough",
      mode: "enforce",
      package: null,
      reason: "request forwarded without filtering",
      requestPath: "/-/whoami",
      requestedSpec: null,
      statusCode: 200,
      version: null
    });
  });

  it("supports through mode without allowlist checks, integrity checks, or audit logs", async () => {
    const stdoutWrite = vi.spyOn(process.stdout, "write").mockImplementation(() => true);

    const upstream = await createEdgeUpstream();
    const cwd = await mkdtemp(path.join(os.tmpdir(), "miopa-edge-through-"));
    const logFilePath = path.join(cwd, "miopa.log.jsonl");
    const app = await createApp(cwd, upstream.baseUrl, {
      logFilePath,
      mode: "through"
    });

    const metadataResponse = await app.inject({
      method: "GET",
      url: "/mismatch-integrity"
    });
    const tarballResponse = await app.inject({
      method: "GET",
      url: "/mismatch-integrity/-/mismatch-integrity-1.0.0.tgz"
    });

    expect(metadataResponse.statusCode).toBe(200);
    expect(Object.keys(metadataResponse.json().versions)).toEqual(["1.0.0"]);
    expect(tarballResponse.statusCode).toBe(200);
    expect(tarballResponse.rawPayload).toEqual(Buffer.from("mismatch-tarball", "utf8"));

    await app.close();
    await upstream.close();

    expect(stdoutWrite).not.toHaveBeenCalled();
    await expect(access(logFilePath)).rejects.toMatchObject({
      code: "ENOENT"
    });
  });
});
