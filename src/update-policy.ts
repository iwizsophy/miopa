import { inspectionArgs } from "./inspection";
import { resolveStartCommandOptions } from "./config";
import { applyPolicy } from "./policy-document";
import { updatePolicy } from "./policy-store";
import { loadRegistryRouting } from "./package-sources";
import { registryRules } from "./registry-rules";

export const updatePolicyUsage = "miopa update-policy [--config <path>]";

export async function runUpdatePolicy(args: string[], cwd: string) {
  let values;
  try { values = inspectionArgs(args, { config: { type: "string" } }); }
  catch { throw new Error("Usage: " + updatePolicyUsage); }
  const options = await resolveStartCommandOptions(values.config ? ["--config=" + values.config] : [], cwd);
  const snapshot = await updatePolicy(options);
  const effective = applyPolicy(options, snapshot.document);
  // A successful download alone does not guarantee the snapshot can be
  // combined with this workstation's source assignments and approved pins.
  await loadRegistryRouting(effective);
  await registryRules(effective);
  return "Shared policy revision " + snapshot.document.revision + " verified. Cache valid until " +
    new Date(snapshot.deadline).toISOString() + ".";
}
