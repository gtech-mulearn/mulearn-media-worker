// mulearn-media-worker: stores and serves images for the mulearn backend.
//
//   PUT  /v1/uploads/<upload_id>        upload one image with a backend-signed grant (src/upload.ts)
//   GET  /v1/media/<media_id>           show a public image (src/serve.ts)
//   POST /internal/media/...            backend-only calls (src/internal.ts)
//
// The backend decides who may upload what and where it is stored; this worker
// checks the bytes, converts them and is the only thing that can read or write
// the private R2 bucket. See README.md.
import { ConfigError, getConfig, parseOrigins, type Config } from "./config";
import { corsHeaders, fail } from "./http";
import { handleInternal } from "./internal";
import { serveMedia } from "./serve";
import type { Env } from "./types";
import { handleUpload } from "./upload";

export default {
  async fetch(request: Request, env: Env, ctx?: ExecutionContext): Promise<Response> {
    const origin = request.headers.get("Origin");

    let cfg: Config;
    try {
      cfg = getConfig(env);
    } catch (e) {
      // Log which setting is wrong (never its value); keep the response generic.
      console.error("Config error:", e instanceof ConfigError ? e.message : e);
      // Still send CORS headers when ALLOWED_ORIGINS itself is readable, so the
      // browser shows this error instead of a generic CORS failure.
      let cors: Record<string, string> = {};
      try {
        cors = corsHeaders(origin, parseOrigins(env));
      } catch {
        // ALLOWED_ORIGINS is the broken setting; nothing more we can do.
      }
      if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: cors });
      return fail(500, "server_misconfigured", "Server is not configured correctly", cors);
    }

    const url = new URL(request.url);
    const path = url.pathname;

    const media = path.match(/^\/v1\/media\/([^/]+)$/);
    if (media) return serveMedia(request, url, media[1], env, cfg, ctx);

    if (path.startsWith("/internal/")) return handleInternal(request, url, env, cfg);

    const cors = corsHeaders(origin, cfg.allowedOrigins);
    const upload = path.match(/^\/v1\/uploads\/([^/]+)$/);
    if (upload) {
      if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: cors });
      return handleUpload(request, upload[1], env, cfg, cors);
    }
    return fail(404, "not_found", "Not found", cors);
  },
};
