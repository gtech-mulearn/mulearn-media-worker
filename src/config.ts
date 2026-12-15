// All runtime settings come from the environment. Shared, non-secret values are
// [vars] in wrangler.toml; per-environment values come from .env locally and from
// GitHub environment secrets/variables in CI (see .github/workflows/deploy.yml).
// Required URLs and credentials have no built-in defaults. Cache tuning has
// safe defaults matching wrangler.toml so existing local environments keep working.
//
// What may be uploaded, where it is stored and how big it may be is NOT
// configured here: the backend decides that and puts it in each signed upload
// grant (see src/grant.ts and the backend's utils/media_purposes.py).

export interface Config {
  /** Backend public keys that sign upload grants, by "kid" (JWK, EC P-256). */
  grantKeys: Map<string, JsonWebKey>;
  allowedOrigins: string[];
  /** Base URL of image links, e.g. https://media.example.org -> <base>/v1/media/<id>. */
  publicBaseUrl: string;
  /** Backend base URL (no trailing slash), for the upload-complete and resolve calls. */
  backendUrl: string;
  /** Shared secret for backend <-> worker calls (X-Media-Service-Key header). */
  serviceSecret: string;
  webpQuality: number;
  /** Browser max-age for immutable public media responses. */
  browserCacheSeconds: number;
  /** Worker edge-cache max-age for successfully resolved media. */
  edgeCacheSeconds: number;
  /** Worker edge-cache max-age for media IDs not found by the backend. */
  notFoundCacheSeconds: number;
}

export type RawEnv = Record<string, unknown>;

export class ConfigError extends Error {}

/** Shortest MEDIA_SERVICE_SECRET accepted; use a long random value (openssl rand -base64 48). */
export const MIN_SERVICE_SECRET_LENGTH = 32;

function str(env: RawEnv, name: string): string {
  const v = env[name];
  if (typeof v !== "string" || v.trim() === "") throw new ConfigError(`${name} is not set`);
  return v.trim();
}

function int(env: RawEnv, name: string, min: number, max: number): number {
  // wrangler.toml numbers arrive as numbers; .env values arrive as strings.
  const v = env[name];
  const n = typeof v === "number" ? v : Number(str(env, name));
  if (!Number.isInteger(n) || n < min || n > max) {
    throw new ConfigError(`${name} must be a whole number from ${min} to ${max}`);
  }
  return n;
}

function intOrDefault(env: RawEnv, name: string, fallback: number, min: number, max: number): number {
  return env[name] === undefined ? fallback : int(env, name, min, max);
}

function url(env: RawEnv, name: string): string {
  const v = str(env, name).replace(/\/+$/, "");
  let parsed: URL;
  try {
    parsed = new URL(v);
  } catch {
    throw new ConfigError(`${name} is not a valid URL`);
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    throw new ConfigError(`${name} must start with https:// or http://`);
  }
  return v;
}

/**
 * GRANT_PUBLIC_KEYS: a JSON list of public JWKs, or {"keys": [...]}. Several keys
 * may be listed while a key is being rotated; each grant names its key by "kid".
 */
function grantKeys(env: RawEnv): Map<string, JsonWebKey> {
  let data: unknown;
  try {
    data = JSON.parse(str(env, "GRANT_PUBLIC_KEYS"));
  } catch (e) {
    if (e instanceof ConfigError) throw e;
    throw new ConfigError("GRANT_PUBLIC_KEYS is not valid JSON");
  }
  const list = Array.isArray(data) ? data : (data as { keys?: unknown } | null)?.keys;
  if (!Array.isArray(list) || list.length === 0) {
    throw new ConfigError("GRANT_PUBLIC_KEYS must be a non-empty list of keys");
  }
  const keys = new Map<string, JsonWebKey>();
  for (const k of list as Record<string, unknown>[]) {
    const ok =
      k && typeof k === "object" &&
      typeof k.kid === "string" && k.kid !== "" &&
      k.kty === "EC" && k.crv === "P-256" &&
      typeof k.x === "string" && typeof k.y === "string" &&
      k.d === undefined; // a private key must never be configured here
    if (!ok) throw new ConfigError("GRANT_PUBLIC_KEYS has an entry that is not an EC P-256 public key with a kid");
    if (keys.has(k.kid as string)) throw new ConfigError(`GRANT_PUBLIC_KEYS lists kid "${k.kid}" twice`);
    keys.set(k.kid as string, { kty: "EC", crv: "P-256", x: k.x as string, y: k.y as string });
  }
  return keys;
}

function serviceSecret(env: RawEnv): string {
  const v = str(env, "MEDIA_SERVICE_SECRET");
  if (v.length < MIN_SERVICE_SECRET_LENGTH) {
    throw new ConfigError(`MEDIA_SERVICE_SECRET must be at least ${MIN_SERVICE_SECRET_LENGTH} characters`);
  }
  return v;
}

/** ALLOWED_ORIGINS on its own, so CORS still works when another setting is broken. */
export function parseOrigins(env: RawEnv): string[] {
  return str(env, "ALLOWED_ORIGINS").split(",").map((s) => s.trim()).filter(Boolean);
}

export function loadConfig(env: RawEnv): Config {
  return {
    grantKeys: grantKeys(env),
    allowedOrigins: parseOrigins(env),
    publicBaseUrl: url(env, "PUBLIC_BASE_URL"),
    backendUrl: url(env, "BACKEND_URL"),
    serviceSecret: serviceSecret(env),
    webpQuality: int(env, "WEBP_QUALITY", 1, 100),
    browserCacheSeconds: intOrDefault(env, "MEDIA_BROWSER_CACHE_SECONDS", 31_536_000, 0, 31_536_000),
    edgeCacheSeconds: intOrDefault(env, "MEDIA_EDGE_CACHE_SECONDS", 86_400, 0, 31_536_000),
    notFoundCacheSeconds: intOrDefault(env, "MEDIA_NOT_FOUND_CACHE_SECONDS", 30, 0, 3600),
  };
}

// env is fixed for the life of the isolate, so parse it once per env object.
// Only successful parses are cached; a broken config is re-checked each time.
const cache = new WeakMap<object, Config>();

export function getConfig(env: RawEnv): Config {
  let cfg = cache.get(env);
  if (!cfg) {
    cfg = loadConfig(env);
    cache.set(env, cfg);
  }
  return cfg;
}
