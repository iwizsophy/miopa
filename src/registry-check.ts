import { advice, type CheckOutcome } from "./check-advice";
import { archiveFailure, archiveMetadata, verifyRegistryArchive, type ArchiveLock } from "./check-registry-archive";
import { comparePin, registryRules, type RegistryRules } from "./registry-rules";
import { archiveIntegrity } from "./lock-integrity";
import { resolveAuthorizationHeader } from "./npmrc";
import { openOsvReader } from "./osv-store";
import { encodeMetadataRequestPath } from "./package-name";
import { registryMetadata } from "./registry-metadata";
import { checkMalware, checkReleaseAge, denylistBlock, publicNpm, securityPolicy } from "./security-policy";
import type { NpmConfig } from "./types";
import type { EffectiveOptions } from "./policy-document";

async function publicationTimes(registry: URL, config: NpmConfig, name: string, stop?: AbortSignal): Promise<unknown> {
  const url = new URL(registry);
  url.pathname += encodeMetadataRequestPath(name).slice(1);
  const headers = new Headers({ accept: "application/json" });
  const auth = resolveAuthorizationHeader(config, url);
  if (auth) headers.set("authorization", auth);
  const timeout = AbortSignal.timeout(30_000);
  const signal = stop ? AbortSignal.any([stop, timeout]) : timeout;
  const response = await fetch(url, { method: "GET", headers, redirect: "error", signal });
  if (response.status !== 200 || response.headers.has("content-range")) {
    await response.body?.cancel();
    throw new Error("Registry metadata unavailable.");
  }
  return registryMetadata(await response.json(), name).time;
}

type PolicyResult = CheckOutcome<"PASS" | "WARN" | "BLOCK" | "MISSING" | "ERROR"> & {
  checks: Record<string, string>;
};

type Warning = ReturnType<typeof advice> & { reason: string };

// Keep earlier warnings visible even if a later check blocks the package.
// In particular, the release waiting period cannot resolve a malware alert.
function withWarnings(result: PolicyResult, warnings: Warning[], verified: boolean): PolicyResult {
  if (!warnings.length) return result;
  const details = warnings.map(warning => warning.reason).join(" ");
  // OSV runs after pin comparison. Show the malware response first.
  const suggestions = [...warnings].reverse().flatMap(warning => warning.suggestions);
  if (result.status === "PASS") {
    return { status: "WARN", checks: result.checks, reasonCode: warnings.at(-1)!.reasonCode,
      reason: verified ? result.reason + " " + details : details, suggestions };
  }
  return { ...result, reason: result.reason + " " + details, suggestions: [...suggestions, ...result.suggestions] };
}

// Each project shares a read-only OSV snapshot. Keep full package
// documents only for the active workers and nearby versions of the same name.
export async function openRegistryCheck(options: EffectiveOptions, npmConfig: NpmConfig, offline: boolean | "simulation",
  verifyArchives = false, preparedRules?: RegistryRules, signal?: AbortSignal) {
  if (verifyArchives && offline) throw new Error("Archive verification requires an online check.");
  const rules = preparedRules ?? await registryRules(options);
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
    const warnings: Warning[] = [];
    let result = await evaluatePolicy(name, version, source, lock, metadata, warnings);
    if (verifyArchives && typeof source !== "string" && result.status === "PASS") {
      try {
        await verifyRegistryArchive(source, npmConfig, name, version, lock ?? {}, await metadata(source), rules);
        result.checks.Integrity = "PASS archive verified";
        result.reason = "Registry archive verified.";
      } catch (error) {
        const failure = archiveFailure(error);
        result.checks.Integrity = failure.status + " " + failure.reason;
        result = { ...failure, checks: result.checks };
      }
    }
    return withWarnings(result, warnings, verifyArchives);
  }

  async function evaluatePolicy(name: string, version: string, source: URL | "local" | "GitHub Releases",
    lock: ArchiveLock | undefined, metadata: (registry: URL) => ReturnType<typeof archiveMetadata>,
    warnings: Warning[]): Promise<PolicyResult> {
    const checks: Record<string, string> = { Allowlist: "SKIP", Denylist: "SKIP", OSV: "SKIP", ReleaseAge: "SKIP" };
    const pass: PolicyResult = { status: "PASS", reason: "Registry policy allows this version.", checks };
    if (typeof source === "string") return { ...pass, reason: "Registry policy does not apply." };
    if (rules.enforced) {
      const rule = rules.match(name, version);
      checks.Allowlist = rule ? "PASS " + rule : "BLOCK no matching rule";
      if (!rule) return { status: "BLOCK", ...advice("ALLOWLIST_MISS"), reason: "No matching allowlist rule.", checks };
      const pin = rules.pin(name, version);
      if (pin) {
        checks.Integrity = "PINNED " + pin + " (verified on download)";
        if (lock) {
          const match = comparePin(pin, archiveIntegrity(lock.integrity));
          if (match === "conflict") {
            const reason = "Lockfile integrity conflicts with the approved pin.";
            checks.Integrity = "BLOCK " + reason;
            return { status: "BLOCK", ...advice("PIN_MISMATCH"), reason, checks };
          }
          if (match === "unknown" && !verifyArchives) {
            const reason = "No comparable integrity in the lockfile. Miopa will verify the archive on download.";
            warnings.push({ ...advice("PIN_UNCONFIRMED"), reason });
            checks.Integrity = "WARN " + reason;
          } else if (match === "match") checks.Integrity = "PASS lockfile matches the approved pin";
        }
      }
    }
    if (!publicNpm(source) || !policy) return pass;
    if (policy.denylist.size) {
      const denied = denylistBlock(policy, name, version);
      checks.Denylist = denied ? "BLOCK " + denied.message : "PASS";
      if (denied) return { status: "BLOCK", ...advice("DENYLIST_MATCH"), reason: denied.message, checks };
    }
    if (policy.malware) {
      opening ??= openOsvReader(policy.malware.maxAgeHours).catch(() => undefined);
      reader = await opening;
      const malware = checkMalware(policy, reader, name, version);
      if (malware.block) {
        const status = malware.block.status === 503 ? "ERROR" : "BLOCK";
        checks.OSV = status + " " + malware.block.message;
        return { status, ...advice(status === "ERROR" ? "OSV_UNAVAILABLE" : "OSV_MALWARE"), reason: malware.block.message, checks };
      }
      checks.OSV = malware.warning ? "WARN " + malware.warning : "PASS";
      if (malware.warning) warnings.push({ ...advice("OSV_MALWARE"), reason: malware.warning });
    }
    if (policy.minimumMs && policy.exceptions.has(name + "@" + version)) {
      checks.ReleaseAge = "SKIP exact exception";
    } else if (policy.minimumMs) {
      if (offline) {
        const reason = offline === "simulation"
          ? "Verify public npm release age with --check-npm after reviewing sources."
          : "Cannot verify release age offline.";
        checks.ReleaseAge = "ERROR " + reason;
        return { status: "ERROR", ...advice(offline === "simulation" ? "RELEASE_AGE_UNCONFIRMED" : "RELEASE_AGE_OFFLINE"),
          reason, checks };
      }
      const key = source.href + "\n" + name;
      let time: unknown;
      try {
        if (verifyArchives) time = (await metadata(source)).time;
        else {
          if (!times.has(key)) times.set(key, publicationTimes(source, npmConfig, name, signal));
          time = await times.get(key);
        }
      } catch (error) {
        if (verifyArchives) {
          const failure = archiveFailure(error);
          checks.ReleaseAge = failure.status + " " + failure.reason;
          return { ...failure, checks };
        }
        checks.ReleaseAge = "ERROR could not load registry metadata";
        return { status: "ERROR", ...advice("REGISTRY_UNAVAILABLE"), reason: "Could not load registry metadata.", checks };
      }
      const { block, remainingMs } = checkReleaseAge(policy, name, version, time, Date.now());
      if (block) {
        const minutes = Math.ceil((remainingMs ?? 0) / 60_000);
        const wait = minutes ? ` (${minutes} minute${minutes === 1 ? "" : "s"} remaining)` : "";
        checks.ReleaseAge = "BLOCK " + block.message + wait;
        return { status: "BLOCK", ...advice(minutes ? "RELEASE_TOO_NEW" : "RELEASE_TIME_UNKNOWN"), reason: block.message + wait, checks };
      }
      checks.ReleaseAge = "PASS";
    }
    return pass;
  }

  return { evaluate, close: () => reader?.close() };
}
