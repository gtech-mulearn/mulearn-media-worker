// PUT /v1/uploads/<upload_id>  (Authorization: Bearer <upload grant>, body = raw image bytes)
//
// 1. check the grant (signed by the backend) and that it is for this upload
// 2. size: Content-Length first, then the real byte count while reading
// 3. real type from the first bytes (JPEG, PNG, WebP), then decode check + pixel limits
// 4. scale down to the grant's largest side, convert to WebP
// 5. write to the exact R2 key in the grant, never over an existing object
// 6. tell the backend (retried); only then answer the browser
import { reportComplete, type FetchLike, type SleepLike } from "./backend";
import type { Config } from "./config";
import { verifyGrant, type UploadGrant } from "./grant";
import { errorSummary, fail, json } from "./http";
import { sniffImage } from "./sniff";
import type { Env } from "./types";

/** Largest side and total pixels of an input image, so decoding stays within memory. */
export const MAX_INPUT_SIDE = 8192;
export const MAX_INPUT_PIXELS = 40_000_000;

// Cloudflare Images error codes that mean "the uploaded file is the problem":
//   9412  input is not an image, 9520  unsupported image type.
// Any other Images error is treated as a service problem (502, safe to retry).
// Local `wrangler dev` reports a corrupt file as the generic 9523 (shows as 502).
const IMAGES_INPUT_ERRORS = new Set([9412, 9520]);

class TooLarge extends Error {}

function imagesErrorCode(e: unknown): number | undefined {
  const code = (e as { code?: unknown } | null)?.code;
  return typeof code === "number" ? code : undefined;
}

/** Read the whole body, stopping as soon as it passes `max` bytes. */
async function readCapped(body: ReadableStream<Uint8Array>, max: number): Promise<Uint8Array> {
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > max) {
      await reader.cancel().catch(() => {});
      throw new TooLarge();
    }
    chunks.push(value);
  }
  const out = new Uint8Array(total);
  let at = 0;
  for (const c of chunks) {
    out.set(c, at);
    at += c.byteLength;
  }
  return out;
}

const asStream = (bytes: Uint8Array) => new Response(bytes).body as ReadableStream<Uint8Array>;

function imageError(e: unknown, cors: Record<string, string>): Response {
  if (IMAGES_INPUT_ERRORS.has(imagesErrorCode(e) ?? -1)) {
    console.warn("Images rejected input:", errorSummary(e));
    return fail(415, "invalid_image", "Could not read this image", cors);
  }
  console.error("Images failed:", errorSummary(e));
  return fail(502, "image_service_error", "Image service is unavailable, try again", cors);
}

export interface UploadDeps {
  fetch?: FetchLike;
  sleep?: SleepLike;
}

export async function handleUpload(
  request: Request,
  uploadId: string,
  env: Env,
  cfg: Config,
  cors: Record<string, string>,
  deps: UploadDeps = {},
): Promise<Response> {
  if (request.method !== "PUT") return fail(405, "method_not_allowed", "Use PUT", { ...cors, Allow: "PUT, OPTIONS" });

  // 1. Grant.
  const auth = request.headers.get("Authorization") ?? "";
  const bearer = auth.startsWith("Bearer ") ? auth.slice(7).trim() : "";
  const grant: UploadGrant | null = bearer ? await verifyGrant(bearer, cfg.grantKeys, cfg.serviceSecret) : null;
  if (!grant) return fail(401, "unauthorized", "Invalid or expired upload token", cors);
  if (grant.jti !== uploadId) return fail(403, "wrong_upload", "This token is for another upload", cors);

  // Already stored by an earlier try of this same upload (e.g. the backend was
  // down last time): only report it again. Any other object at the key: refuse.
  let existing: R2Object | null;
  try {
    existing = await env.BUCKET.head(grant.storage_key);
  } catch (e) {
    console.error("R2 head failed:", errorSummary(e));
    return fail(500, "storage_error", "Could not store the image", cors);
  }
  if (existing) {
    const meta = existing.customMetadata ?? {};
    if (meta.upload_id !== grant.jti) {
      return fail(409, "already_uploaded", "This upload was already done. Request a new upload", cors);
    }
    return finish(cfg, grant, cors, deps, {
      size: existing.size, etag: existing.httpEtag,
      width: Number(meta.width) || 0, height: Number(meta.height) || 0,
    });
  }

  // 2. Size, before and while reading.
  const lengthHeader = request.headers.get("Content-Length");
  const length = lengthHeader === null ? NaN : Number(lengthHeader);
  if (!Number.isFinite(length)) return fail(411, "length_required", "Content-Length header is required", cors);
  const mb = Math.round((grant.max_bytes / 1024 / 1024) * 10) / 10;
  if (length > grant.max_bytes) return fail(413, "too_large", `File larger than ${mb} MB`, cors);
  if (length === 0 || !request.body) return fail(400, "empty_file", "File is empty", cors);

  let input: Uint8Array;
  try {
    input = await readCapped(request.body, grant.max_bytes);
  } catch (e) {
    if (e instanceof TooLarge) return fail(413, "too_large", `File larger than ${mb} MB`, cors);
    return fail(400, "bad_request", "Could not read the upload", cors);
  }
  if (input.byteLength === 0) return fail(400, "empty_file", "File is empty", cors);

  // 3. Real type (magic bytes, not the filename or Content-Type), then decode + limits.
  const kind = sniffImage(input.subarray(0, 12));
  if (!kind) return fail(415, "unsupported_type", "Only JPEG, PNG or WebP images are allowed", cors);

  let width: number;
  let height: number;
  try {
    const info = (await env.IMAGES.info(asStream(input))) as { width?: number; height?: number };
    if (typeof info.width !== "number" || typeof info.height !== "number") {
      return fail(415, "invalid_image", "Could not read this image", cors);
    }
    ({ width, height } = info);
  } catch (e) {
    return imageError(e, cors);
  }
  if (width > MAX_INPUT_SIDE || height > MAX_INPUT_SIDE || width * height > MAX_INPUT_PIXELS) {
    return fail(422, "too_many_pixels", `Image is too large (max ${MAX_INPUT_SIDE}px per side, 40 megapixels)`, cors);
  }

  // 4. Resize (never upscale) and convert. Images also applies EXIF orientation
  //    and drops metadata such as GPS location.
  let out: Uint8Array;
  let outWidth: number;
  let outHeight: number;
  try {
    const result = await env.IMAGES
      .input(asStream(input))
      .transform({ width: grant.max_dim, height: grant.max_dim, fit: "scale-down" })
      .output({ format: "image/webp", quality: cfg.webpQuality });
    out = new Uint8Array(await result.response().arrayBuffer());
    const outInfo = (await env.IMAGES.info(asStream(out))) as { width?: number; height?: number };
    outWidth = outInfo.width ?? width;
    outHeight = outInfo.height ?? height;
  } catch (e) {
    return imageError(e, cors);
  }

  // 5. Store at the key the backend chose, never over an existing object.
  let stored: R2Object | null;
  try {
    stored = await env.BUCKET.put(grant.storage_key, out, {
      onlyIf: new Headers({ "If-None-Match": "*" }),
      httpMetadata: { contentType: "image/webp" },
      customMetadata: {
        media_id: grant.media_id, upload_id: grant.jti,
        width: String(outWidth), height: String(outHeight),
      },
    });
  } catch (e) {
    console.error("R2 put failed:", errorSummary(e));
    return fail(500, "storage_error", "Could not store the image", cors);
  }
  if (!stored) return fail(409, "already_uploaded", "This upload was already done. Request a new upload", cors);

  return finish(cfg, grant, cors, deps, {
    size: out.byteLength, etag: stored.httpEtag, width: outWidth, height: outHeight,
  });
}

/**
 * 6. Tell the backend, so the image can be attached, then answer the browser.
 * Until the backend knows, the upload stays PENDING and the backend's cleanup
 * deletes the object when it expires.
 */
async function finish(
  cfg: Config,
  grant: UploadGrant,
  cors: Record<string, string>,
  deps: UploadDeps,
  stored: { size: number; etag: string; width: number; height: number },
): Promise<Response> {
  const done = await reportComplete(
    cfg, grant.jti,
    {
      media_id: grant.media_id, storage_key: grant.storage_key, mime_type: "image/webp",
      size_bytes: stored.size, width: stored.width, height: stored.height, etag: stored.etag,
    },
    deps.fetch, deps.sleep,
  );
  if (!done.ok) {
    if (done.rejected) {
      console.warn(`Backend refused upload ${grant.jti}: HTTP ${done.status} ${done.body}`);
      return fail(409, "upload_not_accepted", "This upload can no longer be completed. Please upload again", cors);
    }
    console.error(`Upload ${grant.jti} stored but backend not told: ${done.detail}`);
    return fail(502, "backend_unavailable", "Could not finish the upload, please try again", cors);
  }

  return json(
    {
      media_id: grant.media_id,
      url: `${cfg.publicBaseUrl}/v1/media/${grant.media_id}`,
      width: stored.width,
      height: stored.height,
      size: stored.size,
    },
    200,
    cors,
  );
}
