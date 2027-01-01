import { execFile } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import { gunzipSync } from "node:zlib";
import { afterEach, describe, expect, it, vi } from "vitest";
import { auditDependencies } from "../scripts/audit-dependencies.mjs";

const clean = () => ({
  auditReportVersion: 2,
  vulnerabilities: {} as Record<string, { severity: string }>,
  metadata: {
    dependencies: { prod: 60, total: 171 },
    vulnerabilities: { info: 0, low: 0, moderate: 0, high: 0, critical: 0, total: 0 }
  }
});
function finding(severity: "info" | "low" | "moderate" | "high" | "critical") {
  const report = clean();
  report.vulnerabilities.example = { severity };
  report.metadata.vulnerabilities[severity]++;
  report.metadata.vulnerabilities.total++;
  return report;
}
const response = (report: unknown, status = 0) => ({ status, stdout: JSON.stringify(report) });

describe("release dependency audit", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  it("checks the source twice and the installed lock once, without scripts, fixes or project registries", () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const run = vi.fn().mockReturnValueOnce(response(finding("moderate")))
      .mockReturnValueOnce(response(finding("low"))).mockReturnValueOnce(response(finding("info")));
    // An inherited offline setting otherwise turns a skipped audit into a clean report.
    vi.stubEnv("npm_config_offline", "true");
    auditDependencies("consumer", run);
    expect(run).toHaveBeenCalledTimes(3);
    expect(run.mock.calls.map(([, , options]) => options.cwd)).toEqual([process.cwd(), process.cwd(), "consumer"]);
    for (const [index, [node, args, options]] of run.mock.calls.entries()) {
      expect(node).toBe(process.execPath);
      expect(args.slice(1)).toEqual(["audit", "--offline=false", "--package-lock-only", index === 1 ? "--include=dev" : "--omit=dev",
        "--include=optional", "--include=peer", "--audit-level=high", "--json", "--ignore-scripts",
        "--registry=https://registry.npmjs.org/"]);
      expect(options.timeout).toBeGreaterThan(0);
    }
    expect(log.mock.calls.flat().join("\n")).toContain("moderate=1");
  });

  it("sends the expected packages in each real npm audit even when offline is inherited", async () => {
    const root = await mkdtemp(join(tmpdir(), "miopa-audit-"));
    const consumer = join(root, "consumer");
    const received: string[][] = [];
    const server = createServer((request, reply) => {
      const chunks: Buffer[] = [];
      request.on("data", chunk => chunks.push(chunk));
      request.on("end", () => {
        const bytes = Buffer.concat(chunks);
        const body = request.headers["content-encoding"] === "gzip" ? gunzipSync(bytes) : bytes;
        received.push(Object.keys(JSON.parse(body.toString())).sort());
        reply.setHeader("content-type", "application/json");
        reply.end("{}");
      });
    });
    try {
      await mkdir(consumer);
      for (const dir of [root, consumer]) {
        const runtime = dir === root ? "fixture-runtime" : "fixture-installed";
        const manifest = { name: "fixture", version: "1.0.0", dependencies: { [runtime]: "1.0.0" },
          devDependencies: { "fixture-dev": "1.0.0" } };
        await writeFile(join(dir, "package.json"), JSON.stringify(manifest));
        await writeFile(join(dir, "package-lock.json"), JSON.stringify({ lockfileVersion: 3, packages: {
          "": manifest, ["node_modules/" + runtime]: { version: "1.0.0" },
          "node_modules/fixture-dev": { version: "1.0.0", dev: true }
        } }));
      }
      server.listen(0, "127.0.0.1");
      await once(server, "listening");
      const address = server.address();
      if (!address || typeof address === "string") throw new Error("Missing test port.");
      const registry = "--registry=http://127.0.0.1:" + address.port + "/";
      const cli = process.platform === "win32" ? process.execPath : "npm";
      const prefix = process.platform === "win32" ?
        [process.env.npm_execpath || join(dirname(process.execPath), "node_modules/npm/bin/npm-cli.js")] : [];
      const calls: { cwd: string; args: string[] }[] = [];
      vi.spyOn(console, "log").mockImplementation(() => {});
      // Replay the exact scopes asynchronously so this process can serve npm.
      auditDependencies(consumer, (_node: string, args: string[], options: { cwd: string }) => {
        calls.push({ cwd: options.cwd === process.cwd() ? root : options.cwd, args: args.slice(1) });
        return response(clean());
      });
      for (const { cwd, args } of calls) {
        const result = await promisify(execFile)(cli, [...prefix, ...args.filter(arg => !arg.startsWith("--registry=")), registry], {
          cwd, windowsHide: true, timeout: 15_000,
          env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, HOME: root, USERPROFILE: root,
            npm_config_userconfig: join(root, "user.npmrc"), npm_config_globalconfig: join(root, "global.npmrc"),
            npm_config_cache: join(root, "cache"), npm_config_fetch_retries: "0",
            npm_config_offline: "true", npm_config_update_notifier: "false" }
        });
        expect(JSON.parse(result.stdout).metadata.vulnerabilities.total).toBe(0);
      }
      expect(received).toEqual([["fixture-runtime"], ["fixture-dev", "fixture-runtime"], ["fixture-installed"]]);
    } finally {
      server.close();
      await rm(root, { recursive: true, force: true, maxRetries: 4 });
    }
  }, 60_000);

  it.each([0, 1, 2])("stops for a high or critical finding in scope %i and reports all scopes", index => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const queue = [response(clean()), response(clean()), response(clean())];
    queue[index] = response(finding(index === 1 ? "critical" : "high"), index === 2 ? 0 : 1);
    expect(() => auditDependencies("consumer", () => queue.shift())).toThrow("AUDIT_BLOCKED");
    expect(queue).toHaveLength(0);
    expect(log.mock.calls[index][0]).toContain("AUDIT_BLOCKED");
  });

  it.each([
    ["timeout", { status: null, error: new Error("sensitive") }, "AUDIT_UNAVAILABLE"],
    ["interruption", { status: null, signal: "SIGTERM" }, "AUDIT_UNAVAILABLE"],
    ["npm failure", response({ error: { message: "sensitive" } }, 1), "AUDIT_UNAVAILABLE"],
    ["service failure", response({ message: "sensitive" }, 1), "AUDIT_UNAVAILABLE"],
    ["inconsistent exit", response(clean(), 1), "AUDIT_UNAVAILABLE"],
    ["no output on invocation failure", { status: 1, stdout: "", stderr: "sensitive" }, "AUDIT_UNAVAILABLE"],
    ["empty success", { status: 0, stdout: "" }, "AUDIT_INVALID"],
    ["invalid JSON", { status: 0, stdout: "sensitive" }, "AUDIT_INVALID"],
    ["empty tree", response({ ...clean(), metadata: { ...clean().metadata, dependencies: { prod: 1, total: 0 } } }), "AUDIT_INVALID"],
    ["more findings than packages", response({ ...finding("low"),
      metadata: { dependencies: { prod: 1, total: 1 }, vulnerabilities: { ...clean().metadata.vulnerabilities, low: 2, total: 2 } },
      vulnerabilities: { a: { severity: "low" }, b: { severity: "low" } } }), "AUDIT_INVALID"],
    ["missing report", response(null), "AUDIT_INVALID"],
    ["unsupported format", response({ ...clean(), auditReportVersion: 1 }), "AUDIT_INVALID"],
    ["missing totals", response({ ...clean(), metadata: {} }), "AUDIT_INVALID"],
    ["malformed details", response({ ...clean(), vulnerabilities: [] }), "AUDIT_INVALID"],
    ["negative count", response({ ...clean(), metadata: { ...clean().metadata,
      vulnerabilities: { ...clean().metadata.vulnerabilities, low: -1 } } }), "AUDIT_INVALID"],
    ["hidden finding", response({ ...clean(), vulnerabilities: finding("critical").vulnerabilities }), "AUDIT_INVALID"],
    ["severity mismatch", response({ ...finding("low"), vulnerabilities: finding("high").vulnerabilities }), "AUDIT_INVALID"],
    ["unknown severity", response({ ...finding("low"), vulnerabilities: { example: { severity: "sensitive" } } }), "AUDIT_INVALID"]
  ] as const)("fails closed on %s without emitting response details", (_, result, reason) => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    expect(() => auditDependencies("consumer", () => result)).toThrow(
      "source runtime: " + reason + ", source including development: " + reason + ", installed archive: " + reason);
    expect(log.mock.calls.flat().join("\n")).not.toContain("sensitive");
  });
});
