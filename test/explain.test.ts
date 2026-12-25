import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { create } from "tar";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { runExplain } from "../src/explain";
import { runImport } from "../src/import-package";

const openReader = vi.hoisted(() => vi.fn());
vi.mock("../src/osv-store", () => ({ openOsvReader: openReader }));

const npm = "https://registry.npmjs.org/";
const internal = "https://registry.npmjs.org.example.org/team/";
const security = { denylist: { pkg: "*" }, malware: { enabled: true }, releaseAge: { minimumDays: 3 } };
const reportId = "MAL-2026-9876";

describe("miopa explain", () => {
  let cwd: string;
  const fetcher = vi.fn<typeof fetch>();
  const find = vi.fn<(name: string, version: string) => string | undefined>();
  const close = vi.fn();
  const save = (file: string, data: unknown) => writeFile(path.join(cwd, file), JSON.stringify(data));
  const configure = (options: object) => save("miopa.config.json", { mode: "record", ...options });

  beforeEach(async () => {
    cwd = await mkdtemp(path.join(os.tmpdir(), "miopa-explain-"));
    vi.spyOn(os, "homedir").mockReturnValue(path.join(cwd, "home"));
    for (const key of Object.keys(process.env)) {
      if (key.startsWith("MIOPA_")) vi.stubEnv(key, undefined);
    }
    vi.stubGlobal("fetch", fetcher.mockReset().mockRejectedValue(new Error("Unexpected network request")));
    find.mockReset();
    close.mockReset();
    openReader.mockReset().mockResolvedValue({ find, close });
  });

  afterEach(async () => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    await rm(cwd, { recursive: true, force: true });
  });

  async function explain(spec: string, exitCode: 0 | 1 | 2, ...args: string[]) {
    const report = await runExplain([spec, ...args], cwd);
    const field = (label: string) => {
      const line = report.lines.find(item => item.startsWith(label));
      expect(line, "Expected " + label + " in " + report.lines.join("\n")).toBeDefined();
      return line!.slice(label.length).trim();
    };
    expect(report.exitCode, report.lines.join("\n")).toBe(exitCode);
    expect(field("Result")).toContain(["ALLOW", "BLOCK", "ERROR"][exitCode]);
    expect(field("Package")).toContain(spec);
    return field;
  }

  it.each([[], ["pkg"], ["pkg@latest"], ["pkg@1"], ["pkg@^1.0.0"], ["pkg@ 1.2.3"], ["pkg@v1.2.3"], ["pkg@1.0.0", "other@2.0.0"],
    ["pkg@1.0.0", "--invalid"], ["@scope/@1.0.0"], ["pkg/-/bad.tgz@1.0.0"], ["https://example.org/pkg@1.0.0"]
  ].map(args => ({ args })))("rejects invalid input without a lookup %#", async ({ args }) => {
    await configure({ security });
    await expect(runExplain(args, cwd)).rejects.toThrow();
    expect(fetcher).not.toHaveBeenCalled();
    expect(openReader).not.toHaveBeenCalled();
  });

  it("reports invalid settings and missing required allowlists as setup errors", async () => {
    await configure({ security: { denylist: { pkg: "" } } });
    await expect(runExplain(["pkg@1.0.0"], cwd)).rejects.toThrow(/denylist/);
    await configure({ mode: "enforce" });
    await expect(runExplain(["pkg@1.0.0", "--allowlist", "absent.json"], cwd)).rejects.toThrow();
    expect(fetcher).not.toHaveBeenCalled();
  });

  it("validates enforce setup for local sources without applying upstream rules to them", async () => {
    await configure({ mode: "enforce", packageSources: { pkg: "local" } });
    await expect(runExplain(["pkg@1.0.0"], cwd)).rejects.toThrow();
    await save("miopa.allowlist.json", { packages: {} });
    const allowed = await explain("pkg@1.0.0", 0);
    expect(allowed("Allowlist")).toBe("SKIP");
    expect(fetcher).not.toHaveBeenCalled();
  });

  it("accepts a prerelease without network access when no checks are enabled", async () => {
    const field = await explain("@org/tool@1.0.0-rc.3", 0, "--mode", "through");
    expect(field("Source")).toContain("registry.npmjs.org");
    for (const key of ["Allowlist", "Denylist", "ReleaseAge", "OSV"]) expect(field(key)).toContain("SKIP");
    expect(fetcher).not.toHaveBeenCalled();
    expect(openReader).not.toHaveBeenCalled();
  });

  it("applies the configured denylist even to an allowlisted exception before any lookup", async () => {
    await save("custom.json", { mode: "enforce", security: {
      ...security, denylist: { pkg: ">=1.0.0 <2" }, releaseAge: { minimumDays: 3, exclude: ["pkg@1.0.0"] }
    } });
    await save("approved.json", { packages: { pkg: { generated: [], manual: [{ kind: "pass" }] } } });
    const field = await explain("pkg@1.0.0", 1, "--config", "custom.json", "--allowlist", "approved.json");
    expect(field("Allowlist")).toContain("PASS");
    expect(field("Denylist")).toContain("BLOCK");
    expect(field("Denylist")).toContain(">=1.0.0 <2");
    expect(fetcher).not.toHaveBeenCalled();
    expect(openReader).not.toHaveBeenCalled();
  });

  it("requires an allowlist match in enforce mode even on a private scope", async () => {
    await writeFile(path.join(cwd, ".npmrc"), "@team:registry=" + internal + "\n");
    await configure({ mode: "enforce", security: { ...security, denylist: { "@team/pkg": "*" } } });
    await save("miopa.allowlist.json", { packages: {
      "@team/pkg": { generated: [{ kind: "pin", value: "1.2.3" }] }
    } });
    const blocked = await explain("@team/pkg@1.2.4", 1);
    expect(blocked("Allowlist")).toContain("BLOCK");
    const allowed = await explain("@team/pkg@1.2.3", 0);
    expect(allowed("Source")).toContain("registry.npmjs.org.example.org");
    expect(allowed("Allowlist")).toContain("PASS pin:1.2.3");
    for (const label of ["Denylist", "ReleaseAge", "OSV"]) expect(allowed(label)).toContain("SKIP");
    expect(fetcher).not.toHaveBeenCalled();
    expect(openReader).not.toHaveBeenCalled();
  });

  it.each(["local", "github", "import"])("skips public policy for %s without checking remote availability", async kind => {
    const route = kind === "local" ? { packageSources: { pkg: "local" } }
      : kind === "github" ? { githubReleases: {
        pkg: { repository: "team/pkg", assetPattern: "pkg-*.tgz", versionRange: "1.x", onDemand: true }
      } } : {};
    await configure({ security, ...route });
    if (kind === "import") {
      await mkdir(path.join(cwd, "package"));
      await save("package/package.json", { name: "pkg", version: "1.0.0" });
      await create({ cwd, file: path.join(cwd, "pkg.tgz"), gzip: true }, ["package/package.json"]);
      await runImport(["pkg.tgz"], cwd);
    }
    const field = await explain("pkg@1.0.0", 0);
    expect(field("Source")).toMatch(/local|github|import/i);
    for (const label of ["Allowlist", "Denylist", "ReleaseAge", "OSV"]) expect(field(label)).toContain("SKIP");
    expect(fetcher).not.toHaveBeenCalled();
    expect(openReader).not.toHaveBeenCalled();
  });

  it("reserves every version of a loose name and skips pending imports beneath --local-dir", async () => {
    await configure({ security });
    const pending = path.join(cwd, "miopa.config.json.imports", ".pending-test");
    await mkdir(pending, { recursive: true });
    await mkdir(path.join(cwd, "package"));
    for (const [version, target] of [["1.0.0", cwd], ["2.0.0", pending]]) {
      await save("package/package.json", { name: target === cwd ? "pkg" : "pending", version });
      await create({ cwd, file: path.join(target, "archive.tgz"), gzip: true }, ["package/package.json"]);
    }
    const present = await explain("pkg@1.0.0", 0, "--local-dir", ".");
    expect(present("Source")).toBe("local");
    const missing = await explain("pkg@2.0.0", 0, "--local-dir", ".");
    expect(missing("Source")).toBe("local");
    await configure({ security: { denylist: { pending: "*" } } });
    const hidden = await explain("pending@2.0.0", 1, "--local-dir", ".");
    expect(hidden("Source")).toBe("https://registry.npmjs.org");
    expect(hidden("Denylist")).toContain("BLOCK");
    expect(openReader).not.toHaveBeenCalled();
    expect(fetcher).not.toHaveBeenCalled();
  });

  it("does not let a malware warning override the release waiting period", async () => {
    await configure({ security: {
      malware: { enabled: true, action: "warn" }, releaseAge: { minimumDays: 3 }
    } });
    find.mockReturnValue(reportId);
    fetcher.mockResolvedValueOnce(Response.json({
      name: "pkg", time: { "1.0.0": new Date().toISOString() }, versions: { "1.0.0": { version: "1.0.0" } }
    }));
    const field = await explain("pkg@1.0.0", 1);
    expect(field("OSV")).toContain("WARN");
    expect(field("ReleaseAge")).toContain("BLOCK");
    expect(close).toHaveBeenCalledOnce();
    expect(fetcher).toHaveBeenCalledOnce();
  });

  it("never trusts partial metadata or a publication time supplied for another package", async () => {
    await configure({ security: { releaseAge: { minimumDays: 1 } } });
    const time = { "1.0.0": "2025-01-01T00:00:00Z" };
    for (const bad of [
      Response.json({ name: "pkg", time }, { headers: { "content-range": "bytes 0-10/20" } }),
      Response.json({ name: "another", time }),
      Response.json({ name: "pkg", time, versions: { "1.0.0": { version: "2.0.0" } } }),
      Response.json([]),
      Response.json(null)
    ]) {
      fetcher.mockResolvedValueOnce(bad);
      expect((await explain("pkg@1.0.0", 2))("ReleaseAge")).toContain("ERROR");
    }
  });

  it("uses an exact public assignment instead of a private scope and waits the full 72 hours", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    await configure({
      packageSources: { "@team/*": internal, "@team/pkg": npm },
      security: { releaseAge: { minimumDays: 3 } }
    });
    const metadata = {
      name: "@team/pkg",
      time: { "1.0.0": "2026-01-30T12:00:00Z" },
      versions: { "1.0.0": { name: "@team/pkg", version: "1.0.0", dist: { tarball: npm + "@team/pkg/-/pkg-1.0.0.tgz" } } }
    };
    fetcher.mockImplementation(async () => Response.json(metadata));
    vi.setSystemTime(new Date("2026-02-02T11:58:59.999Z"));
    expect((await explain("@team/pkg@1.0.0", 1))("ReleaseAge")).toContain("2 minutes remaining");
    vi.setSystemTime(new Date("2026-02-02T11:59:59.999Z"));
    const recent = await explain("@team/pkg@1.0.0", 1);
    expect(recent("ReleaseAge")).toContain("BLOCK");
    expect(recent("ReleaseAge")).toContain("1 minute remaining");
    vi.setSystemTime(new Date("2026-02-02T12:00:00Z"));
    const ready = await explain("@team/pkg@1.0.0", 0);
    expect(ready("ReleaseAge")).toContain("PASS");
    expect(fetcher).toHaveBeenCalledTimes(3);
    for (const [input, init] of fetcher.mock.calls) {
      const url = new URL(input instanceof Request ? input.url : String(input));
      expect(url.origin).toBe("https://registry.npmjs.org");
      expect(decodeURIComponent(url.pathname)).toBe("/@team/pkg");
      expect(init?.method ?? "GET").toBe("GET");
    }
  });

  it("blocks when the requested release has no valid publication time", async () => {
    await configure({ security: { releaseAge: { minimumDays: 3 } } });
    for (const time of [{ "1.0.1": "2025-01-01T00:00:00Z" }, { "1.0.0": "2026-02-30T12:00:00Z" }]) {
      fetcher.mockResolvedValueOnce(Response.json({ name: "pkg", time, versions: { "1.0.0": { version: "1.0.0" } } }));
      expect((await explain("pkg@1.0.0", 1))("ReleaseAge")).toContain("BLOCK");
    }
    expect(fetcher).toHaveBeenCalledTimes(2);
  });

  it.each(["network", "http", "invalid JSON"])("reports a metadata %s failure without leaking credentials", async problem => {
    await configure({ security: { releaseAge: { minimumDays: 3 } } });
    await writeFile(path.join(cwd, ".npmrc"), "//registry.npmjs.org/:_authToken=fixture-secret\n");
    if (problem === "network") fetcher.mockRejectedValueOnce(new Error("Transport failed: fixture-secret"));
    else fetcher.mockResolvedValueOnce(new Response("fixture-secret", { status: problem === "http" ? 503 : 200 }));
    const report = await runExplain(["pkg@1.0.0"], cwd);
    expect(report.exitCode).toBe(2);
    expect(report.lines.join("\n")).toMatch(/ReleaseAge.*ERROR/);
    expect(report.lines.join("\n")).not.toContain("fixture-secret");
    expect(fetcher).toHaveBeenCalledOnce();
    const init = fetcher.mock.calls[0][1];
    expect(init?.redirect).toBe("error");
    expect(new Headers(init?.headers).get("authorization")).toBe("Bearer fixture-secret");
  });

  it.each(["warn", "block"])("consults local OSV despite an age exemption, respecting %s", async action => {
    await configure({ security: {
      malware: { enabled: true, action, maxAgeHours: 6 },
      releaseAge: { minimumDays: 3, exclude: ["pkg@1.0.0"] },
      denylist: { pkg: "2.x" }
    } });
    find.mockReturnValue(reportId);
    const field = await explain("pkg@1.0.0", action === "block" ? 1 : 0);
    expect(field("OSV")).toContain(action.toUpperCase());
    expect(field("OSV")).toContain(reportId);
    expect(field("Denylist")).toContain("PASS");
    if (action === "warn") expect(field("ReleaseAge")).toContain("SKIP exact exception");
    expect(openReader).toHaveBeenCalledWith(6);
    expect(find).toHaveBeenCalledWith("pkg", "1.0.0");
    expect(close).toHaveBeenCalledOnce();
    expect(fetcher).not.toHaveBeenCalled();
  });

  it("does not fetch metadata or update OSV for an unflagged release with only malware enabled", async () => {
    await configure({ security: { malware: { enabled: true } } });
    const field = await explain("pkg@1.2.3", 0);
    expect(field("OSV")).toContain("PASS");
    expect(openReader).toHaveBeenCalledWith(24);
    expect(close).toHaveBeenCalledOnce();
    expect(fetcher).not.toHaveBeenCalled();
  });

  it.each(["open", "find"])("returns an error in warn mode if local OSV %s fails", async stage => {
    await configure({ security: { malware: { enabled: true, action: "warn" } } });
    if (stage === "open") openReader.mockRejectedValueOnce(new Error("No snapshot"));
    else find.mockImplementationOnce(() => { throw new Error("Expired snapshot"); });
    const field = await explain("pkg@1.0.0", 2);
    expect(field("OSV")).toContain("ERROR");
    expect(close).toHaveBeenCalledTimes(stage === "open" ? 0 : 1);
    expect(fetcher).not.toHaveBeenCalled();
  });
});
