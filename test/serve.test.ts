import { afterEach, describe, expect, it, vi } from "vitest";
import worker from "../src/index";
import { BROWSER_CACHE_CONTROL, NOT_FOUND_CACHE_SECONDS } from "../src/serve";
import { CLAIMS, STORAGE_KEY } from "./grant-vector";
import { baseEnv, fakeBucket, fakeImages, jsonResponse, SERVICE_SECRET } from "./helpers";

const ID = CLAIMS.media_id;
const KEY = STORAGE_KEY;

function setup(resolve: (url: string) => Response) {
  const bucket = fakeBucket();
  bucket.objects.set(KEY, { body: new Uint8Array([1, 2, 3]), customMetadata: {}, contentType: "image/webp" });
  const env = { ...baseEnv(), BUCKET: bucket, IMAGES: fakeImages() } as any;
  const backend = vi.fn(async (url: string, init: RequestInit) => {
    expect((init.headers as Record<string, string>)["X-Media-Service-Key"]).toBe(SERVICE_SECRET);
    return resolve(url);
  });
  vi.stubGlobal("fetch", backend);
  // A small stand-in for Cloudflare's edge cache.
  const store = new Map<string, Response>();
  vi.stubGlobal("caches", {
    default: {
      match: vi.fn(async (r: Request) => store.get(r.url)?.clone()),
      put: vi.fn(async (r: Request, res: Response) => void store.set(r.url, res)),
      delete: vi.fn(async (r: Request) => store.delete(r.url)),
    },
  });
  return { env, bucket, backend, store };
}

afterEach(() => vi.unstubAllGlobals());

const attached = () =>
  jsonResponse({ media_id: ID, storage_key: KEY, status: "ATTACHED", visibility: "PUBLIC", mime_type: "image/webp" });
const get = (env: any, path = `/v1/media/${ID}`, method = "GET") =>
  worker.fetch(new Request(`https://media.example${path}`, { method }), env);

describe("GET /v1/media/:id", () => {
  it("streams an attached public image with long browser caching", async () => {
    const { env, backend } = setup(() => attached());
    const res = await get(env);
    expect(res.status).toBe(200);
    expect(new Uint8Array(await res.arrayBuffer())).toEqual(new Uint8Array([1, 2, 3]));
    expect(res.headers.get("Content-Type")).toBe("image/webp");
    expect(res.headers.get("Cache-Control")).toBe(BROWSER_CACHE_CONTROL);
    expect(res.headers.get("X-Content-Type-Options")).toBe("nosniff");
    expect(backend.mock.calls[0][0]).toBe(`https://api.example/api/v1/media/internal/${ID}/resolve/`);
  });

  it("reads the backend's {response: {...}} envelope", async () => {
    const { env } = setup(() =>
      jsonResponse({
        hasError: false, statusCode: 200, message: { general: [] },
        response: { media_id: ID, storage_key: KEY, status: "ATTACHED", visibility: "PUBLIC", mime_type: "image/webp" },
      }),
    );
    const res = await get(env);
    expect(res.status).toBe(200);
    expect(res.headers.get("Content-Type")).toBe("image/webp");
  });

  it("the second view comes from the edge cache (no backend, no R2)", async () => {
    const { env, backend, bucket } = setup(() => attached());
    await (await get(env)).arrayBuffer();
    const res = await get(env, `/v1/media/${ID}?bust=1`);
    expect(res.status).toBe(200);
    expect(res.headers.get("Cache-Control")).toBe(BROWSER_CACHE_CONTROL);
    expect(backend).toHaveBeenCalledTimes(1);
    expect(bucket.get).toHaveBeenCalledTimes(1);
  });

  it("404 for unknown, unattached or private images", async () => {
    for (const answer of [
      () => jsonResponse({ error: "Not found" }, 404),
      () => jsonResponse({ storage_key: KEY, status: "READY", visibility: "PUBLIC" }),
      () => jsonResponse({ storage_key: KEY, status: "ATTACHED", visibility: "PRIVATE" }),
      () => jsonResponse({ storage_key: "../../secret", status: "ATTACHED", visibility: "PUBLIC" }),
    ]) {
      const { env } = setup(answer);
      expect((await get(env)).status).toBe(404);
      vi.unstubAllGlobals();
    }
  });

  it("404 for bad ids without asking the backend", async () => {
    const { env, backend } = setup(() => attached());
    expect((await get(env, "/v1/media/med_bad")).status).toBe(404);
    expect((await get(env, `/v1/media/${encodeURIComponent(KEY)}`)).status).toBe(404);
    expect(backend).not.toHaveBeenCalled();
  });

  it("502 (not cached) when the backend is down", async () => {
    const { env } = setup(() => jsonResponse({}, 500));
    const res = await get(env);
    expect(res.status).toBe(502);
    expect(res.headers.get("Cache-Control")).toBe("no-store");
  });

  it("HEAD has headers but no body; POST is refused", async () => {
    const { env } = setup(() => attached());
    const head = await get(env, `/v1/media/${ID}`, "HEAD");
    expect(head.status).toBe(200);
    expect(head.headers.get("Content-Length")).toBe("3");
    expect((await get(env, `/v1/media/${ID}`, "POST")).status).toBe(405);
  });

  it("remembers a not-found answer briefly, so repeats do not reach the backend", async () => {
    const { env, backend, store } = setup(() => jsonResponse({ error: "Not found" }, 404));
    expect((await get(env)).status).toBe(404);
    expect((await get(env)).status).toBe(404);
    expect((await get(env, `/v1/media/${ID}?x=1`)).status).toBe(404);
    expect(backend).toHaveBeenCalledTimes(1);
    const marker = store.get(`https://media.example/__not-found/v1/media/${ID}`);
    expect(marker?.headers.get("Cache-Control")).toBe(`public, max-age=${NOT_FOUND_CACHE_SECONDS}`);
    // The browser itself is never told to cache a 404.
    expect((await get(env)).headers.get("Cache-Control")).toBe("no-store");
  });

  it("does not remember a backend outage", async () => {
    const { env, backend } = setup(() => jsonResponse({}, 500));
    expect((await get(env)).status).toBe(502);
    expect((await get(env)).status).toBe(502);
    expect(backend).toHaveBeenCalledTimes(2);
  });

  it("invalidate clears a remembered not-found, so a just-attached image shows", async () => {
    let attachedNow = false;
    const { env, backend } = setup(() => (attachedNow ? attached() : jsonResponse({ error: "Not found" }, 404)));
    expect((await get(env)).status).toBe(404);
    attachedNow = true;
    const inv = await worker.fetch(
      new Request(`https://media.example/internal/media/${ID}/invalidate`, {
        method: "POST",
        headers: { "X-Media-Service-Key": SERVICE_SECRET },
      }),
      env,
    );
    expect(inv.status).toBe(200);
    expect((await get(env)).status).toBe(200);
    expect(backend).toHaveBeenCalledTimes(2);
  });
});
