import { mkdtemp, writeFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import os from "node:os";
import path from "node:path";
import type { AddressInfo } from "node:net";

import Fastify from "fastify";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { createServer } from "../src/server";

async function createAuthUpstream() {
  const tarballBuffer = Buffer.from("private-tarball", "utf8");
  const integrity = `sha512-${createHash("sha512").update(tarballBuffer).digest("base64")}`;
  const authorizations: string[] = [];
  const upstream = Fastify();
  let baseUrl = "";

  upstream.addHook("onRequest", async (request) => {
    authorizations.push(`${request.method} ${request.url} :: ${request.headers.authorization ?? ""}`);
  });

  upstream.get("/private-pkg", async () => ({
    name: "private-pkg",
    "dist-tags": {
      latest: "1.0.0"
    },
    versions: {
      "1.0.0": {
        dist: {
          integrity,
          tarball: `${baseUrl}private-pkg/-/private-pkg-1.0.0.tgz`
        },
        version: "1.0.0"
      }
    }
  }));

  upstream.get("/private-pkg/-/private-pkg-1.0.0.tgz", async (_request, reply) => {
    reply.header("content-type", "application/octet-stream");
    return tarballBuffer;
  });

  upstream.get("/-/whoami", async () => ({
    username: "private-user"
  }));

  await upstream.listen({
    host: "127.0.0.1",
    port: 0
  });

  const address = upstream.server.address() as AddressInfo;
  baseUrl = `http://127.0.0.1:${address.port}/`;

  return {
    authorizations,
    baseUrl,
    close: () => upstream.close(),
    integrity,
    tarballBuffer
  };
}

async function createPrivateApp(cwd: string, baseUrl: string) {
  const allowlistPath = path.join(cwd, "miopa.allowlist.json");
  await writeFile(
    path.join(cwd, ".npmrc"),
    [
      `registry=${baseUrl}`,
      `//${new URL(baseUrl).host}/:_auth=${Buffer.from("svc-user:svc-pass", "utf8").toString("base64")}`
    ].join("\n"),
    "utf8"
  );
  await writeFile(
    allowlistPath,
    JSON.stringify(
      {
        $schema: "./miopa.allowlist.schema.json",
        packages: {
          "private-pkg": {
            generated: [{ kind: "pin", value: "1.0.0" }]
          }
        }
      },
      null,
      2
    ),
    "utf8"
  );
  return createServer({
    allowlistPath,
    configPath: path.join(cwd, "miopa.config.json"),
    cwd,
    exposeRequestIdHeader: false,
    host: "127.0.0.1",
    logFilePath: undefined,
    mode: "enforce",
    port: 4873
  });
}

describe("server auth propagation and invalid requests", () => {
  beforeEach(() => {
    vi.spyOn(process.stdout, "write").mockImplementation(() => true);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("sends resolved npmrc auth upstream for metadata, tarball, and passthrough requests", async () => {
    const upstream = await createAuthUpstream();
    const cwd = await mkdtemp(path.join(os.tmpdir(), "miopa-server-auth-"));
    const app = await createPrivateApp(cwd, upstream.baseUrl);

    const expectedAuthorization = `Basic ${Buffer.from("svc-user:svc-pass", "utf8").toString("base64")}`;

    const metadataResponse = await app.inject({
      headers: {
        authorization: "Bearer caller-token"
      },
      method: "GET",
      url: "/private-pkg"
    });
    const tarballResponse = await app.inject({
      headers: {
        authorization: "Bearer caller-token"
      },
      method: "GET",
      url: "/private-pkg/-/private-pkg-1.0.0.tgz"
    });
    const passthroughResponse = await app.inject({
      headers: {
        authorization: "Bearer caller-token"
      },
      method: "GET",
      url: "/-/whoami"
    });

    expect(metadataResponse.statusCode).toBe(200);
    expect(tarballResponse.statusCode).toBe(200);
    expect(passthroughResponse.statusCode).toBe(200);
    expect(upstream.authorizations).toEqual([
      `GET /private-pkg :: ${expectedAuthorization}`,
      `GET /private-pkg :: ${expectedAuthorization}`,
      `GET /private-pkg/-/private-pkg-1.0.0.tgz :: ${expectedAuthorization}`,
      `GET /-/whoami :: ${expectedAuthorization}`
    ]);

    await app.close();
    await upstream.close();
  });

  it("returns 400 for invalid metadata encoding and unresolved tarball paths", async () => {
    const upstream = await createAuthUpstream();
    const cwd = await mkdtemp(path.join(os.tmpdir(), "miopa-server-invalid-"));
    const app = await createPrivateApp(cwd, upstream.baseUrl);

    const invalidEncodingResponse = await app.inject({
      method: "GET",
      url: "/%E0%A4%A"
    });
    const unresolvedTarballResponse = await app.inject({
      method: "GET",
      url: "/private-pkg/-/other-file.tgz"
    });

    expect(invalidEncodingResponse.statusCode).toBe(400);
    expect(invalidEncodingResponse.json()).toMatchObject({
      code: "FST_ERR_BAD_URL",
      error: "Bad Request",
      statusCode: 400
    });
    expect(unresolvedTarballResponse.statusCode).toBe(400);
    expect(unresolvedTarballResponse.json()).toEqual({
      code: "MIOPA_INVALID_TARBALL_REQUEST",
      error: "invalid request",
      message: "Tarball path could not be resolved.",
      statusCode: 400
    });

    await app.close();
    await upstream.close();
  });
});
