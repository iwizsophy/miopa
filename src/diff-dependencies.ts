import { isDeepStrictEqual } from "node:util";
import npa from "npm-package-arg";
import semver from "semver";
import { parseObject, requireObject } from "./doctor-client";
import type { LockedPackage } from "./inspection-lock";
import { isRegistryPackageName } from "./package-name";
import { localTarballMarker } from "./local-packages";
import { registryTarballMarker } from "./package-sources";

export type Review = { code: string; subject: string; reason: string };
type Change = "ADDED" | "REMOVED" | "UPDATED";
type VersionInfo = Pick<LockedPackage, "version" | "direct" | "kind" | "hasInstallScript" | "pnpmBoot">;
type PackageChange = { change: Change; name: string; alias?: string; before: VersionInfo[]; after: VersionInfo[] };

function index(rows: LockedPackage[], keyOf = (row: LockedPackage) => row.name + "\n" + (row.alias ?? "")) {
  const groups = new Map<string, LockedPackage[]>();
  for (const row of rows) {
    const key = keyOf(row);
    const group = groups.get(key) ?? [];
    group.push(row);
    groups.set(key, group);
  }
  return groups;
}

// Compare locations privately. Never include raw URLs, hashes, file paths or specs in reports.
// The filename of a normal archive varies on every upgrade, even for an unchanged source.
function source(row: LockedPackage, exact: boolean) {
  let archive = row.resolved;
  if (archive && row.kind === "registry") {
    const url = new URL(archive, "https://relative.invalid/");
    let path = url.pathname;
    const marker = path.indexOf("/-/");
    if (!exact && marker >= 0) {
      const suffix = path.slice(marker);
      const standard = "/-/" + row.name.slice(row.name.lastIndexOf("/") + 1) + "-" + row.version + ".tgz";
      if (suffix === standard) path = path.slice(0, marker) + "/-/";
      for (const prefix of [localTarballMarker, registryTarballMarker]) {
        if (suffix.startsWith(prefix)) path = path.slice(0, marker) + prefix;
      }
    }
    archive = url.origin + path + (exact ? url.search : "");
  }
  const protocol = row.routeSpec?.split(":", 1)[0];
  return JSON.stringify([row.kind, row.clientName ?? row.name, row.registry, protocol === "catalog" ? row.routeSpec : protocol, archive]);
}

function versions(rows: LockedPackage[]): VersionInfo[] {
  const result = new Map<string, VersionInfo>();
  for (const { version, kind, direct, hasInstallScript, pnpmBoot } of rows) {
    // Adding a tool that was already an application dependency is still a change.
    const key = kind + "\n" + version + (pnpmBoot ? "\nboot" : "");
    const entry = result.get(key) ?? { version, kind, direct, hasInstallScript, ...(pnpmBoot && { pnpmBoot }) };
    entry.direct ||= direct;
    entry.hasInstallScript ||= hasInstallScript;
    result.set(key, entry);
  }
  return [...result.values()].sort((a, b) =>
    semver.compareBuild(a.version ?? "0.0.0", b.version ?? "0.0.0") || a.kind.localeCompare(b.kind));
}

function integrity(row: LockedPackage) {
  const claim = row.integrity;
  if (!claim) return;
  const value = typeof claim === "string" ? claim : claim.tar;
  return (typeof claim === "string" ? "resource:" : "tar:") + value.trim().split(/\s+/).sort().join(" ");
}

// Adding a boot use of an existing project package may introduce a second
// hash target. Only compare sets for the same target across inventories.
// At a retained installation path a change of target still needs review.
function hashesChanged(before: LockedPackage[], after: LockedPackage[]) {
  if (!before.length) return false;
  for (const tar of [false, true]) {
    const sameTarget = (row: LockedPackage) => (typeof row.integrity === "object") === tar;
    const old = before.filter(sameTarget);
    const current = after.filter(sameTarget);
    if (old.length && current.length && !isDeepStrictEqual(new Set(old.map(integrity)), new Set(current.map(integrity)))) return true;
  }
  return false;
}

function bindingKey(row: LockedPackage) {
  return (row.pnpmBoot ? "boot:" : "") + (row.alias ?? row.name);
}

function bindingTargets(rows: LockedPackage[]) {
  const targets = new Map<string, Set<string>>();
  for (const row of rows) {
    const key = bindingKey(row);
    const names = targets.get(key) ?? new Set<string>();
    names.add(row.name);
    targets.set(key, names);
  }
  return targets;
}

export function comparePackages(previous: LockedPackage[], current: LockedPackage[], reviews: Review[]) {
  const before = index(previous);
  const after = index(current);
  const oldTargets = bindingTargets(previous);
  const installed = index(previous, row => row.location);
  const changes: PackageChange[] = [];
  for (const key of [...new Set([...before.keys(), ...after.keys()])].sort()) {
    const oldRows = before.get(key) ?? [];
    const newRows = after.get(key) ?? [];
    const { name, alias } = newRows[0] ?? oldRows[0];
    const subject = alias ? alias + " -> " + name : name;
    const start = reviews.length;
    const redirected = newRows.some(row => {
      const targets = oldTargets.get(bindingKey(row));
      return (targets && !targets.has(name)) || installed.get(row.location)?.some(prev => prev.name !== name);
    });
    if (redirected) {
      reviews.push({ code: "ALIAS_TARGET", subject, reason: "The installed name now resolves to another package." });
    }
    // A source or alias already in use by the project can still be new to a
    // boot dependency, and vice versa. Compare like inventories on upgrades.
    const oldSources = new Set(oldRows.map(row => bindingKey(row) + "\n" + source(row, false)));
    const byLocation = index(oldRows, row => row.location);
    const byVersion = index(oldRows, row => row.version ?? "");
    const newVersions = index(newRows, row => row.version ?? "");
    const replaced = oldRows.filter(row =>
      !newVersions.get(row.version ?? "")?.some(current => current.pnpmBoot === row.pnpmBoot));
    let reassigned = false;
    let newSource = false;
    let newScript = false;
    for (const version of [...newVersions.keys()].sort()) {
      const oldGroup = byVersion.get(version) ?? [];
      const newGroup = newVersions.get(version)!;
      // Match the same installation path first. A swap between two nested
      // copies can preserve the overall sets of versions, sources and SRI.
      let changedHash = hashesChanged(oldGroup, newGroup);
      for (const row of newGroup) {
        const existing = byLocation.get(row.location);
        const samePath = existing?.filter(prev => prev.version === row.version);
        const comparable = samePath?.length ? samePath : oldGroup;
        if (existing && !samePath?.length) {
          reassigned = true;
          newSource ||= !existing.some(prev => source(prev, false) === source(row, false));
        }
        if (comparable.length) {
          const exact = source(row, true);
          newSource ||= !comparable.some(prev => source(prev, true) === exact);
          if (samePath?.length) changedHash ||= !samePath.some(prev => integrity(prev) === integrity(row));
        }
        // The other document can already have the version we upgraded to.
        // Its hash still matters, but it does not establish a prior use here.
        const sameUse = oldGroup.some(prev => prev.pnpmBoot === row.pnpmBoot);
        if (!existing && !sameUse) {
          newSource ||= oldTargets.get(bindingKey(row))?.has(name)
            ? !oldSources.has(bindingKey(row) + "\n" + source(row, false)) : row.kind === "external";
        }
        // npm retains the installation path on upgrade. pnpm keys include the
        // version, so use replaced versions when no matching record remains.
        const baseline = existing ?? (sameUse ? oldGroup : replaced);
        newScript ||= row.hasInstallScript &&
          !baseline.some(prev => prev.pnpmBoot === row.pnpmBoot && prev.hasInstallScript);
      }
      if (changedHash) {
        reviews.push({ code: "INTEGRITY", subject: subject + (version ? "@" + version : ""),
          reason: "Integrity changed for the same version." });
      }
    }
    if (newSource) {
      reviews.push({ code: "SOURCE", subject, reason: "New external dependency or changed archive source." });
    }
    if (newScript) {
      reviews.push({ code: "INSTALL_SCRIPT", subject, reason: "New install or build script indicator in the lockfile." });
    }
    const from = versions(oldRows);
    const to = versions(newRows);
    if (!reassigned && reviews.length === start && isDeepStrictEqual(from, to)) continue;
    changes.push({ change: !oldRows.length ? "ADDED" : !newRows.length ? "REMOVED" : "UPDATED",
      name, alias, before: from, after: to });
  }
  return changes;
}

// Compare source identities privately. Changing only an ordinary version, tag
// or alias range should not request a source review.
function declarationSource(name: string, value: string) {
  const spec = value.trim();
  if (/^(?:workspace|catalog):/.test(spec)) return;
  try {
    const parsed = npa.resolve(name, spec);
    if (parsed.type === "alias") return "npm:" + parsed.subSpec.name;
    if (parsed.registry) return;
  } catch {
    // pnpm named registries use prefix:range or prefix:package@range.
    const prefix = /^([\w.+-]+):(.+)$/.exec(spec);
    if (prefix && !/^(?:link|file|git|https?|ssh|npm)$/i.test(prefix[1])) {
      try {
        const target = prefix[2];
        const parsed = target.startsWith("@") || target.indexOf("@", 1) >= 0
          ? npa.resolve(name, "npm:" + target) : npa.resolve(name, target);
        if (parsed.registry) return prefix[1] + ":" + (parsed.type === "alias" ? parsed.subSpec.name : name);
      } catch { /* Keep unfamiliar references distinct for review. */ }
    }
  }
  return "direct:" + spec;
}

function section(value: unknown) {
  return value === undefined ? {} : requireObject(value, "package.json");
}

export function compareManifest(previous: string | undefined, current: string | undefined, reviews: Review[]) {
  const before = previous === undefined ? {} : parseObject(previous, "package.json");
  const after = current === undefined ? {} : parseObject(current, "package.json");
  const changes: { change: Change; group: string; name: string }[] = [];
  for (const group of ["dependencies", "devDependencies", "optionalDependencies", "peerDependencies"]) {
    const a = section(before[group]);
    const b = section(after[group]);
    for (const name of [...new Set([...Object.keys(a), ...Object.keys(b)])].sort()) {
      if (!isRegistryPackageName(name)) throw new Error();
      const oldSpec = Object.hasOwn(a, name) ? a[name] : undefined;
      const spec = Object.hasOwn(b, name) ? b[name] : undefined;
      if ([oldSpec, spec].some(value => value !== undefined && typeof value !== "string")) throw new Error();
      if (oldSpec === spec) continue;
      changes.push({ group, name, change: oldSpec === undefined ? "ADDED" : spec === undefined ? "REMOVED" : "UPDATED" });
      const previousSource = typeof oldSpec === "string" ? declarationSource(name, oldSpec) : undefined;
      if (typeof spec === "string" && declarationSource(name, spec) !== previousSource) {
        reviews.push({ code: "DIRECT_SPEC", subject: name, reason: "Dependency source changed in package.json." });
      }
    }
  }
  const oldScripts = section(before.scripts);
  const scripts = section(after.scripts);
  for (const name of ["preinstall", "install", "postinstall", "prepublish", "preprepare", "prepare", "postprepare"]) {
    if (scripts[name] !== undefined && scripts[name] !== oldScripts[name]) {
      reviews.push({ code: "LIFECYCLE", subject: name, reason: "Root installation script added or modified." });
    }
  }
  if (!isDeepStrictEqual(before.overrides, after.overrides) ||
      !isDeepStrictEqual(section(before.pnpm).overrides, section(after.pnpm).overrides)) {
    reviews.push({ code: "OVERRIDES", subject: "package.json", reason: "Dependency overrides changed." });
  }
  return changes;
}
