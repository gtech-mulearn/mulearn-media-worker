import { describe, expect, it } from "vitest";
import { verifyGrant } from "../src/grant";
import { sniffImage } from "../src/sniff";
import { CLAIMS, SERVICE_SECRET, STORAGE_KEY, TOKEN } from "./grant-vector";
import { encryptStorageKey, keyMap, signGrant } from "./helpers";

describe("verifyGrant", () => {
  it("accepts the token made by the backend (shared test vector)", async () => {
    const g = await verifyGrant(TOKEN, keyMap(), SERVICE_SECRET);
    expect(g).toMatchObject({
      jti: CLAIMS.jti, media_id: CLAIMS.media_id, storage_key: STORAGE_KEY,
      max_bytes: CLAIMS.max_bytes, max_dim: CLAIMS.max_dim, sub: CLAIMS.sub,
    });
  });

  it("accepts a fresh grant signed here", async () => {
    expect(await verifyGrant(await signGrant(), keyMap(), SERVICE_SECRET)).not.toBeNull();
  });

  it("rejects expired, wrong issuer/audience, unknown kid, other algorithms", async () => {
    const now = Math.floor(Date.now() / 1000);
    for (const t of [
      await signGrant({ exp: now - 1 }),
      await signGrant({ exp: undefined }),
      await signGrant({ iss: "someone-else" }),
      await signGrant({ aud: "other-service" }),
      await signGrant({}, { kid: "unknown" }),
      await signGrant({}, { alg: "HS256" }),
      await signGrant({}, { alg: "none" }),
    ]) {
      expect(await verifyGrant(t, keyMap(), SERVICE_SECRET)).toBeNull();
    }
  });

  it("rejects a grant signed with another key", async () => {
    const other = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign"]);
    const jwk = (await crypto.subtle.exportKey("jwk", (other as CryptoKeyPair).privateKey)) as JsonWebKey;
    expect(await verifyGrant(await signGrant({}, {}, jwk), keyMap(), SERVICE_SECRET)).toBeNull();
  });

  it("rejects a tampered payload", async () => {
    const [h, , s] = (await signGrant()).split(".");
    const evil = btoa(JSON.stringify({ ...CLAIMS, max_bytes: 25 * 1024 * 1024 }))
      .replace(/=+$/, "").replace(/\+/g, "-").replace(/\//g, "_");
    expect(await verifyGrant(`${h}.${evil}.${s}`, keyMap(), SERVICE_SECRET)).toBeNull();
  });

  it("rejects bad claim values even when signed", async () => {
    for (const c of [
      { storage_key: "../etc/passwd" },
      { storage_key: "interest_group/cover/not-a-uuid.webp" },
      { storage_key: "interest_group/cover/7f3c9e2a-1b4d-4c8e-9a10-5d2e6b7c8f90.png" },
      { media_id: "med_short" },
      { jti: "upl_" },
      { max_bytes: 0 },
      { max_bytes: 100 * 1024 * 1024 },
      { max_dim: 10000 },
      { sub: "" },
    ]) {
      expect(await verifyGrant(await signGrant(c), keyMap(), SERVICE_SECRET), JSON.stringify(c)).toBeNull();
    }
  });

  it("the token does not show the storage path", () => {
    const payload = atob(TOKEN.split(".")[1].replace(/-/g, "+").replace(/_/g, "/"));
    expect(payload).not.toContain("interest_group");
    expect(payload).not.toContain("storage_key\"");
  });

  it("rejects an encrypted key made with another secret or for another upload", async () => {
    const otherSecret = await encryptStorageKey(STORAGE_KEY, CLAIMS.jti, "x".repeat(40));
    expect(await verifyGrant(await signGrant({ storage_key_enc: otherSecret }), keyMap(), SERVICE_SECRET)).toBeNull();
    const otherUpload = await encryptStorageKey(STORAGE_KEY, "upl_" + "Z".repeat(22));
    expect(await verifyGrant(await signGrant({ storage_key_enc: otherUpload }), keyMap(), SERVICE_SECRET)).toBeNull();
    expect(await verifyGrant(await signGrant({ storage_key_enc: "AAAA" }), keyMap(), SERVICE_SECRET)).toBeNull();
    expect(await verifyGrant(await signGrant({ storage_key_enc: undefined }), keyMap(), SERVICE_SECRET)).toBeNull();
  });

  it("rejects the right grant checked with the wrong service secret", async () => {
    expect(await verifyGrant(TOKEN, keyMap(), "y".repeat(40))).toBeNull();
  });

  it("rejects garbage", async () => {
    for (const t of ["", "a.b.c", "nope", `${TOKEN}x`, TOKEN.split(".").slice(0, 2).join(".")]) {
      expect(await verifyGrant(t, keyMap(), SERVICE_SECRET)).toBeNull();
    }
  });
});

describe("sniffImage", () => {
  it("knows JPEG, PNG and WebP and nothing else", () => {
    expect(sniffImage(new Uint8Array([0xff, 0xd8, 0xff]))).toBe("jpeg");
    expect(sniffImage(new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))).toBe("png");
    expect(sniffImage(new TextEncoder().encode("RIFF\0\0\0\0WEBP"))).toBe("webp");
    expect(sniffImage(new TextEncoder().encode("GIF89a"))).toBeNull();
    expect(sniffImage(new TextEncoder().encode("<svg xmlns="))).toBeNull();
    expect(sniffImage(new TextEncoder().encode("<html><body>"))).toBeNull();
  });
});
