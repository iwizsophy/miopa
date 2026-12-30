import path from "node:path";
import { lstat, readFile, stat } from "node:fs/promises";

import { validateUnreserve } from "./name-reservations";
import { parsePolicyJson } from "./policy-json";
import { policySource } from "./policy-source";
import { cachedOptions } from "./policy-store";
import type { EffectiveOptions } from "./policy-document";
import { securityPolicy } from "./security-policy";
import type { MiopaMode, GenerateAllowlistCommandOptions, StartCommandOptions } from "./types";

export const defaultConfigName = "miopa.config.json";

async function present(file: string): Promise<boolean> {
  try {
    await lstat(file);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}

type ParsedArgs = Record<string, string | boolean | undefined>;

type ConfigFile = Partial<{
  unreserve: string[];
  sharedPolicy: StartCommandOptions["sharedPolicy"];
  security: StartCommandOptions["security"];
  githubReleases: StartCommandOptions["githubReleases"];
  allowlistPath: string;
  exposeRequestIdHeader: boolean;
  host: string;
  localDir: string;
  logFilePath: string;
  mode: MiopaMode;
  packageSources: Record<string, string>;
  port: number;
  upstreamRegistry: string;
}>;

const configTypes = {
  unreserve: "object",
  sharedPolicy: "object",
  security: "object",
  githubReleases: "object",
  allowlistPath: "string", exposeRequestIdHeader: "boolean", host: "string", localDir: "string",
  logFilePath: "string", mode: "string", packageSources: "object", port: "number", upstreamRegistry: "string"
} satisfies Record<keyof ConfigFile, string>;

function parseBoolean(value: string | boolean | undefined, defaultValue = false): boolean {
  if (typeof value === "boolean") {
    return value;
  }

  if (typeof value === "string") {
    if (/^(true|false)$/i.test(value)) return value.toLowerCase() === "true";
    throw new Error("--expose-request-id-header requires true or false.");
  }

  return defaultValue;
}

function parseNumber(value: string | undefined, defaultValue: number): number {
  if (!value) {
    return defaultValue;
  }

  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed <= 0 || parsed > 65535) {
    throw new Error(`Invalid numeric value: ${value}`);
  }

  return parsed;
}

function parseArgs(args: string[], allowed: string[]): ParsedArgs {
  const parsed: ParsedArgs = Object.create(null);
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    const equals = arg.indexOf("=");
    const key = arg.slice(2, equals < 0 ? undefined : equals);
    if (!arg.startsWith("--") || !allowed.includes(key)) throw new Error("Unknown command argument. See miopa help.");
    if (Object.hasOwn(parsed, key)) throw new Error(`Duplicate --${key} option.`);
    if (key === "plan" || key === "json") {
      if (equals >= 0) throw new Error("Unexpected value on a boolean option.");
      parsed[key] = true;
      continue;
    }
    let value = equals < 0 ? undefined : arg.slice(equals + 1);
    if (value === undefined && args[index + 1] !== undefined && !args[index + 1].startsWith("--")) value = args[++index];
    if (value === undefined && key === "expose-request-id-header") parsed[key] = true;
    else if (!value?.trim()) {
      if (key === "local-dir") throw new Error("--local-dir requires a directory path.");
      throw new Error(`--${key} requires a value.`);
    } else {
      parsed[key] = value;
    }
  }

  return parsed;
}

async function readConfigFile(configPath: string, required: boolean): Promise<ConfigFile> {
  // Only an absent default is optional. A dangling symlink must fail on read.
  if (!required && !(await present(configPath))) return {};
  return parseConfigFile(await readFile(configPath, "utf8"), configPath);
}

export function parseConfigFile(text: string, configPath: string): ConfigFile {
  try {
    const config = parsePolicyJson(text.replace(/^\uFEFF/, ""));
    if (!config || typeof config !== "object" || Array.isArray(config)) throw new Error(`Expected an object in ${configPath}.`);
    for (const [key, value] of Object.entries(config)) {
      if (!Object.hasOwn(configTypes, key)) throw new Error(`Unknown setting in ${configPath}: ${key}.`);
      if (value === null || Array.isArray(value) !== (key === "unreserve") || typeof value !== configTypes[key as keyof ConfigFile] ||
          (typeof value === "string" && !value.trim())) {
        if (key === "localDir") throw new Error("--local-dir requires a directory path.");
        throw new Error(`Invalid ${key} in ${configPath}.`);
      }
    }
    const source = (config as ConfigFile).sharedPolicy;
    if (source !== undefined) policySource(source);
    validateUnreserve(config as ConfigFile);
    securityPolicy((config as ConfigFile).security);
    return config as ConfigFile;
  } catch (error) {
    if (error instanceof SyntaxError) throw new SyntaxError(`Invalid JSON in ${configPath}.`);
    throw error;
  }
}

function getString(
  cliValue: string | boolean | undefined,
  envValue: string | undefined,
  configValue: string | undefined,
  fallback: string | undefined
): string | undefined {
  if (typeof cliValue === "string") {
    return cliValue;
  }

  return envValue ?? configValue ?? fallback;
}

// Diagnostics can be run in a client project. Keep its input paths separate
// from the directory that supplies the server's .npmrc and relative settings.
type InspectionPaths = { "server-dir"?: string; config?: string };

export async function resolveInspectionOptions(cwd: string, values: InspectionPaths, defaultRoot = cwd): Promise<EffectiveOptions> {
  return cachedOptions(await resolveInspectionBase(cwd, values, defaultRoot));
}

export async function resolveInspectionBase(cwd: string, values: InspectionPaths, defaultRoot = cwd) {
  const explicit = values.config ?? process.env.MIOPA_CONFIG;
  if (explicit !== undefined && !explicit.trim()) throw new Error("--config requires a file path.");
  const directory = values["server-dir"] && path.resolve(cwd, values["server-dir"]);
  const config = explicit && path.resolve(directory || cwd, explicit);
  const server = directory || (config ? path.dirname(config) : defaultRoot);
  // An optional config may be absent inside a real directory. A missing
  // server root must never turn into an empty plan or a default route.
  if (!(await stat(server)).isDirectory()) throw new Error("Expected a server directory.");
  return resolveStartCommandOptions(config ? ["--config", config] : [], server);
}

export async function resolveStartCommandOptions(
  args: string[],
  cwd: string
): Promise<StartCommandOptions> {
  const options = ["mode", "allowlist", "host", "port", "local-dir", "log-file", "config", "upstream-registry", "expose-request-id-header"];
  const parsed = parseArgs(args, options);
  const explicitConfig = getString(parsed.config, process.env.MIOPA_CONFIG, undefined, undefined);
  if (explicitConfig !== undefined && !explicitConfig.trim()) {
    throw new Error("--config requires a file path.");
  }
  const configPath = path.resolve(cwd, explicitConfig ?? defaultConfigName);
  const configFile = await readConfigFile(configPath, explicitConfig !== undefined);

  const mode = getString(parsed.mode, process.env.MIOPA_MODE, configFile.mode, "enforce");
  if (mode !== "record" && mode !== "enforce" && mode !== "through") {
    throw new Error(`--mode must be "record", "enforce", or "through".`);
  }

  const allowlistPath = getString(
    parsed.allowlist,
    process.env.MIOPA_ALLOWLIST,
    configFile.allowlistPath,
    "./miopa.allowlist.json"
  );
  const localDir = getString(parsed["local-dir"], process.env.MIOPA_LOCAL_DIR, configFile.localDir, undefined);
  if (localDir !== undefined && !localDir.trim()) {
    throw new Error("--local-dir requires a directory path.");
  }

  return {
    allowlistPath:
      mode === "record" && !allowlistPath
        ? undefined
        : allowlistPath
          ? path.resolve(cwd, allowlistPath)
          : undefined,
    configPath,
    cwd,
    exposeRequestIdHeader: parseBoolean(
      parsed["expose-request-id-header"],
      parseBoolean(
        process.env.MIOPA_EXPOSE_REQUEST_ID_HEADER,
        configFile.exposeRequestIdHeader ?? false
      )
    ),
    host: getString(parsed.host, process.env.MIOPA_HOST, configFile.host, "127.0.0.1")!,
    localDir: localDir === undefined ? undefined : path.resolve(cwd, localDir),
    logFilePath: getString(
      parsed["log-file"],
      process.env.MIOPA_LOG_FILE,
      configFile.logFilePath,
      undefined
    )
      ? path.resolve(
          cwd,
          getString(
            parsed["log-file"],
            process.env.MIOPA_LOG_FILE,
            configFile.logFilePath,
            undefined
          )!
        )
      : undefined,
    mode,
    security: configFile.security,
    sharedPolicy: configFile.sharedPolicy,
    unreserve: configFile.unreserve,
    githubReleases: configFile.githubReleases,
    packageSources: configFile.packageSources,
    port: parseNumber(
      getString(
        parsed.port,
        process.env.MIOPA_PORT,
        configFile.port?.toString(),
        "4873"
      ),
      4873
    ),
    upstreamRegistry: getString(
      parsed["upstream-registry"],
      process.env.MIOPA_UPSTREAM_REGISTRY,
      configFile.upstreamRegistry,
      undefined
    )
  };
}

export function resolveGenerateAllowlistCommandOptions(
  args: string[],
  cwd: string
): GenerateAllowlistCommandOptions {
  const options = ["logs", "lockfile", "projects", "out", "plan", "apply", "json", "server-dir", "config", "policy-file"];
  const parsed = parseArgs(args, options);
  const reviewing = parsed.plan || parsed.apply;
  if ((parsed.plan && parsed.apply) || (parsed.apply && !/^sha256:[0-9a-f]{64}$/.test(String(parsed.apply))) ||
      (!reviewing && (parsed.json || parsed["server-dir"] || parsed.config || parsed["policy-file"]))) {
    throw new Error("Choose --plan or --apply <planId> for a reviewed update.");
  }
  const cliLogsPath = getString(parsed.logs, process.env.MIOPA_LOGS, undefined, undefined);
  const lockfilePath = getString(
    parsed.lockfile,
    process.env.MIOPA_LOCKFILE,
    undefined,
    undefined
  );
  const projects = parsed.projects as string | undefined;
  if (projects && (!reviewing || cliLogsPath || lockfilePath)) {
    throw new Error("Use --projects with --plan or --apply and without --logs or --lockfile.");
  }
  const outPath = getString(
    parsed.out,
    process.env.MIOPA_OUT,
    undefined,
    "./miopa.allowlist.json"
  );

  return {
    cwd,
    logsPath: cliLogsPath
      ? path.resolve(cwd, cliLogsPath)
      : lockfilePath || projects
        ? undefined
        : path.resolve(cwd, "./miopa.log.jsonl"),
    lockfilePath: lockfilePath ? path.resolve(cwd, lockfilePath) : undefined,
    ...(projects && { projectsPath: path.resolve(cwd, projects) }),
    outPath: path.resolve(cwd, outPath!),
    ...(reviewing && {
      plan: !!parsed.plan, apply: parsed.apply as string | undefined, json: !!parsed.json,
      serverDir: parsed["server-dir"] as string | undefined, config: parsed.config as string | undefined,
      policyFile: parsed["policy-file"] as string | undefined
    })
  };
}
