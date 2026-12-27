import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const commands = vi.hoisted(() => ({ status: vi.fn(), impact: vi.fn(), release: vi.fn(), diff: vi.fn(), check: vi.fn(), scan: vi.fn(), explain: vi.fn() }));
vi.mock("../src/status", () => ({ runStatus: commands.status, statusUsage: "miopa status [--json]" }));
vi.mock("../src/release-impact", () => ({ runReleaseImpact: commands.impact, releaseImpactUsage: "miopa release impact" }));
vi.mock("../src/release-verify", () => ({ runReleaseVerify: commands.release, releaseVerifyUsage: "miopa release verify" }));
vi.mock("../src/diff", () => ({ runDiff: commands.diff, diffUsage: "miopa diff [--json]" }));
vi.mock("../src/check", () => ({ runCheck: commands.check, checkUsage: "miopa check [--json]" }));
vi.mock("../src/scan", () => ({ runScan: commands.scan, scanUsage: "miopa scan [--history]" }));
vi.mock("../src/explain", () => ({ runExplain: commands.explain, explainUsage: "miopa explain <name@version>" }));

describe.each(["status", "explain", "scan", "check", "diff", "release"] as const)("miopa %s CLI", command => {
  const argv = process.argv;
  const exitCode = process.exitCode;
  const args = command === "release" ? ["verify", "./dist", "--tag", "v1.0.0", "--policy-file", "policy.json"] :
    command === "explain" ? ["pkg@1.0.0"] : command === "scan" ? ["--history"] : ["--json"];

  beforeEach(() => {
    vi.resetModules();
    commands[command].mockReset();
    vi.spyOn(console, "log").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});
  });
  afterEach(() => {
    process.argv = argv;
    process.exitCode = exitCode;
    vi.restoreAllMocks();
  });
  async function call(rest: string[]) {
    process.argv = [process.execPath, "miopa", command, ...rest];
    await import("../src/cli.js");
    await vi.dynamicImportSettled();
  }

  if (command === "release") it("routes the impact command and its help separately", async () => {
    await call(["impact", "--help"]);
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining("miopa release impact"));
    expect(console.error).toHaveBeenCalledWith(expect.stringMatching(/--policy-file simulates a suspension/));
    expect(commands.impact).not.toHaveBeenCalled();
    vi.resetModules();
    commands.impact.mockResolvedValue({ exitCode: 1, lines: ["IMPACT app"] });
    const flags = ["lib@1.0.0", "--projects", "projects.json"];
    await call(["impact", ...flags]);
    expect(commands.impact).toHaveBeenCalledWith(flags, process.cwd());
    expect(commands.release).not.toHaveBeenCalled();
    expect(process.exitCode).toBe(1);
  });

  it("shows command help without running checks", async () => {
    await call(command === "release" ? ["verify", "--help"] : ["--help"]);
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining("miopa " + command));
    if (command === "release") {
      expect(console.error).toHaveBeenCalledWith(expect.stringMatching(/--check-dependencies.*transitive/));
      expect(console.error).toHaveBeenCalledWith(expect.stringMatching(/--projects.*lockfiles/));
      expect(console.error).toHaveBeenCalledWith(expect.stringContaining("dependencyPath"));
    }
    if (command === "status") {
      expect(console.error).toHaveBeenCalledWith(expect.stringContaining("applied and cached revisions"));
    }
    if (command === "check") {
      expect(console.error).toHaveBeenCalledWith(expect.stringMatching(/--fresh-github.*empty.*cache/));
      expect(console.error).toHaveBeenCalledWith(expect.stringMatching(/--projects.*lockfile/));
    }
    expect(commands[command]).not.toHaveBeenCalled();
    expect(process.exitCode).toBe(0);
  });
  it.each([0, 1, 2])("prints the report with exit code %i", async status => {
    commands[command].mockResolvedValue({ exitCode: status, lines: ["summary", "result"] });
    await call(args);
    expect(commands[command]).toHaveBeenCalledWith(args, process.cwd());
    expect(console.log).toHaveBeenCalledWith("summary\nresult");
    expect(process.exitCode).toBe(status);
  });
  it("uses exit code 2 on incomplete checks", async () => {
    commands[command].mockRejectedValue(new Error("invalid input"));
    await call(args);
    expect(console.error).toHaveBeenCalledWith("invalid input");
    expect(process.exitCode).toBe(2);
  });
});
