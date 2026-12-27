import { createHash } from "node:crypto";
import { get } from "node:http";
import path from "node:path";
import type { managedRuntime } from "./policy-runtime";
import type { StartCommandOptions } from "./types";

export const statusPath = "/-/miopa/status";
type State = ReturnType<Awaited<ReturnType<typeof managedRuntime>>["status"]>;

// Correlate the response with this configuration without transmitting paths,
// package names or repository names. This is an identity check, not a secret.
export function statusId(options: StartCommandOptions) {
  const file = path.resolve(options.cwd, options.configPath || "miopa.config.json");
  const id = process.platform === "win32" ? file.toLowerCase() : file;
  return createHash("sha256").update(JSON.stringify([id, options.sharedPolicy, options.githubReleases])).digest("hex");
}

// Compare the saved document with the running one even if the local store
// was replaced. Do not expose the policy's original SHA-256 over HTTP.
export function policyId(digest: string) {
  return createHash("sha256").update("miopa:status:policy:" + digest).digest("hex");
}

export function loopback(address?: string) {
  return address === "127.0.0.1" || address === "::1" || address === "::ffff:127.0.0.1";
}

function timestamp(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0 && value <= 8.64e15;
}

function parse(body: string, options: StartCommandOptions): State | undefined {
  const data = JSON.parse(body);
  if (data?.id !== statusId(options)) return;
  const { delivery, revision, policyId, checked, deadline, offline, suspendedCount } = data;
  if (!["ACTIVE", "SUSPENDED", "REFRESH_DUE"].includes(delivery) || typeof offline !== "boolean" ||
      !Number.isSafeInteger(suspendedCount) || suspendedCount < 0) return;
  if (options.sharedPolicy ? !Number.isSafeInteger(revision) || revision < 1 ||
      typeof policyId !== "string" || !/^[a-f0-9]{64}$/.test(policyId) ||
      !timestamp(checked) || !timestamp(deadline) || deadline <= checked
    : revision !== null || policyId !== null || checked !== null || deadline !== null || offline || suspendedCount) return;
  return { delivery, revision, policyId, checked, deadline, offline, suspendedCount };
}

// Fixed numeric loopback destinations only. No redirects, registry auth,
// proxy settings or response text from an unrelated service.
export async function probe(options: StartCommandOptions) {
  const addresses = options.host === "localhost" ? ["127.0.0.1", "::1"] :
    options.host === "::" || options.host === "[::1]" ? ["::1"] :
    options.host === "0.0.0.0" ? ["127.0.0.1"] : [options.host];
  for (const address of addresses) {
    if (!loopback(address)) continue;
    const result = await new Promise<State | undefined>(resolve => {
      const request = get({ hostname: address, port: options.port, path: statusPath,
        agent: false, headers: { "x-miopa-status": "1" } }, response => {
        let body = "";
        response.on("error", () => resolve(undefined));
        response.on("data", chunk => {
          body += chunk;
          if (body.length > 4096) request.destroy(new Error());
        });
        response.on("end", () => {
          try { resolve(response.statusCode === 200 ? parse(body, options) : undefined); }
          catch { resolve(undefined); }
        });
      });
      const timer = setTimeout(() => request.destroy(new Error()), 2000);
      request.on("error", () => resolve(undefined));
      request.on("close", () => clearTimeout(timer));
    });
    if (result) return result;
  }
}
