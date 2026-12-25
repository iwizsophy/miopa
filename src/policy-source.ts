import { githubToken, hasRateLimitMessage } from "./github-releases";

export type SharedPolicySource = {
  repository: string;
  path?: string;
  ref?: string;
  refreshMinutes?: number;
  maxAgeHours?: number;
  keepLatest?: number;
};

export const maxPolicyBytes = 1024 * 1024;

export function policySource(source: SharedPolicySource) {
  if (!source || typeof source !== "object" || Array.isArray(source) ||
      Object.keys(source).some(key => !["repository", "path", "ref", "refreshMinutes", "maxAgeHours", "keepLatest"].includes(key))) {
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
  const { keepLatest } = source;
  if (keepLatest !== undefined && (!Number.isSafeInteger(keepLatest) || keepLatest < 1)) {
    throw new Error("sharedPolicy.keepLatest must be a positive integer.");
  }
  return { repository: repository.toLowerCase(), path, ref, refreshMinutes, maxAgeHours, keepLatest };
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

export async function fetchPolicy(source: ReturnType<typeof policySource>, diagnosis?: { token: string | undefined }): Promise<string> {
  const url = new URL("https://api.github.com/repos/" + source.repository + "/contents/" + source.path);
  if (source.ref) url.searchParams.set("ref", source.ref);
  const headers = new Headers({ accept: "application/vnd.github.raw+json", "user-agent": "miopa", "cache-control": "no-cache" });
  const token = diagnosis ? diagnosis.token : await githubToken();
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
