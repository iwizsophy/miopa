import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";
import { policyReadOptions } from "../src/policy-document";
import { projectImpacts } from "../src/policy-projects";

let dir: string;
let file: string;
const policy = { schemaVersion: 1, revision: 1, security: {} } as const;
const project = { name: "Example", lockfile: "package-lock.json" };

beforeAll(async () => {
  dir = await mkdtemp(path.join(os.tmpdir(), "miopa-projects-"));
  file = path.join(dir, "projects.json");
});
afterAll(async () => { await rm(dir, { recursive: true, force: true }); });

it("rejects malformed or empty lists and ambiguous labels before opening any lockfile", async () => {
  await expect(projectImpacts(file, policy, policy)).rejects.toThrow();
  for (const value of [
    [], {}, null, { projects: [] }, { projects: [null] }, { projects: {}, extra: true },
    { projects: [project], other: false }, { projects: [project, { ...project, name: "example" }] },
    { projects: ["\u00e9", "e\u0301"].map(name => ({ ...project, name })) },
    { projects: [{ ...project, extra: true }] }, { projects: [{ name: "example" }] },
    ...["", " ", " x", "a\nb", "https://invalid", "CI\x1b[0m", 1].map(name => ({ projects: [{ ...project, name }] })),
    ...["", "  ", "C:local", "C:\\absolute", "/absolute", "//host/share", "https://x", "bad\0name", 2]
      .map(lockfile => ({ projects: [{ ...project, lockfile }] }))
  ]) {
    await writeFile(file, JSON.stringify(value));
    await expect(projectImpacts(file, policy, policy)).rejects.toThrow();
  }
  const list = JSON.stringify({ projects: [project] });
  for (const text of ["", "{", "\ufeff" + list, " ".repeat(policyReadOptions.maxBytes) + list,
    list.replace('"name":', '"name":"ignored","name":')]) {
    await writeFile(file, text);
    await expect(projectImpacts(file, policy, policy)).rejects.toThrow();
  }
});

it("distinguishes a changed block reason from a new block and an unchanged block", async () => {
  await writeFile(file, JSON.stringify({ projects: [project, { name: "Other", lockfile: "other.json" }] }));
  for (const [lock, name] of [[project.lockfile, "a"], ["other.json", "b"]]) {
    await writeFile(path.join(dir, lock), JSON.stringify({
      lockfileVersion: 3, packages: { ["node_modules/" + name]: { version: "1.0.0" } }
    }));
  }
  const previous = { ...policy, allowlist: { packages: {} } };
  const next = { ...previous, revision: 2, githubReleases: {
    a: { repository: "team/repo", assetPattern: "a-*.tgz", versionRange: "2.x" }
  } };
  const { projects, summary } = await projectImpacts(file, previous, next);
  expect(projects).toMatchObject([
    { status: "CHANGED", impact: [{ before: "BLOCK allowlist", after: "BLOCK GitHub version" }] },
    { status: "UNCHANGED", impact: [] }
  ]);
  expect(summary).toEqual({ total: 2, affected: 1, newlyBlocked: 0, errors: 0 });
});

it("counts each newly blocked project once and preserves list order across npm and pnpm", async () => {
  await writeFile(file, JSON.stringify({ projects: [
    { name: "東京", lockfile: "pnpm-lock.yaml" }, project
  ] }));
  await writeFile(path.join(dir, "pnpm-lock.yaml"),
    "lockfileVersion: '9.0'\npackages:\n  'a@1.0.0': {}\n  'b@2.0.0': {}\n");
  await writeFile(path.join(dir, project.lockfile), JSON.stringify({
    lockfileVersion: 3, packages: { "node_modules/z": { version: "3.0.0" } }
  }));
  const next = { ...policy, revision: 2, allowlist: { packages: {} } };
  const { projects, summary } = await projectImpacts(file, policy, next);
  expect(projects.map(({ name }) => name)).toEqual(["東京", "Example"]);
  expect(summary).toEqual({ total: 2, affected: 2, newlyBlocked: 2, errors: 0 });
  expect((await projectImpacts(file, next, policy)).summary.newlyBlocked).toBe(0);
});
