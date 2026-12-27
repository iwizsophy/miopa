import path from "node:path";
import semver from "semver";
import { inspectionArgs, inspectionError } from "./inspection";
import { references, suspensionPreview, type Recovery } from "./release-recovery";
import { invalidLockfile, type LockEdge } from "./inspection-lock";
import { isInstallablePackageName } from "./package-name";
import { readImpactLock } from "./policy-impact";
import { readProjects } from "./policy-projects";

export const releaseImpactUsage = "miopa release impact <package@version> --projects <path> [--policy-file <path>] [--json]";

type ProjectUse = { name: string; status: "IMPACT" | "OK" | "UNKNOWN"; recovery?: Recovery[] };

export async function runReleaseImpact(args: string[], cwd: string) {
  let message = releaseImpactUsage;
  try {
    const [spec = "", ...rest] = args;
    const at = spec.lastIndexOf("@");
    const name = spec.slice(0, at).toLowerCase();
    const version = spec.slice(at + 1);
    if (at < 1 || !isInstallablePackageName(name) || semver.valid(version) !== version) {
      throw new Error();
    }
    const flags = inspectionArgs(rest, { projects: { type: "string" }, "policy-file": { type: "string" }, json: { type: "boolean" } });
    if (!flags.projects || (!flags["policy-file"] && semver.prerelease(version))) throw new Error();
    message = "Supply a readable, unexpired policy assigning the package to GitHub Releases or local.";
    const preview = flags["policy-file"] ? await suspensionPreview(path.resolve(cwd, flags["policy-file"]), name, version) : undefined;
    message = "Cannot inspect --projects. Supply a nonempty list of unique project names and relative lockfile paths.";
    const file = path.resolve(cwd, flags.projects);
    const projects: ProjectUse[] = [];
    const summary = { total: 0, affected: 0, unknown: 0 };
    for (const project of await readProjects(file)) {
      summary.total++;
      try {
        const edges: LockEdge[] = [];
        const rows = await readImpactLock(path.resolve(path.dirname(file), project.lockfile), preview ? edges : undefined);
        // A proxy URL cannot establish the upstream. Report potential use once
        // per project, including nested dependencies and resolved alias targets.
        const matches = rows.filter(row => row.kind === "registry" && row.name === name && row.version === version);
        const item: ProjectUse = { name: project.name, status: matches.length ? "IMPACT" : "OK" };
        if (matches.length && preview) {
          item.recovery = [];
          for (const ref of references(matches, edges)) item.recovery.push(await preview.recover(ref));
        }
        if (matches.length) summary.affected++;
        projects.push(item);
      } catch {
        summary.unknown++;
        projects.push({ name: project.name, status: "UNKNOWN" });
      }
    }
    message = "Shared policy expired during simulation.";
    preview?.assertCurrent();
    const simulation = preview && { simulation: true, policyRevision: preview.revision, recoveryError: preview.error };
    const exitCode = summary.unknown || preview?.error ? 2 : summary.affected ? 1 : 0;
    const lines = flags.json ? [JSON.stringify({ name, version, ...simulation, projects, summary, exitCode })] : [
      name + "@" + version,
      ...(preview ? ["Simulated suspension under policy revision " + preview.revision + ". Matching locks require an update."] : []),
      ...projects.flatMap(item => [
        item.status + " " + item.name + (item.status === "UNKNOWN" ? " " + invalidLockfile : ""),
        ...(item.recovery ?? []).map(row => "  " + row.dependencyPath.join(" -> ") +
          " [" + (row.range ?? "unknown range") + "]" + (row.candidate ? " candidate " + row.candidate : "") + " " + row.suggestion)
      ]),
      ...(preview?.error ? ["ERROR " + preview.error] : []),
      "Affected projects: " + summary.affected + "/" + summary.total,
      "Unverified projects: " + summary.unknown
    ];
    return { lines, exitCode };
  } catch {
    return inspectionError(args, message);
  }
}
