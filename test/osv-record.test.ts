import { describe, expect, it } from "vitest";

import { matchesOsvRule, parseOsvRecord, validateOsvRules } from "../src/osv-record";

const id = "MAL-2026-1234";
const pkg = { ecosystem: "npm", name: "@Org/Foo" };
const exact = { name: "@org/foo", versions: ["1.0.0"], ranges: [] };

function parse(...affected: unknown[]) {
  const rules = parseOsvRecord(id, { id, affected });
  validateOsvRules(JSON.parse(JSON.stringify(rules)));
  return rules;
}

function range(...events: unknown[]) {
  const [rule] = parse({ package: pkg, ranges: [{ type: "SEMVER", events }] });
  return (version: string) => matchesOsvRule(rule, version);
}

describe("OSV npm malware records", () => {
  it("indexes names case-insensitively and keeps exact versions literal", () => {
    const rules = parse(
      { package: pkg, versions: ["1.0.0"] },
      { package: { ecosystem: "PyPI", name: "foo" }, versions: ["1.0"] },
      { package: { ecosystem: "npm", name: "constructor" }, versions: ["2.1.0-rc.1", "3.0.0+test"] }
    );
    expect(rules).toEqual([exact, { name: "constructor", versions: ["2.1.0-rc.1", "3.0.0+test"], ranges: [] }]);
    expect(["2.1.0-rc.1", "2.1.0", "3.0.0", "3.0.0+test"].filter(v => matchesOsvRule(rules[1], v)))
      .toEqual(["2.1.0-rc.1", "3.0.0+test"]);
  });

  it("honors a withdrawal, including one without affected entries, and ignores other ecosystems", () => {
    const withdrawn = "2026-01-02T03:04:05.123Z";
    expect(parseOsvRecord(id, { id, withdrawn })).toEqual([]);
    expect(parseOsvRecord(id, { id, withdrawn, affected: [{ package: pkg, versions: ["1.0.0"] }] })).toEqual([]);
    expect(parse({ package: { ecosystem: "Go", name: "example.com/library" } })).toEqual([]);
  });

  it("takes the union of exact versions and independent ranges, including prereleases", () => {
    const [rule] = parse({
      package: pkg, versions: ["2.0.0"], ranges: [
        { type: "SEMVER", events: [{ introduced: "0" }, { fixed: "1.0.0" }] },
        { type: "SEMVER", events: [{ introduced: "3.0.0-rc.1" }] }
      ]
    });
    const versions = ["0.0.0-0", "1.0.0-alpha", "1.0.0", "2.0.0", "3.0.0-beta", "3.0.0-rc.1", "4.0.0-alpha"];
    expect(versions.filter(v => matchesOsvRule(rule, v)))
      .toEqual(["0.0.0-0", "1.0.0-alpha", "2.0.0", "3.0.0-rc.1", "4.0.0-alpha"]);
  });

  it("keeps a package-wide introduction even with an enumerated version", () => {
    const [rule] = parse({
      package: pkg, versions: ["1.0.0"], ranges: [{ type: "SEMVER", events: [{ introduced: "0" }] }]
    });
    expect(rule.ranges).toEqual(["*"]);
    expect(matchesOsvRule(rule, "0.0.0-alpha")).toBe(true);
    expect(matchesOsvRule(rule, "20.0.0")).toBe(true);
  });

  it("sorts disjoint intervals and respects inclusive single-version boundaries", () => {
    const matches = range(
      { introduced: "3.0.0" }, { last_affected: "3.0.0" },
      { introduced: "1.0.0" }, { last_affected: "1.2.3" }
    );
    expect(["1.0.0-rc.1", "1.0.0", "1.2.3", "1.2.4", "3.0.0", "3.0.1"].filter(matches))
      .toEqual(["1.0.0", "1.2.3", "3.0.0"]);
  });

  it("handles repeated fixes and introductions in real-world MAL event timelines", () => {
    const matches = range(
      { introduced: "1.161.12" }, { fixed: "1.161.13" },
      { introduced: "1.161.9" }, { fixed: "1.161.13" }
    );
    expect(["1.161.8", "1.161.9", "1.161.11", "1.161.12", "1.161.13"].filter(matches))
      .toEqual(["1.161.9", "1.161.11", "1.161.12"]);
  });

  it("uses the greatest exclusive limit across the entire timeline, including an unlimited marker", () => {
    const matches = range(
      { introduced: "0" }, { last_affected: "1.0.0" },
      { limit: "2.0.0" }, { limit: "4.0.0" }, { limit: "3.0.0" },
      { introduced: "3.0.0" }, { last_affected: "4.0.0" }
    );
    expect(["1.0.0", "1.0.1", "3.0.0", "4.0.0-rc", "4.0.0"].filter(matches))
      .toEqual(["1.0.0", "3.0.0", "4.0.0-rc"]);
    expect(range({ introduced: "0" }, { limit: "*" }, { limit: "1.0.0" })("9.0.0")).toBe(true);
    expect(range({ introduced: "0" }, { limit: "2.0.0" })("2.0.0")).toBe(false);
  });

  it("rejects malformed records rather than silently dropping active rules", () => {
    for (const record of [
      null, "", [], { id: "MAL-2026-5678", affected: [] }, { id }, { id, affected: {} },
      { id, withdrawn: "2026-02-30T00:00:00Z" }, { id, withdrawn: "2026-01-01T24:00:00Z" },
      { id, withdrawn: true }, { id, withdrawn: "never" }, { id, withdrawn: "2026-13-01T00:00:00Z" }
    ]) expect(() => parseOsvRecord(id, record)).toThrow(/OSV/);
    expect(() => parseOsvRecord("GHSA-test", { id: "GHSA-test", affected: [] })).toThrow(/OSV/);
    for (const entry of [
      null, {}, { package: {} }, { package: { ...pkg, name: "../foo" }, versions: ["1.0.0"] },
      { package: pkg }, { package: pkg, versions: [], ranges: [] }, { package: pkg, versions: null },
      { package: pkg, versions: ["^1.0.0"] }, { package: pkg, versions: ["1.2.3", 4] },
      { package: pkg, ranges: {} }, { package: pkg, ranges: [{ type: "GIT", events: [{ introduced: "0" }] }] }
    ]) expect(() => parse(entry)).toThrow(/OSV/);
    for (const event of [
      {}, { introduced: "1.0.0", fixed: "2.0.0" }, { bogus: "1.0.0" }, { limit: "" },
      { fixed: "0" }, { introduced: "v1.0.0" }, { introduced: "1.x" }, { introduced: null }
    ]) expect(() => range({ introduced: "0" }, event)).toThrow(/OSV/);
    expect(() => range()).toThrow(/OSV/);
    expect(() => range({ fixed: "1.0.0" })).toThrow(/OSV/);
    expect(() => range({ introduced: "1.0.0" }, { fixed: "1.0.0" })).toThrow(/OSV/);
    expect(() => range({ introduced: "0" }, { fixed: "1.0.0" }, { last_affected: "2.0.0" })).toThrow(/OSV/);
  });

  it("checks the cache grammar, including both bounds and empty results", () => {
    expect(() => validateOsvRules([])).not.toThrow();
    for (const cache of [
      null, {}, [null], [{ ...exact, extra: true }], [{ ...exact, name: "@Org/foo" }],
      [{ ...exact, versions: [] }], [{ ...exact, versions: ["1"] }], [{ ...exact, ranges: null }]
    ]) expect(() => validateOsvRules(cache)).toThrow(/OSV/);
    for (const invalid of [
      1, "", "latest", "^1.0.0", ">=1", ">=1.0.0 || *", ">=1.2.3 <=1.0.0", ">=1.0.0 <1.0.0",
      "< 1.2.3", ">=1.0.0 <=v2.0.0", ">=1.0.0  <2.0.0"
    ]) expect(() => validateOsvRules([{ ...exact, ranges: [invalid] }])).toThrow(/OSV/);
  });
});
