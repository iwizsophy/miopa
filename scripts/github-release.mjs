import assert from "node:assert/strict";
import { hash } from "node:crypto";
import { appendFileSync, readFileSync } from "node:fs";

// The release job checks out just this file. It has no project dependencies.
const {
  GH_TOKEN, GITHUB_REPOSITORY, GITHUB_REF, GITHUB_SHA, GITHUB_RUN_ID,
  GITHUB_OUTPUT, GITHUB_STEP_SUMMARY, VERSION
} = process.env;
const prerelease = GITHUB_REF === "refs/heads/develop";
assert(GH_TOKEN && GITHUB_REPOSITORY === "iwizsophy/miopa");
assert(prerelease || GITHUB_REF === "refs/heads/main");
assert.match(GITHUB_SHA, /^[a-f0-9]{40}$/);
assert.match(GITHUB_RUN_ID, /^[1-9]\d*$/);
const suffix = prerelease ? "-dev." + GITHUB_RUN_ID : "";
assert.match(VERSION, /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(-dev\.\d+)?$/);
assert.equal(VERSION, VERSION.split("-")[0] + suffix);

const tag = "v" + VERSION;
const archive = "miopa-" + VERSION + ".tgz";
const files = [archive, archive + ".metadata.json"].map(name => {
  const bytes = readFileSync("release/" + name);
  return { name, bytes, digest: "sha256:" + hash("sha256", bytes) };
});

async function github(path, { method = "GET", json, file, optional = false } = {}) {
  const host = file ? "uploads.github.com" : "api.github.com";
  const response = await fetch(`https://${host}/repos/${GITHUB_REPOSITORY}/${path}`, {
    method, redirect: "error",
    headers: {
      Authorization: "Bearer " + GH_TOKEN,
      "Content-Type": file ? "application/octet-stream" : "application/json"
    },
    body: file ?? JSON.stringify(json)
  });
  if (optional && response.status === 404) return null;
  assert(response.ok, `GitHub ${method} ${path} failed (HTTP ${response.status})`);
  return response.json();
}

async function checkTag(required) {
  const ref = await github("git/ref/tags/" + tag, { optional: !required });
  if (!ref) return;
  // Resolve annotated tags to their commit, not the tag object.
  const commit = await github("commits/refs/tags/" + tag);
  assert.equal(commit.sha, GITHUB_SHA, "Tag points to a different commit");
}

function checkRelease(release, draft) {
  assert(Number.isSafeInteger(release.id) && release.id > 0);
  assert.equal(release.tag_name, tag);
  assert.equal(release.draft, draft, "Inspect the existing draft before retrying");
  assert.equal(release.prerelease, prerelease, "Unexpected release type");
  assert.equal(release.assets.length, files.length, "Unexpected release assets");
  for (const file of files) {
    const asset = release.assets.find(item => item.name === file.name);
    assert(asset?.state === "uploaded" && asset.size === file.bytes.length && asset.digest === file.digest,
      "Missing or mismatched release asset: " + file.name);
  }
}

async function createRelease() {
  // A lookup by tag cannot see an unpublished draft. Never replace one.
  for (let page = 1; ; page++) {
    const entries = await github("releases?per_page=100&page=" + page);
    assert(!entries.some(entry => entry.tag_name === tag), "Inspect the existing release or draft");
    if (entries.length < 100) break;
  }
  await checkTag(false);
  const body = [
    prerelease ? "Development build for testing." : "Stable release.",
    "Commit " + GITHUB_SHA, "", "~~~sh", "npm install ./" + archive, "~~~", "",
    "SHA-256", "~~~", ...files.map(f => f.digest.slice(7) + "  " + f.name), "~~~"
  ].join("\n");
  const draft = await github("releases", { method: "POST", json: {
    tag_name: tag, target_commitish: GITHUB_SHA, name: "Miopa " + tag, body, draft: true, prerelease
  } });
  assert(draft.draft && Number.isSafeInteger(draft.id) && draft.id > 0);
  const path = "releases/" + draft.id;
  for (const file of files) {
    await github(path + "/assets?name=" + file.name, { method: "POST", file: file.bytes });
  }
  const uploaded = await github(path);
  checkRelease(uploaded, true);
  assert.equal(uploaded.target_commitish, GITHUB_SHA);
  await checkTag(false);
  await github(path, { method: "PATCH", json: {
    draft: false, prerelease, make_latest: prerelease ? "false" : "true"
  } });
  return draft.id;
}

// A new dispatch after a failed npm job may reuse only an identical release.
const byTag = "releases/tags/" + tag;
const existing = await github(byTag, { optional: true });
const id = existing ? existing.id : await createRelease();
const published = existing ?? await github(byTag);
assert.equal(published.id, id);
checkRelease(published, false);
await checkTag(true);
appendFileSync(GITHUB_OUTPUT, `release-id=${id}\n`);
appendFileSync(GITHUB_STEP_SUMMARY, `[Miopa ${tag}](https://github.com/${GITHUB_REPOSITORY}/releases/tag/${tag})\n`);
