import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const commands = vi.hoisted(() => ({ install: vi.fn(), generate: vi.fn() }));
vi.mock("../src/run-install", () => ({ runInstall: commands.install, runUsage: "miopa run -- npm ci" }));
vi.mock("../src/allowlist-command", () => ({
  runGenerateAllowlist: commands.generate, allowlistUsage: "miopa generate-allowlist [--plan]"
}));

describe("installation and allowlist CLI", () => {
  const original = process.argv;
  const exit = process.exitCode;
  async function cli(...args: string[]) {
    process.argv = [process.execPath, "miopa", ...args];
    await import("../src/cli.js");
    await vi.dynamicImportSettled();
  }
  beforeEach(() => {
    vi.resetModules();
    vi.clearAllMocks();
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(console, "log").mockImplementation(() => {});
  });
  afterEach(() => {
    process.argv = original;
    process.exitCode = exit;
    vi.restoreAllMocks();
  });

  it("preserves the separator and child exit status", async () => {
    commands.install.mockResolvedValue(37);
    await cli("run", "--", "npm", "ci");
    expect(commands.install).toHaveBeenCalledWith(["--", "npm", "ci"], process.cwd());
    expect(process.exitCode).toBe(37);
  });
  it.each(["run", "generate-allowlist"])("shows %s help without a side effect", async command => {
    await cli(command, "--help");
    expect(commands.install).not.toHaveBeenCalled();
    expect(commands.generate).not.toHaveBeenCalled();
    if (command === "run") expect(console.log).toHaveBeenCalledWith(expect.stringContaining("npm ci"));
    else expect(console.error).toHaveBeenCalledWith(expect.stringContaining("--apply <planId>"));
  });
  it.each([
    { args: ["--logs", "input"], code: 0, out: false },
    { args: ["--plan"], code: 0, out: true },
    { args: ["--apply", "token"], code: 0, out: true },
    { args: ["--plan"], code: 1, out: false },
    { args: ["--json"], code: 2, out: true }
  ])("selects the output stream for $args with code $code", async ({ args, code, out }) => {
    commands.generate.mockResolvedValue({ lines: ["one", "two"], exitCode: code });
    await cli("generate-allowlist", ...args);
    expect(commands.generate).toHaveBeenCalledWith(args, process.cwd());
    expect(out ? console.log : console.error).toHaveBeenCalledWith("one\ntwo");
    expect(process.exitCode).toBe(code);
  });
});
