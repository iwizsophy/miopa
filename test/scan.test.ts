import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { runScan } from "../src/scan";
import { openOsvStore } from "../src/osv-store";

vi.mock("../src/osv-feed", () => ({
  async readOsvChanges(_previous: unknown, stage: Parameters<typeof import("../src/osv-feed").readOsvChanges>[1]) {
    for (const id of ["MAL-2026-2", "MAL-2026-1"]) {
      stage(id, "2026-01-01T00:00:00Z", [{ name: "@example/pkg", versions: ["1.0.0"], ranges: [] }]);
    }
    return { full: true, changes: 2 };
  }
}));

describe("local OSV scans", () => {
  let root: string;
  const origin = "https://registry.npmjs.org";
  const entry = {
    event: "tarball_allowed", mode: "record", upstream: origin,
    package: "@example/pkg", version: "1.0.0", statusCode: 200
  };
  const put = (file: string, data: string) => writeFile(path.join(root, file), data);
  const logs = (...events: unknown[]) => put("audit", events.map(event => JSON.stringify(event)).join("\r\n") + "\n");
  const scan = (...args: string[]) => runScan(args, root);
  async function seed() {
    const store = await openOsvStore({
      enabled: true, providers: ["osv"], action: "block", maxAgeHours: 24, refreshHours: 1
    });
    try { store.observe!("@example/pkg", "1.0.0"); }
    finally { await store.close(); }
  }

  beforeEach(async () => {
    root = await mkdtemp(path.join(tmpdir(), "miopa-scan-"));
    vi.stubEnv("MIOPA_OSV_CACHE_DIR", path.join(root, "osv"));
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("Network access forbidden")));
  });
  afterEach(async () => {
    try { expect(fetch).not.toHaveBeenCalled(); }
    finally {
      vi.useRealTimers();
      vi.unstubAllEnvs();
      vi.unstubAllGlobals();
      await rm(root, { recursive: true, force: true });
    }
  });

  it("reports all advisories once for the same exact version in log, history and npm lock", async () => {
    await seed();
    await logs(entry, { ...entry, package: "@Example/PKG" });
    await put("package-lock.json", JSON.stringify({ lockfileVersion: 3, packages: {
      "node_modules/@example/pkg": { version: "1.0.0", resolved: origin + "/@example/pkg/-/pkg-1.0.0.tgz" },
      "node_modules/parent/node_modules/@example/pkg": { version: "1.1.0" }
    } }));
    const result = await scan("--history", "--logs=audit", "--lockfile", "package-lock.json");
    expect(result.exitCode).toBe(1);
    expect(result.lines).toEqual([
      "MATCH @example/pkg@1.0.0 MAL-2026-1, MAL-2026-2 [logs, lockfile, history]",
      "Checked 2 public npm versions. Known malware matches: 1."
    ]);
  });

  it("resolves pnpm lockfile sources from server settings without contacting the registry", async () => {
    await seed();
    await put("pnpm-lock.yaml", "lockfileVersion: '9.0'\npackages:\n  '@example/pkg@1.0.0': {}\n");
    await put("config.json", JSON.stringify({ packageSources: { "@example/*": "local" } }));
    expect((await scan("--lockfile", "pnpm-lock.yaml", "--config", "config.json")).exitCode).toBe(0);
    expect((await scan("--lockfile", "pnpm-lock.yaml")).exitCode).toBe(1);
  });

  it("skips unsuccessful, local, private and metadata events even if the CDN host is public", async () => {
    await seed();
    await logs(
      { ...entry, event: "metadata_allowed" }, { ...entry, event: "tarball_head" },
      { ...entry, event: "tarball_blocked" }, { ...entry, mode: "through" },
      { ...entry, statusCode: 500 }, { ...entry, upstream: "local" },
      { ...entry, registryOrigin: "https://internal.example" },
      { ...entry, upstream: "https://registry.npmjs.org.invalid" },
      { ...entry, version: "1.0.1" }
    );
    expect(await scan("--logs", "audit")).toEqual({
      exitCode: 0, lines: ["Checked 1 public npm versions. Known malware matches: 0."]
    });
    await logs({ ...entry, registryOrigin: origin, upstream: "https://cdn.example" });
    expect((await scan("--logs", "audit")).exitCode).toBe(1);
  });

  it("resolves missing origins from the server directory while reading client inputs from cwd", async () => {
    await seed();
    await mkdir(path.join(root, "gate"));
    await put("client.yaml", "lockfileVersion: '9.0'\npackages:\n  '@example/pkg@1.0.0': {}\n");
    await put(".npmrc", "@example:registry=https://registry.npmjs.org/\n");
    await put("gate/miopa.config.json", "{}");
    await put("gate/.npmrc", "@example:registry=https://private.example/\n");
    const args = ["--lockfile", "client.yaml"];
    expect((await scan(...args)).exitCode).toBe(1);
    expect((await scan(...args, "--config", "gate/miopa.config.json")).exitCode).toBe(0);
    expect((await scan(...args, "--server-dir", "gate")).exitCode).toBe(0);
    expect((await scan(...args, "--server-dir", ".", "--config", "gate/miopa.config.json")).exitCode).toBe(1);
    await expect(scan(...args, "--server-dir", "missing")).rejects.toThrow();
    vi.stubEnv("MIOPA_CONFIG", "gate/miopa.config.json");
    expect((await scan(...args)).exitCode).toBe(0);
  });

  it("fails closed on missing or expired database, even when the input is empty", async () => {
    await logs();
    await expect(scan("--logs", "audit")).rejects.toThrow(/update-osv/);
    vi.useFakeTimers({ toFake: ["Date"] });
    await seed();
    vi.setSystemTime(Date.now() + 3_600_000);
    await put("custom.json", JSON.stringify({ security: { malware: { enabled: false, maxAgeHours: 1 } } }));
    await expect(scan("--history", "--config", "custom.json")).rejects.toThrow(/update-osv/);
    expect((await scan("--history")).exitCode).toBe(1);
  });

  it.each([
    JSON.stringify({ event: "unknown" }), JSON.stringify({ ...entry, statusCode: "200" }),
    JSON.stringify({ ...entry, statusCode: 0 }), JSON.stringify({ ...entry, mode: "wrong" }),
    JSON.stringify({ ...entry, registryOrigin: null }),
    "{TOP-SECRET", "null", "{}", JSON.stringify({ ...entry, upstream: "not a URL" }),
    JSON.stringify({ ...entry, package: "" }), JSON.stringify({ ...entry, version: "^1.0.0" }),
    JSON.stringify({ ...entry, upstream: "file:///local" }), JSON.stringify({ ...entry, upstream: null })
  ])("rejects invalid logs without printing raw input %#", async data => {
    await put("audit", JSON.stringify(entry) + "\n" + data);
    await expect(scan("--logs", "audit")).rejects.toThrow(/^Invalid Miopa audit log at line 2\.$/);
  });

  it.each([[], ["--history", "--history"], ["--logs", ""], ["--logs", "a", "--logs=b"],
    ["--config", "config.json"], ["--invalid"], ["--lockfile"]].map(args => ({ args })))(
    "rejects incomplete or repeated arguments %#", async ({ args }) => {
      await expect(scan(...args)).rejects.toThrow();
    }
  );
  it("fails on missing audit log", async () => {
    await expect(scan("--logs", "does-not-exist")).rejects.toThrow(/ENOENT/);
  });
});
