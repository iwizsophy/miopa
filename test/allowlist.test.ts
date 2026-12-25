import { createHash } from "node:crypto";
import { mkdtemp, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { describe, expect, it } from "vitest";

import {
  buildGeneratedAllowlist,
  collectAllowedVersions,
  evaluatePackageVersion,
  isPinIntegrity,
  loadAllowlist,
  parseAllowlist,
  pinnedIntegrity
} from "../src/allowlist";

describe("allowlist", () => {
  it("does not discard a local pin hidden by an escaped duplicate key", async () => {
    const duplicate = String.raw`{"packages":{"lib":{"generated":[{"kind":"pin","value":"1.0.0","integrity":"bad"}],"gener\u0061ted":[]}}}`;
    await expect(parseAllowlist(duplicate)).rejects.toThrow("Duplicate JSON key");
  });

  it("denies every version without a policy and requires an explicit own entry for names such as constructor", () => {
    const versions = ["1.0.0", "2.0.0"];
    expect(collectAllowedVersions(undefined, "constructor", versions)).toEqual({ allowedVersions: [], hasPass: false });
    expect(evaluatePackageVersion({ packages: {} }, "constructor", "1.0.0").allowed).toBe(false);
    const policy = buildGeneratedAllowlist(new Map([["constructor", new Set(["1.0.0"])]]));
    expect(collectAllowedVersions(policy, "constructor", versions)).toEqual({ allowedVersions: ["1.0.0"], hasPass: false });
  });

  it("loads rules and evaluates pin, range, pass, and prerelease handling", async () => {
    const tempDir = await mkdtemp(path.join(os.tmpdir(), "miopa-allowlist-"));
    const allowlistPath = path.join(tempDir, "miopa.allowlist.json");
    await writeFile(
      allowlistPath,
      JSON.stringify(
        {
          $schema: "./miopa.allowlist.schema.json",
          packages: {
            axios: {
              manual: [{ kind: "range", value: "^1.0.0" }],
              generated: [{ kind: "pin", value: "1.0.1" }]
            },
            react: {
              manual: [{ kind: "range", value: "^1.0.0" }],
              generated: []
            },
            typescript: {
              manual: [{ kind: "pass" }],
              generated: []
            }
          }
        },
        null,
        2
      ),
      "utf8"
    );

    const allowlist = await loadAllowlist(allowlistPath);

    expect(evaluatePackageVersion(allowlist, "axios", "1.2.3")).toMatchObject({
      allowed: true,
      matchedRule: "range:^1.0.0"
    });
    expect(evaluatePackageVersion(allowlist, "axios", "1.0.1").allowed).toBe(true);
    expect(evaluatePackageVersion(allowlist, "axios", "2.0.0").allowed).toBe(false);
    expect(evaluatePackageVersion(allowlist, "react", "1.1.0-beta.1").allowed).toBe(false);
    expect(evaluatePackageVersion(allowlist, "typescript", "99.0.0")).toMatchObject({
      allowed: true,
      matchedRule: "pass"
    });
  });

  it("builds a stable generated allowlist while preserving manual and unknown fields", () => {
    const nextAllowlist = buildGeneratedAllowlist(
      new Map([
        ["zeta", new Set(["2.0.1", "2.0.0"])],
        ["alpha", new Set(["1.0.0"])]
      ]),
      {
        $schema: "./miopa.allowlist.schema.json",
        note: "keep-root-field",
        packages: {
          zeta: {
            manual: [{ kind: "range", value: "^2.0.0" }],
            generated: [{ kind: "pin", value: "1.0.0" }],
            owner: "team-z"
          },
          beta: {
            generated: []
          }
        }
      }
    );

    expect(Object.keys(nextAllowlist.packages)).toEqual(["alpha", "beta", "zeta"]);
    expect(nextAllowlist.note).toBe("keep-root-field");
    expect(nextAllowlist.packages.zeta.manual).toEqual([{ kind: "range", value: "^2.0.0" }]);
    expect(nextAllowlist.packages.zeta.owner).toBe("team-z");
    expect(nextAllowlist.packages.zeta.generated).toEqual([
      { kind: "pin", value: "2.0.0" },
      { kind: "pin", value: "2.0.1" }
    ]);
    expect(nextAllowlist.packages.beta.generated).toEqual([]);
  });

  describe("exact archive approvals", () => {
    const value = "1.2.3+build.1";
    const hash = (algorithm: string, text = "archive") =>
      algorithm + "-" + createHash(algorithm).update(text).digest("base64");
    const digest = hash("sha512");
    const pin = { kind: "pin" as const, value };
    const parse = (manual: unknown[], generated: unknown[], name = "pkg") =>
      parseAllowlist(JSON.stringify({ packages: { [name]: { manual, generated } } }));

    it.each(["sha256", "sha384", "sha512"])("allows a single canonical %s digest on either kind of pin", async algorithm => {
      const integrity = hash(algorithm);
      const approval = { ...pin, integrity, custom: true };
      expect(isPinIntegrity(integrity)).toBe(true);
      for (const list of [await parse([approval], []), await parse([], [approval]), await parse([approval], [approval])]) {
        expect(pinnedIntegrity(list, "PKG", value)).toBe(integrity);
        expect(pinnedIntegrity(list, "pkg", "1.2.3")).toBeUndefined();
        expect(pinnedIntegrity(list, "pkg", "1.2.3+build.2")).toBeUndefined();
        expect(pinnedIntegrity(list, "constructor", value)).toBeUndefined();
      }
      expect(pinnedIntegrity(undefined, "pkg", value)).toBeUndefined();
      expect(pinnedIntegrity(await parse([], [pin]), "pkg", value)).toBeUndefined();
    });

    it("does not let unpinned rules shadow an exact approval", async () => {
      const manual = [{ kind: "pass" }, { kind: "range", value: "^1" }, pin];
      const list = await parse(manual, [pin, { ...pin, integrity: digest }]);
      expect(pinnedIntegrity(list, "pkg", value)).toBe(digest);
      expect(evaluatePackageVersion(list, "pkg", value)).toMatchObject({ allowed: true, matchedRule: "pin:" + value });
      expect(evaluatePackageVersion(list, "pkg", "2.0.0")).toMatchObject({ matchedRule: "pass" });
      expect(pinnedIntegrity(list, "pkg", "2.0.0")).toBeUndefined();
    });

    it("rejects conflicting pins in and across sections, including different algorithms", async () => {
      const first = { ...pin, integrity: digest };
      for (const integrity of [hash("sha512", "other"), hash("sha256")]) {
        const second = { ...pin, integrity };
        await expect(parse([first], [second])).rejects.toThrow(/Conflicting integrity/);
        await expect(parse([first, second], [])).rejects.toThrow(/Conflicting integrity/);
        await expect(parse([], [first, second])).rejects.toThrow(/Conflicting integrity/);
      }
      await expect(parse([first], [], "Pkg")).rejects.toThrow(/canonical/);
      await expect(parse([], [{ ...first, value: "v1.2.3" }])).rejects.toThrow(/canonical/);
    });

    it("rejects weak, malformed, padded incorrectly or multiple digests, even on pass and range rules", async () => {
      for (const integrity of [null, 123, false, [], {}, "sha512-", hash("sha1"), digest + " ", digest + "?private",
        digest + " " + digest, digest.slice(0, -1), "sha512-" + "A".repeat(85) + "B==",
        "sha256-" + "A".repeat(42) + "B=", "sha512-" + "A".repeat(64)]) {
        expect(isPinIntegrity(integrity)).toBe(false);
        await expect(parse([{ ...pin, integrity }], [])).rejects.toThrow();
        await expect(parse([], [{ ...pin, integrity }])).rejects.toThrow();
      }
      await expect(parse([{ kind: "range", value: "1.x", integrity: digest }], [])).rejects.toThrow();
      await expect(parse([{ kind: "pass", integrity: digest }], [])).rejects.toThrow();
      expect(() => buildGeneratedAllowlist(new Map(), { packages: {
        pkg: { manual: [{ kind: "pass", integrity: digest }], generated: [] }
      } })).toThrow(/integrity/);
    });

    it("loads the published example with an actual archive digest", async () => {
      const example = await loadAllowlist(path.resolve("miopa.allowlist.example.json"));
      const pin = example.packages["@types/node"].generated[0];
      expect(isPinIntegrity(pin.integrity)).toBe(true);
      expect(pinnedIntegrity(example, "@types/node", pin.value)).toBe(pin.integrity);
    });
  });
});
