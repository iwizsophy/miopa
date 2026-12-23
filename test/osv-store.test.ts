import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { createServer } from "../src/server";
import { parseOsvIndex } from "../src/osv-feed";
import { openOsvReader, openOsvStore, osvDirectory, updateOsv, type OsvStore } from "../src/osv-store";
import type { MalwarePolicy } from "../src/security-policy";

// Exercise the real file download, feed decoder, rule compiler and SQLite transactions.
// Only replace ZIP framing here. Real compressed and ZIP64 inputs are in osv-archive.test.ts.
vi.mock("../src/osv-archive", () => ({
  async readOsvArchive(file: string, visit: (id: string, value: unknown) => void) {
    for (const record of JSON.parse(await readFile(file, "utf8"))) visit(record.id, record);
  }
}));

const policy: MalwarePolicy = {
  enabled: true, providers: ["osv"], action: "block", refreshHours: 1, maxAgeHours: 24
};
const bucket = "https://storage.googleapis.com/osv-vulnerabilities/npm/";
const index = "modified_id.csv";
const first = "MAL-2026-1";
const second = "MAL-2026-2";
const stamp = "2026-01-01T12:00:00.123456789Z";
const newer = "2026-01-01T12:00:00.123456790Z";
const hour = 3_600_000;

function record(id: string, name: string, version = "1.0.0", modified = stamp) {
  return { id, modified, affected: [{ package: { ecosystem: "npm", name }, versions: [version] }] };
}

describe("local OSV malware store", () => {
  let root: string;
  const stores = new Set<OsvStore>();
  const responses = new Map<string, () => Response | Promise<Response>>();
  const fetchFeed = vi.fn(async (url: string, _options: RequestInit) => {
    const reply = url.startsWith(bucket) && responses.get(url.slice(bucket.length).split("?")[0]);
    if (!reply) throw new Error("Unexpected request " + url);
    return reply();
  });
  const requested = () => fetchFeed.mock.calls.map(([url]) => {
    expect(new URL(url).search).toMatch(/^\?refresh=\d+$/);
    return url.split("?")[0];
  });

  function publish(...records: Array<{ id: string; modified: string; [key: string]: unknown }>) {
    responses.clear();
    responses.set(index, () => new Response(records.map(r => r.modified + "," + r.id + "\n").join("")));
    responses.set("all.zip", () => Response.json(records));
    for (const item of records) responses.set(item.id + ".json", () => Response.json(item));
    fetchFeed.mockClear();
  }

  async function open() {
    const store = await openOsvStore(policy);
    stores.add(store);
    return store;
  }

  beforeEach(async () => {
    root = await mkdtemp(path.join(tmpdir(), "miopa-osv-store-"));
    vi.stubEnv("MIOPA_OSV_CACHE_DIR", path.join(root, "db"));
    vi.stubGlobal("fetch", fetchFeed);
    publish(record(first, "@sample/bad"), record(second, "other"));
  });
  afterEach(async () => {
    try {
      for (const store of stores) await store.close();
    } finally {
      stores.clear();
      vi.useRealTimers();
      vi.restoreAllMocks();
      vi.unstubAllGlobals();
      vi.unstubAllEnvs();
      await rm(root, { recursive: true, force: true });
    }
  });

  it("downloads the export once, then reopens and queries a fresh database without sending package names", async () => {
    const initial = await open();
    expect(initial.find("@sample/bad", "1.0.0")).toBe(first);
    expect(initial.find("@sample/bad", "1.0.1")).toBeUndefined();
    await initial.close();
    stores.delete(initial);
    const cached = await open();
    expect(cached.find("other", "1.0.0")).toBe(second);
    expect(cached.find("@private/secret", "3.2.1")).toBeUndefined();
    expect(requested()).toEqual([bucket + index, bucket + "all.zip"]);
    for (const [, options] of fetchFeed.mock.calls) {
      expect(options).toMatchObject({ redirect: "error", credentials: "omit", cache: "no-store" });
      expect(options.body).toBeUndefined();
      expect(options.headers).toBeUndefined();
    }
  });

  it("detects a one-nanosecond revision, replaces every old rule and honors a later withdrawal", async () => {
    const store = await open();
    const changed = record(first, "replacement", "2.0.0", newer);
    publish(changed, record(second, "other"));
    expect(await updateOsv(false)).toEqual({ full: false, changes: 1 });
    expect(requested()).toEqual([bucket + index, bucket + first + ".json"]);
    expect(store.find("@sample/bad", "1.0.0")).toBeUndefined();
    expect(store.find("replacement", "2.0.0")).toBe(first);
    const withdrawn = "2026-01-02T12:00:00Z";
    publish({ id: first, modified: withdrawn, withdrawn }, record(second, "other"));
    expect(await updateOsv(false)).toEqual({ full: false, changes: 1 });
    expect(store.find("replacement", "2.0.0")).toBeUndefined();
    expect(store.find("other", "1.0.0")).toBe(second);
    fetchFeed.mockClear();
    expect(await updateOsv(false)).toEqual({ full: false, changes: 0 });
    expect(requested()).toEqual([bucket + index]);
  });

  it("forces a full export on request even while fresh and reconciles missing IDs only from a complete snapshot", async () => {
    const store = await open();
    fetchFeed.mockClear();
    expect(await updateOsv(true)).toEqual({ full: true, changes: 2 });
    expect(requested()).toEqual([bucket + index, bucket + "all.zip"]);
    publish(record(second, "other"));
    responses.set("all.zip", () => Response.json([record(second, "other"), record(first, "@sample/bad")]));
    await expect(updateOsv(false)).rejects.toThrow(/export changed/);
    expect(store.find("@sample/bad", "1.0.0")).toBe(first);
    publish(record(second, "other"));
    expect(await updateOsv(false)).toEqual({ full: true, changes: 1 });
    expect(store.find("@sample/bad", "1.0.0")).toBeUndefined();
    expect(store.find("other", "1.0.0")).toBe(second);
  });

  it.each([true, false])("rejects an older revision even during a forced refresh (full=%s)", async full => {
    publish(record(first, "newer", "2.0.0", newer));
    const store = await open();
    publish(record(first, "outdated"));
    await expect(updateOsv(full)).rejects.toThrow(/outdated/i);
    expect(store.find("newer", "2.0.0")).toBe(first);
    expect(store.find("outdated", "1.0.0")).toBeUndefined();
  });

  it("switches large deltas to a single export, including newly listed IDs", async () => {
    const store = await open();
    const additions = Array.from({ length: 501 }, (_, i) => record("MAL-2026-" + (i + 3), "pkg-" + i));
    publish(record(first, "@sample/bad"), record(second, "other"), ...additions);
    expect(await updateOsv(false)).toEqual({ full: true, changes: 503 });
    expect(requested()).toEqual([bucket + index, bucket + "all.zip"]);
    expect(store.find("pkg-500", "1.0.0")).toBe("MAL-2026-503");
  });

  it("rejects a partial full export without replacing the live snapshot", async () => {
    const store = await open();
    const changed = record(first, "replacement", "2.0.0", newer);
    publish(changed, record(second, "other"));
    responses.set("all.zip", () => Response.json([changed]));
    await expect(updateOsv(true)).rejects.toThrow(/Incomplete OSV snapshot/);
    expect(store.find("replacement", "2.0.0")).toBeUndefined();
    expect(store.find("@sample/bad", "1.0.0")).toBe(first);
    expect(store.find("other", "1.0.0")).toBe(second);
  });

  it.each([
    ["invalid JSON", () => new Response("{")],
    ["invalid rule", () => Response.json(record(second, "other", "invalid", newer))],
    ["wrong version", () => Response.json(record(second, "other"))],
    ["wrong ID", () => Response.json(record(first, "other", "1.0.0", newer))],
    ["HTTP error", () => new Response("Unavailable", { status: 503 })],
    ["partial range", () => new Response("{}", { headers: { "content-range": "bytes 0-1/100" } })],
    ["truncated data", () => Response.json(record(second, "other", "2.0.0", newer), { headers: { "content-length": "999" } })],
    ["oversized record", () => new Response("{}", { headers: { "content-length": "9000000" } })]
  ] as const)("keeps both rules and revisions after a delta with %s", async (_, fail) => {
    const store = await open();
    const changed = [record(first, "replacement", "2.0.0", newer), record(second, "other", "2.0.0", newer)];
    publish(...changed);
    responses.set(second + ".json", fail);
    await expect(updateOsv(false)).rejects.toThrow();
    expect(store.find("@sample/bad", "1.0.0")).toBe(first);
    expect(store.find("replacement", "2.0.0")).toBeUndefined();
    expect(store.find("other", "1.0.0")).toBe(second);
    publish(...changed);
    expect(await updateOsv(false)).toEqual({ full: false, changes: 2 });
    expect(store.find("other", "2.0.0")).toBe(second);
  });

  it("limits the bytes received even without a content-length header", async () => {
    const store = await open();
    publish(record(first, "changed", "2.0.0", newer), record(second, "other"));
    responses.set(first + ".json", () => new Response(new ReadableStream({
      start(controller) {
        const chunk = new Uint8Array(1024 * 1024);
        for (let i = 0; i < 9; i++) controller.enqueue(chunk);
        controller.close();
      }
    })));
    await expect(updateOsv(false)).rejects.toThrow(/size limit/);
    expect(store.find("@sample/bad", "1.0.0")).toBe(first);
  });

  it("prevents a slower writer from rolling back a newer committed generation", async () => {
    const store = await open();
    publish(record(first, "delayed", "2.0.0", newer), record(second, "other"));
    let start!: () => void;
    let resume!: (response: Response) => void;
    const started = new Promise<void>(resolve => { start = resolve; });
    const delayed = new Promise<Response>(resolve => { resume = resolve; });
    responses.set(first + ".json", () => {
      start();
      return delayed;
    });
    const slow = updateOsv(false);
    await started;
    try {
      expect(store.find("@sample/bad", "1.0.0")).toBe(first);
      publish(record(first, "winner", "3.0.0", "2026-01-02T12:00:00Z"), record(second, "other"));
      await updateOsv(false);
    } finally {
      resume(Response.json(record(first, "delayed", "2.0.0", newer)));
      await expect(slow).rejects.toThrow(/newer OSV database/);
    }
    expect(store.find("winner", "3.0.0")).toBe(first);
    expect(store.find("delayed", "2.0.0")).toBeUndefined();
  });

  it("fails closed without a snapshot and recovers on a successful manual refresh", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    responses.set(index, () => new Response("", { status: 503 }));
    const store = await open();
    expect(warn).toHaveBeenCalled();
    expect(() => store.find("clean", "1.0.0")).toThrow(/missing or expired/);
    publish(record(first, "@sample/bad"));
    expect(await updateOsv(false)).toEqual({ full: true, changes: 1 });
    expect(store.find("@sample/bad", "1.0.0")).toBe(first);
  });

  it("uses the last good snapshot only until expiry and never trusts a future timestamp", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const now = Date.now();
    await updateOsv(false);
    vi.setSystemTime(now + 24 * hour - 1);
    responses.set(index, () => new Response("", { status: 503 }));
    const store = await open();
    expect(store.find("@sample/bad", "1.0.0")).toBe(first);
    vi.setSystemTime(now + 24 * hour);
    expect(() => store.find("other", "1.0.0")).toThrow(/missing or expired/);
    vi.setSystemTime(now - 1);
    expect(() => store.find("other", "1.0.0")).toThrow(/missing or expired/);
  });

  it("refreshes at the remaining lifetime, retries after failure and cancels an in-flight refresh on close", async () => {
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const now = Date.now();
    await updateOsv(false);
    vi.setSystemTime(now + hour - 100);
    publish(record(first, "replacement", "2.0.0", newer), record(second, "other"));
    responses.set(index, () => new Response("", { status: 503 }));
    const store = await open();
    await vi.advanceTimersByTimeAsync(99);
    expect(fetchFeed).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(store.find("@sample/bad", "1.0.0")).toBe(first);
    publish(record(first, "replacement", "2.0.0", newer), record(second, "other"));
    await vi.advanceTimersByTimeAsync(5 * 60_000);
    expect(store.find("replacement", "2.0.0")).toBe(first);
    fetchFeed.mockImplementationOnce((_, options) => new Promise<Response>((_, reject) => {
      options.signal!.addEventListener("abort", () => reject(options.signal!.reason), { once: true });
    }));
    await vi.advanceTimersByTimeAsync(hour);
    const signal = fetchFeed.mock.calls.at(-1)![1].signal!;
    expect(signal.aborted).toBe(false);
    await store.close();
    stores.delete(store);
    expect(signal.aborted).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
    expect(warn).toHaveBeenCalledTimes(1);
  });

  async function registryApp(mode: "record" | "enforce" | "through",
    options: { warn?: boolean; historyDays?: number; private?: boolean; archiveStatus?: number; invalidIntegrity?: boolean } = {}) {
    vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    const registry = "https://registry.npmjs.org";
    const origin = options.private ? "https://internal.example" : registry;
    const allowlistPath = path.join(root, "allowlist.json");
    await writeFile(allowlistPath, JSON.stringify({
      packages: { "@sample/bad": { generated: [], manual: [{ kind: "pass" }] } }
    }));
    const archives: string[] = [];
    vi.stubGlobal("fetch", (url: string | URL, init: RequestInit) => {
      if (String(url).startsWith(bucket)) return fetchFeed(String(url), init);
      const endpoint = new URL(url);
      if (endpoint.origin !== origin && endpoint.origin !== registry) throw new Error("Unexpected host");
      if (decodeURIComponent(endpoint.pathname) === "/@sample/bad") {
        return Response.json({
          name: "@sample/bad", "dist-tags": { latest: "2.0.0" },
          versions: Object.fromEntries(["1.0.0", "2.0.0"].map(version => [version, {
            name: "@sample/bad", version,
            dist: { tarball: registry + "/@sample/bad/-/bad-" + version + ".tgz", integrity: options.invalidIntegrity ? "sha512-AA==" : undefined }
          }]))
        });
      }
      archives.push(endpoint.pathname);
      return new Response("fixture", { status: options.archiveStatus });
    });
    const app = await createServer({
      cwd: root, configPath: "", host: "127.0.0.1", port: 0, exposeRequestIdHeader: false,
      mode, allowlistPath, upstreamRegistry: origin + "/",
      security: { malware: { ...policy, action: options.warn ? "warn" : "block", historyDays: options.historyDays } }
    });
    return { app, archives };
  }

  const target = "/@sample/bad/-/bad-2.0.0.tgz";
  const affected = () => record(first, "@sample/bad", "2.0.0", newer);

  async function history() {
    const reader = await openOsvReader(24);
    try { return reader.history(); } finally { reader.close(); }
  }

  it("does not repeat an ID reported at download time when the export has not changed", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const { app } = await registryApp("record", { warn: true });
    try {
      expect((await app.inject("/@sample/bad/-/bad-1.0.0.tgz")).statusCode).toBe(200);
    } finally { await app.close(); }
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0].join(" ")).toContain(first);
    await updateOsv(false);
    expect(warn).toHaveBeenCalledTimes(1);
    publish(record(first, "@sample/bad"), record(second, "@sample/bad", "1.0.0", newer));
    await updateOsv(false);
    expect(warn).toHaveBeenCalledTimes(2);
    expect(warn.mock.calls[1].join(" ")).toContain(second);
  });

  it("warns once per retained version and advisory after a committed update, including reissues", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const { app } = await registryApp("record");
    try {
      for (let i = 0; i < 2; i++) expect((await app.inject(target)).statusCode).toBe(200);
    } finally { await app.close(); }
    expect(await history()).toEqual([{ name: "@sample/bad", version: "2.0.0" }]);

    const revised = record(second, "other", "2.0.0", newer);
    publish(affected(), revised);
    responses.set(second + ".json", () => new Response("", { status: 503 }));
    await expect(updateOsv(false)).rejects.toThrow();
    expect(warn).not.toHaveBeenCalled();

    publish(affected(), revised);
    await updateOsv(false);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0].join(" ")).toContain("@sample/bad@2.0.0");
    expect(warn.mock.calls[0].join(" ")).toContain(first);
    await updateOsv(false);
    await updateOsv(true);
    expect(warn).toHaveBeenCalledTimes(1);

    const additional = record(second, "@sample/bad", "2.0.0", "2026-01-02T00:00:00Z");
    publish(affected(), additional);
    await updateOsv(false);
    expect(warn).toHaveBeenCalledTimes(2);
    expect(warn.mock.calls[1].join(" ")).toContain(second);
    const withdrawn = "2026-01-03T00:00:00Z";
    publish({ id: first, withdrawn, modified: withdrawn }, additional);
    await updateOsv(false);
    expect(warn).toHaveBeenCalledTimes(2);
    publish({ ...affected(), modified: "2026-01-04T00:00:00Z" }, additional);
    await updateOsv(false);
    expect(warn).toHaveBeenCalledTimes(3);
    expect(warn.mock.calls[2].join(" ")).toContain(first);
  });

  it("alerts on the scheduled refresh for a previous enforce session", async () => {
    const { app } = await registryApp("enforce");
    try {
      expect((await app.inject(target)).statusCode).toBe(200);
    } finally { await app.close(); }
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    await open();
    publish(affected(), record(second, "other"));
    await vi.advanceTimersByTimeAsync(hour);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0].join(" ")).toContain("@sample/bad@2.0.0");
    expect(warn.mock.calls[0].join(" ")).toContain(first);
  });

  it.each([undefined, 1])("expires observations after the configured days (historyDays=%s)", async days => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const { app } = await registryApp("record", { historyDays: days });
    try {
      expect((await app.inject(target)).statusCode).toBe(200);
      // Repeated downloads extend retention from the last successful request.
      vi.setSystemTime(Date.now() + hour);
      expect((await app.inject(target)).statusCode).toBe(200);
    } finally { await app.close(); }
    const expiry = Date.now() + (days ?? 30) * 24 * hour;
    vi.setSystemTime(expiry - 1);
    await updateOsv(false);
    expect(await history()).toHaveLength(1);
    vi.setSystemTime(expiry);
    expect(await history()).toEqual([]);
    publish(affected(), record(second, "other"));
    await updateOsv(false);
    expect(warn).not.toHaveBeenCalled();
  });

  it.each([
    ["through", 200], ["HEAD", 200], ["blocked", 403], ["private", 200], ["disabled", 200], ["failed", 503], ["integrity", 502]
  ] as const)("does not retain %s requests", async (kind, status) => {
    const { app } = await registryApp(kind === "through" ? "through" : "record", {
      historyDays: kind === "disabled" ? 0 : undefined,
      private: kind === "private",
      invalidIntegrity: kind === "integrity",
      archiveStatus: kind === "failed" ? 503 : 200
    });
    try {
      const url = kind === "blocked" ? "/@sample/bad/-/bad-1.0.0.tgz" : target;
      const response = await app.inject({ method: kind === "HEAD" ? "HEAD" : "GET", url });
      expect(response.statusCode).toBe(status);
    } finally { await app.close(); }
    expect(await history()).toEqual([]);
  });

  it("applies an incremental report to a running server before a locked scoped download", async () => {
    const spec = "/@sample%2fbad";
    const { app, archives } = await registryApp("through");
    try {
      const metadata = (await app.inject(spec)).json();
      expect(Object.keys(metadata.versions)).toEqual(["2.0.0"]);
      const pinned = new URL(metadata.versions["2.0.0"].dist.tarball).pathname;
      publish(record(first, "@sample/bad", "2.0.0", newer), record(second, "other"));
      expect(await updateOsv(false)).toEqual({ full: false, changes: 1 });
      const denied = await app.inject(pinned);
      expect(denied.statusCode).toBe(403);
      expect(denied.json().message).toContain(first);
      expect(archives).toEqual([]);
      expect((await app.inject(spec)).json()["dist-tags"]).toEqual({ latest: "1.0.0" });
      expect(requested()).toEqual([bucket + index, bucket + first + ".json"]);
    } finally { await app.close(); }
  });

  it("rejects invalid observations and rolls back new findings if the saved alert list is corrupt", async () => {
    const store = await open();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    expect(() => store.observe!("bad/name", "1.0.0")).toThrow(/Invalid public npm release/);
    expect(() => store.observe!("pkg", "latest")).toThrow(/Invalid public npm release/);
    expect(await history()).toEqual([]);
    store.observe!("@sample/bad", "2.0.0");
    const db = new DatabaseSync(path.join(root, "db", "npm-malware-v1.sqlite"));
    try {
      db.exec("UPDATE downloads SET alerts='{}'");
      publish(affected(), record(second, "other"));
      await expect(updateOsv(false)).rejects.toThrow(/Invalid OSV download history/);
      expect(warn).not.toHaveBeenCalled();
      expect(store.find("@sample/bad", "1.0.0")).toBe(first);
      expect(store.find("@sample/bad", "2.0.0")).toBeUndefined();
      db.exec("UPDATE downloads SET alerts='[]'");
      await updateOsv(false);
      expect(warn).toHaveBeenCalledExactlyOnceWith(expect.stringContaining(first));
      expect(store.find("@sample/bad", "2.0.0")).toBe(first);
    } finally { db.close(); }
  });

  it("rejects misindexed rules and retries if the snapshot table becomes unreadable", async () => {
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const store = await open();
    const db = new DatabaseSync(path.join(root, "db", "npm-malware-v1.sqlite"));
    try {
      db.prepare("UPDATE affected SET name=? WHERE id=?").run("wrong-name", first);
      expect(() => store.find("wrong-name", "1.0.0")).toThrow(/Invalid OSV cache/);
      db.exec("DROP TABLE snapshot");
      await vi.advanceTimersByTimeAsync(hour);
      expect(warn).toHaveBeenCalledWith("OSV update failed.", "Public npm downloads are unavailable.", expect.any(String));
      expect(() => store.find("other", "1.0.0")).toThrow();
      await updateOsv(true);
      await vi.advanceTimersByTimeAsync(5 * 60_000);
      expect(store.find("@sample/bad", "1.0.0")).toBe(first);
    } finally { db.close(); }
  });

  function changeCache(sql: string) {
    const db = new DatabaseSync(path.join(root, "db", "npm-malware-v1.sqlite"));
    try { db.exec(sql); } finally { db.close(); }
  }

  it.each(["DROP TABLE affected", "DROP TABLE records", "DELETE FROM affected WHERE name='other'",
    "DELETE FROM records WHERE id='MAL-2026-2'"])("rejects incomplete snapshots and rebuilds after %s", async sql => {
    await updateOsv(false);
    changeCache(sql);
    await expect(openOsvReader(24)).rejects.toThrow();
    vi.spyOn(console, "warn").mockImplementation(() => {});
    responses.set(index, () => new Response("", { status: 503 }));
    const store = await open();
    expect(() => store.find("other", "1.0.0")).toThrow(/missing or expired/);
    publish(record(first, "@sample/bad"), record(second, "other"));
    expect(await updateOsv(false)).toEqual({ full: true, changes: 2 });
    expect(requested()).toEqual([bucket + index, bucket + "all.zip"]);
    expect(store.find("other", "1.0.0")).toBe(second);
  });

  it.each(["UPDATE records SET modified='invalid'", "UPDATE affected SET rule='{}'"])(
    "repairs broken report data without losing history on --full after %s", async sql => {
      const store = await open();
      store.observe!("other", "2.0.0");
      changeCache(sql);
      fetchFeed.mockClear();
      expect(await updateOsv(true)).toEqual({ full: true, changes: 2 });
      expect(requested()).toEqual([bucket + index, bucket + "all.zip"]);
      expect(store.find("other", "1.0.0")).toBe(second);
      expect(await history()).toHaveLength(1);
    }
  );

  it("rebuilds an incomplete baseline at the scheduled refresh without reopening the store", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    const store = await open();
    changeCache("DELETE FROM affected WHERE name='other'");
    fetchFeed.mockClear();
    await vi.advanceTimersByTimeAsync(hour);
    await vi.waitFor(() => expect(store.find("other", "1.0.0")).toBe(second));
    expect(requested()).toEqual([bucket + index, bucket + "all.zip"]);
  });

  it("does not accept a delta against a damaged baseline, even during a download", async () => {
    const store = await open();
    responses.set(index, () => {
      changeCache("DELETE FROM affected WHERE name='other'");
      return new Response(stamp + "," + first + "\n" + stamp + "," + second + "\n");
    });
    await expect(updateOsv(false)).rejects.toThrow(/incomplete/i);
    expect(() => store.find("other", "1.0.0")).toThrow(/missing or expired/);
    publish(record(first, "@sample/bad"), record(second, "other"));
    await updateOsv(true);
    expect(store.find("other", "1.0.0")).toBe(second);
  });

  it("can open and upgrade a healthy older snapshot without a network request", async () => {
    await updateOsv(false);
    changeCache(`CREATE TABLE old (singleton INTEGER PRIMARY KEY, token TEXT NOT NULL, checked INTEGER NOT NULL);
      INSERT INTO old SELECT singleton, token, checked FROM snapshot;
      DROP TABLE snapshot;
      ALTER TABLE old RENAME TO snapshot`);
    fetchFeed.mockClear();
    const reader = await openOsvReader(24);
    try { expect(reader.find("other", "1.0.0")).toBe(second); } finally { reader.close(); }
    expect((await open()).find("other", "1.0.0")).toBe(second);
    expect(fetchFeed).not.toHaveBeenCalled();
  });

  it("refuses an incompatible history table without starting background work", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    await updateOsv(false);
    changeCache("DROP TABLE downloads; CREATE TABLE downloads (name TEXT, version TEXT)");
    fetchFeed.mockClear();
    await expect(open()).rejects.toThrow();
    expect(vi.getTimerCount()).toBe(0);
    expect(fetchFeed).not.toHaveBeenCalled();
  });

  it("uses the platform cache root, ignoring relative environment paths", () => {
    vi.stubEnv("MIOPA_OSV_CACHE_DIR", undefined);
    const key = process.platform === "win32" ? "LOCALAPPDATA" : "XDG_CACHE_HOME";
    vi.stubEnv(key, root);
    expect(osvDirectory()).toBe(path.join(root, "miopa", "osv"));
    vi.stubEnv(key, "relative-cache");
    expect(osvDirectory().startsWith(homedir() + path.sep)).toBe(true);
  });

  it.each(["directory", "invalid data"])("refuses a database path containing %s before fetching", async kind => {
    const directory = osvDirectory();
    await mkdir(directory, { recursive: true });
    const file = path.join(directory, "npm-malware-v1.sqlite");
    if (kind === "directory") await mkdir(file);
    else await writeFile(file, "not a SQLite database");
    await expect(openOsvReader(24)).rejects.toThrow();
    await expect(open()).rejects.toThrow();
    expect(fetchFeed).not.toHaveBeenCalled();
  });

  it("refuses a working-directory-relative cache location", () => {
    vi.stubEnv("MIOPA_OSV_CACHE_DIR", "local-cache");
    expect(() => osvDirectory()).toThrow(/absolute path/);
  });
});

describe("OSV revision index", () => {
  it("normalizes fractional seconds, handles CRLF and ignores non-malware IDs", () => {
    const csv = "2026-01-01T12:00:00Z,MAL-2026-1\r\n2026-01-01T12:00:00.12Z,MAL-2026-2\r\n" +
      "2026-01-01T12:00:00.12Z,GHSA-other\r\n";
    expect([...parseOsvIndex(csv)]).toEqual([
      [first, "2026-01-01T12:00:00.000000000Z"], [second, "2026-01-01T12:00:00.120000000Z"]
    ]);
  });

  it.each([
    "2026-01-01T00:00:00Z,GHSA-only",
    stamp + "," + first + "," + second,
    stamp + "," + first + "\n" + newer + "," + first,
    stamp + ",MAL-2026-../file",
    "2026-02-30T00:00:00Z," + first,
    "invalid," + first
  ])("rejects an empty, ambiguous or invalid feed %s", csv => {
    expect(() => parseOsvIndex(csv)).toThrow();
  });
});
