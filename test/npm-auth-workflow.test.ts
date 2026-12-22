import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";

const workflow = parse(readFileSync(".github/workflows/check-npm-auth.yml", "utf8"));
const job = workflow.jobs.whoami;
const [setup, identity] = job.steps;

describe("npm bootstrap authentication", () => {
  it("uses only the protected npm environment on the first manual attempt on main", () => {
    expect(workflow.on).toBe("workflow_dispatch");
    expect(workflow.permissions).toEqual({});
    expect(Object.keys(workflow.jobs)).toEqual(["whoami"]);
    expect(job.permissions).toBeUndefined();
    expect(job.environment).toEqual({ name: "npm", deployment: false });
    expect(job.if).toBe([
      "github.repository == 'iwizsophy/miopa'", "github.ref == 'refs/heads/main'",
      "github.ref_protected", "github.run_attempt == '1'"
    ].join(" && "));
  });

  it("exposes the token only to whoami, without checking out code or publishing", () => {
    expect(job.steps).toHaveLength(2);
    expect(setup.uses).toMatch(/^actions\/setup-node@[a-f0-9]{40}$/);
    expect(setup.with["registry-url"]).toBe("https://registry.npmjs.org/");
    expect(setup.with["package-manager-cache"]).toBe(false);
    expect(identity.env).toEqual({ NODE_AUTH_TOKEN: "${{ secrets.NPM_BOOTSTRAP_TOKEN }}" });
    expect(identity.shell).toBe("bash");
    expect(JSON.stringify(workflow).match(/secrets\./g)).toHaveLength(1);
    expect(identity.run).not.toMatch(/\b(?:publish|stage|install|pack|gh|curl|npx)\b/);
  });

  it.runIf(process.platform === "linux")("fails closed without printing the token, unexpected user or npm errors", () => {
    // Run the workflow's shell with a fake npm and no inherited credentials.
    const stub = `
      npm() {
        [[ "$1" == whoami && "$2" == --registry=https://registry.npmjs.org/ ]] || exit 10
        [[ "$NODE_AUTH_TOKEN" == fake-token ]] || exit 11
        echo "private diagnostic" >&2
        echo "$RESPONSE"
        return "$STATUS"
      }
    `;
    function run(response: string, status = 0, token = "fake-token") {
      const result = spawnSync("bash", ["-eo", "pipefail", "-c", stub + identity.run], {
        encoding: "utf8", env: { NODE_AUTH_TOKEN: token, RESPONSE: response, STATUS: String(status) }
      });
      if (result.error) throw result.error;
      expect(result.stdout + result.stderr).not.toMatch(/fake-token|private diagnostic|other-user/);
      return result;
    }
    expect(run("iwizsophy")).toMatchObject({ status: 0, stdout: "npm whoami confirmed iwizsophy.\n" });
    expect(run("iwizsophy", 0, "")).toMatchObject({ status: 1, stderr: expect.stringContaining("NPM_BOOTSTRAP_TOKEN") });
    expect(run("iwizsophy", 1)).toMatchObject({ status: 1, stdout: expect.stringContaining("whoami failed") });
    for (const user of ["", "other-user", "iwizsophy\nother-user"]) {
      expect(run(user)).toMatchObject({ status: 1, stdout: expect.stringContaining("Unexpected npm account") });
    }
  });
});
