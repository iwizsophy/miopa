import { createServer } from "node:http";
import { once } from "node:events";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { resolveStartCommandOptions } from "../src/config";
import { runStatus } from "../src/status";
import { ReleaseCache, releaseCacheFile } from "../src/release-cache";
import { statusId } from "../src/status-probe";
import { createServer as createGate, startServer } from "../src/server";
import { distribution } from "./distribution-fixture";

let cwd: string;
beforeEach(async () => {
  cwd = await mkdtemp(path.join(os.tmpdir(), "miopa-status-"));
  for (const key of Object.keys(process.env)) if (key.startsWith("MIOPA_")) vi.stubEnv(key, undefined);
  vi.stubEnv("MIOPA_RELEASE_CACHE_DIR", path.join(cwd, "releases"));
  vi.stubEnv("MIOPA_POLICY_CACHE_DIR", path.join(cwd, "policy"));
  vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("Unexpected upstream request")));
});
afterEach(async () => {
  expect(fetch).not.toHaveBeenCalled();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  await rm(cwd, { recursive: true, force: true });
});

it("reports a workstation without shared controls, and refuses an unrelated configuration", async () => {
  await writeFile(path.join(cwd, "miopa.config.json"), '{"mode":"through"}');
  await writeFile(path.join(cwd, "other.json"), '{"mode":"through"}');
  const app = await startServer({ ...await resolveStartCommandOptions([], cwd), port: 0 });
  try {
    const args = ["--port", String(app.addresses()[0].port), "--json"];
    expect(JSON.parse((await runStatus(args, cwd)).lines[0])).toMatchObject({
      delivery: "ACTIVE", policy: { state: "NONE", appliedRevision: null }, github: { packages: 0 }, exitCode: 0
    });
    expect((await runStatus([...args, "--config", "other.json"], cwd)).exitCode).toBe(2);
  } finally { await app.close(); }
});

it("rejects ambiguous CLI input and never tries arbitrary addresses", async () => {
  for (const args of [["--unknown"], ["--config", "secret"], ["--port", "-1"], ["--port", "65536"], ["--port", "0"], ["--json"]]) {
    const result = await runStatus([...args, "--json"], cwd);
    expect(JSON.parse(result.lines[0])).toMatchObject({ exitCode: 2, error: expect.any(String) });
    expect(result.lines[0]).not.toContain("secret");
  }
  vi.stubEnv("MIOPA_HOST", "example.invalid");
  expect((await runStatus([], cwd)).lines[0]).toContain("UNCONFIRMED");
});

it("distinguishes an empty release cache from an unreadable cache and never prints private paths", async () => {
  await writeFile(path.join(cwd, "miopa.config.json"), JSON.stringify({ host: "example.invalid",
    githubReleases: { widget: { repository: "private/team", versionRange: "*", assetPattern: "*.tgz" } } }));
  const file = releaseCacheFile(await resolveStartCommandOptions([], cwd));
  const inspect = async () => JSON.parse((await runStatus(["--json"], cwd)).lines[0]);
  expect((await inspect()).github).toMatchObject({ packages: 1, cachedVersions: 0, archiveBytes: 0 });
  await mkdir(file, { recursive: true });
  const report = await inspect();
  expect(report.error).toMatch(/cache/);
  expect(JSON.stringify(report)).not.toMatch(/private|releases.sqlite|miopa-status/);
});

it("counts only active mappings, flags unverified copies and caps reported grace without refreshing", async () => {
  await writeFile(path.join(cwd, "miopa.config.json"), JSON.stringify({ host: "example.invalid",
    githubReleases: { widget: { repository: "private/team", versionRange: "*", assetPattern: "*.tgz", offlineGraceHours: 1 } } }));
  const options = await resolveStartCommandOptions([], cwd);
  (await ReleaseCache.open(options)).close();
  const { DatabaseSync } = await import("node:sqlite");
  const db = new DatabaseSync(releaseCacheFile(options));
  const key = JSON.stringify(["widget", "private/team", "*.tgz"]);
  const checked = Date.now() - 60_000;
  try {
    const add = db.prepare("INSERT INTO archives VALUES (?, ?, 'private-digest', ?)");
    add.run(key, "1.0.0", Buffer.of(1));
    add.run(key, "1.1.0", Buffer.of(2, 3));
    add.run(key, "1.2.0", null);
    add.run("other", "2.0.0", Buffer.of(4, 5));
    db.prepare("INSERT INTO release_checks VALUES (?, '1.1.0', ?, ?, 0, 'private-credential')")
      .run(key, checked, checked + 72 * 3_600_000);
    db.prepare("INSERT INTO metadata VALUES (?, '1.1.0', 'private-digest', 0, 'digest', ?)").run(key, Buffer.of(1, 2));
  } finally { db.close(); }
  const result = await runStatus(["--json"], cwd);
  expect(JSON.parse(result.lines[0])).toMatchObject({ delivery: "UNCONFIRMED", exitCode: 2,
    github: { cachedVersions: 2, archiveBytes: 3, metadataBytes: 2, versions: [
      { version: "1.0.0", checkedAt: null, graceUntil: null, restricted: true },
      { version: "1.1.0", graceUntil: new Date(checked + 3_600_000).toISOString(), restricted: false }
    ] } });
  expect(result.lines[0]).not.toContain("private");
  expect((await runStatus([], cwd)).lines.join(" ")).toContain("widget@1.0.0 checked -, grace until - (restricted)");
});

it("reports an existing shared archive as restricted until a release proof has been verified", async () => {
  const noNetwork = fetch;
  vi.stubEnv("GH_TOKEN", "test-token");
  const { source, doc, release, state, paths, verify } = await distribution(cwd, "widget");
  try {
    state.document = { ...doc, githubReleases: { widget: { ...release, onDemand: false } } };
    const configure = (requireAttestation: boolean) => writeFile(path.join(cwd, "miopa.config.json"),
      JSON.stringify({ mode: "through", host: "example.invalid", sharedPolicy: { ...source, requireSignature: true, requireAttestation } }));
    const sync = async () => (await createGate(await resolveStartCommandOptions([], cwd))).close();
    const inspect = async (restricted: boolean) => {
      const requests = paths.length;
      const result = await runStatus(["--json"], cwd);
      expect(JSON.parse(result.lines[0])).toMatchObject({ policy: { state: "CACHED_ONLY" },
        github: { packages: 1, cachedVersions: 1, versions: [{ name: "widget", version: "1.0.0", restricted }] } });
      expect(result.lines[0]).not.toMatch(/test-token|example\/pkg|example\/policy/);
      expect(paths).toHaveLength(requests);
    };
    await configure(false);
    await sync();
    await inspect(false);
    await configure(true);
    await inspect(true);
    expect(verify).not.toHaveBeenCalled();
    await sync();
    await inspect(false);
    expect(verify).toHaveBeenCalledOnce();
    const { DatabaseSync } = await import("node:sqlite");
    const db = new DatabaseSync(releaseCacheFile(await resolveStartCommandOptions([], cwd)));
    try { db.exec("UPDATE release_attestations SET checksum = 'damaged'"); }
    finally { db.close(); }
    await inspect(true);
  } finally {
    verify.mockRestore();
    vi.stubGlobal("fetch", noNetwork);
  }
});

it("discards malformed, oversized, inconsistent and redirected responses", async () => {
  const id = statusId(await resolveStartCommandOptions([], cwd));
  const good = { id, delivery: "ACTIVE", revision: null, policyId: null, checked: null, deadline: null, offline: false, suspendedCount: 0 };
  let body = "";
  const server = createServer((request, response) => {
    expect(request.headers.authorization).toBeUndefined();
    if (body === "redirect") response.writeHead(302, { Location: "https://secret.invalid" });
    response.end(body);
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  try {
    const address = server.address();
    if (!address || typeof address === "string") throw new Error();
    for (body of ["redirect", "secret", "secret".repeat(800), JSON.stringify({ ...good, revision: 3 }),
      JSON.stringify({ ...good, delivery: "secret" }), JSON.stringify({ ...good, suspendedCount: -1 })]) {
      const result = await runStatus(["--port", String(address.port), "--json"], cwd);
      expect(JSON.parse(result.lines[0])).toMatchObject({ delivery: "UNCONFIRMED", exitCode: 2 });
      expect(result.lines[0]).not.toContain("secret");
    }
  } finally { server.close(); }
});
