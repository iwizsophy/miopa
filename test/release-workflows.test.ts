import { execFileSync, spawnSync } from "node:child_process";
import { hash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import { compileConsumer } from "../scripts/compile-consumer.mjs";

const workflow = (name: string) => parse(readFileSync(".github/workflows/" + name + ".yml", "utf8"));
const ci = workflow("ci");
const release = workflow("publish");
const publish = release.jobs.publish;
const github = release.jobs.release;
type Step = { id?: string; uses?: string; run?: string; if?: string };
const steps: Step[] = publish.steps;

// Exercise the actual read-only checks. Never run the steps that call npm.
function check(id: "approval" | "registry", status: number, body: unknown, env: Record<string, string> = {}) {
  const inline = steps.find(step => step.id === id)?.run?.match(/<<'NODE'\n([\s\S]+)\nNODE\s*$/);
  if (!inline) throw new Error("Missing inline check: " + id);
  const url = id === "approval"
    ? "https://api.github.com/repos/iwizsophy/miopa/actions/runs/123/approvals"
    : "https://registry.npmjs.org/miopa";
  const stub = [
    "globalThis.fetch = async (url) => {",
    "  if (url !== " + JSON.stringify(url) + ") throw new Error('Unexpected endpoint');",
    "  return Response.json(" + JSON.stringify(body) + ", {status: " + status + "});",
    "};"
  ].join("\n");
  const result = spawnSync(process.execPath, ["--input-type=module", "-e", stub + "\n" + inline[1]], {
    env: { GITHUB_REPOSITORY: "iwizsophy/miopa", GITHUB_RUN_ID: "123", GITHUB_RUN_ATTEMPT: "1",
      OPERATION: "publish", VERSION: "1.0.0", ...env },
    encoding: "utf8"
  });
  if (result.error) throw result.error;
  return result.status;
}

describe("release boundaries", () => {
  it("allows manual requests only and keeps CI read-only", () => {
    expect(Object.keys(release.on)).toEqual(["workflow_dispatch"]);
    expect(release.on.workflow_dispatch.inputs.operation.default).toBe("verify");
    expect(release.permissions).toEqual({ contents: "read" });
    expect(ci.permissions).toEqual({ contents: "read" });
    expect(release.jobs.ci.uses).toBe("./.github/workflows/ci.yml");
    expect(ci.jobs.package.needs).toBe("test");
    expect(github.needs).toEqual(["ci", "request"]);
    expect(github.permissions).toEqual({ contents: "write" });
    expect(github.if).toContain("github.ref == 'refs/heads/develop' && inputs.operation == 'development'");
    expect(github.if).toContain("github.ref == 'refs/heads/main'");
    expect(github.if).not.toContain("'verify'");
    expect(publish.needs).toEqual(["ci", "request", "release"]);
    expect(publish.if).toContain("needs.release.outputs.release-id != ''");
    expect(publish.environment).toBe("npm");
    expect(publish.if).toContain("github.ref == 'refs/heads/main'");
    expect(publish.if).toContain("github.repository == 'iwizsophy/miopa'");
    expect(publish.if).not.toContain("'verify'");
    expect(publish.permissions["id-token"]).toBe("write");
    expect(publish.permissions.packages).toBeUndefined();
    expect(publish.permissions.contents).toBe("read");
    expect(publish.if).not.toContain("'development'");
  });

  it("requires a clean consumer and dependency audit of the packed bytes before the artifact can ship", () => {
    const job = ci.jobs.package;
    const pack = job.steps.findIndex((s: Step) => s.id === "pack");
    const verify = job.steps.findIndex((s: Step) => s.id === "verify-package");
    const upload = job.steps.findIndex((s: Step) => s.id === "upload");
    expect(pack).toBeGreaterThanOrEqual(0);
    expect(verify).toBeGreaterThan(pack);
    expect(upload).toBeGreaterThan(verify);
    expect(job.steps[verify].run).toBe("npm run verify:package -- release/*.tgz");
    expect(job.steps[verify].if).toBeUndefined();
    expect(job.steps[verify]["continue-on-error"]).toBeUndefined();
    expect(job["continue-on-error"]).toBeUndefined();
    expect(job.steps[upload].if).toBeUndefined();
    expect(release.jobs.ci.if).toBeUndefined();
    expect(release.jobs.ci["continue-on-error"]).toBeUndefined();
    expect(github.if).not.toMatch(/\b(?:always|failure|cancelled)\s*\(/i);
    expect(JSON.parse(readFileSync("package.json", "utf8")).scripts["verify:package"])
      .toBe("node scripts/verify-package.mjs");
  });

  it("rejects a consumer that only type checks with a parent directory's declarations", () => {
    const root = mkdtempSync(join(tmpdir(), "miopa types-"));
    try {
      const dir = join(root, "consumer");
      const ambient = join(root, "node_modules", "@types", "fixture-parent");
      mkdirSync(ambient, { recursive: true });
      const dependency = join(dir, "node_modules", "fixture-parent");
      mkdirSync(dependency, { recursive: true });
      writeFileSync(join(ambient, "package.json"), JSON.stringify({ name: "@types/fixture-parent", types: "index.d.ts" }));
      writeFileSync(join(dependency, "package.json"), JSON.stringify({ name: "fixture-parent", main: "index.js" }));
      writeFileSync(join(ambient, "index.d.ts"), "export function example(): string;");
      writeFileSync(join(dependency, "index.js"), "exports.example = () => 'ok';");
      for (const file of ["example.cts", "example.mts"]) {
        writeFileSync(join(dir, file), 'import { example } from "fixture-parent"; const value: string = example();');
      }
      // Reproduce Windows runners' short temp paths when the volume supports them.
      const workdir = process.platform === "win32"
        ? execFileSync("cmd.exe", ["/d", "/u", "/c", "for %I in (.) do @echo %~fsI"],
          { cwd: dir, encoding: "utf16le", windowsHide: true }).trim()
        : dir;
      expect(() => compileConsumer(workdir)).toThrow(/outside its installation.*fixture-parent/);
      writeFileSync(join(dependency, "index.d.ts"), "export function example(): string;");
      compileConsumer(workdir);
      expect(readFileSync(join(dir, "example.mjs"), "utf8")).toContain("fixture-parent");
      expect(readFileSync(join(dir, "example.cjs"), "utf8")).toContain("fixture-parent");
    } finally {
      rmSync(root, { recursive: true, force: true, maxRetries: 4 });
    }
  }, 60_000);

  it("uploads the checked CI artifact to GitHub without access to npm credentials", () => {
    const get = github.steps.findIndex((s: Step) => s.uses?.startsWith("actions/download-artifact@"));
    const check = github.steps.findIndex((s: Step) => s.id === "hashes");
    const upload = github.steps.findIndex((s: Step) => s.id === "github");
    expect(get).toBeGreaterThanOrEqual(0);
    expect(github.steps[get].with["artifact-ids"]).toBe("${{ needs.ci.outputs.artifact-id }}");
    expect(github.steps[get].with["digest-mismatch"]).toBe("error");
    expect(check).toBeGreaterThan(get);
    expect(upload).toBeGreaterThan(check);
    expect(github.steps[upload].run).toBe("node scripts/github-release.mjs");
    expect(github.steps[check]).toEqual(steps.find(s => s.id === "hashes"));
    expect(JSON.stringify(github)).not.toMatch(/npm (stage )?publish|secrets\./);
    expect(JSON.stringify([release, ci])).not.toMatch(/npm\.pkg\.github\.com|"packages":"write"/);
    const registry = parse(readFileSync(".github/verdaccio.yaml", "utf8"));
    expect(Object.keys(registry.packages)).toEqual(["miopa", "**"]);
    expect(registry.packages.miopa).toEqual({ access: "$all", publish: "$authenticated" });
    expect(registry.packages["**"].publish).toBeUndefined();
  });

  it.runIf(process.platform === "linux")("checks the exact branch, run, repository and version in Bash", () => {
    const run = release.jobs.request.steps.find((step: Step) => step.id === "source").run;
    function request(operation: string, branch: string, overrides: Record<string, string> = {}) {
      const result = spawnSync("bash", ["-eo", "pipefail", "-c", run], {
        env: {
          GITHUB_REPOSITORY: "iwizsophy/miopa", GITHUB_RUN_ATTEMPT: "1", VISIBILITY: "public",
          GITHUB_REF: "refs/heads/" + branch, OPERATION: operation, VERSION: "1.2.3", BUILT: "1.2.3", ...overrides
        }
      });
      if (result.error) throw result.error;
      return result.status;
    }
    expect(request("verify", "feature/one", { VISIBILITY: "private" })).toBe(0);
    expect(request("invalid", "main")).toBe(1);
    for (const operation of ["development", "bootstrap", "publish"]) {
      const branch = operation === "development" ? "develop" : "main";
      expect(request(operation, branch)).toBe(0);
      expect(request(operation, branch === "main" ? "develop" : "main")).toBe(1);
      expect(request(operation, branch, { GITHUB_REPOSITORY: "iwizsophy/other-project" })).toBe(1);
      expect(request(operation, branch, { GITHUB_REPOSITORY: "example/miopa" })).toBe(1);
      expect(request(operation, branch, { GITHUB_RUN_ATTEMPT: "2" })).toBe(1);
      expect(request(operation, branch, { VISIBILITY: "private" })).toBe(1);
      expect(request(operation, branch, { GITHUB_REF: "refs/tags/" + branch })).toBe(1);
      expect(request(operation, branch, { VERSION: "1.2.4" })).toBe(1);
      expect(request(operation, branch, { VERSION: "1.2.3-rc.1", BUILT: "1.2.3-rc.1" })).toBe(1);
    }
  });

  it("downloads the stable assets after approval without checking out or rebuilding", () => {
    const approval = steps.findIndex(s => s.id === "approval");
    const download = steps.findIndex(s => s.id === "download");
    expect(approval).toBeGreaterThanOrEqual(0);
    expect(download).toBeGreaterThan(approval);
    expect(publish.steps[download].env.RELEASE_ID).toBe("${{ needs.release.outputs.release-id }}");
    expect(steps[download].run).toContain(".draft == false and .prerelease == false");
    expect(steps[download].run).toContain('gh release download "$tag"');
    expect(steps.some(s => s.uses?.startsWith("actions/checkout@"))).toBe(false);
    const digest = steps.findIndex(s => s.run?.includes("sha256sum --check --strict"));
    expect(digest).toBeGreaterThan(download);
    const writes = steps.filter(s => /npm (stage )?publish /.test(s.run ?? ""));
    expect(writes.map(s => s.if)).toEqual(["inputs.operation == 'bootstrap'", "inputs.operation == 'publish'"]);
    for (const step of writes) {
      expect(steps.indexOf(step)).toBeGreaterThan(digest);
      expect(step.run).toContain('"./release/miopa-$VERSION.tgz" --ignore-scripts');
    }
  });

  it.runIf(process.platform === "linux")("stops on a moved tag, missing or replaced release, or modified download", () => {
    const dir = mkdtempSync(join(tmpdir(), "miopa-download-"));
    const download = steps.find(s => s.id === "download")!.run;
    const hashes = steps.find(s => s.id === "hashes")!.run;
    const gh = [
      "gh() {",
      '  case "$1 $2" in',
      '    "api repos/iwizsophy/miopa/commits/refs/tags/v1.2.3") echo "$COMMIT" ;;',
      '    "api repos/iwizsophy/miopa/releases/tags/v1.2.3") echo "$STABLE" ;;',
      '    "release download") [[ "$3" == v1.2.3 ]] && echo downloaded ;;',
      "    *) exit 9 ;;",
      "  esac",
      "}"
    ].join("\n");
    const run = (code: string, overrides = {}) => spawnSync("bash", ["-eo", "pipefail", "-c", code], {
      cwd: dir, encoding: "utf8", env: {
        VERSION: "1.2.3", GITHUB_REPOSITORY: "iwizsophy/miopa", RELEASE_ID: "123", GITHUB_SHA: "commit",
        COMMIT: "commit", STABLE: "v1.2.3 123", ARCHIVE_HASH: hash("sha256", "archive"),
        METADATA_HASH: hash("sha256", "metadata"), ...overrides
      }
    });
    try {
      const script = gh + "\n" + download;
      expect(run(script)).toMatchObject({ status: 0, stdout: "downloaded\n" });
      for (const failure of [{ COMMIT: "new" }, { STABLE: "" }, { STABLE: "v1.2.3 124" }, { STABLE: "v2.0.0 123" }]) {
        expect(run(script, failure)).toMatchObject({ status: 1, stdout: "" });
      }
      const archive = join(dir, "miopa-1.2.3.tgz");
      writeFileSync(archive, "archive");
      writeFileSync(archive + ".metadata.json", "metadata");
      expect(run(hashes!).status).toBe(0);
      expect(run(hashes!, { ARCHIVE_HASH: "" }).status).toBe(1);
      writeFileSync(archive, "changed");
      expect(run(hashes!).status).toBe(1);
      writeFileSync(archive, "archive");
      writeFileSync(archive + ".metadata.json", "changed");
      expect(run(hashes!).status).toBe(1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("rejects missing, unrelated, rejected, stale and unverifiable approvals", () => {
    const decision = (name: string, state: string) => [{ state, environments: [{ name }] }];
    const approval = decision("npm", "approved");
    expect(check("approval", 200, approval)).toBe(0);
    expect(check("approval", 200, [])).toBe(1);
    expect(check("approval", 200, decision("other", "approved"))).toBe(1);
    expect(check("approval", 200, decision("npm", "rejected"))).toBe(1);
    expect(check("approval", 200, approval, { GITHUB_RUN_ATTEMPT: "2" })).toBe(1);
    expect(check("approval", 403, approval)).toBe(1);
  });

  it("keeps first publication separate and rejects duplicate versions or registry failures", () => {
    const existing = { name: "miopa", versions: { "0.9.0": {} } };
    const first = { OPERATION: "bootstrap" };
    expect(check("registry", 200, existing)).toBe(0);
    expect(check("registry", 200, existing, { VERSION: "0.9.0" })).toBe(1);
    expect(check("registry", 404, { error: "Not found" })).toBe(1);
    expect(check("registry", 404, { error: "Not found" }, first)).toBe(0);
    expect(check("registry", 200, existing, first)).toBe(1);
    expect(check("registry", 503, { error: "Not found" }, first)).toBe(1);
  });
});
