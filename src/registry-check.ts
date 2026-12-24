import { evaluatePackageVersion, loadAllowlist } from "./allowlist";
import { resolveAuthorizationHeader } from "./npmrc";
import { openOsvReader } from "./osv-store";
import { encodeMetadataRequestPath } from "./package-name";
import { registryMetadata } from "./registry-metadata";
import { checkMalware, checkReleaseAge, denylistBlock, publicNpm, securityPolicy } from "./security-policy";
import type { NpmConfig, StartCommandOptions } from "./types";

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

type PolicyResult = {
  status: "PASS" | "WARN" | "BLOCK" | "ERROR";
  reason: string;
  checks: Record<string, string>;
};

// A single invocation shares a read-only OSV snapshot and one metadata lookup per package and registry.
export async function openRegistryCheck(options: StartCommandOptions, npmConfig: NpmConfig, offline: boolean) {
  if (options.mode === "enforce" && !options.allowlistPath) {
    throw new Error("Enforce mode requires a readable allowlist file.");
  }
  // Start requires a valid file even when this particular version is local.
  const allowlist = options.mode === "enforce" ? await loadAllowlist(options.allowlistPath!) : undefined;
  const policy = securityPolicy(options.security);
  const times = new Map<string, Promise<unknown>>();
  type Reader = Awaited<ReturnType<typeof openOsvReader>>;
  let opening: Promise<Reader | undefined> | undefined;
  let reader: Reader | undefined;

  async function evaluate(name: string, version: string, source: URL | "local" | "GitHub Releases"): Promise<PolicyResult> {
    const checks = { Allowlist: "SKIP", Denylist: "SKIP", OSV: "SKIP", ReleaseAge: "SKIP" };
    const pass: PolicyResult = { status: "PASS", reason: "Registry policy allows this version.", checks };
    if (typeof source === "string") return { ...pass, reason: "Registry policy does not apply." };
    if (allowlist) {
      const allow = evaluatePackageVersion(allowlist, name, version);
      checks.Allowlist = allow.allowed ? "PASS " + allow.matchedRule : "BLOCK no matching rule";
      if (!allow.allowed) return { status: "BLOCK", reason: "No matching allowlist rule.", checks };
    }
    if (!publicNpm(source) || !policy) return pass;
    if (policy.denylist.size) {
      const denied = denylistBlock(policy, name, version);
      checks.Denylist = denied ? "BLOCK " + denied.message : "PASS";
      if (denied) return { status: "BLOCK", reason: denied.message, checks };
    }
    let warning: string | undefined;
    if (policy.malware) {
      opening ??= openOsvReader(policy.malware.maxAgeHours).catch(() => undefined);
      reader = await opening;
      const malware = checkMalware(policy, reader, name, version);
      if (malware.block) {
        const status = malware.block.status === 503 ? "ERROR" : "BLOCK";
        checks.OSV = status + " " + malware.block.message;
        return { status, reason: malware.block.message, checks };
      }
      warning = malware.warning;
      checks.OSV = warning ? "WARN " + warning : "PASS";
    }
    if (policy.minimumMs && policy.exceptions.has(name + "@" + version)) {
      checks.ReleaseAge = "SKIP exact exception";
    } else if (policy.minimumMs) {
      if (offline) {
        const reason = "Cannot verify release age offline.";
        checks.ReleaseAge = "ERROR " + reason;
        return { status: "ERROR", reason, checks };
      }
      const key = source.href + "\n" + name;
      let time: unknown;
      try {
        if (!times.has(key)) times.set(key, publicationTimes(source, npmConfig, name));
        time = await times.get(key);
      } catch {
        checks.ReleaseAge = "ERROR could not load registry metadata";
        return { status: "ERROR", reason: "Could not load registry metadata.", checks };
      }
      const { block, remainingMs } = checkReleaseAge(policy, name, version, time, Date.now());
      if (block) {
        const minutes = Math.ceil((remainingMs ?? 0) / 60_000);
        const wait = minutes ? ` (${minutes} minute${minutes === 1 ? "" : "s"} remaining)` : "";
        checks.ReleaseAge = "BLOCK " + block.message + wait;
        return { status: "BLOCK", reason: block.message + wait, checks };
      }
      checks.ReleaseAge = "PASS";
    }
    return warning ? { status: "WARN", reason: warning, checks } : pass;
  }

  return { evaluate, close: () => reader?.close() };
}
