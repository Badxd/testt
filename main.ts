/**
 * Zefron API - Entry Point
 * Music API for YouTube Music, Lyrics + API-key audio/video downloads
 *
 * Run: deno task start
 * Dev: deno task dev
 */

import { YTMusic } from "./src/services/ytmusic.ts";
import { YouTubeSearch } from "./src/services/youtube-search.ts";
import { compressResponse, json, corsHeaders } from "./src/helpers/response.ts";
import { html as uiHtml } from "./ui.ts";

import { handlePlatform } from "./src/routes/platform.ts";

// Routes
import { handleSearch, handleSearchSuggestions, handleYTSearch } from "./src/routes/search.ts";
import { handleContentRoutes } from "./src/routes/content.ts";
import { handleDiscoverRoutes } from "./src/routes/discover.ts";
import { handleDownloadRoute, handleUsageRoute } from "./src/routes/download.ts";
import { getMediaStats } from "./src/services/media.ts";
import { getInnertubeStatus } from "./src/services/innertube-provider.ts";
import { handleInfoRoutes } from "./src/routes/info.ts";
import { handleFeedRoutes } from "./src/routes/feed.ts";
import { startTelegramBot, stopTelegramBots } from "./src/services/telegram-bot.ts";
import { flushUsage, isOwnerKey } from "./src/services/api-keys.ts";
import { checkIp, loadBlocklist } from "./src/services/guard.ts";
import { flushStats } from "./src/services/stats.ts";
import { warmUpMtproto } from "./src/services/mtproto.ts";

// ─── Service Instances ──────────────────────────────────────

const VERSION = "3.1.0";
const STARTED_AT = Date.now();

const ytmusic = new YTMusic();
const youtubeSearch = new YouTubeSearch();

// ─── Request Handler ────────────────────────────────────────

async function handleRequest(req: Request, ip: string): Promise<Response> {
  const url = new URL(req.url);
  const { pathname, searchParams } = url;

  // CORS preflight
  if (req.method === "OPTIONS") {
    return new Response(null, { headers: corsHeaders });
  }

  try {
    // Root - UI
    if (pathname === "/") {
      // The web UI shows demo links: point them at THIS deployment, not at the old domain.
      const base = (Deno.env.get("API_BASE_URL") ||
        `${req.headers.get("x-forwarded-proto") || "http"}://${req.headers.get("host") || url.host}`).replace(/\/+$/, "");
      return new Response(uiHtml.replaceAll("https://zefronapi.me", base), { headers: { "Content-Type": "text/html", ...corsHeaders } });
    }

    // Logo
    if (pathname === "/assets/logo.png" || pathname === "/assets/Logo.png" || pathname === "/assets/ZefronLogo.png") {
      try {
        const logoPath = new URL("./assets/ZefronLogo.png", import.meta.url).pathname.replace(/^\/([A-Z]:)/, "$1");
        const logo = await Deno.readFile(logoPath);
        return new Response(logo, { headers: { "Content-Type": "image/png", ...corsHeaders } });
      } catch {
        return new Response("Logo not found", { status: 404 });
      }
    }

    if (pathname === "/favicon.ico") return new Response(null, { status: 204 });
    // Tiny liveness probe for Docker / uptime monitors (no work, no stats).
    if (pathname === "/healthz") return new Response("ok", { headers: { "Cache-Control": "no-store" } });
    if (pathname === "/health") {
      const mem = Deno.memoryUsage();
      return json({
        status: "ok",
        version: VERSION,
        uptime_s: Math.round((Date.now() - STARTED_AT) / 1000),
        memory_mb: { rss: Math.round(mem.rss / 1048576), heap: Math.round(mem.heapUsed / 1048576) },
        innertube: getInnertubeStatus(),
        ...getMediaStats(),
      });
    }

    const platformResponse = await handlePlatform(req, pathname, searchParams, ip);
    if (platformResponse) return platformResponse;

    // ─── Search ─────────────────────────────────────────────
    if (pathname === "/api/search") return await handleSearch(req, searchParams, ytmusic, youtubeSearch);
    if (pathname === "/api/search/suggestions") return await handleSearchSuggestions(searchParams, ytmusic, youtubeSearch);
    if (pathname === "/api/yt_search") return await handleYTSearch(searchParams, youtubeSearch);

    // ─── Content (entities) ─────────────────────────────────
    const contentResponse = await handleContentRoutes(pathname, searchParams, ytmusic);
    if (contentResponse) return contentResponse;

    // ─── Discovery ──────────────────────────────────────────
    const discoverResponse = await handleDiscoverRoutes(pathname, searchParams, ytmusic, youtubeSearch);
    if (discoverResponse) return discoverResponse;

    // ─── Downloads (API key only) ───────────────────────────
    if (pathname === "/download") return await handleDownloadRoute(req, searchParams, ip);
    if (pathname === "/usage") return await handleUsageRoute(req, searchParams, ip);

    // ─── Info (lyrics, artist/track info) ───────────────────
    const infoResponse = await handleInfoRoutes(pathname, searchParams);
    if (infoResponse) return infoResponse;

    // ─── Feed ───────────────────────────────────────────────
    const feedResponse = await handleFeedRoutes(pathname, searchParams);
    if (feedResponse) return feedResponse;

    // ─── 404 ────────────────────────────────────────────────
    return json({ error: "Route not found", path: pathname }, 404);

  } catch (err) {
    console.error("Request error:", err);
    return json({ error: "Internal server error" }, 500);
  }
}

/**
 * Client IP.
 *  - TRUST_CF=1     Cloudflare in front -> CF-Connecting-IP.
 *  - TRUST_PROXY=1  Caddy / nginx in front (the VPS setup) -> last X-Forwarded-For entry,
 *                   which is the one the proxy itself appended.
 *  - neither        the app is exposed directly: use the socket address. Forwarded headers
 *                   are ignored because anyone could fake them to dodge the rate limit.
 */
function clientIp(req: Request, info: Deno.ServeHandlerInfo): string {
  if (Deno.env.get("TRUST_CF") === "1") {
    const cf = req.headers.get("cf-connecting-ip");
    if (cf) return cf.trim();
  }
  if (Deno.env.get("TRUST_PROXY") === "1" || Deno.env.get("TRUST_CF") === "1") {
    const forwarded = req.headers.get("x-forwarded-for");
    if (forwarded) return forwarded.split(",").pop()!.trim();
  }
  const addr = info?.remoteAddr as { hostname?: string } | undefined;
  return addr?.hostname || "unknown";
}

function apiKeyOf(req: Request): string | null {
  try {
    return new URL(req.url).searchParams.get("api_key") || req.headers.get("x-api-key");
  } catch {
    return req.headers.get("x-api-key");
  }
}

async function handler(req: Request, info: Deno.ServeHandlerInfo): Promise<Response> {
  const ip = clientIp(req, info);

  // Abuse guard: blocked IPs and flooders are stopped before any work is done.
  // The owner's own API key is never limited.
  if (req.method !== "OPTIONS") {
    const gate = checkIp(ip, await isOwnerKey(apiKeyOf(req)));
    if (!gate.ok) {
      return new Response(
        JSON.stringify({ error: gate.error, code: gate.code, retry_after: gate.retryAfter }),
        {
          status: gate.status,
          headers: { "Content-Type": "application/json", "Retry-After": String(gate.retryAfter), ...corsHeaders },
        },
      );
    }
  }

  return compressResponse(req, await handleRequest(req, ip));
}

// ─── Start Server ───────────────────────────────────────────

const PORT = parseInt(Deno.env.get("PORT") || "8000");
const HOST = Deno.env.get("HOST") || "0.0.0.0";
console.log(`Zefron API v${VERSION} listening on http://${HOST}:${PORT}`);
const server = Deno.serve({ port: PORT, hostname: HOST }, handler);
void loadBlocklist();
startTelegramBot(ytmusic);
if (!Deno.env.get("MONGODB_URI")?.trim()) console.warn("MONGODB_URI missing: API key issuance unavailable");
try { warmUpMtproto(); } catch { console.warn("MTProto warmup failed"); }

// systemd / Docker send SIGTERM on stop or restart, Ctrl+C sends SIGINT:
// stop taking new work, save the usage counters, then exit.
let shuttingDown = false;
async function shutdown(signal: string): Promise<void> {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`${signal} received, shutting down...`);
  const force = setTimeout(() => Deno.exit(1), 10_000); // never hang on a stuck download
  stopTelegramBots();
  await Promise.allSettled([server.shutdown(), flushUsage(), flushStats()]);
  clearTimeout(force);
  Deno.exit(0);
}
for (const signal of ["SIGTERM", "SIGINT"] as const) {
  try {
    Deno.addSignalListener(signal, () => void shutdown(signal));
  } catch { /* signal not supported on this platform */ }
}
