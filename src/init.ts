import { lstat, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { inspectionArgs } from "./inspection";
import { defaultConfigName, parseConfigFile } from "./config";
import { ClientRootError, inspectClient, type Manager } from "./doctor-client";
import { registryUrl } from "./client-routing";
import { policySource } from "./policy-source";

export const initUsage = "miopa init [--policy <owner/repo>] [--project <dir>] [--server-dir <dir>] [--manager npm|pnpm] [--write] [--json]";

async function exists(file: string) {
  try {
    if (!(await lstat(file)).isFile()) throw new Error();
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}

export async function runInit(args: string[], cwd: string) {
  const format = (report: object, lines: string[], exitCode: number) => ({
    lines: args.includes("--json") ? [JSON.stringify({ ...report, exitCode })] : lines, exitCode
  });
  let failure = initUsage;
  const written: string[] = [];
  try {
    const values = inspectionArgs(args, {
      project: { type: "string" }, "server-dir": { type: "string" }, policy: { type: "string" },
      manager: { type: "string" }, write: { type: "boolean" }, json: { type: "boolean" }
    });
    if ((values.manager && !["npm", "pnpm"].includes(values.manager)) ||
        Object.values(values).some(v => typeof v === "string" && !v.trim())) throw new Error();
    failure = "Use --policy owner/repo for a trusted GitHub repository.";
    const repository = values.policy && policySource({ repository: values.policy }).repository;
    failure = "Check --project, package.json, workspace settings and the installed npm or pnpm client.";
    const client = await inspectClient(path.resolve(cwd, values.project ?? "."), values.manager as Manager | undefined);
    const server = path.resolve(cwd, values["server-dir"] ?? client.root);
    const config = path.join(server, defaultConfigName);
    const rc = path.join(client.root, ".npmrc");
    failure = "Check the server directory, miopa.config.json and .npmrc. Only regular files are supported.";
    const configExists = await exists(config);
    const current = configExists ? parseConfigFile(await readFile(config, "utf8"), config) : {};
    const rcExists = await exists(rc);
    const host = current.host ?? "127.0.0.1";
    const port = current.port ?? 4873;
    failure = "Use a loopback host and a port between 1 and 65535 for local setup.";
    if (!["localhost", "127.0.0.1", "::1", "[::1]"].includes(host) ||
        !Number.isInteger(port) || port < 1 || port > 65535) throw new Error();
    const gate = new URL("http://" + (host === "::1" ? "[::1]" : host) + ":" + port + "/").href;
    const policy = repository ?? current.sharedPolicy?.repository;
    const settings = {
      ...(!configExists || current.mode && current.mode !== "enforce" ? { mode: "enforce" } : {}),
      ...(repository && repository !== current.sharedPolicy?.repository.toLowerCase()
        ? { sharedPolicy: { repository } } : {})
    };
    const serverFile = { path: config, exists: configExists,
      proposal: Object.keys(settings).length ? JSON.stringify(settings, null, 2) + "\n" : "" };
    const clientFile = { path: rc, exists: rcExists, proposal: rcExists && registryUrl(client.registries.registry).href === gate
      ? "" : "registry=" + gate + "\n" };
    failure = "Check the allowlist path. Use a regular file in the server directory.";
    const allowlist = path.resolve(server, current.allowlistPath ?? "miopa.allowlist.json");
    const listExists = await exists(allowlist);
    const listFile = { path: allowlist, exists: listExists, proposal: listExists ? "" : '{"packages":{}}\n' };
    const files = [serverFile, clientFile, listFile];
    const steps = [
      ...(policy ? ["For private GitHub access use gh auth login or a read-only GH_TOKEN in CI. Verify the repository and Contents access."] : []),
      "An empty local list grants no registry versions. Review shared grants and use miopa generate-allowlist --lockfile <path> for approved versions.",
      ...(rcExists && clientFile.proposal && server === client.root ?
        ["Preserve private registry mappings in the server configuration before changing a shared .npmrc."] : []),
      ...(client.ignoredConfigs.length ? ["npm ignores nested .npmrc files. Edit the workspace root."] : []),
      "Run miopa doctor --setup from the project with the same server directory. Check scope and environment overrides.",
      "Run miopa start in the server directory after review."
    ];
    const overrides = ["CONFIG", "HOST", "PORT", "ALLOWLIST", "MODE"].filter(k => process.env["MIOPA_" + k] !== undefined);
    if (overrides.length) steps.unshift("Review environment overrides before setup: " + overrides.map(k => "MIOPA_" + k).join(", "));
    const blocked = values.write && (files.some(f => f.exists) || !!overrides.length);
    if (blocked) steps.unshift("No files written. --write requires three new files and no conflicting environment overrides.");
    else if (values.write) {
      // Create the client route last. A concurrent creator wins and its file is never replaced.
      failure = "Could not create all files. Check permissions and review any files already created.";
      for (const file of [listFile, serverFile, clientFile]) {
        await writeFile(file.path, file.proposal, { flag: "wx", mode: 0o600 });
        written.push(file.path);
      }
    }
    const lines = [
      (written.length ? "Created" : "Preview only") + " for " + client.manager + " in " + client.root,
      ...files.flatMap(f => [(f.exists ? f.proposal ? "Review changes to " : "Keep " : "New ") + f.path,
        ...(f.proposal ? [f.proposal.trimEnd()] : [])]), ...steps
    ];
    return format({ manager: client.manager, root: client.root, files, written, steps }, lines, blocked ? 1 : 0);
  } catch (error) {
    if (error instanceof ClientRootError) failure = error.message;
    return format({ error: failure, written }, [failure, ...written.map(file => "Created " + file)], 2);
  }
}
