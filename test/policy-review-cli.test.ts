import { afterEach, beforeEach, expect, it, vi } from "vitest";

const run = vi.hoisted(() => vi.fn());
vi.mock("../src/policy-review", () => ({
  policyValidateUsage: "miopa policy validate [--file <path>] [--json]",
  policyDiffUsage: "miopa policy diff --base <ref> [--file <path>] [--lockfile <path> | --projects <path>] [--json]",
  runPolicyReview: run
}));

const argv = process.argv;
const oldStatus = process.exitCode;
beforeEach(() => {
  vi.resetModules();
  run.mockReset();
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => {
  process.argv = argv;
  process.exitCode = oldStatus;
  vi.restoreAllMocks();
});

async function call(...args: string[]) {
  process.argv = [process.execPath, "miopa", "policy", ...args];
  await import("../src/cli.js");
  await vi.dynamicImportSettled();
}

it("lists all policy commands from policy and subcommand help", async () => {
  for (const args of [["--help"], ["validate", "--help"], ["diff", "-h"], ["retire", "--help"]]) {
    await call(...args);
    expect(process.exitCode).toBe(0);
    expect(console.error).toHaveBeenCalledWith(expect.stringMatching(/miopa policy validate[\s\S]+miopa policy retire[\s\S]+miopa policy diff/));
    expect(run).not.toHaveBeenCalled();
    vi.clearAllMocks();
    vi.resetModules();
  }
});

it.each([0, 1, 2])("prints the report and returns policy exit code %i", async exitCode => {
  const args = exitCode === 0 ? ["validate"] : ["diff", "--base", "HEAD", "--json"];
  run.mockResolvedValue({ lines: ["report"], exitCode });
  await call(...args);
  expect(run).toHaveBeenCalledWith(args, process.cwd());
  expect(console.log).toHaveBeenCalledWith("report");
  expect(process.exitCode).toBe(exitCode);
});
