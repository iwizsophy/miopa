import { inspectionArgs } from "./inspection";
import { resolveStartCommandOptions } from "./config";
import { applyPolicy } from "./policy-document";
import { updatePolicy, workstationNames } from "./policy-store";
import { loadRegistryRouting } from "./package-sources";
import { registryRules } from "./registry-rules";

export const updatePolicyUsage = "miopa update-policy [--config <path>]";

export async function runUpdatePolicy(args: string[], cwd: string) {
  let values;
  try { values = inspectionArgs(args, { config: { type: "string" } }); }
  catch { throw new Error("Usage: " + updatePolicyUsage); }
  const options = await workstationNames(await resolveStartCommandOptions(values.config ? ["--config=" + values.config] : [], cwd));
  const snapshot = await updatePolicy(options, false, undefined, async state => {
    const effective = applyPolicy(options, state.document);
    const routing = await loadRegistryRouting(effective);
    await registryRules(effective);
    if (state.document.unreserve) await routing.loadArchives();
  });
  return "Shared policy revision " + snapshot.document.revision + " verified. Cache valid until " +
    new Date(snapshot.deadline).toISOString() + ".";
}
