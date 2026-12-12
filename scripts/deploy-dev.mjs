// Local deploy of the dev worker: `npm run deploy`.
// Reads .env (WORKER_NAME and R2_BUCKET give the real names), creates the R2
// bucket if it does not exist yet, passes
// WORKER_DOMAIN as --domain, and uploads only the worker's secrets (as JSON, so
// # " $ in values are not mangled by Wrangler's .env parser).
// CI does the same thing in .github/workflows/deploy.yml.
//
// Extra arguments go to `wrangler deploy`, e.g. `npm run deploy -- --dry-run`.
// With --dry-run nothing is created or uploaded.
import { readFileSync, writeFileSync, rmSync } from "node:fs";
import { DEPLOY_CONFIG, resolveBucket, resolveWorkerName, writeDeployConfig } from "./deploy-config.mjs";
import { ensureBucket } from "./ensure-bucket.mjs";
import { EnvFileError, parseEnvFile } from "./env-file.mjs";
import { runWrangler } from "./wrangler.mjs";

const SECRETS = ["MEDIA_SERVICE_SECRET", "GRANT_PUBLIC_KEYS", "ALLOWED_ORIGINS", "PUBLIC_BASE_URL", "BACKEND_URL"];
const HOSTNAME = /^(?=.{1,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/i;

function fail(message) {
  console.error(message);
  process.exit(1);
}

let env;
try {
  env = parseEnvFile(readFileSync(".env", "utf8"));
} catch (e) {
  fail(e instanceof EnvFileError ? `.env ${e.message}` : `Could not read .env: ${e.message}`);
}

const missing = [...SECRETS, "WORKER_DOMAIN"].filter((k) => !env[k]);
if (missing.length) fail(`Missing in .env: ${missing.join(", ")}`);
if (!HOSTNAME.test(env.WORKER_DOMAIN)) fail("WORKER_DOMAIN must be a plain hostname, e.g. media-worker.example.com");
// Optional second domain for image links (e.g. media.example.com).
if (env.MEDIA_DOMAIN && !HOSTNAME.test(env.MEDIA_DOMAIN)) fail("MEDIA_DOMAIN must be a plain hostname");
const domains = ["--domain", env.WORKER_DOMAIN, ...(env.MEDIA_DOMAIN ? ["--domain", env.MEDIA_DOMAIN] : [])];
const extraArgs = process.argv.slice(2);
const dryRun = extraArgs.includes("--dry-run");

// WORKER_NAME and R2_BUCKET in .env give the real names; wrangler.toml only has
// examples, which are refused. Check (and if needed create) the bucket before
// anything is written or uploaded.
const workerNameSetting = env.WORKER_NAME ?? "";
const bucketSetting = env.R2_BUCKET ?? "";
let bucket;
let workerName;
try {
  workerName = resolveWorkerName("", workerNameSetting);
  bucket = resolveBucket("", bucketSetting);
  console.log(`Worker for this deploy: ${workerName}`);
  ensureBucket(bucket, { dryRun });
} catch (e) {
  fail(e.message);
}

const file = "secrets.json";
try {
  writeFileSync(file, JSON.stringify(Object.fromEntries(SECRETS.map((k) => [k, env[k]]))), { mode: 0o600 });
  writeDeployConfig("", bucketSetting, workerNameSetting);
  console.log(`R2 bucket for this deploy: ${bucket}`);
  // --env "" targets the top-level (dev) config.
  const r = runWrangler(["deploy", "--config", DEPLOY_CONFIG, "--env", "", ...domains, "--secrets-file", file, ...extraArgs]);
  if (r.status === null) console.error(r.output);
  process.exitCode = r.status ?? 1;
} catch (e) {
  console.error(e.message);
  process.exitCode = 1;
} finally {
  rmSync(file, { force: true });
  rmSync(DEPLOY_CONFIG, { force: true });
}
