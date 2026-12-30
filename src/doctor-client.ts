import { execFile } from "node:child_process";
import { constants } from "node:fs";
import { access, readFile, realpath, stat } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { parse as parseYaml } from "yaml";

export type Manager = "npm" | "pnpm";

export class ClientRootError extends Error {
  constructor() {
    super("npm did not select the local project. Disable global mode, check npm_config_global and npm_config_location, then retry from the workspace root.");
  }
}
export type Settings = Record<string, unknown>;
export type Manifest = { name?: string; workspaces?: unknown } & Settings;
const exec = promisify(execFile);

export async function readOptional(file: string): Promise<string | undefined> {
  try {
    return (await readFile(file, "utf8")).replace(/^\uFEFF/, "");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

export function object(value: unknown): Settings {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Settings : {};
}

export function requireObject(value: unknown, context: string): Settings {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error(`Expected an object in ${context}.`);
  return value as Settings;
}

export function parseObject(text: string, file: string): Settings {
  try {
    const value = JSON.parse(text);
    if (value && typeof value === "object" && !Array.isArray(value)) return value;
  } catch { /* JSON parse messages can contain snippets with credentials. */ }
  throw new Error(`Invalid JSON object in ${file}.`);
}

function* ancestors(dir: string) {
  for (;;) {
    yield dir;
    const parent = path.dirname(dir);
    if (parent === dir) return;
    dir = parent;
  }
}

async function exists(file: string) {
  try { await access(file); return true; }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}

async function detectManager(project: string): Promise<Manager> {
  for (const dir of ancestors(project)) {
    const manifest = await readOptional(path.join(dir, "package.json"));
    const declared = manifest && parseObject(manifest, path.join(dir, "package.json")).packageManager;
    if (declared !== undefined && declared !== "") {
      if (typeof declared === "string" && /^(pnpm|npm)@/.test(declared)) return declared.startsWith("pnpm@") ? "pnpm" : "npm";
      throw new Error("Unsupported packageManager. Select --manager npm or --manager pnpm to inspect that client.");
    }
    const pnpm = await exists(path.join(dir, "pnpm-lock.yaml")) || await exists(path.join(dir, "pnpm-workspace.yaml"));
    const npm = await exists(path.join(dir, "npm-shrinkwrap.json")) || await exists(path.join(dir, "package-lock.json"));
    if (pnpm && npm) throw new Error("Both npm and pnpm project files exist. Select --manager npm or --manager pnpm.");
    if (pnpm || npm) return pnpm ? "pnpm" : "npm";
    if (await exists(path.join(dir, "yarn.lock")) || await exists(path.join(dir, "bun.lock")) || await exists(path.join(dir, "bun.lockb"))) {
      throw new Error("Unsupported lockfile. Select --manager npm or --manager pnpm to inspect that client.");
    }
  }
  return "npm";
}

// Resolve the installed executable before changing cwd. A project-local .cmd in
// the directory being inspected must not shadow the package manager on PATH.
export async function findManager(manager: Manager): Promise<string> {
  const names = process.platform === "win32" ? [manager + ".exe", manager + ".cmd"] : [manager];
  for (const part of (process.env.PATH ?? "").split(path.delimiter)) {
    const dir = part.replace(/^"(.*)"$/, "$1");
    if (!path.isAbsolute(dir)) continue;
    for (const name of names) {
      const file = path.join(dir, name);
      try {
        await access(file, constants.X_OK);
        if ((await stat(file)).isFile()) return file;
      } catch { /* Try the next PATH entry. */ }
    }
  }
  throw new Error(`Cannot find ${manager} on PATH to read the client configuration.`);
}

export type ClientExecution = { file: string; env: NodeJS.ProcessEnv; signal?: AbortSignal };

// Keep project data out of command strings. Arguments in args are internal
// constants. Only the read-only pnpm member listing passes workspace globs.
export function managerInvocation({ file, env }: ClientExecution, args: string[], patterns: string[] = []) {
  const batch = process.platform === "win32" && file.toLowerCase().endsWith(".cmd");
  const executable = batch ? path.join(process.env.SystemRoot!, "System32", "cmd.exe") : file;
  const environment = batch ? { ...env, MIOPA_DOCTOR_CLIENT: file } : env;
  const flags = patterns.map((pattern, i) => {
    if (!batch) return "--workspace-packages=" + pattern;
    // cmd and the .cmd shim each process the argument. Keep expansion inside
    // double quotes, disable delayed expansion and reject shell metacharacters.
    if (!/^[\p{L}\p{M}\p{N} _@./*?!+,{}[\]()-]+$/u.test(pattern)) {
      throw new Error("Unsupported pnpm workspace pattern for a Windows command shim.");
    }
    const key = "MIOPA_WORKSPACE_" + i;
    environment[key] = pattern;
    return `"--workspace-packages=%${key}%"`;
  });
  const parameters = [...args, ...flags];
  const argv = batch ? ["/d", "/v:off", "/s", "/c", `""%MIOPA_DOCTOR_CLIENT%" ${parameters.join(" ")}"`] : parameters;
  return { executable, argv, options: {
    env: environment,
    windowsHide: true, windowsVerbatimArguments: batch
  } };
}

function clientCommand(manager: Manager, { file, env: inherited, signal }: ClientExecution) {
  const overrides: Record<string, string> = {
    npm_config_offline: "true", npm_config_update_notifier: "false", npm_config_logs_max: "0",
    npm_config_ignore_scripts: "true", npm_config_manage_package_manager_versions: "false",
    pnpm_config_pm_on_fail: "ignore", pnpm_config_runtime_on_fail: "ignore", pnpm_config_offline: "true",
    npm_config_ignore_pnpmfile: "true", pnpm_config_ignore_pnpmfile: "true",
    COREPACK_ENABLE_NETWORK: "0", COREPACK_ENABLE_AUTO_PIN: "0", MIOPA_DOCTOR_CLIENT: file
  };
  const replaced = new Set(Object.keys(overrides).map(key => key.toLowerCase()));
  const env = { ...Object.fromEntries(Object.entries(inherited).filter(([key]) => !replaced.has(key.toLowerCase()))), ...overrides };
  return async (args: string[], cwd: string, patterns?: string[]): Promise<string> => {
    const { executable, argv, options } = managerInvocation({ file, env }, args, patterns);
    try {
      const { stdout, stderr } = await exec(executable, argv, {
        cwd, ...options, signal, maxBuffer: 16 * 1024 * 1024, timeout: 30000
      });
      if (manager === "pnpm" && args[0] === "config" && stderr.includes("The configuration is incomplete")) {
        throw new Error("Missing pnpm configuration dependencies.");
      }
      return stdout.trim();
    } catch (error) {
      if (manager === "npm" && args[0] === "pkg") {
        try {
          const report = JSON.parse((error as { stdout: string }).stdout);
          if (report?.error?.summary === "No workspaces found!") return "{}";
        } catch { /* Other errors must fail the inspection. */ }
      }
      throw new Error(`Could not read ${manager} settings with "${manager} ${args.join(" ")}" in ${cwd}.`);
    }
  };
}

export type ClientRegistries = {
  registry: string;
  defaultScope?: string;
  scopes: Map<string, string>;
  configuredScopes: Set<string>;
  prefixes: Map<string, string>;
  replaceRegistryHost: string;
};

type Origins = Map<string, string>;
function npmSettings(list: string, origins: Origins): Settings {
  let layer = "npm";
  const settings: Settings = {};
  // npm's JSON output silently omits registry URLs that contain credentials.
  // Its text view retains the destination and redacts sensitive URL components.
  for (const line of list.split(/\r?\n/)) {
    const heading = /^; "([^"]+)" (?:config )?from /.exec(line);
    if (heading) {
      if (heading[1] === "publishConfig") break;
      layer = ["project", "user", "global", "env", "builtin", "default", "cli"].includes(heading[1]) ? heading[1] : "npm";
    }
    if (line === "global = true" || line === 'location = "global"') throw new ClientRootError();
    const match = /^(registry|scope|replace-registry-host|@[^/:\s]+:registry) = (.+)$/.exec(line);
    if (!match) continue;
    origins.set(match[1], layer);
    try { settings[match[1]] = JSON.parse(match[2]); }
    catch { throw new Error("Could not read a registry setting from npm."); }
  }
  return settings;
}

export function clientRegistries(settings: Settings, manager: Manager): ClientRegistries {
  let registry = settings.registry;
  const scopes = new Map<string, string>();
  const prefixes = new Map<string, string>();
  for (const [key, value] of Object.entries(settings)) {
    if (key.startsWith("@") && key.endsWith(":registry") && typeof value === "string") scopes.set(key.slice(0, -9), value);
  }
  // pnpm can also flatten its built-in JSR mapping into @jsr:registry.
  const configuredScopes = new Set(manager === "pnpm" ? [] : scopes.keys());
  if (manager === "pnpm") {
    for (const [key, entry] of Object.entries(object(settings.namedRegistries))) {
      if (typeof entry === "string") prefixes.set(key, entry);
    }
    for (const [key, entry] of Object.entries(object(settings.registries))) {
      if (typeof entry === "string") {
        if (key === "default") registry = entry;
        else if (key.startsWith("@")) scopes.set(key, entry);
      } else {
        const { scopes: selectors, prefix } = object(entry);
        if (typeof prefix === "string") prefixes.set(prefix, key);
        if (Array.isArray(selectors)) for (const selector of selectors) {
          if (selector === "@") registry = key;
          else if (typeof selector === "string") scopes.set(selector, key);
        }
      }
    }
    for (const [scope, url] of scopes) {
      // The built-in JSR route matters when a dependency actually uses it.
      if (scope !== "@jsr" || url.replace(/\/$/, "") !== "https://npm.jsr.io") configuredScopes.add(scope);
    }
  }
  if (typeof registry !== "string" || !registry) throw new Error(`Could not determine the effective ${manager} registry.`);
  const scope = manager === "npm" && typeof settings.scope === "string" && settings.scope;
  return { registry, scopes, configuredScopes, prefixes,
    defaultScope: scope ? scope.replace(/^@?/, "@") : undefined,
    replaceRegistryHost: String(settings["replace-registry-host"] ?? "npmjs") };
}

export async function inspectClient(project: string, requested?: Manager, execution?: ClientExecution,
  batch?: { listedLock: true }) {
  if (!(await stat(project)).isDirectory()) throw new Error("The client project must be a directory.");
  const manager = requested ?? await detectManager(project);
  const run = clientCommand(manager, execution ?? { file: await findManager(manager), env: process.env });
  const npmConfig = (dir: string) => run(["config", "list", "--long", "--json=false", "--workspaces=false"], dir);
  let root = project;
  let npmList: string | undefined;
  if (manager === "npm") {
    let settingsAtProject: PromiseSettledResult<string> | undefined;
    if (batch?.listedLock) {
      // Only the directory of a trusted, already read lock is eligible. Keep
      // projects in order, but overlap the two read-only npm subprocesses.
      const [prefix, config] = await Promise.allSettled([run(["prefix"], project), npmConfig(project)]);
      if (prefix.status === "rejected") throw prefix.reason;
      root = prefix.value;
      settingsAtProject = config;
    } else root = await run(["prefix"], project);
    if (!path.isAbsolute(root)) throw new Error("npm did not return an absolute project root.");
    // npm redacts some directory names (including UUIDs) when printing its prefix.
    // Verify the corresponding real ancestor with npm before using it for file I/O.
    if (root.includes("***") && !await exists(root)) {
      const depth = root.split(path.sep).length;
      const candidate = [...ancestors(await realpath(project))].find(dir => dir.split(path.sep).length === depth);
      if (!candidate || path.relative(root, await run(["prefix", "--prefix", "."], candidate))) {
        throw new Error("Could not identify the project directory reported by npm.");
      }
      root = candidate;
    }
    // A global npm prefix can point at an entirely unrelated installation.
    // Verify the real ancestor before reading its settings or proposing writes.
    const actual = await realpath(project);
    const prefix = await realpath(root);
    if (![...ancestors(actual)].some(dir => path.relative(prefix, dir) === "")) throw new ClientRootError();
    // Workspace members can have a different (or invalid) project .npmrc.
    // Only consume output from the verified npm root.
    if (!path.relative(root, project) && settingsAtProject) {
      if (settingsAtProject.status === "rejected") throw settingsAtProject.reason;
      npmList = settingsAtProject.value;
    }
  } else {
    let nearestPackage: string | undefined;
    for (const dir of ancestors(project)) {
      if (await exists(path.join(dir, "pnpm-workspace.yaml"))) { root = dir; break; }
      if (!nearestPackage && await exists(path.join(dir, "package.json"))) root = nearestPackage = dir;
    }
  }
  const origins: Origins = new Map();
  const settings = manager === "npm"
    ? npmSettings(npmList ?? await npmConfig(root), origins)
    : parseObject(await run(["config", "list", "--json"], project), "pnpm config");
  const registries = clientRegistries(settings, manager);
  const manifestPath = path.join(root, "package.json");
  const manifestText = await readOptional(manifestPath);
  const manifest = manifestText === undefined ? {} : parseObject(manifestText, manifestPath);
  const manifests: { label: string; data: Manifest }[] = [{ label: manifestPath, data: manifest }];
  const projectDirs = [root];
  if (manager === "npm" && manifest.workspaces) {
    const workspaceFields = ["name", "dependencies", "devDependencies", "optionalDependencies", "peerDependencies"];
    const members = parseObject(await run(["pkg", "get", ...workspaceFields, "--workspaces", "--json"], root), "npm workspaces");
    for (const [name, value] of Object.entries(members)) manifests.push({ label: `workspace ${name}/package.json`, data: object(value) });
  }
  if (manager === "pnpm" && await exists(path.join(root, "pnpm-workspace.yaml"))) {
    // pnpm also returns built-in registries. Diagnose user-declared scopes even
    // when unused, and check built-in scopes when a dependency actually uses one.
    const file = path.join(root, "pnpm-workspace.yaml");
    let workspace: Settings;
    try { workspace = object(parseYaml(await readFile(file, "utf8"))); }
    catch { throw new Error(`Could not read ${file}.`); }
    const declared = clientRegistries({ registry: workspace.registry ?? "(unset)", registries: workspace.registries }, manager);
    if (declared.registry === registries.registry) origins.set("registry", "pnpm-workspace.yaml");
    for (const [scope, url] of declared.scopes) {
      registries.configuredScopes.add(scope);
      if (registries.scopes.get(scope) === url) origins.set(scope + ":registry", "pnpm-workspace.yaml");
    }
    // Even an offline pnpm 12 list installs config dependencies from the
    // store or fails on a fresh checkout. Let pnpm match the effective globs
    // without loading the workspace a second time. An omitted packages field
    // selects only the root, while an unconstrained recursive list selects all.
    const list = ["list", "--recursive", "--depth=-1", "--json"];
    let patterns: string[] | undefined;
    if (Object.keys(object(settings.configDependencies)).length && /^12\./.test(await run(["--version"], root))) {
      const globs = settings.packages ?? ["."];
      if (!Array.isArray(globs) || !globs.every(value => typeof value === "string" && value.trim())) {
        throw new Error("Invalid pnpm workspace packages.");
      }
      patterns = globs.length ? globs : ["."];
      list.push("--ignore-workspace");
    }
    const listing = await run(list, root, patterns);
    let members: unknown;
    try { members = JSON.parse(listing); } catch { /* Report without echoing raw output. */ }
    if (!Array.isArray(members)) throw new Error("pnpm did not return its workspace projects.");
    // pnpm may expand an 8.3 path or resolve a junction. Read each physical
    // project once while retaining the caller's spelling in diagnostics.
    const seen = new Set([await realpath(root)]);
    for (const member of members) {
      const dir = object(member).path;
      if (typeof dir !== "string") continue;
      const physical = await realpath(dir);
      if (seen.has(physical)) continue;
      seen.add(physical);
      projectDirs.push(dir);
      const label = path.join(dir, "package.json");
      const memberText = await readOptional(label);
      if (memberText !== undefined) manifests.push({ label, data: parseObject(memberText, label) });
    }
  }
  const ignoredConfigs: string[] = [];
  if (manager === "npm" && !path.relative(root, project).startsWith("..")) {
    for (const dir of ancestors(project)) {
      if (path.relative(root, dir) === "") break;
      const rc = path.join(dir, ".npmrc");
      if (await exists(rc)) ignoredConfigs.push(rc);
    }
  }
  const lockDir = settings.lockfileDir ?? settings["lockfile-dir"];
  const shared = settings.sharedWorkspaceLockfile ?? settings["shared-workspace-lockfile"];
  const lockDirs = manager === "pnpm" && typeof lockDir === "string" ? [path.resolve(root, lockDir)] :
    manager === "pnpm" && (shared === false || shared === "false") ? projectDirs : [root];
  if (manager === "pnpm") {
    const rc = await readOptional(path.join(root, ".npmrc"));
    for (const line of rc?.split(/\r?\n/) ?? []) {
      const match = /^\s*(registry|(@[^/:\s]+):registry)\s*=\s*(\S+)\s*$/.exec(line);
      if (!match) continue;
      const [, key, scope, url] = match;
      if (scope) registries.configuredScopes.add(scope);
      if (url === (scope ? registries.scopes.get(scope) : registries.registry) && !origins.has(key)) {
        origins.set(key, "project");
      }
    }
    for (const key of ["npm_config_registry", "pnpm_config_registry"]) {
      const value = Object.entries(execution?.env ?? process.env).find(([name]) => name.toLowerCase() === key)?.[1];
      if (value === registries.registry) origins.set("registry", key);
    }
  }
  const version = async () => run(["--version"], root);
  return { manager, root, registries, manifests, ignoredConfigs, lockDirs, settings, origins, version };
}

export type InspectedClient = Awaited<ReturnType<typeof inspectClient>>;
