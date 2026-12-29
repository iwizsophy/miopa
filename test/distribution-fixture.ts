import { generateKeyPairSync } from "node:crypto";
import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { create } from "tar";
import { vi } from "vitest";
import { signPolicy } from "../src/policy-signature";
import * as attestation from "../src/release-attestation";
import { sha256 } from "../src/release-cache";
import { runGenerateMetadata } from "../src/release-metadata";

// Use actual archive and policy bytes. Only the GitHub transport and external
// signature verifier are simulated. The local registry and consumers are real.
export async function distribution(root: string, name: string, version = "1.0.0") {
  const directory = await mkdtemp(path.join(root, "publisher-"));
  const pkg = path.join(directory, "package");
  await mkdir(pkg);
  await writeFile(path.join(pkg, "package.json"), JSON.stringify({ name, version }));
  const filename = "tool-" + version + ".tgz";
  await create({ cwd: directory, file: path.join(directory, filename), gzip: true }, ["package"]);
  const bytes = await readFile(path.join(directory, filename));
  const metadata = await readFile(await runGenerateMetadata([filename], directory));
  const integrity = JSON.parse(metadata.toString()).archive.integrity;
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const key = publicKey.export({ type: "spki", format: "der" }).toString("base64");
  const pem = privateKey.export({ type: "pkcs8", format: "pem" }).toString();
  const source = { repository: "example/policy", path: "policy.json", trustedKeys: [key] };
  const strict = { ...source, requireSignature: true, requireAttestation: true };
  const release = { repository: "example/pkg", assetPattern: "tool-*.tgz", versionRange: "1.x", onDemand: true };
  const doc = { schemaVersion: 1, revision: 2, githubReleases: { [name]: release } };
  const tag = "v" + version;
  const commit = "2d".repeat(20);
  const asset = (id: number, name: string, body: Buffer) =>
    ({ id, name, digest: sha256(body), size: body.length, state: "uploaded" });
  const assets = [asset(11, filename, bytes), asset(12, filename + ".metadata.json", metadata)];
  const state = {
    document: doc as object, signature: "valid" as "valid" | "invalid" | number, policyStatus: 200,
    immutable: true, commit, releaseStatus: 200, unavailable: false
  };
  const paths: string[] = [];
  const other: string[] = [];
  const verify = vi.spyOn(attestation, "verifyReleaseStatement").mockImplementation(async (repo, ref) => {
    if (state.unavailable) throw new attestation.AttestationError("GITHUB_ATTESTATION_UNAVAILABLE");
    return { repository: repo, tag: ref, commit: state.commit, id: "1", files: new Map(assets.map(file => [file.name, file.digest])) };
  });
  const api = "/repos/" + release.repository + "/releases";
  const failure = (status: number) => new Response("private-reason", { status });
  const policyUrl = "/repos/" + source.repository + "/contents/" + source.path;
  vi.stubGlobal("fetch", vi.fn(async (input, init) => {
    const url = new URL(input);
    const route = url.pathname;
    paths.push(route);
    if (url.origin !== "https://api.github.com" || !new Headers(init?.headers).get("authorization")) {
      other.push(route);
      throw new Error("Unexpected upstream request");
    }
    if (route === "/repos/example/policy/commits/HEAD") return state.policyStatus === 200 ? new Response(commit) : failure(state.policyStatus);
    const text = JSON.stringify(state.document);
    if (route === policyUrl) return new Response(text);
    if (route === policyUrl + ".sig") {
      if (typeof state.signature === "number") return failure(state.signature);
      return new Response(signPolicy(source, state.signature === "valid" ? text : text + " ", pem));
    }
    if (route === api) return state.releaseStatus !== 200 ? failure(state.releaseStatus) :
      Response.json([{ id: 1, tag_name: tag, immutable: state.immutable, draft: false, prerelease: false, assets }]);
    if (route === api + "/1/assets") return Response.json(assets);
    if (route === "/repos/example/pkg/commits/tags/" + tag) return new Response(commit);
    if (route === api + "/assets/11") return new Response(new Uint8Array(bytes));
    if (route === api + "/assets/12") return new Response(new Uint8Array(metadata));
    throw new Error("Unexpected API path");
  }));
  return { state, source, strict, release, doc, verify, paths, other, policyUrl, api, integrity, directory };
}
