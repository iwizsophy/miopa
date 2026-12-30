import path from "node:path";
import { compatibilityReport, releaseFeatures } from "./compatibility";
import { openComparison, readReviewFile } from "./diff-git";
import { compareSharedPolicy } from "./diff-policy";
import { inspectionArgs, inspectionError } from "./inspection";
import { parsePolicy, policyReadOptions } from "./policy-document";
import { addGitHubPackage } from "./policy-add";
import { policySignatureCommand } from "./policy-sign";
import { retirePackage } from "./policy-retire";
import { policyImpact } from "./policy-impact";
import { impactLine, projectImpacts, projectLines } from "./policy-projects";

export const policyValidateUsage = "miopa policy validate [--file <path>] [--min-client <version>] [--json]";
export const policyDiffUsage = "miopa policy diff --base <ref> [--file <path>] [--lockfile <path> | --projects <path>] [--json]";

export async function runPolicyReview(args: string[], cwd: string) {
  const [command, ...rest] = args;
  if (command === "sign" || command === "verify") return policySignatureCommand(command, rest, cwd);
  if (command === "add") return addGitHubPackage(rest, cwd);
  if (command === "retire") return retirePackage(rest, cwd);
  let error = policyValidateUsage + " or " + policyDiffUsage;
  try {
    if (command !== "validate" && command !== "diff") throw new Error();
    error = command === "validate" ? policyValidateUsage : policyDiffUsage;
    const values = inspectionArgs(rest, {
      file: { type: "string" }, "min-client": { type: "string" }, json: { type: "boolean" },
      base: { type: "string" }, lockfile: { type: "string" }, projects: { type: "string" }
    });
    if (values.lockfile && values.projects) throw new Error();
    if (command === "diff" ? !values.base || values["min-client"] : values.base || values.lockfile || values.projects) throw new Error();
    const file = path.resolve(cwd, values.file ?? "miopa.policy.json");
    error = "Cannot resolve --base to a local Git commit.";
    const git = values.base ? await openComparison(cwd, values.base, policyReadOptions) : undefined;

    error = "Cannot read policy. Check the file path, UTF-8 encoding and 1 MiB limit.";
    const text = await (git ? git.after(file) : readReviewFile(file, policyReadOptions));
    if (text === undefined) throw new Error();
    error = "Invalid shared policy. Check the schema, duplicate keys, revision, expiration, sources, suspensions, security and allowlist.";
    const next = await parsePolicy(text);
    if (next.expiresAt && Date.parse(next.expiresAt) <= Date.now()) {
      return inspectionError(args, "Shared policy has expired.");
    }
    const status = { revision: next.revision, expiresAt: next.expiresAt ?? null };
    if (!git) {
      if (values["min-client"]) {
        error = "Supply an exact Miopa version for --min-client, for example 0.15.0.";
        return compatibilityReport(values["min-client"], [
          { source: "policy", revision: next.revision, features: releaseFeatures(next) }
        ], !!values.json, status);
      }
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
    const baseRevision = previous?.revision ?? null;
    const header = [
      "Shared policy revision " + (baseRevision ?? "none") + " -> " + next.revision,
      ...reviews.map(item => "REVIEW " + item.code + " " + item.subject + " " + item.reason)
    ];
    if (values.projects) {
      error = "Cannot inspect --projects. Supply a nonempty list of unique project names and relative lockfile paths.";
      const results = await projectImpacts(path.resolve(cwd, values.projects), previous, next);
      const exitCode = results.summary.errors ? 2 : reviews.length || results.summary.affected ? 1 : 0;
      const lines = values.json ? [JSON.stringify({ ...status, baseRevision, reviews, ...results, exitCode })]
        : [...header, ...projectLines(results), "REVIEW=" + reviews.length];
      return { lines, exitCode };
    }
    error = "Cannot inspect --lockfile. Supply a valid npm or pnpm lockfile.";
    const impact = values.lockfile ? await policyImpact(path.resolve(cwd, values.lockfile), previous, next) : [];
    const exitCode = reviews.length || impact.length ? 1 : 0;
    const lines = values.json ? [JSON.stringify({ ...status, baseRevision, reviews, impact, exitCode })] : [
      ...header, ...impact.map(impactLine), "REVIEW=" + reviews.length + " IMPACT=" + impact.length
    ];
    return { lines, exitCode };
  } catch {
    // Git, parse errors and filenames may contain credentials.
    return inspectionError(args, error);
  }
}
