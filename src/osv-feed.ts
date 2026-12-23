import { validTimestamp } from "./timestamp";
import { createWriteStream } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pipeline } from "node:stream/promises";
import { readOsvArchive } from "./osv-archive";
import { parseOsvRecord, type OsvRule } from "./osv-record";

const bucket = "https://storage.googleapis.com/osv-vulnerabilities/npm/";
const mib = 1024 * 1024;
const maxChanges = 500;
const decoder = new TextDecoder("utf-8", { fatal: true });

async function* download(url: string, limit: number, timeoutMs: number, signal: AbortSignal) {
  // Cloud Storage can serve the CSV and ZIP from independently stale caches,
  // even with no-store. Revalidate each export, then compare revisions below.
  const response = await fetch(`${url}?refresh=${Date.now()}`, {
    signal: AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]),
    redirect: "error", credentials: "omit", cache: "no-store"
  });
  const length = Number(response.headers.get("content-length"));
  if (response.status !== 200 || !response.body || response.headers.has("content-range") || length > limit) {
    await response.body?.cancel();
    throw new Error(`OSV download failed (HTTP ${response.status}).`);
  }
  let bytes = 0;
  for await (const chunk of response.body) {
    bytes += chunk.byteLength;
    if (bytes > limit) throw new Error("OSV download exceeded its size limit.");
    yield chunk;
  }
  if (!bytes || (length && !response.headers.has("content-encoding") && bytes !== length)) {
    throw new Error("Incomplete OSV download.");
  }
}

async function downloadText(url: string, limit: number, signal: AbortSignal): Promise<string> {
  const chunks: Uint8Array[] = [];
  for await (const chunk of download(url, limit, 60_000, signal)) chunks.push(chunk);
  return decoder.decode(Buffer.concat(chunks));
}

// The export uses fractional seconds with up to nine digits. Date.parse alone
// would collapse different revisions in the same millisecond.
function revision(value: unknown): string {
  if (!validTimestamp(value) || !/(?:\.\d{1,9}|:\d\d)Z$/.test(value)) throw new Error("Invalid OSV modification time.");
  return value.slice(0, 19) + "." + value.slice(20, -1).padEnd(9, "0") + "Z";
}

export function parseOsvIndex(csv: string): Map<string, string> {
  const entries = new Map<string, string>();
  for (const row of csv.trimEnd().split(/\r?\n/)) {
    const [date, id, extra] = row.split(",");
    if (!id || extra !== undefined) throw new Error("Malformed OSV index.");
    if (!id.startsWith("MAL-")) continue;
    if (!/^MAL-\d{4}-\d+$/.test(id) || entries.has(id)) throw new Error("Invalid or duplicate OSV ID.");
    entries.set(id, revision(date));
  }
  if (!entries.size) throw new Error("Empty OSV malware index.");
  return entries;
}

type Stage = (id: string, modified: string, rules: OsvRule[]) => void;

// Never send client package names, registry URLs or tokens to OSV. Both the
// export and individual records are addressed by public feed identifiers.
export async function readOsvChanges(
  previous: Map<string, string>, stage: Stage, signal: AbortSignal, forceFull = false
): Promise<{ full: boolean; changes: number }> {
  const index = parseOsvIndex(await downloadText(bucket + "modified_id.csv", 64 * mib, signal));
  const changed = new Map<string, string>();
  for (const [id, modified] of index) {
    const old = previous.get(id);
    if (old && old > modified) throw new Error(`Outdated OSV index for ${id}.`);
    if (old !== modified) changed.set(id, modified);
  }
  const missing = [...previous.keys()].filter(id => !index.has(id));
  // A disappearing entry may be a withdrawal or a truncated index. A new
  // snapshot reconciles removals without trusting a partial CSV as a deletion.
  const full = forceFull || !previous.size || missing.length > 0 || changed.size > maxChanges;
  let changes = 0;
  function accept(id: string, data: unknown): void {
    const stamp = revision((data as { modified?: unknown } | null)?.modified);
    const expected = index.get(id);
    if (!expected || stamp !== expected) throw new Error(`OSV export changed during update at ${id}.`);
    stage(id, stamp, parseOsvRecord(id, data));
    changes++;
  }
  if (full) {
    const temp = await mkdtemp(join(tmpdir(), "miopa-osv-"));
    try {
      const file = join(temp, "npm.zip");
      await pipeline(download(bucket + "all.zip", 512 * mib, 300_000, signal),
        createWriteStream(file, { flags: "wx", mode: 0o600 }));
      await readOsvArchive(file, (id, data) => {
        signal.throwIfAborted();
        accept(id, data);
      });
      if (changes !== index.size) throw new Error("Incomplete OSV snapshot.");
    } finally { await rm(temp, { recursive: true, force: true }); }
  } else {
    const entries = changed.keys();
    const workers = Array.from({ length: Math.min(changed.size, 6) }, async () => {
      for (const id of entries) {
        signal.throwIfAborted();
        const data = await downloadText(bucket + id + ".json", 8 * mib, signal);
        accept(id, JSON.parse(data));
      }
    });
    // Join all workers before a failed staging area can be discarded.
    const failed = (await Promise.allSettled(workers)).find(result => result.status === "rejected");
    if (failed) throw failed.reason;
  }
  return { full, changes };
}
