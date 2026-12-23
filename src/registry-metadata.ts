import semver from "semver";

type JsonObject = Record<string, unknown>;

function assertJsonObject(value: unknown): JsonObject {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("Expected object JSON payload.");
  }

  return value as JsonObject;
}

// A publication date or policy result must always refer to the requested
// package and the exact version key. Older public entries can lack dist.
export function registryMetadata(value: unknown, name?: string, requireArchives = false): JsonObject {
  const metadata = assertJsonObject(value);
  if (!name) return metadata;
  if (metadata.name !== undefined && metadata.name !== name) throw new Error("Unexpected registry package.");
  if (metadata.versions === undefined && !requireArchives) return metadata;
  const versions = assertJsonObject(metadata.versions);
  for (const [version, entry] of Object.entries(versions)) {
    const record = assertJsonObject(entry);
    if (!semver.valid(version) || (record.name !== undefined && record.name !== name) ||
        (record.version !== undefined && record.version !== version)) throw new Error("Unexpected registry version.");
    if (requireArchives) {
      const dist = assertJsonObject(record.dist);
      if (typeof dist.tarball !== "string" || !dist.tarball.trim()) throw new Error("Missing archive URL.");
    }
  }
  return metadata;
}
