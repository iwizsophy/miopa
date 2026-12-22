import { createWriteStream, type WriteStream } from "node:fs";

import type { AuditEvent } from "./types";

export class AuditLogger {
  private readonly logFileStream?: WriteStream;

  public constructor(logFilePath?: string) {
    if (logFilePath) {
      this.logFileStream = createWriteStream(logFilePath, {
        encoding: "utf8",
        flags: "w"
      });
    }
  }

  public log(event: AuditEvent): void {
    const line = `${JSON.stringify(event)}\n`;
    process.stdout.write(line);
    this.logFileStream?.write(line);
  }

  public async close(): Promise<void> {
    if (!this.logFileStream) {
      return;
    }

    await new Promise<void>((resolve, reject) => {
      this.logFileStream!.end((error?: Error | null) => {
        if (error) {
          reject(error);
          return;
        }

        resolve();
      });
    });
  }
}

export class NoopAuditLogger {
  public log(_event: AuditEvent): void {}

  public async close(): Promise<void> {
    return Promise.resolve();
  }
}
