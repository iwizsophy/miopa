import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { runGenerateAllowlist } from "../src/allowlist-command";
import { resolveGenerateAllowlistCommandOptions, resolveStartCommandOptions } from "../src/config";
import { generateAllowlist } from "../src/generate-allowlist";
import { updatePolicy } from "../src/policy-store";

const one = "1.0.0", two = "2.0.0";
const hash = (s: string) => "sha512-" + createHash("sha512").update(s).digest("base64");
const pin = (value: string, integrity?: string) => ({ kind: "pin", value, integrity });
const allowed = { packages: { pkg: { generated: [pin(one, hash(one))] } } };
const config = "miopa.config.json";
const out = "miopa.allowlist.json";
const lockfile = "package-lock.json";
const single = ["--lockfile", lockfile];
const secret = "private-data-not-in-report";

describe("reviewed allowlist updates", () => {
  let cwd: string;
  const put = (f: string, data: unknown) => writeFile(path.join(cwd, f), typeof data === "string" ? data : JSON.stringify(data));
  const lock = (pkg: object = { version: two }, extra = {}) =>
    put(lockfile, { lockfileVersion: 3, packages: { "node_modules/pkg": pkg, ...extra } });
  const read = () => readFile(path.join(cwd, out), "utf8");
  const run = (...args: string[]) => runGenerateAllowlist(args, cwd);
  async function json(code: number, ...args: string[]) {
    const result = await run(...args, "--json");
    expect(result.exitCode, result.lines.join("\n")).toBe(code);
    expect(result.lines).toHaveLength(1);
    expect(result.lines[0]).not.toContain(secret);
    const parsed = JSON.parse(result.lines[0]);
    expect(parsed.exitCode).toBe(code);
    return parsed;
  }
  beforeEach(async () => {
    cwd = await mkdtemp(path.join(os.tmpdir(), "miopa allowlist-"));
    for (const key of Object.keys(process.env)) if (key.startsWith("MIOPA_")) vi.stubEnv(key, undefined);
    vi.stubEnv("MIOPA_POLICY_CACHE_DIR", path.join(cwd, "cache"));
    vi.spyOn(os, "homedir").mockReturnValue(cwd);
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error(secret)));
    await lock();
  });
  afterEach(async () => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    await rm(cwd, { recursive: true, force: true, maxRetries: 3 });
  });

  it("previews a first generation, produces a repeatable ID, and applies only the approved list", async () => {
    const options = resolveGenerateAllowlistCommandOptions([...single, "--plan"], cwd);
    expect((await generateAllowlist(options)).packages.pkg.generated).toEqual([pin(two)]);
    const plan = await json(0, ...single, "--plan");
    expect(plan).toMatchObject({
      applied: false, summary: { added: 1, updated: 0, removed: 0, kept: 0 },
      changes: [{ change: "ADD", name: "pkg", version: two, before: { effective: "BLOCK" }, after: { effective: "ALLOW" } }]
    });
    expect(plan.planId).toMatch(/^sha256:[a-f0-9]{64}$/);
    expect((await run("--plan", ...single)).lines.join("\n")).toContain("--apply " + plan.planId);
    expect(await readdir(cwd)).toEqual([lockfile]);
    expect(await json(0, ...single, "--apply", plan.planId)).toMatchObject({ applied: true, planId: plan.planId });
    expect(JSON.parse(await read()).packages.pkg.generated).toEqual([pin(two)]);
    expect(await json(1, ...single, "--apply", plan.planId)).toMatchObject({ reasonCode: "PLAN_CHANGED" });
    expect(fetch).not.toHaveBeenCalled();
  });

  it("separates removals from manual grants, lists retained pins, new digests and shared restrictions", async () => {
    const manual = [{ kind: "range", value: "1.x" }];
    const current = { owner: secret, packages: {
      pkg: { notes: secret, manual, generated: [pin(one, hash(one)), pin("1.1.0"), { ...pin(two), note: "keep" }] },
      gone: { generated: [pin(one)] }
    } };
    await put(out, current);
    await put("policy.json", { schemaVersion: 1, revision: 4, allowlist: { packages: { pkg: { generated: [], manual } } } });
    await lock({ version: two, integrity: hash(two), resolved: "https://user:" + secret + "@example.invalid/pkg.tgz" });
    const args = [...single, "--policy-file", "policy.json"];
    const plan = await json(0, ...args, "--plan");
    expect(plan).toMatchObject({ summary: { kept: 1, removed: 2, updated: 1 }, policyRevision: 4, policySource: "file" });
    expect(plan.changes).toMatchObject([
      { name: "gone", change: "REMOVE", shared: false, after: { local: false, effective: "BLOCK" } },
      { name: "pkg", version: one, change: "KEEP", manual: true, after: { integrity: hash(one) } },
      { name: "pkg", version: "1.1.0", change: "REMOVE", manual: true, shared: true, after: { local: true, effective: "ALLOW" } },
      { name: "pkg", version: two, change: "UPDATE", shared: false, after: { integrity: hash(two), local: true, effective: "BLOCK" } }
    ]);
    const output = (await run(...args, "--plan")).lines.join("\n");
    expect(output).toContain("REMOVE pkg@1.1.0 ALLOW -> ALLOW [manual] [shared match]");
    expect(output).toContain("[shared block]");
    expect(output).not.toContain(secret);
    expect(await read()).toBe(JSON.stringify(current));
    expect((await run(...args, "--apply", plan.planId)).lines.join("\n")).toContain("Applied plan");
    expect(JSON.parse(await read())).toMatchObject({ owner: secret, packages: {
      pkg: { notes: secret, manual, generated: [pin(one, hash(one)), { ...pin(two, hash(two)), note: "keep" }] }
    } });
    expect(fetch).not.toHaveBeenCalled();
  });

  it("uses the saved policy without renewing it, and never assumes a missing policy grants access", async () => {
    await put(config, { mode: "through", sharedPolicy: { repository: "test/policy" } });
    expect(await json(2, ...single, "--plan")).toMatchObject({ reasonCode: "POLICY_UNCONFIRMED" });
    expect(await readdir(cwd)).not.toContain("cache");
    vi.stubEnv("GH_TOKEN", secret);
    vi.mocked(fetch).mockResolvedValueOnce(Response.json({ schemaVersion: 1, revision: 1, allowlist: allowed }));
    await updatePolicy(await resolveStartCommandOptions([], cwd));
    expect(await json(0, ...single, "--plan")).toMatchObject({
      mode: "through", policySource: "cache", policyRevision: 1,
      changes: [{ shared: false, after: { local: true, effective: "BLOCK" } }]
    });
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it("distinguishes local, denied and time-dependent entries and respects server and config paths", async () => {
    await mkdir(path.join(cwd, "server"));
    await put("server/other.json", { packageSources: { lib: "local" }, security: {
      denylist: { pkg: "*" }, releaseAge: { minimumDays: 1 }
    } });
    await lock({ version: one }, { "node_modules/lib": { version: two }, "node_modules/other": { version: one } });
    const plan = await json(0, ...single, "--server-dir", "server", "--config", "other.json", "--plan");
    expect(plan.changes.map((row: any) => row.after.effective)).toEqual(["LOCAL", "REVIEW", "BLOCK"]);
    expect(fetch).not.toHaveBeenCalled();
  });

  it("combines log and lock input in both the preview and the existing one-step command", async () => {
    await put("records", ["", ...["archive", "local"].map(upstream => JSON.stringify({
      event: "tarball_allowed", upstream, package: upstream, version: one
    }))].join("\n"));
    const args = [...single, "--logs=records"];
    const plan = await json(0, ...args, "--plan");
    expect(plan.changes.map((row: any) => row.name)).toEqual(["archive", "pkg"]);
    expect((await run(...args)).exitCode).toBe(0);
    expect(Object.keys(JSON.parse(await read()).packages)).toEqual(["archive", "pkg"]);
  });

  it("refuses a changed lockfile, existing list, policy and competing write, even for an identical grant", async () => {
    await put(out, allowed);
    await lock({ version: one, integrity: hash(one) });
    const old = await read();
    const { planId } = await json(0, ...single, "--plan");
    const apply = () => json(1, ...single, "--apply", planId);
    await lock({ version: one, integrity: hash(one), note: "changed" });
    await apply();
    await lock({ version: one, integrity: hash(one) });
    await put(config, { mode: "record" });
    await apply();
    await put(config, {});
    await put(out, old + "\n");
    await apply();
    expect(await read()).toBe(old + "\n");
    await put(out, old);
    await put(out + ".miopa-pending", secret);
    expect(await json(2, ...single, "--apply", planId)).toMatchObject({ reasonCode: "PENDING_WRITE" });
    expect(await readFile(path.join(cwd, out + ".miopa-pending"), "utf8")).toBe(secret);
    expect(await read()).toBe(old);
  });

  it("never publishes a plan for a conflicting local or shared pin", async () => {
    await lock({ version: one, integrity: hash(secret) });
    await put(out, allowed);
    expect(await json(1, ...single, "--plan")).toMatchObject({ reasonCode: "PIN_CONFLICT" });
    expect(await read()).toBe(JSON.stringify(allowed));
    await put(out, { packages: {} });
    await put("policy.json", { schemaVersion: 1, revision: 2, allowlist: allowed });
    expect(await json(1, ...single, "--policy-file", "policy.json", "--plan")).toMatchObject({ reasonCode: "PIN_CONFLICT" });
    await put("policy.json", { schemaVersion: 1, revision: 3, expiresAt: "2020-01-01T00:00:00Z", allowlist: allowed });
    expect(await json(2, ...single, "--policy-file", "policy.json", "--plan")).toMatchObject({ reasonCode: "POLICY_UNCONFIRMED" });
  });

  it("checks shared integrity against manual-only pins even without a generated change for that version", async () => {
    const existing = { packages: { pkg: { manual: [pin(one, hash("changed"))], generated: [] } } };
    await put(out, existing);
    await put("policy.json", { schemaVersion: 1, revision: 1, allowlist: allowed });
    const previous = await json(0, ...single, "--plan");
    const args = [...single, "--policy-file", "policy.json"];
    for (const operation of [["--plan"], ["--apply", previous.planId]]) {
      expect(await json(1, ...args, ...operation)).toMatchObject({ reasonCode: "PIN_CONFLICT" });
    }
    expect(await read()).toBe(JSON.stringify(existing));
    await put(config, { mode: "through" });
    expect(await json(0, ...args, "--plan")).toMatchObject({ mode: "through", changes: [{ shared: false }] });
  });

  it("keeps output separate from the server config, auth files, audit log and all inputs", async () => {
    await put("server.json", { logFilePath: "audit" });
    await put("policy.json", { schemaVersion: 1, revision: 1, allowlist: allowed });
    for (const [destination, ...args] of [[config], [".npmrc"], [lockfile], ["policy.json", "--policy-file", "policy.json"],
      ["audit", "--config", "server.json"]]) {
      expect(await json(2, ...single, ...args, "--out", destination, "--plan")).toMatchObject({ reasonCode: "INPUT_CONFLICT" });
    }
    expect((await readdir(cwd)).sort()).toEqual([lockfile, "policy.json", "server.json"]);
  });

  it("distinguishes a shared pin from the local list and rejects a missing candidate", async () => {
    const flags = [...single, "--policy-file", "candidate.json", "--plan"];
    expect(await json(2, ...flags)).toMatchObject({ reasonCode: "POLICY_UNCONFIRMED" });
    await put("candidate.json", { schemaVersion: 1, revision: 5, allowlist: allowed });
    await lock({ version: one });
    const plan = await json(0, ...flags);
    expect(plan.changes).toMatchObject([{ shared: true, sharedIntegrity: hash(one), after: { effective: "ALLOW" } }]);
    expect((await run(...flags)).lines.join("\n")).toContain("shared integrity " + hash(one));
    const options = resolveGenerateAllowlistCommandOptions(flags, cwd);
    await expect(generateAllowlist({ ...options, apply: plan.planId })).rejects.toThrow(/apply a preview/);
    await expect(generateAllowlist({ ...options, plan: false })).rejects.toThrow(/Choose/);
    expect(await readdir(cwd)).not.toContain(out);
  });

  it("displays the disappearing digest and refuses to review ambiguous local names", async () => {
    await put(out, allowed);
    const plan = await run(...single, "--plan");
    expect(plan.lines.join("\n")).toContain("REMOVE pkg@1.0.0 ALLOW -> BLOCK integrity " + hash(one) + " -> none");
    const mixed = { packages: { Pkg: { generated: [pin(two)] } } };
    await put(out, mixed);
    expect(await json(2, ...single, "--plan")).toMatchObject({ reasonCode: "ALLOWLIST_INVALID" });
    expect(await read()).toBe(JSON.stringify(mixed));
  });

  it("rejects accidental writes, duplicate options, malformed input and raw parser errors", async () => {
    for (const flags of [[], ["--plan=false"], ["--plan", "--plan"], ["--apply"], ["--apply", secret],
      ["--plan", "--apply", "sha256:" + "0".repeat(64)], ["--plan", "--json"]]) {
      expect(await json(2, ...single, ...flags)).toMatchObject({ reasonCode: "INVALID_OPTIONS" });
    }
    await json(2, "--logs", "missing", "--plan");
    await put("records", secret + "{");
    expect((await run("--logs", "records", "--plan")).lines.join("\n")).not.toContain(secret);
    await put(lockfile, secret);
    await json(2, ...single, "--plan");
    expect(await readdir(cwd)).not.toContain(out);
  });
});
