import { spawnSync } from "node:child_process";
import { realpathSync } from "node:fs";
import { isAbsolute, join, relative, resolve, sep } from "node:path";

function contains(root, file) {
  const path = relative(root, file);
  return !isAbsolute(path) && path !== ".." && !path.startsWith(".." + sep);
}

// An npm or CI temp directory can be inside a checkout. --typeRoots controls
// global types, but imports can still resolve declarations from a parent.
export function compileConsumer(dir) {
  // Windows runners can supply an 8.3 temp path while tsc prints long names.
  // Resolve both roots and all inputs with the same OS-native semantics.
  const project = realpathSync.native(dir);
  const compiler = realpathSync.native(resolve("node_modules/typescript"));
  const result = spawnSync(process.execPath, [join(compiler, "bin/tsc"),
    "--strict", "--skipLibCheck", "false", "--noEmitOnError", "--module", "nodenext", "--target", "es2023",
    "--typeRoots", "node_modules/@types", "--listFiles", "example.cts", "example.mts"
  ], { cwd: project, encoding: "utf8", windowsHide: true, timeout: 120_000, maxBuffer: 8 * 1024 * 1024 });
  if (result.error) throw result.error;
  const lines = result.stdout.trimEnd().split(/\r?\n/);
  if (result.status !== 0) {
    throw new Error("Consumer type check failed.\n" + (lines.filter(line => line.includes("error TS")).join("\n") || result.stderr));
  }
  const lib = realpathSync.native(join(compiler, "lib"));
  for (const name of lines) {
    const file = realpathSync.native(resolve(project, name));
    if (!contains(project, file) && !contains(lib, file)) {
      throw new Error("Consumer resolved a type outside its installation: " + file);
    }
  }
}
