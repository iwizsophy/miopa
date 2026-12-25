import { createHash } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, it, onTestFinished, vi } from "vitest";

import { cachedOptions, policyFile, updatePolicy } from "../src/policy-store";
import { createServer } from "../src/server";
import { openOsvStore } from "../src/osv-store";

vi.mock("../src/osv-store", () => ({ openOsvStore: vi.fn() }));
import type { StartCommandOptions } from "../src/types";

const name = "shared-widget";
const version = "1.0.0";
const metadata = "/" + name;
const archive = "/" + name + "/-/" + name + "-" + version + ".tgz";
const allowed = "approved archive";
const integrity = "sha512-" + createHash("sha512").update(allowed).digest("base64");
const pin = { kind: "pin", value: version, integrity };
const allowlist = { packages: { [name]: { generated: [pin] } } };
const approved = { schemaVersion: 1, revision: 1, allowlist };
const denied = { schemaVersion: 1, revision: 2, security: { denylist: { [name]: "*" } } };

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>(done => { resolve = done; });
  return { promise, resolve };
}

async function fixture(mode: StartCommandOptions["mode"] = "through") {
  const cwd = await mkdtemp(path.join(os.tmpdir(), "miopa-shared-"));
  const options: StartCommandOptions = {
    cwd, configPath: "", mode, host: "127.0.0.1", port: 0, exposeRequestIdHeader: false,
    upstreamRegistry: "https://registry.npmjs.org/", allowlistPath: path.join(cwd, "local.json"),
    sharedPolicy: { repository: "team/controls", refreshMinutes: 1, maxAgeHours: 1 }
  };
  const state = {
    now: Date.now(), bytes: allowed, status: 200, policy: approved as object, attempts: 0,
    blockArchive: undefined as Promise<void> | undefined,
    upstream: [] as string[], wait: undefined as Promise<void> | undefined
  };
  vi.stubEnv("MIOPA_POLICY_CACHE_DIR", path.join(cwd, "cache"));
  vi.stubEnv("GH_TOKEN", "test-policy-token");
  vi.spyOn(Date, "now").mockImplementation(() => state.now);
  vi.spyOn(process.stdout, "write").mockImplementation(() => true);
  vi.spyOn(console, "error").mockImplementation(() => undefined);
  vi.stubGlobal("fetch", async (input: URL | string, init: RequestInit) => {
    const url = new URL(input);
    if (url.hostname === "api.github.com") {
      state.attempts++;
      await state.wait;
      return Response.json(state.policy, { status: state.status });
    }
    expect(new Headers(init.headers).get("authorization") ?? "").not.toContain("test-policy-token");
    state.upstream.push(url.pathname);
    if (url.pathname === archive) {
      await state.blockArchive;
      return new Response(state.bytes);
    }
    const record = (v: string) => ({ name, version: v, dist: { tarball: url.origin + archive.replace(version, v) } });
    return Response.json({ name, versions: { [version]: record(version), "2.0.0": record("2.0.0") } });
  });
  onTestFinished(async () => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    await rm(cwd, { recursive: true, force: true });
  });
  return { state, options, start: async () => {
    const app = await createServer(options);
    onTestFinished(() => app.close());
    return app;
  } };
}

describe("shared policy in a running registry", () => {
  it.each(["through", "record"] as const)("enforces shared pins and permissions in %s mode", async mode => {
    const { state, start } = await fixture(mode);
    const app = await start();
    const listed = (await app.inject(metadata)).json().versions;
    expect(Object.keys(listed)).toEqual([version]);
    expect(listed[version].dist.integrity).toBe(integrity);
    expect((await app.inject(archive)).body).toBe(allowed);
    expect((await app.inject(archive.replace(version, "2.0.0"))).statusCode).toBe(403);
    state.bytes = "other archive";
    const changed = await app.inject(archive);
    expect(changed.statusCode).toBe(502);
    expect(changed.json().code).toBe("MIOPA_INTEGRITY_MISMATCH");
    expect(changed.body).not.toContain(state.bytes);
    const before = state.upstream.length;
    expect((await app.inject(metadata + "/latest")).statusCode).toBe(403);
    expect((await app.inject({ url: "/-/npm/v1/security/audits", method: "POST", payload: "secret" })).statusCode).toBe(403);
    expect(state.upstream).toHaveLength(before);
  });

  it("intersects local and shared grants and suspends a conflicting pin", async () => {
    const { start, options, state } = await fixture("enforce");
    const local = { packages: { [name]: { generated: [{ kind: "pin", value: "2.0.0" }] } } };
    const other = { ...pin, integrity: "sha512-" + Buffer.alloc(64).toString("base64") };
    const third = { ...other, value: "3.0.0" };
    await writeFile(options.allowlistPath!, JSON.stringify({ packages: { [name]: { generated: [third, ...local.packages[name].generated] } } }));
    const app = await start();
    expect((await app.inject(metadata)).json().versions).toEqual({});
    expect((await app.inject(archive)).statusCode).toBe(403);
    expect((await app.inject(archive.replace(version, "2.0.0"))).statusCode).toBe(403);
    // A replacement of local files while running must not erase the startup pin.
    await writeFile(options.allowlistPath!, JSON.stringify(local));
    state.now += 60_000;
    state.policy = { ...approved, revision: 2, allowlist: { packages: { [name]: { generated: [{ ...pin, value: "3.0.0" }] } } } };
    expect((await app.inject(metadata)).statusCode).toBe(503);
  });

  it("shares one pending refresh, blocks direct URLs and adopts new local routes", async () => {
    const { state, start } = await fixture();
    const app = await start();
    expect((await app.inject(archive)).statusCode).toBe(200);
    state.now += 60_000;
    state.policy = denied;
    const gate = deferred();
    state.wait = gate.promise;
    const requests = Promise.all([app.inject(archive), app.inject(metadata)]);
    await vi.waitFor(() => expect(state.attempts).toBe(2));
    gate.resolve();
    for (const response of await requests) expect(response.json().code).toBe("MIOPA_DENYLIST_BLOCKED");
    expect(state.attempts).toBe(2);
    state.now += 60_000;
    state.policy = { schemaVersion: 1, revision: 3, packageSources: { [name]: "local" } };
    const before = state.upstream.length;
    expect((await app.inject(metadata)).statusCode).toBe(404);
    expect((await app.inject(archive)).statusCode).toBe(404);
    expect(state.upstream).toHaveLength(before);
  });

  it("keeps the previous OSV reader alive for active requests and switches atomically", async () => {
    const { state, start } = await fixture();
    const oldStore = { find: () => undefined, close: vi.fn() };
    const newStore = { find: () => "MAL-1234", close: vi.fn() };
    const firstPolicy = { ...approved, security: { malware: { enabled: true } } };
    vi.mocked(openOsvStore).mockResolvedValueOnce(oldStore).mockResolvedValueOnce(newStore);
    state.policy = firstPolicy;
    const app = await start();
    const gate = deferred();
    state.blockArchive = gate.promise;
    const downloads = Promise.all([app.inject(archive), app.inject(archive)]);
    try {
      await vi.waitFor(() => expect(state.upstream.filter(url => url === archive)).toHaveLength(2));
      state.policy = { ...approved, revision: 2, security: { malware: { enabled: true, refreshHours: 2 } } };
      state.now += 60_000;
      expect((await app.inject(metadata)).json().code).toBe("MIOPA_MALWARE_BLOCKED");
      expect(oldStore.close).not.toHaveBeenCalled();
    } finally { gate.resolve(); }
    for (const response of await downloads) expect(response.body).toBe(allowed);
    expect(oldStore.close).toHaveBeenCalledOnce();
    state.policy = { ...approved, revision: 3 };
    state.now += 60_000;
    expect((await app.inject(metadata)).statusCode).toBe(200);
    expect(newStore.close).toHaveBeenCalledOnce();
  });

  it("refreshes without any client traffic and stops polling on close", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const { state, start } = await fixture();
    const app = await start();
    state.policy = denied;
    await vi.advanceTimersByTimeAsync(60_000);
    await vi.waitFor(() => expect(state.attempts).toBe(2));
    expect((await app.inject(archive)).statusCode).toBe(403);
    await app.close();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(state.attempts).toBe(2);
  });

  it("bounds offline use and resumes after a successful refresh", async () => {
    const { state, start } = await fixture();
    const app = await start();
    state.status = 503;
    state.now += 60_000;
    expect((await app.inject(archive)).body).toBe(allowed);
    state.now += 3_540_000;
    const failure = await app.inject(archive);
    expect(failure.statusCode).toBe(503);
    expect(failure.headers["cache-control"]).toBe("no-store");
    expect(failure.json().code).toBe("MIOPA_POLICY_UNAVAILABLE");
    state.now += 60_000;
    state.status = 200;
    expect((await app.inject(archive)).body).toBe(allowed);
    state.now += 60_000;
    state.status = 404;
    expect((await app.inject(archive)).statusCode).toBe(503);
    state.status = 503;
    state.now += 60_000;
    expect((await app.inject(archive)).statusCode).toBe(503);
  });

  it.each([
    ["a rollback", approved],
    ["changed content", { ...approved, revision: 2 }]
  ] as const)("rejects %s after cache eviction while the server is running", async (_, changed) => {
    const { state, start, options } = await fixture();
    state.policy = denied;
    const app = await start();
    expect((await app.inject(archive)).statusCode).toBe(403);
    await rm(policyFile(options));
    state.policy = changed;
    state.now += 60_000;
    const count = state.upstream.length;
    expect((await app.inject(archive)).statusCode).toBe(503);
    expect(state.upstream).toHaveLength(count);
    await expect(cachedOptions(options)).rejects.toThrow(/No usable cached/);
    state.status = 200;
    state.policy = { ...approved, revision: 3 };
    state.now += 60_000;
    expect((await app.inject(archive)).body).toBe(allowed);
  });

  it("rejects a replaced offline cache even if only key order changed in a revision", async () => {
    const { state, start, options } = await fixture();
    const app = await start();
    await rm(policyFile(options));
    state.policy = { allowlist, revision: 1, schemaVersion: 1 };
    await updatePolicy(options);
    state.status = 503;
    state.now += 60_000;
    expect((await app.inject(metadata)).statusCode).toBe(503);
  });

  it("honors document expiry between polls and refuses a revision rollback", async () => {
    const { state, start } = await fixture();
    state.policy = { ...approved, expiresAt: new Date(state.now + 30_000).toISOString() };
    const app = await start();
    state.now += 30_000;
    expect((await app.inject(metadata)).statusCode).toBe(503);
    state.now += 30_000;
    state.policy = denied;
    expect((await app.inject(metadata)).statusCode).toBe(403);
    state.policy = approved;
    state.now += 60_000;
    expect((await app.inject(metadata)).statusCode).toBe(503);
  });
});
