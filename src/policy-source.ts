import { githubToken, hasRateLimitMessage } from "./github-releases";
import { PolicySignatureError, policyTrust, verifyPolicySignature, type SignedPolicy } from "./policy-signature";

export type SharedPolicySource = {
  repository: string;
  path?: string;
  ref?: string;
  refreshMinutes?: number;
  maxAgeHours?: number;
  keepLatest?: number;
  requireSignature?: boolean;
  requireAttestation?: boolean;
  trustedKeys?: string[];
};

export const maxPolicyBytes = 1024 * 1024;

export function policySource(source: SharedPolicySource) {
  if (!source || typeof source !== "object" || Array.isArray(source) ||
      Object.keys(source).some(key => !["repository", "path", "ref", "refreshMinutes", "maxAgeHours", "keepLatest", "requireSignature", "trustedKeys", "requireAttestation"].includes(key))) {
    throw new Error("Invalid sharedPolicy settings.");
  }
  const { repository, path = "miopa.policy.json", ref, refreshMinutes = 5, maxAgeHours = 24 } = source;
  if (typeof repository !== "string" || !/^[a-z0-9-]+\/[a-z0-9._-]+$/i.test(repository) ||
      [".", ".."].includes(repository.split("/")[1])) throw new Error("Expected sharedPolicy.repository in owner/repo form.");
  if (typeof path !== "string" || path.length > 1024 || !/^[a-z0-9_./-]+$/i.test(path) ||
      path.split("/").some(part => !part || part === "." || part === "..")) throw new Error("Invalid sharedPolicy.path.");
  if (ref !== undefined && (typeof ref !== "string" || !/^[a-z0-9_./-]{1,255}$/i.test(ref) ||
      ref.split("/").some(part => !part || part === "." || part === ".."))) throw new Error("Invalid sharedPolicy.ref.");
  if (!Number.isInteger(refreshMinutes) || refreshMinutes < 1 || refreshMinutes > 60 ||
      !Number.isInteger(maxAgeHours) || maxAgeHours < 1 || maxAgeHours > 72) {
    throw new Error("sharedPolicy requires refreshMinutes 1–60 and maxAgeHours 1–72.");
  }
  const { keepLatest, requireAttestation } = source;
  if (requireAttestation !== undefined && typeof requireAttestation !== "boolean") {
    throw new Error("sharedPolicy.requireAttestation must be a boolean.");
  }
  if (keepLatest !== undefined && (!Number.isSafeInteger(keepLatest) || keepLatest < 1)) {
    throw new Error("sharedPolicy.keepLatest must be a positive integer.");
  }
  return { repository: repository.toLowerCase(), path, ref, refreshMinutes, maxAgeHours, keepLatest, requireAttestation, ...policyTrust(source) };
}

export class PolicyOffline extends Error {
  constructor() { super("GitHub is temporarily unavailable for policy updates."); }
}

// Only availability failures permit a bounded fallback. A bad TLS certificate,
// redirect or ambiguous authorization response must not extend access.
const offline = new Set(["ENOTFOUND", "EAI_AGAIN", "ENETUNREACH", "ENETDOWN", "EHOSTUNREACH", "EHOSTDOWN",
  "ECONNREFUSED", "ECONNRESET", "ETIMEDOUT", "EPIPE", "UND_ERR_CONNECT_TIMEOUT", "UND_ERR_HEADERS_TIMEOUT",
  "UND_ERR_BODY_TIMEOUT", "UND_ERR_SOCKET"]);

export class PolicyResponseError extends Error {
  constructor(readonly status: number, readonly rateLimited = false) {
    super("GitHub did not return a complete shared policy (HTTP " + status + "). Check Contents read access.");
  }
}

type Source = ReturnType<typeof policySource>;
type Auth = { token: string | undefined };
export type PolicyDownload = { body: string; proof?: SignedPolicy };

export async function fetchPolicy(source: Source, diagnosis?: Auth): Promise<string> {
  return (await downloadPolicy(source, diagnosis)).body;
}

export async function downloadPolicy(source: Source, diagnosis?: Auth): Promise<PolicyDownload> {
  const candidate = await readRemotePolicy(source, diagnosis, !!source.requireSignature);
  return { body: candidate.body, proof: source.requireSignature ? await candidate.verify() : undefined };
}

// A preview can compare both decisions on one immutable body. A normal
// unsigned read retains its original one-request path and cannot be verified.
export async function readRemotePolicy(source: Source, diagnosis: Auth | undefined, pinCommit: boolean) {
  const root = "https://api.github.com/repos/" + source.repository;
  const token = diagnosis ? diagnosis.token : await githubToken();
  const request = (url: URL, accept: string) => requestPolicy(url, accept, token, !!diagnosis);
  let commit: string | undefined;
  if (pinCommit) {
    const ref = encodeURIComponent(source.ref ?? "HEAD");
    const sha = await request(new URL(root + "/commits/" + ref), "application/vnd.github.sha");
    if (!/^[0-9a-f]{40}\n?$/.test(sha)) throw new Error("Cannot resolve the GitHub policy commit.");
    commit = sha.trim();
  }
  const content = (path: string) => {
    const url = new URL(root + "/contents/" + path);
    const ref = commit ?? source.ref;
    if (ref) url.searchParams.set("ref", ref);
    return request(url, "application/vnd.github.raw+json");
  };
  const body = await content(source.path);
  return {
    body,
    async verify(): Promise<SignedPolicy> {
      if (!commit) throw new Error("Resolve the policy commit before signature verification.");
      if (!source.trustedKeys?.length) throw new PolicySignatureError("POLICY_KEY_MISSING");
      let signature: string;
      try { signature = await content(source.path + ".sig"); }
      catch (error) {
        if (error instanceof PolicyResponseError && [404, 410].includes(error.status)) {
          throw new PolicySignatureError("POLICY_SIGNATURE_MISSING");
        }
        throw error;
      }
      return { commit, signature: verifyPolicySignature(source, body, signature) };
    }
  };
}

async function requestPolicy(url: URL, accept: string, token: string | undefined, diagnosis: boolean) {
  const headers = new Headers({ accept, "user-agent": "miopa", "cache-control": "no-cache" });
  if (token) {
    if (/[^\x21-\x7e]/.test(token)) throw new Error("Invalid GitHub credential.");
    headers.set("authorization", "Bearer " + token);
  }
  let response: Response;
  try {
    response = await fetch(url, { headers, redirect: "manual", signal: AbortSignal.timeout(30_000) });
  } catch (error) {
    const cause = error instanceof Error ? error.cause ?? error : error;
    if ((error instanceof Error && error.name === "TimeoutError") || offline.has((cause as NodeJS.ErrnoException)?.code ?? "")) {
      throw new PolicyOffline();
    }
    throw new Error("Could not verify the GitHub policy connection.");
  }
  const { status, body } = response;
  const declared = response.headers.get("content-length");
  const readable = !!body && !response.headers.has("content-range") &&
    (declared === null || (/^\d+$/.test(declared) && Number(declared) <= maxPolicyBytes));
  if (status === 200 && readable) return readPolicyBody(response, body, declared);

  const temporary = status === 429 || status >= 500 || (status === 403 &&
    (response.headers.has("retry-after") || response.headers.get("x-ratelimit-remaining") === "0"));
  // A message alone can explain a secondary limit to doctor. Only explicit
  // headers may turn HTTP 403 into PolicyOffline and permit cached access.
  if (status === 403 && diagnosis && !temporary && readable) {
    const error = await readPolicyBody(response, body, declared).then(JSON.parse).catch(() => null);
    throw new PolicyResponseError(status, hasRateLimitMessage(error));
  }
  await body?.cancel().catch(() => undefined);
  if (temporary) throw new PolicyOffline();
  throw new PolicyResponseError(status);
}

async function readPolicyBody(response: Response, body: ReadableStream<Uint8Array>, declared: string | null) {
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let length = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      length += value.byteLength;
      if (length > maxPolicyBytes) throw new Error();
      chunks.push(value);
    }
    // fetch decodes compression before exposing the stream. Content-Length
    // then counts wire bytes and cannot be compared with the decoded length.
    const encoding = response.headers.get("content-encoding")?.toLowerCase();
    if (declared !== null && (!encoding || encoding === "identity") && Number(declared) !== length) throw new Error();
    // Preserve a leading BOM. JSON validation rejects it instead of silently
    // treating two different byte sequences as the same revision.
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(Buffer.concat(chunks, length));
  } catch {
    await reader.cancel().catch(() => undefined);
    throw new Error("Invalid or incomplete GitHub policy body (maximum 1 MiB).");
  } finally { reader.releaseLock(); }
}
