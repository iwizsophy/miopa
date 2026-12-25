import path from "node:path";
import { readReviewFile } from "./diff-git";
import { inspectionArgs, inspectionError } from "./inspection";
import { isInstallablePackageName } from "./package-name";
import { parsePolicy, policyReadOptions, type PolicyDocument } from "./policy-document";
import { parsePolicyJson } from "./policy-json";

export const policyRetireUsage = "miopa policy retire <package> [--file <path>]";

// Emit a proposed document. Editing a policy in place or pushing it would
// skip the operator's review of the new revision and affected projects.
export async function retirePackage(args: string[], cwd: string) {
  let error = policyRetireUsage;
  try {
    const [input, ...rest] = args;
    if (!isInstallablePackageName(input)) throw new Error();
    const name = input.toLowerCase();
    const { file } = inspectionArgs(rest, { file: { type: "string" } });
    error = "Cannot retire a package from an invalid, unreadable or expired shared policy.";
    const text = await readReviewFile(path.resolve(cwd, file ?? "miopa.policy.json"), policyReadOptions);
    if (!text) throw new Error();
    const current = await parsePolicy(text);
    if (current.expiresAt && Date.parse(current.expiresAt) <= Date.now()) throw new Error();
    const next = parsePolicyJson(text) as PolicyDocument;
    const rules = next.githubReleases;
    const key = rules && Object.keys(rules).find(k => k.toLowerCase() === name);
    error = "Expected an existing GitHub Releases mapping for the requested name.";
    if (!rules || !key) throw new Error();
    delete rules[key];
    if (!Object.keys(rules).length) delete next.githubReleases;
    const sources = next.packageSources ?? {};
    const selector = Object.keys(sources).find(k => k.toLowerCase() === name) ?? name;
    next.packageSources = { ...sources, [selector]: "local" };
    next.revision++;
    error = "Cannot generate a valid next policy. Check the revision and 1 MiB size limit.";
    const candidate = JSON.stringify(next, null, 2);
    await parsePolicy(candidate + "\n");
    return { lines: [candidate], exitCode: 0 };
  } catch {
    return inspectionError(args, error);
  }
}
