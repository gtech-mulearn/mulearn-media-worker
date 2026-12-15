// Shared test vector for upload grants (TEST ONLY).
//
// A grant made by the backend's signing code (mulearnbackend
// utils/tests/media_grant_vector.py holds the same parts), with a key pair made
// only for this. The private key is not kept anywhere; only its public half is
// here, so this cannot sign anything. The worker test checks it accepts this
// backend-made grant, so a format change on either side breaks a test.
//
// The token is kept as its parts (the exact header and payload JSON that were
// signed, and the signature) and put together by TOKEN below.

export const KEY_ID = "test-key-1";

/** Public half of the key that signed the vector, as GRANT_PUBLIC_KEYS lists it. */
export const PUBLIC_JWK = {"kty": "EC", "crv": "P-256", "x": "EXOy8wfi9e3Gz-gQipvWeVpH3d6blc0_2_3FDAnu-38", "y": "t1XeCcczcA8VVSQ98jrxKCVsUaUFIfVBB-qB9JUJJR8", "kid": "test-key-1"};

/** MEDIA_SERVICE_SECRET that encrypted storage_key_enc. */
export const SERVICE_SECRET = "ssssssssssssssssssssssssssssssssssssssss";

/** What storage_key_enc decrypts to. */
export const STORAGE_KEY = "interest_group/cover/7f3c9e2a-1b4d-4c8e-9a10-5d2e6b7c8f90.webp";

/** The exact JSON text that was signed. */
export const HEADER_JSON = "{\"alg\":\"ES256\",\"typ\":\"JWT\",\"kid\":\"test-key-1\"}";
export const PAYLOAD_JSON = "{\"iss\":\"mulearn-api\",\"aud\":\"media-worker\",\"sub\":\"test-user-1\",\"jti\":\"upl_TestUpload000000000001\",\"media_id\":\"med_TestMedia0000000000001\",\"purpose\":\"ig_cover\",\"storage_key_enc\":\"0l9Q4QSxe65g9wm0kvlFLsgcqskFxIaJKWHiCVbPseZhkARH4mTBZEYUnwGml68k6XUtFGDxYtwmuEHwRZkcgDRoHFKXc1vkTl2CXtPKVFaCdgWluuo7oY5F\",\"max_bytes\":5242880,\"max_dim\":2000,\"iat\":1796030000,\"exp\":4102444800}";
/** ES256 signature over the two parts above (raw r || s, base64url). */
export const SIGNATURE = "N4BHqBXAmz2-0DM5_p3XNDKfg5hbr4PRnHbe3HPyAYRCHNcUobKkrCb-hM49P9tvXWH40zwH78KDYt5FUdIbHQ";

export const CLAIMS = {
  "iss": "mulearn-api",
  "aud": "media-worker",
  "sub": "test-user-1",
  "jti": "upl_TestUpload000000000001",
  "media_id": "med_TestMedia0000000000001",
  "purpose": "ig_cover",
  "storage_key_enc": "0l9Q4QSxe65g9wm0kvlFLsgcqskFxIaJKWHiCVbPseZhkARH4mTBZEYUnwGml68k6XUtFGDxYtwmuEHwRZkcgDRoHFKXc1vkTl2CXtPKVFaCdgWluuo7oY5F",
  "max_bytes": 5242880,
  "max_dim": 2000,
  "iat": 1796030000,
  "exp": 4102444800
};

const b64url = (text: string) =>
  btoa(String.fromCharCode(...new TextEncoder().encode(text))).replace(/=+$/, "").replace(/\+/g, "-").replace(/\//g, "_");

/** The backend-made grant as a JWT string. */
export const TOKEN = `${b64url(HEADER_JSON)}.${b64url(PAYLOAD_JSON)}.${SIGNATURE}`;
