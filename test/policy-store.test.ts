import { createHash } from "node:crypto";
import { lstat, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { parsePolicy } from "../src/policy-document";
import { maxPolicyBytes, PolicyOffline } from "../src/policy-source";
import { cachedOptions, checkPolicyHistory, policyFile, updatePolicy } from "../src/policy-store";
import type { StartCommandOptions } from "../src/types";

vi.mock("node:fs/promises", async importOriginal => {
  const fs = await importOriginal<typeof import("node:fs/promises")>();
  return { ...fs, lstat: vi.fn(fs.lstat) };
});

const now = Date.UTC(2027, 0, 1);
const hour = 3_600_000;
const timestamp = (offset: number) => new Date(now + offset).toISOString();
const hash = (body: string) => createHash("sha256").update(body).digest("hex");
const integrity = "sha512-" + createHash("sha512").update("archive").digest("base64");
const pin = { kind: "pin", value: "1.0.0", integrity };
const allowlist = { packages: { pkg: { generated: [pin] } } };
const document = {
  schemaVersion: 1, revision: 2, allowlist,
  packageSources: { "@team/*": "local" },
  security: { denylist: { shared: "1.x" } }
};
const body = JSON.stringify(document, null, 2) + "\n";

describe("shared policy documents", () => {
  it("allows each supported control independently, including repeated keys in separate objects", async () => {
    for (const control of [
      { packageSources: document.packageSources }, { security: document.security }, { allowlist },
      { allowlist: { packages: { pkg: { manual: [pin], generated: [pin] }, other: { generated: [], note: '"value":{ }' } } } }
    ]) {
      const value = { schemaVersion: 1, revision: 1, expiresAt: timestamp(hour), ...control };
      expect(await parsePolicy(JSON.stringify(value))).toEqual(value);
    }
  });

  it("rejects duplicate keys even when escaped or nested within arrays", async () => {
    for (const text of [
      '{"schemaVersion":1,"revision":1,"revision":2,"security":{}}',
      '{"schemaVersion":1,"revision":1,"\\u0072evision":2,"security":{}}',
      '{"schemaVersion":1,"revision":2,"security":{"denylist":{"x":"*","x":"1.x"}}}',
      '{"schemaVersion":1,"revision":2,"packageSources":{"pkg":"local","pkg":"https://test.invalid/"}}',
      '{"schemaVersion":1,"revision":2,"allowlist":{"packages":{"pkg":{"generated":[{"kind":"pin","value":"1.0.0","val\\u0075e":"2.0.0"}]}}}}'
    ]) await expect(parsePolicy(text)).rejects.toThrow(/Invalid shared policy/);
  });

  it("rejects malformed or unsupported documents without exposing their contents", async () => {
    const invalid = [
      null, [], {}, { schemaVersion: 1, revision: 1 }, { ...document, schemaVersion: 2 },
      ...[0, -1, 1.5, "1", Number.MAX_SAFE_INTEGER + 1].map(revision => ({ ...document, revision })),
      { ...document, expiresAt: "2027-02-30T00:00:00Z" }, { ...document, expiresAt: 123 },
      { ...document, localDir: "private-value" }, { ...document, sharedPolicy: { repository: "a/b" } },
      { ...document, security: { malware: { enabled: true, historyDays: 30 } } },
      { ...document, security: { denylist: { pkg: "private-value" } } },
      { ...document, packageSources: { pkg: "https://user:private-value@host.test/" } },
      { ...document, allowlist: { packages: { pkg: { generated: [{ ...pin, integrity: "private-value" }] } } } }
    ];
    for (const text of ["{", "\uFEFF" + body, body + " ".repeat(maxPolicyBytes), ...invalid.map(value => JSON.stringify(value))]) {
      const result = parsePolicy(text);
      await expect(result).rejects.toThrow(/Invalid shared policy/);
      await expect(result).rejects.not.toThrow("private-value");
    }
  });
});

describe("persistent shared policy", () => {
  const fetcher = vi.fn<typeof fetch>();
  const respond = (text = body) => fetcher.mockResolvedValueOnce(new Response(text));
  const unavailable = () => fetcher.mockResolvedValueOnce(new Response(null, { status: 503 }));
  let directory: string;
  let options: StartCommandOptions;
  let clock: number;
  beforeEach(async () => {
    directory = await mkdtemp(path.join(os.tmpdir(), "miopa-policy-"));
    options = {
      cwd: directory, configPath: "miopa.config.json", mode: "through", host: "127.0.0.1", port: 4873,
      exposeRequestIdHeader: false, sharedPolicy: { repository: "Org/Private", maxAgeHours: 2 },
      security: { denylist: { workstation: "*" } }, packageSources: { separate: "local" }
    };
    clock = now;
    vi.spyOn(Date, "now").mockImplementation(() => clock);
    vi.stubEnv("MIOPA_POLICY_CACHE_DIR", path.join(directory, "cache"));
    vi.stubEnv("GH_TOKEN", "test-credential");
    vi.stubGlobal("fetch", fetcher.mockReset());
  });
  afterEach(async () => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    await rm(directory, { recursive: true, force: true });
  });

  function withDatabase<T>(operation: (db: DatabaseSync) => T): T {
    const db = new DatabaseSync(policyFile(options));
    try { return operation(db); } finally { db.close(); }
  }
  const stored = () => withDatabase(db => db.prepare("SELECT * FROM policy WHERE id = 1").get());

  it("never restores a pending release after another process revokes access", async () => {
    respond();
    await updatePolicy(options);
    const release = JSON.stringify({ schemaVersion: 1, revision: 3, unreserve: ["@team/*"], security: {} });
    respond(release);
    await expect(updatePolicy(options, false, undefined, async () => {
      expect(stored()).toMatchObject({ revision: 3, digest: hash(release), body: null });
      fetcher.mockResolvedValueOnce(new Response(null, { status: 403 }));
      await expect(updatePolicy(options)).rejects.toThrow("HTTP 403");
    })).rejects.toThrow(/changed during activation/);
    await expect(cachedOptions(options)).rejects.toThrow(/No usable cached/);
    respond(JSON.stringify({ schemaVersion: 1, revision: 4, security: {} }));
    expect((await updatePolicy(options)).document.packageSources).toEqual(document.packageSources);
  });

  it("compares live diagnostics with the accepted revision without activating or reviving a policy", async () => {
    await checkPolicyHistory(options, 1, body);
    await expect(lstat(path.dirname(policyFile(options)))).rejects.toMatchObject({ code: "ENOENT" });
    respond();
    await updatePolicy(options);
    const before = stored();
    clock += hour;
    await checkPolicyHistory(options, 2, body);
    await checkPolicyHistory(options, 3, "candidate");
    await expect(checkPolicyHistory(options, 2, body.trim())).rejects.toThrow(/revision/);
    await expect(checkPolicyHistory(options, 1, body)).rejects.toThrow(/revision/);
    expect(stored()).toEqual(before);
    fetcher.mockResolvedValueOnce(new Response(null, { status: 403 }));
    await expect(updatePolicy(options)).rejects.toThrow();
    const revoked = stored();
    expect(revoked?.body).toBeNull();
    await expect(checkPolicyHistory(options, 1, body)).rejects.toThrow(/revision/);
    await checkPolicyHistory(options, 2, body);
    expect(stored()).toEqual(revoked);
    vi.stubEnv("MIOPA_POLICY_CACHE_DIR", "relative");
    await expect(checkPolicyHistory(options, 2, body)).rejects.toThrow(/absolute/);
  });

  it("scopes caches by configuration, repository, path and ref, independent of refresh frequency", () => {
    const file = policyFile(options);
    expect(path.dirname(file)).toBe(path.join(directory, "cache"));
    expect(path.basename(file)).toMatch(/^[a-f0-9]{64}\.sqlite$/);
    expect(policyFile({ ...options, configPath: "", sharedPolicy: { repository: "org/private", refreshMinutes: 7 } })).toBe(file);
    expect(policyFile({ ...options, configPath: "other.json" })).not.toBe(file);
    for (const change of [{ repository: "other/private" }, { path: "other.json" }, { ref: "other" }]) {
      expect(policyFile({ ...options, sharedPolicy: { ...options.sharedPolicy!, ...change } })).not.toBe(file);
    }
    vi.stubEnv("MIOPA_POLICY_CACHE_DIR", "relative");
    expect(() => policyFile(options)).toThrow(/absolute path/);
  });

  it("uses the platform cache root and ignores a relative user cache location", () => {
    vi.stubEnv("MIOPA_POLICY_CACHE_DIR", undefined);
    const variable = process.platform === "win32" ? "LOCALAPPDATA" : "XDG_CACHE_HOME";
    vi.stubEnv(variable, directory);
    expect(path.dirname(policyFile(options))).toBe(path.join(directory, "miopa", "policies"));
    vi.stubEnv(variable, "relative");
    vi.spyOn(os, "homedir").mockReturnValue(directory);
    const home = process.platform === "win32" ? "AppData/Local" : process.platform === "darwin" ? "Library/Caches" : ".cache";
    expect(path.dirname(policyFile(options))).toBe(path.join(directory, home, "miopa", "policies"));
    const renamed = policyFile({ ...options, configPath: "MIOPA.config.json" });
    expect(renamed === policyFile(options)).toBe(process.platform === "win32");
  });

  it("does not create a database for read-only diagnostics or when no source is configured", async () => {
    const local = { ...options, sharedPolicy: undefined };
    expect(await cachedOptions(local)).toBe(local);
    await expect(updatePolicy(local)).rejects.toThrow(/Configure sharedPolicy/);
    await expect(cachedOptions(options)).rejects.toThrow(/No cached shared policy/);
    await expect(readFile(policyFile(options))).rejects.toMatchObject({ code: "ENOENT" });
    expect(fetcher).not.toHaveBeenCalled();
    unavailable();
    await expect(updatePolicy(options, true)).rejects.toThrow(/No usable cached/);
  });

  it("persists the exact SHA-256 and reapplies both policies after reopening SQLite without network access", async () => {
    respond();
    expect(await updatePolicy(options)).toEqual({ document, digest: hash(body), checked: now, deadline: now + 2 * hour, offline: false });
    expect(stored()).toEqual({ id: 1, revision: 2, digest: hash(body), body, checked: now });
    expect((await readFile(policyFile(options))).includes("test-credential")).toBe(false);
    expect(await cachedOptions(options)).toMatchObject({
      policyRevision: 2, policyAllowlist: allowlist, mode: "through",
      packageSources: { "@team/*": "local", separate: "local" },
      security: { denylist: { shared: "1.x", workstation: "*" } }
    });
    expect(options.security).toEqual({ denylist: { workstation: "*" } });
    expect(fetcher).toHaveBeenCalledOnce();
    await expect(cachedOptions({ ...options, sharedPolicy: { ...options.sharedPolicy!, ref: "unverified" } }))
      .rejects.toThrow(/No cached/);
  });

  it.each(["directly", "after access denial"])("retains omitted GitHub names when upgrading a pre-0.8 cache %s", async pathTaken => {
    const name = "@team/widget";
    const previous = JSON.stringify({
      schemaVersion: 1, revision: 1, allowlist,
      githubReleases: { [name]: { repository: "team/packages", assetPattern: "widget-*.tgz", versionRange: "1.x" } }
    });
    await mkdir(path.dirname(policyFile(options)), { recursive: true });
    // Seed only the old table. No startup or diagnostic should be needed to migrate it.
    withDatabase(db => {
      db.exec(`CREATE TABLE policy(
        id INTEGER PRIMARY KEY CHECK(id=1), revision INTEGER NOT NULL, digest TEXT NOT NULL,
        body TEXT, checked INTEGER NOT NULL)`);
      db.prepare("INSERT INTO policy VALUES(1, 1, ?, ?, ?)").run(hash(previous), previous, now);
    });
    if (pathTaken === "after access denial") {
      fetcher.mockResolvedValueOnce(new Response(null, { status: 403 }));
      await expect(updatePolicy(options, true)).rejects.toThrow("HTTP 403");
      expect(stored()).toMatchObject({ revision: 1, digest: hash(previous), body: null });
      await expect(cachedOptions(options)).rejects.toThrow(/No usable cached/);
    }

    const next = { schemaVersion: 1, revision: 2, security: {} };
    respond(JSON.stringify(next));
    expect((await updatePolicy(options)).document).toEqual({ ...next, packageSources: { [name]: "local" } });
    expect(stored()?.body).toBe(JSON.stringify(next));
    const reopened = await cachedOptions(options);
    expect(reopened.packageSources).toEqual({ ...options.packageSources, [name]: "local" });
    expect(reopened.githubReleases).toBeUndefined();
    expect(reopened.policyAllowlist).toBeUndefined();

    respond(JSON.stringify({ ...next, revision: 3, unreserve: [name] }));
    await updatePolicy(options);
    expect((await cachedOptions(options)).packageSources).toEqual(options.packageSources);
  });

  it("never extends validity during offline retries and never silently falls back on explicit updates", async () => {
    respond();
    await updatePolicy(options);
    clock += 2 * hour - 1;
    unavailable();
    await expect(updatePolicy(options)).rejects.toBeInstanceOf(PolicyOffline);
    fetcher.mockRejectedValueOnce(Object.assign(new Error(), { code: "ENOTFOUND" }));
    expect(await updatePolicy(options, true)).toEqual({ document, digest: hash(body), checked: now, deadline: now + 2 * hour, offline: true });
    expect(stored()?.checked).toBe(now);
    clock++;
    unavailable();
    await expect(updatePolicy(options, true)).rejects.toThrow(/No usable cached/);
    await expect(cachedOptions(options)).rejects.toThrow(/No usable cached/);
    respond();
    expect(await updatePolicy(options)).toMatchObject({ checked: clock, deadline: clock + 2 * hour, offline: false });
  });

  it("uses the earlier document expiry and rejects expired online and offline snapshots", async () => {
    const expiring = JSON.stringify({ ...document, expiresAt: timestamp(hour) });
    respond(expiring);
    expect((await updatePolicy(options)).deadline).toBe(now + hour);
    clock += hour;
    unavailable();
    await expect(updatePolicy(options, true)).rejects.toThrow(/No usable cached/);
    respond(expiring);
    await expect(updatePolicy(options, true)).rejects.toThrow(/expired/);
    expect(stored()?.body).toBeNull();
  });

  it("does not discard a newer policy when a slower request returns an older revision", async () => {
    respond();
    await updatePolicy(options);
    let finish!: (response: Response) => void;
    fetcher.mockImplementationOnce(() => new Promise<Response>(resolve => { finish = resolve; }));
    const pending = updatePolicy(options, true);
    await vi.waitFor(() => expect(fetcher).toHaveBeenCalledTimes(2));
    const latest = JSON.stringify({ ...document, revision: 3 });
    respond(latest);
    await updatePolicy(options);
    // The retry encounters a transient failure. The newer copy is still usable.
    unavailable();
    finish(new Response(body));
    expect(await pending).toMatchObject({ document: { revision: 3 }, offline: true });
    expect(stored()).toMatchObject({ revision: 3, body: latest });
  });

  it("does not reinstate offline access with a stale successful response after a concurrent denial", async () => {
    respond();
    await updatePolicy(options);
    let finish!: (response: Response) => void;
    fetcher.mockImplementationOnce(() => new Promise<Response>(resolve => { finish = resolve; }));
    const pending = updatePolicy(options, true);
    await vi.waitFor(() => expect(fetcher).toHaveBeenCalledTimes(2));
    fetcher.mockResolvedValueOnce(new Response(null, { status: 404 }));
    await expect(updatePolicy(options)).rejects.toThrow("HTTP 404");
    unavailable();
    finish(new Response(body));
    await expect(pending).rejects.toThrow(/No usable cached/);
    expect(stored()).toMatchObject({ revision: 2, body: null });
  });

  it("bounds retries and preserves the latest result if another writer wins twice", async () => {
    respond();
    await updatePolicy(options);
    // Simulate a competing writer finishing during each fetch, including an
    // obsolete denial. A stale response must not invalidate its result.
    for (const revision of [3, 4]) {
      fetcher.mockImplementationOnce(async () => {
        const current = JSON.stringify({ ...document, revision });
        withDatabase(db => db.prepare("UPDATE policy SET revision=?, body=?, digest=?").run(revision, current, hash(current)));
        return new Response(null, { status: 404 });
      });
    }
    await expect(updatePolicy(options)).rejects.toThrow(/multiple updates/);
    expect((await cachedOptions(options)).policyRevision).toBe(4);
    expect(fetcher).toHaveBeenCalledTimes(3);
  });

  it("preserves the last revision and digest through a rollback or same-revision change", async () => {
    respond();
    await updatePolicy(options);
    for (const changed of [
      JSON.stringify({ ...document, revision: 1 }), JSON.stringify(document), JSON.stringify({ ...document, security: {} })
    ]) {
      respond(changed);
      await expect(updatePolicy(options, true)).rejects.toThrow(/revision/);
      expect(stored()).toMatchObject({ revision: 2, digest: hash(body), body: null });
      unavailable();
      await expect(updatePolicy(options, true)).rejects.toThrow(/No usable cached/);
    }
    respond();
    await updatePolicy(options);
    expect(stored()?.body).toBe(body);
    respond(JSON.stringify({ ...document, revision: 3, security: {} }));
    expect((await updatePolicy(options)).document.revision).toBe(3);
    respond();
    await expect(updatePolicy(options)).rejects.toThrow(/revision/);
    expect(stored()?.revision).toBe(3);
  });

  it.each([401, 403, 404])("suspends cache use on private repository denial (HTTP %i), including after restart", async status => {
    respond();
    await updatePolicy(options);
    fetcher.mockResolvedValueOnce(new Response("secret", { status }));
    await expect(updatePolicy(options, true)).rejects.toThrow("HTTP " + status);
    await expect(cachedOptions(options)).rejects.toThrow(/No usable cached/);
    expect(stored()).toMatchObject({ revision: 2, digest: hash(body), body: null });
    unavailable();
    await expect(updatePolicy(options, true)).rejects.toThrow(/No usable cached/);
    respond(JSON.stringify({ ...document, revision: 1 }));
    await expect(updatePolicy(options)).rejects.toThrow(/revision/);
  });

  it("suspends cached authorization on malformed responses, including BOM-prefixed replays", async () => {
    for (const text of ["{}", "\uFEFF" + body, body.replace('"revision": 2', '"revision": 2, "revision": 3')]) {
      respond();
      await updatePolicy(options);
      respond(text);
      await expect(updatePolicy(options, true)).rejects.toThrow(/Invalid shared policy/);
      await expect(cachedOptions(options)).rejects.toThrow(/No usable cached/);
    }
  });

  it("detects modified bytes, contradictory metadata, invalid policy data and a clock moving backwards", async () => {
    respond();
    await updatePolicy(options);
    clock--;
    await expect(cachedOptions(options)).rejects.toThrow(/No usable cached/);
    clock = now;
    for (const [text, digest, revision] of [
      [body + " ", hash(body), 2], [body, hash(body), 3], ["{}", hash("{}"), 2]
    ] as const) {
      withDatabase(db => db.prepare("UPDATE policy SET body=?, digest=?, revision=?").run(text, digest, revision));
      await expect(cachedOptions(options)).rejects.toThrow(/No usable cached/);
      unavailable();
      await expect(updatePolicy(options, true)).rejects.toThrow(/No usable cached/);
    }
  });

  it("reports a cache permission failure instead of treating the cache as missing", async () => {
    const denied = Object.assign(new Error("cache access denied"), { code: "EACCES" });
    vi.mocked(lstat).mockRejectedValueOnce(denied);
    await expect(cachedOptions(options)).rejects.toBe(denied);
    expect(fetcher).not.toHaveBeenCalled();
  });

  it("refuses a non-file or a corrupt SQLite cache before making requests", async () => {
    const file = policyFile(options);
    await mkdir(file, { recursive: true });
    await expect(cachedOptions(options)).rejects.toThrow(/regular/);
    await expect(updatePolicy(options)).rejects.toThrow(/regular/);
    await rm(file, { recursive: true });
    await writeFile(file, "invalid database");
    await expect(cachedOptions(options)).rejects.toThrow();
    await expect(updatePolicy(options)).rejects.toThrow();
    expect(fetcher).not.toHaveBeenCalled();
  });
});
