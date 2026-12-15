// Upload grants: short-lived ES256 JWTs made by the backend (utils/media_grants.py).
//
// The backend signs with its private key; this worker only has the public keys
// (GRANT_PUBLIC_KEYS), so it can check a grant but never make one. A grant fixes
// everything about one upload: the media id, the exact R2 key, the size limit
// and the largest side. The browser cannot change any of it.
//
// A JWT is only signed, so the browser can read its claims. The R2 key is
// therefore sent encrypted, in "storage_key_enc" (backend utils/media_grants.py):
//   AES-256-GCM, key = SHA-256("media-grant-key-v1:" + MEDIA_SERVICE_SECRET),
//   12-byte IV, additional data = the upload id (jti), 16-byte tag,
//   value = base64url (IV || ciphertext || tag).

export const GRANT_ISSUER = "mulearn-api";
export const GRANT_AUDIENCE = "media-worker";

export const MEDIA_ID = /^med_[A-Za-z0-9]{22}$/;
export const UPLOAD_ID = /^upl_[A-Za-z0-9]{22}$/;
/** Shape of every key the backend makes: "<folder>/<uuid>.webp". */
export const STORAGE_KEY =
  /^[a-z0-9_-]+(\/[a-z0-9_-]+)*\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.webp$/;

/** Hard ceilings, whatever a grant says. */
export const MAX_GRANT_BYTES = 25 * 1024 * 1024;
export const MAX_GRANT_DIMENSION = 8192;

export interface UploadGrant {
  sub: string;
  /** The upload id; must match the URL. */
  jti: string;
  media_id: string;
  purpose: string;
  storage_key: string;
  max_bytes: number;
  max_dim: number;
  exp: number;
}

function b64urlToBytes(s: string): Uint8Array {
  if (!/^[A-Za-z0-9_-]*$/.test(s)) throw new Error("not base64url");
  const b64 = s.replace(/-/g, "+").replace(/_/g, "/").padEnd(Math.ceil(s.length / 4) * 4, "=");
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

function decodeJson(part: string): unknown {
  return JSON.parse(new TextDecoder().decode(b64urlToBytes(part)));
}

const IV_BYTES = 12;
const TAG_BYTES = 16;

// The secret is fixed for the life of the isolate; derive the AES key once.
let aesKeyCache: { secret: string; key: Promise<CryptoKey> } | null = null;

function storageKeyAesKey(secret: string): Promise<CryptoKey> {
  if (!aesKeyCache || aesKeyCache.secret !== secret) {
    const key = crypto.subtle
      .digest("SHA-256", new TextEncoder().encode(`media-grant-key-v1:${secret}`))
      .then((raw) => crypto.subtle.importKey("raw", raw, { name: "AES-GCM" }, false, ["decrypt"]));
    key.catch(() => {
      if (aesKeyCache?.key === key) aesKeyCache = null;
    });
    aesKeyCache = { secret, key };
  }
  return aesKeyCache.key;
}

/** Decrypt storage_key_enc; null if it was changed, made with another secret or for another upload. */
async function decryptStorageKey(value: string, uploadId: string, secret: string): Promise<string | null> {
  try {
    const raw = b64urlToBytes(value);
    if (raw.length <= IV_BYTES + TAG_BYTES) return null;
    const plain = await crypto.subtle.decrypt(
      { name: "AES-GCM", iv: raw.subarray(0, IV_BYTES), additionalData: new TextEncoder().encode(uploadId), tagLength: 128 },
      await storageKeyAesKey(secret),
      raw.subarray(IV_BYTES),
    );
    return new TextDecoder().decode(plain);
  } catch {
    return null;
  }
}

// Keys are fixed for the life of the isolate; import each one once.
const imported = new Map<string, Promise<CryptoKey>>();

function verifyKey(kid: string, jwk: JsonWebKey): Promise<CryptoKey> {
  const cacheKey = `${kid}:${jwk.x}:${jwk.y}`;
  let key = imported.get(cacheKey);
  if (!key) {
    key = crypto.subtle.importKey("jwk", jwk, { name: "ECDSA", namedCurve: "P-256" }, false, ["verify"]);
    key.catch(() => imported.delete(cacheKey)); // do not keep a failed import
    imported.set(cacheKey, key);
  }
  return key;
}

const isPositiveInt = (v: unknown, max: number): v is number =>
  typeof v === "number" && Number.isInteger(v) && v > 0 && v <= max;

/**
 * Returns the grant (with the decrypted storage key) if `token` is a valid,
 * unexpired upload grant signed by one of `keys`; otherwise null. Never throws.
 */
export async function verifyGrant(
  token: string,
  keys: Map<string, JsonWebKey>,
  serviceSecret: string,
  nowSeconds: number = Math.floor(Date.now() / 1000),
): Promise<UploadGrant | null> {
  try {
    const parts = token.split(".");
    if (parts.length !== 3) return null;
    const [h, p, s] = parts;

    const header = decodeJson(h) as { alg?: unknown; kid?: unknown };
    if (header?.alg !== "ES256" || typeof header.kid !== "string") return null;
    const jwk = keys.get(header.kid);
    if (!jwk) return null;

    const signature = b64urlToBytes(s);
    if (signature.length !== 64) return null; // JWS ES256 = raw r || s
    const ok = await crypto.subtle.verify(
      { name: "ECDSA", hash: "SHA-256" },
      await verifyKey(header.kid, jwk),
      signature,
      new TextEncoder().encode(`${h}.${p}`),
    );
    if (!ok) return null;

    const c = decodeJson(p) as Record<string, unknown>;
    if (!c || typeof c !== "object") return null;
    const audOk = c.aud === GRANT_AUDIENCE || (Array.isArray(c.aud) && c.aud.includes(GRANT_AUDIENCE));
    if (c.iss !== GRANT_ISSUER || !audOk) return null;
    if (typeof c.exp !== "number" || c.exp <= nowSeconds) return null;
    if (
      typeof c.sub !== "string" || c.sub === "" ||
      typeof c.jti !== "string" || !UPLOAD_ID.test(c.jti) ||
      typeof c.media_id !== "string" || !MEDIA_ID.test(c.media_id) ||
      typeof c.purpose !== "string" || c.purpose === "" ||
      typeof c.storage_key_enc !== "string" ||
      !isPositiveInt(c.max_bytes, MAX_GRANT_BYTES) ||
      !isPositiveInt(c.max_dim, MAX_GRANT_DIMENSION)
    ) return null;

    const storageKey = await decryptStorageKey(c.storage_key_enc, c.jti, serviceSecret);
    if (!storageKey || !STORAGE_KEY.test(storageKey)) return null;

    return {
      sub: c.sub, jti: c.jti, media_id: c.media_id, purpose: c.purpose,
      storage_key: storageKey, max_bytes: c.max_bytes, max_dim: c.max_dim, exp: c.exp,
    };
  } catch {
    return null;
  }
}
