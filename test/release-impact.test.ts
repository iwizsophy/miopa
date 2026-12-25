import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { runReleaseImpact } from "../src/release-impact";

const target = "@team/core@1.4.2";
const options = ["--projects", "lists/projects.json"];
const secret = "https://account:secret@internal.example.test/packages/core.tgz";
let cwd: string;

beforeEach(async () => {
  cwd = await mkdtemp(path.join(os.tmpdir(), "miopa-release-impact-"));
  await mkdir(path.join(cwd, "lists"));
  vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("Unexpected network request")));
});
afterEach(async () => {
  const fetcher = fetch;
  vi.unstubAllGlobals();
  await rm(cwd, { recursive: true, force: true });
  expect(fetcher).not.toHaveBeenCalled();
});

async function save(file: string, value: unknown) {
  await writeFile(path.join(cwd, file), typeof value === "string" ? value : JSON.stringify(value));
}

async function projects(entries: Record<string, string>) {
  await save(options[1], { projects: Object.entries(entries).map(([name, lockfile]) => ({ name, lockfile })) });
}

async function report(spec: string, expected: number) {
  const { lines, exitCode } = await runReleaseImpact([spec, ...options, "--json"], cwd);
  expect(exitCode).toBe(expected);
  expect(lines).toHaveLength(1);
  expect(lines[0]).not.toMatch(/internal\.example|secret|miopa-release-impact-|private-path|node_modules/);
  const result = JSON.parse(lines[0]);
  expect(result.exitCode).toBe(expected);
  return result;
}

it("counts a project once across npm aliases, nested installs and pnpm peer contexts in list order", async () => {
  await projects({
    Nested: "../private-path.json", Alias: "npm-shrinkwrap.json", Legacy: "legacy.json",
    Peer: "pnpm-lock.yaml", Unrelated: "other.yml"
  });
  await save("private-path.json", { lockfileVersion: 3, packages: {
    "node_modules/ui": { version: "3.0.0", dependencies: { "@team/core": "^1.0.0" } },
    "node_modules/ui/node_modules/@team/core": { version: "1.4.2", resolved: secret },
    "node_modules/@team/core": { version: "2.0.0" }
  } });
  await save("lists/npm-shrinkwrap.json", { lockfileVersion: 2, packages: {
    "": { dependencies: { alternate: "npm:@team/core@^1" } },
    "node_modules/alternate": { version: "1.4.2" }
  } });
  await save("lists/legacy.json", { lockfileVersion: 1, dependencies: {
    alternate: { version: "npm:@TEAM/core@1.4.2" }, "@team/core": { version: "1.4.2" }
  } });
  await save("lists/pnpm-lock.yaml", [
    "lockfileVersion: '9.0'",
    "importers:",
    "  .:",
    "    dependencies:",
    "      alternate: {specifier: 'npm:@team/core@^1', version: '@team/core@1.4.2(peer@1.0.0)'}",
    "packages:",
    "  '@team/core@1.4.2': {}",
    "snapshots:",
    "  '@team/core@1.4.2(peer@1.0.0)': {}",
    "  '@team/core@1.4.2(peer@2.0.0)': {}"
  ].join("\n"));
  await save("lists/other.yml", "lockfileVersion: '6.0'\npackages:\n  '/@team/core@1.4.20': {}\n  '/@other/core@1.4.2': {}\n");
  expect(await report(target, 1)).toMatchObject({
    name: "@team/core", version: "1.4.2",
    projects: [
      { name: "Nested", status: "IMPACT" }, { name: "Alias", status: "IMPACT" },
      { name: "Legacy", status: "IMPACT" }, { name: "Peer", status: "IMPACT" },
      { name: "Unrelated", status: "OK" }
    ],
    summary: { total: 5, affected: 4, unknown: 0 }
  });
  const text = await runReleaseImpact(["@TEAM/Core@1.4.2", ...options], cwd);
  expect(text.exitCode).toBe(1);
  expect(text.lines[0]).toBe(target);
  expect(text.lines).toContain("Affected projects: 4/5");
  expect(text.lines.join("\n")).toMatch(/IMPACT\s+Nested/);
  expect(text.lines.join("\n")).toMatch(/OK\s+Unrelated/);
  expect(text.lines.join("\n")).not.toMatch(/internal\.example|secret|private-path|node_modules/);
});

it("ignores linked, bundled, git and explicit tarball dependencies and aliases for another package", async () => {
  await projects({ npm: "package-lock.json", pnpm: "pnpm-lock.yaml" });
  await save("lists/package-lock.json", { lockfileVersion: 3, packages: {
    "": { dependencies: { "@team/core": "npm:other@1.4.2", direct: secret } },
    "node_modules/@team/core": { name: "other", version: "1.4.2" },
    "node_modules/direct": { name: "@team/core", version: "1.4.2", resolved: secret },
    "node_modules/x/node_modules/@team/core": { version: "1.4.2", inBundle: true },
    "node_modules/y/node_modules/@team/core": { version: "1.4.2", resolved: "git+https://internal.example/repo.git" },
    "node_modules/z/node_modules/@team/core": { version: "1.4.2", resolved: "file:../core.tgz" },
    "node_modules/linked": { name: "@team/core", version: "1.4.2", link: true }
  } });
  await save("lists/pnpm-lock.yaml", {
    lockfileVersion: "9.0", importers: { ".": { dependencies: {
      "@team/core": { specifier: "workspace:*", version: "link:../core" }
    } } }
  });
  expect(await report(target, 0)).toMatchObject({
    projects: [{ status: "OK" }, { status: "OK" }], summary: { total: 2, affected: 0, unknown: 0 }
  });
});

it("reports unreadable and invalid locks as unknown, preserving valid hits and misses", async () => {
  await projects({
    Missing: "../private-path.json", Invalid: "bad.json", Match: "lock.json",
    Unsupported: "other.lock", Malformed: "bad.yaml", Miss: "empty.json"
  });
  await save("lists/bad.json", { lockfileVersion: 3, packages: {
    "node_modules/pkg": { version: "^2.0.0", resolved: secret }
  } });
  await save("lists/lock.json", { lockfileVersion: 3, packages: { "node_modules/pkg": { version: "2.0.0" } } });
  await save("lists/other.lock", "{}");
  await save("lists/bad.yaml", "lockfileVersion: '9.0'\npackages: [ " + secret);
  await save("lists/empty.json", { lockfileVersion: 3, packages: {} });
  expect(await report("pkg@2.0.0", 2)).toMatchObject({
    name: "pkg", version: "2.0.0",
    projects: [
      { name: "Missing", status: "UNKNOWN" }, { name: "Invalid", status: "UNKNOWN" },
      { name: "Match", status: "IMPACT" }, { name: "Unsupported", status: "UNKNOWN" },
      { name: "Malformed", status: "UNKNOWN" }, { name: "Miss", status: "OK" }
    ],
    summary: { total: 6, affected: 1, unknown: 4 }
  });
  const text = await runReleaseImpact(["pkg@2.0.0", ...options], cwd);
  expect(text.exitCode).toBe(2);
  expect(text.lines).toContain("Unverified projects: 4");
  expect(text.lines.join("\n")).toMatch(/UNKNOWN\s+Missing/);
  expect(text.lines.join("\n")).not.toMatch(/internal\.example|secret|miopa-release-impact-|private-path/);
});

it("rejects non-exact or malformed targets and missing, duplicate or unknown options", async () => {
  await projects({ app: "lock.json" });
  await save("lists/lock.json", { lockfileVersion: 3, packages: {} });
  for (const args of [
    [], [target], [target, "--projects"], [target, ...options, ...options], [target, ...options, "--unknown"],
    [target, ...options, "extra"], [target, ...options, "--json"], [target, "--projects", "not-found.json"],
    ...["", "pkg", "@team/core", "@team/*@1.4.2", "a/b@1.4.2", "pkg@^1.4.2", "pkg@1.x",
      "pkg@v1.4.2", "pkg@1.4.2-rc.1", "pkg@1.4.2+build.3",
      "pkg@latest", "pkg@1.4", "pkg@01.4.2", "pkg@@1.4.2", "pkg@1.4.2 ", secret].map(spec => [spec, ...options])
  ]) {
    const response = await runReleaseImpact([...args, "--json"], cwd);
    expect(response.exitCode, JSON.stringify(args)).toBe(2);
    expect(JSON.parse(response.lines[0])).toMatchObject({ error: expect.any(String), exitCode: 2 });
    expect(response.lines[0]).not.toMatch(/internal\.example|secret|not-found\.json/);
  }
});

it("applies project list validation before inspecting any locks", async () => {
  const project = { name: "Demo", lockfile: "../private-path.json" };
  for (const bad of [
    { projects: [] }, { projects: [project, { ...project, name: "demo" }] },
    { projects: [{ ...project, lockfile: secret }] }, { projects: [{ ...project, lockfile: "/private-path.json" }] },
    '{"projects":[],"projects":[{"name":"Demo","lockfile":"../private-path.json"}]}'
  ]) {
    await save(options[1], bad);
    expect(await report(target, 2)).toMatchObject({ error: expect.any(String) });
  }
});
