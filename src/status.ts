import semver from "semver";
import { lstat } from "node:fs/promises";
import { resolveInspectionBase } from "./config";
import { cachedEvidence } from "./release-evidence";
import { releasePolicies } from "./github-release-policy";
import { inspectionArgs, inspectionError } from "./inspection";
import { readSnapshot } from "./policy-store";
import { releaseCacheFile, sourceKey } from "./release-cache";
import { policyId, probe } from "./status-probe";
import type { StartCommandOptions } from "./types";

export const statusUsage = "miopa status [--server-dir <dir>] [--config <path>] [--port <port>] [--json]";

function iso(value: number | null | undefined) {
  return value == null ? null : new Date(value).toISOString();
}

async function releaseStats(options: StartCommandOptions, shared: StartCommandOptions["githubReleases"]) {
  const sharedRules = releasePolicies(shared);
  const rules = [...releasePolicies(options.githubReleases).values(), ...sharedRules.values()];
  const summary = { packages: rules.length, cachedVersions: 0, archiveBytes: 0, metadataBytes: 0 };
  const versions: { name: string; version: string; checkedAt: string | null; graceUntil: string | null; restricted: boolean }[] = [];
  if (!rules.length) return { ...summary, versions };
  const file = releaseCacheFile(options);
  const info = await lstat(file).catch(error => {
    if (error.code !== "ENOENT") throw error;
  });
  if (!info) return { ...summary, versions };
  if (!info.isFile()) throw new Error();
  const { DatabaseSync } = await import("node:sqlite");
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    db.exec("PRAGMA trusted_schema=OFF; PRAGMA query_only=ON; BEGIN");
    const cached = db.prepare(`SELECT a.version, a.digest, length(a.bytes) AS size, c.checked, c.expires, c.suspended
      FROM archives a LEFT JOIN release_checks c USING(source,version)
      WHERE a.source = ? AND a.bytes IS NOT NULL ORDER BY a.version`);
    const metadata = db.prepare("SELECT sum(length(bytes)) AS size FROM metadata WHERE source = ?");
    for (const rule of rules) {
      const verify = rule.requireAttestation || (options.sharedPolicy?.requireAttestation && sharedRules.has(rule.name));
      const key = sourceKey(rule);
      summary.metadataBytes += Number(metadata.get(key)?.size ?? 0);
      for (const row of cached.iterate(key)) {
        if (typeof row.version !== "string" || semver.valid(row.version) !== row.version) throw new Error();
        const checked = row.checked ? Number(row.checked) : null;
        const expiry = checked && Math.min(Number(row.expires), checked + rule.offlineGraceHours * 3_600_000);
        summary.cachedVersions++;
        summary.archiveBytes += Number(row.size);
        versions.push({ name: rule.name, version: row.version, checkedAt: iso(checked),
          graceUntil: iso(expiry), restricted: row.suspended !== 0 ||
            (!!verify && !cachedEvidence(db, rule, row.version, String(row.digest))) });
      }
    }
    return { ...summary, versions };
  } finally { db.close(); }
}

export async function runStatus(args: string[], cwd: string) {
  let error = statusUsage;
  try {
    const flags = inspectionArgs(args, { "server-dir": { type: "string" }, config: { type: "string" },
      port: { type: "string" }, json: { type: "boolean" } });
    const options = await resolveInspectionBase(cwd, flags);
    if (flags.port) {
      if (!/^\d+$/.test(flags.port) || Number(flags.port) < 1 || Number(flags.port) > 65535) throw new Error();
      options.port = Number(flags.port);
    }
    error = "Could not inspect local Miopa status. Check the configuration and cache.";
    const live = await probe(options);
    const cached = options.sharedPolicy ? await readSnapshot(options).catch(() => undefined) : undefined;
    const document = cached?.document;
    const state = !options.sharedPolicy ? "NONE" : !cached ? "UNAVAILABLE" : !live ? "CACHED_ONLY" :
      live.revision === cached.document.revision && live.policyId === policyId(cached.digest) ? "MATCH" : "DIFFERENT";
    const suspensions = Object.entries(document?.suspendedVersions ?? {}).flatMap(([name, versions]) =>
      Object.entries(versions).map(([version, { reason }]) => ({ name, version, reason })));
    const policy = { state, appliedRevision: live?.revision ?? null, cachedRevision: document?.revision ?? null,
      checkedAt: iso(live?.checked), validUntil: iso(live?.deadline), offline: live?.offline ?? null,
      cachedAt: iso(cached?.checked), cachedUntil: iso(cached?.deadline), appliedSuspensions: live?.suspendedCount ?? null,
      cachedSuspensions: suspensions };
    const github = await releaseStats(options, document?.githubReleases);
    const delivery = live?.delivery ?? "UNCONFIRMED";
    const exitCode = !live || state === "UNAVAILABLE" ? 2 :
      delivery !== "ACTIVE" || state === "DIFFERENT" || live.offline ? 1 : 0;
    const lines = flags.json ? [JSON.stringify({ delivery, policy, github, exitCode })] : [
      "Delivery: " + delivery,
      "Shared policy: " + state + " (applied " + (policy.appliedRevision ?? "-") + ", cached " + (policy.cachedRevision ?? "-") + ")",
      ...(live?.checked ? ["Last policy check: " + policy.checkedAt + ", valid until " + policy.validUntil +
        (live.offline ? " (offline)" : "")] : []),
      ...(cached ? ["Cached policy checked: " + policy.cachedAt + ", valid until " + policy.cachedUntil] : []),
      "Applied suspensions: " + (policy.appliedSuspensions ?? "unknown"),
      ...suspensions.map(row => (state === "MATCH" ? "  " : "  [cached] ") + row.name + "@" + row.version + " " + row.reason),
      "GitHub Releases: " + github.packages + " packages, " + github.cachedVersions + " cached archives, " +
        github.archiveBytes + " archive bytes, " + github.metadataBytes + " metadata bytes",
      ...github.versions.map(row => "  " + row.name + "@" + row.version + " checked " + (row.checkedAt ?? "-") +
        ", grace until " + (row.graceUntil ?? "-") + (row.restricted ? " (restricted)" : "")),
      ...(!live ? ["Cannot confirm a running Miopa. Check the local address, port and configuration."] : [])
    ];
    return { lines, exitCode };
  } catch { return inspectionError(args, error); }
}
