// Calls from the worker to the backend (api/media/views.py), authenticated with
// the shared MEDIA_SERVICE_SECRET in the X-Media-Service-Key header.
import type { Config } from "./config";

export type FetchLike = (input: string, init: RequestInit) => Promise<Response>;
export type SleepLike = (ms: number) => Promise<void>;

// Requests without a User-Agent are blocked by Cloudflare's Browser Integrity
// Check when the backend's domain is behind Cloudflare.
const USER_AGENT = "mulearn-media-worker";

const COMPLETE_TIMEOUT_MS = 8_000;
const RESOLVE_TIMEOUT_MS = 5_000;
/** Waits before the 2nd, 3rd and 4th try of the upload-complete call. */
export const COMPLETE_RETRY_DELAYS_MS = [500, 1500, 4000];

const sleep: SleepLike = (ms) => new Promise((r) => setTimeout(r, ms));

export interface CompleteBody {
  media_id: string;
  storage_key: string;
  mime_type: string;
  size_bytes: number;
  width: number;
  height: number;
  etag: string;
}

export type CompleteResult =
  | { ok: true }
  /** The backend refused for good (unknown/expired upload); retrying will not help. */
  | { ok: false; rejected: true; status: number; body: string }
  /** The backend could not be reached or kept failing. */
  | { ok: false; rejected: false; detail: string };

/**
 * Tell the backend the image is stored. Retries network errors and 5xx; a 4xx
 * is final. The backend call is idempotent, so a retry after a lost reply is safe.
 */
export async function reportComplete(
  cfg: Config,
  uploadId: string,
  body: CompleteBody,
  doFetch: FetchLike = fetch,
  wait: SleepLike = sleep,
): Promise<CompleteResult> {
  let detail = "";
  for (let attempt = 0; attempt <= COMPLETE_RETRY_DELAYS_MS.length; attempt++) {
    if (attempt > 0) await wait(COMPLETE_RETRY_DELAYS_MS[attempt - 1]);
    try {
      const res = await doFetch(`${cfg.backendUrl}/api/v1/media/internal/uploads/${uploadId}/complete/`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Media-Service-Key": cfg.serviceSecret,
          "User-Agent": USER_AGENT,
        },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(COMPLETE_TIMEOUT_MS),
      });
      if (res.ok) return { ok: true };
      if (res.status < 500) {
        // Kept short and on one line: enough to tell a backend answer from a proxy/WAF page.
        const body = (await res.text().catch(() => "")).replace(/\s+/g, " ").slice(0, 200);
        return { ok: false, rejected: true, status: res.status, body };
      }
      detail = `HTTP ${res.status}`;
    } catch (e) {
      detail = e instanceof Error ? e.message : String(e);
    }
  }
  return { ok: false, rejected: false, detail };
}

export interface ResolvedMedia {
  storage_key: string;
  mime_type: string | null;
}

/**
 * Where to read a public image from. null = the backend says it is not a
 * public, attached image (404). Throws when the backend cannot answer.
 */
export async function resolveMedia(cfg: Config, mediaId: string, doFetch: FetchLike = fetch): Promise<ResolvedMedia | null> {
  const res = await doFetch(`${cfg.backendUrl}/api/v1/media/internal/${mediaId}/resolve/`, {
    method: "GET",
    headers: { "X-Media-Service-Key": cfg.serviceSecret, "User-Agent": USER_AGENT },
    signal: AbortSignal.timeout(RESOLVE_TIMEOUT_MS),
  });
  if (res.status === 404) return null;
  if (!res.ok) throw new Error(`backend answered HTTP ${res.status}`);
  const body = (await res.json()) as Record<string, unknown> | null;
  // The backend wraps the fields in its usual envelope ({"response": {...}});
  // the older flat shape is still accepted.
  const inner = body && typeof body.response === "object" && body.response !== null ? body.response : body;
  const data = (inner ?? {}) as Record<string, unknown>;
  if (data.status !== "ATTACHED" || data.visibility !== "PUBLIC" || typeof data.storage_key !== "string") {
    return null;
  }
  return { storage_key: data.storage_key, mime_type: typeof data.mime_type === "string" ? data.mime_type : null };
}
