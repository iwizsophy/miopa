import type { WriteStream } from "node:fs";
import { open } from "node:fs/promises";
import { finished } from "node:stream/promises";
import type { AuditEvent } from "./types";

export class AuditLogger {
  private logFileStream?: WriteStream;
  private completion?: Promise<Error | undefined>;

  // Open only after the listener has been acquired. A second process must
  // never truncate the audit log of the instance already using the port.
  public async openFile(logFilePath: string): Promise<void> {
    const file = await open(logFilePath, "w");
    this.logFileStream = file.createWriteStream({ encoding: "utf8" });
    // Observe asynchronous write failures immediately and surface them on close.
    this.completion = finished(this.logFileStream, { cleanup: true }).then(() => undefined, (error: Error) => error);
  }

  public log(event: AuditEvent): void {
    const line = `${JSON.stringify(event)}\n`;
    process.stdout.write(line);
    this.logFileStream?.write(line);
  }

  public async close(): Promise<void> {
    this.logFileStream?.end();
    const error = await this.completion;
    if (error) throw error;
  }
}

export class NoopAuditLogger {
  public log(_event: AuditEvent): void {}

  public async close(): Promise<void> {
    return Promise.resolve();
  }
}
