import { execFile } from "node:child_process";
import { constants } from "node:fs";
import { access, lstat, open, realpath, stat } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";

const exec = promisify(execFile);
type ReadOptions = { maxBytes?: number; preserveBOM?: boolean };

function decode(bytes: Buffer, options: ReadOptions) {
  // A shared policy identifies a revision by its exact bytes, including a
  // leading BOM. Ordinary npm project files continue to tolerate one.
  return new TextDecoder("utf-8", { fatal: true, ignoreBOM: options.preserveBOM }).decode(bytes);
}

// Resolve Git before entering a project that may contain a git.exe of its own.
async function findGit() {
  for (const part of (process.env.PATH ?? "").split(path.delimiter)) {
    const dir = part.replace(/^"(.*)"$/, "$1");
    if (!path.isAbsolute(dir)) continue;
    const file = path.join(dir, process.platform === "win32" ? "git.exe" : "git");
    try {
      await access(file, constants.X_OK);
      if ((await stat(file)).isFile()) return file;
    } catch { /* Try the next PATH entry. */ }
  }
  throw new Error("Git was not found on PATH.");
}

function relativeFile(root: string, file: string) {
  const relative = path.relative(root, file);
  if (!path.isAbsolute(file) || !relative || path.isAbsolute(relative) ||
      relative.split(path.sep).some(part => part === ".." || /^\.git$/i.test(part)) ||
      (process.platform === "win32" && relative.includes(":"))) {
    throw new Error("Expected a path inside the Git working tree.");
  }
  return relative;
}

async function workingFile(root: string, relative: string, options: ReadOptions) {
  const parts = relative.split(path.sep);
  let current = root;
  for (const [index, part] of parts.entries()) {
    current = path.join(current, part);
    const entry = await lstat(current).catch(error => {
      if (error.code !== "ENOENT") throw error;
    });
    if (!entry) return;
    if (index < parts.length - 1 ? !entry.isDirectory() : !entry.isFile()) {
      throw new Error("Expected a regular working tree file without symbolic links.");
    }
  }
  const handle = await open(current, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    const info = await handle.stat();
    if (!info.isFile() || path.relative(current, await realpath(current)) || (options.maxBytes && info.size > options.maxBytes)) {
      throw new Error("Working tree path changed.");
    }
    return decode(await handle.readFile(), options);
  } finally { await handle.close(); }
}

// Windows can supply 8.3 paths (including TEMP) while Git uses long names.
// Only expand verified directory prefixes. Files may be missing in either
// tree, and resolving each file with realpath would follow untrusted links.
async function projectPaths(project: string) {
  const directory = await realpath(project);
  const aliases: [string, string][] = [];
  let original = project;
  let expanded = directory;
  while (path.relative(original, expanded)) {
    if (process.platform !== "win32" || original === path.dirname(original) || expanded === path.dirname(expanded) ||
        !(await lstat(original)).isDirectory()) {
      throw new Error("Invalid Git project path.");
    }
    aliases.push([original, expanded]);
    original = path.dirname(original);
    expanded = path.dirname(expanded);
  }

  function expand(file: string) {
    if (path.isAbsolute(file)) {
      for (const [short, full] of aliases) {
        const child = path.relative(short, file);
        if (!path.isAbsolute(child) && child.split(path.sep)[0] !== "..") return path.join(full, child);
      }
    }
    return file;
  }
  return { directory, expand };
}

// A policy or lockfile supplied explicitly need not belong to a Git checkout.
export async function readReviewFile(file: string, options: ReadOptions = {}) {
  const { directory, expand } = await projectPaths(path.dirname(file));
  return workingFile(directory, relativeFile(directory, expand(file)), options);
}

export async function openComparison(project: string, base: string, options: ReadOptions = {}) {
  if (!path.isAbsolute(project) || !base.trim()) {
    throw new Error("Invalid Git project or revision.");
  }
  const { directory, expand } = await projectPaths(project);
  const executable = await findGit();
  // Ignore inherited repository overrides. Disable filters by reading raw blobs,
  // and forbid network transports even with Git versions predating NO_LAZY_FETCH.
  const env = {
    ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^git_/i.test(key))),
    GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", GIT_OPTIONAL_LOCKS: "0",
    GIT_TERMINAL_PROMPT: "0", GIT_NO_LAZY_FETCH: "1", GIT_ALLOW_PROTOCOL: "",
    GIT_NO_REPLACE_OBJECTS: "1", GIT_LITERAL_PATHSPECS: "1"
  };
  async function git(...args: string[]) {
    try {
      const { stdout } = await exec(executable, ["--no-pager", "-c", "core.fsmonitor=false", ...args],
        { cwd: directory, env, encoding: "buffer", windowsHide: true, timeout: 30_000, maxBuffer: options.maxBytes ?? 128 * 1024 * 1024 });
      return decode(stdout, options);
    } catch {
      throw new Error("Cannot read the local Git revision or object.");
    }
  }

  const revision = await git("rev-parse", "--show-toplevel", "--verify", "--end-of-options", base + "^{commit}");
  const parsed = /^([\s\S]+)\n([a-f0-9]{40}(?:[a-f0-9]{24})?)\n$/.exec(revision);
  if (!parsed || !path.isAbsolute(parsed[1])) throw new Error("Invalid Git working tree or commit.");
  const [, root, commit] = parsed;

  async function before(file: string) {
    const relative = relativeFile(root, expand(file)).split(path.sep).join("/");
    // An empty ls-tree result can also mean a symlink, submodule or regular
    // file sits above this path. Only a missing child of a tree is optional.
    let selector = relative;
    while (selector !== ".") {
      const entry = await git("ls-tree", "--full-tree", "-z", commit, "--", selector);
      if (entry) {
        const found = /^(\d+) (\w+) ([a-f0-9]+)\t([\s\S]+)\0$/.exec(entry);
        if (!found || found[4] !== selector) throw new Error("Unexpected Git tree entry.");
        const [, mode, type, oid] = found;
        if (selector !== relative && mode === "040000" && type === "tree") return;
        if (selector !== relative || !["100644", "100755"].includes(mode) || type !== "blob") {
          throw new Error("Expected a regular file in the base commit.");
        }
        return git("cat-file", "blob", oid);
      }
      selector = path.posix.dirname(selector);
    }
  }
  async function after(file: string) {
    return workingFile(root, relativeFile(root, expand(file)), options);
  }
  return { before, after };
}
