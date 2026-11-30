// Endpoints only the backend calls (X-Media-Service-Key = MEDIA_SERVICE_SECRET).
//
// POST /internal/media/batch-delete  {"keys": [...], "media_ids": [...]?}
//   Deletes R2 objects the backend no longer uses (its media cleanup task).
//   Answers {"deleted": [...keys]}; the backend removes only those rows.
// POST /internal/media/<media_id>/invalidate
//   Drops the edge cache copy of one image, and any remembered "not found"
//   answer for it (at this location).
import type { Config } from "./config";
import { MEDIA_ID, STORAGE_KEY } from "./grant";
import { errorSummary, fail, json, safeEqual } from "./http";
import { cacheKey, edgeCache, notFoundCacheKey } from "./serve";
import type { Env } from "./types";

export const MAX_DELETE_KEYS = 100;

function authorized(request: Request, cfg: Config): boolean {
  return safeEqual(request.headers.get("X-Media-Service-Key") ?? "", cfg.serviceSecret);
}

async function dropFromCache(origin: string, mediaIds: string[]): Promise<void> {
  const cache = edgeCache();
  if (!cache) return;
  await Promise.all(
    mediaIds
      .filter((id) => MEDIA_ID.test(id))
      .flatMap((id) => [cacheKey(origin, id), notFoundCacheKey(origin, id)])
      .map((key) => cache.delete(key).catch(() => false)),
  );
}

export async function handleInternal(request: Request, url: URL, env: Env, cfg: Config): Promise<Response> {
  if (!authorized(request, cfg)) return fail(403, "forbidden", "Forbidden");
  if (request.method !== "POST") return fail(405, "method_not_allowed", "Use POST");

  if (url.pathname === "/internal/media/batch-delete") {
    let body: { keys?: unknown; media_ids?: unknown };
    try {
      body = await request.json();
    } catch {
      return fail(400, "bad_request", "Expected JSON");
    }
    const keys = body?.keys;
    if (
      !Array.isArray(keys) || keys.length === 0 || keys.length > MAX_DELETE_KEYS ||
      !keys.every((k) => typeof k === "string" && STORAGE_KEY.test(k))
    ) {
      return fail(400, "bad_keys", `'keys' must be 1 to ${MAX_DELETE_KEYS} storage keys`);
    }
    try {
      await env.BUCKET.delete(keys as string[]); // deleting a missing key is not an error
    } catch (e) {
      console.error("R2 delete failed:", errorSummary(e));
      return fail(502, "storage_error", "Could not delete");
    }
    if (Array.isArray(body.media_ids)) {
      await dropFromCache(url.origin, body.media_ids.filter((m): m is string => typeof m === "string"));
    }
    console.log(`Deleted ${keys.length} object(s)`);
    return json({ deleted: keys }, 200);
  }

  const m = url.pathname.match(/^\/internal\/media\/([^/]+)\/invalidate$/);
  if (m && MEDIA_ID.test(m[1])) {
    await dropFromCache(url.origin, [m[1]]);
    return json({ ok: true }, 200);
  }
  return fail(404, "not_found", "Not found");
}
