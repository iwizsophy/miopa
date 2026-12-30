import { mkdir, mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ClientRootError, inspectClient } from "../src/doctor-client";

type Reply = (error: Error | null, result?: { stdout: string; stderr: string }) => void;
type ClientCommand = (file: string, args: string[], options: { cwd: string }, reply: Reply) => void;
const execFile = vi.hoisted(() => vi.fn<ClientCommand>());
vi.mock("node:child_process", () => ({ execFile }));

let root: string;
let member: string;
let prefix: string;
let failed: string | undefined;
const calls: string[] = [];
const registry = "http://127.0.0.1:4873/";
const inspect = () => inspectClient(member, "npm", { file: path.join(root, "npm.exe"), env: {} }, { listedLock: true });

beforeEach(async () => {
  root = await mkdtemp(path.join(os.tmpdir(), "miopa-client-batch-"));
  member = path.join(root, "app");
  await mkdir(member);
  prefix = member;
  failed = undefined;
  calls.length = 0;
  execFile.mockImplementation((_file, args, options, reply) => {
    const command = args[0] + (options.cwd === member ? "-project" : "-root");
    calls.push(command);
    queueMicrotask(() => {
      calls.push("done:" + command);
      if (failed === command) return reply(new Error("SECRET"));
      const value = options.cwd === prefix ? registry : "https://ignored.invalid/";
      reply(null, { stdout: args[0] === "prefix" ? prefix : 'registry = "' + value + '"', stderr: "" });
    });
  });
});

afterEach(async () => {
  vi.resetAllMocks();
  await rm(root, { recursive: true, force: true });
});

it("starts the two read-only calls together and uses the verified project root", async () => {
  const client = await inspect();
  expect(calls).toEqual(["prefix-project", "config-project", "done:prefix-project", "done:config-project"]);
  expect(client.registries.registry).toEqual(registry);
});

it.each([false, true])("uses only the workspace root's settings even when the member config fails=%s", async error => {
  prefix = root;
  if (error) failed = "config-project";
  expect((await inspect()).registries.registry).toBe(registry);
  expect(calls.slice(-2)).toEqual(["config-root", "done:config-root"]);
});

it.each(["prefix-project", "config-project"])("fails without revealing a %s error", async phase => {
  failed = phase;
  await expect(inspect()).rejects.toThrow(/Could not read npm settings/);
  expect(calls).toHaveLength(4);
});

it("refuses even a successful settings read for a root outside the project hierarchy", async () => {
  prefix = path.join(root, "unrelated");
  await mkdir(prefix);
  await expect(inspect()).rejects.toBeInstanceOf(ClientRootError);
  expect(calls).not.toContain("config-root");
});
