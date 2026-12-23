import { mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { crc32, deflateRawSync } from "node:zlib";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { readOsvArchive } from "../src/osv-archive";

type Member = {
  name: string;
  content: string | Buffer;
  stored?: boolean;
  crc?: number;
  size?: number;
};

// Small ZIP fixtures with controllable headers, including a ZIP64 directory
// like the one in npm/all.zip. No ZIP writer or external command is required.
function zip(entries: Member[], zip64Count?: number): Buffer {
  const local: Buffer[] = [];
  const directory: Buffer[] = [];
  let offset = 0;
  for (const entry of entries) {
    const name = Buffer.from(entry.name);
    const data = Buffer.from(entry.content);
    const body = entry.stored ? data : deflateRawSync(data);
    const header = Buffer.alloc(30);
    header.writeUInt32LE(0x04034b50);
    header.writeUInt16LE(20, 4);
    header.writeUInt16LE(entry.stored ? 0 : 8, 8);
    header.writeUInt32LE(entry.crc ?? crc32(data), 14);
    header.writeUInt32LE(body.length, 18);
    header.writeUInt32LE(entry.size ?? data.length, 22);
    header.writeUInt16LE(name.length, 26);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50);
    header.copy(central, 6, 4);
    central.writeUInt32LE(offset, 42);
    directory.push(central, name);
    local.push(header, name, body);
    offset += header.length + name.length + body.length;
  }
  const index = Buffer.concat(directory);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(index.length, 12);
  end.writeUInt32LE(offset, 16);
  if (zip64Count === undefined) return Buffer.concat([...local, index, end]);

  const zip64 = Buffer.alloc(56);
  zip64.writeUInt32LE(0x06064b50);
  zip64.writeBigUInt64LE(44n, 4);
  zip64.writeUInt16LE(45, 12);
  zip64.writeUInt16LE(45, 14);
  zip64.writeBigUInt64LE(BigInt(zip64Count), 24);
  zip64.writeBigUInt64LE(BigInt(zip64Count), 32);
  zip64.writeBigUInt64LE(BigInt(index.length), 40);
  zip64.writeBigUInt64LE(BigInt(offset), 48);
  const locator = Buffer.alloc(20);
  locator.writeUInt32LE(0x07064b50);
  locator.writeBigUInt64LE(BigInt(offset + index.length), 8);
  locator.writeUInt32LE(1, 16);
  end.writeUInt32LE(0xffffffff, 8);
  return Buffer.concat([...local, index, zip64, locator, end]);
}

describe("OSV npm archive", () => {
  const id = "MAL-2025-12345";
  const first = { name: id + ".json", content: JSON.stringify({ id }) };
  let root: string;
  let file: string;

  beforeEach(async () => {
    root = await mkdtemp(path.join(os.tmpdir(), "miopa-osv-archive-"));
    file = path.join(root, "all.zip");
  });
  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  it("visits only root malware records in order, without extracting or parsing unrelated entries", async () => {
    const second = { id: "MAL-2026-2", affected: [] };
    const entries = [
      { name: "GHSA-test.json", content: "invalid", crc: 0 },
      first,
      { name: "nested/MAL-2025-1.json", content: "invalid" },
      { name: second.id + ".json", stored: true, content: JSON.stringify(second) }
    ];
    await writeFile(file, zip(entries, entries.length));
    const visit = vi.fn();
    await readOsvArchive(file, visit);
    expect(visit.mock.calls).toEqual([[id, { id }], [second.id, second]]);
    expect(await readdir(root)).toEqual(["all.zip"]);
  });

  it.each([
    ["empty feed", zip([]), /no malware records/],
    ["no MAL files", zip([{ ...first, name: "CVE-2026-1.json" }]), /no malware records/],
    ["malformed name", zip([{ ...first, name: "MAL-invalid.json" }]), /filename/],
    ["unsafe path", zip([{ ...first, name: "../" + first.name }]), /invalid relative path/],
    ["invalid UTF-8", zip([{ ...first, content: Buffer.concat([
      Buffer.from('{"id":"MAL-2025-12345","text":"'), Buffer.from([0xff]), Buffer.from('"}')
    ]) }]), /Invalid UTF-8 JSON/],
    ["invalid JSON", zip([{ ...first, content: "{" }]), /Invalid UTF-8 JSON/],
    ["wrong ID", zip([{ ...first, content: '{"id":"MAL-2025-99"}' }]), /ID does not match/],
    ["null record", zip([{ ...first, content: "null" }]), /ID does not match/],
    ["CRC mismatch", zip([{ ...first, crc: 0 }]), /CRC mismatch/],
    ["compressed size misreport", zip([{ ...first, size: 1 }]), /expected|too many bytes/i],
    ["huge record", zip([{ ...first, size: 8 * 1024 * 1024 + 1 }]), /size limit/],
    ["excessive ZIP64 count", zip([first], 1_000_001), /entry count limit/],
    ["truncated ZIP", zip([first]).subarray(0, -1), /central directory/i]
  ] as const)("rejects %s before dispatching the entry", async (_, bytes, expected) => {
    await writeFile(file, bytes);
    const visit = vi.fn();
    await expect(readOsvArchive(file, visit)).rejects.toThrow(expected);
    expect(visit).not.toHaveBeenCalled();
  });

  it("never dispatches an ID twice", async () => {
    await writeFile(file, zip([first, first]));
    const visit = vi.fn();
    await expect(readOsvArchive(file, visit)).rejects.toThrow(/Duplicate OSV record/);
    expect(visit).toHaveBeenCalledTimes(1);
  });

  it("stops on a visitor error and propagates it to the caller", async () => {
    await writeFile(file, zip([first, { name: "MAL-2026-1.json", content: "invalid" }]));
    const error = new Error("invalid affected package");
    await expect(readOsvArchive(file, () => { throw error; })).rejects.toBe(error);
  });
});
