import { createHash } from "node:crypto";

const algorithms = ["sha512", "sha384", "sha256", "sha1"] as const;

// Only the strongest supported digest in an SRI list can authorize a match.
function strongest(integrity: string) {
  const tokens = integrity.trim().split(/\s+/).map(token => token.split("?", 1)[0]);
  for (const algorithm of algorithms) {
    if (tokens.some(token => token.startsWith(algorithm + "-"))) return { tokens, algorithm };
  }
}

export function matchesLockIntegrity(bytes: Buffer, integrity: string): boolean {
  const choice = strongest(integrity);
  if (!choice) return false;
  const { tokens, algorithm } = choice;
  return tokens.includes(algorithm + "-" + createHash(algorithm).update(bytes).digest("base64"));
}

// Keep only digests while checking many projects, never all the release bodies.
// Reuse the SHA-512 integrity and SHA-256 digest from local verification.
export function proposalIntegrity(bytes: Buffer, digest: string, integrity: string) {
  const hashes = {
    sha512: integrity,
    sha384: "sha384-" + createHash("sha384").update(bytes).digest("base64"),
    sha256: "sha256-" + Buffer.from(digest.slice(7), "hex").toString("base64"),
    sha1: "sha1-" + createHash("sha1").update(bytes).digest("base64")
  };
  return (lock: string) => {
    const choice = strongest(lock);
    return !!choice && choice.tokens.includes(hashes[choice.algorithm]);
  };
}

// With no body, a GitHub SHA-256 or Miopa SHA-512 URL may still contradict
// the lockfile. Absence of a contradiction is never proof of matching bytes.
export function compatibleLockIntegrity(integrity: string, digest: string, hash?: string): boolean {
  const choice = strongest(integrity);
  if (!choice) return false;
  const { tokens, algorithm } = choice;
  if (algorithm === "sha256") return tokens.includes("sha256-" + Buffer.from(digest.slice(7), "hex").toString("base64"));
  if (algorithm === "sha512" && hash !== undefined) {
    return tokens.includes("sha512-" + Buffer.from(hash, "base64url").toString("base64"));
  }
  const size = createHash(algorithm).digest().length;
  return tokens.some(token => {
    const value = token.slice(algorithm.length + 1);
    const decoded = Buffer.from(value, "base64");
    return token.startsWith(algorithm + "-") && decoded.length === size && decoded.toString("base64") === value;
  });
}
