import { createHash } from "node:crypto";
import { createGunzip } from "node:zlib";

// A pnpm tar hash covers the uncompressed tar stream. Only the default
// resource hash can be compared directly with Miopa's .tgz pins or URLs.
export type LockIntegrity = string | { tar: string };

export function archiveIntegrity(integrity?: LockIntegrity) {
  return typeof integrity === "string" ? integrity : undefined;
}

const algorithms = ["sha512", "sha384", "sha256", "sha1"] as const;

// Only the strongest supported digest in an SRI list can authorize a match.
function strongest(integrity: LockIntegrity) {
  const value = typeof integrity === "string" ? integrity : integrity.tar;
  const tokens = value.trim().split(/\s+/).map(token => token.split("?", 1)[0]);
  for (const algorithm of algorithms) {
    if (tokens.some(token => token.startsWith(algorithm + "-"))) return { tokens, algorithm };
  }
}

// Stream the uncompressed bytes directly into the requested hashes. Do not
// keep an expanded copy or reserialize the tar entries (padding matters).
async function tarDigests(bytes: Buffer, requested: readonly string[]) {
  const hashes = requested.map(algorithm => [algorithm, createHash(algorithm)] as const);
  const gunzip = createGunzip();
  gunzip.end(bytes);
  for await (const chunk of gunzip) {
    for (const [, hash] of hashes) hash.update(chunk);
  }
  return new Map(hashes.map(([algorithm, hash]) => [algorithm, algorithm + "-" + hash.digest("base64")]));
}

export async function matchesLockIntegrity(bytes: Buffer, integrity: LockIntegrity): Promise<boolean> {
  const choice = strongest(integrity);
  if (!choice) return false;
  const { tokens, algorithm } = choice;
  if (typeof integrity === "string") return tokens.includes(algorithm + "-" + createHash(algorithm).update(bytes).digest("base64"));
  try {
    return tokens.includes((await tarDigests(bytes, [algorithm])).get(algorithm)!);
  } catch {
    // Invalid or truncated gzip data cannot satisfy a tar integrity claim.
    return false;
  }
}

// Keep only digests while checking many projects, never all the release bodies.
// Reuse the SHA-512 integrity and SHA-256 digest from local verification.
export async function proposalIntegrity(bytes: Buffer, digest: string, integrity: string) {
  const hashes = {
    sha512: integrity,
    sha384: "sha384-" + createHash("sha384").update(bytes).digest("base64"),
    sha256: "sha256-" + Buffer.from(digest.slice(7), "hex").toString("base64"),
    sha1: "sha1-" + createHash("sha1").update(bytes).digest("base64")
  };
  const tar = await tarDigests(bytes, algorithms);
  return (lock: LockIntegrity) => {
    const choice = strongest(lock);
    if (!choice) return false;
    return choice.tokens.includes(typeof lock === "string" ? hashes[choice.algorithm] : tar.get(choice.algorithm)!);
  };
}

// With no body, a GitHub SHA-256 or Miopa SHA-512 URL may still contradict
// the lockfile. Absence of a contradiction is never proof of matching bytes.
export function compatibleLockIntegrity(integrity: LockIntegrity, digest: string, hash?: string): boolean {
  const choice = strongest(integrity);
  if (!choice) return false;
  const { tokens, algorithm } = choice;
  if (typeof integrity === "string" && algorithm === "sha256") return tokens.includes("sha256-" + Buffer.from(digest.slice(7), "hex").toString("base64"));
  if (typeof integrity === "string" && algorithm === "sha512" && hash !== undefined) {
    return tokens.includes("sha512-" + Buffer.from(hash, "base64url").toString("base64"));
  }
  const size = createHash(algorithm).digest().length;
  return tokens.some(token => {
    const value = token.slice(algorithm.length + 1);
    const decoded = Buffer.from(value, "base64");
    return token.startsWith(algorithm + "-") && decoded.length === size && decoded.toString("base64") === value;
  });
}
