import { checkOptions, checkSchema } from "./check-options";
import type { CompatibilityInput } from "./compatibility";

type Rule = {
  since: string;
  options: ReadonlyMap<string, string>;
  valid?: (has: (option: string) => boolean) => boolean;
};

const first = "0.15.0";
const common = "server-dir config json";
const project = common + " project manager";

function rule(options: string, since = first, changes: Record<string, string> = {}, valid?: Rule["valid"]): Rule {
  const versions = new Map(options.split(" ").filter(Boolean).map(option => [option, since]));
  for (const [name, version] of Object.entries(changes)) versions.set(name, version);
  return { since, options: versions, valid };
}

// Reviewed command capabilities, not shell syntax. Required argument values,
// file paths, positionals and the install command after -- are deliberately omitted.
const commands = new Map<string, Rule>([
  ["check", rule(project + " lockfile projects gate-url registry policy-file check-npm check-github fresh-github verify-archives offline", first,
    { "preview-verification": "0.16.0", stats: "0.17.0", "require-local": "0.18.0" })],
  ["diff", rule(project + " lockfile base")],
  ["run", rule("project server-dir config", first, { "allow-cached-github": "0.18.0" })],
  ["doctor", rule(project + " gate-url registry check-github plan setup check-npm require-running", first,
    { "preview-verification": "0.16.0" }, has =>
      ["setup", "plan", "check-github"].filter(has).length <= 1 &&
      (!has("preview-verification") || has("check-github")) &&
      (!has("json") || has("setup") || has("plan") || has("preview-verification")) &&
      (has("setup") || !(has("check-npm") || has("require-running"))))],
  ["doctor --upgrade", rule(common + " from policy-file projects project lockfile", "0.17.0",
    { "require-command": "0.19.0" }, has => ["project", "projects", "lockfile"].filter(has).length <= 1)],
  ["cache list", rule(common)],
  ["cache prepare", rule(common + " projects plan apply", "0.17.0", { until: "0.18.0" },
    has => !(has("plan") && has("apply")))],
  ["cache verify", rule(common)],
  ["cache repair", rule(common + " apply")],
  ["cache prune", rule(common + " projects keep-latest apply")],
  ["release verify", rule("tag policy-file repository check-dependencies projects json", first,
    { published: "0.19.0" }, has => !(has("published") && (has("projects") || has("check-dependencies"))))],
  ["release impact", rule("projects policy-file json")],
  ["policy validate", rule("file json", first, { "min-client": "0.17.0" })],
  ["policy diff", rule("base file lockfile projects json", first, {}, has => !(has("lockfile") && has("projects")))],
  ["policy sign", rule("repository key file path json", "0.16.0")],
  ["policy verify", rule("repository public-key file path json", "0.16.0")],
  ["generate-metadata", rule("")],
  ["generate-allowlist", rule(common + " logs lockfile projects out plan apply policy-file", first, {}, has =>
    !(has("plan") && has("apply")) && !(has("projects") && (has("logs") || has("lockfile"))) &&
    (has("plan") || has("apply") || !["projects", "json", "server-dir", "config", "policy-file"].some(has)))],
  ["status", rule(common + " port")],
  ["--version", rule("", "0.17.0")]
]);

export function commandRequirement(text: string, index: number): CompatibilityInput {
  const result: CompatibilityInput = { source: "command", index, features: [] };
  const unknown = () => ({ ...result, error:
    "Unconfirmed command or option combination. Use only a reviewed command and option names without arguments." });
  if (/[^\x20-\x7e]/.test(text)) return unknown();
  const words = text.trim().split(/ +/);
  if (words[0] === "miopa") words.shift();
  let name = words.shift() ?? "";
  if (name === "doctor" && words.includes("--upgrade")) {
    name += " " + words.splice(words.indexOf("--upgrade"), 1)[0];
  } else if (words.length && !words[0].startsWith("--")) {
    name += " " + words.shift();
  }
  const spec = commands.get(name);
  if (!spec || words.some(word => !word.startsWith("--"))) return unknown();
  const flags = words.map(word => word.slice(2));
  const unique = new Set(flags);
  if (unique.size !== flags.length || flags.some(flag => !spec.options.has(flag)) ||
      (spec.valid && !spec.valid(flag => unique.has(flag)))) return unknown();
  if (name === "check") {
    // Keep all cross-option restrictions in the real, side-effect-free parser.
    try {
      checkOptions(flags.flatMap(flag => checkSchema[flag as keyof typeof checkSchema].type === "string"
        ? ["--" + flag, "value"] : ["--" + flag]));
    } catch { return unknown(); }
  }
  // Only normalized names from the matrix may appear in output.
  result.command = [name, ...words].join(" ");
  result.features.push({ code: "CLI_COMMAND", path: name, requiredVersion: spec.since,
    reason: "First reviewed client for this command." });
  for (const flag of flags) {
    const requiredVersion = spec.options.get(flag)!;
    if (requiredVersion !== spec.since) result.features.push({
      code: "CLI_OPTION", path: name + " --" + flag, requiredVersion, reason: "First client with this option."
    });
  }
  return result;
}
