// Compile this public API inventory as both .cts and .mts outside the checkout.
import { strict as assert } from "node:assert";
import {
  buildGeneratedAllowlist, canonicalizePackageName, collectVersionsFromLockfile,
  collectVersionsFromNpmLockfile, collectVersionsFromPnpmLockfile, createServer,
  evaluatePackageVersion, generateAllowlist, loadAllowlist, loadNpmConfig,
  resolveAuthorizationHeader, resolveGenerateAllowlistCommandOptions, resolveRegistryForPackage,
  resolveStartCommandOptions, startServer,
  type Allowlist, type AuditEvent, type GenerateAllowlistCommandOptions, type MiopaMode, type StartCommandOptions
} from "miopa";

const mode: MiopaMode = "enforce";
const config: Pick<StartCommandOptions, "security" | "mode"> = {
  mode, security: { denylist: { example: "^1.0.0" } }
};
// @ts-expect-error The public configuration takes SemVer strings, not numbers.
const invalid: StartCommandOptions["security"] = { denylist: { example: 1 } };
const generate: (options: GenerateAllowlistCommandOptions) => Promise<Allowlist> = generateAllowlist;
const event: Pick<AuditEvent, "mode"> = { mode };
assert.equal(event.mode, config.mode);

for (const fn of [collectVersionsFromLockfile, collectVersionsFromNpmLockfile, collectVersionsFromPnpmLockfile,
  createServer, generate, loadAllowlist, loadNpmConfig, resolveAuthorizationHeader, resolveGenerateAllowlistCommandOptions,
  resolveRegistryForPackage, resolveStartCommandOptions, startServer]) assert.equal(typeof fn, "function");
const name = canonicalizePackageName("Miopa");
assert.equal(name, "miopa");
const policy: Allowlist = buildGeneratedAllowlist(new Map([[name, new Set(["1.0.0"])]]));
assert.equal(evaluatePackageVersion(policy, name, "1.0.0").allowed, true);
assert.equal(evaluatePackageVersion(policy, name, "2.0.0").allowed, false);
