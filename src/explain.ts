import semver from "semver";
import { cachedOptions } from "./policy-store";
import { eligibleRelease } from "./github-release-policy";
import { resolveStartCommandOptions } from "./config";
import { resolveRegistryForPackage } from "./npmrc";
import { isInstallablePackageName } from "./package-name";
import { loadRegistryRouting, matchPackageSource } from "./package-sources";
import { openRegistryCheck } from "./registry-check";

export const explainUsage = "miopa explain <name@version> [start options]";

export async function runExplain(args: string[], cwd: string) {
  const [spec = "", ...flags] = args;
  const at = spec.lastIndexOf("@");
  const name = spec.slice(0, at).toLowerCase();
  const version = spec.slice(at + 1);
  if (at < 1 || !isInstallablePackageName(name) || version.trim() !== version ||
      semver.valid(version) !== version.split("+", 1)[0]) throw new Error(explainUsage);

  const options = await cachedOptions(await resolveStartCommandOptions(flags, cwd));
  const routing = await loadRegistryRouting(options);
  const assigned = matchPackageSource(routing.packageSources, name);
  const source = assigned === "local" ? (routing.releases.has(name) ? "GitHub Releases" : "local")
    : (assigned instanceof URL ? assigned : resolveRegistryForPackage(routing.npmConfig, name));

  // Explain policy only. Never sync GitHub releases or start a server.
  const registryCheck = await openRegistryCheck(options, routing.npmConfig, false);
  try {
    const { status, checks } = await registryCheck.evaluate(name, version, source);
    const release = routing.releases.get(name);
    const suspension = options.suspendedVersions?.[name]?.[version];
    if (suspension) checks.Suspension = "BLOCK " + suspension.reason;
    const outside = !suspension && release && options.sharedReleaseNames?.has(name) && !eligibleRelease(release, version);
    if (outside) checks.GitHub = "BLOCK Version outside the shared GitHub release policy.";
    const result = suspension || outside ? "BLOCK" : status === "PASS" || status === "WARN" ? "ALLOW" : status;
    const fields = {
      Package: name + "@" + version,
      Source: typeof source === "string" ? source : source.origin,
      ...(options.policyRevision && { Policy: "revision " + options.policyRevision }),
      ...checks, Result: result
    };
    return {
      exitCode: result === "ALLOW" ? 0 : result === "BLOCK" ? 1 : 2,
      lines: Object.entries(fields).map(([key, value]) => key.padEnd(13) + value)
    };
  } finally { registryCheck.close(); }
}
