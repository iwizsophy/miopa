import path from "node:path";
import { openComparison, readReviewFile } from "./diff-git";
import { compareSharedPolicy } from "./diff-policy";
import { inspectionArgs, inspectionError } from "./inspection";
import { parsePolicy } from "./policy-document";
import { policyImpact } from "./policy-impact";
import { maxPolicyBytes } from "./policy-source";

export const policyValidateUsage = "miopa policy validate [--file <path>] [--json]";
export const policyDiffUsage = "miopa policy diff --base <ref> [--file <path>] [--lockfile <path>] [--json]";

const readOptions = { maxBytes: maxPolicyBytes, preserveBOM: true };

export async function runPolicyReview(args: string[], cwd: string) {
  const [command, ...rest] = args;
  let error = policyValidateUsage + " or " + policyDiffUsage;
  try {
    if (command !== "validate" && command !== "diff") throw new Error();
    error = command === "validate" ? policyValidateUsage : policyDiffUsage;
    const values = inspectionArgs(rest, {
      file: { type: "string" }, json: { type: "boolean" },
      base: { type: "string" }, lockfile: { type: "string" }
    });
    if (command === "diff" ? !values.base : values.base || values.lockfile) throw new Error();
    const file = path.resolve(cwd, values.file ?? "miopa.policy.json");
    error = "Cannot resolve --base to a local Git commit.";
    const git = values.base ? await openComparison(cwd, values.base, readOptions) : undefined;

    error = "Cannot read policy. Check the file path, UTF-8 encoding and 1 MiB limit.";
    const text = await (git ? git.after(file) : readReviewFile(file, readOptions));
    if (text === undefined) throw new Error();
    error = "Invalid shared policy. Check the schema, duplicate keys, revision, expiration, sources, security and allowlist.";
    const next = await parsePolicy(text);
    if (next.expiresAt && Date.parse(next.expiresAt) <= Date.now()) {
      return inspectionError(args, "Shared policy has expired.");
    }
    const status = { revision: next.revision, expiresAt: next.expiresAt ?? null };
    if (!git) {
      const message = "Valid shared policy revision " + next.revision +
        (next.expiresAt ? ", expires " + next.expiresAt : "") + ".";
      return { lines: [values.json ? JSON.stringify({ ...status, exitCode: 0 }) : message], exitCode: 0 };
    }

    // An expired base may need renewal. Only the proposed document has to be
    // current, but both documents must parse and changed bytes require a bump.
    error = "Cannot read or validate the policy in the base commit.";
    const original = await git.before(file);
    const previous = original === undefined ? undefined : await parsePolicy(original);
    if (previous && original !== text && next.revision <= previous.revision) {
      return inspectionError(args, "Increase revision for every policy change, including whitespace and reversions.");
    }
    error = "Cannot compare shared policies.";
    const reviews = compareSharedPolicy(previous, next);
    error = "Cannot inspect --lockfile. Supply a valid npm or pnpm lockfile.";
    const impact = values.lockfile ? await policyImpact(path.resolve(cwd, values.lockfile), previous, next) : [];
    const exitCode = reviews.length || impact.length ? 1 : 0;
    const baseRevision = previous?.revision ?? null;
    const lines = values.json ? [JSON.stringify({ ...status, baseRevision, reviews, impact, exitCode })] : [
      "Shared policy revision " + (baseRevision ?? "none") + " -> " + next.revision,
      ...reviews.map(item => "REVIEW " + item.code + " " + item.subject + " " + item.reason),
      ...impact.map(item => "IMPACT " + item.name + "@" + item.version + " " + item.before + " -> " + item.after),
      "REVIEW=" + reviews.length + " IMPACT=" + impact.length
    ];
    return { lines, exitCode };
  } catch {
    // Git, parse errors and filenames may contain credentials.
    return inspectionError(args, error);
  }
}
