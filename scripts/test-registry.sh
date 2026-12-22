#!/usr/bin/env bash
# Use only the disposable registry on this runner, with no real credentials.
set -euo pipefail
readonly registry=http://127.0.0.1:4873/
archives=("$PWD"/release/*.tgz)
[[ ${#archives[@]} == 1 ]]
archive=${archives[0]}
name=$(node -p 'require(process.argv[1]).manifest.name' "$archive.metadata.json")
version=$(node -p 'require(process.argv[1]).manifest.version' "$archive.metadata.json")
integrity=$(node -p 'require(process.argv[1]).archive.integrity' "$archive.metadata.json")
[[ "$name" == miopa && "$archive" == "$PWD/release/miopa-$version.tgz" ]]
if [[ "$version" =~ ^[0-9]+\.[0-9]+\.[0-9]+-dev\.[1-9][0-9]*$ ]]; then
  tag=dev
  selector=miopa@dev
elif [[ "$version" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]]; then
  tag=latest
  selector=miopa
else
  echo "Unexpected Miopa version" >&2
  exit 1
fi
scratch=$(mktemp -d)
cd "$scratch"
export NPM_CONFIG_USERCONFIG="$scratch/npmrc"
curl --fail --silent --show-error --retry 15 --retry-all-errors --retry-delay 1 --max-time 3 "${registry}-/ping"
node --input-type=module <<'NODE'
import { randomUUID } from "node:crypto";
import { writeFileSync } from "node:fs";
const res = await fetch("http://127.0.0.1:4873/-/user/org.couchdb.user:miopa-ci", {
  method: "PUT", redirect: "error", headers: { "content-type": "application/json" },
  body: JSON.stringify({ name: "miopa-ci", password: randomUUID() })
});
const { token } = await res.json();
if (!res.ok || !token) throw new Error("Local login failed");
writeFileSync(process.env.NPM_CONFIG_USERCONFIG, "//127.0.0.1:4873/:_authToken=" + token + "\n", {mode: 0o600});
NODE
npm publish "$archive" --registry="$registry" --ignore-scripts --tag "$tag"
for spec in "$name@$version" "$selector"; do
  consumer=$(mktemp -d)
  cd "$consumer"
  npm install --prefix "$consumer" --registry="$registry" --cache "$consumer/cache" \
    --ignore-scripts --no-audit --no-fund --omit=dev "$spec"
  node --input-type=commonjs - "$registry" "$name" "$version" "$integrity" <<'NODE'
const assert = require("node:assert/strict");
const [, , registry, name, version, integrity] = process.argv;
const entry = require("./package-lock.json").packages["node_modules/" + name];
assert.equal(entry.version, version);
assert.equal(entry.integrity, integrity);
assert.equal(new URL(entry.resolved).origin, new URL(registry).origin);
assert.equal(require(name + "/package.json").version, version);
assert.equal(typeof require(name).createServer, "function");
require(name + "/miopa.allowlist.schema.json");
require(name + "/miopa.allowlist.example.json");
NODE
  ./node_modules/.bin/miopa --help
done
