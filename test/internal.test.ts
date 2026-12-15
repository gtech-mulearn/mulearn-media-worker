import { afterEach, describe, expect, it, vi } from "vitest";
import worker from "../src/index";
import { CLAIMS, STORAGE_KEY } from "./grant-vector";
import { baseEnv, fakeBucket, fakeImages, SERVICE_SECRET } from "./helpers";

const KEY = STORAGE_KEY;

function setup() {
  const bucket = fakeBucket();
  bucket.objects.set(KEY, { body: new Uint8Array([1]), customMetadata: {} });
  const del = vi.fn(async () => true);
  vi.stubGlobal("caches", { default: { delete: del, match: vi.fn(), put: vi.fn() } });
  return { env: { ...baseEnv(), BUCKET: bucket, IMAGES: fakeImages() } as any, bucket, del };
}

afterEach(() => vi.unstubAllGlobals());

const post = (env: any, path: string, body: unknown, key: string | null = SERVICE_SECRET) =>
  worker.fetch(
    new Request(`https://w.example${path}`, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...(key === null ? {} : { "X-Media-Service-Key": key }) },
      body: JSON.stringify(body),
    }),
    env,
  );

describe("internal endpoints", () => {
  it("need the service key", async () => {
    const { env, bucket } = setup();
    for (const key of [null, "", "wrong", SERVICE_SECRET + "x"]) {
      expect((await post(env, "/internal/media/batch-delete", { keys: [KEY] }, key)).status).toBe(403);
    }
    expect(bucket.delete).not.toHaveBeenCalled();
  });

  it("batch-delete removes objects and answers the deleted keys", async () => {
    const { env, bucket, del } = setup();
    const missing = "interest_group/icon/11111111-2222-4333-8444-555555555555.webp";
    const res = await post(env, "/internal/media/batch-delete", { keys: [KEY, missing], media_ids: [CLAIMS.media_id] });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ deleted: [KEY, missing] });
    expect(bucket.objects.size).toBe(0);
    expect(del).toHaveBeenCalledTimes(2); // the image copy and the remembered not-found
  });

  it("batch-delete only accepts storage keys the backend makes", async () => {
    const { env, bucket } = setup();
    for (const keys of [[], ["../x"], ["interest_group/cover/x.webp"], "abc", Array(101).fill(KEY)]) {
      expect((await post(env, "/internal/media/batch-delete", { keys })).status).toBe(400);
    }
    expect(bucket.delete).not.toHaveBeenCalled();
  });

  it("invalidate drops the cached copy", async () => {
    const { env, del } = setup();
    expect((await post(env, `/internal/media/${CLAIMS.media_id}/invalidate`, {})).status).toBe(200);
    expect(del).toHaveBeenCalledTimes(2); // the image copy and the remembered not-found
    expect((await post(env, "/internal/media/nope/invalidate", {})).status).toBe(404);
  });
});
