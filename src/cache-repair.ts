import type { DatabaseSync } from "node:sqlite";
import { GitHubIntegrityError, type GitHubReleases } from "./github-releases";
import { eligibleRelease, MissingReleaseArchive, type ReleasePolicy } from "./github-release-policy";
import { assertNoLocalConflict, type LocalPackages } from "./local-packages";
import { loadRegistryRouting } from "./package-sources";
import type { EffectiveOptions } from "./policy-document";
import { sourceKey, type CachedMetadata } from "./release-cache";
import { derivedMetadata } from "./release-catalog";
import { compareMetadata, decodeMetadata, type ReleaseFiles } from "./release-metadata";
import { CacheRemote, type MaintenanceGuard } from "./cache-maintenance";
import { inspectBody, type Damage, type Finding } from "./cache-verify";

type Repair = Finding & { action: "SKIP" | "RESTORE" | "RESTORED"; reason: string };

// Always validate the full pair. Never promote a metadata-only entry into
// a resident archive or extend its authorization or offline deadline.
async function replacement(client: GitHubReleases, files: ReleaseFiles, rule: ReleasePolicy,
  version: string, local: LocalPackages) {
  const bytes = await client.download(rule.repository, files.archive);
  const json = files.metadata && (rule.requireAttestation ? await client.publishedMetadata(rule.repository, files.metadata)
    : await client.download(rule.repository, files.metadata));
  try {
    const archive = await inspectBody(rule, version, bytes);
    assertNoLocalConflict(local.byName, { name: rule.name, version, integrity: archive.integrity });
    let metadata: CachedMetadata;
    if (json && files.metadata) {
      compareMetadata(decodeMetadata(json, rule, version, files.archive, "published"), archive);
      metadata = { archiveDigest: files.archive.digest, digest: files.metadata.digest, bytes: json, derived: false };
    } else metadata = derivedMetadata(archive, files);
    return { bytes, metadata, integrity: archive.integrity };
  } catch { throw new GitHubIntegrityError("Invalid replacement."); }
}

// Stage on disk. No write transaction on the main database spans a request.
function staging(db: DatabaseSync) {
  db.exec(`CREATE TEMP TABLE repairs(source, version, pin, body, derived, digest, metadata,
    PRIMARY KEY(source, version)) WITHOUT ROWID`);
  const insert = db.prepare("INSERT INTO repairs VALUES (?, ?, ?, ?, ?, ?, ?)");
  return {
    add(rule: ReleasePolicy, item: Damage, result: Awaited<ReturnType<typeof replacement>>) {
      const { bytes, metadata } = result;
      insert.run(sourceKey(rule), item.entry.version, metadata.archiveDigest, item.entry.archiveBytes === null ? null : bytes,
        Number(metadata.derived), metadata.digest, item.entry.metadataBytes === null ? null : metadata.bytes);
    },
    write() {
      db.exec(`UPDATE archives AS a SET bytes = r.body FROM repairs r
        WHERE a.source=r.source AND a.version=r.version AND a.digest=r.pin AND r.body IS NOT NULL;
        UPDATE metadata AS m SET archiveDigest=r.pin, derived=r.derived, digest=r.digest, bytes=r.metadata FROM repairs r
        WHERE m.source=r.source AND m.version=r.version AND r.metadata IS NOT NULL`);
    }
  };
}

function blocked({ source, entry, finding }: Damage, rule?: ReleasePolicy) {
  if (entry.suspended || entry.restricted) return "RESTRICTED";
  if (!source.active || !rule || !eligibleRelease(rule, entry.version) ||
      entry.retention === "OUTSIDE_RETENTION" || (entry.archiveBytes === null && !rule.onDemand)) return "NOT_ELIGIBLE";
  if (finding.issues.includes("INVALID_PIN") || finding.issues.includes("INVALID_ARCHIVE")) return "UNTRUSTED";
}

export async function repairCache(db: DatabaseSync | undefined, options: EffectiveOptions, damage: Damage[],
  apply: boolean, guard?: MaintenanceGuard) {
  const entries: Repair[] = [];
  let incomplete = false;
  if (db && damage.length) {
    const remote = new CacheRemote(options);
    const routing = await loadRegistryRouting(options);
    const local = await routing.loadArchives();
    const pending = apply ? staging(db) : undefined;
    const replacements: { name: string; version: string; integrity: string }[] = [];
    for (const item of damage) {
      const { finding, entry } = item;
      const rule = routing.releases.get(finding.name);
      const row: Repair = { ...finding, action: "SKIP", reason: blocked(item, rule) ?? "" };
      entries.push(row);
      if (row.reason || !rule) continue;
      const { client, files, availability } = await remote.lookup(db, rule, entry.version);
      if (!client || !files) {
        row.reason = availability;
        if (availability === "UNKNOWN") incomplete = true;
        continue;
      }
      if (pending) {
        let result;
        try { result = await replacement(client, files, rule, entry.version, local); }
        catch (error) {
          if (error instanceof GitHubIntegrityError) row.reason = "REJECTED";
          else {
            // A listed archive that vanishes during download leaves the
            // operation incomplete, even after a successful access probe.
            row.reason = error instanceof MissingReleaseArchive ? "MISSING" : "UNKNOWN";
            incomplete = true;
          }
          continue;
        }
        pending.add(rule, item, result);
        replacements.push({ name: rule.name, version: entry.version, integrity: result.integrity });
      }
      row.action = "RESTORE";
      row.reason = "PIN_MATCH";
    }
    // An unresolved permission or network check can affect other assets too.
    if (pending && guard && !incomplete && replacements.length) {
      await guard(pending.write, async () => {
        const current = await (await loadRegistryRouting(options)).loadArchives();
        for (const replacement of replacements) assertNoLocalConflict(current.byName, replacement);
      });
      for (const row of entries) if (row.action === "RESTORE") row.action = "RESTORED";
    }
  }
  const restored = entries.filter(row => row.action === "RESTORED").length;
  return { entries, restored, apply, exitCode: incomplete ? 2 : restored < entries.length ? 1 : 0 };
}

export function repairLines(report: Awaited<ReturnType<typeof repairCache>>) {
  return [
    ...report.entries.map(row => `${row.action} ${row.name}@${row.version} (${row.repository}, ${row.assetPattern})  ${row.issues.join(", ")}  ${row.reason}`),
    `Restored ${report.restored} of ${report.entries.length} affected versions.`,
    ...(report.exitCode === 2 ? ["Incomplete GitHub check. Nothing written. Check access and retry."] :
      !report.apply && report.entries.length ? ["Preview only. Use --apply to download and verify replacements."] : []),
    ...(report.restored ? ["Restart any running Miopa instance and run miopa cache verify."] : [])
  ];
}
