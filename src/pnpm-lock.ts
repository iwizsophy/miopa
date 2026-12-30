import { isAlias, isMap, isScalar, parseAllDocuments, visit } from "yaml";

type Entry = Record<string, unknown>;
export type PnpmDocument = { lock: Entry; part: "single" | "boot" | "project" };
const bootGroups = ["configDependencies", "packageManagerDependencies"];
const projectGroups = ["dependencies", "devDependencies", "optionalDependencies"];

// Only the boot importer uses the special groups. Its transitive dependencies
// still appear under dependencies and optionalDependencies in snapshots.
export function pnpmDependencyGroups(entry: Entry, bootImporter = false) {
  if ((bootImporter ? projectGroups : bootGroups).some(group => Object.hasOwn(entry, group))) {
    throw new Error("Misplaced dependency group in pnpm lockfile.");
  }
  return bootImporter ? bootGroups : projectGroups;
}

// https://pnpm.io/lockfile — the final document describes the project. Keep
// the optional boot inventory separate because both use the same package keys.
export function pnpmDocuments(content: string, file = "pnpm-lock.yaml"): PnpmDocument[] {
  const invalid = () => new Error(`Invalid pnpm lockfile in ${file}.`);
  function mapping(value: unknown): Entry {
    if (!value || typeof value !== "object" || Array.isArray(value)) throw invalid();
    return value as Entry;
  }

  let values: unknown[];
  try {
    // The parser's default uniqueness check scans all earlier keys for every
    // entry. Check each mapping in one pass on the YAML tree, before toJS()
    // can overwrite duplicate keys. Compare decoded scalars, not their spelling.
    const docs = parseAllDocuments(content, { uniqueKeys: false });
    if (docs.length < 1 || docs.length > 2 || docs.some(doc => doc.errors.length || doc.warnings.length)) throw invalid();
    for (const doc of docs) {
      const anchors = new Map<string, unknown>();
      const seen = new WeakMap<object, Set<string>>();
      visit(doc, {
        Value(_, node) {
          if (node.anchor) anchors.set(node.anchor, node);
        },
        Pair(_, pair, path) {
          const mapping = path.at(-1);
          const key = isAlias(pair.key) ? anchors.get(pair.key.source) : pair.key;
          if (!isMap(mapping) || !isScalar(key)) throw invalid();
          if (mapping.items.length < 2) return;
          // toJS maps null to the empty string and stringifies other scalar
          // keys. An alias and a literal can therefore name the same property.
          const property = String(key.value ?? "");
          let keys = seen.get(mapping);
          if (!keys) seen.set(mapping, keys = new Set());
          if (keys.has(property)) throw invalid();
          keys.add(property);
        }
      });
    }
    values = docs.map(doc => doc.toJS());
  } catch {
    // YAML diagnostics can contain credentials from a registry URL.
    throw new Error(`Invalid YAML in ${file}.`);
  }

  const locks = values.map(mapping);
  const versions = locks.map(lock => {
    const version = lock.lockfileVersion;
    if (typeof version !== "string" && typeof version !== "number") throw invalid();
    if (!/^(?:5|6|9)(?:\.\d+)?$/.test(String(version))) throw new Error(`Unsupported pnpm lockfile version in ${file}.`);
    return String(version).replace(/\.0$/, "");
  });
  if (locks.length === 1) return [{ lock: locks[0], part: "single" }];

  const [boot, project] = locks;
  if (!versions[0].startsWith("9") || versions[0] !== versions[1]) throw invalid();
  const importers = mapping(boot.importers);
  const root = mapping(importers["."]);
  if (Object.keys(importers).length !== 1 || Object.keys(mapping(project.importers)).length === 0 ||
      !bootGroups.some(group => root[group] !== undefined && Object.keys(mapping(root[group])).length)) throw invalid();
  for (const lock of locks) {
    if ([...projectGroups, ...bootGroups].some(group => Object.hasOwn(lock, group))) throw invalid();
  }
  return [{ lock: boot, part: "boot" }, { lock: project, part: "project" }];
}
