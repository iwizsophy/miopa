import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { create } from "tar";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { advice } from "../src/check-advice";
import { runCheck } from "../src/check";
import { runExplain } from "../src/explain";
import { GitHubCheck } from "../src/check-github";
import * as client from "../src/doctor-client";

const gate = "http://127.0.0.1:4873/";
const npm = "https://registry.npmjs.org/";
const version = "1.0.0";
const rule = { repository: "team/lib", assetPattern: "lib-*.tgz", versionRange: "1.x", onDemand: true };

describe("miopa check", () => {
  let root: string;
  let settings: Record<string, string>;
  const fetcher = vi.fn<typeof fetch>();
  const save = (file: string, data: unknown) => writeFile(path.join(root, file), JSON.stringify(data));
  const config = (data: object) => save("miopa.config.json", { mode: "through", ...data });
  const lock = (packages: object, file = "package-lock.json") => save(file, { lockfileVersion: 3, packages });
  async function json(code: number, ...args: string[]) {
    const result = await runCheck(["--json", ...args], root);
    expect(result.exitCode, result.lines.join("\n")).toBe(code);
    const parsed = JSON.parse(result.lines[0]);
    expect(parsed.exitCode).toBe(code);
    expect(result.lines.join("")).not.toContain("SECRET");
    return parsed;
  }

  beforeEach(async () => {
    root = await mkdtemp(path.join(os.tmpdir(), "miopa-check-"));
    for (const key of Object.keys(process.env)) if (key.startsWith("MIOPA_")) vi.stubEnv(key, undefined);
    vi.spyOn(os, "homedir").mockReturnValue(path.join(root, "home"));
    vi.stubGlobal("fetch", fetcher.mockReset().mockRejectedValue(new Error("Unexpected lookup")));
    settings = { registry: gate };
    vi.spyOn(client, "inspectClient").mockImplementation(async (dir, manager = "npm") => ({
      root: dir, manager, registries: client.clientRegistries(settings, manager),
      settings, lockDirs: [dir], manifests: [], ignoredConfigs: []
    }));
    await config({});
  });
  afterEach(async () => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    await rm(root, { recursive: true, force: true });
  });

  it("reports every distinct locked route, including transitive denials and a bundled package", async () => {
    await lock({
      "node_modules/z": { version, resolved: npm + "z/-/z-1.0.0.tgz" },
      "node_modules/z/node_modules/a": { version }, "node_modules/a": { version },
      "node_modules/z/node_modules/b": { inBundle: true },
      "node_modules/sub/node_modules/a": { version, resolved: "https://user:SECRET@private.invalid/a/-/a-1.0.0.tgz" },
      "node_modules/git": { version: "git+ssh://user:SECRET@host/lib" }
    });
    await config({ mode: "enforce" });
    await save("miopa.allowlist.json", { packages: { z: { generated: [{ kind: "pin", value: version }] } } });
    const { summary, packages } = await json(1);
    expect(summary).toMatchObject({ total: 5, PASS: 1, SKIP: 1, BLOCK: 1, BYPASS: 2 });
    expect(packages).toContainEqual(expect.objectContaining({
      status: "BLOCK", reasonCode: "ALLOWLIST_MISS", suggestions: [expect.stringMatching(/allowlist/)]
    }));
    for (const pkg of packages) {
      if (pkg.status === "PASS" || pkg.status === "SKIP") expect(pkg).not.toHaveProperty("suggestions");
      else expect(pkg.suggestions.length).toBeGreaterThan(0);
    }
    const text = (await runCheck([], root)).lines.join("\n");
    expect(text).toMatch(/BLOCK a@1\.0\.0 .*\[ALLOWLIST_MISS\]\n  - .*allowlist/);
    expect(text).not.toMatch(/SECRET|private.invalid/);
    expect(packages.map((r: { name: string }) => r.name)).toEqual(["a", "a", "b", "git", "z"]);
    expect(packages.at(-1)).toMatchObject({ source: "registry", checks: { Allowlist: expect.stringContaining("PASS") } });
    expect(fetcher).not.toHaveBeenCalled();
  });

  it("separates registry access from policy and preserves skips, bypasses and incomplete decisions", async () => {
    await config({ packageSources: { internal: "https://private.invalid/" },
      security: { releaseAge: { minimumDays: 1 }, denylist: { denied: "*" } } });
    await lock({
      "node_modules/bundle": { inBundle: true }, "node_modules/denied": { version },
      "node_modules/direct": { version: "git+ssh://user:SECRET@host/lib" },
      "node_modules/internal": { version }, "node_modules/public": { version }
    });
    const strict = await json(2, "--offline", "--require-local");
    expect(strict).toMatchObject({ requireLocal: true, summary: { MISSING: 1, BLOCK: 1, ERROR: 1, SKIP: 1, BYPASS: 1 },
      packages: [
        { delivery: "SKIP" }, { delivery: "BLOCKED", reasonCode: "DENYLIST_MATCH" },
        { delivery: "BYPASS", reasonCode: "DIRECT_DEPENDENCY" },
        { delivery: "NEEDS_REGISTRY", source: "assigned", status: "MISSING", currentStatus: "PASS", reasonCode: "REGISTRY_REQUIRED" },
        { delivery: "UNKNOWN", reasonCode: "RELEASE_AGE_OFFLINE" }
      ] });
    expect(JSON.stringify(strict)).not.toContain("private.invalid");
    expect(fetcher).not.toHaveBeenCalled();
  });

  it("identifies the local delivery check on early project, policy and route errors", async () => {
    await save("expired.json", { revision: 1, schemaVersion: 1, expiresAt: "2020-01-01T00:00:00Z", security: {} });
    for (const [flag, value, reasonCode] of [
      ["--projects", "missing.json", "PROJECT_LIST_INVALID"], ["--policy-file", "missing.json", "POLICY_FILE_INVALID"],
      ["--policy-file", "expired.json", "POLICY_EXPIRED"], ["--gate-url", "invalid", "INVALID_OPTIONS"]
    ]) {
      const strict = await json(2, "--offline", "--require-local", flag, value);
      expect(strict).toMatchObject({ requireLocal: true, reasonCode });
      expect(await json(2, "--offline", flag, value)).not.toHaveProperty("requireLocal");
    }
    expect(client.inspectClient).not.toHaveBeenCalled();
    expect(fetcher).not.toHaveBeenCalled();
  });

  it("requires explicit offline checking and rejects conflicting or repeated options before reading the client", async () => {
    for (const flags of [[], ["--offline", "--require-local"], ["--offline", "--check-github"],
      ["--offline", "--verify-archives"], ["--offline", "--fresh-github"], ["--offline", "--preview-verification"]]) {
      expect((await json(2, "--require-local", ...flags)).reasonCode).toBe("INVALID_OPTIONS");
    }
    expect(client.inspectClient).not.toHaveBeenCalled();
  });

  it("checks registry pins separately from broad grants and reports missing lock evidence", async () => {
    const integrity = "sha512-" + createHash("sha512").update("approved").digest("base64");
    const other = "sha512-" + createHash("sha512").update("changed").digest("base64");
    const manual = [{ kind: "pass" }, { kind: "pin", value: version, integrity }];
    await save("miopa.allowlist.json", { packages: { lib: { generated: [], manual } } });
    await config({ mode: "enforce", packageSources: { lib: "https://private.invalid/" } });
    await lock({
      "node_modules/lib": { version, integrity },
      "node_modules/parent/node_modules/lib": { version, integrity: other },
      "node_modules/child/node_modules/lib": { version },
      "node_modules/alias/node_modules/lib": { version, integrity: integrity + " " + other }
    });
    const report = await json(1, "--offline");
    expect(report.summary).toMatchObject({ PASS: 1, BLOCK: 2, WARN: 1 });
    expect(report.packages.find((p: {status:string}) => p.status === "BLOCK").checks.Integrity).toContain("BLOCK");
    expect(report.packages).toContainEqual(expect.objectContaining({ status: "WARN", reasonCode: "PIN_UNCONFIRMED" }));
    expect(report.packages).toContainEqual(expect.objectContaining({ status: "BLOCK", reasonCode: "PIN_MISMATCH" }));
    const strict = await json(1, "--offline", "--require-local");
    expect(strict.summary).toMatchObject({ MISSING: 2, BLOCK: 2, WARN: 0 });
    expect(strict.packages).toContainEqual(expect.objectContaining({
      status: "MISSING", delivery: "NEEDS_REGISTRY", currentStatus: "WARN", currentReasonCode: "PIN_UNCONFIRMED",
      checks: expect.objectContaining({ Integrity: expect.stringContaining("WARN") }),
      suggestions: expect.arrayContaining([expect.stringContaining("--verify-archives")])
    }));
    const explanation = await runExplain(["lib@" + version], root);
    expect(explanation.exitCode).toBe(0);
    expect(explanation.lines.join(" ")).toContain("PINNED " + integrity);
    expect(fetcher).not.toHaveBeenCalled();
  });

  it("applies scoped routes even with a registry override and respects npm host replacement", async () => {
    settings = { registry: npm, "@team:registry": "https://private.invalid/SECRET/" };
    await lock({ "node_modules/@team/a": { version }, "node_modules/z": { version, resolved: npm + "z/-/z-1.0.0.tgz" } });
    expect((await json(1)).summary.BYPASS).toBe(2);
    expect((await json(1, "--registry", gate)).summary.BYPASS).toBe(1);
    settings = { registry: gate, "replace-registry-host": "never" };
    expect((await json(1)).packages.at(-1).status).toBe("BYPASS");
    settings = { registry: "https://gate.invalid/path/" };
    expect((await json(0, "--gate-url", settings.registry)).summary.PASS).toBe(2);
  });

  it("does not assume that a URL-prefix replacement keeps a locked tarball inside the gate", async () => {
    settings = { registry: npm, "@team:registry": gate, "replace-registry-host": gate + "@team/" };
    await lock({ "node_modules/@team/a": { version, resolved: gate + "@team/a/-/a-1.0.0.tgz" } });
    expect((await json(2)).packages[0]).toMatchObject({ status: "ERROR", reason: expect.stringContaining("URL-prefix") });
    settings["replace-registry-host"] = gate + "@other/";
    expect((await json(0)).summary.PASS).toBe(1);
    expect(fetcher).not.toHaveBeenCalled();
  });

  it("selects shrinkwrap before package-lock and rejects wrong archive identities", async () => {
    await lock({ "node_modules/ok": { version } });
    await lock({
      "node_modules/lib": { version, resolved: gate + "lib/-/lib-2.0.0.tgz" },
      "node_modules/a": { version, resolved: gate + "b/-/a-1.0.0.tgz" },
      "node_modules/b": { version, resolved: gate + "b/-/miopa-registry/1.0.0.tgz" },
      "node_modules/internal": { version, name: "other" }
    }, "npm-shrinkwrap.json");
    await config({ packageSources: { internal: "local" } });
    expect((await json(1)).summary).toMatchObject({ BLOCK: 3, BYPASS: 1 });
    const { lines, exitCode } = await runCheck(["--lockfile", "package-lock.json"], root);
    expect(exitCode).toBe(0);
    expect(lines[0]).toMatch(/^PASS ok@1.0.0/);
  });

  it("uses the pnpm client for an explicit yaml file and never rebinds external archive hosts", async () => {
    await save("custom.yaml", { lockfileVersion: "9.0", packages: {
      "p@1.0.0": { resolution: { tarball: npm + "p/-/p-1.0.0.tgz" } },
      "lib@1.0.0": { resolution: { tarball: gate + "lib/-/miopa-registry/1.0.0.tgz" } }
    } });
    await config({ security: { denylist: { lib: "*" } }, packageSources: { lib: "https://private.invalid/" } });
    expect((await json(1, "--lockfile", "custom.yaml")).packages).toMatchObject([
      { status: "PASS", source: "assigned" }, { status: "BYPASS" }
    ]);
    expect(client.inspectClient).toHaveBeenCalledWith(root, "pnpm");
  });

  it("checks each named pnpm registry, catalog and importer without falling back to the default", async () => {
    Object.assign(settings, {
      namedRegistries: { corp: "https://SECRET@internal.invalid/", permitted: gate },
      catalog: { pkg: "corp:^1" }
    });
    const importer = (specifier: string) => ({ dependencies: { pkg: { specifier, version } } });
    await save("pnpm-lock.yaml", { lockfileVersion: "9.0", packages: { "pkg@1.0.0": {} },
      importers: { ".": importer("^1"), a: importer("corp:^1"), b: importer("permitted:^1"),
        c: importer("unknown:^1"), d: importer("catalog:") } });
    expect((await json(1, "--manager", "pnpm")).summary).toMatchObject({ PASS: 2, BYPASS: 3 });
    await save("pnpm-lock.yaml", { lockfileVersion: 5.4, packages: { "external.invalid/pkg/1.0.0": {} } });
    expect((await json(1, "--manager", "pnpm")).summary.BYPASS).toBe(1);
    expect(fetcher).not.toHaveBeenCalled();
  });

  it("honors the client spelling of scopes before canonicalizing the Miopa package", async () => {
    settings["@Corp:registry"] = "https://outside.invalid/SECRET/";
    await lock({ "node_modules/@Corp/pkg": { version }, "node_modules/sub/node_modules/@corp/pkg": { version } });
    expect((await json(1)).summary).toMatchObject({ total: 2, PASS: 1, BYPASS: 1 });
    expect(fetcher).not.toHaveBeenCalled();
  });

  it("checks pnpm registry-qualified transitive packages without an importer specifier", async () => {
    Object.assign(settings, { namedRegistries: { work: "https://outside.invalid/SECRET/", local: gate } });
    await save("pnpm-lock.yaml", { lockfileVersion: "9.0",
      packages: { "a@work:1.0.0": { resolution: {} }, "b@local:1.0.0": { resolution: {} },
        "c@other:1.0.0": { resolution: {} } } });
    expect((await json(1, "--manager", "pnpm")).packages).toMatchObject([
      { name: "a", status: "BYPASS" }, { name: "b", status: "PASS" }, { name: "c", status: "BYPASS" }
    ]);
    expect(fetcher).not.toHaveBeenCalled();
  });

  it("uses only local bytes for a manual archive, including a manually provided GitHub version", async () => {
    await mkdir(path.join(root, "package"));
    await save("package/package.json", { name: "lib", version });
    await mkdir(path.join(root, "vendor"));
    const file = path.join(root, "vendor", "other.tgz");
    await create({ file, cwd: root, gzip: true }, ["package/package.json"]);
    const digest = createHash("sha512").update(await readFile(file)).digest();
    const resolved = gate + "lib/-/miopa-local/" + digest.toString("base64url") + ".tgz";
    await config({ localDir: "vendor", githubReleases: { lib: rule } });
    await lock({ "node_modules/lib": { version, integrity: "sha512-" + digest.toString("base64"), resolved } });
    expect((await json(0, "--check-github")).packages[0].source).toBe("local");
    expect((await json(0, "--offline", "--require-local")).packages[0]).toMatchObject({
      delivery: "LOCAL", source: "local", status: "PASS"
    });
    expect((await json(0, "--fresh-github")).packages[0]).toMatchObject({ source: "local", status: "PASS" });
    const versioned = gate + "lib/-/miopa-local/" + version + "/";
    await lock({ "node_modules/lib": { version, resolved: versioned + digest.toString("base64url") + ".tgz" } });
    expect((await json(0, "--fresh-github")).packages[0]).toMatchObject({ source: "local", status: "PASS" });
    await lock({ "node_modules/lib": { version, resolved: versioned + Buffer.alloc(64).toString("base64url") + ".tgz" } });
    expect((await json(1, "--fresh-github")).packages[0].reasonCode).toBe("ARCHIVE_PATH_CONFLICT");
    await lock({ "node_modules/lib": { version, resolved } });
    const history = vi.spyOn(GitHubCheck.prototype, "inspectLocalHistory")
      .mockResolvedValueOnce({ status: "BLOCK", ...advice("GITHUB_INTEGRITY_MISMATCH"), reason: "Conflicting release history" });
    expect((await json(1, "--offline")).packages[0]).toMatchObject({ source: "local", status: "BLOCK" });
    expect(history).toHaveBeenCalledWith(expect.objectContaining({ repository: rule.repository }), version, await readFile(file));
    await lock({ "node_modules/lib": { version, integrity: "sha512-other", resolved } });
    expect((await json(1)).packages[0].status).toBe("BLOCK");
    await config({ localDir: "vendor" });
    await lock({ "node_modules/lib": { version: "9.0.0" } });
    expect((await json(1, "--verify-archives")).packages[0]).toMatchObject({ source: "local", status: "MISSING" });
    await lock({ "node_modules/lib": { version, resolved: gate + "lib/-/lib-1.0.0.tgz" } });
    expect((await json(1)).summary.BLOCK).toBe(1);
    expect(fetcher).not.toHaveBeenCalled();
  });

  it("keeps missing local and GitHub archives off public npm", async () => {
    await config({ packageSources: { a: "local" }, githubReleases: { lib: rule } });
    await lock({ "node_modules/a": { version }, "node_modules/lib": { version } });
    expect((await json(1)).summary.MISSING).toBe(2);
    expect((await json(1, "--offline", "--require-local")).packages).toMatchObject([
      { delivery: "MISSING", reasonCode: "LOCAL_ARCHIVE_MISSING" }, { delivery: "MISSING", reasonCode: "GITHUB_CACHE_MISS" }
    ]);
    const inspect = vi.spyOn(GitHubCheck.prototype, "inspect").mockResolvedValue({ status: "REMOTE", reason: "Listed" });
    await lock({ "node_modules/lib": { version, resolved: gate + "lib/-/lib-2.0.0.tgz" } });
    expect((await json(1, "--check-github")).summary.BLOCK).toBe(1);
    await lock({ "node_modules/lib": { version, resolved: gate + "lib/-/lib-1.1.0.tgz" } });
    expect((await json(1, "--fresh-github")).packages[0].reasonCode).toBe("ARCHIVE_PATH_CONFLICT");
    expect(inspect).not.toHaveBeenCalled();
    await lock({ "node_modules/lib": { version, resolved: gate + "lib/-/lib-1.0.0.tgz" } });
    expect((await json(0, "--check-github")).summary.REMOTE).toBe(1);
    expect(fetcher).not.toHaveBeenCalled();
  });

  it("exposes --fresh-github as an explicit listing check and keeps local sources separate", async () => {
    vi.stubEnv("GH_TOKEN", "SECRET");
    await config({ packageSources: { private: "local" }, githubReleases: { lib: { ...rule, onDemand: false } } });
    await lock({ "node_modules/lib": { version }, "node_modules/private": { version } });
    fetcher.mockImplementation(async url => {
      const target = new URL(String(url));
      if (target.origin !== "https://api.github.com") throw new Error("Unexpected registry call");
      return target.pathname.endsWith("/releases") ? Response.json([1, 2].map(id =>
        ({ id, tag_name: id === 1 ? version : "1.2.0", draft: false, prerelease: false }))) :
        Response.json([{ id: 10, name: "lib-1.0.0.tgz", state: "uploaded", size: 42, digest: "sha256:" + "1".repeat(64) }]);
    });
    const result = await json(1, "--fresh-github");
    expect(result.freshGithub).toBe(true);
    expect(result.summary.MISSING).toBe(2);
    expect(result.packages).toMatchObject([
      { status: "MISSING", currentStatus: "MISSING", source: "github" }, { status: "MISSING", source: "local" }
    ]);
    const text = await runCheck(["--fresh-github", "--check-github"], root);
    expect(text.lines.join("\n")).toContain("Fresh GitHub");
    expect(text.lines.join("\n")).not.toContain("SECRET");
    expect(fetcher.mock.calls.every(([url]) => new URL(String(url)).origin === "https://api.github.com")).toBe(true);
  });

  it("rejects incompatible fresh check flags before inspecting the project", async () => {
    for (const flag of ["--offline", "--fresh-github"]) {
      expect((await json(2, "--fresh-github", flag)).error).toContain("miopa check");
    }
    expect((await json(2, "--fresh-github", "--verify-archives", "--policy-file", "test")).error).toContain("miopa check");
    expect(client.inspectClient).not.toHaveBeenCalled();
    expect(fetcher).not.toHaveBeenCalled();
  });

  it("reports incomplete age checks alongside blocks, without network use offline", async () => {
    await config({ security: { releaseAge: { minimumDays: 5 }, denylist: { bad: "*" } } });
    await lock({ "node_modules/fresh": { version }, "node_modules/bad": { version } });
    expect(await json(2, "--offline")).toMatchObject({ summary: { ERROR: 1, BLOCK: 1 }, packages: [
      { reasonCode: "DENYLIST_MATCH" }, { reasonCode: "RELEASE_AGE_OFFLINE" }
    ] });
    expect(fetcher).not.toHaveBeenCalled();
    fetcher.mockResolvedValueOnce(Response.json({ name: "fresh", time: { [version]: "2001-01-01T00:00:00Z" } }));
    expect((await json(1)).summary).toMatchObject({ PASS: 1, BLOCK: 1 });
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it("does not discard earlier lockfiles or registries when an option is repeated", async () => {
    await lock({});
    expect((await json(2, "--lockfile=SECRET.json", "--lockfile", "package-lock.json")).error).toContain("miopa check");
    expect((await json(2, "--registry", npm, "--registry", gate)).error).toContain("miopa check");
    expect(client.inspectClient).not.toHaveBeenCalled();
  });

  it("never prints raw parser errors, paths or credentials", async () => {
    for (const args of [["--manager", "yarn"], ["--bad-SECRET"], ["--check-github", "--offline"], ["--lockfile", " "],
      ["--manager", "npm", "--lockfile", "pnpm-lock.yaml"], ["--lockfile", "SECRET.json"]]) {
      expect((await json(2, ...args)).error).toBeTruthy();
    }
    await writeFile(path.join(root, "package-lock.json"), "{SECRET");
    expect(await json(2)).toMatchObject({ reasonCode: "LOCKFILE_INVALID", error: expect.stringContaining("lockfile") });
    await lock({});
    await config({ mode: "enforce" });
    expect((await json(2)).error).toContain("allowlist");
    expect((await json(2, "--config", "SECRET.json")).error).toContain("configuration");
    const result = await runCheck(["--bad-SECRET"], root);
    expect(result.lines[0]).toMatch(/^ERROR miopa check/);
  });
});
