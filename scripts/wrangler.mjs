// Run the wrangler CLI installed in node_modules.
//
// Wrangler is started directly with Node (no shell), so values are passed as
// separate arguments and are never interpreted by cmd.exe or sh.
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";

let cached;

/** Path of the wrangler CLI script in node_modules. */
export function wranglerPath() {
  if (!cached) {
    const require = createRequire(import.meta.url);
    const pkgPath = require.resolve("wrangler/package.json");
    const pkg = JSON.parse(readFileSync(pkgPath, "utf8"));
    const bin = typeof pkg.bin === "string" ? pkg.bin : pkg.bin.wrangler;
    cached = join(dirname(pkgPath), bin);
  }
  return cached;
}

/**
 * Run wrangler with `args`.
 *   capture = false: output goes to this terminal; returns { status }.
 *   capture = true:  output is collected;          returns { status, output }.
 * status is null if wrangler could not be started (output then holds the reason).
 */
export function runWrangler(args, { capture = false } = {}) {
  const r = spawnSync(process.execPath, [wranglerPath(), ...args], {
    stdio: capture ? ["ignore", "pipe", "pipe"] : "inherit",
    shell: false,
    encoding: "utf8",
    // Plain text, so error codes can be found in the output.
    env: capture ? { ...process.env, FORCE_COLOR: "0", NO_COLOR: "1" } : process.env,
  });
  if (r.error) return { status: null, output: r.error.message };
  return { status: r.status, output: capture ? `${r.stdout ?? ""}${r.stderr ?? ""}` : "" };
}
