import { inspectionArgs, inspectionOptions } from "./inspection";

export const checkSchema = {
  ...inspectionOptions, projects: { type: "string" }, "gate-url": { type: "string" }, registry: { type: "string" },
  "policy-file": { type: "string" }, "check-npm": { type: "boolean" },
  "preview-verification": { type: "boolean" }, "check-github": { type: "boolean" }, "fresh-github": { type: "boolean" },
  "verify-archives": { type: "boolean" }, offline: { type: "boolean" }, "require-local": { type: "boolean" }, stats: { type: "boolean" }
} as const;

export function checkOptions(args: string[]) {
  const values = inspectionArgs(args, checkSchema);
  if (values["require-local"] && !values.offline) throw new Error();
  if (values["preview-verification"] && (values.offline || values["policy-file"] || values["fresh-github"] ||
      values.registry || values["gate-url"])) throw new Error();
  if (values.projects && (values.project || values.lockfile || values.manager)) throw new Error();
  if (values["verify-archives"] && (values.offline || values["policy-file"])) throw new Error();
  if (values.offline && (values["fresh-github"] || values["check-github"] || values["check-npm"])) throw new Error();
  if (values["check-npm"] && !values["policy-file"]) throw new Error();
  return values;
}
