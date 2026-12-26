import { realpath, writeFile } from "node:fs/promises";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";

import { checkAsset, selectAsset, type CheckedAsset, type ReleaseAsset, type ReleasePolicy } from "./github-release-policy";
import { describeArchive, inspectArchive, readRegularFile, type LocalArchive } from "./local-packages";
import { isInstallablePackageName } from "./package-name";
import { parsePolicyJson } from "./policy-json";
import { sha256 } from "./release-cache";

export const metadataSuffix = ".metadata.json";
export const metadataLimit = 1024 * 1024;
export type ReleaseFiles = { archive: CheckedAsset; metadata?: CheckedAsset };

export function releaseFiles(rule: ReleasePolicy, version: string, assets: ReleaseAsset[]): ReleaseFiles {
  const archive = selectAsset(rule, version, assets);
  const matches = assets.filter(asset => asset.name === archive.name + metadataSuffix);
  if (matches.length === 0) return { archive };
  if (matches.length !== 1) throw new Error("Ambiguous release metadata for " + version);
  const metadata = checkAsset(matches[0], version);
  if (metadata.id === archive.id || metadata.size > metadataLimit) throw new Error("Invalid release metadata asset for " + version);
  return { archive, metadata };
}

function checkManifest(manifest: LocalArchive["manifest"]): void {
  for (const field of ["dependencies", "devDependencies", "optionalDependencies", "peerDependencies"]) {
    const deps = manifest[field];
    if (deps !== undefined && (!deps || typeof deps !== "object" || Array.isArray(deps) ||
        Object.values(deps).some(value => typeof value !== "string"))) {
      throw new Error("Invalid " + field + " in release metadata.");
    }
  }
  const peers = manifest.peerDependenciesMeta;
  if (peers !== undefined && (!peers || typeof peers !== "object" || Array.isArray(peers) ||
      Object.values(peers).some(value => !value || typeof value !== "object" || Array.isArray(value) ||
        (Object.hasOwn(value, "optional") && typeof value.optional !== "boolean")))) {
    throw new Error("Invalid peerDependenciesMeta in release metadata.");
  }
}

// Only the separately published file has a new schema and size limit.
// Caching the result of an existing archive inspection must not change
// which legacy packages the gate accepts.
type MetadataSource = "published" | "derived";

export function encodeMetadata(archive: LocalArchive, file: { name: string; size: number; digest: string },
  source: MetadataSource): Buffer {
  if (source === "published") checkManifest(archive.manifest);
  const bytes = Buffer.from(JSON.stringify({
    schemaVersion: 1,
    archive: { name: file.name, size: file.size, sha256: file.digest, integrity: archive.integrity },
    manifest: archive.manifest
  }) + "\n");
  if (source === "published" && bytes.length > metadataLimit) throw new Error("Release metadata exceeds 1 MiB.");
  return bytes;
}

type MetadataAsset = Pick<CheckedAsset, "name" | "size" | "digest">;

export function decodeMetadata(bytes: Buffer, rule: ReleasePolicy, version: string, asset: MetadataAsset,
  source: MetadataSource): LocalArchive {
  return readMetadata(bytes, rule.name, rule.repository, version, asset, source);
}

// Only policy generation can discover a name. Existing routes must always
// require an exact match with the approved name.
export function discoverMetadata(bytes: Buffer, repository: string, version: string, asset: MetadataAsset): LocalArchive {
  return readMetadata(bytes, undefined, repository, version, asset, "published");
}

function readMetadata(bytes: Buffer, expected: string | undefined, repository: string, version: string, asset: MetadataAsset,
  source: MetadataSource): LocalArchive {
  let payload;
  try {
    if (source === "published" && bytes.length > metadataLimit) throw new Error();
    const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    payload = source === "published" ? parsePolicyJson(text) : JSON.parse(text);
  } catch {
    throw new Error("Invalid release metadata JSON for " + version);
  }
  const file = payload?.archive;
  const manifest = payload?.manifest;
  if (payload?.schemaVersion !== 1 || file?.name !== asset.name || file.size !== asset.size || file.sha256 !== asset.digest ||
      (expected === undefined ? !isInstallablePackageName(manifest?.name) || manifest.name !== manifest.name.toLowerCase() :
        manifest?.name !== expected) || manifest.version !== version || typeof file.integrity !== "string" ||
      !/^sha512-[A-Za-z0-9+/]{86}==$/.test(file.integrity)) {
    throw new Error("Release metadata does not match " + (expected ?? "package") + "@" + version);
  }
  if (source === "published") checkManifest(manifest);
  const digest = Buffer.from(file.integrity.slice(7), "base64");
  if ("sha512-" + digest.toString("base64") !== file.integrity) throw new Error("Invalid SHA-512 in release metadata.");
  // Build the local path and dist information ourselves. No URL in the
  // publisher's document is ever used to locate the release archive.
  return describeArchive("GitHub Releases " + repository + "@" + version, manifest, digest);
}

export function compareMetadata(metadata: LocalArchive, archive: LocalArchive): void {
  if (metadata.integrity !== archive.integrity || !isDeepStrictEqual(metadata.manifest, archive.manifest)) {
    throw new Error("Archive integrity or manifest differs from release metadata for " + archive.manifest.version);
  }
}

export const generateMetadataUsage = "miopa generate-metadata <file.tgz>";

export async function runGenerateMetadata(args: string[], cwd: string): Promise<string> {
  if (args.length !== 1 || !/\.tgz$/i.test(args[0]) || args[0].startsWith("--")) throw new Error(generateMetadataUsage);
  const input = path.resolve(cwd, args[0]);
  const name = path.basename(input);
  const file = path.join(await realpath(path.dirname(input)), name);
  const bytes = await readRegularFile(file);
  const archive = await inspectArchive(file, bytes, "release");
  const metadata = encodeMetadata(archive, { name, size: bytes.length, digest: sha256(bytes) }, "published");
  const output = file + metadataSuffix;
  try {
    await writeFile(output, metadata, { flag: "wx" });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    if (!metadata.equals(await readRegularFile(output))) throw new Error("Refusing to replace different metadata at " + output);
  }
  return output;
}
