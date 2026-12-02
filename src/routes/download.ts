/**
 * Personal API-key endpoints
 *
 *   GET /download?url=<video id or URL>&type=audio|video&api_key=KEY[&filename=]
 *   GET /usage?api_key=KEY
 *
 * This is the only way to download media over HTTP.
 */
import { json, corsHeaders } from "../helpers/response.ts";
import { authenticate, getQuota, KEY_TTL_DAYS, refundQuota, reserveQuota } from "../services/api-keys.ts";
import { checkUser } from "../services/guard.ts";
import { noteRequest } from "../services/stats.ts";
import { type MediaType, parseVideoId, serveMedia } from "../services/media.ts";

function apiKeyFrom(req: Request, params: URLSearchParams): string | null {
  return params.get("api_key") || req.headers.get("x-api-key");
}

function fail(
  startedAt: number,
  status: number,
  code: string,
  error: string,
  extra: Record<string, unknown> = {},
  headers: Record<string, string> = {},
): Response {
  const res = json({ error, code, ...extra, took_ms: Date.now() - startedAt }, status);
  for (const [k, v] of Object.entries(headers)) res.headers.set(k, v);
  return res;
}

export async function handleDownloadRoute(req: Request, params: URLSearchParams, ip: string): Promise<Response> {
  const startedAt = Date.now();
  if (req.method !== "GET") return fail(startedAt, 405, "method_not_allowed", "Method not allowed");

  // 1) API key (checked first so nobody can probe the endpoint without one)
  const auth = await authenticate(apiKeyFrom(req, params), ip);
  if (!auth.ok) {
    return fail(
      startedAt,
      auth.status,
      auth.code,
      auth.error,
      auth.expiredAt ? { expired_at: auth.expiredAt.toISOString() } : {},
      auth.retryAfter ? { "Retry-After": String(auth.retryAfter) } : {},
    );
  }

  // 2) Input
  const input = params.get("url") || params.get("id");
  if (!input) return fail(startedAt, 400, "missing_url", "Missing url (YouTube video ID or URL)");
  const id = parseVideoId(input);
  if (!id) return fail(startedAt, 400, "invalid_url", "Invalid YouTube video ID or URL");
  const type = (params.get("type") || "audio").toLowerCase();
  if (type !== "audio" && type !== "video") {
    return fail(startedAt, 400, "invalid_type", "type must be audio or video");
  }

  // 2b) Abuse guard: per-user rate limit (owner is never limited)
  const gate = checkUser(auth.userId, ip);
  if (!gate.ok) {
    return fail(startedAt, gate.status, gate.code, gate.error, {}, { "Retry-After": String(gate.retryAfter) });
  }

  // 3) Daily quota (owner is unlimited)
  const quota = await reserveQuota(auth.userId);
  if (!quota.ok) {
    return fail(
      startedAt,
      429,
      "daily_limit_reached",
      `Daily limit of ${quota.limit} downloads reached. Resets at ${quota.resetAt.toISOString()}.`,
      { limit: quota.limit, used: quota.used, resets_at: quota.resetAt.toISOString() },
      { "Retry-After": String(Math.max(1, Math.ceil((quota.resetAt.getTime() - Date.now()) / 1000))) },
    );
  }

  // 4) Serve (RAM -> disk -> Telegram -> provider race)
  try {
    const result = await serveMedia(id, type as MediaType, req, { filename: params.get("filename") || undefined });
    if (!result.response) {
      refundQuota(auth.userId);
      noteRequest(auth.userId, type as MediaType, false, ip);
      return fail(startedAt, 502, "media_unavailable", result.error || "Media unavailable");
    }
    noteRequest(auth.userId, type as MediaType, true, ip);
    const h = result.response.headers;
    h.set("X-RateLimit-Limit", quota.limit === null ? "unlimited" : String(quota.limit));
    h.set("X-RateLimit-Remaining", quota.remaining === null ? "unlimited" : String(quota.remaining));
    h.set("X-RateLimit-Reset", String(Math.floor(quota.resetAt.getTime() / 1000)));
    return result.response;
  } catch (err) {
    refundQuota(auth.userId);
    console.warn("download failed:", String(err).slice(0, 160));
    return fail(startedAt, 500, "internal_error", "Internal server error");
  }
}

export async function handleUsageRoute(req: Request, params: URLSearchParams, ip: string): Promise<Response> {
  const startedAt = Date.now();
  const auth = await authenticate(apiKeyFrom(req, params), ip);
  if (!auth.ok) {
    return fail(
      startedAt, auth.status, auth.code, auth.error,
      auth.expiredAt ? { expired_at: auth.expiredAt.toISOString() } : {},
      auth.retryAfter ? { "Retry-After": String(auth.retryAfter) } : {},
    );
  }
  const quota = await getQuota(auth.userId);
  const daysLeft = Math.max(0, Math.ceil((auth.expiresAt.getTime() - Date.now()) / 86_400_000));
  return new Response(
    JSON.stringify({
      plan: auth.owner ? "owner" : "free",
      limit_per_day: quota.limit ?? "unlimited",
      used_today: quota.used,
      remaining_today: quota.remaining ?? "unlimited",
      resets_at: quota.resetAt.toISOString(),
      key_expires_at: auth.expiresAt.toISOString(),
      key_days_left: daysLeft,
      key_validity_days: KEY_TTL_DAYS,
      took_ms: Date.now() - startedAt,
    }),
    { headers: { "Content-Type": "application/json", ...corsHeaders } },
  );
}
