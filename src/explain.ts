import semver from "semver";
import { evaluatePackageVersion, loadAllowlist } from "./allowlist";
import { resolveStartCommandOptions } from "./config";
import { loadLocalPackages } from "./local-packages";
import { resolveAuthorizationHeader, resolveRegistryForPackage } from "./npmrc";
import { registryMetadata } from "./registry-metadata";
import { openOsvReader } from "./osv-store";
import { encodeMetadataRequestPath, isInstallablePackageName } from "./package-name";
import { loadRegistryRouting, matchPackageSource } from "./package-sources";
import { checkMalware, checkReleaseAge, denylistBlock, publicNpm, securityPolicy } from "./security-policy";
import type { NpmConfig } from "./types";

export const explainUsage = "miopa explain <name@version> [start options]";

async function publicationTimes(registry: URL, config: NpmConfig, name: string): Promise<unknown> {
  const url = new URL(registry);
  url.pathname += encodeMetadataRequestPath(name).slice(1);
  const headers = new Headers({ accept: "application/json" });
  const auth = resolveAuthorizationHeader(config, url);
  if (auth) headers.set("authorization", auth);
  const response = await fetch(url, { method: "GET", headers, redirect: "error", signal: AbortSignal.timeout(30_000) });
  if (response.status !== 200 || response.headers.has("content-range")) {
    await response.body?.cancel();
    throw new Error("Registry metadata unavailable.");
  }
  return registryMetadata(await response.json(), name).time;
}

export async function runExplain(args: string[], cwd: string) {
  const [spec = "", ...flags] = args;
  const at = spec.lastIndexOf("@");
  const name = spec.slice(0, at).toLowerCase();
  const version = spec.slice(at + 1);
  if (at < 1 || !isInstallablePackageName(name) || version.trim() !== version ||
      semver.valid(version) !== version.split("+", 1)[0]) throw new Error(explainUsage);

  const options = await resolveStartCommandOptions(flags, cwd);
  const routing = await loadRegistryRouting(options);
  const assigned = matchPackageSource(routing.packageSources, name);
  const local = assigned === "local" || (!assigned && options.localDir &&
    (await loadLocalPackages(options.localDir, { directory: routing.importDirectory, archives: routing.imports })).byName.get(name)?.has(version));
  const source = local ? (routing.releases.has(name) ? "GitHub Releases" : "local")
    : (assigned instanceof URL ? assigned : resolveRegistryForPackage(routing.npmConfig, name));
  const checks = {
    Package: name + "@" + version,
    Source: typeof source === "string" ? source : source.origin,
    Allowlist: "SKIP", Denylist: "SKIP", OSV: "SKIP", ReleaseAge: "SKIP"
  };
  function report(result: "ALLOW" | "BLOCK" | "ERROR") {
    return {
      exitCode: result === "ALLOW" ? 0 : result === "BLOCK" ? 1 : 2,
      lines: Object.entries({ ...checks, Result: result }).map(([key, value]) => key.padEnd(13) + value)
    };
  }

  // Explain policy only. In particular, never sync GitHub releases or start a server.
  if (options.mode === "enforce" && !options.allowlistPath) {
    throw new Error("Enforce mode requires a readable allowlist file.");
  }
  // Start requires a valid file even when this particular version is local.
  const allowlist = options.mode === "enforce" ? await loadAllowlist(options.allowlistPath!) : undefined;
  if (typeof source === "string") return report("ALLOW");
  if (allowlist) {
    const allow = evaluatePackageVersion(allowlist, name, version);
    checks.Allowlist = allow.allowed ? "PASS " + allow.matchedRule : "BLOCK no matching rule";
    if (!allow.allowed) return report("BLOCK");
  }
  const policy = securityPolicy(options.security);
  if (!publicNpm(source) || !policy) return report("ALLOW");
  if (policy.denylist.size) {
    const denied = denylistBlock(policy, name, version);
    checks.Denylist = denied ? "BLOCK " + denied.message : "PASS";
    if (denied) return report("BLOCK");
  }
  if (policy.malware) {
    const reader = await openOsvReader(policy.malware.maxAgeHours).catch(() => undefined);
    try {
      const { block, warning } = checkMalware(policy, reader, name, version);
      if (block) {
        const status = block.status === 503 ? "ERROR" : "BLOCK";
        checks.OSV = status + " " + block.message;
        return report(status);
      }
      checks.OSV = warning ? "WARN " + warning : "PASS";
    } finally { reader?.close(); }
  }
  if (policy.minimumMs) {
    if (policy.exceptions.has(checks.Package)) {
      checks.ReleaseAge = "SKIP exact exception";
    } else {
      let time: unknown;
      try { time = await publicationTimes(source, routing.npmConfig, name); }
      catch {
        checks.ReleaseAge = "ERROR could not load registry metadata";
        return report("ERROR");
      }
      const { block, remainingMs } = checkReleaseAge(policy, name, version, time, Date.now());
      if (block) {
        const minutes = Math.ceil((remainingMs ?? 0) / 60_000);
        const wait = minutes ? ` (${minutes} minute${minutes === 1 ? "" : "s"} remaining)` : "";
        checks.ReleaseAge = "BLOCK " + block.message + wait;
        return report("BLOCK");
      }
      checks.ReleaseAge = "PASS";
    }
  }
  return report("ALLOW");
}
