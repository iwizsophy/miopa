import { constants } from "node:fs";
import { access, stat } from "node:fs/promises";
import path from "node:path";

// Do not let Windows resolve gh.exe relative to the project.
// Both authentication and release verification use the same PATH lookup.
export async function githubCli() {
  for (const part of (process.env.PATH ?? "").split(path.delimiter)) {
    const dir = part.replace(/^"(.*)"$/, "$1");
    if (!path.isAbsolute(dir)) continue;
    const file = path.join(dir, process.platform === "win32" ? "gh.exe" : "gh");
    try {
      await access(file, constants.X_OK);
      if ((await stat(file)).isFile()) return file;
    } catch { /* Continue with the next absolute PATH entry. */ }
  }
  throw new Error();
}
