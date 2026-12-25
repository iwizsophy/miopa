import { describe, expect, it } from "vitest";
import { mergeSecurity, mergeSources } from "../src/policy-merge";
import { checkReleaseAge, denylistBlock, securityPolicy, type SecurityOptions } from "../src/security-policy";
import { loadPackageSources, matchPackageSource } from "../src/package-sources";

const upstream = "https://registry.example.org/team/";
const other = "https://other.example.org/";
const scope = "@team/*";
const name = "@team/pkg";
const now = Date.UTC(2027, 0, 20);
const day = 86_400_000;
const wait = (minimumDays: number, ...exclude: string[]) => ({ releaseAge: { minimumDays, exclude } });
const malware = (options: Partial<SecurityOptions["malware"]> = {}): SecurityOptions => ({
  malware: { enabled: true, ...options }
});

describe("shared package sources", () => {
  it("combines normalized selections without mutating either input", () => {
    const local = Object.freeze({ "@TEAM/pkg": upstream.slice(0, -1), manual: "local" });
    const shared = Object.freeze({ [scope]: upstream, private: other });
    expect(mergeSources(local, shared)).toEqual({ [name]: upstream, [scope]: upstream, manual: "local", private: other });
    expect(mergeSources(undefined, shared)).toEqual(shared);
    expect(mergeSources(local)).toEqual({ [name]: upstream, manual: "local" });
    expect(mergeSources()).toBeUndefined();
    expect(mergeSources({}, {})).toBeUndefined();
  });

  it.each([
    [{ [name]: "local" }, { [name]: upstream }],
    [{ [scope]: "local" }, { [scope]: upstream }],
    [{ [scope]: upstream, [name]: other }, { [scope]: upstream }],
    [{ [name]: upstream }, { "@TEAM/*": "local" }],
    [{ [scope]: upstream }, { [name]: "local" }],
    [{ [name]: upstream }, { [scope]: upstream, [name]: other }]
  ])("rejects conflicting assignments, including scope overlaps %#", (local, shared) => {
    expect(() => mergeSources(local, shared)).toThrow(/^Conflicting package source assignments\.$/);
  });

  it("preserves the shared document's explicit scope exceptions", () => {
    const shared = { [scope]: upstream, [name]: "local" };
    const workstations: Record<string, string>[] = [{ [scope]: upstream }, { [name]: "local" }, shared, {}];
    for (const local of workstations) {
      const merged = loadPackageSources(mergeSources(local, shared), []);
      expect(matchPackageSource(merged, name)).toBe("local");
      expect(String(matchPackageSource(merged, "@team/other"))).toBe(upstream);
    }
    expect(mergeSources(shared, { [name]: "local" })).toEqual(shared);
  });

  it("validates each source document independently and does not bypass the runtime self check", () => {
    expect(() => mergeSources({ [name]: "local", "@TEAM/pkg": "local" }, { [name]: "local" })).toThrow();
    expect(() => mergeSources(undefined, { "bad/name": upstream })).toThrow();
    expect(() => mergeSources(undefined, { [scope]: "https://user:password@registry.invalid/" })).toThrow();
    const self = "http://127.0.0.1:4873/";
    expect(() => loadPackageSources(mergeSources(undefined, { [scope]: self }), [self])).toThrow(/itself/);
  });
});

describe("shared public npm security", () => {
  it("merges exact deny ranges and alternatives, preserving prereleases and canonical names", () => {
    const local = { denylist: { "@TEAM/Pkg": "1.x || 3.x", block: "*", local: "1.0.0", same: "2.x" } };
    const shared = { denylist: { [name]: "5.x", block: "2.x", shared: "*", same: "2.x" } };
    for (const [a, b] of [[local, shared], [shared, local]]) {
      const merged = securityPolicy(mergeSecurity(a, b))!;
      for (const version of ["1.2.0", "3.1.0-beta.1", "5.0.1", "5.1.0-rc.1"]) {
        expect(denylistBlock(merged, name, version)?.status).toBe(403);
      }
      expect(denylistBlock(merged, name, "2.0.0")).toBeUndefined();
      expect(denylistBlock(merged, "local", "1.0.0")?.status).toBe(403);
      expect(denylistBlock(merged, "shared", "0.0.0-pre")?.status).toBe(403);
      expect(denylistBlock(merged, "block", "7.0.0-pre")?.status).toBe(403);
      expect(merged.denylist.get("same")?.raw).toBe("2.x");
    }
  });

  it("applies the longest applicable wait for each exact version, including asymmetric exemptions", () => {
    const longer = wait(7, "@TEAM/pkg@1.0.0", name + "@2.0.0");
    const shorter = wait(2, name + "@2.0.0", name + "@3.0.0");
    for (const [a, b] of [[longer, shorter], [shorter, longer]]) {
      const options = mergeSecurity(a, b)!;
      const policy = securityPolicy({ ...options })!;
      const remaining = (version: string, days: number) => checkReleaseAge(policy, name, version,
        { [version]: new Date(now - days * day).toISOString() }, now).remainingMs;
      expect(policy.exceptions).toEqual(new Set([name + "@2.0.0"]));
      expect(checkReleaseAge(policy, name, "2.0.0", undefined, now)).toEqual({});
      expect(checkReleaseAge(policy, name, "1.0.0", undefined, now).block?.code).toBe("MIOPA_RELEASE_TIME_UNKNOWN");
      expect(remaining("1.0.0", 1)).toBe(day);
      expect(remaining("1.0.0", 2)).toBeUndefined();
      expect(remaining("1.0.0+build", 1)).toBe(6 * day);
      expect(remaining("3.0.0", 4)).toBe(3 * day);
      expect(remaining("4.0.0", 6)).toBe(day);
      expect(remaining("4.0.0", 7)).toBeUndefined();
      // Only in-process composition can provide a partial interval.
      const serialized = securityPolicy(JSON.parse(JSON.stringify(options)))!;
      expect(checkReleaseAge(serialized, name, "1.0.0", { "1.0.0": new Date(now - 2 * day).toISOString() }, now)
        .remainingMs).toBe(5 * day);
    }
  });

  it("preserves the only active waiting policy and handles empty security settings", () => {
    const policy = wait(7, "pkg@1.0.0");
    expect(mergeSecurity(policy)).toEqual(policy);
    expect(mergeSecurity(undefined, policy)).toEqual(policy);
    expect(mergeSecurity(wait(0), policy)).toEqual(policy);
    expect(mergeSecurity(policy, wait(0))).toEqual(policy);
    expect(mergeSecurity()).toBeUndefined();
    expect(mergeSecurity({}, wait(0))).toBeUndefined();
    expect(mergeSecurity(wait(3, "a@1.0.0"), wait(3, "b@1.0.0"))?.releaseAge?.exclude).toEqual([]);
  });

  it("chooses stricter active OSV settings while leaving download history under local control", () => {
    const first = malware({ action: "warn", refreshHours: 1, maxAgeHours: 18 });
    const second = malware({ action: "block", refreshHours: 2, maxAgeHours: 3 });
    for (const [a, b] of [[first, second], [second, first]]) {
      expect(mergeSecurity(a, b)?.malware).toEqual({
        enabled: true, action: "block", refreshHours: 1, maxAgeHours: 3, historyDays: 30
      });
    }
    expect(mergeSecurity(undefined, first)?.malware).toMatchObject({ enabled: true, action: "warn", historyDays: 0 });
    expect(mergeSecurity(malware({ enabled: false }), first)?.malware).toMatchObject({ action: "warn", historyDays: 0 });
    expect(mergeSecurity(malware({ enabled: false, historyDays: 14 }), first)?.malware?.historyDays).toBe(14);
    expect(mergeSecurity(malware({ historyDays: 0 }), second)?.malware?.historyDays).toBe(0);
    expect(mergeSecurity(first, malware({ enabled: false }))?.malware?.action).toBe("warn");
    expect(mergeSecurity(undefined, malware({ enabled: false }))).toBeUndefined();
  });

  it("rejects invalid security inputs and remote history settings even when disabled", () => {
    expect(() => mergeSecurity({ denylist: { bad: "1 || " } }, { denylist: { bad: "*" } })).toThrow();
    expect(() => mergeSecurity(undefined, wait(2, "pkg@*"))).toThrow();
    expect(() => mergeSecurity(wait(4), wait(-1))).toThrow();
    expect(() => mergeSecurity(malware(), malware({ maxAgeHours: 1, refreshHours: 2 }))).toThrow();
    expect(() => mergeSecurity(undefined, malware({ enabled: false, historyDays: 0 }))).toThrow(/history/);
    expect(() => mergeSecurity(malware(), malware({ historyDays: 90 }))).toThrow(/history/);
    expect(() => securityPolicy({ ...wait(7), partialReleaseWaits: {} } as SecurityOptions)).toThrow(/Unknown/);
  });
});
