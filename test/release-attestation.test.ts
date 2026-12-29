import { execFile } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { githubCli } from "../src/github-cli";
import { releasePolicies } from "../src/github-release-policy";
import { bindAttestation, parseVerifiedStatement, requireImmutable, verifyReleaseStatement } from "../src/release-attestation";

vi.mock("node:child_process", () => ({ execFile: vi.fn() }));

const repository = "owner/repo";
const commit = "0a".repeat(20);
const tag = { id: 12, version: "1.2.3", tagName: "v1.2.3", immutable: true };
const purl = "pkg:github/" + repository + "@" + tag.tagName;
const archive = { id: 1, size: 123, name: "tool-1.2.3.tgz", digest: "sha256:" + "1a".repeat(32), state: "uploaded" };
const metadata = { ...archive, id: 2, name: archive.name + ".metadata.json", digest: "sha256:" + "ff".repeat(32) };
const files = { archive, metadata };
const subject = [{ uri: purl, digest: { sha1: commit } }, ...[archive, metadata].map(file => ({
  name: file.name, digest: { sha256: file.digest.slice(7) }
}))];
const statement = {
  _type: "https://in-toto.io/Statement/v1", predicateType: "https://in-toto.io/attestation/release/v0.2",
  predicate: { tag: tag.tagName, repository, databaseId: "12", purl }, subject
};
const document = (patch = {}, identity = "https://dotcom.releases.github.com") => JSON.stringify({
  verificationResult: { signature: { certificate: { subjectAlternativeName: identity } }, statement: { ...statement, ...patch } }
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.resetAllMocks();
});

describe("GitHub immutable release statement", () => {
  it("requires opt-in per source and a boolean", () => {
    const rule = { repository, assetPattern: "*.tgz", versionRange: "*" };
    expect(releasePolicies({ tool: rule }).get("tool")?.requireAttestation).toBe(false);
    for (const value of ["true", null, 1, {}, []]) {
      expect(() => releasePolicies({ tool: { ...rule, requireAttestation: value } })).toThrow(/requireAttestation/);
    }
    expect(() => requireImmutable({ ...tag, immutable: false }, files)).toThrow(/immutable/);
    expect(() => requireImmutable(tag, { archive })).toThrow(/immutable/);
    for (const tagName of [undefined, "other", "v2.0.0", " --help"]) {
      expect(() => requireImmutable({ ...tag, tagName }, files)).toThrow(/attestation/);
    }
  });

  it("binds both subjects to the exact repository, GitHub ID, tag and resolved commit", () => {
    const parsed = parseVerifiedStatement(document());
    expect(bindAttestation(parsed, repository, tag, commit, files)).toEqual({
      repository, releaseId: tag.id, tag: tag.tagName, commit,
      archive: { name: archive.name, digest: archive.digest, size: archive.size },
      metadata: { name: metadata.name, digest: metadata.digest, size: metadata.size }
    });
    for (const patch of [{ repository: "different/repo" }, { tag: "1.2.3" }, { id: "13" },
      { commit: "f".repeat(40) }, { files: new Map() }, { files: new Map([[archive.name, archive.digest]]) }]) {
      expect(() => bindAttestation({ ...parsed, ...patch }, repository, tag, commit, files)).toThrow(/attestation/);
    }
    for (const key of ["archive", "metadata"] as const) {
      const file = files[key];
      for (const changed of [{ name: file.name + ".extra" }, { digest: "sha256:" + "0".repeat(64) }]) {
        expect(() => bindAttestation(parsed, repository, tag, commit, { ...files, [key]: { ...file, ...changed } })).toThrow(/attestation/);
      }
    }
  });

  it("rejects unverified bundles, wrong issuers, duplicate subjects and malformed statements without echoing input", () => {
    const texts = ["secret", "null", JSON.stringify({ attestation: { statement } }), document({}, "https://example.invalid"),
      document({ _type: "wrong" }), document({ predicateType: "build" }), document({ predicate: {} }),
      document({ predicate: { ...statement.predicate, purl: purl.toUpperCase() } }),
      document().replace('"databaseId":', '"databaseId":"12","databaseId":')];
    for (const items of [null, [], subject.slice(1), [...subject, subject[0]], [...subject, subject[1]], [null], [{}],
      [{ uri: "another", digest: { sha1: commit } }], [{ uri: purl, digest: { sha1: "bad" } }],
      [...subject, { name: "asset", digest: { sha256: "bad" } }]]) texts.push(document({ subject: items }));
    for (const text of texts) expect(() => parseVerifiedStatement(text)).toThrow(/^Release attestation does not match/);
  });

  it("requires an executable file on an absolute PATH entry, including quoted paths with spaces", async () => {
    vi.stubEnv("PATH", undefined);
    await expect(githubCli()).rejects.toThrow();
    const root = await mkdtemp(path.join(os.tmpdir(), "miopa-cli-"));
    const name = process.platform === "win32" ? "gh.exe" : "gh";
    try {
      const bin = path.join(root, "GitHub CLI");
      const actual = path.join(bin, name);
      await mkdir(path.join(root, name));
      await mkdir(bin);
      vi.stubEnv("PATH", [".", root, '"' + bin + '"'].join(path.delimiter));
      await expect(githubCli()).rejects.toThrow();
      await writeFile(actual, "", { mode: 0o700 });
      expect(await githubCli()).toBe(actual);
      expect(execFile).not.toHaveBeenCalled();
    } finally { await rm(root, { recursive: true, force: true }); }
  });

  it("runs the absolute gh program with a fixed GitHub host and sanitizes command failures", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "miopa-gh-"));
    try {
      vi.stubEnv("PATH", ["", ".", "relative", path.join(dir, "missing"), dir].join(path.delimiter));
      vi.stubEnv("GH_DEBUG", "api");
      vi.stubEnv("GITHUB_TOKEN", "ignored");
      const exe = path.join(dir, process.platform === "win32" ? "gh.exe" : "gh");
      const run = (token = "private-token") => verifyReleaseStatement(repository, tag.tagName, token);
      await expect(run()).rejects.toMatchObject({ code: "GITHUB_ATTESTATION_UNAVAILABLE" });
      await writeFile(exe, "", { mode: 0o700 });
      for (const token of ["", "invalid token"]) await expect(run(token)).rejects.toThrow(/GitHub CLI/);
      expect(execFile).not.toHaveBeenCalled();
      vi.mocked(execFile).mockImplementationOnce(((exe, args, options, callback) => {
        callback(null, { stdout: document() });
      }) as typeof execFile);
      expect((await run()).commit).toBe(commit);
      const [file, args, settings] = vi.mocked(execFile).mock.calls[0] as any;
      expect(file).toBe(exe);
      expect(args).toEqual(["release", "verify", tag.tagName, "--repo", "github.com/owner/repo", "--format", "json"]);
      expect(settings.env).toMatchObject({ GH_TOKEN: "private-token", GH_HOST: "github.com", GH_PROMPT_DISABLED: "1" });
      expect(settings.env.GH_DEBUG).toBeUndefined();
      expect(settings.env.GITHUB_TOKEN).toBeUndefined();
      expect(settings.shell).toBeUndefined();
      vi.mocked(execFile).mockImplementationOnce(() => { throw new Error("private-token"); });
      const failure = run();
      await expect(failure).rejects.toMatchObject({ code: "GITHUB_ATTESTATION_UNAVAILABLE", incomplete: true });
      await expect(failure).rejects.not.toThrow(/private-token/);
    } finally { await rm(dir, { recursive: true, force: true }); }
  });
});
