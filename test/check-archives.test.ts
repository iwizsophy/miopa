import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { gunzipSync } from "node:zlib";
import Fastify from "fastify";
import { create } from "tar";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { runCheck } from "../src/check";
import * as osv from "../src/osv-store";
import * as client from "../src/doctor-client";

const gate = "http://127.0.0.1:4873/";
const npm = "https://registry.npmjs.org/";
const name = "widget";
const version = "1.2.3";
const listing = npm + name;
const tarball = listing + "/-/widget-1.2.3.tgz";
const fetcher = vi.fn<typeof fetch>();
const originalFetch = globalThis.fetch;
const urls = () => fetcher.mock.calls.map(([url]) => String(url));
const save = (file: string, data: object) => writeFile(path.join(root, file), JSON.stringify(data));
const config = (data: object) => save("miopa.config.json", { mode: "through", ...data });
const lock = (integrity?: string, resolved?: string) =>
  save("package-lock.json", { lockfileVersion: 3, packages: { "node_modules/widget": { version, integrity, resolved } } });
const sri = (algorithm: string, bytes = archive) => algorithm + "-" + createHash(algorithm).update(bytes).digest("base64");
let root: string;
let archive: Buffer<ArrayBuffer>;

async function pack(packageName: string, packageVersion: string) {
  await save("package/package.json", { name: packageName, version: packageVersion });
  const file = path.join(root, "archive.tgz");
  await create({ cwd: root, file, gzip: true }, ["package/package.json"]);
  return readFile(file);
}

async function pin(integrity: string) {
  await config({ mode: "enforce" });
  await save("miopa.allowlist.json", { packages: { widget: { generated: [{ kind: "pin", value: version, integrity }] } } });
}

function metadata(dist: object = {}, published = "2020-01-01T00:00:00Z") {
  return Response.json({
    name, time: { [version]: published },
    versions: { [version]: { name, version, dist: { tarball, ...dist } } }
  });
}

function respond(data: Response, body = new Response(archive)) {
  fetcher.mockClear().mockResolvedValueOnce(data).mockResolvedValueOnce(body);
}

async function check(code: number, ...options: string[]) {
  const result = await runCheck(["--json", ...options], root);
  expect(result.lines.join("\n")).not.toContain("SECRET");
  expect(result.exitCode, result.lines.join("\n")).toBe(code);
  expect(result.lines).toHaveLength(1);
  const report = JSON.parse(result.lines[0]);
  expect(report.exitCode).toBe(code);
  return report;
}

async function verify(status: "PASS" | "ERROR" | "BLOCK" | "BYPASS" | "MISSING", ...options: string[]) {
  const report = await check(status === "PASS" ? 0 : status === "ERROR" ? 2 : 1, "--verify-archives", ...options);
  expect(report.packages).toMatchObject([{ status }]);
  return report.packages[0];
}

beforeEach(async () => {
  root = await mkdtemp(path.join(os.tmpdir(), "miopa-check-archives-"));
  for (const key of Object.keys(process.env)) if (key.startsWith("MIOPA_")) vi.stubEnv(key, undefined);
  vi.spyOn(os, "homedir").mockReturnValue(path.join(root, "home"));
  vi.stubGlobal("fetch", fetcher.mockReset().mockRejectedValue(new Error("Unexpected fetch")));
  const settings = { registry: gate };
  vi.spyOn(client, "inspectClient").mockImplementation(async (dir, manager = "npm") => ({
    root: dir, manager, registries: client.clientRegistries(settings, manager),
    settings, lockDirs: [dir], manifests: [], ignoredConfigs: []
  }));
  await mkdir(path.join(root, "package"));
  archive = await pack(name, version);
  await config({});
  await lock();
});

afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  await rm(root, { recursive: true, force: true });
});

describe("miopa check --verify-archives", () => {
  it("leaves downloads opt-in and rejects offline and policy simulation before inspecting the project", async () => {
    for (const options of [["--offline"], ["--policy-file", "candidate.json"]]) {
      expect((await check(2, "--verify-archives", ...options)).error).toContain("miopa check");
    }
    expect(client.inspectClient).not.toHaveBeenCalled();
    expect((await check(0)).summary.PASS).toBe(1);
    expect(fetcher).not.toHaveBeenCalled();
  });

  it("distinguishes registry versions with build metadata in both directions", async () => {
    const build = version + "+cpu.1";
    const body = await pack(name, build);
    const integrity = sri("sha512", body);
    respond(metadata({ integrity }), new Response(body));
    await verify("BLOCK");

    const url = listing + "/-/widget-" + build + ".tgz";
    await save("package-lock.json", { lockfileVersion: 3, packages: { "node_modules/widget": { version: build } } });
    respond(Response.json({ name, versions: {
      [build]: { name, version: build, dist: { tarball: url, integrity } }
    } }), new Response(body));
    await verify("PASS");
    expect(urls()).toEqual([listing, url]);
  });

  it("checks the actual archive against a lock, a pin and registry metadata using different algorithms", async () => {
    await pin(sri("sha256"));
    await lock(sri("sha384"), tarball);
    respond(metadata({ integrity: sri("sha512") }));
    expect((await verify("PASS")).source).toBe("registry");
    expect(urls()).toEqual([listing, tarball]);
  });

  it("verifies a pnpm tar claim alongside an approved .tgz pin and registry digest", async () => {
    const digest = sri("sha512");
    const tar = sri("sha512", gunzipSync(archive));
    await pin(digest);
    const project = (integrity: string) => save("pnpm-lock.yaml", { lockfileVersion: "9.0",
      settings: { integrityTarget: "tar" }, packages: { [name + "@" + version]: { resolution: { integrity } } }
    });
    await project(tar);
    expect((await check(0, "--manager", "pnpm")).packages).toMatchObject([{ status: "WARN", reasonCode: "PIN_UNCONFIRMED" }]);
    expect(fetcher).not.toHaveBeenCalled();
    respond(metadata({ integrity: digest }));
    await verify("PASS", "--manager", "pnpm");
    await project(digest);
    respond(metadata({ integrity: digest }));
    expect(await verify("BLOCK", "--manager", "pnpm")).toMatchObject({ reasonCode: "INTEGRITY_MISMATCH" });
    await project(tar);
    await pin(tar);
    respond(metadata());
    expect(await verify("BLOCK", "--manager", "pnpm")).toMatchObject({ reasonCode: "INTEGRITY_MISMATCH" });
  });

  it("keeps the OSV warning and the archive result visible together", async () => {
    await config({ security: { malware: { enabled: true, action: "warn" } } });
    const close = vi.fn();
    vi.spyOn(osv, "openOsvReader").mockResolvedValue({
      find: () => "MAL-2026-1234", findAll: () => ["MAL-2026-1234"], close, history: () => [],
      lastCheck: Date.now, requireCurrent: () => {}
    });
    respond(metadata({ integrity: sri("sha512") }));
    const report = await check(0, "--verify-archives");
    expect(report.packages).toMatchObject([{
      status: "WARN", reasonCode: "OSV_MALWARE", suggestions: [expect.stringContaining("OSV")],
      reason: expect.stringMatching(/archive verified.*MAL-2026-1234/), checks: { Integrity: "PASS archive verified" }
    }]);
    respond(metadata({ integrity: sri("sha512", Buffer.from("wrong")) }));
    expect(await verify("BLOCK")).toMatchObject({
      reasonCode: "INTEGRITY_MISMATCH", reason: expect.stringContaining("MAL-2026-1234"),
      suggestions: [expect.stringContaining("OSV"), expect.stringContaining("trusted archive")]
    });
    expect(close).toHaveBeenCalledTimes(2);
  });

  it("accepts any one of the lock, metadata or approved pin when that is the only available digest", async () => {
    respond(metadata({ integrity: sri("sha512") }));
    await verify("PASS");
    await lock(sri("sha384"));
    respond(metadata());
    await verify("PASS");
    await lock();
    await pin(sri("sha256"));
    respond(metadata());
    await verify("PASS");
    expect(urls()).toEqual([listing, tarball]);
  });

  it("checks a custom archive path against the registry before accepting a locked URL", async () => {
    const custom = listing + "/-/custom.tgz";
    await lock(sri("sha512"), custom);
    respond(metadata({ tarball: custom }));
    await verify("PASS");
    expect(urls()).toEqual([listing, custom]);
    fetcher.mockClear().mockResolvedValueOnce(metadata());
    await verify("BLOCK");
    expect(urls()).toEqual([listing]);
    await lock(sri("sha512"), listing + "/-/widget-2.0.0.tgz");
    fetcher.mockClear();
    await verify("BLOCK");
    expect(urls()).toEqual([]);
  });

  it("can use a custom name when the lock omits the URL but rejects a different locked path", async () => {
    const custom = listing + "/-/custom.tgz";
    respond(metadata({ tarball: custom, integrity: sri("sha512") }));
    await verify("PASS");
    expect(urls()).toEqual([listing, custom]);
    await lock(undefined, tarball);
    fetcher.mockClear().mockResolvedValueOnce(metadata({ tarball: custom, integrity: sri("sha512") }));
    await verify("BLOCK");
    expect(urls()).toEqual([listing]);
  });

  it("rejects reserved markers and another package's path even without a lock URL", async () => {
    for (const url of [listing + "/-/widget-9.8.7.tgz", listing + "/-/miopa-local/file.tgz", listing + "/-/miopa-registry/1.2.3.tgz",
      listing + "/-/miopa%2dlocal/file.tgz", npm + "other/-/custom.tgz"]) {
      fetcher.mockClear().mockResolvedValueOnce(metadata({ tarball: url, integrity: sri("sha512") }));
      await verify("BLOCK");
      expect(urls()).toEqual([listing]);
    }
  });

  it("reports a missing registry response even when the release age check requests it first", async () => {
    await config({ security: { releaseAge: { minimumDays: 3 } } });
    fetcher.mockResolvedValueOnce(new Response("", { status: 404 }));
    expect((await verify("MISSING")).checks.ReleaseAge).toContain("MISSING");
    expect(urls()).toEqual([listing]);
  });

  it("blocks when the archive has no digest evidence", async () => {
    fetcher.mockResolvedValueOnce(metadata());
    await verify("BLOCK");
    expect(urls()).toEqual([listing]);
  });

  it("rejects conflicting pin metadata before downloading", async () => {
    await pin(sri("sha512"));
    fetcher.mockResolvedValueOnce(metadata({ integrity: sri("sha512", Buffer.from("replacement")) }));
    await verify("BLOCK");
    expect(urls()).toEqual([listing]);
  });

  it("checks a registry shasum in addition to the lock's stronger digest", async () => {
    await lock(sri("sha512"));
    respond(metadata({ shasum: createHash("sha1").update(archive).digest("hex") }));
    await verify("PASS");
    respond(metadata({ shasum: "0".repeat(40) }));
    await verify("BLOCK");
    expect(urls()).toEqual([listing, tarball]);
  });

  it("does not allow two correct digest sources to override a third one that disagrees", async () => {
    const different = Buffer.from("replacement");
    for (const wrong of ["pin", "lock", "registry"]) {
      await pin(sri("sha256", wrong === "pin" ? different : archive));
      await lock(sri("sha384", wrong === "lock" ? different : archive));
      respond(metadata({ integrity: sri("sha512", wrong === "registry" ? different : archive) }));
      await verify("BLOCK");
      expect(urls()).toEqual([listing, tarball]);
    }
  });

  it("checks the strongest lock digest even when a weaker one matches", async () => {
    await lock(sri("sha256") + " " + sri("sha512", Buffer.from("different")));
    respond(metadata({ integrity: sri("sha384") }));
    await verify("BLOCK");
    expect(urls()).toEqual([listing, tarball]);
  });

  it("rejects duplicate keys or malformed UTF-8 even if the registry digest matches", async () => {
    for (const extra of [Buffer.from('"name":"different",'), Buffer.from([34, 255, 34, 58, 49, 44])]) {
      const manifest = Buffer.concat([Buffer.from("{"), extra, Buffer.from('"name":"widget","version":"1.2.3"}')]);
      await writeFile(path.join(root, "package/package.json"), manifest);
      const file = path.join(root, "malformed.tgz");
      await create({ cwd: root, file, gzip: true }, ["package/package.json"]);
      const bytes = await readFile(file);
      respond(metadata({ integrity: sri("sha512", bytes) }), new Response(bytes));
      await verify("BLOCK");
    }
  });

  it("rejects corrupt archives and unexpected manifest identities even if the digest matches", async () => {
    for (const body of [Buffer.from("not gzip"), await pack("other", version), await pack(name, "1.2.4")]) {
      respond(metadata({ integrity: sri("sha512", body) }), new Response(body));
      await verify("BLOCK");
      expect(urls()).toEqual([listing, tarball]);
    }
  });

  it("does not query denied, unapproved or bypassed sources", async () => {
    await config({ security: { denylist: { widget: "*" } } });
    await verify("BLOCK");
    await config({ mode: "enforce" });
    await save("miopa.allowlist.json", { packages: {} });
    await verify("BLOCK");
    await pin(sri("sha512"));
    await lock(sri("sha512", Buffer.from("different")));
    await verify("BLOCK");
    await lock(undefined, "https://outside.invalid/SECRET/widget.tgz");
    await verify("BYPASS");
    expect(fetcher).not.toHaveBeenCalled();
  });

  it("shares the publication time lookup and skips the tarball while the waiting period applies", async () => {
    await config({ security: { releaseAge: { minimumDays: 3 } } });
    fetcher.mockResolvedValueOnce(metadata({ integrity: sri("sha512") }, new Date().toISOString()));
    expect(await verify("BLOCK")).toMatchObject({ reasonCode: "RELEASE_TOO_NEW", checks: { ReleaseAge: expect.stringContaining("BLOCK") } });
    expect(urls()).toEqual([listing]);
    respond(metadata({ integrity: sri("sha512") }));
    expect((await verify("PASS")).checks.ReleaseAge).toBe("PASS");
    expect(urls()).toEqual([listing, tarball]);
  });

  it("distinguishes an absent locked version from a broken registry response", async () => {
    fetcher.mockResolvedValueOnce(Response.json({ name, versions: {} }));
    await verify("MISSING");
    const duplicate = (await metadata({ integrity: sri("sha512") }).text()).replace('"dist":', '"dist":{},"dist":');
    for (const response of [new Response(duplicate), new Response("{SECRET"), Response.json({ name: "other", versions: {} }),
      Response.json({ name, versions: [] })]) {
      fetcher.mockResolvedValueOnce(response);
      await verify("ERROR");
    }
    expect(urls()).toEqual(Array(5).fill(listing));
  });

  it("distinguishes missing and inaccessible metadata or archives from service failures", async () => {
    for (const [code, status] of [[404, "MISSING"], [410, "MISSING"], [401, "BLOCK"], [403, "BLOCK"], [503, "ERROR"]] as const) {
      fetcher.mockClear().mockResolvedValueOnce(new Response("SECRET", { status: code }));
      const reasonCode = status === "MISSING" ? "REGISTRY_MISSING" : status === "BLOCK" ? "REGISTRY_ACCESS_DENIED" : "REGISTRY_UNAVAILABLE";
      expect((await verify(status)).reasonCode).toBe(reasonCode);
      expect(urls()).toEqual([listing]);
      respond(metadata({ integrity: sri("sha512") }), new Response("SECRET", { status: code }));
      expect((await verify(status)).reasonCode).toBe(reasonCode);
      expect(urls()).toEqual([listing, tarball]);
    }
  });

  it("does not treat network failures or partial metadata and archives as verified", async () => {
    for (const resource of ["metadata", "archive"]) {
      const data = () => metadata({ integrity: sri("sha512") });
      const body = () => resource === "metadata" ? data().body : archive;
      for (const response of [undefined, new Response(body(), { status: 206 }),
        new Response(body(), { headers: { "content-range": "bytes 0-10/20" } })]) {
        fetcher.mockClear();
        if (resource === "archive") fetcher.mockResolvedValueOnce(data());
        if (response) fetcher.mockResolvedValueOnce(response);
        else fetcher.mockRejectedValueOnce(new Error("SECRET unreachable"));
        await verify("ERROR");
        expect(urls()).toEqual(resource === "metadata" ? [listing] : [listing, tarball]);
      }
    }
  });

  it("rejects malformed and foreign tarball URLs without following them", async () => {
    for (const location of ["not a URL", "https://other.invalid/widget/-/widget-1.2.3.tgz?SECRET",
      "https://user:SECRET@registry.npmjs.org/widget/-/widget-1.2.3.tgz"]) {
      fetcher.mockClear().mockResolvedValueOnce(metadata({ tarball: location, integrity: sri("sha512") }));
      const result = await runCheck(["--verify-archives", "--json"], root);
      expect([1, 2]).toContain(result.exitCode);
      expect(result.lines.join("\n")).not.toContain("SECRET");
      expect(urls()).toEqual([listing]);
    }
  });

  it("refuses cross-origin redirects for both the metadata and the body", async () => {
    for (const archiveRequest of [false, true]) {
      fetcher.mockClear();
      if (archiveRequest) fetcher.mockResolvedValueOnce(metadata({ integrity: sri("sha512") }));
      fetcher.mockResolvedValueOnce(Response.redirect("https://outside.invalid/SECRET", 302));
      const result = await runCheck(["--verify-archives", "--json"], root);
      expect([1, 2]).toContain(result.exitCode);
      expect(result.lines.join("\n")).not.toContain("SECRET");
      expect(urls()).toEqual(archiveRequest ? [listing, tarball] : [listing]);
      expect(["manual", "error"]).toContain(fetcher.mock.calls.at(-1)?.[1]?.redirect);
    }
  });

  it("downloads a scoped pnpm package from its assigned registry using only the matching credentials", async () => {
    const pkg = "@team/widget";
    const bytes = await pack(pkg, version);
    const registry = Fastify();
    const received: { path: string; auth?: string }[] = [];
    const file = "/private/@team/widget/-/widget-1.2.3.tgz";
    registry.get("/*", async (req, reply) => {
      const path = decodeURIComponent(req.url);
      received.push({ path, auth: req.headers.authorization });
      if (path === file) return bytes;
      if (path !== "/private/" + pkg) return reply.code(404).send();
      return { name: pkg, versions: { [version]: {
        name: pkg, version, dist: { tarball: base + file, integrity: sri("sha512", bytes) }
      } } };
    });
    const base = await registry.listen({ host: "127.0.0.1", port: 0 });
    try {
      fetcher.mockImplementation(async (url, init) => {
        if (new URL(String(url)).origin !== base) throw new Error("Unexpected upstream");
        return originalFetch(url, init);
      });
      await config({ packageSources: { "@team/*": base + "/private/" } });
      await writeFile(path.join(root, ".npmrc"), "//" + new URL(base).host + "/private/:_authToken=SECRET\n");
      await save("pnpm-lock.yaml", { lockfileVersion: "9.0", packages: {
        [pkg + "@" + version]: { resolution: {
          tarball: gate + pkg + "/-/miopa-registry/" + version + ".tgz", integrity: sri("sha384", bytes)
        } }
      } });
      expect((await verify("PASS", "--manager", "pnpm")).source).toBe("assigned");
      expect(received).toEqual(["/private/" + pkg, file].map(path => ({ path, auth: "Bearer SECRET" })));
    } finally {
      await registry.close();
    }
  });
});
