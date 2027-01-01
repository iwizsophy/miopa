import { execFileSync } from "node:child_process";
import { pathToFileURL } from "node:url";

const repo = "iwizsophy/miopa";
const languages = ["javascript-typescript", "actions"];

function read(path) {
  try {
    return JSON.parse(execFileSync("gh", ["api", "--hostname", "github.com", "repos/" + repo + path], {
      encoding: "utf8", timeout: 20_000, windowsHide: true, stdio: ["ignore", "pipe", "pipe"]
    }));
  } catch {
    throw new Error("Cannot read " + repo + path + ". Check GitHub CLI authentication and repository permissions.");
  }
}

// Administrator check only. Never give a pull request a token with these permissions.
export function verifySecurity(get = read) {
  const project = get("");
  if (project?.full_name !== repo) throw new Error("Unexpected repository.");
  for (const key of ["secret_scanning", "secret_scanning_push_protection"]) {
    if (project.security_and_analysis?.[key]?.status !== "enabled") {
      throw new Error(key + " is disabled or not visible to this account.");
    }
  }
  const setup = get("/code-scanning/default-setup");
  if (setup?.state !== "configured" || !Array.isArray(setup.languages) ||
      !languages.every(language => setup.languages.includes(language))) {
    throw new Error("Enable CodeQL default setup for JavaScript/TypeScript and Actions.");
  }
  const head = get("/git/ref/heads/main")?.object;
  if (head?.type !== "commit" || typeof head.sha !== "string" || !/^[a-f0-9]{40}$/.test(head.sha)) {
    throw new Error("Cannot identify the main commit.");
  }
  const scans = get("/code-scanning/analyses?ref=refs%2Fheads%2Fmain&tool_name=CodeQL&per_page=100&sort=created&direction=desc");
  if (!Array.isArray(scans)) throw new Error("Invalid CodeQL analyses response.");
  const counts = {};
  for (const language of languages) {
    // GitHub returns newest first. An analysis ID is not a timestamp.
    const scan = scans.find(item => item?.tool?.name === "CodeQL" && item.ref === "refs/heads/main" &&
      item.commit_sha === head.sha && item.category === "/language:" + language);
    if (!scan || scan.error !== "" || !Number.isSafeInteger(scan.results_count) || scan.results_count < 0) {
      throw new Error("Missing, pending or failed CodeQL analysis for " + language + " on main at " + head.sha);
    }
    counts[language] = scan.results_count;
  }
  return { sha: head.sha, counts };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const { sha, counts } = verifySecurity();
    console.log("Secret scanning and push protection enabled. CodeQL results for main at " + sha, counts);
    console.log("Review open alerts at https://github.com/" + repo + "/security/code-scanning and check PR results separately.");
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
