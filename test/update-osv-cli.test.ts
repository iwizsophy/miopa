import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const update = vi.hoisted(() => vi.fn<typeof import("../src/osv-store").updateOsv>());
vi.mock("../src/osv-store", () => ({ updateOsv: update, osvDirectory: () => "test-cache" }));

describe("miopa update-osv", () => {
  const argv = process.argv;
  const exitCode = process.exitCode;

  beforeEach(() => {
    vi.resetModules();
    update.mockReset();
    vi.spyOn(console, "log").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(process, "exit").mockImplementation(() => undefined as never);
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("Unexpected network request")));
  });

  afterEach(() => {
    process.argv = argv;
    process.exitCode = exitCode;
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  async function cli(...args: string[]) {
    process.argv = [process.execPath, "miopa", ...args];
    await import("../src/cli.js");
    await vi.dynamicImportSettled();
  }

  it.each([
    { args: [], force: false, full: false, label: "incremental update" },
    { args: [], force: false, full: true, label: "snapshot" },
    { args: ["--full"], force: true, full: true, label: "snapshot" }
  ])("passes force=$force and reports the actual $label", async ({ args, force, full, label }) => {
    const changes = full ? 7 : 1;
    update.mockResolvedValue({ full, changes });
    await cli("update-osv", ...args);
    expect(update).toHaveBeenCalledExactlyOnceWith(force);
    const count = full ? "7 records" : "1 record";
    expect(console.log).toHaveBeenCalledWith("OSV " + label + ": " + count + " in test-cache.");
    expect(process.exit).not.toHaveBeenCalled();
  });

  it.each([
    { args: ["--help"] }, { args: ["update-osv", "--help"] }, { args: ["update-osv", "-h"] }
  ])("shows the manual refresh in $args without a download", async ({ args }) => {
    await cli(...args);
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining("miopa update-osv [--full]"));
    expect(process.exitCode).toBe(0);
    expect(update).not.toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalled();
  });

  it.each([["--unknown"], ["--full", "--full"]])("rejects invalid arguments (%s)", async (...args) => {
    await cli("update-osv", ...args);
    expect(console.error).toHaveBeenCalledWith("Usage: miopa update-osv [--full]");
    expect(process.exit).toHaveBeenCalledWith(1);
    expect(update).not.toHaveBeenCalled();
  });

  it("reports refresh errors and exits unsuccessfully", async () => {
    update.mockRejectedValue(new Error("Incomplete OSV snapshot."));
    await cli("update-osv");
    expect(console.error).toHaveBeenCalledWith("Incomplete OSV snapshot.");
    expect(console.log).not.toHaveBeenCalled();
    expect(process.exit).toHaveBeenCalledWith(1);
  });
});
