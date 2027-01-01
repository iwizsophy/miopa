#!/usr/bin/env node
import { version as clientVersion } from "../package.json";
import { resolveStartCommandOptions } from "./config";
import { allowlistUsage, runGenerateAllowlist } from "./allowlist-command";
import { startServer } from "./server";
import { runInstall, runUsage } from "./run-install";
import { cacheUsage, runCache } from "./cache-command";
import { runStatus, statusUsage } from "./status";
import { runUpdatePolicy, updatePolicyUsage } from "./update-policy";
import { policySignUsage, policyVerifyUsage } from "./policy-sign";
import { policyAddUsage } from "./policy-add";
import { policyRetireUsage } from "./policy-retire";
import { policyDiffUsage, policyValidateUsage, runPolicyReview } from "./policy-review";
import { diffUsage, runDiff } from "./diff";
import { checkUsage, runCheck } from "./check";
import { scanUsage, runScan } from "./scan";
import { explainUsage, runExplain } from "./explain";
import { initUsage, runInit } from "./init";
import { doctorUsage, runDoctor } from "./doctor";
import { importUsage, runImport } from "./import-package";
import { releaseImpactUsage, runReleaseImpact } from "./release-impact";
import { releaseVerifyUsage, runReleaseVerify } from "./release-verify";
import { generateMetadataUsage, runGenerateMetadata } from "./release-metadata";
import { refreshUsage, runRefresh } from "./refresh-metadata";

function printUsage(): void {
  console.error(`Usage:
  miopa --version
  miopa start [--config <path>] [--mode <record|enforce|through>] [--host <host>] [--port <port>] [--local-dir <folder>] [--allowlist <path>] [--log-file <path>] [--upstream-registry <url>] [--expose-request-id-header]
  ${runUsage}
  ${updatePolicyUsage}
  ${statusUsage}
  ${cacheUsage}
  ${policyValidateUsage}
  ${policySignUsage}
  ${policyVerifyUsage}
  ${policyAddUsage}
  ${policyRetireUsage}
  ${policyDiffUsage}
  miopa update-osv [--full]
  ${explainUsage}
  ${scanUsage}
  ${checkUsage}
  ${diffUsage}
  ${allowlistUsage}
  ${generateMetadataUsage}
  ${releaseVerifyUsage}
  ${releaseImpactUsage}
  ${refreshUsage}
  ${importUsage}
  ${initUsage}
  ${doctorUsage}`);
}

async function main(): Promise<void> {
  const [command, ...rest] = process.argv.slice(2);
  if (command === "--version") {
    if (rest.length) {
      console.error("Usage: miopa --version");
      process.exitCode = 2;
    } else console.log(clientVersion);
    return;
  }
  const cwd = process.cwd();
  const addPolicy = command === "policy" && rest[0] === "add";

  if (command === "cache" && (rest.length === 1 || rest.length === 2 && ["list", "prepare", "prune", "verify", "repair"].includes(rest[0])) &&
      ["--help", "-h"].includes(rest.at(-1)!)) {
    console.log(cacheUsage);
    return;
  }
  if (!command || ["--help", "-h", "help"].includes(command) ||
      (addPolicy && rest.length === 3 && rest[1] === "github" && ["--help", "-h"].includes(rest[2])) ||
      (command === "release" && rest.length === 2 && ["verify", "impact"].includes(rest[0]) && ["--help", "-h"].includes(rest[1])) ||
      (command === "policy" && rest.length === 2 && ["validate", "sign", "verify", "diff", "retire", "add"].includes(rest[0]) && ["--help", "-h"].includes(rest[1])) ||
      (["start", "status", "policy", "release", "generate-allowlist", "generate-metadata", "refresh", "import", "update-policy", "update-osv", "explain", "scan", "check", "diff"].includes(command) &&
        rest.length === 1 && ["--help", "-h"].includes(rest[0]))) {
    printUsage();
    if (command === "release" && rest[0] === "verify") {
      console.error(`
  With no online options, verify the local archives and metadata only. Use a trusted policy.
  --published            Download the exact published archive and metadata and compare both with the local files.
  --check-dependencies   Follow direct and transitive internal dependencies using GitHub release metadata.
  --projects             Compare npm and pnpm lockfiles before and after adding the tag on a fresh machine.
  --json                 Include dependencyPath for dependencies and reasonCode and suggestions for findings.
  Use --published separately. --check-dependencies and --projects read GitHub metadata only. No package scripts run.
  If the target tag is observed, its files must match. Project findings include before.status and after.status.
  Exit 0 for success or warnings, 1 for failures, reviews or new losses, 2 for incomplete checks.`);
    }
    if (command === "release" && rest[0] === "impact") {
      console.error(`
  By default, inspect lockfiles offline. --policy-file simulates a suspension under a trusted policy.
  For GitHub mappings, inspect release and asset listings for possible replacements. No archive downloads.
  Exit 0 for no known use, 1 for affected locks, 2 for incomplete checks.`);
    }
    if (command === "status") {
      console.error(`
  Compare the running instance on loopback with this configuration's saved policy and cache.
  --json   Include delivery state, applied and cached revisions, suspensions and offline deadlines.
  Exit 0 for active delivery, 1 for pending changes, offline policy or a global stop, 2 for an incomplete check.`);
    }
    if (command === "generate-allowlist") {
      console.error(`
  --projects         Combine trusted npm and pnpm lockfiles. Use --plan, then --apply <planId>.
  --plan             Show generated pin changes and local/shared decisions without writing files.
  --apply <planId>   Recheck the same inputs and save only the reviewed update.
  --policy-file      Use a trusted policy file instead of the saved policy for the review.
  --json             Print one plan or error object for automation.`);
    }
    if (command === "policy" && rest[0] === "validate") {
      console.error(`
  --min-client     Check the policy against an exact Miopa version, such as 0.15.0.
  Exit 0 for compatible, 1 for incompatible, 2 for an unknown version or invalid input.`);
    }
    if (command === "check") {
      console.error(`
  --preview-verification   Compare current settings with mandatory policy signatures and release attestations online.
  --fresh-github   Compare live GitHub availability with an empty archive cache. Cannot be used offline.
  --require-local  Use with --offline to require local delivery with an empty npm cache or pnpm store.
  --projects       Read a trusted list of project names and lockfile paths relative to the list.
  --server-dir     Use one Miopa configuration directory for the listed projects.
  --stats          Report elapsed times, GitHub request and byte counts, and reused checks.
  --json           Include reasonCode and suggestions for problems, plus grouped issues with --projects.
  Example: miopa check --projects ./miopa.projects.json --server-dir ./gate --fresh-github --json`);
    }
    process.exitCode = 0;
    return;
  }

  if (command === "run") {
    if (rest.length === 1 && ["--help", "-h"].includes(rest[0])) {
      console.log(runUsage + "\n  Start a private loopback listener, check the selected lockfiles, then run the frozen install.\n  Use --allow-cached-github to check verified, unexpired archives on a temporary GitHub outage.\n  A failed or incomplete check stops the install even with a warm client cache.");
      return;
    }
    process.exitCode = await runInstall(rest, cwd);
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
    const { lines, exitCode } = await runGenerateAllowlist(rest, cwd);
    if (rest.includes("--json") || (!exitCode && (rest.includes("--plan") || rest.some(value => value.startsWith("--apply"))))) {
      console.log(lines.join("\n"));
    } else console.error(lines.join("\n"));
    process.exitCode = exitCode;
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

  if (command === "cache" || command === "init" || command === "status" || command === "explain" || command === "doctor" || command === "scan" || command === "check" || command === "diff" || command === "policy" || command === "release") {
    if ((rest.length === 1 || command === "doctor" && rest.length === 2 && rest[0] === "--upgrade") &&
        ["--help", "-h"].includes(rest.at(-1)!)) {
      console.log(command === "init" ? initUsage : doctorUsage + `
  --upgrade        Compare local settings, policy and optional locks with --from <version> offline.
  --require-command  Compare a CI command and option names without values, e.g. "check --offline --require-local". Repeatable.
  --policy-file    Check a local candidate in place of a cached policy. Verify its signature separately.
  Exit 0 for compatible, 1 for incompatible or 2 for an incomplete compatibility check.`);
      return;
    }
    try {
      const run = { cache: runCache, init: runInit, status: runStatus, explain: runExplain, doctor: runDoctor, scan: runScan, check: runCheck, diff: runDiff, policy: runPolicyReview, release: runReleaseVerify }[command];
      const report = command === "release" && rest[0] === "impact"
        ? await runReleaseImpact(rest.slice(1), cwd) : await run(rest, cwd);
      if ("workstation" in report && report.workstation) {
        console.error("Local configuration for all shared mappings (merge into miopa.config.json): " +
          JSON.stringify(report.workstation));
      }
      const output = report.lines.join("\n");
      if (addPolicy && report.exitCode !== 0) console.error(output);
      else console.log(output);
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
