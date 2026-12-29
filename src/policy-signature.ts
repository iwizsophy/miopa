import { createPrivateKey, createPublicKey, sign, verify } from "node:crypto";

type Target = { repository: string; path: string };
export type SignedPolicy = { commit: string; signature: string };

const messages = {
  POLICY_KEY_MISSING: "No trusted policy key. Configure sharedPolicy.trustedKeys from an independent channel.",
  POLICY_SIGNATURE_MISSING: "Policy signature unavailable. Publish the adjacent .sig at the same commit and check Contents read access.",
  POLICY_SIGNATURE_INVALID: "Policy signature rejected. Check the trusted keys, repository, path and exact file bytes."
};

export class PolicySignatureError extends Error {
  constructor(readonly code: keyof typeof messages) { super(messages[code]); }
}

// Accept only canonical Ed25519 SubjectPublicKeyInfo, never a private key or
// a trailing second object that a permissive PEM/DER reader might ignore.
function publicKey(value: string) {
  if (typeof value !== "string" || value.length !== 60) throw new Error();
  const key = createPublicKey({ key: Buffer.from(value, "base64"), type: "spki", format: "der" });
  if (key.asymmetricKeyType !== "ed25519" || key.export({ type: "spki", format: "der" }).toString("base64") !== value) {
    throw new Error();
  }
  return key;
}

export function policyTrust({ requireSignature, trustedKeys }: { requireSignature?: boolean; trustedKeys?: string[] }) {
  if (requireSignature !== undefined && typeof requireSignature !== "boolean") {
    throw new Error("sharedPolicy.requireSignature must be a boolean.");
  }
  if (requireSignature && trustedKeys === undefined) throw new PolicySignatureError("POLICY_KEY_MISSING");
  if (trustedKeys !== undefined) {
    try {
      if (!Array.isArray(trustedKeys) || !trustedKeys.length || new Set(trustedKeys).size !== trustedKeys.length) throw new Error();
      for (const key of trustedKeys) publicKey(key);
    } catch {
      throw new Error("sharedPolicy.trustedKeys requires distinct base64 Ed25519 SPKI public keys.");
    }
  }
  return { requireSignature, trustedKeys: trustedKeys?.slice().sort() };
}

// The source validator excludes line breaks. Keep the complete policy byte
// sequence, including line endings, after a versioned context.
function message(source: Target, body: string) {
  return Buffer.from(["miopa-policy-v1", source.repository.toLowerCase(), source.path, body].join("\n"));
}

export function signPolicy(source: Target, body: string, pem: string) {
  const key = createPrivateKey(pem);
  if (key.asymmetricKeyType !== "ed25519") throw new Error();
  return sign(null, message(source, body), key).toString("base64");
}

export function verifyPolicySignature(source: Target & { trustedKeys?: string[] }, body: string, text: unknown) {
  if (!source.trustedKeys?.length) throw new PolicySignatureError("POLICY_KEY_MISSING");
  if (typeof text !== "string") throw new PolicySignatureError("POLICY_SIGNATURE_MISSING");
  const signature = text.replace(/\r?\n$/, "");
  const bytes = Buffer.from(signature, "base64");
  if (bytes.length === 64 && bytes.toString("base64") === signature) {
    const data = message(source, body);
    if (source.trustedKeys.some(key => verify(null, data, publicKey(key), bytes))) return signature;
  }
  throw new PolicySignatureError("POLICY_SIGNATURE_INVALID");
}
