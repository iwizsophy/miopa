import { create } from "tar";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { Server } from "node:net";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { compareSharedPolicy } from "../src/diff-policy";
import { parsePolicy } from "../src/policy-document";
import { runPolicyReview } from "../src/policy-review";
import { declared, protectNames, validateUnreserve } from "../src/name-reservations";
import { resolveStartCommandOptions } from "../src/config";
import { createServer, startServer } from "../src/server";
import * as policyStore from "../src/policy-store";

const { cachedOptions, workstationNames } = policyStore;
const localFetch = globalThis.fetch;
const rule = { repository: "corp/core", versionRange: "1.x", assetPattern: "*.tgz" };
const policy = { schemaVersion: 1, revision: 7, githubReleases: { "@Corp/Core": rule }, security: {} } as const;
const external = "https://outside.example.org/";
const scope = { "@corp/*": "local" };
const pkg = "@corp/core";
let cwd: string;

beforeEach(async () => {
  cwd = await mkdtemp(path.join(os.tmpdir(), "miopa-reservations-"));
  vi.stubEnv("MIOPA_POLICY_CACHE_DIR", path.join(cwd, "cache"));
  vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("Unexpected network")));
});
afterEach(async () => {
  expect(fetch).not.toHaveBeenCalled();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  await rm(cwd, { recursive: true, force: true });
});

async function createArchive() {
  const file = path.join(cwd, "unrelated-name.tgz");
  await mkdir(path.join(cwd, "package"));
  await writeFile(path.join(cwd, "package/package.json"), JSON.stringify({ name: "@Corp/Core", version: "1.0.0" }));
  await create({ cwd, file, gzip: true }, ["package/package.json"]);
  return file;
}

it("keeps the local archive reservation if the port is occupied and releases it on a successful restart", async () => {
  const file = await createArchive();
  const base = { ...await resolveStartCommandOptions(["--mode", "through"], cwd), host: "127.0.0.1", port: 0 };
  const first = await startServer({ ...base, localDir: cwd });
  const release = { ...base, unreserve: [pkg] };
  try {
    const address = first.server.address();
    if (!address || typeof address === "string") throw new Error("Expected a TCP listener.");
    const metadata = await localFetch(`http://127.0.0.1:${address.port}/@corp%2Fcore`);
    expect(metadata.status).toBe(200);
    expect(await metadata.json()).toMatchObject({ name: pkg, "dist-tags": { latest: "1.0.0" } });
    await rm(file);
    expect((await cachedOptions(base)).packageSources).toEqual({ [pkg]: "local" });
    await expect(startServer({ ...release, port: address.port })).rejects.toMatchObject({ code: "EADDRINUSE" });
    expect((await cachedOptions(base)).packageSources).toEqual({ [pkg]: "local" });
  } finally { await first.close(); }
  await (await startServer(release)).close();
  expect((await cachedOptions(base)).packageSources).toBeUndefined();
});

it("withholds reads and writes during activation and closes the listener on a reservation conflict", async () => {
  const base = { ...await resolveStartCommandOptions(["--mode", "through"], cwd), host: "127.0.0.1", port: 0 };
  const original = policyStore.workstationNames;
  const listen = vi.spyOn(Server.prototype, "listen");
  const observed: number[] = [];
  const store = vi.spyOn(policyStore, "workstationNames").mockImplementation(async (...args) => {
    if (args[1]) {
      const address = listen.mock.contexts[0]?.address();
      if (!address || typeof address === "string") throw new Error("Expected a TCP listener.");
      for (const method of ["GET", "POST"]) {
        const response = await localFetch(`http://127.0.0.1:${address.port}/@corp%2Fcore`, { method });
        observed.push(response.status);
        expect(response.headers.get("cache-control")).toBe("no-store");
        expect(await response.json()).toMatchObject({ code: "MIOPA_POLICY_UNAVAILABLE", error: "startup in progress" });
      }
      // Another startup changes the workstation history before we commit.
      await original({ ...base, packageSources: scope }, true);
    }
    return original(...args);
  });
  try {
    await expect(startServer(base)).rejects.toThrow("changed during startup");
    expect(observed).toEqual([503, 503]);
    expect(listen.mock.contexts[0].listening).toBe(false);
    expect((await cachedOptions(base)).packageSources).toEqual(scope);
  } finally {
    store.mockRestore();
    listen.mockRestore();
  }
});

it("reserves loose manifest names only after startup, even after deletion or removing localDir", async () => {
  const file = await createArchive();
  const base = await resolveStartCommandOptions(["--mode", "through"], cwd);
  const indexed = { ...base, localDir: cwd };
  await expect(createServer({ ...indexed, unreserve: [pkg] })).rejects.toThrow(/unreserve/);
  await expect(createServer({ ...indexed, packageSources: { [pkg]: external } })).rejects.toThrow(/conflict/);
  expect((await cachedOptions(base)).packageSources).toBeUndefined();
  const app = await createServer(indexed);
  await app.close();
  await rm(file);
  for (const options of [indexed, base]) {
    const next = await createServer(options);
    try {
      expect((await next.inject("/@corp%2Fcore")).statusCode).toBe(404);
      expect((await next.inject("/@corp/core/-/core-99.0.0.tgz")).statusCode).toBe(404);
    } finally { await next.close(); }
  }
  await expect(createServer({ ...base, packageSources: { [pkg]: external } })).rejects.toThrow(/unreserve/);
  await (await createServer({ ...base, unreserve: [pkg] })).close();
  expect((await cachedOptions(base)).packageSources).toBeUndefined();
});

it("proposes a portable reservation for a retired package without changing the file", async () => {
  const file = path.join(cwd, "policy.json");
  const data = JSON.stringify(policy);
  await writeFile(file, data);
  const report = await runPolicyReview(["retire", pkg, "--file", "policy.json"], cwd);
  expect(report.exitCode).toBe(0);
  const next = await parsePolicy(report.lines[0]);
  expect(next).toEqual({ schemaVersion: 1, revision: 8, packageSources: { [pkg]: "local" }, security: {} });
  expect(compareSharedPolicy(policy, next).map(r => r.code)).not.toContain("NAME_RESERVATION_LOST");
  expect(await readFile(file, "utf8")).toBe(data);
});

it("retains existing settings, other mappings and the original spelling of a local selector", async () => {
  const original = { ...policy, packageSources: { "@CORP/core": "local" },
    githubReleases: { ...policy.githubReleases, other: rule } };
  await writeFile(path.join(cwd, "miopa.policy.json"), JSON.stringify(original));
  const report = await runPolicyReview(["retire", "@CORP/Core"], cwd);
  expect(await parsePolicy(report.lines[0])).toEqual({ ...original, revision: 8, githubReleases: { other: rule } });
});

it("rejects an unknown mapping, unreadable file, invalid arguments, expired policy and unsafe revision", async () => {
  const file = path.join(cwd, "miopa.policy.json");
  for (const args of [[], ["--file"], [pkg, "--json"], [pkg], ["unknown"]]) {
    expect((await runPolicyReview(["retire", ...args], cwd)).exitCode).toBe(2);
  }
  for (const doc of [{ ...policy, githubReleases: {} }, { ...policy, expiresAt: "2001-01-01T00:00:00Z" },
    { ...policy, revision: Number.MAX_SAFE_INTEGER }]) {
    await writeFile(file, JSON.stringify(doc));
    expect((await runPolicyReview(["retire", pkg], cwd)).exitCode).toBe(2);
  }
});

it("flags lost names and new scope exceptions without a lockfile but respects covered names", () => {
  const original = { ...policy, packageSources: { ...scope, "@corp/repo": external } };
  const removed = { schemaVersion: 1, revision: 8, security: {} } as const;
  const risks = (next: Parameters<typeof compareSharedPolicy>[1]) =>
    compareSharedPolicy(original, next).filter(r => r.code === "NAME_RESERVATION_LOST").map(r => r.subject);
  expect(risks(removed)).toEqual(["@corp/*", pkg]);
  expect(risks({ ...removed, packageSources: original.packageSources })).toEqual([]);
  const exception = { ...removed, packageSources: { ...original.packageSources, [pkg]: external } };
  expect(risks(exception)).toEqual([pkg]);
  expect(compareSharedPolicy(original, { ...exception, unreserve: [pkg] })).toContainEqual(
    expect.objectContaining({ code: "NAME_UNRESERVED", subject: pkg }));
  expect(compareSharedPolicy(removed, { ...removed, unreserve: [pkg] })[0].code).toBe("NAME_UNRESERVED");
});

it("distinguishes release of an inherited scope from loss of an exact reservation", () => {
  const base = { schemaVersion: 1, revision: 7, packageSources: scope } as const;
  const next = { schemaVersion: 1 as const, revision: 8, packageSources: { [pkg]: external }, unreserve: ["@corp/*"] };
  const lost = (before: Parameters<typeof compareSharedPolicy>[0]) =>
    compareSharedPolicy(before, next).filter(r => r.code === "NAME_RESERVATION_LOST").map(r => r.subject);
  expect(lost(base)).toEqual([]);
  expect(lost({ ...base, githubReleases: policy.githubReleases })).toEqual([pkg]);
});

it("rejects a release covered by an inherited local scope unless it names a registry exception", () => {
  const before = declared({ ...policy, packageSources: scope });
  expect(() => protectNames({ unreserve: [pkg] }, before)).toThrow(/unreserve/);
  expect(protectNames({ unreserve: [pkg], packageSources: { [pkg]: external } }, before).packageSources)
    .toEqual({ ...scope, [pkg]: external });
});

it.each([
  { githubReleases: { "bad name": rule } },
  { githubReleases: { other: {} } },
  { githubReleases: policy.githubReleases, packageSources: { "@corp/*": external } }
])("rejects invalid workstation release settings before committing any reservations %#", async invalid => {
  const file = path.join(cwd, "miopa.config.json");
  const options = async (settings: object) => {
    await writeFile(file, JSON.stringify(settings));
    return resolveStartCommandOptions([], cwd);
  };
  await workstationNames(await options({ packageSources: { previous: "local" } }), true);
  const broken = await options({ ...invalid, unreserve: ["previous"] });
  await expect(workstationNames(broken, true)).rejects.toThrow();
  const recovered = await workstationNames(await options({}), true);
  expect(recovered.packageSources).toEqual({ previous: "local" });
});

it("rejects malformed or conflicting release declarations", async () => {
  for (const unreserve of [null, [], "a", [1], ["a", "a"], ["@A/b"], ["foo/*"], ["*"], [pkg]]) {
    await expect(parsePolicy(JSON.stringify({ ...policy, unreserve }))).rejects.toThrow();
  }
  expect(() => validateUnreserve({ packageSources: scope, unreserve: [pkg] })).toThrow();
  expect(() => validateUnreserve({ packageSources: scope, unreserve: ["@corp/*"] })).toThrow();
});

it("protects inherited scopes, keeps existing exceptions and requires explicit release of new exceptions", () => {
  const before = declared({ packageSources: { ...scope, "@corp/existing": external } });
  const exception = { packageSources: { ...scope, "@corp/existing": external, [pkg]: external } };
  expect(() => protectNames(exception, before)).toThrow(/unreserve/);
  expect(protectNames({ ...exception, unreserve: [pkg] }, before).packageSources).toEqual(exception.packageSources);
  expect(protectNames({ packageSources: { [pkg]: external }, unreserve: ["@corp/*"] }, before)
    .packageSources).toEqual({ [pkg]: external });
});

it("keeps a workstation reservation when a proposed release cannot start", async () => {
  const options = async (settings: object) => {
    await writeFile(path.join(cwd, "miopa.config.json"), JSON.stringify({ mode: "through", port: 4873, ...settings }));
    return resolveStartCommandOptions([], cwd);
  };
  const app = await createServer(await options({ packageSources: { [pkg]: "local" } }));
  await app.close();
  await expect(createServer(await options({
    unreserve: [pkg], packageSources: { [pkg]: "http://127.0.0.1:4873/" }
  }))).rejects.toThrow(/Miopa itself/);
  const next = await cachedOptions(await options({}));
  expect(next.packageSources).toEqual({ [pkg]: "local" });
  const accepted = await createServer(await options({ unreserve: [pkg] }));
  await accepted.close();
  expect((await cachedOptions(await options({}))).packageSources).toBeUndefined();
});

it("does not erase a reservation added by another process during startup", async () => {
  const raw = await resolveStartCommandOptions([], cwd);
  const prepared = await workstationNames(raw);
  await workstationNames({ ...raw, packageSources: scope }, true);
  await expect(workstationNames(raw, true, prepared)).rejects.toThrow(/changed during startup/);
  expect((await cachedOptions(raw)).packageSources).toEqual(scope);
});

it("retains local configuration names across restarts and keeps inspection read-only", async () => {
  const options = async (body: object) => {
    await writeFile(path.join(cwd, "miopa.config.json"), JSON.stringify(body));
    return resolveStartCommandOptions([], cwd);
  };
  const first = await options({ githubReleases: policy.githubReleases, packageSources: scope });
  await workstationNames(first, true);
  const empty = await options({});
  expect((await cachedOptions(empty)).packageSources).toEqual({ ...scope, [pkg]: "local" });
  const released = await options({ unreserve: ["@corp/*"] });
  expect((await cachedOptions(released)).packageSources).toEqual({ [pkg]: "local" });
  expect((await cachedOptions(empty)).packageSources).toHaveProperty("@corp/*");
  const replacement = await options({ packageSources: { [pkg]: external } });
  await expect(workstationNames(replacement, true)).rejects.toThrow(/unreserve/);
  await workstationNames(await options({ unreserve: ["@corp/*", pkg] }), true);
  expect((await cachedOptions(empty)).packageSources).toBeUndefined();
  await expect(options({ unreserve: "x" })).rejects.toThrow();
});
