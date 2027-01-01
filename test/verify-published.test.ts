import { execFileSync } from "node:child_process";
import { hash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { parse } from "yaml";
import { checkConsumers, checkProvenance, githubRelease, retryAvailability } from "../scripts/verify-published.mjs";

const version = "0.18.0";
const run = "123";
const commit = "a".repeat(40);
const archive = "archive";
const expected = { version, run, commit, sha512: hash("sha512", archive) };
const registry = "https://registry.npmjs.org";
const origin = "https://github.com/iwizsophy/miopa";
const provenance = "https://slsa.dev/provenance/v1";
const path = ".github/workflows/publish.yml";
const dist = {
  integrity: "sha512-" + hash("sha512", archive, "base64"),
  tarball: registry + "/miopa/-/miopa-0.18.0.tgz", signatures: [{}],
  attestations: { url: registry + "/-/npm/v1/attestations/miopa@0.18.0", provenance: { predicateType: provenance } }
};
const packument = (latest = version, data: unknown = dist) =>
  Response.json({ "dist-tags": { latest }, versions: { [version]: { dist: data } } });

vi.mock("node:child_process", () => ({ execFileSync: vi.fn() }));
afterEach(() => {
  vi.mocked(execFileSync).mockReset();
  vi.unstubAllEnvs();
});

function signatureReport() {
  const workflow = { repository: origin, path, ref: "refs/heads/main" };
  const digest = { gitCommit: commit };
  const metadata = { invocationId: origin + "/actions/runs/123/attempts/1" };
  const subject = { name: "pkg:npm/miopa@0.18.0", digest: { sha512: expected.sha512 } };
  const statement = { predicateType: provenance, subject: [subject], predicate: {
    buildDefinition: { externalParameters: { workflow },
      resolvedDependencies: [{ uri: "git+" + origin + "@refs/heads/main", digest }] },
    runDetails: { metadata }
  } };
  function report(count = 1) {
    const payload = Buffer.from(JSON.stringify(statement)).toString("base64");
    const bundle = { predicateType: provenance, bundle: { dsseEnvelope: { payload } } };
    return { invalid: [], missing: [], verified: [{ name: "miopa", version, attestationBundles: Array(count).fill(bundle) }] };
  }
  return { workflow, digest, subject, metadata, report };
}

// Stub only the child processes. The verifier must still create and remove
// real independent workspaces, read both manifests and validate the audit.
function consumer(options: { integrity?: string; latest?: string; audit?: object; cli?: string; fail?: string } = {}) {
  const dirs: string[] = [];
  const stages: string[] = [];
  const npm = "isolated-npm-cli.js";
  vi.stubEnv("npm_execpath", npm);
  vi.mocked(execFileSync).mockImplementation((file, args, { cwd }) => {
    if (args[0] !== npm) {
      expect(dirs.at(-1)).toBe(cwd);
      expect([file, ...args].join(" ")).toMatch(/\.bin[\\/]miopa(?:\.cmd)? --version$/);
      stages.push("cli");
      return options.cli ?? version;
    }
    expect(file).toBe(process.execPath);
    expect(args).toEqual(expect.arrayContaining(["--registry=" + registry + "/", "--ignore-scripts",
      "--cache=" + join(cwd, "cache"), "--userconfig=" + join(cwd, "empty.npmrc")]));
    if (args[1] === "audit") {
      expect(args.slice(2, 5)).toEqual(["signatures", "--json", "--include-attestations"]);
      expect(dirs.at(-1)).toBe(cwd);
      stages.push("audit");
      return JSON.stringify(options.audit ?? signatureReport().report());
    }
    expect(args[1]).toBe("install");
    const selector = args[2];
    stages.push(selector);
    expect(dirs).not.toContain(cwd);
    dirs.push(cwd);
    expect(existsSync(join(cwd, "cache"))).toBe(false);
    expect(existsSync(join(cwd, "package-lock.json"))).toBe(false);
    if (options.fail && dirs.length === 1) {
      throw Object.assign(new Error("private npm output"), { stderr: "npm error code " + options.fail + "\r\n" });
    }
    const selected = selector === "miopa" ? options.latest ?? version : version;
    const installed = { name: "miopa", version: selected };
    const lock = { version: selected, integrity: options.integrity ?? dist.integrity,
      resolved: registry + "/miopa/-/miopa-" + selected + ".tgz" };
    mkdirSync(join(cwd, "node_modules/miopa"), { recursive: true });
    writeFileSync(join(cwd, "node_modules/miopa/package.json"), JSON.stringify(installed));
    writeFileSync(join(cwd, "package-lock.json"), JSON.stringify({ packages: { "node_modules/miopa": lock } }));
    return "";
  });
  const check = () => checkConsumers(expected, !!options.latest, async () => packument(options.latest));
  const cleaned = () => expect(dirs.filter(dir => existsSync(dir))).toEqual([]);
  return { check, stages, cleaned };
}

describe("npm post-publish verification", () => {
  it("runs only after a successful update with no deployment permissions or path to publish", () => {
    const load = (file: string) => parse(readFileSync(".github/workflows/" + file + ".yml", "utf8"));
    const job = load("publish").jobs["verify-published"];
    expect(job.needs).toEqual(["ci", "publish"]);
    expect(job.if).toBe("inputs.operation == 'publish' && needs.publish.result == 'success'");
    expect(job.uses).toBe("./.github/workflows/verify-published.yml");
    expect(job.with.archive_sha256).toContain("needs.ci.outputs.archive-sha256");
    expect(job.with.publish_run).toContain("github.run_id");
    const wf = load("verify-published");
    expect(wf.permissions).toEqual({ actions: "read", contents: "read" });
    expect(job.permissions).toEqual(wf.permissions);
    expect(Object.keys(wf.on.workflow_dispatch.inputs)).toEqual(["version", "publish_run"]);
    expect(wf.jobs.consumers.strategy.matrix.os).toEqual(["ubuntu-latest", "windows-latest"]);
    const install = wf.jobs.consumers.steps.at(-2);
    expect(install.run).toMatch(/^npm install --prefix \.ci-npm --ignore-scripts .* npm@12\.2\.3$/);
    expect(install.env).toBeUndefined();
    expect(wf.jobs.consumers.steps.at(-1).run).toBe("node .ci-npm/node_modules/npm/bin/npm-cli.js run verify:published");
    expect(JSON.stringify(wf)).not.toMatch(/id-token|secrets|environment|npm publish|:write/);
  });

  it("binds the release to the tag, approved hash, commit and workflow without leaking the API token", async () => {
    const source = { path, head_repository: { full_name: "iwizsophy/miopa" }, head_branch: "main",
      head_sha: commit, event: "workflow_dispatch" };
    const expectedHash = hash("sha256", archive);
    const asset = { name: "miopa-0.18.0.tgz", state: "uploaded", size: Buffer.byteLength(archive), digest: "sha256:" + expectedHash };
    const release = { draft: false, prerelease: false, tag_name: "v0.18.0", assets: [asset] };
    const request = vi.fn(async (url, opts) => {
      if (url.startsWith(origin)) {
        expect(opts.headers).toBeUndefined();
        return new Response(archive);
      }
      expect(opts.headers.Authorization).toBe("Bearer test");
      if (url.endsWith("/actions/runs/123")) return Response.json(source);
      if (url.endsWith("/commits/refs/tags/v0.18.0")) return Response.json({ sha: commit });
      if (url.endsWith("/releases/tags/v0.18.0")) return Response.json(release);
      throw Error("unexpected endpoint");
    });
    const verify = (overrides = {}) => githubRelease({ version, run, expectedHash, token: "test", ...overrides }, request);
    await expect(verify()).resolves.toEqual(expected);
    for (const invalid of [{ version: "../head" }, { run: "1/2" }, { expectedHash: "wrong" }]) {
      await expect(verify(invalid)).rejects.toThrow();
    }
    for (const change of [{ draft: true }, { prerelease: true }, { assets: [asset, asset] }, { assets: [] },
      { assets: [{ ...asset, digest: "wrong" }] }, { assets: [{ ...asset, size: 1 }] }]) {
      const snapshot = { ...release };
      Object.assign(release, change);
      await expect(verify()).rejects.toThrow();
      Object.assign(release, snapshot);
    }
    source.head_sha = "b".repeat(40);
    await expect(verify()).rejects.toThrow("tag moved");
  });

  it("requires the signed subject, source, workflow, SHA and original attempt", () => {
    const { workflow, digest, subject, metadata, report } = signatureReport();
    const verify = (count = 1) => checkProvenance(report(count), expected);
    verify();
    expect(() => verify(0)).toThrow();
    expect(() => verify(2)).toThrow();
    expect(() => checkProvenance({}, expected)).toThrow();
    for (const [obj, key] of [[workflow, "repository"], [workflow, "path"], [workflow, "ref"], [digest, "gitCommit"],
      [subject.digest, "sha512"], [metadata, "invocationId"]] as const) {
      const original = Reflect.get(obj, key);
      Reflect.set(obj, key, "changed");
      expect(() => verify()).toThrow();
      Reflect.set(obj, key, original);
    }
  });

  it("uses fresh workspaces and starts each CLI only after a successful audit", async () => {
    const { check, stages, cleaned } = consumer();
    await expect(check()).resolves.toContain("(verified)");
    expect(stages).toEqual(["miopa@0.18.0", "audit", "cli", "miopa", "audit", "cli"]);
    cleaned();
  });

  it("does not start a newer CLI when rechecking an old publication", async () => {
    const { check, stages, cleaned } = consumer({ latest: "0.19.0" });
    await expect(check()).resolves.toContain("reported separately");
    expect(stages).toEqual(["miopa@0.18.0", "audit", "cli", "miopa"]);
    cleaned();
  });

  it.each([
    [{ integrity: "altered" }, ["miopa@0.18.0"], "Installed archive"],
    [{ audit: { ...signatureReport().report(), missing: [{}] } }, ["miopa@0.18.0", "audit"], "signature"],
    [{ audit: { ...signatureReport().report(), invalid: [{}] } }, ["miopa@0.18.0", "audit"], "signature"],
    [{ audit: signatureReport().report(0) }, ["miopa@0.18.0", "audit"], "provenance"],
    [{ fail: "EINTEGRITY" }, ["miopa@0.18.0"], "EINTEGRITY"],
    [{ cli: "0.17.0" }, ["miopa@0.18.0", "audit", "cli"], "CLI version"]
  ] as const)("stops and cleans up on a %s failure", async (options, expectedStages, message) => {
    const { check, stages, cleaned } = consumer(options);
    const wait = vi.fn();
    await expect(retryAvailability(check, wait, 2)).rejects.toThrow(message);
    expect(wait).not.toHaveBeenCalled();
    expect(stages).toEqual(expectedStages);
    cleaned();
  });

  it("retries an npm propagation error in a new directory", async () => {
    const { check, stages, cleaned } = consumer({ fail: "ETARGET" });
    const wait = vi.fn();
    await expect(retryAvailability(check, wait, 2)).resolves.toContain("(verified)");
    expect(wait).toHaveBeenCalledExactlyOnceWith(15000);
    expect(stages.slice(0, 2)).toEqual(["miopa@0.18.0", "miopa@0.18.0"]);
    cleaned();
  });

  it("retries unavailable metadata and a lagging tag, then installs both selectors", async () => {
    const request = vi.fn().mockResolvedValueOnce(new Response("", { status: 404 }))
      .mockResolvedValueOnce(packument("0.17.0")).mockResolvedValueOnce(packument());
    const install = vi.fn(() => version);
    const wait = vi.fn();
    await retryAvailability(() => checkConsumers(expected, false, request, install), wait, 3);
    expect(wait).toHaveBeenCalledTimes(2);
    expect(install.mock.calls.map(args => args[0])).toEqual(["miopa@0.18.0", "miopa"]);
    const unavailable = vi.fn(async () => new Response("", { status: 503 }));
    await expect(retryAvailability(() => checkConsumers(expected, false, unavailable, install), wait, 2)).rejects.toThrow("503");
    expect(unavailable).toHaveBeenCalledTimes(2);
  });

  it("waits for signature metadata but does not retry authorization failures", async () => {
    const request = vi.fn().mockResolvedValueOnce(packument(version, { ...dist, signatures: [] }))
      .mockResolvedValueOnce(packument(version, { ...dist, attestations: undefined }))
      .mockResolvedValueOnce(new Response("", { status: 403 }));
    const wait = vi.fn();
    const install = vi.fn();
    await expect(retryAvailability(() => checkConsumers(expected, false, request, install), wait, 4)).rejects.toThrow("403");
    expect(wait).toHaveBeenCalledTimes(2);
    expect(install).not.toHaveBeenCalled();
  });

  it("separates newer latest on manual checks only and fails closed on tampering", async () => {
    const next = async () => packument("0.19.0");
    const consume = vi.fn((name: string) => name === "miopa" ? "0.19.0" : version);
    await expect(checkConsumers(expected, true, next, consume)).resolves.toContain("reported separately");
    await expect(checkConsumers(expected, false, next, consume)).rejects.toThrow("latest");
    await expect(checkConsumers(expected, true, async () => packument("0.9.0"), consume)).rejects.toThrow("latest");
    const wait = vi.fn();
    for (const change of [{ integrity: "wrong" }, { tarball: "other" }, { attestations: { url: "other" } }]) {
      const request = async () => packument(version, { ...dist, ...change });
      await expect(retryAvailability(() => checkConsumers(expected, false, request, consume), wait)).rejects.toThrow();
    }
    const lagging = async () => packument("0.17.0", { ...dist, attestations: { url: "other" } });
    await expect(retryAvailability(() => checkConsumers(expected, false, lagging, consume), wait, 2)).rejects.toThrow();
    await expect(retryAvailability(() => checkConsumers(expected, false, async () => packument(),
      () => { throw new Error("bad signature"); }), wait)).rejects.toThrow("bad signature");
    expect(wait).not.toHaveBeenCalled();
  });
});
