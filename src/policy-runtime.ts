import { isDeepStrictEqual } from "node:util";
import { releasePolicies } from "./github-release-policy";
import { syncGitHubReleases } from "./release-sync";
import { assertSharedArchives } from "./package-sources";
import { openOsvStore } from "./osv-store";
import { applyPolicy, type EffectiveOptions } from "./policy-document";
import { policySource } from "./policy-source";
import { updatePolicy, workstationNames } from "./policy-store";
import { policyId } from "./status-probe";
import { securityPolicy } from "./security-policy";
import type { RuntimeContext, StartCommandOptions } from "./types";

// Keep manual archives and credentials fixed. Build a complete replacement
// before allowing any request to observe the new routing table.
async function replacePolicy(current: RuntimeContext, options: EffectiveOptions): Promise<RuntimeContext> {
  const security = securityPolicy(options.security);
  assertSharedArchives(options, current.localPackages);
  const releases = releasePolicies(options.githubReleases, options.suspendedVersions);
  const packageSources = current.reassign(options.packageSources, releases.keys());
  const rules = current.rules.withShared(options.policyAllowlist);
  const osv = isDeepStrictEqual(current.security?.malware, security?.malware)
    ? current.osv : security?.malware ? await openOsvStore(security.malware) : undefined;
  try {
    const releaseCache = isDeepStrictEqual(current.options.githubReleases, options.githubReleases) &&
      isDeepStrictEqual(current.options.suspendedVersions, options.suspendedVersions)
      ? current.releaseCache : await syncGitHubReleases(options, releases, current.localPackages, current.releaseCache);
    return { ...current, security, options, packageSources, rules, osv, releaseCache };
  } catch (error) {
    if (osv !== current.osv) await osv?.close();
    throw error;
  }
}

async function closeRuntime(runtime: RuntimeContext, keep?: RuntimeContext) {
  try { if (runtime.logger !== keep?.logger) await runtime.logger.close(); } finally {
    try { if (runtime.releaseCache !== keep?.releaseCache) await runtime.releaseCache.close(); } finally {
      if (runtime.osv !== keep?.osv) await runtime.osv?.close();
    }
  }
}

export async function managedRuntime(raw: StartCommandOptions, initialize: (o: EffectiveOptions) => Promise<RuntimeContext>,
  beforeActivation: (runtime: RuntimeContext) => Promise<void>) {
  const options = await workstationNames(raw);
  const interval = options.sharedPolicy && policySource(options.sharedPolicy).refreshMinutes * 60_000;
  let snapshot: Awaited<ReturnType<typeof updatePolicy>> | undefined;
  let current!: RuntimeContext;
  // The listener must bind before either a shared or workstation reservation
  // can be released. A failed bind follows the normal preparation failure path.
  async function prepare(effective: EffectiveOptions) {
    current = await initialize(effective);
    await beforeActivation(current);
  }
  try {
    if (interval) {
      snapshot = await updatePolicy(options, true, undefined, async state => {
        await prepare(applyPolicy(options, state.document));
      });
    } else await prepare(options);
    await workstationNames(raw, true, options, current.localPackages.directoryNames);
  } catch (error) {
    if (current) await closeRuntime(current);
    throw error;
  }
  let suspended = false;
  let closed = false;
  let pending: Promise<void> | undefined;
  let timer: NodeJS.Timeout | undefined;
  let due = Infinity;
  // Consecutive revisions may share either handle independently. A request
  // using an older revision must be able to finish even after another refresh.
  type Resource = NonNullable<RuntimeContext["osv" | "releaseCache"]>;
  const readers = new Map<Resource, number>();
  async function retire(runtime: RuntimeContext, releaseReader: boolean) {
    const closing: (Promise<void> | void)[] = [];
    for (const resource of [runtime.osv, runtime.releaseCache]) {
      if (!resource) continue;
      const remaining = (readers.get(resource) ?? 0) - Number(releaseReader);
      if (remaining > 0) readers.set(resource, remaining);
      else {
        readers.delete(resource);
        if (resource !== current.osv && resource !== current.releaseCache) closing.push(resource.close());
      }
    }
    await Promise.all(closing);
  }

  function announce() {
    if (snapshot) console.error("Miopa shared policy revision " + snapshot.document.revision +
      (snapshot.offline ? " (offline cache)" : "") + ", valid until " + new Date(snapshot.deadline).toISOString());
  }

  function schedule() {
    if (!interval || closed) return;
    due = Date.now() + interval;
    timer = setTimeout(() => { void refresh(); }, interval).unref();
  }

  async function reload() {
    let prepared: RuntimeContext | undefined;
    try {
      const next = await updatePolicy(options, true, snapshot, async state => {
        if (state.document.revision !== snapshot?.document.revision) {
          prepared = await replacePolicy(current, applyPolicy(options, state.document));
        }
      });
      if (prepared) {
        const previous = current;
        current = prepared;
        await retire(previous, false);
      }
      const changed = suspended || snapshot?.offline !== next.offline || snapshot.document.revision !== next.document.revision;
      snapshot = next;
      suspended = false;
      if (changed) announce();
    } catch {
      suspended = true;
      if (prepared && prepared !== current) await closeRuntime(prepared, current);
      console.error("Shared policy update failed. Delivery suspended until a valid policy is available.");
    }
  }

  function refresh() {
    if (!pending && !closed) {
      clearTimeout(timer);
      pending = reload().finally(() => { pending = undefined; schedule(); });
    }
    return pending;
  }

  announce();
  schedule();
  return {
    restrictWrites: !!(current.packageSources.size || options.sharedPolicy),
    // Unlike acquire(), a local status probe must never initiate a refresh.
    status() {
      const now = Date.now();
      const unavailable = closed || suspended || !!(snapshot && (now < snapshot.checked || now >= snapshot.deadline));
      return {
        delivery: unavailable ? "SUSPENDED" : pending || now >= due ? "REFRESH_DUE" : "ACTIVE",
        revision: snapshot?.document.revision ?? null,
        policyId: snapshot ? policyId(snapshot.digest) : null,
        checked: snapshot?.checked ?? null,
        deadline: snapshot?.deadline ?? null,
        offline: snapshot?.offline ?? false,
        suspendedCount: Object.values(snapshot?.document.suspendedVersions ?? {}).reduce((n, versions) => n + Object.keys(versions).length, 0)
      } as const;
    },
    async acquire() {
      // Also check elapsed time on wake-up from sleep, before serving data.
      if (pending || Date.now() >= due) await refresh();
      const now = Date.now();
      if (closed || suspended || (snapshot && (now < snapshot.checked || now >= snapshot.deadline))) return;
      for (const resource of [current.osv, current.releaseCache]) {
        if (resource) readers.set(resource, (readers.get(resource) ?? 0) + 1);
      }
      return current;
    },
    release: (runtime: RuntimeContext) => retire(runtime, true),
    async close() {
      closed = true;
      clearTimeout(timer);
      await pending;
      await closeRuntime(current);
    }
  };
}
