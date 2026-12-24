import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, realpath, rename, rm, symlink, unlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { openComparison } from "../src/diff-git";

let temp: string;
let root: string;
let project: string;
let file: string;
let original: string;
let comparison: Awaited<ReturnType<typeof openComparison>>;

function git(...args: string[]) {
  return execFileSync("git", args, {
    cwd: root, encoding: "utf8", windowsHide: true,
    env: {
      ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^git_/i.test(key))),
      GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", GIT_TERMINAL_PROMPT: "0"
    }
  }).trim();
}

beforeAll(async () => {
  temp = await mkdtemp(path.join(await realpath(os.tmpdir()), "miopa-git-"));
  root = path.join(temp, "repo with spaces");
  project = path.join(root, "app [1]");
  file = path.join(project, "package.json");
  await mkdir(project, { recursive: true });
  await writeFile(file, "\ufefforiginal");
  await writeFile(path.join(root, "package-lock.json"), "deleted");
  await writeFile(path.join(root, "-missing-blob"), "unavailable");
  await writeFile(path.join(root, "invalid"), Buffer.from([0xff]));
  git("init", "-q", "-b", "main");
  git("config", "user.email", "test@example.invalid");
  git("config", "user.name", "Fixture");
  git("add", ".");
  const blob = git("hash-object", "package-lock.json");
  // Force a historical symbolic link even on Windows without symlink privileges.
  git("update-index", "--add", "--cacheinfo", "120000," + blob + ",link");
  git("commit", "-qm", "base");
  original = git("rev-parse", "HEAD");
  git("update-ref", "refs/remotes/origin/main", original);
  comparison = await openComparison(project, "HEAD");
  await writeFile(file, "committed");
  git("add", ".");
  git("commit", "-qm", "new head");
  await writeFile(file, "staged");
  git("add", ".");
  await writeFile(file, "\ufeffworking");
  await unlink(path.join(root, "package-lock.json"));
  await writeFile(path.join(project, "new.json"), "untracked");
  await symlink(temp, path.join(root, "junction"), "junction");
}, 30_000);

afterEach(() => { vi.unstubAllEnvs(); });
afterAll(async () => { if (temp) await rm(temp, { recursive: true, force: true }); });

describe("local Git comparison", () => {
  it("pins the commit, reads literal nested paths and compares unstaged bytes without touching the index", async () => {
    const index = path.join(root, ".git/index");
    const before = await readFile(index);
    expect(await comparison.before(file)).toBe("original");
    expect(await comparison.after(file)).toBe("working");
    expect(await readFile(index)).toEqual(before);
    expect(git("show", ":app [1]/package.json")).toBe("staged");
  });

  it("resolves remote-tracking names and commit IDs locally even with an inherited Git directory", async () => {
    vi.stubEnv("GIT_DIR", path.join(temp, "unrelated"));
    for (const base of ["origin/main", original]) {
      const reader = await openComparison(project, base);
      expect(await reader.before(file)).toBe("original");
    }
  });

  it("distinguishes deleted, added and absent files, including files above the project directory", async () => {
    const deleted = path.join(root, "package-lock.json");
    const added = path.join(project, "new.json");
    expect(await comparison.before(deleted)).toBe("deleted");
    expect(await comparison.after(deleted)).toBeUndefined();
    expect(await comparison.before(added)).toBeUndefined();
    expect(await comparison.after(added)).toBe("untracked");
    const absent = path.join(root, "unknown", "absent");
    expect(await comparison.before(absent)).toBeUndefined();
    expect(await comparison.after(absent)).toBeUndefined();
  });

  it.runIf(process.platform === "win32")("accepts short Windows project paths without following junctions", async ({ skip }) => {
    // Windows runners may supply an 8.3 temp directory, while Git reports the full path.
    const short = execFileSync("cmd.exe", ["/d", "/u", "/c", "for %I in (.) do @echo %~fsI"], {
      cwd: project, encoding: "utf16le", windowsHide: true
    }).trim();
    if (!path.relative(project, short)) return skip("8.3 names disabled on this volume");
    const reader = await openComparison(short, original);
    const alias = path.join(short, "package.json");
    expect(await reader.before(alias)).toBe("original");
    expect(await reader.after(alias)).toBe("working");
    expect(await reader.before(file)).toBe("original");
    expect(await reader.after(path.join(short, "new.json"))).toBe("untracked");
    await expect(reader.after(path.join(short, "..", "junction", "missing.json"))).rejects.toThrow();
    await expect(reader.before(path.join(temp, "other"))).rejects.toThrow();
  });

  it("rejects invalid revisions and does not expose Git errors or interpret input as flags", async () => {
    await expect(openComparison(project, "--help")).rejects.toThrow("Cannot read");
    await expect(openComparison(project, "invalid;secret")).rejects.toThrow("Cannot read");
    await expect(openComparison(project, "")).rejects.toThrow();
    await expect(openComparison(".", "HEAD")).rejects.toThrow();
    vi.stubEnv("PATH", ".");
    await expect(openComparison(project, "HEAD")).rejects.toThrow("PATH");
  });

  it("rejects traversal, directories, malformed UTF-8 and non-directory ancestors", async () => {
    for (const read of [comparison.before, comparison.after]) {
      for (const target of [".", root, path.join(temp, "file"), path.join(root, ".git/HEAD"), project,
        path.join(root, "invalid"), path.join(file, "child")]) {
        await expect(read(target)).rejects.toThrow();
      }
    }
  });

  it("does not follow links in either tree, including junctions and dangling descendants", async () => {
    for (const suffix of ["", "untracked.json"]) {
      await expect(comparison.before(path.join(root, "link", suffix))).rejects.toThrow();
      await expect(comparison.after(path.join(root, "junction", suffix))).rejects.toThrow();
    }
    await expect(openComparison(path.join(root, "junction"), "HEAD")).rejects.toThrow();
    await expect(openComparison(path.join(root, "junction", path.basename(root)), "HEAD")).rejects.toThrow();
  });

  it("fails on a missing local Git object instead of reporting an absent dependency file", async () => {
    const oid = git("rev-parse", original + ":-missing-blob");
    const object = path.join(root, ".git/objects", oid.slice(0, 2), oid.slice(2));
    await rename(object, path.join(temp, "unavailable-object"));
    await expect(comparison.before(path.join(root, "-missing-blob"))).rejects.toThrow("Cannot read");
  });
});
