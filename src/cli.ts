#!/usr/bin/env node
import { resolveGenerateAllowlistCommandOptions, resolveStartCommandOptions } from "./config";
import { generateAllowlist } from "./generate-allowlist";
import { startServer } from "./server";
import { runUpdatePolicy, updatePolicyUsage } from "./update-policy";
import { policyRetireUsage } from "./policy-retire";
import { policyDiffUsage, policyValidateUsage, runPolicyReview } from "./policy-review";
import { diffUsage, runDiff } from "./diff";
import { checkUsage, runCheck } from "./check";
import { scanUsage, runScan } from "./scan";
import { explainUsage, runExplain } from "./explain";
import { doctorUsage, runDoctor } from "./doctor";
import { importUsage, runImport } from "./import-package";
import { releaseVerifyUsage, runReleaseVerify } from "./release-verify";
import { generateMetadataUsage, runGenerateMetadata } from "./release-metadata";
import { refreshUsage, runRefresh } from "./refresh-metadata";

function printUsage(): void {
  console.error(`Usage:
  miopa start [--config <path>] [--mode <record|enforce|through>] [--host <host>] [--port <port>] [--local-dir <folder>] [--allowlist <path>] [--log-file <path>] [--upstream-registry <url>] [--expose-request-id-header]
  ${updatePolicyUsage}
  ${policyValidateUsage}
  ${policyRetireUsage}
  ${policyDiffUsage}
  miopa update-osv [--full]
  ${explainUsage}
  ${scanUsage}
  ${checkUsage}
  ${diffUsage}
  miopa generate-allowlist [--logs <path>] [--lockfile <path>] [--out <path>]
  ${generateMetadataUsage}
  ${releaseVerifyUsage}
  ${refreshUsage}
  ${importUsage}
  ${doctorUsage}`);
}

async function main(): Promise<void> {
  const [command, ...rest] = process.argv.slice(2);
  const cwd = process.cwd();

  if (!command || ["--help", "-h", "help"].includes(command) ||
      (command === "release" && rest.length === 2 && rest[0] === "verify" && ["--help", "-h"].includes(rest[1])) ||
      (command === "policy" && rest.length === 2 && ["validate", "diff", "retire"].includes(rest[0]) && ["--help", "-h"].includes(rest[1])) ||
      (["start", "policy", "release", "generate-allowlist", "generate-metadata", "refresh", "import", "update-policy", "update-osv", "explain", "scan", "check", "diff"].includes(command) &&
        rest.length === 1 && ["--help", "-h"].includes(rest[0]))) {
    printUsage();
    process.exitCode = 0;
    return;
  }

  if (command === "start") {
    const options = await resolveStartCommandOptions(rest, cwd);
    const server = await startServer(options);

    const shutdown = async (): Promise<void> => {
      await server.close();
      process.exit(0);
    };

    process.on("SIGINT", shutdown);
    process.on("SIGTERM", shutdown);
    return;
  }

  if (command === "update-policy") {
    console.log(await runUpdatePolicy(rest, cwd));
    return;
  }

  if (command === "update-osv") {
    if (rest.length && (rest.length !== 1 || rest[0] !== "--full")) throw new Error("Usage: miopa update-osv [--full]");
    const { updateOsv, osvDirectory } = await import("./osv-store.js");
    const { full, changes } = await updateOsv(rest.length === 1);
    console.log(`OSV ${full ? "snapshot" : "incremental update"}: ${changes} ${changes === 1 ? "record" : "records"} in ${osvDirectory()}.`);
    return;
  }

  if (command === "generate-allowlist") {
    const options = resolveGenerateAllowlistCommandOptions(rest, cwd);
    const result = await generateAllowlist(options);
    console.error(`Generated allowlist at ${options.outPath} (${Object.keys(result.packages).length} packages).`);
    return;
  }

  if (command === "generate-metadata") {
    console.log(await runGenerateMetadata(rest, cwd));
    return;
  }

  if (command === "refresh") {
    for (const { name, versions, archives } of await runRefresh(rest, cwd)) {
      console.log(`Refreshed ${name}: ${versions} versions, ${archives} archive downloads.`);
    }
    return;
  }

  if (command === "import") {
    const { name, version, created, importDirectory } = await runImport(rest, cwd);
    console.log(`${created ? "Registered" : "Already registered"} ${name}@${version} as local in ${importDirectory}. Restart a running Miopa to apply registrations.`);
    return;
  }

  if (command === "explain" || command === "doctor" || command === "scan" || command === "check" || command === "diff" || command === "policy" || command === "release") {
    if (rest.length === 1 && ["--help", "-h"].includes(rest[0])) {
      console.log(doctorUsage);
      return;
    }
    try {
      const run = { explain: runExplain, doctor: runDoctor, scan: runScan, check: runCheck, diff: runDiff, policy: runPolicyReview, release: runReleaseVerify }[command];
      const report = await run(rest, cwd);
      console.log(report.lines.join("\n"));
      process.exitCode = report.exitCode;
    } catch (error) {
      console.error(error instanceof Error ? error.message : "Could not inspect package policy.");
      process.exitCode = 2;
    }
    return;
  }

  printUsage();
  throw new Error(`Unknown command: ${command}`);
}

void main().catch((error) => {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
});
