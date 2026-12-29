import path from "node:path";
import { readReviewFile } from "./diff-git";
import { invalidLockfile } from "./inspection-lock";
import { policyReadOptions, type PolicyDocument } from "./policy-document";
import { impactComparison, type Impact } from "./policy-impact";
import { parsePolicyJson } from "./policy-json";

type Project = { name: string; lockfile: string };
type Result = { name: string; status: "CHANGED" | "UNCHANGED"; impact: Impact[] } |
  { name: string; status: "ERROR"; error: string };

function isProject(value: unknown): value is Project {
  if (!value || typeof value !== "object" || Object.keys(value).length !== 2 ||
      !Object.hasOwn(value, "name") || !Object.hasOwn(value, "lockfile")) return false;
  const { name, lockfile } = value as Project;
  // Labels are printed verbatim. Paths are relative to the list and may
  // point into sibling checkouts. Reject URLs, drive paths and UNC paths.
  return typeof name === "string" && name.trim() === name && /^[\p{L}\p{M}\p{N}._ @-]+$/u.test(name) &&
    typeof lockfile === "string" && !!lockfile.trim() && !path.win32.isAbsolute(lockfile) &&
    !/[:\x00-\x1f\x7f]/.test(lockfile);
}

export async function readProjects(file: string): Promise<Project[]> {
  const text = await readReviewFile(file, policyReadOptions);
  if (!text) throw new Error();
  return parseProjects(text);
}

export function parseProjects(text: string): Project[] {
  const list = parsePolicyJson(text);
  if (!list || typeof list !== "object" || Object.keys(list).length !== 1 || !("projects" in list) ||
      !Array.isArray(list.projects) || !list.projects.length || !list.projects.every(isProject)) throw new Error();
  const names = new Set(list.projects.map(project => project.name.normalize().toLowerCase()));
  if (names.size !== list.projects.length) throw new Error();
  return list.projects;
}

export async function projectImpacts(file: string, previous: PolicyDocument | undefined, next: PolicyDocument) {
  const projects: Result[] = [];
  const compare = impactComparison(previous, next);
  const summary = { total: 0, affected: 0, newlyBlocked: 0, errors: 0 };
  for (const { name, lockfile } of await readProjects(file)) {
    summary.total++;
    try {
      const impact = await compare(path.resolve(path.dirname(file), lockfile));
      if (impact.length) summary.affected++;
      if (impact.some(row => row.after.startsWith("BLOCK") && !row.before.startsWith("BLOCK"))) summary.newlyBlocked++;
      projects.push({ name, status: impact.length ? "CHANGED" : "UNCHANGED", impact });
    } catch {
      // A bad lockfile must not suppress results from the remaining projects.
      summary.errors++;
      projects.push({ name, status: "ERROR", error: invalidLockfile });
    }
  }
  return { projects, summary };
}

export function impactLine(item: Impact) {
  return "IMPACT " + item.name + "@" + item.version + " " + item.before + " -> " + item.after;
}

export function projectLines({ projects, summary }: Awaited<ReturnType<typeof projectImpacts>>) {
  const lines = projects.flatMap(project => {
    if (project.status === "ERROR") return ["ERROR " + project.name + " " + project.error];
    return [project.status + " " + project.name, ...project.impact.map(item => "  " + impactLine(item))];
  });
  return [...lines, "Projects affected: " + summary.affected + "/" + summary.total +
    " (newly blocked: " + summary.newlyBlocked + ", errors: " + summary.errors + ")"];
}
