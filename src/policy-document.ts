import { parsePolicyJson } from "./policy-json";
import { parseAllowlist } from "./allowlist";
import { mergeSecurity, mergeSources } from "./policy-merge";
import { maxPolicyBytes } from "./policy-source";
import { validTimestamp } from "./timestamp";
import type { Allowlist, StartCommandOptions } from "./types";

export type PolicyDocument = {
  schemaVersion: 1;
  revision: number;
  expiresAt?: string;
  security?: StartCommandOptions["security"];
  packageSources?: StartCommandOptions["packageSources"];
  allowlist?: Allowlist;
};

export async function parsePolicy(text: string): Promise<PolicyDocument> {
  try {
    if (Buffer.byteLength(text) > maxPolicyBytes) throw new Error();
    const doc = parsePolicyJson(text) as PolicyDocument;
    if (doc.schemaVersion !== 1 || !Number.isSafeInteger(doc.revision) || doc.revision < 1 ||
        Object.keys(doc).some(k => !["schemaVersion", "revision", "expiresAt", "packageSources", "security", "allowlist"].includes(k)) ||
        (doc.expiresAt !== undefined && !validTimestamp(doc.expiresAt)) ||
        (doc.packageSources === undefined && doc.security === undefined && doc.allowlist === undefined)) throw new Error();
    // Do not normalize the document in place. The raw bytes identify the
    // revision and history retention remains a workstation setting.
    mergeSources(undefined, doc.packageSources);
    mergeSecurity(undefined, doc.security);
    if (doc.allowlist !== undefined) doc.allowlist = await parseAllowlist(JSON.stringify(doc.allowlist));
    return doc;
  } catch {
    // Validation errors may include private package names or user input.
    throw new Error("Invalid shared policy. Check its schema, revision, expiration, sources, security and allowlist.");
  }
}

export type EffectiveOptions = StartCommandOptions & {
  policyAllowlist?: Allowlist;
  policyRevision?: number;
};

export function applyPolicy(options: StartCommandOptions, doc: PolicyDocument): EffectiveOptions {
  return {
    ...options,
    packageSources: mergeSources(options.packageSources, doc.packageSources),
    security: mergeSecurity(options.security, doc.security),
    policyAllowlist: doc.allowlist,
    policyRevision: doc.revision
  };
}
