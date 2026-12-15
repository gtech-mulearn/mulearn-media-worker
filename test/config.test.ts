import { describe, expect, it } from "vitest";
import worker from "../src/index";
import { ConfigError, loadConfig } from "../src/config";
import { PUBLIC_JWK } from "./grant-vector";
import { baseEnv, ORIGIN, TEST_PRIVATE_JWK } from "./helpers";

describe("config", () => {
  it("loads a valid environment", () => {
    const cfg = loadConfig(baseEnv({ WEBP_QUALITY: "80", BACKEND_URL: "https://api.example/" }));
    expect(cfg.grantKeys.get("test-key-1")).toMatchObject({ x: PUBLIC_JWK.x });
    expect(cfg.backendUrl).toBe("https://api.example");
    expect(cfg.webpQuality).toBe(80);
  });

  it("accepts {keys: [...]} and several keys for rotation", () => {
    const cfg = loadConfig(
      baseEnv({ GRANT_PUBLIC_KEYS: JSON.stringify({ keys: [PUBLIC_JWK, { ...PUBLIC_JWK, kid: "next" }] }) }),
    );
    expect([...cfg.grantKeys.keys()]).toEqual(["test-key-1", "next"]);
  });

  it.each([
    ["GRANT_PUBLIC_KEYS", undefined],
    ["GRANT_PUBLIC_KEYS", "not json"],
    ["GRANT_PUBLIC_KEYS", "[]"],
    ["GRANT_PUBLIC_KEYS", JSON.stringify([{ ...TEST_PRIVATE_JWK, kid: "k" }])], // a private key
    ["GRANT_PUBLIC_KEYS", JSON.stringify([{ ...PUBLIC_JWK, kid: undefined }])],
    ["GRANT_PUBLIC_KEYS", JSON.stringify([{ ...PUBLIC_JWK, crv: "P-384" }])],
    ["GRANT_PUBLIC_KEYS", JSON.stringify([PUBLIC_JWK, PUBLIC_JWK])],
    ["MEDIA_SERVICE_SECRET", "too-short"],
    ["BACKEND_URL", "ftp://x"],
    ["PUBLIC_BASE_URL", ""],
    ["WEBP_QUALITY", 0],
    ["ALLOWED_ORIGINS", ""],
  ])("rejects bad %s (%s)", (name, value) => {
    expect(() => loadConfig(baseEnv({ [name]: value }))).toThrow(ConfigError);
  });

  it("a broken config gives a generic 500 that still has CORS headers", async () => {
    const env = { ...baseEnv({ MEDIA_SERVICE_SECRET: "short" }), BUCKET: {}, IMAGES: {} } as any;
    const res = await worker.fetch(
      new Request("https://w.example/v1/uploads/x", { method: "PUT", headers: { Origin: ORIGIN } }),
      env,
    );
    expect(res.status).toBe(500);
    expect(res.headers.get("Access-Control-Allow-Origin")).toBe(ORIGIN);
    expect(JSON.stringify(await res.json())).not.toContain("MEDIA_SERVICE_SECRET");
  });
});
