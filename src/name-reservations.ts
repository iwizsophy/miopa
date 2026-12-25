import type { DatabaseSync } from "node:sqlite";
import { loadPackageSources, matchPackageSource, type PackageSources } from "./package-sources";
import type { Review } from "./diff-dependencies";

type Settings = { packageSources?: Record<string, string>; githubReleases?: object; unreserve?: string[] };

// Only store selectors, including exceptions under a reserved scope. Never
// retain registry URLs or credentials. An exact selector outranks its scope.
export type Reservations = ReadonlyMap<string, boolean>;

function scope(name: string) {
  return name.startsWith("@") ? name.split("/")[0] + "/*" : "";
}

export function reservations(sources: PackageSources, names: Iterable<string>) {
  const state = new Map<string, boolean>();
  for (const [key, value] of sources) {
    if (value === "local") state.set(key, true);
    else if (sources.get(scope(key)) === "local") state.set(key, false);
  }
  for (const name of names) state.set(name.toLowerCase(), true);
  return state;
}

export function declared(doc: Settings) {
  return reservations(loadPackageSources(doc.packageSources, []), Object.keys(doc.githubReleases ?? {}));
}

export function validateUnreserve(doc: Settings) {
  const list = doc.unreserve;
  if (list === undefined) return;
  if (!Array.isArray(list) || !list.length || new Set(list).size !== list.length ||
      !list.every(key => typeof key === "string" && key.toLowerCase() === key)) throw new Error("Invalid unreserve list.");
  const sources = loadPackageSources(doc.packageSources, []);
  const names = declared(doc);
  for (const key of list) {
    loadPackageSources({ [key]: "local" }, []);
    if (names.get(key) || matchPackageSource(sources, key) === "local") {
      throw new Error("Cannot unreserve a name still reserved by the same document.");
    }
  }
}

export function reservationReviews(previous: Reservations, next: Reservations, sources: PackageSources,
  released: string[] = [], prior: string[] = []): Review[] {
  const reviews: Review[] = [];
  const old = new Set(prior);
  const explicit = new Set(released);
  for (const key of new Set([...previous.keys(), ...sources.keys(), ...explicit])) {
    const previousSelector = previous.has(key) ? key : scope(key);
    const wasLocal = previous.get(previousSelector);
    const isLocal = next.get(key) ?? next.get(scope(key));
    if (explicit.has(key) && !old.has(key)) {
      reviews.push({ code: "NAME_UNRESERVED", subject: key, reason: "Explicit release of a name reservation. Review registry routing." });
    } else if (wasLocal && !isLocal && !explicit.has(key) && !explicit.has(previousSelector)) {
      reviews.push({ code: "NAME_RESERVATION_LOST", subject: key,
        reason: "New clients may query a registry. Keep a local source or explicitly unreserve the selector." });
    }
  }
  return reviews;
}

export function protectNames<T extends Settings>(doc: T, previous: Reservations): T {
  const released = new Set(doc.unreserve);
  const names = declared(doc);
  const sources = loadPackageSources(doc.packageSources, []);
  const keep: [string, string][] = [];
  for (const [key, reserved] of previous) {
    if (!reserved || released.has(key) || names.get(key)) continue;
    if (matchPackageSource(sources, key) instanceof URL) {
      throw new Error("Explicitly unreserve a protected name before assigning a registry.");
    }
    keep.push([key, "local"]);
  }
  for (const [key, value] of sources) {
    const parent = scope(key);
    if (value instanceof URL && previous.get(parent) && !released.has(parent) &&
        !previous.has(key) && !released.has(key)) {
      throw new Error("Explicitly unreserve a new registry exception under a protected scope.");
    }
  }
  if (!keep.length) return doc;
  const effective = { ...doc, packageSources: { ...doc.packageSources, ...Object.fromEntries(keep) } };
  // A retained scope can still cover an explicitly released exact name.
  validateUnreserve(effective);
  return effective;
}

export function readReservations(db: DatabaseSync): Reservations | undefined {
  if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='reservations'").get()) return;
  const state = new Map<string, boolean>();
  for (const { selector, reserved } of db.prepare("SELECT selector, reserved FROM reservations").all()) {
    if (typeof selector !== "string" || (reserved !== 1 && reserved !== 0)) throw new Error("Invalid reservation history.");
    state.set(selector, reserved === 1);
  }
  return state;
}

// The caller holds the same transaction as the policy revision update.
export function writeReservations(db: DatabaseSync, state: Reservations) {
  db.exec("CREATE TABLE IF NOT EXISTS reservations(selector TEXT PRIMARY KEY, reserved INTEGER NOT NULL); DELETE FROM reservations");
  const insert = db.prepare("INSERT INTO reservations VALUES(?, ?)");
  for (const [key, value] of state) insert.run(key, Number(value));
}
