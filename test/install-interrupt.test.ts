import { execFile, spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import { afterEach, describe, expect, it, vi } from "vitest";
import { install } from "../src/install-client";

vi.mock("node:child_process", async original => ({
  ...await original<typeof import("node:child_process")>(), spawn: vi.fn(), execFile: vi.fn()
}));

// Exercise signal races and OS failures without ever signalling a real PID.
function client(platform: "linux" | "win32") {
  const kill = vi.fn();
  const env = { SystemRoot: "C:\\Windows" };
  vi.stubGlobal("process", Object.create(process, {
    platform: { value: platform }, env: { value: env }, kill: { value: kill }
  }));
  const child = Object.assign(new EventEmitter(), { pid: 333, exitCode: null as number | null, signalCode: null, kill: vi.fn() });
  vi.mocked(spawn).mockReturnValueOnce(child as unknown as ReturnType<typeof spawn>);
  const controller = new AbortController();
  const result = install({ file: "client", env }, { manager: "npm", ignoreScripts: false }, ".", controller.signal);
  return { kill, child, result, interrupt: () => controller.abort("SIGINT") };
}

describe("stopping an install in progress", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.clearAllMocks();
  });

  it("forwards the interrupt to the Unix group and stops it if the client won't exit", async () => {
    vi.useFakeTimers();
    const { child, result, kill, interrupt } = client("linux");
    interrupt();
    expect(kill).toHaveBeenCalledWith(-child.pid, "SIGINT");
    vi.advanceTimersByTime(5000);
    expect(kill).toHaveBeenLastCalledWith(-child.pid, "SIGKILL");
    child.emit("close", null, "SIGKILL");
    expect(await result).toBe(137);
  });

  it.each(["EPERM", "ESRCH"])("handles a process group that cannot receive an interrupt (%s)", async code => {
    vi.useFakeTimers();
    const { child, result, kill, interrupt } = client("linux");
    kill.mockImplementation(() => { throw Object.assign(new Error(), { code }); });
    interrupt();
    // A vanished group has no remaining process to kill.
    expect(child.kill).toHaveBeenCalledTimes(code === "ESRCH" ? 0 : 1);
    child.emit("close", 1, null);
    vi.advanceTimersByTime(5000);
    expect(kill).toHaveBeenCalledTimes(1);
    expect(await result).toBe(1);
  });

  it("uses the Windows process tree and falls back only while the launcher is alive", async () => {
    for (const exited of [false, true]) {
      const { child, result, interrupt } = client("win32");
      interrupt();
      const [, args, , callback] = vi.mocked(execFile).mock.calls.at(-1)! as unknown as
        [string, string[], object, (error: Error) => void];
      expect(args).toEqual(["/pid", String(child.pid), "/t", "/f"]);
      if (exited) child.exitCode = 1;
      callback(new Error("taskkill unavailable"));
      expect(child.kill).toHaveBeenCalledTimes(exited ? 0 : 1);
      child.emit("close", null, null);
      expect(await result).toBe(2);
    }
  });

  it("ignores cancellation between exit and close without signalling a recycled PID", async () => {
    const { child, result, kill, interrupt } = client("linux");
    child.exitCode = 0;
    interrupt();
    expect(kill).not.toHaveBeenCalled();
    child.emit("close", 0, null);
    expect(await result).toBe(0);
  });
});
