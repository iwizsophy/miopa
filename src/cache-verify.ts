import type { DatabaseSync } from "node:sqlite";
import { matchesReleaseArchive, releasePolicies, type ReleasePolicy } from "./github-release-policy";
import { inspectArchive, type LocalArchive } from "./local-packages";
import { sha256, sourceKey } from "./release-cache";
import { compareMetadata, decodeMetadata, metadataLimit } from "./release-metadata";
import { readBody } from "./cache-maintenance";
import type { CacheEntry, CacheSource, Inventory, Source } from "./cache-inventory";

export type Issue = "SUSPENDED" | "INVALID_PIN" | "ARCHIVE_HASH" | "INVALID_ARCHIVE" | "INVALID_METADATA" | "METADATA_CONFLICT";

export type Finding = Source & { version: string; issues: Issue[] };

export async function inspectBody(rule: ReleasePolicy, version: string, bytes: Buffer) {
  const archive = await inspectArchive("GitHub Releases", bytes, "release");
  if (archive.manifest.name !== rule.name || archive.manifest.version !== version) throw new Error("Unexpected archive.");
  return archive;
}

// Keep database failures outside the content checks. An unreadable history
// cannot establish that a metadata record is damaged or safe to replace.
function readMetadata(db: DatabaseSync, rule: ReleasePolicy, version: string) {
  const row = db.prepare(`SELECT m.archiveDigest, m.derived, m.digest, m.bytes, x.digest IS NOT NULL AS mismatch
    FROM metadata m LEFT JOIN metadata_mismatches x USING(source, version, archiveDigest, digest)
    WHERE m.source=? AND m.version=?`).get(sourceKey(rule), version);
  if (!row) throw new Error("Missing metadata record.");
  return row;
}

function inspectMetadata(row: ReturnType<typeof readMetadata>, rule: ReleasePolicy, v: CacheEntry, digest: string, archive?: LocalArchive) {
  if (row.mismatch || !(row.bytes instanceof Uint8Array) || row.archiveDigest !== digest ||
      (row.derived !== 0 && row.derived !== 1) || (!row.derived && row.bytes.length > metadataLimit)) throw new Error();
  const bytes = Buffer.from(row.bytes);
  if (sha256(bytes) !== row.digest) throw new Error();

  // Metadata-only entries have no independent local copy of the file size.
  // Validate the descriptor and pin without claiming to have checked a body.
  const file = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes))?.archive;
  if (typeof file?.name !== "string" || /[/\\\x00-\x1f]/.test(file.name) || !matchesReleaseArchive(rule, file.name) ||
      !Number.isSafeInteger(file.size) || file.size < 1 || (archive && v.archiveBytes !== file.size)) throw new Error();
  return decodeMetadata(bytes, rule, v.version, { name: file.name, size: file.size, digest }, row.derived ? "derived" : "published");
}

export async function issuesFor(db: DatabaseSync, rule: ReleasePolicy, v: CacheEntry) {
  const issues: Issue[] = [];
  if (v.suspended) issues.push("SUSPENDED");
  const { digest, bytes } = readBody(db, rule, v.version);
  if (typeof digest !== "string" || !/^sha256:[a-f0-9]{64}$/.test(digest)) {
    issues.push("INVALID_PIN");
    return issues;
  }
  let archive: LocalArchive | undefined;
  if (v.archiveBytes !== null) {
    if (!bytes || sha256(bytes) !== digest) issues.push("ARCHIVE_HASH");
    else {
      try { archive = await inspectBody(rule, v.version, bytes); }
      catch { issues.push("INVALID_ARCHIVE"); }
    }
  }
  if (v.metadataBytes !== null) {
    const row = readMetadata(db, rule, v.version);
    let metadata: LocalArchive | undefined;
    try { metadata = inspectMetadata(row, rule, v, digest, archive); }
    catch { issues.push("INVALID_METADATA"); }
    if (metadata && archive) {
      try { compareMetadata(metadata, archive); }
      catch { issues.push("METADATA_CONFLICT"); }
    }
  }
  return issues;
}

export type Damage = { source: CacheSource; entry: CacheEntry; finding: Finding };

export async function verifyCache(db: DatabaseSync | undefined, report: Inventory) {
  const damage: Damage[] = [];
  let archives = 0;
  let metadata = 0;
  for (const source of report.sources) {
    const { name, repository, assetPattern } = source;
    // Check even a retired source against its original name and file pattern.
    const rule = releasePolicies({ [name]: { repository, assetPattern, versionRange: "*" } }).get(name)!;
    for (const entry of source.versions) {
      if (entry.archiveBytes !== null) archives++;
      if (entry.metadataBytes !== null) metadata++;
      const issues = await issuesFor(db!, rule, entry);
      if (issues.length) damage.push({ source, entry, finding: { name, repository, assetPattern, version: entry.version, issues } });
    }
  }
  const findings = damage.map(d => d.finding);
  const result = { database: db ? "OK" : "EMPTY", archives, metadata, findings, exitCode: findings.length ? 1 : 0 };
  return { result, damage };
}

export function verifyLines(result: Awaited<ReturnType<typeof verifyCache>>["result"]) {
  return [
    `Database: ${result.database}, archives: ${result.archives}, metadata: ${result.metadata}`,
    ...result.findings.map(f => `${f.name}@${f.version} (${f.repository}, ${f.assetPattern})  ${f.issues.join(", ")}`),
    result.findings.length ? "Review the findings with miopa cache repair." : "No integrity issues found."
  ];
}
