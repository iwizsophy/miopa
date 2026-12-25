import { comparePin, registryRules } from "./registry-rules";
import { resolveAuthorizationHeader } from "./npmrc";
import { openOsvReader } from "./osv-store";
import { encodeMetadataRequestPath } from "./package-name";
import { registryMetadata } from "./registry-metadata";
import { checkMalware, checkReleaseAge, denylistBlock, publicNpm, securityPolicy } from "./security-policy";
import type { NpmConfig } from "./types";
import type { EffectiveOptions } from "./policy-document";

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
export async function openRegistryCheck(options: EffectiveOptions, npmConfig: NpmConfig, offline: boolean | "simulation") {
  const rules = await registryRules(options);
  const policy = securityPolicy(options.security);
  const times = new Map<string, Promise<unknown>>();
  type Reader = Awaited<ReturnType<typeof openOsvReader>>;
  let opening: Promise<Reader | undefined> | undefined;
  let reader: Reader | undefined;

  async function evaluate(name: string, version: string, source: URL | "local" | "GitHub Releases", lock?: { integrity?: string }): Promise<PolicyResult> {
    const checks: Record<string, string> = { Allowlist: "SKIP", Denylist: "SKIP", OSV: "SKIP", ReleaseAge: "SKIP" };
    const pass: PolicyResult = { status: "PASS", reason: "Registry policy allows this version.", checks };
    if (typeof source === "string") return { ...pass, reason: "Registry policy does not apply." };
    let warning: string | undefined;
    if (rules.enforced) {
      const rule = rules.match(name, version);
      checks.Allowlist = rule ? "PASS " + rule : "BLOCK no matching rule";
      if (!rule) return { status: "BLOCK", reason: "No matching allowlist rule.", checks };
      const pin = rules.pin(name, version);
      if (pin) {
        checks.Integrity = "PINNED " + pin + " (verified on download)";
        if (lock) {
          const match = comparePin(pin, lock.integrity);
          if (match === "conflict") {
            const reason = "Lockfile integrity conflicts with the approved pin.";
            checks.Integrity = "BLOCK " + reason;
            return { status: "BLOCK", reason, checks };
          }
          if (match === "unknown") {
            warning = "No comparable integrity in the lockfile. Miopa will verify the archive on download.";
            checks.Integrity = "WARN " + warning;
          } else checks.Integrity = "PASS lockfile matches the approved pin";
        }
      }
    }
    if (!publicNpm(source) || !policy) return warning ? { status: "WARN", reason: warning, checks } : pass;
    if (policy.denylist.size) {
      const denied = denylistBlock(policy, name, version);
      checks.Denylist = denied ? "BLOCK " + denied.message : "PASS";
      if (denied) return { status: "BLOCK", reason: denied.message, checks };
    }
    if (policy.malware) {
      opening ??= openOsvReader(policy.malware.maxAgeHours).catch(() => undefined);
      reader = await opening;
      const malware = checkMalware(policy, reader, name, version);
      if (malware.block) {
        const status = malware.block.status === 503 ? "ERROR" : "BLOCK";
        checks.OSV = status + " " + malware.block.message;
        return { status, reason: malware.block.message, checks };
      }
      checks.OSV = malware.warning ? "WARN " + malware.warning : "PASS";
      if (malware.warning) warning = warning ? warning + " " + malware.warning : malware.warning;
    }
    if (policy.minimumMs && policy.exceptions.has(name + "@" + version)) {
      checks.ReleaseAge = "SKIP exact exception";
    } else if (policy.minimumMs) {
      if (offline) {
        const reason = offline === "simulation"
          ? "Verify public npm release age with --check-npm after reviewing sources."
          : "Cannot verify release age offline.";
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
