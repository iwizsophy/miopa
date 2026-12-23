import { createReadStream } from "node:fs";
import { stat } from "node:fs/promises";
import path from "node:path";
import { createInterface } from "node:readline";
import { parseArgs } from "node:util";
import semver from "semver";

import { resolveInspectionOptions } from "./config";
import { openOsvReader } from "./osv-store";
import { isRegistryPackageName } from "./package-name";
import { loadRegistryRouting } from "./package-sources";
import { scanLockfile } from "./scan-lockfile";
import { publicNpm } from "./security-policy";
import type { AuditEvent } from "./types";

export const scanUsage = "miopa scan [--history] [--logs <path>] [--lockfile <path>] [--server-dir <dir>] [--config <path>]";

function inputs(args: string[]) {
  const { values, tokens } = parseArgs({
    args, tokens: true,
    options: {
      history: { type: "boolean" }, logs: { type: "string" }, lockfile: { type: "string" },
      "server-dir": { type: "string" }, config: { type: "string" }
    }
  });
  const seen = new Set<string>();
  for (const token of tokens) {
    if (token.kind !== "option" || seen.has(token.name) || token.value?.trim() === "") throw new Error(scanUsage);
    seen.add(token.name);
  }
  if (!values.history && !values.logs && !values.lockfile) throw new Error(scanUsage);
  return values;
}

const events = new Set<AuditEvent["event"]>([
  "metadata_allowed", "metadata_blocked", "tarball_allowed", "tarball_head", "tarball_blocked", "source_blocked", "passthrough"
]);

async function scanLogs(file: string, add: (name: string, version: string) => void) {
  const input = createReadStream(file, { encoding: "utf8" });
  const lines = createInterface({ input, crlfDelay: Infinity });
  let line = 0;
  try {
    for await (const raw of lines) {
      line++;
      if (!raw.trim()) continue;
      try {
        const event: Partial<AuditEvent> = JSON.parse(raw.trim());
        if (!event?.event || !events.has(event.event)) throw new Error();
        if (event.event !== "tarball_allowed") continue;
        if (event.mode !== undefined && !["through", "record", "enforce"].includes(event.mode)) throw new Error();
        const status = event.statusCode === undefined ? 200 : event.statusCode;
        if (!Number.isInteger(status) || status < 100 || status > 599) throw new Error();
        if (event.mode === "through" || event.upstream === "local" || status !== 200) continue;
        // Legacy logs have only the final archive origin (sometimes a CDN).
        const origin = event.registryOrigin === undefined ? event.upstream : event.registryOrigin;
        if (typeof origin !== "string") throw new Error();
        const registry = new URL(origin);
        if (!["http:", "https:"].includes(registry.protocol)) throw new Error();
        if (!publicNpm(registry)) continue;
        if (!event.package || !event.version) throw new Error();
        add(event.package, event.version);
      } catch {
        throw new Error(`Invalid Miopa audit log at line ${line}.`);
      }
    }
  } finally { input.destroy(); }
}

type Input = "history" | "logs" | "lockfile";

export async function runScan(args: string[], cwd: string) {
  const values = inputs(args);
  const options = await resolveInspectionOptions(cwd, values);
  if (values["server-dir"] && !(await stat(options.cwd)).isDirectory()) throw new Error("Invalid server directory.");
  const releases = new Map<string, Set<Input>>();
  function collect(input: Input) {
    return (name: string, version: string) => {
      if (!isRegistryPackageName(name) || typeof version !== "string" || version.trim() !== version ||
          semver.valid(version) !== version.split("+", 1)[0]) {
        throw new Error(`Invalid package or version in ${input}.`);
      }
      const spec = name.toLowerCase() + "@" + version;
      const sources = releases.get(spec) ?? new Set<Input>();
      sources.add(input);
      releases.set(spec, sources);
    };
  }
  if (values.logs) await scanLogs(path.resolve(cwd, values.logs), collect("logs"));
  if (values.lockfile) {
    const routing = await loadRegistryRouting(options);
    await scanLockfile(path.resolve(cwd, values.lockfile), routing, collect("lockfile"));
  }

  // Read all inputs before pinning a SQLite snapshot. Never hold a read
  // transaction open while parsing a large audit log or lockfile.
  const reader = await openOsvReader(options.security?.malware?.maxAgeHours ?? 24).catch(() => undefined);
  if (!reader) throw new Error("No current OSV database. Run miopa update-osv.");
  try {
    if (values.history) {
      const add = collect("history");
      for (const entry of reader.history()) add(entry.name, entry.version);
    }
    const lines: string[] = [];
    for (const spec of [...releases.keys()].sort()) {
      const at = spec.lastIndexOf("@");
      const reports = reader.findAll(spec.slice(0, at), spec.slice(at + 1));
      if (reports.length) {
        lines.push(`MATCH ${spec} ${reports.join(", ")} [${[...releases.get(spec)!].join(", ")}]`);
      }
    }
    const count = lines.length;
    lines.push(`Checked ${releases.size} public npm ${releases.size === 1 ? "version" : "versions"}. Known malware matches: ${count}.`);
    return { exitCode: count ? 1 : 0, lines };
  } finally { reader.close(); }
}
