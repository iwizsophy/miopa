import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import { checkLockedPackages } from "./check";
import { GitHubCheck } from "./check-github";
import { singleReport } from "./check-report";
import { resolveInspectionBase } from "./config";
import { findManager, inspectClient } from "./doctor-client";
import { releasePolicies } from "./github-release-policy";
import { inspectionArgs, readProjectLock, supportsFrozenInstall } from "./inspection";
import { parseInspectionLock } from "./inspection-lock";
import { InstallCache } from "./install-cache";
import { install, installEnvironment, type Install } from "./install-client";
import { AttestationLocalError } from "./package-sources";
import { PolicySignatureError } from "./policy-signature";
import { openRegistryCheck } from "./registry-check";
import { withTemporaryServer } from "./server";

export const runUsage = "miopa run [--project <dir>] [--server-dir <dir>] [--config <path>] [--allow-cached-github] -- (npm ci | pnpm install --frozen-lockfile) [--ignore-scripts]";

function parse(args: string[]) {
  const split = args.indexOf("--");
  if (split < 0) throw new Error();
  const values = inspectionArgs(args.slice(0, split), {
    project: { type: "string" }, "server-dir": { type: "string" }, config: { type: "string" },
    "allow-cached-github": { type: "boolean" }
  });
  const command = args.slice(split + 1);
  const ignoreScripts = command.at(-1) === "--ignore-scripts";
  if (ignoreScripts) command.pop();
  let request: Install;
  if (command.length === 2 && command[0] === "npm" && command[1] === "ci") request = { manager: "npm", ignoreScripts };
  else if (command.length === 3 && command[0] === "pnpm" && command[1] === "install" && command[2] === "--frozen-lockfile") {
    request = { manager: "pnpm", ignoreScripts };
  } else throw new Error();
  return { values, request };
}

export async function runInstall(args: string[], cwd: string): Promise<number> {
  const stop = new AbortController();
  const onInt = () => stop.abort("SIGINT");
  const onTerm = () => stop.abort("SIGTERM");
  process.on("SIGINT", onInt);
  process.on("SIGTERM", onTerm);
  let failure = runUsage;
  async function run() {
    const { values, request } = parse(args);
    const project = path.resolve(cwd, values.project ?? ".");
    failure = "Cannot find the requested package manager on PATH.";
    const file = await findManager(request.manager);
    failure = "Check --server-dir and --config. Run requires a numeric loopback host (127.0.0.1 or ::1).";
    const base = await resolveInspectionBase(cwd, values);
    if (base.host !== "127.0.0.1" && base.host !== "::1") throw new Error();
    const gate = new URL("http://" + (base.host === "::1" ? "[::1]" : base.host) + ":" + base.port + "/");
    stop.signal.throwIfAborted();
    failure = "Cannot start the temporary Miopa. Check the port, policy, sources and allowlist with miopa doctor --setup.";
    return withTemporaryServer(base, async (runtime, current, policyDeadline) => {
      stop.signal.throwIfAborted();
      const execution = { file, env: installEnvironment(request.manager, runtime.credentialVariables) };
      failure = "Cannot inspect the project and client. Check --project and run miopa doctor.";
      const inspect = () => inspectClient(project, request.manager, { ...execution, signal: stop.signal });
      const client = await inspect();
      stop.signal.throwIfAborted();
      // Even an empty lock or an all-scoped project can make client requests
      // (for example npm audit) against its default registry.
      if (new URL(client.registries.registry).href !== gate.href) {
        console.error("BYPASS [CLIENT_REGISTRY_BYPASS] Set the default client registry to " + gate.href + " and retry.");
        return 1;
      }
      failure = "Check the selected lockfiles. Run requires an existing, supported lockfile for each workspace root.";
      if (!supportsFrozenInstall(client)) throw new Error();
      const readLocks = () => Promise.all(client.lockDirs.map(dir => readProjectLock(dir, client.manager)));
      const locks = await readLocks();
      stop.signal.throwIfAborted();
      const rows = locks.flatMap(lock => parseInspectionLock(lock.file, lock.content));
      failure = "Preflight incomplete. Check the client registry and run miopa check --check-github.";
      const { options, packageSources, npmConfig, rules, localPackages } = runtime;
      const releases = releasePolicies(options.githubReleases, options.suspendedVersions);
      const routing = { packageSources, npmConfig, releases, suspendedVersions: options.suspendedVersions };
      using cached = values["allow-cached-github"] ? new InstallCache(policyDeadline) : undefined;
      const policy = await openRegistryCheck(options, npmConfig, false, false, rules, stop.signal);
      const result = await checkLockedPackages(rows, {
        client, routing, gates: [gate], local: localPackages, policy,
        github: GitHubCheck.forInstall(options, runtime.releaseCache.session, cached), verifyArchives: false, signal: stop.signal
      }, options.policyRevision);
      for (const line of singleReport(result, {}, false).lines) console.error(line);
      if (result.exitCode) return result.exitCode;
      // A shrinkwrap may have appeared, taking precedence over package-lock.
      failure = "Lockfiles, client settings, cached release access or active policy changed during preflight. Review the changes and retry.";
      const verified = await inspect();
      if (verified.root !== client.root || !isDeepStrictEqual(verified.registries, client.registries) ||
          !isDeepStrictEqual(verified.lockDirs, client.lockDirs) || !isDeepStrictEqual(verified.settings, client.settings) ||
          !isDeepStrictEqual(verified.manifests, client.manifests)) throw new Error();
      const latest = await readLocks();
      stop.signal.throwIfAborted();
      if (latest.some((lock, index) => lock.file !== locks[index].file || lock.content !== locks[index].content) ||
          (cached && !await cached.current()) || !current()) throw new Error();
      stop.signal.throwIfAborted();
      failure = "Could not start the package manager or close the temporary server.";
      return install(execution, request, project, stop.signal);
    });
  }
  try {
    const code = await run().catch(error => {
      if (error instanceof PolicySignatureError || error instanceof AttestationLocalError) {
        const code = error instanceof PolicySignatureError ? error.code : "GITHUB_ATTESTATION_LOCAL";
        console.error("BLOCK [" + code + "] " + error.message);
        return 1;
      }
      if (!stop.signal.aborted) console.error("ERROR " + ((error as NodeJS.ErrnoException)?.code === "EADDRINUSE"
        ? "The Miopa port is already in use. Stop the other listener or change both registry settings." : failure));
      return 2;
    });
    return stop.signal.aborted ? (stop.signal.reason === "SIGINT" ? 130 : 143) : code;
  } finally {
    process.off("SIGINT", onInt);
    process.off("SIGTERM", onTerm);
  }
}
