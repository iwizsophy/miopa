import type { DatabaseSync } from "node:sqlite";
import { isDeepStrictEqual } from "node:util";
import { retainedVersions } from "./github-release-policy";
import { loadRegistryRouting } from "./package-sources";
import { issuesFor } from "./cache-verify";
import { sourceKey } from "./release-cache";
import { cacheProjects } from "./cache-projects";
import type { EffectiveOptions } from "./policy-document";
import type { Inventory } from "./cache-inventory";
import { CacheRemote, type Availability, type MaintenanceGuard } from "./cache-maintenance";

type Decision = {
  name: string; repository: string; assetPattern: string; version: string; bytes: number;
  projects: string[]; availability: Availability; decision: "KEEP" | "REMOVE"; reason: string;
};

export async function pruneCache(db: DatabaseSync | undefined, options: EffectiveOptions, inventory: Inventory,
  file: string, keepLatest: number, apply: boolean, guard?: MaintenanceGuard) {
  const projects = await cacheProjects(file);
  const { releases: rules } = await loadRegistryRouting(options);
  const remote = new CacheRemote(options);
  const entries: Decision[] = [];
  let incomplete = projects.unknown.length > 0;
  let conflict = false;
  for (const source of inventory.sources) {
    const { name, repository, assetPattern } = source;
    const rule = source.active && rules.get(name);
    const bodies = source.versions.filter(v => v.archiveBytes !== null);
    // Restricted copies cannot provide the minimum usable local history.
    const retained = rule && retainedVersions({ ...rule, keepLatest },
      bodies.filter(v => !v.restricted).map(v => v.version));
    for (const v of bodies) {
      const version = v.version;
      const usedBy = [...(projects.used.get(name + "@" + version) ?? [])];
      const row: Decision = { name, repository, assetPattern, version, bytes: v.archiveBytes!,
        projects: usedBy, availability: "NOT_CHECKED", decision: "KEEP", reason: v.retention };
      entries.push(row);
      if (!db || !rule || v.suspended) continue;
      // Do not evict good fallback copies because a damaged version took
      // a retention slot. Verify protected versions as well as candidates.
      const issues = await issuesFor(db, rule, v);
      if (issues.length) {
        row.reason = issues[0] === "ARCHIVE_HASH" ? "INVALID_ARCHIVE" : issues[0];
        conflict = true;
        continue;
      }
      if (v.retention === "KEEP_VERSIONS") continue;
      if (v.restricted) { row.reason = "RESTRICTED"; continue; }
      if (retained && retained.has(version)) { row.reason = "KEEP_LATEST"; continue; }
      if (projects.unknown.length) { row.reason = "INCOMPLETE_PROJECTS"; continue; }
      const listing = await remote.lookup(db, rule, version);
      row.availability = listing.availability;
      if (listing.availability === "UNKNOWN") incomplete = true;
      if (listing.files && listing.files.archive.size !== row.bytes) row.availability = "CONFLICT";
      if (row.availability === "CONFLICT") conflict = true;
      if (usedBy.length) row.reason = "LOCKED";
      else if (row.availability === "ON_DEMAND") {
        row.reason = "UNREFERENCED";
        row.decision = "REMOVE";
      } else row.reason = "NO_CONFIRMED_DOWNLOAD";
    }
  }
  // An inconclusive scan must not look like a partially executable plan.
  if (incomplete || conflict) {
    for (const row of entries) if (row.decision === "REMOVE") {
      row.decision = "KEEP";
      row.reason = "PLAN_BLOCKED";
    }
  }
  const remove = entries.filter(row => row.decision === "REMOVE");
  const reclaimableBytes = remove.reduce((sum, row) => sum + row.bytes, 0);
  if (apply && remove.length && db && guard) {
    await guard(() => {
      // Retain digest pins, metadata, reservations and access history.
      const clear = db.prepare("UPDATE archives SET bytes=NULL WHERE source=? AND version=? AND bytes IS NOT NULL");
      for (const row of remove) {
        if (clear.run(sourceKey(row), row.version).changes !== 1) throw new Error("Cache changed.");
      }
    }, async () => {
      await loadRegistryRouting(options);
      if (!isDeepStrictEqual(await cacheProjects(file), projects)) throw new Error("Projects changed.");
    });
  }
  const exitCode = incomplete ? 2 : conflict ? 1 : 0;
  return { entries, unknownProjects: projects.unknown, keepLatest, reclaimableBytes,
    protectedBytes: inventory.archiveBytes - reclaimableBytes, removedBytes: apply ? reclaimableBytes : 0, apply, exitCode };
}

export function pruneLines(report: Awaited<ReturnType<typeof pruneCache>>) {
  return [
    ...report.unknownProjects.map(label => "Cannot verify project: " + label),
    ...report.entries.map(row =>
      `${row.decision} ${row.name}@${row.version} (${row.repository}, ${row.assetPattern}) ${row.bytes} bytes  ${row.reason}  ${row.availability}  projects: ${row.projects.join(", ") || "-"}`),
    `Reclaimable: ${report.reclaimableBytes} bytes, protected: ${report.protectedBytes} bytes, removed: ${report.removedBytes} bytes`,
    report.exitCode ? "No changes. Check project locks, cache integrity and GitHub availability." :
      report.apply ? "Cleanup complete." : "Preview only. Use --apply to remove the selected archive bodies."
  ];
}
