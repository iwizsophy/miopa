import path from "node:path";
import semver from "semver";
import { inspectionArgs, inspectionError } from "./inspection";
import { invalidLockfile } from "./inspection-lock";
import { isInstallablePackageName } from "./package-name";
import { readImpactLock } from "./policy-impact";
import { readProjects } from "./policy-projects";

export const releaseImpactUsage = "miopa release impact <package@version> --projects <path> [--json]";

type ProjectUse = { name: string; status: "IMPACT" | "OK" | "UNKNOWN" };

export async function runReleaseImpact(args: string[], cwd: string) {
  let message = releaseImpactUsage;
  try {
    const [spec = "", ...rest] = args;
    const at = spec.lastIndexOf("@");
    const name = spec.slice(0, at).toLowerCase();
    const version = spec.slice(at + 1);
    if (at < 1 || !isInstallablePackageName(name) || semver.valid(version) !== version || semver.prerelease(version)) {
      throw new Error();
    }
    const flags = inspectionArgs(rest, { projects: { type: "string" }, json: { type: "boolean" } });
    if (!flags.projects) throw new Error();
    message = "Cannot inspect --projects. Supply a nonempty list of unique project names and relative lockfile paths.";
    const file = path.resolve(cwd, flags.projects);
    const projects: ProjectUse[] = [];
    const summary = { total: 0, affected: 0, unknown: 0 };
    for (const project of await readProjects(file)) {
      summary.total++;
      try {
        const rows = await readImpactLock(path.resolve(path.dirname(file), project.lockfile));
        // A proxy URL cannot establish the upstream. Report potential use once
        // per project, including nested dependencies and resolved alias targets.
        const used = rows.some(row => row.kind === "registry" && row.name === name && row.version === version);
        if (used) summary.affected++;
        projects.push({ name: project.name, status: used ? "IMPACT" : "OK" });
      } catch {
        summary.unknown++;
        projects.push({ name: project.name, status: "UNKNOWN" });
      }
    }
    const exitCode = summary.unknown ? 2 : summary.affected ? 1 : 0;
    const lines = flags.json ? [JSON.stringify({ name, version, projects, summary, exitCode })] : [
      name + "@" + version,
      ...projects.map(item => item.status + " " + item.name + (item.status === "UNKNOWN" ? " " + invalidLockfile : "")),
      "Affected projects: " + summary.affected + "/" + summary.total,
      "Unverified projects: " + summary.unknown
    ];
    return { lines, exitCode };
  } catch {
    return inspectionError(args, message);
  }
}
