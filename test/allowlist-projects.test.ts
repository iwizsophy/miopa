import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { runGenerateAllowlist } from "../src/allowlist-command";
import { generateAllowlist } from "../src/generate-allowlist";
import * as review from "../src/diff-git";

const one = "1.0.0", two = "2.0.0";
const list = "config/miopa.projects.json";
const projects = [
  { name: "Web", lockfile: "../Web/package-lock.json" },
  { name: "Tools", lockfile: "../Tools/pnpm-lock.yaml" }
];
const options = ["--projects", list];
const out = "miopa.allowlist.json";
const digest = (input: string, algo = "sha512") => algo + "-" + createHash(algo).update(input).digest("base64");
const pin = (value: string) => ({ kind: "pin", value, integrity: digest(value) });
const secret = "fictional-private-string";
const initial = { note: secret, packages: {
  retained: { manual: [{ kind: "pass" }], generated: [pin(one)] },
  widget: { owner: "team", generated: [{ kind: "pin", value: "3.0.0" }] }
} };

describe("reviewing a trusted project list", () => {
  let cwd: string;
  const put = (name: string, data: unknown) => writeFile(path.join(cwd, name), typeof data === "string" ? data : JSON.stringify(data));
  const web = (version: string, extra = {}) => put("Web/package-lock.json", { lockfileVersion: 3, packages: {
    "node_modules/widget": { version, integrity: digest(version), ...extra }
  } });
  const tools = (version: string, extra = {}) => put("Tools/pnpm-lock.yaml", { lockfileVersion: "9.0",
    packages: { ["widget@" + version]: { resolution: { integrity: digest(version), ...extra } } }
  });
  const read = () => readFile(path.join(cwd, out), "utf8");
  const run = (...extra: string[]) => runGenerateAllowlist([...options, ...extra], cwd);
  async function result(code: number, ...args: string[]) {
    const report = await run(...args, "--json");
    expect(report.exitCode, report.lines.join("\n")).toBe(code);
    expect(report.lines.join("\n")).not.toContain(secret);
    const data = JSON.parse(report.lines[0]);
    if (code !== 0) {
      expect(data.applied).toBe(false);
      expect(await read()).toBe(JSON.stringify(initial));
    }
    return data;
  }
  beforeEach(async () => {
    cwd = await mkdtemp(path.join(os.tmpdir(), "miopa-project-pins-"));
    for (const key of Object.keys(process.env)) if (key.startsWith("MIOPA_")) vi.stubEnv(key, undefined);
    vi.stubEnv("MIOPA_POLICY_CACHE_DIR", path.join(cwd, "cache"));
    vi.spyOn(os, "homedir").mockReturnValue(cwd);
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error(secret)));
    for (const dir of ["config", "Web", "Tools"]) await mkdir(path.join(cwd, dir));
    await put(list, { projects });
    await web(two);
    await tools(one);
    await put(out, initial);
  });
  afterEach(async () => {
    expect(fetch).not.toHaveBeenCalled();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    await rm(cwd, { recursive: true, force: true, maxRetries: 3 });
  });

  it("retains both npm and pnpm versions, with project labels, manual grants and extra fields", async () => {
    const plan = await result(0, "--plan");
    expect(plan.projects).toEqual([{ name: "Web", versions: 1 }, { name: "Tools", versions: 1 }]);
    expect(plan.changes).toMatchObject([
      { change: "KEEP", name: "retained", projects: [], manual: true },
      { change: "ADD", name: "widget", version: one, projects: ["Tools"] },
      { change: "ADD", name: "widget", version: two, projects: ["Web"] },
      { change: "REMOVE", name: "widget", version: "3.0.0", projects: [], after: { effective: "BLOCK" } }
    ]);
    expect((await run("--plan")).lines.join("\n")).toContain("ADD widget@1.0.0 BLOCK -> ALLOW [projects: Tools]");
    expect(await read()).toBe(JSON.stringify(initial));
    expect((await result(0, "--apply", plan.planId)).applied).toBe(true);
    expect(JSON.parse(await read())).toMatchObject({ note: secret, packages: {
      retained: initial.packages.retained, widget: { owner: "team", generated: [pin(one), pin(two)] }
    } });
    const next = await result(0, "--plan");
    expect(next.summary).toEqual({ added: 0, removed: 0, updated: 0, kept: 3 });
    expect(await readdir(cwd)).not.toContain(out + ".miopa-pending");
  });

  it("reviews both pnpm inventories, rejecting stale plans and conflicting cross-document pins", async () => {
    const boot = (v: string, hash = digest(one)) => JSON.stringify({ lockfileVersion: "9.0",
      importers: { ".": { configDependencies: { widget: { version: one }, plugin: { version: v } } } },
      packages: { ["widget@" + one]: { resolution: { integrity: hash } }, ["plugin@" + v]: {} } });
    const app = JSON.stringify({ lockfileVersion: "9.0", importers: { ".": { dependencies: { widget: one } } },
      packages: { ["widget@" + one]: { resolution: { integrity: digest(one) } }, ["app@" + one]: {} } });
    const write = (first: string) => put("Tools/pnpm-lock.yaml", "---\n" + first + "\n---\n" + app);
    await write(boot(one));
    const plan = await result(0, "--plan");
    expect(plan.projects).toContainEqual({ name: "Tools", versions: 3 });
    await put("Tools/pnpm-lock.yaml", "---\n" + boot(one) + "\n---\n" + app + "\nbad: [" + secret);
    expect(await result(2, "--apply", plan.planId)).toMatchObject({ reasonCode: "LOCKFILE_INVALID" });
    await write(boot(two));
    expect(await result(1, "--apply", plan.planId)).toMatchObject({ reasonCode: "PLAN_CHANGED" });
    await write(boot(two, digest("other")));
    expect(await result(1, "--plan")).toMatchObject({ reasonCode: "PIN_CONFLICT" });
    await write(boot(one));
    expect((await result(0, "--apply", plan.planId)).applied).toBe(true);
    expect(JSON.parse(await read()).packages).toMatchObject({
      widget: { generated: [pin(one), pin(two)] }, app: { generated: [{ value: one }] }, plugin: { generated: [{ value: one }] }
    });
  });

  it("keeps an approved .tgz pin when the pnpm project records only tar hashes", async () => {
    const record = (hash: string) => put("Tools/pnpm-lock.yaml", { lockfileVersion: "9.0",
      settings: { integrityTarget: "tar" }, packages: {
        ["retained@" + one]: { resolution: { integrity: hash } },
        ["widget@" + two]: { resolution: { integrity: digest("pnpm tar") } },
        ["new@" + one]: { resolution: { integrity: digest("another tar") } }
      }
    });
    await record(digest("retained tar"));
    const plan = await result(0, "--plan");
    await record(digest("changed"));
    expect(await result(1, "--apply", plan.planId)).toMatchObject({ reasonCode: "PLAN_CHANGED" });
    await record(digest("retained tar"));
    await result(0, "--apply", plan.planId);
    const { packages } = JSON.parse(await read());
    expect(packages.retained.generated).toEqual([pin(one)]);
    expect(packages.widget.generated).toEqual([pin(two)]);
    expect(packages.new.generated).toEqual([{ kind: "pin", value: one }]);
  });

  it("unifies aliases, peer contexts and duplicate references without approving direct URLs or linked projects", async () => {
    await put("Web/package-lock.json", { lockfileVersion: 3, packages: {
      "": { dependencies: { alias: "npm:widget@1", local: "file:dir", tar: "https://" + secret + ".invalid/file.tgz" } },
      "node_modules/alias": { name: "widget", version: one },
      "node_modules/local": { link: true, resolved: "dir" },
      "node_modules/tar": { version: one, resolved: "https://" + secret + ".invalid/file.tgz" },
      "node_modules/parent/node_modules/widget": { version: one, integrity: digest(one) }
    } });
    await put("Tools/pnpm-lock.yaml", { lockfileVersion: "9.0", packages: {
      "widget@1.0.0(peer@1.0.0)": { resolution: { integrity: digest(one) } },
      "widget@1.0.0(peer@2.0.0)": { resolution: { integrity: digest(one) } }
    } });
    const plan = await result(0, "--plan");
    expect(plan.changes.filter((r: { change: string }) => r.change === "ADD")).toMatchObject([
      { name: "widget", version: one, projects: ["Web", "Tools"], after: { integrity: digest(one) } }
    ]);
  });

  it("rejects mismatched digests across files, including weaker claims that accompany matching SHA-512", async () => {
    for (const algorithm of ["sha512", "sha384", "sha256", "sha1"]) {
      const strong = algorithm === "sha512" ? "" : digest(two) + " ";
      await web(two, { integrity: strong + digest("web", algorithm) });
      await tools(two, { integrity: strong + digest("tools", algorithm) });
      expect(await result(1, "--plan")).toMatchObject({ reasonCode: "PIN_CONFLICT" });
    }
  });

  it("recognizes equivalent gate and registry URLs and blocks different explicit origins or paths", async () => {
    const suffix = "widget/-/widget-1.0.0.tgz";
    const upstream = "https://" + secret + ".invalid/repo/";
    await put("miopa.config.json", { upstreamRegistry: upstream });
    await web(one, { resolved: "http://127.0.0.1:4873/" + suffix });
    await tools(one, { registry: upstream, tarball: upstream + suffix });
    await result(0, "--plan");
    for (const mismatch of [
      { registry: "https://other.invalid/" }, { tarball: upstream + "other/" + suffix },
      { tarball: "https://another.invalid/" + suffix }, { tarball: "https://user:" + secret + "@another.invalid/" + suffix },
      { registry: upstream, tarball: "https://another.invalid/" + suffix }
    ]) {
      await tools(one, mismatch);
      expect(await result(1, "--plan")).toMatchObject({ reasonCode: "SOURCE_CONFLICT" });
    }
  });

  it("distinguishes conflicting pnpm registry prefixes and alias assignments from ordinary aliases", async () => {
    await put("Tools/pnpm-lock.yaml", { lockfileVersion: "9.0", packages: {
      "widget@first:1.0.0": {}, "widget@second:1.0.0": {}
    } });
    expect(await result(1, "--plan")).toMatchObject({ reasonCode: "SOURCE_CONFLICT" });
    await tools(one);
    await put("Web/package-lock.json", { lockfileVersion: 3, packages: {
      "node_modules/alias": { name: "widget", version: one }
    } });
    await put("miopa.config.json", { packageSources: { alias: "local" } });
    expect(await result(1, "--plan")).toMatchObject({ reasonCode: "SOURCE_CONFLICT" });
    await put("miopa.config.json", { packageSources: { alias: "local", widget: "local" } });
    expect((await result(0, "--plan")).changes.find((r: any) => r.change === "ADD").after.effective).toBe("LOCAL");
  });

  it("checks custom archive paths against explicit registry bases, including when split between locks", async () => {
    const origin = "https://" + secret + ".invalid/registry/";
    await web(one, { resolved: origin + "custom.tgz" });
    await tools(one, { registry: origin });
    await result(0, "--plan");
    for (const registry of ["https://another.invalid/", origin + "other/"]) {
      await tools(one, { registry });
      expect(await result(1, "--plan")).toMatchObject({ reasonCode: "SOURCE_CONFLICT" });
    }
    await tools(one);
    await put("miopa.config.json", { packageSources: { widget: "local" } });
    expect(await result(1, "--plan")).toMatchObject({ reasonCode: "SOURCE_CONFLICT" });
    const gate = "http://127.0.0.1:4873/widget/-/";
    await web(one, { resolved: gate + "miopa-local/" + "A".repeat(86) + ".tgz" });
    await result(0, "--plan");
    await put("miopa.config.json", {});
    expect(await result(1, "--plan")).toMatchObject({ reasonCode: "SOURCE_CONFLICT" });
    await web(one, { resolved: gate + "miopa-registry/1.0.0.tgz" });
    expect(await result(1, "--plan")).toMatchObject({ reasonCode: "SOURCE_CONFLICT" });
    await put("miopa.config.json", { packageSources: { widget: origin } });
    await tools(one, { registry: origin, tarball: origin + "widget/-/widget-1.0.0.tgz" });
    await result(0, "--plan");
  });

  it("matches configured sources with declared registries and validates local release paths", async () => {
    const registry = "http://127.0.0.1:4873/";
    const local = registry + "widget/-/miopa-local/";
    const hash = "A".repeat(86) + ".tgz";
    await put("miopa.config.json", { packageSources: { widget: "local" } });
    await tools(one, { registry });
    for (const resolved of [local + hash, local + one + "/" + hash, registry + "widget/-/widget-1.0.0.tgz"]) {
      await web(one, { resolved });
      await result(0, "--plan");
    }
    for (const resolved of [local + "bad.tgz", local + two + "/" + hash, registry + "another/-/another-1.0.0.tgz",
      registry + "widget/-/widget-2.0.0.tgz", registry + "widget/-/custom.tgz"]) {
      await web(one, { resolved });
      expect(await result(1, "--plan")).toMatchObject({ reasonCode: "SOURCE_CONFLICT" });
    }
    const origin = "https://example.invalid/";
    await put("miopa.config.json", { packageSources: { widget: origin } });
    await web(one, { resolved: origin + "custom.tgz" });
    await result(0, "--plan");
    await tools(one, { registry: "https://other.invalid/" });
    expect(await result(1, "--plan")).toMatchObject({ reasonCode: "SOURCE_CONFLICT" });
    await tools(one, { registry: "https://other.invalid/", tarball: registry + "widget/-/widget-1.0.0.tgz" });
    expect(await result(1, "--plan")).toMatchObject({ reasonCode: "SOURCE_CONFLICT" });
    await tools(one, { tarball: "https://other.invalid/custom.tgz" });
    expect(await result(1, "--plan")).toMatchObject({ reasonCode: "SOURCE_CONFLICT" });
  });

  it("fails as a unit on invalid, missing, duplicate or changed input", async () => {
    const { planId } = await result(0, "--plan");
    for (const invalid of [{ projects: [] }, { projects: [projects[0], { ...projects[1], name: "web" }] },
      { projects: [{ name: "Bad", lockfile: "https://" + secret + ".invalid/lock" }] }, secret]) {
      await put(list, invalid);
      expect(await result(2, "--plan")).toMatchObject({ reasonCode: "PROJECT_LIST_INVALID" });
    }
    await put(list, { projects: [...projects].reverse() });
    expect(await result(1, "--apply", planId)).toMatchObject({ reasonCode: "PLAN_CHANGED" });
    await put(list, { projects });
    await tools("1.1.0");
    expect(await result(1, "--apply", planId)).toMatchObject({ reasonCode: "PLAN_CHANGED" });
    await put("Tools/pnpm-lock.yaml", secret);
    expect(await result(2, "--apply", planId)).toMatchObject({ reasonCode: "LOCKFILE_INVALID", error: expect.stringContaining("Tools") });
    await rm(path.join(cwd, "Tools/pnpm-lock.yaml"));
    await result(2, "--apply", planId);
    await result(2, "--plan");
  });

  it("detects changes during the write and cleans up only its own pending file", async () => {
    const { planId } = await result(0, "--plan");
    const real = review.readReviewFile;
    let reads = 0;
    vi.spyOn(review, "readReviewFile").mockImplementation(async (file, options) => {
      if (file.endsWith("pnpm-lock.yaml") && ++reads === 2) await tools("1.2.0");
      return real(file, options);
    });
    expect(await result(1, "--apply", planId)).toMatchObject({ reasonCode: "PLAN_CHANGED" });
    expect(await readdir(cwd)).not.toContain(out + ".miopa-pending");
  });

  it("requires review and refuses mixed input even through environment defaults and the library", async () => {
    expect((await run()).exitCode).toBe(2);
    await result(2, "--lockfile", "other", "--plan");
    await result(2, "--logs", "other", "--plan");
    await result(2, "--projects", list, "--plan");
    vi.stubEnv("MIOPA_LOCKFILE", "other");
    await result(2, "--plan");
    vi.stubEnv("MIOPA_LOGS", "log");
    await result(2, "--plan");
    const request = { cwd, projectsPath: path.join(cwd, list), outPath: path.join(cwd, out) };
    await expect(generateAllowlist(request)).rejects.toThrow(/separately/);
    await expect(generateAllowlist({ ...request, plan: true, logsPath: "log" })).rejects.toThrow(/separately/);
    expect(await read()).toBe(JSON.stringify(initial));
  });
});
