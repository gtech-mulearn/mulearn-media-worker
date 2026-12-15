// Shared helpers for the worker tests: signing grants and fake bindings.
import { vi } from "vitest";
import { CLAIMS, KEY_ID, PUBLIC_JWK, SERVICE_SECRET, STORAGE_KEY } from "./grant-vector";

// A fresh key pair for grants the tests sign themselves (made per run, never stored).
export const TEST_KEY_ID = "test-run-key";
const testPair = (await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, [
  "sign",
  "verify",
])) as CryptoKeyPair;
export const TEST_PRIVATE_JWK = (await crypto.subtle.exportKey("jwk", testPair.privateKey)) as JsonWebKey;
const testPublic = (await crypto.subtle.exportKey("jwk", testPair.publicKey)) as JsonWebKey;
export const TEST_PUBLIC_JWK = { kty: "EC", crv: "P-256", x: testPublic.x, y: testPublic.y, kid: TEST_KEY_ID };

export { SERVICE_SECRET };
export const ORIGIN = "https://app.example";
export const JPEG = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0, 0, 0, 0, 0, 0, 0, 0, 1, 2, 3]);

const b64url = (bytes: Uint8Array) =>
  btoa(String.fromCharCode(...bytes)).replace(/=+$/, "").replace(/\+/g, "-").replace(/\//g, "_");
const enc = (o: unknown) => b64url(new TextEncoder().encode(JSON.stringify(o)));

/** Encrypt a storage key the way the backend does (utils/media_grants.encrypt_storage_key). */
export async function encryptStorageKey(storageKey: string, uploadId: string, secret = SERVICE_SECRET): Promise<string> {
  const raw = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(`media-grant-key-v1:${secret}`));
  const key = await crypto.subtle.importKey("raw", raw, { name: "AES-GCM" }, false, ["encrypt"]);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = new Uint8Array(
    await crypto.subtle.encrypt(
      { name: "AES-GCM", iv, additionalData: new TextEncoder().encode(uploadId) },
      key,
      new TextEncoder().encode(storageKey),
    ),
  );
  const out = new Uint8Array(iv.length + ct.length);
  out.set(iv);
  out.set(ct, iv.length);
  return b64url(out);
}

/**
 * Sign a grant with the test key. `claims` replace or remove (undefined) vector
 * claims. A plain `storage_key` override is encrypted into storage_key_enc for the
 * grant's jti, as the backend does; pass `storage_key_enc` to set it directly.
 */
export async function signGrant(
  claims: Record<string, unknown> = {},
  header: Record<string, unknown> = {},
  jwk: JsonWebKey = TEST_PRIVATE_JWK,
): Promise<string> {
  const now = Math.floor(Date.now() / 1000);
  const { storage_key, ...rest } = claims;
  const merged: Record<string, unknown> = { ...CLAIMS, exp: now + 300, ...rest };
  if (!("storage_key_enc" in rest)) {
    merged.storage_key_enc = await encryptStorageKey(String(storage_key ?? STORAGE_KEY), String(merged.jti));
  }
  const body = JSON.parse(JSON.stringify(merged));
  const h = enc({ alg: "ES256", typ: "JWT", kid: TEST_KEY_ID, ...header });
  const p = enc(body);
  const key = await crypto.subtle.importKey("jwk", jwk, { name: "ECDSA", namedCurve: "P-256" }, false, ["sign"]);
  const sig = new Uint8Array(
    await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, key, new TextEncoder().encode(`${h}.${p}`)),
  );
  return `${h}.${p}.${b64url(sig)}`;
}

/** Both public keys: the shared vector's and this run's test key. */
export function keyMap(): Map<string, JsonWebKey> {
  return new Map<string, JsonWebKey>([
    [KEY_ID, PUBLIC_JWK],
    [TEST_KEY_ID, TEST_PUBLIC_JWK],
  ]);
}

export function baseEnv(over: Record<string, unknown> = {}) {
  return {
    GRANT_PUBLIC_KEYS: JSON.stringify([PUBLIC_JWK, TEST_PUBLIC_JWK]),
    ALLOWED_ORIGINS: ORIGIN,
    PUBLIC_BASE_URL: "https://media.example",
    BACKEND_URL: "https://api.example",
    MEDIA_SERVICE_SECRET: SERVICE_SECRET,
    WEBP_QUALITY: 85,
    ...over,
  };
}

/** In-memory R2 bucket with just what the worker uses. */
export function fakeBucket() {
  const objects = new Map<string, { body: Uint8Array; customMetadata: Record<string, string>; contentType?: string }>();
  const meta = (key: string) => {
    const o = objects.get(key)!;
    return {
      key, size: o.body.byteLength, httpEtag: `"etag-${key.length}"`,
      customMetadata: o.customMetadata, httpMetadata: { contentType: o.contentType },
    };
  };
  const bucket = {
    objects,
    head: vi.fn(async (key: string) => (objects.has(key) ? meta(key) : null)),
    get: vi.fn(async (key: string) =>
      objects.has(key) ? { ...meta(key), body: new Response(objects.get(key)!.body).body } : null),
    put: vi.fn(async (key: string, value: Uint8Array, opts: any) => {
      if (objects.has(key)) return null; // onlyIf If-None-Match: *
      objects.set(key, {
        body: value, customMetadata: opts?.customMetadata ?? {}, contentType: opts?.httpMetadata?.contentType,
      });
      return meta(key);
    }),
    delete: vi.fn(async (keys: string | string[]) => {
      for (const k of Array.isArray(keys) ? keys : [keys]) objects.delete(k);
    }),
  };
  return bucket;
}

/** Fake Images binding: input dimensions come from `size`, output is scaled down. */
export function fakeImages(size = { width: 3000, height: 2000 }) {
  let lastDim = 0;
  const info = vi.fn(async (stream: ReadableStream) => {
    const bytes = new Uint8Array(await new Response(stream).arrayBuffer());
    if (bytes[0] === 0x52 && lastDim) {
      // our fake WebP output: report the scaled size
      const scale = Math.min(1, lastDim / Math.max(size.width, size.height));
      return { format: "image/webp", width: Math.round(size.width * scale), height: Math.round(size.height * scale) };
    }
    return { format: "image/jpeg", ...size };
  });
  const output = vi.fn(async () => ({
    response: () => new Response(new Uint8Array([0x52, 0x49, 0x46, 0x46, 9, 9, 9])),
  }));
  const transform = vi.fn((opts: { width: number }) => {
    lastDim = opts.width;
    return { output };
  });
  return { info, input: vi.fn(() => ({ transform })), transform, output };
}

export function jsonResponse(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}
