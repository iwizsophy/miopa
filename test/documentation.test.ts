import { globSync, readFileSync } from "node:fs";
import { posix } from "node:path";
import { describe, expect, it } from "vitest";

import { parseAllowlist } from "../src/allowlist";
import { prepareUsage } from "../src/cache-prepare";
import { checkUsage } from "../src/check";
import { parseConfigFile } from "../src/config";
import { releasePolicies } from "../src/github-release-policy";
import { loadPackageSources } from "../src/package-sources";
import { parsePolicy } from "../src/policy-document";
import { parseProjects } from "../src/policy-projects";
import { runUsage } from "../src/run-install";

const read = (file: string) => readFileSync(file, "utf8").replaceAll("\r\n", "\n");
const pkg = JSON.parse(read("package.json"));
const paths = (patterns: string[]) => globSync(patterns).map(file => file.replaceAll("\\", "/"));
const guides = paths(["docs/*.md"]);
const published = new Set(["LICENSE", "package.json", ...paths(pkg.files)]);
const files = new Set([...published, ...paths(["*.md", ".github/workflows/*.yml"])]);

// Our guides use ATX headings and inline Markdown links. Ignore examples in fences.
const fences = /^[ \t]*```([^\n]*)\n([\s\S]*?)^[ \t]*```[ \t]*$/gm;
const examples = (file: string) => [...read(file).matchAll(fences)];
const links = /\[([^\]\n]*)\]\(([^)\s]+)\)/g;
const pages = new Map([...files].filter(file => file.endsWith(".md")).map(file => {
  const prose = read(file).replace(fences, "");
  const anchors = new Set([...prose.matchAll(/^#+ (.+)$/gm)].map(([, title]) =>
    title.replace(links, "$1").toLowerCase().replace(/[^\p{L}\p{M}\p{N}_ -]/gu, "").replaceAll(" ", "-")));
  const targets = [...prose.matchAll(links)].map(match => match[2]);
  const internal = targets.filter(href => !href.startsWith("https://")).map(href => {
    const [path, fragment] = decodeURIComponent(href).split("#");
    const target = path ? posix.join(posix.dirname(file), path) : file;
    return { href, target, fragment };
  });
  return [file, { anchors, targets, internal }] as const;
}));

describe("documentation", () => {
  it.each(["docs/cli.md", "docs/cli.ja.md"])("keeps the offline options in %s aligned with CLI help", file => {
    const lines = read(file).split("\n");
    for (const usage of [checkUsage, prepareUsage, runUsage]) expect(lines).toContain(usage);
  });

  it("links each README to its guides, their translations and the other README", () => {
    expect(guides.length).toBeGreaterThan(0);
    for (const suffix of [".md", ".ja.md"]) {
      const other = suffix === ".md" ? ".ja.md" : ".md";
      const readme = pages.get("README" + suffix)!.targets;
      expect(readme).toContain("./README" + other);
      for (const guide of guides.filter(file => file.endsWith(".ja.md") === (suffix === ".ja.md"))) {
        expect(readme).toContain("./" + guide);
        const targets = pages.get(guide)!.targets;
        expect(targets).toContain("../README" + suffix);
        expect(targets).toContain("./" + posix.basename(guide, suffix) + other);
      }
    }
  });

  it("resolves paths and headings from the checkout and the npm archive", () => {
    const missing: string[] = [];
    for (const [file, page] of pages) {
      const available = published.has(file) ? published : files;
      for (const { href, target, fragment } of page.internal) {
        if (!available.has(target) || (fragment && !pages.get(target)?.anchors.has(fragment))) {
          missing.push(file + " -> " + href);
        }
      }
    }
    expect(missing).toEqual([]);
  });

  it("makes every packaged Markdown page reachable from the npm README", () => {
    const reachable = new Set(["README.md"]);
    for (const file of reachable) {
      for (const { target } of pages.get(file)!.internal) {
        if (pages.has(target)) reachable.add(target);
      }
    }
    expect([...published].filter(file => file.endsWith(".md") && !reachable.has(file))).toEqual([]);
  });

  it("keeps both quick starts in sync", () => {
    const commands = (file: string) => examples(file).filter(([, lang]) => lang === "sh" || lang === "bash")
      .map(([, , body]) => body.trim());
    expect(commands("README.md")).toContainEqual(expect.stringContaining("miopa run -- npm ci"));
    expect(commands("README.ja.md")).toEqual(commands("README.md"));
  });

  // Select the document type without normalizing away duplicate keys or other input errors.
  const samples = guides.flatMap(file => examples(file).filter(([, lang]) => lang === "json")
    .map(([, , body], index) => ({ file, example: index + 1, body })));
  it.each(samples)("accepts JSON example $example in $file with Miopa's parsers", async ({ file, body }) => {
    const value = JSON.parse(body);
    if ("schemaVersion" in value) {
      await parsePolicy(body);
    } else if ("projects" in value) {
      parseProjects(body);
    } else if ("packages" in value) {
      await parseAllowlist(body);
    } else {
      const config = parseConfigFile(body, file);
      loadPackageSources(config.packageSources, []);
      releasePolicies(config.githubReleases);
    }
  });
});
