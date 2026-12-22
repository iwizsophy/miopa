import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import os from "node:os";
import path from "node:path";
import { AddressInfo } from "node:net";

import Fastify from "fastify";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { createServer } from "../src/server";
import { generateAllowlist } from "../src/generate-allowlist";

async function createTarballUpstream(integrity: unknown) {
  const tarballBuffer = Buffer.from("tarball-content", "utf8");
  const upstream = Fastify();
  let baseUrl = "";

  upstream.get("/left-pad", async () => ({
    name: "left-pad",
    "dist-tags": {
      latest: "1.0.0"
    },
    versions: {
      "1.0.0": {
        dist: {
          integrity,
          tarball: `${baseUrl}left-pad/-/left-pad-1.0.0.tgz`
        },
        version: "1.0.0"
      }
    }
  }));

  upstream.get("/left-pad/-/left-pad-1.0.0.tgz", async (_request, reply) => {
    reply.header("content-type", "application/octet-stream");
    return tarballBuffer;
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
    tarballBuffer
  };
}

async function createApp(cwd: string, baseUrl: string, allowlistVersion: string, expose = false) {
  const allowlistPath = path.join(cwd, "miopa.allowlist.json");
  await writeFile(path.join(cwd, ".npmrc"), `registry=${baseUrl}\n`, "utf8");
  await writeFile(
    allowlistPath,
    JSON.stringify(
      {
        $schema: "./miopa.allowlist.schema.json",
        packages: {
          "left-pad": {
            generated: [{ kind: "pin", value: allowlistVersion }]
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
    exposeRequestIdHeader: expose,
    host: "127.0.0.1",
    logFilePath: undefined,
    mode: "enforce",
    port: 4873
  });
}

describe("server tarball pipeline", () => {
  beforeEach(() => {
    vi.spyOn(process.stdout, "write").mockImplementation(() => true);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("serves allowed tarballs after integrity verification", async () => {
    const tarballBuffer = Buffer.from("tarball-content", "utf8");
    const integrity = `sha512-${createHash("sha512").update(tarballBuffer).digest("base64")}`;
    const upstream = await createTarballUpstream(integrity);
    const cwd = await mkdtemp(path.join(os.tmpdir(), "miopa-tarball-allowed-"));
    const app = await createApp(cwd, upstream.baseUrl, "1.0.0", true);

    const response = await app.inject({
      headers: {
        host: "proxy.local"
      },
      method: "GET",
      url: "/left-pad/-/left-pad-1.0.0.tgz"
    });

    expect(response.statusCode).toBe(200);
    expect(response.headers["content-type"]).toBe("application/octet-stream");
    expect(response.headers["x-miopa-request-id"]).toBeTruthy();
    expect(response.rawPayload).toEqual(tarballBuffer);

    await app.close();
    await upstream.close();
  });

  it("uses the strongest available integrity algorithm and accepts alternative digests at that strength", async () => {
    const digest = (algorithm: string, content: string) => algorithm + "-" + createHash(algorithm).update(content).digest("base64");
    const old = digest("sha512", "previous archive");
    const current = digest("sha512", "tarball-content");
    const weaker = digest("sha256", "tarball-content");
    for (const [integrity, status] of [[weaker + " " + old, 502], [old + " " + current + "?fixture", 200]] as const) {
      const upstream = await createTarballUpstream(integrity);
      const cwd = await mkdtemp(path.join(os.tmpdir(), "miopa-integrity-"));
      const app = await createApp(cwd, upstream.baseUrl, "1.0.0");
      try { expect((await app.inject("/left-pad/-/left-pad-1.0.0.tgz")).statusCode).toBe(status); }
      finally { await app.close(); await upstream.close(); }
    }
  });

  it("preserves archive size on HEAD and records it separately from a verified download", async () => {
    const upstream = await createTarballUpstream("sha512-unused-on-head");
    const cwd = await mkdtemp(path.join(os.tmpdir(), "miopa-head-"));
    const file = path.join(cwd, "requests.jsonl");
    await writeFile(path.join(cwd, ".npmrc"), `registry=${upstream.baseUrl}\n`);
    const app = await createServer({ cwd, configPath: "", exposeRequestIdHeader: false, host: "127.0.0.1", port: 0, mode: "record", logFilePath: file });
    try {
      const reply = await app.inject({ method: "HEAD", url: "/left-pad/-/left-pad-1.0.0.tgz" });
      expect(reply.statusCode).toBe(200);
      expect(reply.body).toBe("");
      expect(Number(reply.headers["content-length"])).toBe(upstream.tarballBuffer.length);
    } finally { await app.close(); await upstream.close(); }
    expect(JSON.parse((await readFile(file, "utf8")).trim()).event).toBe("tarball_head");
  });

  it("does not generate a pin for incomplete transfers, even without a published integrity hash", async () => {
    const cwd = await mkdtemp(path.join(os.tmpdir(), "miopa-incomplete-"));
    const logsPath = path.join(cwd, "requests.jsonl");
    const base = "https://registry.example.test/";
    const route = "/sample/-/sample-1.0.0.tgz";
    const packument = () => Response.json({ name: "sample", versions: { "1.0.0": { version: "1.0.0", dist: { tarball: new URL(route, base).href } } } });
    const fetcher = vi.spyOn(globalThis, "fetch");
    const app = await createServer({ cwd, configPath: "", exposeRequestIdHeader: false, host: "127.0.0.1",
      port: 0, upstreamRegistry: base, mode: "record", logFilePath: logsPath });
    try {
      for (const response of [new Response("partial", { status: 206 }), new Response("part", { headers: { "content-range": "bytes 0-3/12" } }),
        new Response(null, { status: 204 }), new Response(null, { status: 304 }), new Response(""),
        new Response(new ReadableStream({ start(controller) { controller.error(new Error("interrupted")); } }))]) {
        fetcher.mockResolvedValueOnce(packument()).mockResolvedValueOnce(response);
        const result = await app.inject(route);
        expect(result.statusCode).toBe(502);
        expect(result.json().code).toBe("MIOPA_INCOMPLETE_UPSTREAM_RESPONSE");
      }
      fetcher.mockResolvedValueOnce(new Response(null, { status: 304 }));
      expect((await app.inject("/sample")).statusCode).toBe(502);
    } finally {
      await app.close();
    }
    const events = (await readFile(logsPath, "utf8")).trim().split(/\r?\n/).map(line => JSON.parse(line).event);
    expect(events).toEqual([...Array(6).fill("tarball_blocked"), "metadata_blocked"]);
    const output = await generateAllowlist({ cwd, logsPath, outPath: path.join(cwd, "permissions.json") });
    expect(output.packages).toEqual({});
  });

  it("returns 403 when the requested tarball version is not allowlisted", async () => {
    const tarballBuffer = Buffer.from("tarball-content", "utf8");
    const integrity = `sha512-${createHash("sha512").update(tarballBuffer).digest("base64")}`;
    const upstream = await createTarballUpstream(integrity);
    const cwd = await mkdtemp(path.join(os.tmpdir(), "miopa-tarball-blocked-"));
    const app = await createApp(cwd, upstream.baseUrl, "2.0.0");

    const response = await app.inject({
      method: "GET",
      url: "/left-pad/-/left-pad-1.0.0.tgz"
    });

    expect(response.statusCode).toBe(403);
    expect((await app.inject({ method: "HEAD", url: "/left-pad/-/left-pad-1.0.0.tgz" })).statusCode).toBe(403);
    expect(response.json()).toEqual({
      code: "MIOPA_TARBALL_BLOCKED",
      error: "blocked",
      message: "Tarball version is not allowlisted.",
      statusCode: 403
    });

    await app.close();
    await upstream.close();
  });

  it("returns 502 when upstream tarball integrity does not match metadata", async () => {
    const upstream = await createTarballUpstream("sha512-invalid");
    const cwd = await mkdtemp(path.join(os.tmpdir(), "miopa-tarball-mismatch-"));
    const app = await createApp(cwd, upstream.baseUrl, "1.0.0");

    const response = await app.inject({
      method: "GET",
      url: "/left-pad/-/left-pad-1.0.0.tgz"
    });

    expect(response.statusCode).toBe(502);
    expect(response.json()).toEqual({
      code: "MIOPA_INTEGRITY_MISMATCH",
      error: "integrity mismatch",
      message: "Upstream tarball integrity check failed.",
      statusCode: 502
    });

    await app.close();
    await upstream.close();
  });

  it.each(["", null, { digest: "unusable" }])("rejects a present but unusable integrity field (%j)", async value => {
    const upstream = await createTarballUpstream(value);
    const cwd = await mkdtemp(path.join(os.tmpdir(), "miopa-invalid-integrity-"));
    const app = await createApp(cwd, upstream.baseUrl, "1.0.0");
    try {
      const result = await app.inject("/left-pad/-/left-pad-1.0.0.tgz");
      expect(result.statusCode).toBe(502);
      expect(result.json().code).toBe("MIOPA_INTEGRITY_MISMATCH");
    } finally {
      await app.close();
      await upstream.close();
    }
  });
});
