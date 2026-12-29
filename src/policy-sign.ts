import { writeFile } from "node:fs/promises";
import path from "node:path";
import { readReviewFile } from "./diff-git";
import { inspectionArgs, inspectionError } from "./inspection";
import { parsePolicy, policyReadOptions } from "./policy-document";
import { signPolicy, verifyPolicySignature } from "./policy-signature";
import { policySource } from "./policy-source";

export const policySignUsage = "miopa policy sign --repository <owner/repo> --key <private-key.pem> [--path <remote-path>] [--file <local-path>] [--json]";
export const policyVerifyUsage = "miopa policy verify --repository <owner/repo> --public-key <base64> [--path <remote-path>] [--file <local-path>] [--json]";

export async function policySignatureCommand(action: "sign" | "verify", args: string[], cwd: string) {
  const signing = action === "sign";
  let error = signing ? policySignUsage : policyVerifyUsage;
  try {
    const values = inspectionArgs(args, {
      repository: { type: "string" }, path: { type: "string" }, file: { type: "string" },
      key: { type: "string" }, "public-key": { type: "string" }, json: { type: "boolean" }
    });
    const publicKey = values["public-key"];
    if (!values.repository || (signing ? !values.key || publicKey : !publicKey || values.key)) throw new Error();
    error = "Check --repository, --path and the verification key format.";
    const source = policySource({ repository: values.repository, path: values.path, trustedKeys: publicKey ? [publicKey] : undefined });
    const file = path.resolve(cwd, values.file ?? source.path);
    error = "Cannot read or validate the policy. Run miopa policy validate with the same --file.";
    const body = await readReviewFile(file, policyReadOptions);
    if (!body) throw new Error();
    const { revision, expiresAt } = await parsePolicy(body);
    if (expiresAt && Date.parse(expiresAt) <= Date.now()) throw new Error();
    if (signing) {
      error = "Cannot sign. Supply an Ed25519 private PEM key file with --key.";
      const pem = await readReviewFile(path.resolve(cwd, values.key!), { maxBytes: 16_384 });
      if (!pem) throw new Error();
      const signature = signPolicy(source, body, pem);
      error = "Cannot create the adjacent .sig file. Move any existing signature before signing again.";
      await writeFile(file + ".sig", signature + "\n", { flag: "wx" });
    } else {
      error = "Cannot verify the adjacent .sig. Check the public key, repository, remote path and exact policy bytes.";
      const signature = await readReviewFile(file + ".sig", { maxBytes: 90, preserveBOM: true });
      verifyPolicySignature(source, body, signature);
    }
    const result = { action, repository: source.repository, path: source.path, revision, exitCode: 0 };
    return { exitCode: 0, lines: [values.json ? JSON.stringify(result) :
      (signing ? "Signed" : "Verified") + " shared policy revision " + revision + " for " + source.repository + "/" + source.path + "."] };
  } catch {
    // Never echo key material, local paths, parser diagnostics or subprocess output.
    return inspectionError(args, error);
  }
}
