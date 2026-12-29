import { open, type FileHandle } from "node:fs/promises";
import { Writable } from "node:stream";
import { expect, it, vi } from "vitest";
import { AuditLogger } from "../src/logger";

vi.mock("node:fs/promises", () => ({ open: vi.fn() }));

it("reports asynchronous audit errors on close even when they occurred before shutdown", async () => {
  const failure = Object.assign(new Error("Storage full"), { code: "ENOSPC" });
  const stream = new Writable({ write(_bytes, _encoding, done) { done(failure); } });
  vi.mocked(open).mockResolvedValueOnce({ createWriteStream: () => stream } as unknown as FileHandle);
  const logger = new AuditLogger();
  await logger.openFile("temporary.jsonl");
  const closed = new Promise<void>(resolve => stream.once("close", resolve));
  logger.log({ event: "passthrough", requestId: "test", timestamp: new Date().toISOString(), mode: "record",
    package: null, version: null, upstream: "example.invalid", reason: "test event" });
  await closed;
  await expect(logger.close()).rejects.toBe(failure);
});
