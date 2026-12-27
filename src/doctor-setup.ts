import semver from "semver";
import { checkLockedPackages } from "./check";
import { GitHubCheck } from "./check-github";
import { singleReport, type CheckResult } from "./check-report";
import type { InspectedClient } from "./doctor-client";
import { diagnoseReleases, prepareGitHubDiagnosis, type Setup } from "./doctor-github";
import { readDoctorLock } from "./doctor-inputs";
import { planLines, type routePlan } from "./doctor-plan";
import { parseInspectionLock } from "./inspection-lock";
import { openRegistryCheck } from "./registry-check";
import { policyId, probe } from "./status-probe";
import type { StartCommandOptions } from "./types";

type Locks = Awaited<ReturnType<typeof readDoctorLock>>[];
type Flags = { json?: boolean; "check-npm"?: boolean; "require-running"?: boolean };

async function running(base: StartCommandOptions, setup: Setup | undefined, required: boolean) {
  const live = await probe(base);
  if (!live) return {
    delivery: "UNCONFIRMED", exitCode: required ? 2 : 0,
    message: "Cannot confirm a running Miopa. After startup check miopa status with the same configuration."
  };
  const policy = !base.sharedPolicy ? "NONE" : !setup?.digest ? "UNCONFIRMED" :
    live.revision === setup.options.policyRevision && live.policyId === policyId(setup.digest) ? "MATCH" : "DIFFERENT";
  const issue = live.delivery !== "ACTIVE" || live.offline || policy === "DIFFERENT";
  return { delivery: live.delivery, revision: live.revision, offline: live.offline, policy, exitCode: issue ? 1 : 0,
    message: "Running policy: " + policy + (live.offline ? " (offline)" : "") + (issue ? ". Review miopa status and refresh the running policy." : "") };
}

async function locked(setup: Setup, client: InspectedClient, locks: Locks, gates: URL[], checkNpm: boolean): Promise<CheckResult | undefined> {
  const { options, routing, document } = setup;
  const local = await routing.loadArchives();
  if (!locks.some(lock => lock.file)) return;
  const rows = locks.flatMap(lock => lock.file ? parseInspectionLock(lock.file, lock.content!) : []);
  const policy = await openRegistryCheck(options, routing.npmConfig, checkNpm ? false : "simulation", false, setup.rules);
  const github = new GitHubCheck(options, true, false, true, { resolve: async () => setup.client });
  return checkLockedPackages(rows, { client, routing, local, gates, policy, github, verifyArchives: false },
    options.policyRevision, document);
}

// Only pass explicitly selected fields to the renderer. A prepared session
// contains the GitHub token, registry authentication and private policy data.
export async function runSetup(base: StartCommandOptions, client: InspectedClient, flags: Flags,
  routes: (setup: Setup, locks: Locks) => { gates: URL[]; plan: ReturnType<typeof routePlan> }) {
  const node = process.versions.node;
  const version = semver.valid(await client.version());
  const runtime = { node, manager: client.manager, version, supported: semver.satisfies(node, ">=24") && !!version };
  const lines = ["Node.js " + node + ", " + client.manager + " " + (version ?? "unknown") + ", mode " + base.mode];
  let exitCode = runtime.supported ? 0 : 2;
  if (!runtime.supported) lines.push("ERROR Check Node.js >=24 and the selected package manager on PATH.");
  const local = !base.sharedPolicy && !Object.keys(base.githubReleases ?? {}).length;
  const diagnosis = await prepareGitHubDiagnosis(base, local);
  const { setup } = diagnosis;
  const policy = { authSource: diagnosis.authSource, revision: setup?.options.policyRevision, messages: diagnosis.lines, exitCode: diagnosis.exitCode };
  lines.push(...diagnosis.lines);
  exitCode = Math.max(exitCode, diagnosis.exitCode);
  let routing: ReturnType<typeof routePlan> | undefined;
  let github: Awaited<ReturnType<typeof diagnoseReleases>> | undefined;
  let lockCheck: CheckResult | undefined;
  let lockfiles: string[] | undefined;
  let missingLockDirs: string[] | undefined;
  const errors: string[] = [];
  if (!setup) {
    errors.push("Routing, release and lockfile checks skipped. Correct the configuration or policy error first.");
  } else {
    github = await diagnoseReleases(setup);
    lines.push(...github.lines);
    exitCode = Math.max(exitCode, github.exitCode);
    let failure = "Check the syntax and format of the project lockfiles.";
    try {
      const locks = await Promise.all(client.lockDirs.map(dir => readDoctorLock(dir, client.manager)));
      lockfiles = locks.flatMap(lock => lock.file ? [lock.file] : []);
      missingLockDirs = client.lockDirs.filter((_, index) => !locks[index].file);
      failure = "Check client registries, package sources, the gate address and dependency specifications.";
      const { gates, plan } = routes(setup, locks);
      routing = plan;
      lines.push(...planLines(plan));
      if (plan.findings.length) exitCode = Math.max(exitCode, 1);
      failure = "Cannot check locked versions. Review lockfiles, local archives and imports.";
      lockCheck = await locked(setup, client, locks, gates, !!flags["check-npm"]);
      if (lockCheck) {
        lines.push(...singleReport(lockCheck, { freshGithub: true }, false).lines);
        exitCode = Math.max(exitCode, lockCheck.exitCode);
        if (missingLockDirs.length) {
          errors.push("Missing member lockfiles. Review sharedWorkspaceLockfile in " + missingLockDirs.join(", "));
          exitCode = 2;
        }
      } else lines.push("SKIP No lockfile. Run the setup check again after generating one.");
    } catch {
      errors.push(failure);
      exitCode = 2;
    }
  }
  // Large release listings can outlive a refresh interval. Compare the live
  // instance with the policy we actually checked at the end of the run.
  const server = await running(base, setup, !!flags["require-running"]);
  exitCode = Math.max(exitCode, server.exitCode);
  if (setup?.document?.expiresAt && Date.parse(setup.document.expiresAt) <= Date.now()) {
    errors.push("The shared policy expired during inspection. Refresh and retry.");
    exitCode = 2;
  }
  lines.push(...errors, "Delivery: " + server.delivery + ". " + server.message);
  const report = { runtime, mode: base.mode, server, policy, github, routing, lockfiles, missingLockDirs,
    lockStatus: !setup ? "NOT_RUN" : !lockCheck && lockfiles?.length === 0 && !errors.length ? "SKIPPED" :
      !lockCheck || errors.length || lockCheck.exitCode === 2 ? "ERROR" : lockCheck.exitCode ? "FAIL" : "CHECKED",
    lockCheck, errors, exitCode };
  return { lines: flags.json ? [JSON.stringify(report)] : lines, exitCode };
}
