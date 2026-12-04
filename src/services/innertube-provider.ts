/**
 * Self-hosted YouTube provider — yt-dlp primary, Piped/Invidious fallback.
 *
 * Priority:
 *   1. yt-dlp subprocess  — always updated, most reliable, no cookies needed
 *   2. Piped API          — open-source frontend, no cookies, no token
 *   3. Invidious API      — open-source frontend, no cookies, no token
 *
 * Install yt-dlp on server:
 *   curl -L https://github.com/yt-dlp/yt-dlp/releases/latest/download/yt-dlp \
 *        -o /usr/local/bin/yt-dlp && chmod +x /usr/local/bin/yt-dlp
 *
 * Docker/Heroku: handled in Dockerfile automatically.
 */

export type MediaType = "audio" | "video";

// ─── yt-dlp path ─────────────────────────────────────────────────────────────

function ytdlpBin(): string {
  return Deno.env.get("YTDLP_PATH") || "yt-dlp";
}

// ─── SSRF protection ─────────────────────────────────────────────────────────
// Provider-returned URLs must point to known safe CDN hostnames.
// Never follow redirects to private/loopback ranges.

const SAFE_HOSTNAME_RE = /^([\w-]+\.)?(?:
  googlevideo\.com|
  youtube\.com|
  ytimg\.com|
  ggpht\.com|
  kavin\.rocks|
  adminforge\.de|
  privacy\.com\.de|
  projectsegfau\.lt|
  syncpundit\.io|
  nadeko\.net|
  perennialte\.ch|
  privacydev\.net
)$/x;

function isSafeStreamUrl(raw: string): boolean {
  try {
    const u = new URL(raw);
    if (u.protocol !== "https:" && u.protocol !== "http:") return false;
    const h = u.hostname.toLowerCase();
    // Block loopback / private / link-local / metadata service
    if (
      h === "localhost" ||
      h.startsWith("127.") ||
      h.startsWith("10.") ||
      h.startsWith("192.168.") ||
      h.startsWith("169.254.") ||
      h === "0.0.0.0" ||
      h === "::1" ||
      h === "metadata.google.internal"
    ) return false;
    return SAFE_HOSTNAME_RE.test(h) || h.endsWith(".googlevideo.com");
  } catch {
    return false;
  }
}

// ─── Video ID validation ──────────────────────────────────────────────────────

const VIDEO_ID_RE = /^[A-Za-z0-9_-]{11}$/;

function validateVideoId(id: string): boolean {
  return VIDEO_ID_RE.test(id);
}

// ─── yt-dlp subprocess ────────────────────────────────────────────────────────

let ytdlpAvailable: boolean | null = null;

async function checkYtdlp(): Promise<boolean> {
  if (ytdlpAvailable !== null) return ytdlpAvailable;
  try {
    const cmd = new Deno.Command(ytdlpBin(), {
      args: ["--version"],
      stdout: "piped",
      stderr: "null",
    });
    const { code } = await cmd.output();
    ytdlpAvailable = code === 0;
  } catch {
    ytdlpAvailable = false;
  }
  if (!ytdlpAvailable) {
    console.warn("[innertube] yt-dlp not found — falling back to Piped/Invidious");
    console.warn("[innertube] Install: curl -L https://github.com/yt-dlp/yt-dlp/releases/latest/download/yt-dlp -o /usr/local/bin/yt-dlp && chmod +x /usr/local/bin/yt-dlp");
  } else {
    console.log("[innertube] yt-dlp available at", ytdlpBin());
  }
  return ytdlpAvailable;
}

void checkYtdlp();

async function getStreamYtdlp(
  videoId: string,
  type: MediaType,
  signal?: AbortSignal,
): Promise<{ url: string; contentType: string; title: string } | null> {
  if (!(await checkYtdlp())) return null;
  if (!validateVideoId(videoId)) {
    console.warn("[innertube/ytdlp] invalid video ID rejected:", videoId.slice(0, 20));
    return null;
  }

  try {
    // Safe arg construction — no shell interpolation, each arg is discrete
    const format = type === "audio" ? "bestaudio/best" : "best";
    const args: string[] = [
      `https://www.youtube.com/watch?v=${videoId}`,
      "-f", format,
      "--get-url",
      "--get-title",
      "--no-playlist",
      "--no-warnings",
      "--quiet",
      "--no-check-certificates",
      // ios = best for restricted content; tv = most permissive; mweb/web = fallback
      "--extractor-args", "youtube:player_client=ios,tv,mweb,web",
    ];

    const cmd = new Deno.Command(ytdlpBin(), {
      args,
      stdout: "piped",
      stderr: "piped",
      signal,
    });

    const { code, stdout, stderr } = await cmd.output();

    if (code !== 0) {
      const errText = new TextDecoder().decode(stderr).trim().slice(0, 200);
      console.warn("[innertube/ytdlp] exit", code, errText);
      // Invalidate availability cache if yt-dlp binary is gone
      if (errText.includes("No such file")) ytdlpAvailable = null;
      return null;
    }

    const lines = new TextDecoder().decode(stdout).trim().split("\n").map((l) => l.trim()).filter(Boolean);
    if (!lines.length) return null;

    // yt-dlp with --get-title --get-url prints: title\nurl (or just url)
    const url = lines[lines.length - 1];
    const title = lines.length > 1 ? lines[0] : "";

    if (!url.startsWith("http")) {
      console.warn("[innertube/ytdlp] unexpected output:", url.slice(0, 100));
      return null;
    }

    // SSRF guard on returned URL
    if (!isSafeStreamUrl(url)) {
      console.warn("[innertube/ytdlp] SSRF guard: rejected URL hostname:", new URL(url).hostname);
      return null;
    }

    console.log(`[innertube/ytdlp] ok: ${title.slice(0, 60)}`);
    return {
      url,
      contentType: type === "audio" ? "audio/mp4" : "video/mp4",
      title,
    };
  } catch (err) {
    if ((err as Error)?.name === "AbortError") return null;
    console.warn("[innertube/ytdlp] error:", String(err).slice(0, 100));
    return null;
  }
}

// ─── Piped API ────────────────────────────────────────────────────────────────

const PIPED_INSTANCES = [
  "https://pipedapi.kavin.rocks",
  "https://pipedapi.adminforge.de",
  "https://piped-api.privacy.com.de",
  "https://pipedapi.in.projectsegfau.lt",
  "https://pipedapi.syncpundit.io",
];

async function getStreamPiped(
  videoId: string,
  type: MediaType,
  signal?: AbortSignal,
): Promise<{ url: string; contentType: string; title: string } | null> {
  if (!validateVideoId(videoId)) return null;

  for (const instance of PIPED_INSTANCES) {
    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 6_000);
      // Compose the signal: abort if either the outer or the timeout fires
      const fetchSignal = signal
        ? AbortSignal.any([signal, controller.signal])
        : controller.signal;

      const res = await fetch(`${instance}/streams/${encodeURIComponent(videoId)}`, {
        headers: { "Accept": "application/json" },
        signal: fetchSignal,
      });
      clearTimeout(timer);

      if (!res.ok) { await res.body?.cancel(); continue; }

      const data = await res.json() as {
        title?: string;
        audioStreams?: Array<{ url: string; mimeType: string; bitrate: number }>;
        videoStreams?: Array<{ url: string; mimeType: string; bitrate: number; videoOnly: boolean }>;
      };
      const title: string = data?.title ?? "";

      if (type === "audio") {
        const streams = data?.audioStreams ?? [];
        if (!streams.length) continue;
        const best = streams.reduce((a, b) => (b.bitrate > a.bitrate ? b : a));
        if (!best.url || !isSafeStreamUrl(best.url)) continue;
        console.log(`[innertube/piped] ok via ${instance}`);
        return { url: best.url, contentType: best.mimeType.split(";")[0] || "audio/mp4", title };
      } else {
        const streams = data?.videoStreams ?? [];
        const progressive = streams.filter((s) => !s.videoOnly && s.url);
        const pool = progressive.length ? progressive : streams.filter((s) => s.url);
        if (!pool.length) continue;
        const best = pool.reduce((a, b) => (b.bitrate > a.bitrate ? b : a));
        if (!isSafeStreamUrl(best.url)) continue;
        console.log(`[innertube/piped] ok via ${instance}`);
        return { url: best.url, contentType: best.mimeType.split(";")[0] || "video/mp4", title };
      }
    } catch (err) {
      if ((err as Error)?.name === "AbortError" && signal?.aborted) return null;
      console.warn(`[innertube/piped] ${instance}:`, String(err).slice(0, 60));
    }
  }
  return null;
}

// ─── Invidious API ────────────────────────────────────────────────────────────

const INVIDIOUS_INSTANCES = [
  "https://invidious.kavin.rocks",
  "https://invidious.adminforge.de",
  "https://invidious.privacydev.net",
  "https://inv.nadeko.net",
  "https://invidious.perennialte.ch",
];

async function getStreamInvidious(
  videoId: string,
  type: MediaType,
  signal?: AbortSignal,
): Promise<{ url: string; contentType: string; title: string } | null> {
  if (!validateVideoId(videoId)) return null;

  for (const instance of INVIDIOUS_INSTANCES) {
    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 8_000);
      const fetchSignal = signal
        ? AbortSignal.any([signal, controller.signal])
        : controller.signal;

      const res = await fetch(
        `${instance}/api/v1/videos/${encodeURIComponent(videoId)}?fields=title,adaptiveFormats,formatStreams`,
        { headers: { "Accept": "application/json" }, signal: fetchSignal },
      );
      clearTimeout(timer);

      if (!res.ok) { await res.body?.cancel(); continue; }

      const data = await res.json() as {
        title?: string;
        adaptiveFormats?: Array<{ url: string; type: string; bitrate: string }>;
        formatStreams?: Array<{ url: string; type: string }>;
      };
      const title: string = data?.title ?? "";
      const adaptive = data?.adaptiveFormats ?? [];
      const progressive = data?.formatStreams ?? [];

      if (type === "audio") {
        const audio = adaptive.filter((f) => f.type?.startsWith("audio/") && f.url);
        if (!audio.length) continue;
        const best = audio.reduce((a, b) => (parseInt(b.bitrate) > parseInt(a.bitrate) ? b : a));
        if (!isSafeStreamUrl(best.url)) continue;
        console.log(`[innertube/invidious] ok via ${instance}`);
        return { url: best.url, contentType: best.type.split(";")[0] || "audio/mp4", title };
      } else {
        const pool = progressive.filter((f) => f.url);
        if (!pool.length) continue;
        if (!isSafeStreamUrl(pool[0].url)) continue;
        console.log(`[innertube/invidious] ok via ${instance}`);
        return { url: pool[0].url, contentType: pool[0].type.split(";")[0] || "video/mp4", title };
      }
    } catch (err) {
      if ((err as Error)?.name === "AbortError" && signal?.aborted) return null;
      console.warn(`[innertube/invidious] ${instance}:`, String(err).slice(0, 60));
    }
  }
  return null;
}

// ─── Combined: yt-dlp → Piped → Invidious ────────────────────────────────────

export async function getInnertubeStream(
  videoId: string,
  type: MediaType,
  signal?: AbortSignal,
): Promise<{ url: string; contentType: string; title: string } | null> {
  if (!validateVideoId(videoId)) {
    console.warn("[innertube] invalid video ID:", videoId);
    return null;
  }

  const ytdlp = await getStreamYtdlp(videoId, type, signal);
  if (ytdlp) return ytdlp;

  if (signal?.aborted) return null;

  const piped = await getStreamPiped(videoId, type, signal);
  if (piped) return piped;

  if (signal?.aborted) return null;

  const inv = await getStreamInvidious(videoId, type, signal);
  if (inv) return inv;

  console.warn("[innertube] all methods failed for", videoId);
  return null;
}

// ─── Open verified Response for streaming ─────────────────────────────────────

export async function openInnertubeResponse(
  videoId: string,
  type: MediaType,
  signal: AbortSignal,
): Promise<{ response: Response; title: string } | null> {
  const stream = await getInnertubeStream(videoId, type, signal);
  if (!stream) return null;

  // Fresh AbortController — intentionally NOT wired to the race signal.
  // raceProviders() calls ctl.abort() when a winner is found, which would
  // kill the winning stream mid-transfer. The stream lives until the client
  // disconnects or the response is fully delivered.
  const streamCtl = new AbortController();

  try {
    const res = await fetch(stream.url, {
      headers: {
        "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/120 Safari/537.36",
        "Range": "bytes=0-",   // forces 206 — YouTube rejects plain GET on some URLs
        "Accept": "*/*",
        "Referer": "https://www.youtube.com/",
        "Origin": "https://www.youtube.com",
      },
      signal: streamCtl.signal,
    });

    // Accept 200 (full) or 206 (partial — expected with Range header)
    if (!res.ok && res.status !== 206) {
      console.warn(`[innertube] stream fetch HTTP ${res.status} for ${videoId}`);
      await res.body?.cancel();
      return null;
    }

    const ct = (res.headers.get("content-type") || "").toLowerCase();
    // Reject manifest/playlist/error responses
    if (ct.includes("html") || ct.includes("json") || ct.includes("mpegurl") || ct.includes("text/plain")) {
      console.warn(`[innertube] unexpected content-type: ${ct}`);
      await res.body?.cancel();
      return null;
    }

    return { response: res, title: stream.title };
  } catch (err) {
    if ((err as Error)?.name !== "AbortError") {
      console.warn("[innertube] stream open error:", String(err).slice(0, 100));
    }
    return null;
  }
}

// ─── Health status ────────────────────────────────────────────────────────────

export function getInnertubeStatus() {
  return {
    ytdlp_available: ytdlpAvailable,
    ytdlp_path: ytdlpBin(),
    piped_instances: PIPED_INSTANCES.length,
    invidious_instances: INVIDIOUS_INSTANCES.length,
    po_token_valid: false,
    po_token_age_min: null,
    po_token_refreshing: false,
  };
}
