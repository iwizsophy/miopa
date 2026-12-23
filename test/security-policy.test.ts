import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { resolveStartCommandOptions } from "../src/config";
import { checkVersion, publicNpm, securityPolicy, type SecurityOptions } from "../src/security-policy";

describe("security option validation", () => {
  it("loads the two explicit checks and scopes an exception to a single release", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "miopa-policy-"));
    try {
      const security = {
        releaseAge: { minimumDays: 1, exclude: ["@Org/pkg@2.0.0-rc.1"] },
        malware: { enabled: true }
      };
      await writeFile(path.join(dir, "config.json"), JSON.stringify({ security }));
      const start = await resolveStartCommandOptions(["--config", "config.json"], dir);
      const policy = securityPolicy(start.security)!;
      expect(policy.malware).toEqual({ enabled: true, action: "block", providers: ["osv"], refreshHours: 1, maxAgeHours: 24, historyDays: 30 });
      const store = { find: vi.fn(() => undefined), close() {} };
      expect(checkVersion(policy, store, "@org/pkg", "2.0.0-rc.1", {}, 0).block).toBeUndefined();
      expect(store.find).toHaveBeenCalledWith("@org/pkg", "2.0.0-rc.1");
      expect(checkVersion(policy, store, "@org/pkg", "2.0.0", {}, 0).block?.code).toBe("MIOPA_RELEASE_TIME_UNKNOWN");
      expect(checkVersion(policy, undefined, "@org/pkg", "2.0.0-rc.1", {}, 0).block?.status).toBe(503);
      await writeFile(path.join(dir, "config.json"), '{"security":{"releaseAge":{"minDays":1}}}');
      await expect(resolveStartCommandOptions(["--config", "config.json"], dir)).rejects.toThrow(/minDays/);
    } finally { await rm(dir, { recursive: true, force: true }); }
  });

  it("loads exact package names with case-insensitive scopes and matches disjoint ranges", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "miopa-denylist-"));
    try {
      const security = { denylist: { "@Scope/Core": ">=2.0.0 <2.1.5 || 3.1.0", other: "*" } };
      await writeFile(path.join(dir, "miopa.config.json"), JSON.stringify({ security }));
      const options = await resolveStartCommandOptions(["--config", "miopa.config.json"], dir);
      const policy = securityPolicy(options.security)!;
      const check = (name: string, version: string) => checkVersion(policy, undefined, name, version, {}, 0).block;
      for (const version of ["2.0.0", "2.1.4", "2.1.4-rc.1", "3.1.0"]) {
        expect(check("@scope/core", version)).toMatchObject({ code: "MIOPA_DENYLIST_BLOCKED", status: 403 });
      }
      expect(check("other", "0.0.0-alpha.1")?.status).toBe(403);
      expect(check("@scope/core", "1.9.9")).toBeUndefined();
      expect(check("@scope/core", "2.1.5")).toBeUndefined();
      expect(check("@scope/core", "3.1.1")).toBeUndefined();
      expect(check("@scope/core-extra", "2.0.0")).toBeUndefined();
      expect(check("core", "2.0.0")).toBeUndefined();
      expect(check("@another/core", "2.0.0")).toBeUndefined();
    } finally { await rm(dir, { recursive: true, force: true }); }
  });

  it.each([
    null, [], "pkg", { "": "*" }, { "pkg@1.0.0": "*" }, { "@org/*": "*" }, { "*": "*" },
    { pkg: 1 }, { pkg: null }, { pkg: ["*"] }, { pkg: "" }, { pkg: "  " }, { pkg: "latest" },
    { pkg: "|| >=1" }, { pkg: "1.x || " }, { pkg: "1.x ||   || 2.x" }, { Pkg: "*", pkg: "1" }
  ].map(denylist => ({ denylist })))("rejects invalid emergency rules %#", value => {
    expect(() => securityPolicy(value as unknown as SecurityOptions)).toThrow();
  });

  it("defaults to no external checks and accepts explicit opt-outs", () => {
    expect(securityPolicy()).toBeUndefined();
    expect(securityPolicy({})).toBeUndefined();
    expect(securityPolicy({ releaseAge: { minimumDays: 0 }, malware: { enabled: false } })).toBeUndefined();
  });

  it.each([
    null, [], { unknown: true }, { releaseAge: [] }, { releaseAge: { minimumDays: -1 } },
    { releaseAge: { minimumDays: Number.MAX_SAFE_INTEGER } }, { releaseAge: { minimumDays: 0.1 } },
    { releaseAge: { minimumDays: "1" } }, { releaseAge: {} },
    ...[null, "pkg", [null], ["pkg"], ["@org/*"], ["pkg@^1"], ["pkg@*"], ["pkg@latest"], ["pkg@v1.0.0"], ["pkg@ 1.0.0"], ["pkg@1.0.0 "]].map(
      exclude => ({ releaseAge: { minimumDays: 3, exclude } })
    ),
    { malware: null }, { malware: { enabled: "false" } }, { malware: {} },
    ...[{ providers: "osv" }, { providers: [] }, { providers: ["other"] }, { action: "allow" },
      { refreshHours: 0 }, { refreshHours: 25 }, { maxAgeHours: 0 }, { maxAgeHours: null },
      { historyDays: -1 }, { historyDays: null }, { historyDays: 1.1 }, { historyDays: 104249991 },
      { refreshHours: 0.1 }, { maxAgeHours: 1, refreshHours: 2 }, { endpoint: "https://example.com/" }
    ].map(settings => ({ malware: { enabled: true, ...settings } }))
  ].map(value => ({ value })))("rejects invalid settings %#", ({ value }) => {
    expect(() => securityPolicy(value as unknown as SecurityOptions)).toThrow();
  });

  it("recognizes only the actual public registry host, including its DNS root form", () => {
    expect(publicNpm(new URL("https://Registry.npmjs.org./"))).toBe(true);
    expect(publicNpm(new URL("https://registry.npmjs.org.example.org/"))).toBe(false);
  });

  it("checks the publication timestamp and never accepts a future date or a calendar overflow", () => {
    const policy = securityPolicy({ releaseAge: { minimumDays: 1 } })!;
    const blocked = (date: unknown) => checkVersion(policy, undefined, "pkg", "1.0.0",
      { "1.0.0": date }, Date.parse("2026-03-04T00:00:00Z")).block?.code;
    for (const bad of ["2026-02-30T12:00:00Z", "2026-03-01", "2026-01-01T24:00:00Z", 1, null]) {
      expect(blocked(bad)).toBe("MIOPA_RELEASE_TIME_UNKNOWN");
    }
    expect(blocked("2026-03-03T09:00:00+09:00")).toBeUndefined();
    expect(blocked("2026-03-04T00:00:01Z")).toBe("MIOPA_RELEASE_TOO_NEW");
  });
});
