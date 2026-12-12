// Make sure the R2 bucket for a deploy exists; create it if it does not.
//
//   node scripts/ensure-bucket.mjs <env> [bucket] [--dry-run]
//
//   <env>      dev or production
//   [bucket]   R2 bucket name (R2_BUCKET). Required while wrangler.toml only has an
//              example name ("example-..."), which is never used.
//   --dry-run  only report; never create anything.
//
// Used by scripts/deploy-dev.mjs (npm run deploy), .github/workflows/deploy.yml
// and the production CLI deploy in README.md. Uses the same Cloudflare login as
// the deploy (npx wrangler login, or CLOUDFLARE_API_TOKEN + CLOUDFLARE_ACCOUNT_ID).
//
// A new R2 bucket is private: no r2.dev URL and no custom domain. Only the
// worker's binding can read or write it.
//
// Only "the bucket does not exist" (Cloudflare code 10006) leads to a create.
// Any other failure (not logged in, wrong account, network) stops the deploy,
// so a broken login can never be mistaken for a missing bucket.
import { BUCKET_NAME, isExample, resolveBucket } from "./deploy-config.mjs";
import { runWrangler } from "./wrangler.mjs";

/** Cloudflare API: "The specified bucket does not exist." */
export const BUCKET_NOT_FOUND = 10006;
/** Cloudflare API: "The bucket you tried to create already exists, and you own it." */
export const BUCKET_ALREADY_OWNED = 10004;

export class BucketError extends Error {}

const ANSI = /\x1b\[[0-9;]*m/g;

function hasCode(output, code) {
  return (output ?? "").replace(ANSI, "").includes(`[code: ${code}]`);
}

/** The useful part of wrangler's output for an error message. */
function summary(output) {
  const lines = (output ?? "")
    .replace(ANSI, "")
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l && !l.startsWith("⛅️") && !/^[─-]+$/.test(l) && !l.startsWith("🪵") && !l.includes("please open an issue"));
  return lines.slice(-6).join("\n") || "(no output)";
}

/**
 * Returns "exists", "created", or (dry run only) "missing".
 * Throws BucketError if the bucket cannot be checked or created.
 */
export function ensureBucket(name, { dryRun = false, run = (args) => runWrangler(args, { capture: true }), log = console.error } = {}) {
  if (typeof name !== "string" || !BUCKET_NAME.test(name)) {
    throw new BucketError(`"${name}" is not a valid R2 bucket name (3-63 lowercase letters, numbers and hyphens)`);
  }
  if (isExample(name)) {
    throw new BucketError(`"${name}" is an example name. Set R2_BUCKET to the real bucket name`);
  }

  const info = run(["r2", "bucket", "info", name, "--json"]);
  if (info.status === 0) {
    log(`R2 bucket "${name}" exists.`);
    return "exists";
  }
  if (!hasCode(info.output, BUCKET_NOT_FOUND)) {
    throw new BucketError(
      `Could not check R2 bucket "${name}". Are you logged in to the right Cloudflare account ` +
        `(npx wrangler whoami)?\n${summary(info.output)}`,
    );
  }

  if (dryRun) {
    log(`R2 bucket "${name}" does not exist. A real deploy would create it (dry run: nothing created).`);
    return "missing";
  }

  log(`R2 bucket "${name}" does not exist. Creating it...`);
  const created = run(["r2", "bucket", "create", name]);
  if (created.status === 0) {
    log(`Created R2 bucket "${name}" (private: no public URL, no custom domain).`);
    return "created";
  }
  // Created by someone else between the two calls: it exists, which is all we need.
  if (hasCode(created.output, BUCKET_ALREADY_OWNED)) {
    log(`R2 bucket "${name}" exists.`);
    return "exists";
  }
  throw new BucketError(`Could not create R2 bucket "${name}".\n${summary(created.output)}`);
}

// Run as a script.
if (process.argv[1]?.endsWith("ensure-bucket.mjs")) {
  const args = process.argv.slice(2);
  const dryRun = args.includes("--dry-run");
  const [envName = "", bucket = ""] = args.filter((a) => a !== "--dry-run").map((a) => a.trim());
  try {
    if (envName !== "dev" && envName !== "production") {
      throw new BucketError("Usage: node scripts/ensure-bucket.mjs <dev|production> [bucket] [--dry-run]");
    }
    ensureBucket(resolveBucket(envName, bucket), { dryRun });
  } catch (e) {
    console.error(e.message);
    process.exit(1);
  }
}
