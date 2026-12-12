// Make the config file a deploy uses, with the real worker name and R2 bucket
// name filled in.
//
//   node scripts/deploy-config.mjs <env> [bucket] [worker-name]
//
//   <env>          "" or "dev" for dev (top level of wrangler.toml), or "production"
//   [bucket]       R2 bucket name (R2_BUCKET).   Empty = the bucket_name in wrangler.toml.
//   [worker-name]  Worker name (WORKER_NAME).    Empty = the name in wrangler.toml.
//
// wrangler.toml only holds EXAMPLE names (they start with "example-"). An example
// name is never used: if wrangler.toml has one and no real name is given, this
// stops with an error. So a deploy can never create a worker or bucket called
// "example-...".
//
// A bucket is a binding and the name is the worker's identity, so neither can be
// read at runtime like other settings; both have to be in the config Wrangler
// deploys. This writes a copy of wrangler.toml with the names filled in, to
// wrangler.deploy.toml (git-ignored), and prints that file name. wrangler.toml
// itself is not changed.
//
// Used by .github/workflows/deploy.yml, scripts/deploy-dev.mjs and
// scripts/ensure-bucket.mjs (resolveBucket, so the bucket that is checked is the
// bucket that is deployed).
import { readFileSync, writeFileSync } from "node:fs";
import { parse, stringify } from "smol-toml";

export const DEPLOY_CONFIG = "wrangler.deploy.toml";
// R2 rules: 3-63 characters, lowercase letters, numbers and hyphens, not starting or ending with a hyphen.
export const BUCKET_NAME = /^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/;
// Worker names: 1-63 lowercase letters, numbers and hyphens, not starting or ending with a hyphen.
export const WORKER_NAME = /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/;
/** Names in wrangler.toml that start with this are examples, never real. */
export const EXAMPLE_PREFIX = "example-";

export const isExample = (name) => typeof name === "string" && name.startsWith(EXAMPLE_PREFIX);

function readConfig(configText) {
  return parse(configText ?? readFileSync("wrangler.toml", "utf8"));
}

/** "" and "dev" both mean the top level of wrangler.toml. */
const envKey = (env) => (env === "dev" ? "" : env);
const label = (env) => (env ? `[env.${env}]` : "(dev)");

/** The section of `env` in a parsed wrangler.toml. */
function section(config, env) {
  const s = env ? config.env?.[env] : config;
  if (!s) throw new Error(`wrangler.toml has no [env.${env}] section`);
  return s;
}

/** The single [[r2_buckets]] entry of `env`. */
function bucketEntry(config, env) {
  const buckets = section(config, env).r2_buckets;
  if (!Array.isArray(buckets) || buckets.length !== 1) {
    throw new Error(`wrangler.toml ${label(env)} must have exactly one [[r2_buckets]] entry`);
  }
  return buckets[0];
}

/**
 * The real name to deploy with: `given` if set (checked against `pattern`),
 * else `fromFile`, unless that is an example name.
 */
function pickName({ given, fromFile, pattern, setting, what, env }) {
  if (given) {
    if (!pattern.test(given)) {
      throw new Error(`${setting} "${given}" is not a valid ${what} (lowercase letters, numbers and hyphens)`);
    }
    if (isExample(given)) {
      throw new Error(`${setting} "${given}" is an example name. Set the real ${what}`);
    }
    return given;
  }
  if (typeof fromFile !== "string" || fromFile === "") {
    throw new Error(`Set ${setting}: wrangler.toml ${label(env)} has no ${what}`);
  }
  if (isExample(fromFile)) {
    throw new Error(
      `Set ${setting}: wrangler.toml ${label(env)} only has the example ${what} "${fromFile}". ` +
        `Put the real one in ${setting} (see README section 4).`,
    );
  }
  return fromFile;
}

function pickBucket(config, env, bucket) {
  return pickName({
    given: bucket, fromFile: bucketEntry(config, env).bucket_name,
    pattern: BUCKET_NAME, setting: "R2_BUCKET", what: "R2 bucket name", env,
  });
}

function pickWorkerName(config, env, workerName) {
  return pickName({
    given: workerName, fromFile: section(config, env).name,
    pattern: WORKER_NAME, setting: "WORKER_NAME", what: "worker name", env,
  });
}

/** Bucket name for a deploy of `env`, without writing anything. `configText` is for tests. */
export function resolveBucket(env, bucket, configText) {
  const e = envKey(env);
  return pickBucket(readConfig(configText), e, bucket);
}

/** Worker name for a deploy of `env`, without writing anything. `configText` is for tests. */
export function resolveWorkerName(env, workerName, configText) {
  const e = envKey(env);
  return pickWorkerName(readConfig(configText), e, workerName);
}

/** Writes wrangler.deploy.toml with the real names. Returns { bucket, workerName }. */
export function writeDeployConfig(env, bucket, workerName) {
  const e = envKey(env);
  const config = readConfig();
  const resolvedBucket = pickBucket(config, e, bucket);
  const resolvedName = pickWorkerName(config, e, workerName);
  bucketEntry(config, e).bucket_name = resolvedBucket;
  section(config, e).name = resolvedName;
  writeFileSync(DEPLOY_CONFIG, `# Generated by scripts/deploy-config.mjs from wrangler.toml. Do not edit.\n${stringify(config)}\n`);
  return { bucket: resolvedBucket, workerName: resolvedName };
}

// Run as a script (CI and the production CLI deploy).
if (process.argv[1]?.endsWith("deploy-config.mjs")) {
  const [env = "", bucket = "", workerName = ""] = process.argv.slice(2).map((a) => a.trim());
  try {
    const used = writeDeployConfig(env, bucket, workerName);
    console.error(`Worker for this deploy: ${used.workerName}`);
    console.error(`R2 bucket for this deploy: ${used.bucket}`);
    console.log(DEPLOY_CONFIG);
  } catch (e) {
    console.error(e.message);
    process.exit(1);
  }
}
