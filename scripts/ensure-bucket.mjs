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
/**
 * Cloudflare API: "Bucket was deleted at <time>; same-name recreation is blocked
 * until <time>." A deleted bucket's name is held for a short time (about a minute).
 */
export const BUCKET_RECREATION_BLOCKED = 10073;
/** Longest wait for a blocked name before giving up (the block is normally ~1 minute). */
export const MAX_RECREATE_WAIT_MS = 2 * 60 * 1000;

export class BucketError extends Error {}

const ANSI = /\x1b\[[0-9;]*m/g;

function hasCode(output, code) {
  return (output ?? "").replace(ANSI, "").includes(`[code: ${code}]`);
}

/** "blocked until <ISO time>" from a 10073 error, as a Date; null if not found. */
export function blockedUntil(output) {
  const m = (output ?? "").replace(ANSI, "").match(/blocked until (\d{4}-\d{2}-\d{2}T[0-9:.]+Z)/);
  if (!m) return null;
  const d = new Date(m[1]);
  return Number.isNaN(d.getTime()) ? null : d;
}

/** Synchronous sleep (the deploy scripts are synchronous). */
function sleepSync(ms) {
  if (ms > 0) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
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
export function ensureBucket(
  name,
  {
    dryRun = false,
    run = (args) => runWrangler(args, { capture: true }),
    log = console.error,
    sleep = sleepSync,
    now = () => Date.now(),
  } = {},
) {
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
  let created = run(["r2", "bucket", "create", name]);

  // The name was freed by a delete moments ago and is still held: wait out a
  // short hold once, then try again. A long or unreadable hold is reported.
  if (created.status !== 0 && hasCode(created.output, BUCKET_RECREATION_BLOCKED)) {
    const until = blockedUntil(created.output);
    const waitMs = until ? until.getTime() - now() + 2000 : NaN;
    if (!(waitMs <= MAX_RECREATE_WAIT_MS)) {
      throw new BucketError(
        `R2 bucket "${name}" was deleted recently and Cloudflare blocks re-creating the name ` +
          `${until ? `until ${until.toISOString()}` : "for a short time"}. Run the deploy again after that.\n` +
          summary(created.output),
      );
    }
    if (waitMs > 0) {
      log(`R2 bucket "${name}" was deleted recently; the name is free at ${until.toISOString()}. Waiting ${Math.ceil(waitMs / 1000)} s...`);
      sleep(waitMs);
    }
    created = run(["r2", "bucket", "create", name]);
  }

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
