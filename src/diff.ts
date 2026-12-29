import path from "node:path";
import { defaultConfigName } from "./config";
import { compareManifest, comparePackages, type Review } from "./diff-dependencies";
import { openComparison } from "./diff-git";
import { comparePolicy } from "./diff-policy";
import { findLock, inspectionArgs, inspectionError, inspectionOptions, projectInput } from "./inspection";
import { parseInspectionLock } from "./inspection-lock";

export const diffUsage = "miopa diff [--base <ref>] [--project <dir>] [--lockfile <path>] [--manager npm|pnpm] [--server-dir <dir>] [--config <path>] [--json]";

type ReadText = (file: string) => Promise<string | undefined>;
type Input = ReturnType<typeof projectInput>;

async function projectLock({ project, file, manager }: Input, read: ReadText) {
  if (manager) return findLock(project, manager, read, file);
  const npm = await findLock(project, "npm", read);
  const pnpm = await findLock(project, "pnpm", read);
  if (npm && pnpm) throw new Error();
  return npm ?? pnpm;
}

function versionText(entries: ReturnType<typeof comparePackages>[number]["after"]) {
  return entries.map(row => (row.version ?? row.kind) + " (" + (row.direct ? "direct" : "transitive") +
    (row.pnpmBoot ? ", pnpm boot" : "") + ")").join(", ") || "-";
}

export async function runDiff(args: string[], cwd: string) {
  let error = diffUsage;
  try {
    const values = inspectionArgs(args, { ...inspectionOptions, base: { type: "string" } });
    const input = projectInput(cwd, values);
    const project = input.project;
    const server = values["server-dir"] && path.resolve(cwd, values["server-dir"]);
    const explicit = values.config && path.resolve(server || cwd, values.config);
    const serverDir = server || (explicit ? path.dirname(explicit) : project);
    const config = explicit || path.join(serverDir, defaultConfigName);

    error = "Cannot open the Git project or resolve --base to a local commit.";
    const { before, after } = await openComparison(project, values.base ?? "HEAD");
    error = "Missing, ambiguous or invalid lockfile. Check --lockfile, --manager and repository paths.";
    const [from, to] = await Promise.all([projectLock(input, before), projectLock(input, after)]);
    if (!from && !to) throw new Error();
    const reviews: Review[] = [];
    if (from && from.file !== to?.file) {
      reviews.push({ code: "LOCKFILE", subject: "lockfile", reason: "Lockfile removed or replaced with a different format." });
    }
    const changes = comparePackages(from ? parseInspectionLock(from.file, from.content) : [],
      to ? parseInspectionLock(to.file, to.content) : [], reviews);

    error = "Cannot compare the project's package.json files.";
    const manifest = path.join(project, "package.json");
    const declarations = compareManifest(await before(manifest), await after(manifest), reviews);

    error = "Cannot compare configuration. Check Miopa, registry and allowlist files inside the repository.";
    if (explicit && await before(config) === undefined && await after(config) === undefined) throw new Error();
    for (const finding of await comparePolicy(project, serverDir, config, before, after)) reviews.push(finding);
    reviews.sort((a, b) => a.code.localeCompare(b.code) || a.subject.localeCompare(b.subject));
    const summary = { ADDED: 0, UPDATED: 0, REMOVED: 0, declarations: declarations.length, REVIEW: reviews.length };
    for (const { change } of changes) summary[change]++;
    const exitCode = reviews.length ? 1 : 0;
    const lines = values.json ? [JSON.stringify({ changes, declarations, reviews, summary, exitCode })] : [
      ...changes.map(item => item.change + " " + item.name + (item.alias ? " (alias " + item.alias + ")" : "") +
        " " + versionText(item.before) + " -> " + versionText(item.after)),
      ...declarations.map(item => item.change + " package.json " + item.group + " " + item.name),
      ...reviews.map(item => "REVIEW " + item.code + " " + item.subject + " " + item.reason),
      Object.entries(summary).map(([key, count]) => key + "=" + count).join(" ")
    ];
    return { lines, exitCode };
  } catch {
    return inspectionError(args, error);
  }
}
