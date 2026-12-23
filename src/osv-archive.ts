import { once } from "node:events";
import { buffer } from "node:stream/consumers";
import { crc32 } from "node:zlib";
import { openPromise } from "yauzl";

// npm/all.zip already has over 200,000 entries. Bound both the on-disk
// archive and the work spent on malware records, including repeated offsets.
const maxArchiveBytes = 512 * 1024 * 1024;
const maxEntries = 1_000_000;
const maxRecordBytes = 8 * 1024 * 1024;
const maxExpandedBytes = 2 * 1024 * 1024 * 1024;

function parseRecord(id: string, bytes: Buffer): unknown {
  let record: unknown;
  try {
    record = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
  } catch {
    throw new Error("Invalid UTF-8 JSON for OSV record " + id);
  }
  if (!record || typeof record !== "object" || !("id" in record) || record.id !== id) {
    throw new Error("OSV record ID does not match " + id);
  }
  return record;
}

/** Only publish the visitor's accumulated results once the whole archive succeeds. */
export async function readOsvArchive(file: string, visit: (id: string, record: unknown) => void): Promise<void> {
  const zip = await openPromise(file, { autoClose: false, strictFileNames: true, validateEntrySizes: true });
  try {
    if (zip.fileSize > maxArchiveBytes || zip.entryCount > maxEntries) {
      throw new Error("OSV archive exceeds size or entry count limit.");
    }
    const seen = new Set<string>();
    let compressed = 0;
    let expanded = 0;
    for await (const entry of zip.eachEntry()) {
      const name = entry.fileName;
      if (!name.startsWith("MAL-") || name.includes("/")) continue;
      const id = /^(MAL-\d+-\d+)\.json$/.exec(name)?.[1];
      if (!id || name.length > 128) throw new Error("Invalid OSV malware record filename.");
      if (seen.has(id)) throw new Error("Duplicate OSV record " + id);
      seen.add(id);

      compressed += entry.compressedSize;
      expanded += entry.uncompressedSize;
      if (entry.compressedSize > maxRecordBytes || entry.uncompressedSize > maxRecordBytes ||
          compressed > maxArchiveBytes || expanded > maxExpandedBytes) {
        throw new Error("OSV data exceeds size limit at " + id);
      }
      // yauzl stops inflation if output exceeds the declared size. CRC is up to the caller.
      const bytes = await buffer(await zip.openReadStreamPromise(entry));
      if (bytes.length !== entry.uncompressedSize || crc32(bytes) !== entry.crc32) {
        throw new Error("OSV size or CRC mismatch for " + id);
      }
      visit(id, parseRecord(id, bytes));
    }
    if (seen.size === 0) throw new Error("OSV archive contains no malware records.");
  } finally {
    const closed = once(zip, "close");
    zip.close();
    await closed;
  }
}
