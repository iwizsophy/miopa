import { lstat } from "node:fs/promises";
import type { DatabaseSync } from "node:sqlite";
import semver from "semver";
import { protectedVersion, releasePolicies, retainedVersions, type ReleasePolicy } from "./github-release-policy";
import type { EffectiveOptions } from "./policy-document";
import { savedProof } from "./release-access";
import { releaseCacheFile, sourceKey } from "./release-cache";

async function fileSize(file: string) {
  const stat = await lstat(file).catch(error => {
    if (error.code !== "ENOENT") throw error;
  });
  if (stat && !stat.isFile()) throw new Error("Invalid cache file.");
  return stat?.size;
}

// Scope all operations to this configuration's database, including sources
// that have since been removed or moved to another repository.
export async function openInventory(options: EffectiveOptions, write: boolean) {
  const file = releaseCacheFile(options);
  if (await fileSize(file) === undefined) return;
  await fileSize(file + "-wal");
  await fileSize(file + "-shm");
  const { DatabaseSync } = await import("node:sqlite");
  const db = new DatabaseSync(file, { readOnly: !write });
  try {
    db.exec("PRAGMA trusted_schema=OFF; PRAGMA busy_timeout=5000; PRAGMA temp_store=FILE; BEGIN");
    return db;
  } catch (error) { db.close(); throw error; }
}

export type Source = { name: string; repository: string; assetPattern: string };

function parseSource(key: string): Source {
  const fields = JSON.parse(key);
  if (!Array.isArray(fields) || fields.length !== 3 || typeof fields[0] !== "string") throw new Error();
  const [name, repository, assetPattern] = fields;
  const rule = releasePolicies({ [name]: { repository, assetPattern, versionRange: "*" } }).get(name);
  if (!rule || sourceKey(rule) !== key || /[\x7f-\x9f]/.test(assetPattern)) throw new Error();
  return { name, repository, assetPattern };
}

function timestamp(value: unknown) {
  if (!value) return null;
  if (!Number.isSafeInteger(value) || Number(value) < 0) throw new Error();
  return new Date(Number(value)).toISOString();
}

type Stored = {
  version: string; archiveBytes: number | null; metadataBytes: number | null;
  checkedAt: string | null; graceUntil: string | null; restricted: boolean; suspended: boolean;
};

function describe(source: Source, rule: ReleasePolicy | undefined, entries: Stored[]) {
  const bodies = entries.filter(v => v.archiveBytes !== null).map(v => v.version);
  const kept = rule && retainedVersions(rule, bodies);
  const versions = entries.sort((a, b) => semver.rcompare(a.version, b.version)).map(v => {
    const retention = v.suspended ? "SUSPENDED" : !rule ? "INACTIVE_SOURCE" :
      v.archiveBytes === null ? "METADATA_ONLY" : protectedVersion(rule, v.version) ? "KEEP_VERSIONS" :
      kept?.has(v.version) ? "KEEP_LATEST" : "OUTSIDE_RETENTION";
    return { ...v, retention };
  });
  const archiveBytes = entries.reduce((sum, v) => sum + (v.archiveBytes ?? 0), 0);
  const metadataBytes = entries.reduce((sum, v) => sum + (v.metadataBytes ?? 0), 0);
  return { ...source, active: !!rule, archiveBytes, metadataBytes, totalBytes: archiveBytes + metadataBytes, versions };
}

export type CacheSource = ReturnType<typeof describe>;
export type CacheEntry = CacheSource["versions"][number];

export async function inventory(db: DatabaseSync | undefined, options: EffectiveOptions) {
  const rules = releasePolicies(options.githubReleases, options.suspendedVersions);
  const sources: CacheSource[] = [];
  const file = releaseCacheFile(options);
  const databaseBytes = db ? await fileSize(file) ?? 0 : 0;
  const walBytes = db ? await fileSize(file + "-wal") ?? 0 : 0;
  const shmBytes = db ? await fileSize(file + "-shm") ?? 0 : 0;
  if (db) {
    const strict = new Set([...rules.values()].filter(rule => rule.requireAttestation).map(sourceKey));
    // A digest without content is history, never a cleanup candidate.
    const rows = db.prepare(`WITH entries AS (
      SELECT source, version FROM archives WHERE bytes IS NOT NULL UNION SELECT source, version FROM metadata
    ) SELECT source, version, length(a.bytes) AS body, length(m.bytes) AS meta,
      a.digest AS pin, m.digest AS descriptor, m.archiveDigest, m.derived,
      EXISTS(SELECT 1 FROM metadata_mismatches x WHERE x.source=m.source AND x.version=m.version
        AND x.archiveDigest=m.archiveDigest AND x.digest=m.digest) AS disproved,
      c.checked, c.expires, c.suspended FROM entries
      LEFT JOIN archives a USING(source, version) LEFT JOIN metadata m USING(source, version)
      LEFT JOIN release_checks c USING(source, version) ORDER BY source, version`);
    const grouped = new Map<string, Stored[]>();
    for (const row of rows.iterate()) {
      const { source, version } = row;
      if (typeof source !== "string" || typeof version !== "string" || semver.valid(version) !== version) throw new Error();
      const items = grouped.get(source) ?? [];
      let restricted = row.suspended !== 0;
      if (!restricted && strict.has(source)) {
        // A legacy grant cannot protect the newest slot at the expense of an
        // attested body. Verify the recorded binding here. Payload corruption
        // is checked separately so repair can still restore a damaged file.
        const proof = savedProof(db, source, version);
        restricted = !proof || proof.archive.digest !== row.pin || row.archiveDigest !== row.pin ||
          row.derived !== 0 || proof.metadata.digest !== row.descriptor || row.disproved !== 0;
      }
      items.push({ version, archiveBytes: row.body as number | null, metadataBytes: row.meta as number | null,
        checkedAt: timestamp(row.checked), graceUntil: timestamp(row.expires), restricted, suspended: false });
      grouped.set(source, items);
    }
    for (const [key, entries] of grouped) {
      const source = parseSource(key);
      const configured = rules.get(source.name);
      const rule = configured && sourceKey(configured) === key ? configured : undefined;
      const stopped = options.suspendedVersions;
      for (const item of entries) {
        item.suspended = !!stopped && Object.hasOwn(stopped, source.name) && Object.hasOwn(stopped[source.name], item.version);
        if (rule && item.checkedAt && item.graceUntil) {
          item.graceUntil = timestamp(Math.min(Date.parse(item.graceUntil), Date.parse(item.checkedAt) + rule.offlineGraceHours * 3_600_000));
        }
      }
      sources.push(describe(source, rule, entries));
    }
  }
  sources.sort((a, b) => b.totalBytes - a.totalBytes);
  const totals = new Map<string, number>();
  for (const s of sources) totals.set(s.name, (totals.get(s.name) ?? 0) + s.totalBytes);
  const packages = [...totals].map(([name, totalBytes]) => ({ name, totalBytes })).sort((a, b) => b.totalBytes - a.totalBytes);
  const archiveBytes = sources.reduce((sum, s) => sum + s.archiveBytes, 0);
  const metadataBytes = sources.reduce((sum, s) => sum + s.metadataBytes, 0);
  return { archiveBytes, metadataBytes, databaseBytes, walBytes, shmBytes, diskBytes: databaseBytes + walBytes + shmBytes, packages, sources };
}

export type Inventory = Awaited<ReturnType<typeof inventory>>;

export function usageLines(report: Inventory) {
  const lines = [
    `Archives: ${report.archiveBytes} bytes, metadata: ${report.metadataBytes} bytes`,
    `Cache files: ${report.diskBytes} bytes (database ${report.databaseBytes}, WAL ${report.walBytes}, SHM ${report.shmBytes})`
  ];
  for (const item of report.packages) lines.push(`Package ${item.name}: ${item.totalBytes} bytes`);
  for (const s of report.sources) {
    lines.push(`${s.name} (${s.repository}, ${s.assetPattern}) ${s.totalBytes} bytes${s.active ? "" : " [inactive]"}`);
    for (const v of s.versions) {
      lines.push(`  ${v.version}  archive ${v.archiveBytes ?? "-"}  metadata ${v.metadataBytes ?? "-"}  ${v.retention}` +
        `  checked ${v.checkedAt ?? "-"}  grace until ${v.graceUntil ?? "-"}${v.restricted ? " [restricted]" : ""}`);
    }
  }
  return lines;
}
