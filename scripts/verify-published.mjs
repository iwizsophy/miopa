import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { hash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { pathToFileURL } from "node:url";

const repository = "iwizsophy/miopa";
const api = "https://api.github.com/repos/" + repository;
const origin = "https://github.com/" + repository;
const registry = "https://registry.npmjs.org";
const workflow = ".github/workflows/publish.yml";
const provenance = "https://slsa.dev/provenance/v1";
const stable = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;

export async function githubRelease({ version, run, expectedHash, token }, request = fetch) {
  assert.match(version, stable);
  assert.match(run, /^[1-9]\d*$/);
  const headers = token ? { Authorization: "Bearer " + token } : {};
  async function read(path) {
    const res = await request(api + path, { headers, redirect: "error", signal: AbortSignal.timeout(30000) });
    assert(res.ok, "GitHub returned " + res.status + " for " + path);
    return res.json();
  }
  const tag = "v" + version;
  const source = await read("/actions/runs/" + run);
  assert.equal(source.path, workflow);
  assert.equal(source.head_repository.full_name, repository);
  assert.equal(source.head_branch, "main");
  assert.equal(source.event, "workflow_dispatch");
  assert.match(source.head_sha, /^[a-f0-9]{40}$/);
  assert.equal((await read("/commits/refs/tags/" + tag)).sha, source.head_sha, "Release tag moved");
  const release = await read("/releases/tags/" + tag);
  assert.equal(release.tag_name, tag);
  assert.equal(release.draft, false);
  assert.equal(release.prerelease, false);
  const filename = "miopa-" + version + ".tgz";
  const assets = release.assets.filter(asset => asset.name === filename && asset.state === "uploaded");
  assert.equal(assets.length, 1, "Expected one uploaded GitHub archive");
  const file = await request(origin + "/releases/download/" + tag + "/" + filename, { signal: AbortSignal.timeout(60000) });
  assert(file.ok, "GitHub archive unavailable");
  const bytes = Buffer.from(await file.arrayBuffer());
  assert.equal(bytes.length, assets[0].size, "GitHub archive size mismatch");
  const sha256 = hash("sha256", bytes);
  assert.equal("sha256:" + sha256, assets[0].digest, "GitHub digest mismatch");
  if (expectedHash !== undefined) assert.equal(sha256, expectedHash, "Approved archive mismatch");
  return { version, run, commit: source.head_sha, sha512: hash("sha512", bytes) };
}

// npm audit signatures verifies registry signatures and attestations. Check the
// expected publish identity and artifact as well, independently of the dist-tag.
export function checkProvenance(data, { version, run, commit, sha512 }) {
  assert(data.invalid?.length === 0 && data.missing?.length === 0, "Invalid or missing npm signature or attestation");
  const verified = data.verified?.filter(item => item.name === "miopa" && item.version === version);
  assert.equal(verified?.length, 1, "Expected verified Miopa attestations from npm 12");
  const matches = verified[0].attestationBundles.filter(a => a.predicateType === provenance);
  assert.equal(matches.length, 1, "Expected one npm provenance attestation");
  const statement = JSON.parse(Buffer.from(matches[0].bundle.dsseEnvelope.payload, "base64").toString("utf8"));
  assert.equal(statement.predicateType, provenance);
  assert.deepEqual(statement.subject, [{ name: "pkg:npm/miopa@" + version, digest: { sha512 } }]);
  const { buildDefinition, runDetails } = statement.predicate;
  const source = buildDefinition.externalParameters.workflow;
  assert.equal(source.repository, origin);
  assert.equal(source.ref, "refs/heads/main");
  assert.equal(source.path, workflow);
  const inputs = buildDefinition.resolvedDependencies.filter(d => d.uri === "git+" + origin + "@refs/heads/main");
  assert.equal(inputs.length, 1);
  assert.equal(inputs[0].digest.gitCommit, commit);
  assert.equal(runDetails.metadata.invocationId, origin + "/actions/runs/" + run + "/attempts/1");
}

class Pending extends Error {}

async function npmJson(path, request) {
  const res = await request(registry + path, { signal: AbortSignal.timeout(30000), redirect: "error" });
  if ([404, 429, 500, 502, 503, 504].includes(res.status)) throw new Pending("Registry HTTP " + res.status);
  assert(res.ok, "Registry rejected the request: " + res.status);
  return res.json();
}

function transient(error) {
  return error instanceof Pending || error.name === "TimeoutError" ||
    ["ECONNRESET", "ETIMEDOUT", "EAI_AGAIN", "UND_ERR_CONNECT_TIMEOUT"].includes(error.cause?.code);
}

export async function retryAvailability(check, wait = sleep, attempts = 25) {
  for (let n = 1; ; n++) {
    try {
      return await check();
    } catch (error) {
      if (!transient(error) || n >= attempts) throw error;
      console.log("Waiting for npm (" + n + "/" + attempts + "): " + error.message);
      await wait(15000);
    }
  }
}

function newer(latest, target) {
  assert.match(latest, stable);
  const current = latest.split(".").map(BigInt);
  const wanted = target.split(".").map(BigInt);
  const i = current.findIndex((part, i) => part !== wanted[i]);
  return i >= 0 && current[i] > wanted[i];
}

function install(selector, expected, integrity, historical) {
  const target = expected.version;
  const dir = mkdtempSync(join(tmpdir(), "miopa-consumer-"));
  const read = path => JSON.parse(readFileSync(join(dir, path), "utf8"));
  const empty = join(dir, "empty.npmrc");
  function npm(...args) {
    try {
      const output = execFileSync(process.execPath, [process.env.npm_execpath, ...args,
        "--ignore-scripts", "--registry=" + registry + "/", "--userconfig=" + empty,
        "--cache=" + join(dir, "cache"), "--fetch-retries=0", "--fetch-timeout=30000"],
      { cwd: dir, encoding: "utf8", stdio: "pipe", timeout: 120000, maxBuffer: 16 * 1024 * 1024 });
      return output;
    } catch (error) {
      // Do not log full subprocess output (including raw attestation bundles).
      const code = /^npm (?:error|ERR!) code ([A-Z][A-Z0-9_]{1,40})$/m.exec(String(error.stderr))?.[1];
      if (["E404", "ETARGET", "E429", "E500", "E502", "E503", "E504", "ECONNRESET", "ETIMEDOUT", "EAI_AGAIN"].includes(code)) {
        throw new Pending("npm has not served " + selector + " yet (" + code + ")");
      }
      const stage = args[0] === "audit" ? "npm audit signatures" : "npm install";
      throw new Error(stage + " failed for " + selector + (code ? " (" + code + ")" : ""));
    }
  }
  try {
    writeFileSync(empty, "");
    writeFileSync(join(dir, "package.json"), '{"name":"miopa-consumer","private":true}');
    npm("install", selector, "--no-audit", "--no-fund", "--package-lock=true");
    const lock = read("package-lock.json").packages["node_modules/miopa"];
    const installed = read("node_modules/miopa/package.json");
    assert.equal(installed.name, "miopa");
    assert.equal(installed.version, lock.version);
    assert.equal(lock.resolved, registry + "/miopa/-/miopa-" + lock.version + ".tgz");
    if (selector === "miopa" && installed.version !== target) {
      if (!historical || !newer(installed.version, target)) throw new Pending("Name-only install returned " + installed.version);
      return installed.version;
    }
    assert.equal(installed.version, target);
    assert.equal(lock.integrity, integrity, "Installed archive differs from GitHub");
    checkProvenance(JSON.parse(npm("audit", "signatures", "--json", "--include-attestations")), expected);
    const bin = join(dir, "node_modules", ".bin", "miopa");
    const cli = process.platform === "win32"
      ? execFileSync("cmd.exe", ["/d", "/c", "node_modules\\.bin\\miopa.cmd --version"], { cwd: dir, encoding: "utf8", timeout: 15000 })
      : execFileSync(bin, ["--version"], { cwd: dir, encoding: "utf8", timeout: 15000 });
    assert.equal(cli.trim(), target, "Installed CLI version mismatch");
    return installed.version;
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
  }
}

export async function checkConsumers(expected, historical, request = fetch, consume = install) {
  const { version, sha512 } = expected;
  const pkg = await npmJson("/miopa", request);
  const latest = pkg["dist-tags"]?.latest;
  const dist = pkg.versions?.[version]?.dist;
  const integrity = "sha512-" + Buffer.from(sha512, "hex").toString("base64");
  if (!dist) throw new Pending("Version not indexed");
  assert.equal(dist.integrity, integrity, "Registry digest mismatch");
  assert.equal(dist.tarball, registry + "/miopa/-/miopa-" + version + ".tgz");
  if (!dist.signatures?.length || !dist.attestations) throw new Pending("Missing registry signature or attestation");
  const path = "/-/npm/v1/attestations/miopa@" + version;
  assert.equal(dist.attestations.url, registry + path);
  assert.equal(dist.attestations.provenance?.predicateType, provenance);
  if (!latest || (latest !== version && !(historical && newer(latest, version)))) throw new Pending("latest is " + latest);
  const pinned = consume("miopa@" + version, expected, integrity, false);
  const bare = consume("miopa", expected, integrity, historical);
  if (bare !== latest) throw new Pending("Dist-tag changed during installation");
  return "Verified miopa@" + pinned + " against GitHub and npm provenance. Name-only install (latest): " + bare +
    (bare !== pinned ? " (newer version, reported separately)." : " (verified).");
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { VERSION: version, PUBLISH_RUN: run, GH_TOKEN: token } = process.env;
  const approved = process.env.APPROVED_SHA256 || undefined;
  if (run === process.env.GITHUB_RUN_ID) assert.match(approved ?? "", /^[a-f0-9]{64}$/, "Missing CI digest");
  delete process.env.GH_TOKEN;
  assert(process.env.npm_execpath, "Use npm run verify:published");
  const expected = await githubRelease({ version, run, expectedHash: approved, token });
  const result = await retryAvailability(() => checkConsumers(expected, approved === undefined));
  console.log(result);
}
