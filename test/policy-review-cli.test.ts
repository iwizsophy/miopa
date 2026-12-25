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
  for (const args of [["--help"], ["validate", "--help"], ["diff", "-h"], ["retire", "--help"],
    ["add", "--help"], ["add", "github", "--help"], ["add", "github", "-h"]]) {
    await call(...args);
    expect(process.exitCode).toBe(0);
    expect(console.error).toHaveBeenCalledWith(expect.stringMatching(/miopa policy validate[\s\S]+miopa policy add github[\s\S]+miopa policy retire[\s\S]+miopa policy diff/));
    expect(run).not.toHaveBeenCalled();
    vi.clearAllMocks();
    vi.resetModules();
  }
});

it("keeps the local retention hint out of the proposed policy on stdout", async () => {
  const args = ["add", "github", "team/lib", "--version-range", "1.x", "--keep-latest", "5"];
  run.mockResolvedValue({ lines: ["candidate"], exitCode: 0, workstation: { sharedPolicy: { keepLatest: 5 } } });
  await call(...args);
  expect(run).toHaveBeenCalledWith(args, process.cwd());
  expect(console.log).toHaveBeenCalledExactlyOnceWith("candidate");
  expect(console.error).toHaveBeenCalledWith(expect.stringContaining('{"sharedPolicy":{"keepLatest":5}}'));
});

it("keeps policy generation errors out of a redirected policy file", async () => {
  run.mockResolvedValue({ lines: ["ERROR Missing metadata"], exitCode: 2 });
  await call("add", "github", "team/lib", "--version-range", "1.x");
  expect(process.exitCode).toBe(2);
  expect(console.log).not.toHaveBeenCalled();
  expect(console.error).toHaveBeenCalledExactlyOnceWith("ERROR Missing metadata");
});

it.each([0, 1, 2])("prints the report and returns policy exit code %i", async exitCode => {
  const args = exitCode === 0 ? ["validate"] : ["diff", "--base", "HEAD", "--json"];
  run.mockResolvedValue({ lines: ["report"], exitCode });
  await call(...args);
  expect(run).toHaveBeenCalledWith(args, process.cwd());
  expect(console.log).toHaveBeenCalledWith("report");
  expect(process.exitCode).toBe(exitCode);
});
