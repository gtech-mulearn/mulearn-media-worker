import { afterEach, describe, expect, it, vi } from "vitest";
import { getConfig } from "../src/config";
import { handleUpload } from "../src/upload";
import worker from "../src/index";
import { CLAIMS, STORAGE_KEY } from "./grant-vector";
import { baseEnv, fakeBucket, fakeImages, JPEG, jsonResponse, ORIGIN, SERVICE_SECRET, signGrant } from "./helpers";

const UPLOAD_URL = `https://w.example/v1/uploads/${CLAIMS.jti}`;

function setup(opts: { size?: { width: number; height: number } } = {}) {
  const bucket = fakeBucket();
  const images = fakeImages(opts.size);
  const env = { ...baseEnv(), BUCKET: bucket, IMAGES: images } as any;
  const calls: { url: string; init: RequestInit }[] = [];
  const answers: (Response | Error)[] = [];
  const backend = vi.fn(async (url: string, init: RequestInit) => {
    calls.push({ url, init });
    const next = answers.shift() ?? jsonResponse({ media_id: CLAIMS.media_id, status: "READY" });
    if (next instanceof Error) throw next;
    return next;
  });
  vi.stubGlobal("fetch", backend);
  return { env, bucket, images, calls, answers, backend };
}

afterEach(() => vi.unstubAllGlobals());

async function put(env: any, o: { body?: Uint8Array; auth?: string; length?: string | null; url?: string } = {}) {
  const body = o.body ?? JPEG;
  const headers = new Headers({ Origin: ORIGIN, "Content-Type": "image/jpeg" });
  headers.set("Authorization", o.auth ?? `Bearer ${await signGrant()}`);
  if (o.length !== null) headers.set("Content-Length", o.length ?? String(body.byteLength));
  return worker.fetch(new Request(o.url ?? UPLOAD_URL, { method: "PUT", headers, body }), env);
}

async function directPut(env: any, sleep: (ms: number) => Promise<void>) {
  return handleUpload(
    new Request(UPLOAD_URL, {
      method: "PUT",
      body: JPEG,
      headers: { Authorization: `Bearer ${await signGrant()}`, "Content-Length": String(JPEG.byteLength) },
    }),
    CLAIMS.jti, env, getConfig(env), {}, { sleep },
  );
}

describe("PUT /v1/uploads/:id", () => {
  it("stores the image at the grant's key, tells the backend, returns the media url", async () => {
    const { env, bucket, images, calls } = setup();
    const res = await put(env);
    expect(res.status).toBe(200);
    expect(res.headers.get("Access-Control-Allow-Origin")).toBe(ORIGIN);
    const body = (await res.json()) as any;
    expect(body).toEqual({
      media_id: CLAIMS.media_id,
      url: `https://media.example/v1/media/${CLAIMS.media_id}`,
      width: 2000,
      height: 1333,
      size: 7,
    });
    expect([...bucket.objects.keys()]).toEqual([STORAGE_KEY]);
    expect(images.transform).toHaveBeenCalledWith({ width: 2000, height: 2000, fit: "scale-down" });

    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe(`https://api.example/api/v1/media/internal/uploads/${CLAIMS.jti}/complete/`);
    expect((calls[0].init.headers as Record<string, string>)["X-Media-Service-Key"]).toBe(SERVICE_SECRET);
    expect(JSON.parse(calls[0].init.body as string)).toMatchObject({
      media_id: CLAIMS.media_id,
      storage_key: STORAGE_KEY,
      mime_type: "image/webp",
      size_bytes: 7,
      width: 2000,
      height: 1333,
    });
  });

  it("answers CORS preflight", async () => {
    const { env } = setup();
    const res = await worker.fetch(new Request(UPLOAD_URL, { method: "OPTIONS", headers: { Origin: ORIGIN } }), env);
    expect(res.status).toBe(204);
    expect(res.headers.get("Access-Control-Allow-Methods")).toContain("PUT");
  });

  it("rejects missing, bad or other-upload tokens", async () => {
    const { env, bucket } = setup();
    expect((await put(env, { auth: "" })).status).toBe(401);
    expect((await put(env, { auth: "Bearer x.y.z" })).status).toBe(401);
    const other = await signGrant({ jti: "upl_" + "Z".repeat(22) });
    expect((await put(env, { auth: `Bearer ${other}` })).status).toBe(403);
    expect(bucket.put).not.toHaveBeenCalled();
  });

  it("checks size before and while reading", async () => {
    const { env, images } = setup();
    expect((await put(env, { length: null })).status).toBe(411);
    expect((await put(env, { length: String(CLAIMS.max_bytes + 1) })).status).toBe(413);
    // Content-Length claims a small file, but the body is bigger than the grant allows.
    const small = await signGrant({ max_bytes: 10 });
    const res = await put(env, { auth: `Bearer ${small}`, length: "5" });
    expect([400, 413]).toContain(res.status);
    expect(images.info).not.toHaveBeenCalled();
  });

  it("rejects non-images by their bytes, not their name or type", async () => {
    const { env } = setup();
    for (const text of ["<html><script>", "GIF89a......", '<svg xmlns="x">']) {
      const res = await put(env, { body: new TextEncoder().encode(text) });
      expect(res.status, text).toBe(415);
    }
  });

  it("rejects too many pixels before converting", async () => {
    const { env, images } = setup({ size: { width: 9000, height: 9000 } });
    expect((await put(env)).status).toBe(422);
    expect(images.transform).not.toHaveBeenCalled();
  });

  it("maps Images errors: bad input 415, service problem 502", async () => {
    const { env, images } = setup();
    images.info.mockRejectedValueOnce(Object.assign(new Error("x"), { code: 9412 }));
    expect((await put(env)).status).toBe(415);
    images.info.mockRejectedValueOnce(Object.assign(new Error("x"), { code: 9999 }));
    expect((await put(env)).status).toBe(502);
  });

  it("a replayed grant cannot overwrite another upload's object", async () => {
    const { env, bucket } = setup();
    bucket.objects.set(STORAGE_KEY, { body: new Uint8Array([1]), customMetadata: { upload_id: "upl_other" } });
    expect((await put(env)).status).toBe(409);
  });

  it("a retry of the same upload only reports it again", async () => {
    const { env, bucket, images, calls } = setup();
    expect((await put(env)).status).toBe(200);
    const res = await put(env);
    expect(res.status).toBe(200);
    expect(images.transform).toHaveBeenCalledTimes(1);
    expect(bucket.put).toHaveBeenCalledTimes(1);
    expect(calls).toHaveLength(2);
    expect(JSON.parse(calls[1].init.body as string)).toMatchObject({ width: 2000, height: 1333 });
  });

  it("a backend refusal is final; the browser is told to upload again", async () => {
    const { env, answers, calls } = setup();
    answers.push(jsonResponse({ error: "expired" }, 409));
    const res = await put(env);
    expect(res.status).toBe(409);
    expect(calls).toHaveLength(1);
  });
});

describe("completion retries", () => {
  it("retries network errors and 5xx, then succeeds", async () => {
    const { env, answers, calls } = setup();
    answers.push(new Error("network"), jsonResponse({}, 503));
    const waits: number[] = [];
    const res = await directPut(env, async (ms) => {
      waits.push(ms);
    });
    expect(res.status).toBe(200);
    expect(calls).toHaveLength(3);
    expect(waits).toEqual([500, 1500]);
  });

  it("gives up after 4 tries with 502", async () => {
    const { env, answers, calls } = setup();
    answers.push(...[1, 2, 3, 4].map(() => jsonResponse({}, 500)));
    const res = await directPut(env, async () => {});
    expect(res.status).toBe(502);
    expect(calls).toHaveLength(4);
  });
});
