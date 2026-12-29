import { execFile } from "node:child_process";
import path from "node:path";
import { promisify } from "node:util";
import semver from "semver";
import { githubCli } from "./github-cli";
import type { CheckedAsset, ReleaseTag } from "./github-release-policy";
import { parsePolicyJson } from "./policy-json";
import type { ReleaseFiles } from "./release-metadata";

const messages = {
  GITHUB_ATTESTATION_MISSING: "An immutable GitHub release with both the archive and published metadata is required.",
  GITHUB_ATTESTATION_INVALID: "Release attestation does not match the repository, release, tag, commit or assets.",
  GITHUB_ATTESTATION_UNAVAILABLE: "Could not complete gh release verify. Check GitHub CLI, access and connectivity."
};

export class AttestationError extends Error {
  constructor(readonly code: keyof typeof messages) { super(messages[code]); }
  get incomplete() { return this.code === "GITHUB_ATTESTATION_UNAVAILABLE"; }
}

const invalid = () => new AttestationError("GITHUB_ATTESTATION_INVALID");
type Asset = Pick<CheckedAsset, "name" | "digest" | "size">;
export type ReleaseProof = {
  repository: string; releaseId: number; tag: string; commit: string; archive: Asset; metadata: Asset;
};

export function requireImmutable(tag: ReleaseTag, files: ReleaseFiles) {
  if (!tag.immutable || !files.metadata) throw new AttestationError("GITHUB_ATTESTATION_MISSING");
  if (!tag.tagName || !/^v?[0-9][0-9A-Za-z.+-]*$/.test(tag.tagName) || semver.valid(tag.tagName) !== tag.version) throw invalid();
  return { name: tag.tagName, metadata: files.metadata };
}

export async function verifyReleaseStatement(repository: string, tag: string, token: string | undefined) {
  let text: string;
  try {
    if (!token || /[^\x21-\x7e]/.test(token)) throw new Error();
    const executable = await githubCli();
    const { GH_DEBUG, GITHUB_TOKEN, GH_ENTERPRISE_TOKEN, GITHUB_ENTERPRISE_TOKEN, ...env } = process.env;
    const result = await promisify(execFile)(executable,
      ["release", "verify", tag, "--repo", "github.com/" + repository, "--format", "json"], {
        cwd: path.dirname(executable), windowsHide: true, timeout: 30_000, maxBuffer: 8 * 1024 * 1024, encoding: "utf8",
        env: { ...env, GH_HOST: "github.com", GH_TOKEN: token, GH_PROMPT_DISABLED: "1", GH_NO_UPDATE_NOTIFIER: "1" }
      });
    text = result.stdout;
  } catch {
    // An unclassified CLI failure cannot establish either trust or an outage.
    // Never grant offline access on the basis of stderr.
    throw new AttestationError("GITHUB_ATTESTATION_UNAVAILABLE");
  }
  return parseVerifiedStatement(text);
}

// Consume only the statement returned after successful signature verification.
// The adjacent unverified bundle and CLI diagnostics are never authoritative.
export function parseVerifiedStatement(text: string) {
  try {
    const result = (parsePolicyJson(text) as { verificationResult?: {
      signature?: { certificate?: { subjectAlternativeName?: string } };
      statement?: { _type?: string; predicateType?: string; predicate?: {
        repository?: string; databaseId?: string; tag?: string; purl?: string;
      }; subject?: { uri?: string; name?: string; digest?: { sha1?: string; sha256?: string } }[] };
    } })?.verificationResult;
    const statement = result?.statement;
    if (result?.signature?.certificate?.subjectAlternativeName !== "https://dotcom.releases.github.com" ||
        statement?._type !== "https://in-toto.io/Statement/v1" ||
        statement.predicateType !== "https://in-toto.io/attestation/release/v0.2" ||
        !Array.isArray(statement.subject)) throw invalid();
    const predicate = statement.predicate;
    if (typeof predicate?.repository !== "string" || typeof predicate.tag !== "string" ||
        typeof predicate.databaseId !== "string" || typeof predicate.purl !== "string") throw invalid();
    const purl = "pkg:github/" + predicate.repository + "@" + predicate.tag;
    if (predicate.purl !== purl) throw invalid();
    const files = new Map<string, string>();
    let commit: string | undefined;
    for (const item of statement.subject) {
      if (item.uri !== undefined) {
        const sha = item.digest?.sha1;
        if (item.uri !== purl || item.name !== undefined || commit || typeof sha !== "string" || !/^[a-f0-9]{40}$/.test(sha)) throw invalid();
        commit = sha;
      } else {
        const sha = item.digest?.sha256;
        if (!item.name || typeof item.name !== "string" || files.has(item.name) ||
            typeof sha !== "string" || !/^[a-f0-9]{64}$/.test(sha)) throw invalid();
        files.set(item.name, "sha256:" + sha);
      }
    }
    if (!commit) throw invalid();
    return { repository: predicate.repository.toLowerCase(), tag: predicate.tag, id: predicate.databaseId, commit, files };
  } catch { throw invalid(); }
}

export type VerifiedStatement = ReturnType<typeof parseVerifiedStatement>;

export function bindAttestation(statement: VerifiedStatement, repository: string, tag: ReleaseTag,
  commit: string, files: ReleaseFiles): ReleaseProof {
  const { name, metadata } = requireImmutable(tag, files);
  const asset = ({ name, digest, size }: CheckedAsset) => ({ name, digest, size });
  if (statement.repository !== repository || statement.tag !== name || statement.id !== String(tag.id) ||
      statement.commit !== commit || statement.files.get(files.archive.name) !== files.archive.digest ||
      statement.files.get(metadata.name) !== metadata.digest) throw invalid();
  return { repository, releaseId: tag.id, tag: name, commit, archive: asset(files.archive), metadata: asset(metadata) };
}
