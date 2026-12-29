import { execFile, spawn, type ChildProcess } from "node:child_process";
import { constants } from "node:os";
import path from "node:path";
import { managerInvocation, type ClientExecution, type Manager } from "./doctor-client";

export type Install = { manager: Manager; ignoreScripts: boolean };

export function installEnvironment(manager: Manager, credentialVariables?: ReadonlySet<string>): NodeJS.ProcessEnv {
  const overrides = {
    COREPACK_ENABLE_AUTO_PIN: "0", COREPACK_ENABLE_NETWORK: "0",
    ...(manager === "pnpm" && {
      npm_config_manage_package_manager_versions: "false", pnpm_config_update_notifier: "false",
      pnpm_config_pm_on_fail: "ignore", pnpm_config_runtime_on_fail: "ignore",
      npm_config_ignore_pnpmfile: "true", pnpm_config_ignore_pnpmfile: "true"
    })
  };
  const replaced = new Set(Object.keys(overrides).map(key => key.toLowerCase()));
  const inherited = Object.entries(process.env).filter(([key]) =>
    !/^(?:MIOPA_|GH_TOKEN$|GITHUB_TOKEN$|NODE_AUTH_TOKEN$|NPM_TOKEN$|p?npm_config_.*(?:_auth|token|password))/i.test(key) &&
    !credentialVariables?.has(key.toLowerCase()) && !replaced.has(key.toLowerCase()));
  return { ...Object.fromEntries(inherited), ...overrides };
}

// Terminate the owned process tree, including a Windows .cmd launcher. A
// separately launched Unix process group also receives forwarded CI signals.
function interrupt(child: ChildProcess, signal: NodeJS.Signals) {
  const pid = child.pid;
  if (!pid || child.exitCode !== null || child.signalCode !== null) return;
  if (process.platform === "win32") {
    execFile(path.join(process.env.SystemRoot!, "System32", "taskkill.exe"),
      ["/pid", String(pid), "/t", "/f"], { windowsHide: true }, error => {
        if (error && child.exitCode === null && !child.signalCode) child.kill();
      });
    return;
  }
  const group = -pid;
  function send(target: NodeJS.Signals) {
    try { process.kill(group, target); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ESRCH") child.kill(target);
    }
  }
  send(signal);
  const force = setTimeout(() => send("SIGKILL"), 5000).unref();
  child.once("close", () => clearTimeout(force));
}

export function install(execution: ClientExecution, request: Install, cwd: string, signal: AbortSignal) {
  const args = request.manager === "npm" ? ["ci"] : ["install", "--frozen-lockfile"];
  if (request.ignoreScripts) args.push("--ignore-scripts");
  const { executable, argv, options } = managerInvocation(execution, args);
  return new Promise<number>((resolve, reject) => {
    signal.throwIfAborted();
    const child = spawn(executable, argv, {
      ...options, cwd, stdio: "inherit", detached: process.platform !== "win32"
    });
    const stop = () => interrupt(child, signal.reason);
    signal.addEventListener("abort", stop, { once: true });
    child.once("error", reject);
    child.once("close", (code, killed) => {
      signal.removeEventListener("abort", stop);
      resolve(code ?? (killed ? 128 + constants.signals[killed] : 2));
    });
  });
}
