import { describe, expect, it } from "vitest";
import { verifySecurity } from "../scripts/verify-security.mjs";

const sha = "a".repeat(40);

function fixture() {
  const project = {
    full_name: "iwizsophy/miopa",
    security_and_analysis: {
      secret_scanning: { status: "enabled" },
      secret_scanning_push_protection: { status: "enabled" }
    }
  };
  const setup = { state: "configured", languages: ["actions", "javascript-typescript"] };
  const scans = setup.languages.map((language, id) => ({
    id: id + 1, ref: "refs/heads/main", commit_sha: sha, category: "/language:" + language,
    tool: { name: "CodeQL" }, error: "", results_count: id
  }));
  const head = { object: { type: "commit", sha } };
  const routes: Record<string, unknown> = {
    "": project,
    "/code-scanning/default-setup": setup,
    "/git/ref/heads/main": head,
    "/code-scanning/analyses?ref=refs%2Fheads%2Fmain&tool_name=CodeQL&per_page=100&sort=created&direction=desc": scans
  };
  return { project, setup, head, scans, check: () => verifySecurity((path: string) => routes[path]) };
}

describe("read-only repository security check", () => {
  it("reports findings separately from the status of both analyses", () => {
    expect(fixture().check()).toEqual({ sha, counts: { actions: 0, "javascript-typescript": 1 } });
  });

  it("requires both visible protections on the intended repository", () => {
    const { project, check } = fixture();
    project.full_name = "example/miopa";
    expect(check).toThrow("repository");
    project.full_name = "iwizsophy/miopa";
    project.security_and_analysis.secret_scanning_push_protection.status = "disabled";
    expect(check).toThrow("secret_scanning_push_protection");
    Reflect.deleteProperty(project, "security_and_analysis");
    expect(check).toThrow("secret_scanning is");
  });

  it("requires both languages in active default setup", () => {
    const { setup, check } = fixture();
    setup.state = "not-configured";
    expect(check).toThrow("default setup");
    setup.state = "configured";
    setup.languages.pop();
    expect(check).toThrow("default setup");
  });

  it("rejects unknown heads, stale results, unrelated runs and incomplete reports", () => {
    const { head, check, scans } = fixture();
    head.object.sha = "invalid";
    expect(check).toThrow("commit");
    head.object.sha = sha;
    const actions = scans[0];
    scans.splice(0, 1, { ...actions, ref: "refs/heads/develop" }, { ...actions, commit_sha: "b".repeat(40) },
      { ...actions, tool: { name: "other" } });
    expect(check).toThrow("actions");
    scans.push({ ...actions, results_count: -1 });
    expect(check).toThrow("actions");
  });

  it("fails if GitHub cannot return a list of analyses", () => {
    const { project, setup, head } = fixture();
    const responses = [project, setup, head, { message: "unavailable" }];
    expect(() => verifySecurity(() => responses.shift())).toThrow("Invalid CodeQL analyses");
  });

  it("does not accept a previous success after a failed rescan of the same commit", () => {
    const { check, scans } = fixture();
    scans[1].id = 22;
    scans.unshift({ ...scans[1], id: 11, error: "failed" });
    expect(check).toThrow("javascript-typescript");
    scans.unshift({ ...scans[0], id: 33, error: "", results_count: 0 });
    expect(check().counts["javascript-typescript"]).toBe(0);
  });
});
