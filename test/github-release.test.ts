import { spawnSync } from "node:child_process";
import { hash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { describe, expect, it } from "vitest";

const script = pathToFileURL(resolve("scripts/github-release.mjs")).href;
const repository = "iwizsophy/miopa";
const sha = "a".repeat(40);
const runId = "12345678901";
type Reply = [request: string, json: unknown, status?: number];
const missing = (request: string): Reply => [request, {}, 404];

// Replace fetch before loading the real entry point. Log even unexpected calls
// so a negative case cannot pass just because the mock ran out of responses.
const driver = `
  import { readFileSync } from "node:fs";
  const replies = JSON.parse(readFileSync(0, "utf8"));
  globalThis.fetch = async (url, { method, redirect, headers, body }) => {
    const payload = typeof body === "string" ? JSON.parse(body) : body?.toString("base64");
    console.log(JSON.stringify({ url, method, redirect, headers, payload }));
    const [json, status] = replies.shift();
    return Response.json(json, { status });
  };
  await import(${JSON.stringify(script)});
`;

function fixture(prerelease: boolean) {
  const version = prerelease ? "1.2.3-dev." + runId : "1.2.3";
  const tag = "v" + version;
  const archive = "miopa-" + version + ".tgz";
  const files = [
    { name: archive, bytes: Buffer.from([0x1f, 0x8b, 0, 255]) },
    { name: archive + ".metadata.json", bytes: Buffer.from('{"schemaVersion":1}\n') }
  ];
  const assets = files.map(({ name, bytes }) => ({
    name, state: "uploaded", size: bytes.length, digest: "sha256:" + hash("sha256", bytes)
  }));
  const published = { id: 42, tag_name: tag, draft: false, prerelease, target_commitish: sha, assets };
  const draft = { ...published, draft: true };
  const byTag = "GET releases/tags/" + tag;
  const ref = "GET git/ref/tags/" + tag;
  const commit = "GET commits/refs/tags/" + tag;
  const checkTag: Reply[] = [[ref, { object: { type: "tag", sha: "b".repeat(40) } }], [commit, { sha }]];
  const unpublished: Reply[] = [missing(byTag), ["GET releases?per_page=100&page=1", []]];
  const start: Reply[] = [...unpublished, missing(ref)];
  const upload: Reply[] = [
    ["POST releases", { ...draft, assets: [] }, 201],
    ...assets.map((asset): Reply => ["POST releases/42/assets?name=" + asset.name, asset, 201])
  ];
  const beforePublish: Reply[] = [...start, ...upload, ["GET releases/42", draft], missing(ref)];
  const publish: Reply = ["PATCH releases/42", published];

  function run(replies: Reply[], error?: string, overrides: Record<string, string> = {}) {
    const cwd = mkdtempSync(join(tmpdir(), "miopa-github-release-"));
    const output = join(cwd, "output");
    const summary = join(cwd, "summary");
    try {
      mkdirSync(join(cwd, "release"));
      for (const file of files) writeFileSync(join(cwd, "release", file.name), file.bytes);
      const result = spawnSync(process.execPath, ["--input-type=module", "-e", driver], {
        cwd, encoding: "utf8", input: JSON.stringify(replies.map(([, json, status = 200]) => [json, status])),
        env: {
          GH_TOKEN: "test-token", GITHUB_REPOSITORY: repository, GITHUB_SHA: sha, GITHUB_RUN_ID: runId,
          GITHUB_REF: prerelease ? "refs/heads/develop" : "refs/heads/main", VERSION: version,
          GITHUB_OUTPUT: output, GITHUB_STEP_SUMMARY: summary, ...overrides
        }
      });
      if (result.error) throw result.error;
      const calls = result.stdout.split(/\r?\n/).filter(Boolean).map(line => JSON.parse(line));
      expect(calls, result.stderr).toHaveLength(replies.length);
      replies.forEach(([request], index) => {
        const [method, path] = request.split(" ");
        const isUpload = path.includes("/assets?");
        const host = isUpload ? "uploads.github.com" : "api.github.com";
        expect(calls[index]).toMatchObject({
          url: "https://" + host + "/repos/" + repository + "/" + path, method, redirect: "error",
          headers: {
            Authorization: "Bearer test-token",
            "Content-Type": isUpload ? "application/octet-stream" : "application/json"
          }
        });
      });
      if (error) {
        expect(result.status).toBe(1);
        expect(result.stderr).toContain(error);
        expect(existsSync(output) || existsSync(summary)).toBe(false);
      } else {
        expect(result.status, result.stderr).toBe(0);
        expect(readFileSync(output, "utf8")).toBe("release-id=42\n");
        expect(readFileSync(summary, "utf8")).toContain("https://github.com/" + repository + "/releases/tag/" + tag);
      }
      return calls.filter(call => call.method !== "GET").map(call => call.payload);
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  }
  return { tag, files, assets, published, draft, byTag, ref, commit, checkTag, unpublished, start, upload, beforePublish, publish, run };
}

describe("GitHub release publication", () => {
  const stable = fixture(false);
  it.each([false, true])("uploads the exact files to a draft at the requested SHA (prerelease=%s)", prerelease => {
    const f = fixture(prerelease);
    const writes = f.run([...f.beforePublish, f.publish, [f.byTag, f.published], ...f.checkTag]);
    expect(writes).toEqual([
      {
        tag_name: f.tag, target_commitish: sha, name: "Miopa " + f.tag, draft: true, prerelease,
        body: expect.stringContaining("npm install ./" + f.files[0].name)
      },
      ...f.files.map(file => file.bytes.toString("base64")),
      { draft: false, prerelease, make_latest: prerelease ? "false" : "true" }
    ]);
    for (const asset of f.assets) expect(writes[0].body).toContain(asset.digest.slice(7) + "  " + asset.name);
  });

  it("reuses the matching stable release for an npm retry without writing to GitHub", () => {
    const { byTag, published, checkTag, run } = stable;
    expect(run([[byTag, { ...published, immutable: true }], ...checkTag])).toEqual([]);
  });

  it("checks the commit behind a tag before creation and after publication", () => {
    const { unpublished, ref, commit, byTag, published, beforePublish, publish, run } = stable;
    const wrong: Reply[] = [[ref, {}], [commit, { sha: "c".repeat(40) }]];
    run([...unpublished, ...wrong], "Tag points to a different commit");
    run([...beforePublish, publish, [byTag, published], ...wrong], "Tag points to a different commit");
  });

  it("finds an incomplete draft on a later page and leaves it intact", () => {
    const { byTag, draft, run } = stable;
    run([missing(byTag), ["GET releases?per_page=100&page=1", Array(100).fill({ tag_name: "v0" })],
      ["GET releases?per_page=100&page=2", [{ ...draft, assets: [] }]]], "Inspect the existing release or draft");
  });

  it("stops before publishing a draft with missing files or a failed upload", () => {
    const { start, upload, draft, run } = stable;
    run([...start, ...upload, ["GET releases/42", { ...draft, assets: draft.assets.slice(1) }]], "Unexpected release assets");
    run([...start, upload[0], upload[1], [upload[2][0], {}, 502]], "HTTP 502");
  });

  it("rejects changed assets both on reuse and when re-reading a published draft", () => {
    const { byTag, assets, published, beforePublish, publish, run } = stable;
    const changed = { ...published, assets: [assets[0], { ...assets[1], digest: assets[0].digest }] };
    run([[byTag, changed]], "Missing or mismatched release asset");
    run([...beforePublish, publish, [byTag, changed]], "Missing or mismatched release asset");
    run([[byTag, { ...published, prerelease: true }]], "Unexpected release type");
  });

  it("does not confuse denied reads with absent releases or tags", () => {
    const { byTag, ref, unpublished, run } = stable;
    run([[byTag, {}, 403]], "HTTP 403");
    run([...unpublished, [ref, {}, 500]], "HTTP 500");
  });

  it("requires a successful publish and a resolvable tag before authorizing npm", () => {
    const { byTag, published, beforePublish, publish, ref, run } = stable;
    run([...beforePublish, ["PATCH releases/42", {}, 422]], "HTTP 422");
    run([...beforePublish, publish, [byTag, published], missing(ref)], "HTTP 404");
  });

  it.each<Record<string, string>>([
    { GH_TOKEN: "" }, { GITHUB_REPOSITORY: "fork/miopa" }, { GITHUB_REF: "refs/tags/v1.2.3" },
    { GITHUB_SHA: "123" }, { GITHUB_RUN_ID: "0" }, { VERSION: "01.2.3" },
    { VERSION: "1.2.3-rc.1" }, { VERSION: "1.2.3-dev." + runId },
    { GITHUB_REF: "refs/heads/develop", VERSION: "1.2.3-dev.17" }
  ])("rejects invalid release inputs before network access (%j)", overrides => {
    stable.run([], "AssertionError", overrides);
  });
});
