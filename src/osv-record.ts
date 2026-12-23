import { validTimestamp } from "./timestamp";
import semver from "semver";

import { isRegistryPackageName } from "./package-name";

export type OsvRule = { name: string; versions: string[]; ranges: string[] };

function check(value: unknown): asserts value {
  if (!value) throw new Error("Invalid OSV malware record or cached rule.");
}

function object(value: unknown): asserts value is Record<string, unknown> {
  check(value && typeof value === "object" && !Array.isArray(value));
}

function isVersion(value: unknown): value is string {
  // OSV SEMVER has no "v" prefix. semver.valid strips build metadata.
  return typeof value === "string" && value.trim() === value && semver.valid(value) === value.split("+", 1)[0];
}

function versions(value: unknown): asserts value is string[] {
  check(Array.isArray(value));
  for (const version of value) check(isVersion(version));
}

function intervals(range: unknown): string[] {
  object(range);
  check(range.type === "SEMVER" && Array.isArray(range.events));
  const timeline: { kind: "introduced" | "fixed" | "last_affected"; version: string }[] = [];
  let endKind: "fixed" | "last_affected" | undefined;
  let limit: string | undefined;
  for (const event of range.events) {
    object(event);
    const keys = Object.keys(event);
    check(keys.length === 1);
    const kind = keys[0];
    const value = event[kind];
    if (kind === "limit") {
      // OSV BeforeLimits accepts a version below ANY limit, so use the greatest.
      check(value === "*" || isVersion(value));
      if (!limit || value === "*" || (limit !== "*" && semver.gt(value, limit))) limit = value;
      continue;
    }
    check(kind === "introduced" || kind === "fixed" || kind === "last_affected");
    check((kind === "introduced" && value === "0") || isVersion(value));
    if (kind !== "introduced") {
      check(!endKind || kind === endKind);
      endKind = kind;
    }
    // "0" precedes every version, including 0.0.0 prereleases.
    timeline.push({ kind, version: value === "0" ? "0.0.0-0" : value });
  }

  // Events can arrive out of order, with overlapping introductions and duplicate fixes.
  timeline.sort((a, b) => semver.compare(a.version, b.version));
  check(timeline[0]?.kind === "introduced");
  const result: string[] = [];
  let start: string | undefined;
  function close(end?: string, inclusive = false): void {
    if (!start) return;
    check(!end || inclusive || semver.lt(start, end));
    const lower = start === "0.0.0-0" ? "" : ">=" + start;
    const upper = end ? (inclusive ? "<=" : "<") + end : "";
    result.push([lower, upper].filter(Boolean).join(" ") || "*");
    start = undefined;
  }

  for (const { kind, version } of timeline) {
    if (limit && limit !== "*" && semver.gte(version, limit)) break;
    if (kind === "introduced") start ??= version;
    else close(version, kind === "last_affected");
  }
  // A limit is always exclusive, even in a last_affected range.
  close(limit === "*" ? undefined : limit);
  check(result.length);
  return result;
}

export function parseOsvRecord(id: string, data: unknown): OsvRule[] {
  object(data);
  check(/^MAL-\d{4}-\d+$/.test(id) && data.id === id);
  if (data.withdrawn !== undefined) {
    check(validTimestamp(data.withdrawn));
    return [];
  }

  check(Array.isArray(data.affected));
  const rules: OsvRule[] = [];
  for (const entry of data.affected) {
    object(entry);
    const pkg = entry.package;
    object(pkg);
    check(typeof pkg.ecosystem === "string" && pkg.ecosystem && typeof pkg.name === "string" && pkg.name);
    if (pkg.ecosystem !== "npm") continue;
    check(isRegistryPackageName(pkg.name));

    const exact = entry.versions === undefined ? [] : entry.versions;
    versions(exact);
    const ranges = entry.ranges === undefined ? [] : entry.ranges;
    check(Array.isArray(ranges) && (exact.length || ranges.length));
    rules.push({ name: pkg.name.toLowerCase(), versions: exact, ranges: ranges.flatMap(intervals) });
  }
  return rules;
}

// The cache may only contain intervals the compiler emits, not arbitrary npm ranges.
function checkInterval(value: unknown): void {
  if (value === "*") return;
  check(typeof value === "string");
  const terms = value.split(" ");
  const lower = terms[0].startsWith(">=") ? terms.shift()!.slice(2) : undefined;
  check(lower === undefined || isVersion(lower));
  if (!terms.length) return;
  const upper = /^(<=?)(\S+)$/.exec(terms[0]);
  check(terms.length === 1 && upper && isVersion(upper[2]));
  if (lower) check(semver.cmp(lower, upper[1] === "<=" ? "<=" : "<", upper[2]));
}

export function validateOsvRules(input: unknown): asserts input is OsvRule[] {
  check(Array.isArray(input));
  for (const rule of input) {
    object(rule);
    check(Object.keys(rule).length === 3 && isRegistryPackageName(rule.name) && rule.name === rule.name.toLowerCase());
    versions(rule.versions);
    check(Array.isArray(rule.ranges) && (rule.versions.length || rule.ranges.length));
    for (const range of rule.ranges) checkInterval(range);
  }
}

export function matchesOsvRule(rule: OsvRule, version: string): boolean {
  return rule.versions.includes(version)
    || rule.ranges.some(range => semver.satisfies(version, range, { includePrerelease: true }));
}
