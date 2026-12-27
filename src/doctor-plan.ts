import path from "node:path";
import type { InspectedClient } from "./doctor-client";
import { registryScope } from "./client-routing";
import { isRegistryPackageName } from "./package-name";

const guidance = {
  REGISTRY: "The effective registry bypasses Miopa. Check scope overrides before changing the default.",
  PREFIX: "An explicit registry or pnpm prefix takes precedence. Review the selector and its registry mapping.",
  GIT: "A direct Git reference bypasses registry settings. Review the source and use a registry version when available.",
  URL: "A direct URL bypasses registry settings. Review the source and use a registry version when available.",
  LOCK: "The locked archive points outside Miopa. Review the source and regenerate the lockfile through Miopa.",
  HOST: "Inspect replace-registry-host and confirm how this npm version rewrites the locked URL.",
  ARCHIVE: "Review the locked archive path against the assigned source. Regenerate and review the lockfile.",
  ALIAS: "The alias and target have different source assignments. Check both names in packageSources.",
  SPEC: "Review the dependency selector, override or archive location manually."
};

export type RouteFinding = {
  severity: "BYPASS" | "REVIEW";
  code: keyof typeof guidance;
  package?: string;
  from?: string;
  suggestion: string;
  key?: string;
  origin?: string;
};

export function routeFinding(client: InspectedClient, severity: RouteFinding["severity"], code: RouteFinding["code"],
  name?: string, from?: string, rewritten = false): RouteFinding {
  if (name && !isRegistryPackageName(name.replace(/\/\*$/, "/package"))) throw new Error();
  const result: RouteFinding = { severity, code, package: name || undefined, from, suggestion: guidance[code] };
  if (rewritten) {
    result.suggestion = "npm uses the default registry for this locked URL because of replace-registry-host. Check registry even if the scoped route is correct.";
  }
  if (code === "REGISTRY" || rewritten) {
    const scope = rewritten ? undefined : registryScope(client.registries, name ?? "");
    if (scope && !isRegistryPackageName(scope + "/package")) throw new Error();
    result.key = scope ? scope + ":registry" : "registry";
    result.origin = client.origins.get(result.key) ?? "effective " + client.manager + " config";
  }
  return result;
}

function change(client: InspectedClient, key: string, origin: string, gate: string) {
  const scope = key === "registry" ? undefined : key.slice(0, -9);
  if (origin === "--registry") return { key, origin, target: origin, proposal: "--registry " + gate };
  if (origin === "env" || origin.endsWith("_config_registry")) {
    const target = origin === "env" ? "npm_config_" + key : origin;
    return { key, origin, target, proposal: target + "=" + gate };
  }
  if (origin === "pnpm-workspace.yaml") {
    const target = path.join(client.root, origin);
    return { key, origin, target, proposal: "Set registries for " + (scope ?? "default") + " to " + gate };
  }
  return { key, origin, target: path.join(client.root, ".npmrc"), proposal: key + "=" + gate };
}

// Re-evaluate the same parsed inputs with the proposed effective settings. No
// claim is made that another configuration layer will accept a particular edit.
export function routePlan(client: InspectedClient, gate: string, findings: RouteFinding[],
  evaluate: (candidate: InspectedClient) => RouteFinding[]) {
  const registries = { ...client.registries, scopes: new Map(client.registries.scopes) };
  const changes = new Map<string, ReturnType<typeof change>>();
  for (const { key, origin } of findings) {
    if (!key || !origin || changes.has(key)) continue;
    changes.set(key, change(client, key, origin, gate));
    if (key === "registry") registries.registry = gate;
    else registries.scopes.set(key.slice(0, -9), gate);
  }
  return { manager: client.manager, root: client.root, gate, ignoredConfigs: client.ignoredConfigs,
    findings, changes: [...changes.values()], remaining: changes.size ? evaluate({ ...client, registries }) : findings };
}

export function planLines(plan: ReturnType<typeof routePlan>) {
  const label = (item: RouteFinding) => [item.severity, item.code, item.package, item.from,
    item.key && item.key + " (" + item.origin + ")", item.suggestion].filter(Boolean).join(" ");
  return [
    "Client: " + plan.manager + " in " + plan.root + ", gate " + plan.gate,
    ...plan.ignoredConfigs.map(file => "IGNORED " + file + " (npm uses the workspace root .npmrc)"),
    "Current findings: " + plan.findings.length, ...plan.findings.map(label),
    ...plan.changes.map(item => "PROPOSE " + (item.target === "--registry" ? "" : item.target + "  ") + item.proposal),
    ...(plan.changes.some(item => item.target.endsWith(".npmrc")) ?
      ["Preserve private upstream mappings in the server configuration before changing a shared .npmrc."] : []),
    "Remaining if these settings take effect: " + plan.remaining.length,
    ...plan.remaining.map(item => "REMAINS " + label(item)),
    "Preview only. Re-run doctor after editing to verify the effective settings."
  ];
}
