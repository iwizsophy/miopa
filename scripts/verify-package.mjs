import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { hash } from "node:crypto";
import { copyFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { auditDependencies } from "./audit-dependencies.mjs";
import { compileConsumer } from "./compile-consumer.mjs";

const archive = process.argv[2];
assert(process.env.npm_execpath && process.argv.length === 3 && archive.endsWith(".tgz"),
  "Usage: npm run verify:package -- <miopa.tgz>");
const locked = JSON.parse(readFileSync("package-lock.json", "utf8")).packages;
const registry = "https://registry.npmjs.org/";
const dir = mkdtempSync(join(tmpdir(), "miopa-consumer-"));
try {
  // The compiler lives in the checkout. Its dev-only @types packages must not
  // participate in resolution of declarations inside the installed package.
  copyFileSync(archive, join(dir, "candidate.tgz"));
  writeFileSync(join(dir, "package.json"), JSON.stringify({
    name: "miopa-package-test", version: "0.0.0", private: true,
    dependencies: { miopa: "file:./candidate.tgz" }
  }));
  const run = (args) => execFileSync(process.execPath, args, { cwd: dir, stdio: "inherit", timeout: 120_000 });
  const install = [process.env.npm_execpath, "install", "--ignore-scripts", "--package-lock=true",
    "--no-audit", "--no-fund", "--registry=" + registry, "--cache=" + join(dir, "cache")];
  run([...install, "--omit=dev"]);
  const consumer = JSON.parse(readFileSync(join(dir, "package-lock.json"), "utf8")).packages;
  assert.equal(consumer["node_modules/miopa"].integrity, "sha512-" + hash("sha512", readFileSync(archive), "base64"));
  const pkg = JSON.parse(readFileSync(join(dir, "node_modules/miopa/package.json"), "utf8"));
  assert.equal(pkg.name, "miopa");
  assert.deepEqual(pkg.dependencies, locked[""].dependencies);
  auditDependencies(dir);

  // Add only the consumer's Node types, after auditing the untouched runtime lock.
  run([...install, "--no-save", "@types/node@" + locked["node_modules/@types/node"].version]);
  for (const name of ["example.cts", "example.mts"]) {
    copyFileSync("test/package-consumer.ts", join(dir, name));
  }
  compileConsumer(dir);
  run(["example.cjs"]);
  run(["example.mjs"]);
  console.log("Verified public declarations and CommonJS and ESM imports from the installed archive.");
} finally {
  rmSync(dir, { recursive: true, force: true, maxRetries: 4 });
}
