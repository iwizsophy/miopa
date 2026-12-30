import type { ReleaseTraffic } from "./github-releases";

type Phase = "setup" | "lockfiles" | "clients" | "policy" | "verification";

// Projects are evaluated in order. Time whole stages, not individual workers,
// so concurrent downloads do not inflate the elapsed time.
export class CheckStats {
  private readonly start = performance.now();
  private mark = this.start;
  private phase: Phase = "setup";
  private readonly elapsed = { setup: 0, lockfiles: 0, clients: 0, policy: 0, verification: 0 };
  readonly github: ReleaseTraffic = {
    requests: 0, releasePages: 0, assetPages: 0, archives: 0, metadata: 0, archiveBytes: 0, metadataBytes: 0
  };
  reusedVerifications = 0;
  reusedLockfiles = 0;

  enter(phase: Phase) {
    const now = performance.now();
    this.elapsed[this.phase] += now - this.mark;
    this.phase = phase;
    this.mark = now;
  }

  snapshot() {
    this.enter("setup");
    const values = { ...this.elapsed, total: this.mark - this.start };
    const timingsMs = Object.fromEntries(Object.entries(values).map(([key, value]) => [key, Math.round(value * 100) / 100]));
    return { timingsMs, github: { ...this.github }, reusedVerifications: this.reusedVerifications, reusedLockfiles: this.reusedLockfiles };
  }
}

export type CheckStatistics = ReturnType<CheckStats["snapshot"]>;

export function statisticsLines(stats?: CheckStatistics) {
  if (!stats) return [];
  const { github, timingsMs, reusedVerifications, reusedLockfiles } = stats;
  const fields = (values: Record<string, number>) => Object.entries(values).map(([name, n]) => name + "=" + n).join(" ");
  return [
    "GitHub Releases: " + fields(github),
    "Reused: verifications=" + reusedVerifications + " lockfiles=" + reusedLockfiles,
    "Elapsed (ms): " + fields(timingsMs)
  ];
}
