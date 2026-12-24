import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { comparePolicy } from "../src/diff-policy";

const root = path.resolve("fixture");
const project = path.join(root, "app");
const server = path.join(root, "gate");
const config = path.join(server, "settings", "custom.json");
const allowlist = path.join(server, "miopa.allowlist.json");
const release = { repository: "privateorg/secretrepo", assetPattern: "*.tgz", versionRange: "1.x" };
const registry = "https://private.example.org/secret/";
const pkg = "@team/tool";
const read = (files: Record<string, string>) => async (file: string) => files[file];
const compare = (base: object, next: object) => comparePolicy(project, server, config,
  read({ [config]: JSON.stringify(base) }), read({ [config]: JSON.stringify(next) }));
const codes = (changes: Awaited<ReturnType<typeof comparePolicy>>) => changes.map(change => change.code);
const lists = (packages: object) => JSON.stringify({ packages });
const pin = (value: string) => ({ kind: "pin", value });
const range = (value: string) => ({ kind: "range", value });

describe("configuration changes requiring review", () => {
  it("compares routing assignments without disclosing registry, repository, file path or URL values", async () => {
    const changes = await compare({
      upstreamRegistry: registry, localDir: "private-secret",
      githubReleases: { library: release, removed: release },
      packageSources: { "@team/*": "local", old: registry }
    }, {
      mode: "record", githubReleases: { library: { ...release, repository: "team/new" }, added: release },
      packageSources: { "@team/*": registry, added: "local" }
    });
    expect(codes(changes)).toEqual([
      "ENFORCE_DISABLED", "UPSTREAM_CHANGED", "LOCAL_DIR_CHANGED",
      "PACKAGE_SOURCE_CHANGED", "PACKAGE_SOURCE_CHANGED", "PACKAGE_SOURCE_CHANGED",
      "GITHUB_RELEASES_CHANGED", "GITHUB_RELEASES_CHANGED", "GITHUB_RELEASES_CHANGED"
    ]);
    expect(JSON.stringify(changes)).not.toMatch(/https|secret|private|team\/new/);
  });

  it("treats omitted defaults, normalized URLs, reordered entries and stricter settings as unchanged", async () => {
    const before = {
      mode: "enforce", port: 4873, upstreamRegistry: registry.slice(0, -1), packageSources: { [pkg]: registry },
      localDir: "./cache", githubReleases: { library: { ...release, keepVersions: ["1.0.0", "2.x"] } },
      security: {
        denylist: { bad: "1.0.0" }, releaseAge: { minimumDays: 1, exclude: ["a@1.0.0"] },
        malware: { enabled: true, action: "warn", refreshHours: 2 }
      }
    };
    expect(await compare(before, {
      upstreamRegistry: registry, packageSources: { [pkg]: registry.slice(0, -1) }, localDir: "cache",
      githubReleases: { library: { ...release, keepVersions: ["2.x", "1.0.0"], keepLatest: 3, onDemand: false } },
      security: { denylist: { bad: "1.x" }, releaseAge: { minimumDays: 2 }, malware: { enabled: true } }
    })).toEqual([]);
  });

  it("detects policy removal, including deletion of the entire config", async () => {
    const security = { denylist: { bad: "*" }, releaseAge: { minimumDays: 1 }, malware: { enabled: true } };
    const changes = await comparePolicy(project, server, config, read({ [config]: JSON.stringify({ security }) }), read({}));
    expect(codes(changes)).toEqual(["OSV_WEAKENED", "RELEASE_AGE_WEAKENED", "DENYLIST_WEAKENED"]);
  });

  it.each([{ enabled: false }, { action: "warn" }, { maxAgeHours: 48 }, { refreshHours: 2 }, { historyDays: 0 }])(
    "detects weaker malware protection %j", async patch => {
      const malware = { enabled: true };
      expect(codes(await compare({ security: { malware } }, { security: { malware: { ...malware, ...patch } } })))
        .toEqual(["OSV_WEAKENED"]);
    });

  it("flags shorter waits, new age exemptions and a denylist that releases prereleases", async () => {
    const before = { releaseAge: { minimumDays: 3 }, denylist: { bad: "*" } };
    const next = { releaseAge: { minimumDays: 5, exclude: ["a@1.0.0"] }, denylist: { bad: ">=0.0.0" } };
    expect(codes(await compare({ security: before }, { security: next })))
      .toEqual(["RELEASE_AGE_WEAKENED", "DENYLIST_WEAKENED"]);
    expect(codes(await compare({ security: next }, { security: before }))).toEqual(["RELEASE_AGE_WEAKENED"]);
  });

  it("compares the selected allowlist on each side relative to the server directory", async () => {
    const old = {
      [pkg]: { manual: [range("1.x")], generated: [] },
      other: { generated: [pin("1.0.0")] }, all: { manual: [range("*")], generated: [] }
    };
    const next = {
      [pkg]: { manual: [range(">=1 <3")], generated: [] },
      other: { generated: [pin("1.0.0+build")] }, all: { manual: [{ kind: "pass" }], generated: [] },
      added: { generated: [pin("2.1.0")] }, newrange: { generated: [], manual: [range("1.x")] }
    };
    const after = vi.fn(read({
      [config]: JSON.stringify({ allowlistPath: "private-secret.json" }),
      [path.join(server, "private-secret.json")]: lists(next)
    }));
    const changes = await comparePolicy(project, server, config, read({ [allowlist]: lists(old) }), after);
    expect(codes(changes)).toEqual(["ALLOWLIST_PATH_CHANGED", ...Array(5).fill("ALLOWLIST_EXPANDED")]);
    expect(changes.map(change => change.subject)).toEqual(["allowlistPath", pkg, "other", "all", "added", "newrange"]);
    expect(JSON.stringify(changes)).not.toContain("private-secret");
    expect(after).not.toHaveBeenCalledWith(allowlist);
  });

  it("ignores narrowing, already allowed pins, moving pins between sections and removing grants", async () => {
    const old = {
      p: { manual: [range("1.x"), range("3.x")], generated: [] },
      q: { generated: [pin("1.2.3")] }, r: { manual: [{ kind: "pass" }], generated: [] },
      s: { generated: [pin("1.0.0")] }
    };
    const next = {
      p: { manual: [range("3.1.x")], generated: [pin("1.2.3")] },
      q: { manual: [pin("1.2.3")], generated: [] }, r: { generated: [pin("1.0.0-beta.1")] }
    };
    expect(await comparePolicy(project, server, config, read({ [allowlist]: lists(old) }), read({ [allowlist]: lists(next) })))
      .toEqual([]);
  });

  it("ignores auth-only and unrelated changes and handles both pnpm routing formats", async () => {
    const npm = path.join(project, ".npmrc");
    const backend = path.join(server, ".npmrc");
    const workspace = path.join(project, "pnpm-workspace.yaml");
    const old = { [npm]: "registry=" + registry + "\n//private/:_authToken=secret", [workspace]: "packages: [one]\n" };
    const next = {
      [npm]: "; registry=ignored\nregistry = " + registry + "\n//private/:_authToken=new-secret\nignore-scripts=true",
      [workspace]: "packages: [two]\n"
    };
    expect(await comparePolicy(project, server, config, read(old), read(next))).toEqual([]);
    for (const text of [
      'registries:\n  "@team": ' + registry,
      'registries:\n  ' + registry + ':\n    scopes: ["@team"]\n    prefix: corp',
      "registry: " + registry,
      "namedRegistries:\n  corp: " + registry
    ]) {
      const changes = await comparePolicy(project, server, config, read(old), read({
        [npm]: next[npm] + "\nreplace-registry-host=always", [backend]: "@team:registry=" + registry, [workspace]: text
      }));
      expect(changes.map(change => change.subject)).toEqual(["project/.npmrc", "project/pnpm-workspace.yaml", "server/.npmrc"]);
      expect(JSON.stringify(changes)).not.toMatch(/secret|private|https/);
    }
  });

  it("retains registry declarations shadowed by self references and changes to client scope spelling", async () => {
    const file = path.join(project, ".npmrc");
    const upstream = "@team:registry=" + registry;
    const self = "@team:registry=http://127.0.0.1:4873/";
    const base = read({ [file]: upstream + "\n" + self });
    for (const declarations of [
      "@team:registry=https://registry.npmjs.org/\n" + self,
      upstream + "\n" + self.replace("@team", "@Team"),
      self + "\n" + upstream
    ]) {
      expect(codes(await comparePolicy(project, project, config, base, read({ [file]: declarations }))))
        .toEqual(["REGISTRY_CHANGED"]);
    }
    const first = read({ [file]: "registry=https://user:secret@host.invalid/\n" + self });
    const second = read({ [file]: self + "\nregistry=https://user:other@host.invalid/" });
    expect(await comparePolicy(project, project, config, first, second)).toEqual([]);
  });

  it("reviews added, changed or removed pnpm overrides without revealing selectors or specs", async () => {
    const file = path.join(project, "pnpm-workspace.yaml");
    const remote = read({ [file]: "overrides:\n  'secret-parent>tool': " + registry + "tool.tgz?token=SECRET" });
    const version = read({ [file]: "overrides:\n  'secret-parent>tool': '1.2.3'" });
    for (const [before, after] of [[read({}), remote], [remote, version], [version, read({})]]) {
      const changes = await comparePolicy(project, server, config, before, after);
      expect(changes).toMatchObject([{ code: "OVERRIDES", subject: "project/pnpm-workspace.yaml" }]);
      expect(JSON.stringify(changes)).not.toMatch(/secret|private|https/i);
    }
  });

  it.each([registry + "file.tgz", "github:private/secret", "file:../secret", "npm:@private/tool@2", "corp:1.2.3"])(
    "reviews changes to catalog sources even without a changed lockfile %#", async source => {
      const workspace = path.join(server, "pnpm-workspace.yaml");
      const ordinary = read({ [workspace]: "catalog:\n  tool: ^1.0.0" });
      const direct = read({ [workspace]: "catalog:\n  tool: " + JSON.stringify(source) });
      const named = read({ [workspace]: "catalogs:\n  private:\n    tool: " + JSON.stringify(source) });
      for (const [before, after] of [[ordinary, direct], [direct, named], [named, ordinary]]) {
        const changes = await comparePolicy(project, server, config, before, after);
        expect(changes).toMatchObject([{ code: "DIRECT_SPEC", subject: "server/pnpm-workspace.yaml" }]);
        expect(JSON.stringify(changes)).not.toMatch(/secret|private|https|corp:/);
      }
    });

  it("distinguishes changing a named registry from changing its catalog reference", async () => {
    const file = path.join(project, "pnpm-workspace.yaml");
    const workspace = (url: string, spec: string) => read({
      [file]: "namedRegistries:\n  corp: " + url + "\ncatalogs:\n  libs:\n    tool: " + spec
    });
    const previous = workspace(registry, "corp:1.0.0");
    const redirected = workspace("https://other.example.org/", "corp:1.0.0");
    expect(codes(await comparePolicy(project, server, config, previous, redirected))).toEqual(["REGISTRY_CHANGED"]);
    expect(codes(await comparePolicy(project, server, config, previous, workspace(registry, "other:1.0.0"))))
      .toEqual(["DIRECT_SPEC"]);
  });

  it("ignores normal catalog range, version and tag updates plus reordered overrides", async () => {
    const file = path.join(project, "pnpm-workspace.yaml");
    const before = read({ [file]: 'overrides: { a: "1", b: "-" }\ncatalog: { a: "1.0.0", b: latest }' });
    const after = read({ [file]: 'overrides: { b: "-", a: "1" }\ncatalogs: { apps: { a: "^2.0.0", b: next } }' });
    expect(await comparePolicy(project, server, config, before, after)).toEqual([]);
  });

  it("does not expand variables or inspect the same project and server twice", async () => {
    const file = path.join(project, ".npmrc");
    const after = vi.fn(read({ [file]: "registry=${PRIVATE_REGISTRY}" }));
    const changes = await comparePolicy(project, project, config, read({}), after);
    expect(codes(changes)).toEqual(["REGISTRY_CHANGED"]);
    expect(after.mock.calls.filter(([candidate]) => candidate === file)).toHaveLength(1);
  });

  it.each([
    [config, "{secret"], [config, '{"mode":"secret"}'], [config, '{"port":0}'], [config, '{"unknown":"secret"}'],
    [config, '{"githubReleases":{"tool":{"repository":"secret"}}}'], [config, '{"security":{"releaseAge":null}}'],
    [allowlist, lists({ tool: { generated: [pin("secret")] } })], [allowlist, '{"secret":1}'],
    [allowlist, lists({ "secret:user": { generated: [] } })],
    [path.join(project, ".npmrc"), "registry=secret"], [path.join(project, ".npmrc"), "registry"],
    [path.join(project, ".npmrc"), "registry="],
    [path.join(project, "pnpm-workspace.yaml"), "registry: false"],
    ...["overrides: false", "overrides: {a: { b: secret }}", "catalog: {a: []}", "catalogs: {libs: secret}",
      "catalog: { 'secret:user': '1.0.0' }"].map(text => [path.join(project, "pnpm-workspace.yaml"), text]),
    ...["prefix: 1", "scopes: secret", "scopes: [false]"].map(value =>
      [path.join(project, "pnpm-workspace.yaml"), "registries:\n  " + registry + ":\n    " + value]),
    [path.join(project, "pnpm-workspace.yaml"), "registries: [secret"],
    [path.join(project, "pnpm-workspace.yaml"), "registries: secret"]
  ])("rejects malformed input on either side without exposing file contents %#", async (file, data) => {
    const invalid = read({ [file]: data });
    for (const [before, after] of [[invalid, read({})], [read({}), invalid]]) {
      await expect(comparePolicy(project, server, config, before, after)).rejects.toThrow(/^Could not compare registry or policy settings\.$/);
    }
  });
});
