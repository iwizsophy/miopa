import { mkdtemp, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { describe, expect, it } from "vitest";

import {
  buildGeneratedAllowlist,
  collectAllowedVersions,
  evaluatePackageVersion,
  loadAllowlist
} from "../src/allowlist";

describe("allowlist", () => {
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
});
