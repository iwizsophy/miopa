import { createHash } from "node:crypto";
import { renameSync } from "node:fs";
import { lstat, mkdir, mkdtemp, readdir, realpath, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import semver from "semver";

import { defaultConfigName } from "./config";
import { readRegularFile } from "./local-packages";
import { isInstallablePackageName } from "./package-name";

export type Registration = { name: string; version: string; integrity: string };
export type ImportedArchive = Registration & { file: string };

export function importStoreDirectory(cwd: string, configPath: string): string {
  return path.resolve(cwd, configPath || defaultConfigName) + ".imports";
}

function registrationKey(name: string, version: string): string {
  // A fixed-length, filesystem-safe key also works for long scoped npm names on Windows.
  return createHash("sha256").update(JSON.stringify([name, version])).digest("hex");
}

async function directoryExists(dir: string): Promise<boolean> {
  try {
    if (!(await lstat(dir)).isDirectory()) throw new Error(`Expected a regular directory: ${dir}`);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}

async function readRegistration(dir: string): Promise<ImportedArchive> {
  const file = path.join(dir, "registration.json");
  let record;
  try { record = JSON.parse((await readRegularFile(file)).toString("utf8")); }
  catch (cause) { throw new Error(`Cannot read local registration: ${file}`, { cause }); }
  if (!isInstallablePackageName(record?.name) || record.name !== record.name.toLowerCase() ||
      typeof record.version !== "string" || semver.clean(record.version) !== record.version ||
      typeof record.integrity !== "string" || !/^sha512-[A-Za-z0-9+/]{86}==$/.test(record.integrity) ||
      registrationKey(record.name, record.version) !== path.basename(dir)) {
    throw new Error(`Invalid local registration: ${file}`);
  }
  return { name: record.name, version: record.version, integrity: record.integrity, file: path.join(dir, "package.tar.gz") };
}

export async function readImportedArchives(directory: string): Promise<ImportedArchive[]> {
  if (!await directoryExists(directory)) return [];
  const root = await realpath(directory);
  const imports: ImportedArchive[] = [];
  for (const entry of await readdir(root, { withFileTypes: true })) {
    if (entry.name.startsWith(".pending-")) continue;
    if (!entry.isDirectory() || !/^[a-f0-9]{64}$/.test(entry.name)) {
      throw new Error(`Unexpected entry in the local registration directory: ${path.join(root, entry.name)}`);
    }
    imports.push(await readRegistration(path.join(root, entry.name)));
  }
  return imports;
}

export async function publishImport(directory: string, record: Registration, bytes: Buffer,
  finalize?: (publish: () => void) => void): Promise<boolean> {
  await mkdir(directory, { recursive: true, mode: 0o700 });
  await directoryExists(directory);
  const root = await realpath(directory);
  const destination = path.join(root, registrationKey(record.name, record.version));

  async function alreadyRegistered(): Promise<boolean> {
    if (!await directoryExists(destination)) return false;
    const existing = await readRegistration(destination);
    if (record.integrity !== existing.integrity) throw new Error(`Conflicting bytes for ${record.name}@${record.version}.`);
    if (!bytes.equals(await readRegularFile(existing.file))) {
      throw new Error(`Stored archive has changed. Restore ${existing.file} from the original archive.`);
    }
    finalize?.(() => {});
    return true;
  }

  if (await alreadyRegistered()) return false;
  const staging = await mkdtemp(path.join(root, ".pending-"));
  try {
    await writeFile(path.join(staging, "package.tar.gz"), bytes, { flag: "wx", mode: 0o600, flush: true });
    await writeFile(path.join(staging, "registration.json"), JSON.stringify(record, null, 2) + "\n",
      { flag: "wx", mode: 0o600, flush: true });
    // All committed directories are nonempty. The rename can publish exactly one winner for this key.
    if (finalize) finalize(() => renameSync(staging, destination));
    else await rename(staging, destination);
  } catch (error) {
    await rm(staging, { recursive: true, force: true });
    if (await alreadyRegistered()) return false;
    throw error;
  }
  return true;
}
