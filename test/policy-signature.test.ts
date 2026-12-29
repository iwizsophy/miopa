import { generateKeyPairSync, verify } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { comparePolicy } from "../src/diff-policy";
import { prepareGitHubDiagnosis } from "../src/doctor-github";
import { parsePolicy } from "../src/policy-document";
import { runPolicyReview } from "../src/policy-review";
import { signPolicy, verifyPolicySignature } from "../src/policy-signature";
import { downloadPolicy, policySource, readRemotePolicy } from "../src/policy-source";
import { cachedOptions, policyFile, readSnapshot, updatePolicy } from "../src/policy-store";
import { createServer } from "../src/server";
import type { StartCommandOptions } from "../src/types";

function pair() {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  return { publicKey, key: publicKey.export({ type: "spki", format: "der" }).toString("base64"),
    pem: privateKey.export({ type: "pkcs8", format: "pem" }).toString() };
}

const first = pair(), next = pair();
const source = { repository: "Org/Controls", path: "security/Miopa.json", ref: "team/rules", refreshMinutes: 1,
  requireSignature: true, trustedKeys: [first.key], maxAgeHours: 1 };
const commit = "ab".repeat(20);
const doc = { schemaVersion: 1, revision: 2, packageSources: { internal: "local" } };
const body = JSON.stringify(doc) + "\r\n";
const signature = signPolicy(source, body, first.pem);
const fetcher = vi.fn<typeof fetch>();
let cwd: string;
let options: StartCommandOptions;

beforeEach(async () => {
  cwd = await mkdtemp(path.join(os.tmpdir(), "miopa-signed-policy-"));
  options = { cwd, host: "127.0.0.1", port: 4873, mode: "through", configPath: "", exposeRequestIdHeader: false,
    sharedPolicy: { ...source } };
  vi.stubEnv("MIOPA_POLICY_CACHE_DIR", path.join(cwd, "cache"));
  vi.stubEnv("GH_TOKEN", "fixture-secret");
  vi.stubGlobal("fetch", fetcher.mockReset());
});

afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  await rm(cwd, { recursive: true, force: true });
});

function respond(text = body, proof: string | number = signPolicy(source, text, first.pem)) {
  fetcher.mockResolvedValueOnce(new Response(commit + "\n")).mockResolvedValueOnce(new Response(text))
    .mockResolvedValueOnce(typeof proof === "number" ? new Response("private", { status: proof }) : new Response(proof));
}

const offline = () => fetcher.mockResolvedValueOnce(new Response(null, { status: 503 }));

describe("publisher and independent trust settings", () => {
  it("signs the actual bytes under a repository and path and supports offline verification", async () => {
    await writeFile(path.join(cwd, "key.pem"), first.pem);
    const file = path.join(cwd, "candidate.json");
    await writeFile(file, body);
    const args = ["--file", file, "--repository", source.repository, "--path", source.path, "--json"];
    const sign = ["sign", ...args, "--key", "key.pem"];
    const check = ["verify", ...args, "--public-key", first.key];
    const result = await runPolicyReview(sign, cwd);
    expect(JSON.parse(result.lines[0])).toEqual({ action: "sign", repository: "org/controls", path: source.path, revision: 2, exitCode: 0 });
    const saved = await readFile(file + ".sig", "utf8");
    expect(saved).toBe(signature + "\n");
    expect(verify(null, Buffer.from("miopa-policy-v1\norg/controls\nsecurity/Miopa.json\n" + body),
      first.publicKey, Buffer.from(saved, "base64"))).toBe(true);
    expect((await runPolicyReview(check, cwd)).exitCode).toBe(0);
    expect((await runPolicyReview(sign, cwd)).exitCode).toBe(2);
    expect(await readFile(file + ".sig", "utf8")).toBe(saved);
    await writeFile(file, body.trimEnd() + "\n");
    expect((await runPolicyReview(check, cwd)).exitCode).toBe(2);
    expect(fetcher).not.toHaveBeenCalled();
  });

  it("prints the revision and destination without disclosing local key paths or key material", async () => {
    await writeFile(path.join(cwd, "miopa.policy.json"), body);
    await writeFile(path.join(cwd, "publisher.pem"), first.pem);
    const args = ["--repository", source.repository];
    const signed = await runPolicyReview(["sign", ...args, "--key", "publisher.pem"], cwd);
    const verified = await runPolicyReview(["verify", ...args, "--public-key", first.key], cwd);
    const target = " shared policy revision 2 for org/controls/miopa.policy.json.";
    expect(signed.lines).toEqual(["Signed" + target]);
    expect(verified.lines).toEqual(["Verified" + target]);
    expect(fetcher).not.toHaveBeenCalled();
  });

  it("rejects invalid, expired and unsigned files and wrong or missing keys without exposing inputs", async () => {
    const run = (args: string[]) => runPolicyReview([...args, "--repository", source.repository, "--json"], cwd);
    const file = path.join(cwd, "miopa.policy.json");
    const secret = "secret-key.pem";
    const wrong = generateKeyPairSync("ed448").privateKey.export({ type: "pkcs8", format: "pem" });
    await writeFile(path.join(cwd, secret), wrong);
    const sign = ["sign", "--key", secret];
    for (const text of ["", "private", JSON.stringify({ ...doc, expiresAt: "2000-01-01T00:00:00Z" }), body]) {
      await writeFile(file, text);
      const result = await run(sign);
      expect(result.exitCode).toBe(2);
      expect(result.lines.join()).not.toMatch(/secret-key|BEGIN PRIVATE|private-value/);
    }
    for (const args of [["sign"], ["verify"], [...sign, "--public-key", first.key],
      ["verify", "--public-key", first.key], ["verify", "--public-key", "private-value"],
      ["sign", "--key", "absent"], ["verify", "--key", secret]]) {
      const result = await run(args);
      expect(result.exitCode).toBe(2);
      expect(result.lines.join()).not.toContain("private-value");
    }
    await expect(readFile(file + ".sig")).rejects.toHaveProperty("code", "ENOENT");
  });

  it("validates public keys and rejects instructions to change local trust from the policy", async () => {
    const other = generateKeyPairSync("ed448").publicKey.export({ type: "spki", format: "der" }).toString("base64");
    for (const trustedKeys of [undefined, null, [], first.key, [first.pem], [first.key, first.key], [other], [4], ["a".repeat(60)],
      [first.key.slice(0, -1) + "!"]]) {
      expect(() => policySource({ ...source, trustedKeys } as typeof source)).toThrow(/sharedPolicy/);
    }
    expect(() => policySource({ ...source, requireSignature: 1 as any })).toThrow(/boolean/);
    for (const data of [{ trustedKeys: [first.key] }, { requireSignature: false }]) {
      await expect(parsePolicy(JSON.stringify({ ...doc, ...data }))).rejects.toThrow(/Invalid shared policy/);
    }
    const compare = (settings: object, replacement: object) => comparePolicy(cwd, cwd, "config",
      async file => file === "config" ? JSON.stringify({ sharedPolicy: settings }) : undefined,
      async file => file === "config" ? JSON.stringify({ sharedPolicy: replacement }) : undefined);
    expect(await compare(source, { ...source, requireAttestation: true })).toMatchObject([{
      code: "SHARED_POLICY_CHANGED", reason: "Shared release attestation requirement changed."
    }]);
    expect(await compare(source, { ...source, requireSignature: false })).toMatchObject([{ code: "SHARED_POLICY_CHANGED" }]);
    expect(await compare(source, { ...source, trustedKeys: [next.key] })).toMatchObject([{ code: "SHARED_POLICY_CHANGED" }]);
    expect(await compare({ ...source, trustedKeys: [first.key, next.key] }, { ...source, trustedKeys: [next.key, first.key] })).toEqual([]);
  });

  it("requires a canonical detached signature and exact binding", () => {
    expect(verifyPolicySignature({ ...source, repository: "org/controls" }, body, signature + "\r\n")).toBe(signature);
    for (const input of ["", undefined, signature + " ", signature + "\n\n", signature.slice(0, -1)]) {
      expect(() => verifyPolicySignature(source, body, input)).toThrow(/signature/);
    }
    for (const patch of [{ repository: "other/controls" }, { path: "security/miopa.json" }, { trustedKeys: [next.key] }]) {
      expect(() => verifyPolicySignature({ ...source, ...patch }, body, signature)).toThrow(/signature rejected/);
    }
    expect(() => verifyPolicySignature({ ...source, trustedKeys: [] }, body, signature)).toThrow(/trusted/);
  });
});

describe("signed policy delivery", () => {
  it("resolves a commit exactly once and uses it for both requests with the same authorization", async () => {
    respond();
    expect(await downloadPolicy(policySource(source))).toEqual({ body, proof: { commit, signature } });
    const root = "https://api.github.com/repos/org/controls/";
    expect(fetcher.mock.calls.map(([url]) => String(url))).toEqual([
      root + "commits/team%2Frules", root + "contents/security/Miopa.json?ref=" + commit,
      root + "contents/security/Miopa.json.sig?ref=" + commit
    ]);
    for (const [, init] of fetcher.mock.calls) {
      expect(init?.redirect).toBe("manual");
      expect(new Headers(init?.headers).get("authorization")).toBe("Bearer fixture-secret");
    }
    fetcher.mockResolvedValueOnce(new Response("main"));
    await expect(downloadPolicy(policySource({ ...source, ref: undefined }))).rejects.toThrow(/commit/);
    expect(String(fetcher.mock.calls[3][0])).toBe(root + "commits/HEAD");
    fetcher.mockResolvedValueOnce(new Response(body));
    const candidate = await readRemotePolicy(policySource(source), undefined, false);
    await expect(candidate.verify()).rejects.toThrow(/commit/);
  });

  it("retains the revision floor across invalid signatures and rejects even correctly signed replay or replacement", async () => {
    respond();
    await updatePolicy(options);
    respond(body + " ", signature);
    await expect(updatePolicy(options, true)).rejects.toThrow(/signature rejected/);
    await expect(cachedOptions(options)).rejects.toThrow(/No usable/);
    for (const changed of [JSON.stringify({ ...doc, revision: 1 }), body + " "]) {
      respond(changed);
      await expect(updatePolicy(options, true)).rejects.toThrow(/revision decreased/);
    }
    respond(JSON.stringify({ ...doc, revision: 3 }));
    expect((await updatePolicy(options)).document.revision).toBe(3);
  });

  it("rejects a cache without proof, verifies overlap, and refuses retired keys even on a new offline start", async () => {
    fetcher.mockResolvedValueOnce(new Response(body));
    const legacy = { ...options, sharedPolicy: { ...source, requireSignature: false } };
    await updatePolicy(legacy);
    expect(policyFile(legacy)).toBe(policyFile(options));
    await expect(readSnapshot(options)).rejects.toThrow(/signature unavailable/);
    const db = new DatabaseSync(policyFile(options));
    db.exec("DROP TABLE policy_signature");
    db.close();
    await expect(cachedOptions(options)).rejects.toThrow(/signature unavailable/);
    respond();
    await updatePolicy(options);
    const overlap = { ...options, sharedPolicy: { ...source, trustedKeys: [first.key, next.key] } };
    expect((await cachedOptions(overlap)).policyRevision).toBe(2);
    const rotated = { ...options, sharedPolicy: { ...source, trustedKeys: [next.key] } };
    offline();
    await expect(createServer(rotated)).rejects.toThrow(/signature rejected/);
    respond(body, signPolicy(source, body, next.pem));
    await updatePolicy(overlap);
    expect((await cachedOptions(rotated)).policyRevision).toBe(2);
    await expect(cachedOptions(options)).rejects.toThrow(/signature rejected/);
    fetcher.mockResolvedValueOnce(new Response(body));
    await updatePolicy(legacy);
    await expect(cachedOptions(rotated)).rejects.toThrow(/signature unavailable/);
  });

  it("cannot renew a signed snapshot with a legacy writer's unsigned check", async () => {
    respond();
    const { checked } = await updatePolicy(options);
    const db = new DatabaseSync(policyFile(options));
    try { db.prepare("UPDATE policy SET checked=?").run(checked + 10_000); }
    finally { db.close(); }
    vi.spyOn(Date, "now").mockReturnValue(checked + 20_000);
    offline();
    await expect(updatePolicy(options, true)).rejects.toThrow(/signature unavailable/);
    respond();
    expect((await updatePolicy(options)).document.revision).toBe(doc.revision);
  });

  it.each([false, true])("never prolongs offline use past maxAgeHours or earlier expiresAt (%s)", async shorter => {
    let now = Date.now();
    vi.spyOn(Date, "now").mockImplementation(() => now);
    const period = shorter ? 90_000 : 3_600_000;
    const text = shorter ? JSON.stringify({ ...doc, expiresAt: new Date(now + period).toISOString() }) : body;
    respond(text);
    const granted = await updatePolicy(options);
    now += period - 1;
    respond(text, 503);
    expect(await updatePolicy(options, true)).toEqual({ ...granted, offline: true });
    now++;
    offline();
    await expect(updatePolicy(options, true)).rejects.toThrow(/No usable/);
  });

  it.each([401, 403, 404, 410])("revokes the offline copy on signature access failure %i", async status => {
    respond();
    await updatePolicy(options);
    respond(body, status);
    await expect(updatePolicy(options, true)).rejects.toThrow(status === 404 || status === 410 ? /signature unavailable/ : /HTTP/);
    offline();
    await expect(updatePolicy(options, true)).rejects.toThrow(/No usable/);
  });

  it("reports confirmation or invalidity without persisting doctor reads or printing credentials", async () => {
    respond();
    expect((await prepareGitHubDiagnosis(options)).lines.join()).toContain("signature verified");
    respond(body, "fixture-secret");
    const result = await prepareGitHubDiagnosis(options);
    expect(result.exitCode).toBe(1);
    expect(result.lines.join()).toContain("signature rejected");
    expect(result.lines.join()).not.toMatch(/fixture-secret|BEGIN PRIVATE/);
    await expect(readFile(policyFile(options))).rejects.toHaveProperty("code", "ENOENT");
  });

  it("suspends live delivery until a valid revision returns without leaking a reserved name", async () => {
    const clock = vi.spyOn(Date, "now").mockReturnValue(Date.now());
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    respond();
    const app = await createServer(options);
    try {
      expect((await app.inject("/internal")).statusCode).toBe(404);
      const changed = JSON.stringify({ ...doc, revision: 3 });
      respond(changed, signature);
      clock.mockReturnValue(Date.now() + 60_001);
      expect((await app.inject("/internal")).statusCode).toBe(503);
      respond(changed);
      clock.mockReturnValue(Date.now() + 60_001);
      expect((await app.inject("/internal")).statusCode).toBe(404);
      expect(fetcher.mock.calls.every(([url]) => new URL(String(url)).hostname === "api.github.com")).toBe(true);
    } finally { await app.close(); }
  });
});
