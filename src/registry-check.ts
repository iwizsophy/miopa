import { archiveFailure, archiveMetadata, verifyRegistryArchive, type ArchiveLock } from "./check-registry-archive";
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
  status: "PASS" | "WARN" | "BLOCK" | "MISSING" | "ERROR";
  reason: string;
  checks: Record<string, string>;
};

// A single invocation shares a read-only OSV snapshot. Keep full package
// documents only for the active workers and nearby versions of the same name.
export async function openRegistryCheck(options: EffectiveOptions, npmConfig: NpmConfig, offline: boolean | "simulation",
  verifyArchives = false) {
  if (verifyArchives && offline) throw new Error("Archive verification requires an online check.");
  const rules = await registryRules(options);
  const policy = securityPolicy(options.security);
  const times = new Map<string, Promise<unknown>>();
  type Reader = Awaited<ReturnType<typeof openOsvReader>>;
  let opening: Promise<Reader | undefined> | undefined;
  let reader: Reader | undefined;

  const recent = new Map<string, ReturnType<typeof archiveMetadata>>();
  async function evaluate(name: string, version: string, source: URL | "local" | "GitHub Releases", lock?: ArchiveLock): Promise<PolicyResult> {
    let request: ReturnType<typeof archiveMetadata> | undefined;
    function metadata(registry: URL) {
      const key = registry.href + "\n" + name;
      request ??= recent.get(key) ?? archiveMetadata(registry, npmConfig, name, !!lock?.assigned, rules);
      recent.set(key, request);
      if (recent.size > 6) recent.delete(recent.keys().next().value!);
      return request;
    }
    const result = await evaluatePolicy(name, version, source, lock, metadata);
    if (!verifyArchives || typeof source === "string" || (result.status !== "PASS" && result.status !== "WARN")) return result;
    try {
      await verifyRegistryArchive(source, npmConfig, name, version, lock ?? {}, await metadata(source), rules);
      result.checks.Integrity = "PASS archive verified";
      result.reason = result.status === "PASS" ? "Registry archive verified." : "Registry archive verified. " + result.reason;
      return result;
    } catch (error) {
      const failure = archiveFailure(error);
      result.checks.Integrity = failure.status + " " + failure.reason;
      return { ...failure, checks: result.checks };
    }
  }

  async function evaluatePolicy(name: string, version: string, source: URL | "local" | "GitHub Releases",
    lock: ArchiveLock | undefined, metadata: (registry: URL) => ReturnType<typeof archiveMetadata>): Promise<PolicyResult> {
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
          if (match === "unknown" && !verifyArchives) {
            warning = "No comparable integrity in the lockfile. Miopa will verify the archive on download.";
            checks.Integrity = "WARN " + warning;
          } else if (match === "match") checks.Integrity = "PASS lockfile matches the approved pin";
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
        if (verifyArchives) time = (await metadata(source)).time;
        else {
          if (!times.has(key)) times.set(key, publicationTimes(source, npmConfig, name));
          time = await times.get(key);
        }
      } catch (error) {
        if (verifyArchives) {
          const failure = archiveFailure(error);
          checks.ReleaseAge = failure.status + " " + failure.reason;
          return { ...failure, checks };
        }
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
