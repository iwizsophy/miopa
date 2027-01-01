import path from "node:path";
import { parseArgs, type ParseArgsOptionsConfig } from "node:util";
import { readOptional, type InspectedClient, type Manager } from "./doctor-client";

export const inspectionOptions = {
  project: { type: "string" }, lockfile: { type: "string" }, manager: { type: "string" },
  "server-dir": { type: "string" }, config: { type: "string" }, json: { type: "boolean" }
} as const;

// parseArgs normally keeps the last value. Silently dropping an earlier
// lockfile, base revision or policy can give CI a misleading success.
export function inspectionArgs<const T extends ParseArgsOptionsConfig>(args: string[], options: T) {
  const { values, tokens } = parseArgs({ args, tokens: true, options });
  const seen = new Set<string>();
  for (const token of tokens) {
    if (token.kind !== "option" || (seen.has(token.name) && !options[token.name].multiple) || token.value?.trim() === "") throw new Error();
    seen.add(token.name);
  }
  return values;
}

export function projectInput(cwd: string, values: { project?: string; lockfile?: string; manager?: string }) {
  const file = values.lockfile && path.resolve(cwd, values.lockfile);
  const project = path.resolve(cwd, values.project ?? (file ? path.dirname(file) : "."));
  const format = file ? (/\.ya?ml$/i.test(file) ? "pnpm" : "npm") : undefined;
  const manager = values.manager ?? format;
  if (manager !== undefined && manager !== "npm" && manager !== "pnpm") throw new Error();
  if (format && manager !== format) throw new Error();
  return { project, file, manager: manager as Manager | undefined };
}

// The run command and its preview must agree about which lock is in force.
export function supportsFrozenInstall(client: Pick<InspectedClient, "manager" | "settings">) {
  if (client.manager !== "pnpm") return true;
  const { settings } = client;
  const branch = settings.gitBranchLockfile ?? settings["git-branch-lockfile"] ?? false;
  if (String(branch) !== "false") return false;
  // pnpm 12 also returns a settings object for lockfile.integrityTarget,
  // includeResolutionSettings and format, even with lockfiles enabled.
  const lockfile = settings.lockfile;
  const options = lockfile && typeof lockfile === "object" && !Array.isArray(lockfile);
  if (options && "format" in lockfile && lockfile.format != null && lockfile.format !== "v9") return false;
  const enabled = settings.useLockfile ?? settings["use-lockfile"] ?? (options ? true : lockfile);
  return enabled === undefined || enabled === true || enabled === "true";
}

export async function findLock(dir: string, manager: Manager, read: typeof readOptional, file?: string) {
  const names = manager === "pnpm" ? ["pnpm-lock.yaml"] : ["npm-shrinkwrap.json", "package-lock.json"];
  for (const candidate of file ? [file] : names.map(name => path.join(dir, name))) {
    const content = await read(candidate);
    if (content !== undefined) return { file: candidate, content };
  }
}

export async function projectLock({ project, file, manager }: ReturnType<typeof projectInput>, read: typeof readOptional) {
  if (manager) return findLock(project, manager, read, file);
  const npm = await findLock(project, "npm", read);
  const pnpm = await findLock(project, "pnpm", read);
  if (npm && pnpm) throw new Error();
  return npm ?? pnpm;
}

export async function readProjectLock(dir: string, manager: Manager, file?: string) {
  const lock = await findLock(dir, manager, readOptional, file);
  if (!lock) throw new Error("Missing lockfile.");
  return lock;
}

// Parser and subprocess errors may include private URLs, auth values or raw file contents.
export function inspectionError(args: string[], message: string) {
  const exitCode = 2;
  return { exitCode, lines: [args.includes("--json") ? JSON.stringify({ error: message, exitCode }) : "ERROR " + message] };
}
