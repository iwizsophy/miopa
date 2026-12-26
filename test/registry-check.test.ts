import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { openRegistryCheck } from "../src/registry-check";
import type { NpmConfig, StartCommandOptions } from "../src/types";

const openReader = vi.hoisted(() => vi.fn());
vi.mock("../src/osv-store", () => ({ openOsvReader: openReader }));

const registry = new URL("https://registry.npmjs.org/");
const npmConfig: NpmConfig = { defaultRegistry: registry.href, scopeRegistries: {}, authEntries: [] };
const releaseAge = { minimumDays: 3 };
const malware = { enabled: true, action: "warn" as const };
function check(security: StartCommandOptions["security"], offline = false) {
  return openRegistryCheck({
    cwd: ".", configPath: "miopa.config.json", exposeRequestIdHeader: false,
    mode: "through", host: "127.0.0.1", port: 4873, security
  }, npmConfig, offline);
}

describe("registry policy for a batch of locked versions", () => {
  const fetcher = vi.fn<typeof fetch>();
  const find = vi.fn();
  const close = vi.fn();

  beforeEach(() => {
    vi.stubGlobal("fetch", fetcher.mockReset().mockRejectedValue(new Error("Unexpected network request")));
    openReader.mockReset().mockResolvedValue({ find: find.mockReset(), close: close.mockReset() });
  });
  afterEach(() => { vi.unstubAllGlobals(); });

  it("shares one OSV snapshot and one metadata response across concurrent versions", async () => {
    fetcher.mockResolvedValueOnce(Response.json({
      name: "pkg",
      time: { "1.0.0": "2020-01-01T00:00:00Z", "2.0.0": new Date().toISOString() }
    }));
    find.mockReturnValue("MAL-2026-1234");
    const batch = await check({ malware, releaseAge });
    const [old, recent] = await Promise.all(["1.0.0", "2.0.0"].map(v => batch.evaluate("pkg", v, registry)));
    expect(old).toMatchObject({ status: "WARN", reasonCode: "OSV_MALWARE", reason: expect.stringContaining("MAL-2026-1234") });
    expect(recent).toMatchObject({ status: "BLOCK", reasonCode: "RELEASE_TOO_NEW",
      reason: expect.stringMatching(/remaining.*MAL-2026-1234/),
      suggestions: [expect.stringContaining("OSV"), expect.stringContaining("waiting period")] });
    expect(recent.checks.OSV).toContain("WARN");
    expect(openReader).toHaveBeenCalledOnce();
    expect(find).toHaveBeenCalledTimes(2);
    expect(fetcher).toHaveBeenCalledOnce();
    expect(String(fetcher.mock.calls[0][0])).toBe(registry.href + "pkg");
    expect(close).not.toHaveBeenCalled();
    batch.close();
    expect(close).toHaveBeenCalledOnce();
  });

  it("includes malware and missing pin evidence together for a permitted version", async () => {
    find.mockReturnValue("MAL-2026-1234");
    const batch = await openRegistryCheck({
      cwd: ".", configPath: "miopa.config.json", exposeRequestIdHeader: false,
      mode: "through", host: "127.0.0.1", port: 4873, security: { malware },
      policyAllowlist: { packages: { pkg: { generated: [
        { kind: "pin", value: "1.0.0", integrity: "sha512-" + Buffer.alloc(64).toString("base64") }
      ] } } }
    }, npmConfig, false);
    const result = await batch.evaluate("pkg", "1.0.0", registry, {});
    expect(result).toMatchObject({
      status: "WARN", reasonCode: "OSV_MALWARE", reason: expect.stringMatching(/No comparable.*MAL-2026-1234/),
      suggestions: [expect.stringContaining("OSV"), expect.stringContaining("approved pin")]
    });
    expect(fetcher).not.toHaveBeenCalled();
    batch.close();
  });

  it("keeps failed metadata lookups private and scoped to the registry and package", async () => {
    fetcher.mockRejectedValueOnce(new Error("fixture-secret"));
    const time = { "1.0.0": "2020-01-01T00:00:00Z" };
    fetcher.mockResolvedValueOnce(Response.json({ name: "pkg", time }));
    fetcher.mockResolvedValueOnce(Response.json({ name: "other", time }));
    const batch = await check({ releaseAge });
    for (const version of ["1.0.0", "2.0.0"]) {
      const result = await batch.evaluate("pkg", version, registry);
      expect(result.status).toBe("ERROR");
      expect(JSON.stringify(result)).not.toContain("fixture-secret");
    }
    expect((await batch.evaluate("pkg", "1.0.0", new URL("mirror/", registry))).status).toBe("PASS");
    expect((await batch.evaluate("other", "1.0.0", registry)).status).toBe("PASS");
    expect(fetcher).toHaveBeenCalledTimes(3);
    batch.close();
  });

  it("checks local OSV and denylist offline and never infers a missing publication time", async () => {
    const batch = await check({
      releaseAge: { ...releaseAge, exclude: ["pkg@1.0.0"] }, denylist: { pkg: "3.x" }, malware
    }, true);
    expect((await batch.evaluate("pkg", "3.0.0", registry)).status).toBe("BLOCK");
    expect(openReader).not.toHaveBeenCalled();
    expect(await batch.evaluate("pkg", "1.0.0", registry)).toMatchObject({
      status: "PASS", checks: { OSV: "PASS", ReleaseAge: "SKIP exact exception" }
    });
    expect(await batch.evaluate("pkg", "2.0.0", registry)).toMatchObject({
      status: "ERROR", reason: expect.stringContaining("offline")
    });
    expect(find).toHaveBeenCalledTimes(2);
    expect(fetcher).not.toHaveBeenCalled();
    batch.close();
  });

  it("does not send private names to npm or request metadata after OSV setup fails", async () => {
    openReader.mockRejectedValueOnce(new Error("fixture-secret"));
    const batch = await check({ releaseAge, malware });
    const internal = new URL("https://registry.npmjs.org.example.org/");
    expect((await batch.evaluate("@team/pkg", "1.0.0", internal)).status).toBe("PASS");
    expect(openReader).not.toHaveBeenCalled();
    for (const version of ["1.0.0", "2.0.0"]) {
      const result = await batch.evaluate("pkg", version, registry);
      expect(result.status).toBe("ERROR");
      expect(result.reasonCode).toBe("OSV_UNAVAILABLE");
      expect(result.reason).toContain("update-osv");
      expect(JSON.stringify(result)).not.toContain("fixture-secret");
    }
    batch.close();
    expect(openReader).toHaveBeenCalledOnce();
    expect(close).not.toHaveBeenCalled();
    expect(fetcher).not.toHaveBeenCalled();
  });
});
