import { isDeepStrictEqual } from "node:util";
import { openOsvStore } from "./osv-store";
import { applyPolicy, type EffectiveOptions } from "./policy-document";
import { policySource } from "./policy-source";
import { updatePolicy } from "./policy-store";
import { securityPolicy } from "./security-policy";
import type { RuntimeContext, StartCommandOptions } from "./types";

// The archive index, release watchers and logger belong to the server, not
// a policy revision. Only the policy-dependent parts change on a refresh.
async function replacePolicy(current: RuntimeContext, options: EffectiveOptions): Promise<RuntimeContext> {
  const security = securityPolicy(options.security);
  const packageSources = current.reassign(options.packageSources);
  const rules = current.rules.withShared(options.policyAllowlist);
  const osv = isDeepStrictEqual(current.security?.malware, security?.malware)
    ? current.osv : security?.malware ? await openOsvStore(security.malware) : undefined;
  return { ...current, security, options, packageSources, rules, osv };
}

export async function managedRuntime(options: StartCommandOptions, initialize: (o: EffectiveOptions) => Promise<RuntimeContext>) {
  const interval = options.sharedPolicy && policySource(options.sharedPolicy).refreshMinutes * 60_000;
  let snapshot = interval ? await updatePolicy(options, true) : undefined;
  let current = await initialize(snapshot ? applyPolicy(options, snapshot.document) : options);
  let suspended = false;
  let closed = false;
  let pending: Promise<void> | undefined;
  let timer: NodeJS.Timeout | undefined;
  let due = Infinity;
  // A request retains its original OSV handle even across multiple updates.
  const readers = new Map<NonNullable<RuntimeContext["osv"]>, number>();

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
    try {
      const next = await updatePolicy(options, true, snapshot);
      if (next.document.revision !== snapshot?.document.revision) {
        const previous = current;
        current = await replacePolicy(previous, applyPolicy(options, next.document));
        if (previous.osv && previous.osv !== current.osv && !readers.has(previous.osv)) await previous.osv.close();
      }
      const changed = suspended || snapshot?.offline !== next.offline || snapshot.document.revision !== next.document.revision;
      snapshot = next;
      suspended = false;
      if (changed) announce();
    } catch {
      suspended = true;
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
    async acquire() {
      // Also check elapsed time on wake-up from sleep, before serving data.
      if (pending || Date.now() >= due) await refresh();
      const now = Date.now();
      if (closed || suspended || (snapshot && (now < snapshot.checked || now >= snapshot.deadline))) return;
      if (current.osv) readers.set(current.osv, (readers.get(current.osv) ?? 0) + 1);
      return current;
    },
    async release(runtime: RuntimeContext) {
      const reader = runtime.osv;
      if (!reader) return;
      const remaining = readers.get(reader)! - 1;
      if (remaining) readers.set(reader, remaining);
      else {
        readers.delete(reader);
        if (reader !== current.osv) await reader.close();
      }
    },
    async close() {
      closed = true;
      clearTimeout(timer);
      await pending;
      try { await current.logger.close(); } finally {
        try { await current.releaseCache?.close(); } finally { await current.osv?.close(); }
      }
    }
  };
}
