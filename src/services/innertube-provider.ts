/**
 * Self-hosted YouTube provider.
 *
 * Priority:
 *   1. yt-dlp subprocess  — always updated, most reliable, no cookies needed
 *   2. Piped API          — open-source frontend, no cookies, no token
 *   3. Invidious API      — open-source frontend, no cookies, no token
 *
 * Install yt-dlp on server:
 *   curl -L https://github.com/yt-dlp/yt-dlp/releases/latest/download/yt-dlp \
 *        -o /usr/local/bin/yt-dlp && chmod +x /usr/local/bin/yt-dlp
 */

export type MediaType = "audio" | "video";

// ─── yt-dlp subprocess ────────────────────────────────────────────────────────

// Allow overriding binary path via env — needed for Heroku where yt-dlp
// is downloaded to /tmp at startup (YTDLP_PATH=/tmp/yt-dlp)
const YTDLP_BIN = Deno.env.get("YTDLP_PATH") ?? "yt-dlp";

// Check once at startup if yt-dlp is available
let ytdlpAvailable: boolean | null = null;

async function checkYtdlp(): Promise<boolean> {
  if (ytdlpAvailable !== null) return ytdlpAvailable;
  try {
    const cmd = new Deno.Command(YTDLP_BIN, { args: ["--version"], stdout: "piped", stderr: "null" });
    const { code } = await cmd.output();
    ytdlpAvailable = code === 0;
  } catch {
    ytdlpAvailable = false;
  }
  if (!ytdlpAvailable) console.warn("[innertube] yt-dlp not found -- falling back to Piped/Invidious");
  else console.log("[innertube] yt-dlp available");
  return ytdlpAvailable;
}

// warm up check at import time
void checkYtdlp();

async function getStreamYtdlp(
  videoId: string,
  type: MediaType,
  signal?: AbortSignal,
): Promise<{ url: string; contentType: string; title: string } | null> {
  if (!(await checkYtdlp())) return null;

  try {
    // format selector:
    //   audio → bestaudio, prefer m4a (direct URL, no ffmpeg needed)
    //   video → best progressive (has audio+video in one stream)
    const format = type === "audio"
      ? "bestaudio/best"
      : "best";

    const args = [
      `https://www.youtube.com/watch?v=${videoId}`,
      "-f", format,
      "--get-url",
      "--get-title",
      "--no-playlist",
      "--no-warnings",
      "--quiet",
      "--no-check-certificates",
      // Try multiple clients in order -- muse/music restricted songs
      // need ios or android. tv alone blocks some content.
      "--extractor-args", "youtube:player_client=ios,tv,mweb,web",
    ];

    const cmd = new Deno.Command(YTDLP_BIN, {
      args,
      stdout: "piped",
      stderr: "piped",
      signal,
    });

    const { code, stdout, stderr } = await cmd.output();

    if (code !== 0) {
      const errText = new TextDecoder().decode(stderr).slice(0, 200);
      console.warn("[innertube/ytdlp] exit", code, errText);
      return null;
    }

    const lines = new TextDecoder().decode(stdout).trim().split("\n");
    // yt-dlp with --get-title --get-url prints: title\nurl
    const url = lines[lines.length - 1].trim();
    const title = lines.length > 1 ? lines[0].trim() : "";

    if (!url.startsWith("http")) {
      console.warn("[innertube/ytdlp] unexpected output:", url.slice(0, 100));
      return null;
    }

    console.log(`[innertube/ytdlp] ok: ${title.slice(0, 50)}`);
    return {
      url,
      contentType: type === "audio" ? "audio/mp4" : "video/mp4",
      title,
    };
  } catch (err) {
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
  for (const instance of PIPED_INSTANCES) {
    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 6_000);
      const fetchSignal = signal ?? controller.signal;

      const res = await fetch(`${instance}/streams/${videoId}`, {
        headers: { "Accept": "application/json" },
        signal: fetchSignal,
      });
      clearTimeout(timer);

      if (!res.ok) { await res.body?.cancel(); continue; }

      const data = await res.json();
      const title: string = data?.title ?? "";

      if (type === "audio") {
        const streams: Array<{ url: string; mimeType: string; bitrate: number }> =
          data?.audioStreams ?? [];
        if (!streams.length) continue;
        const best = streams.reduce((a, b) => (b.bitrate > a.bitrate ? b : a));
        console.log(`[innertube/piped] ok via ${instance}`);
        return { url: best.url, contentType: best.mimeType.split(";")[0] || "audio/mp4", title };
      } else {
        const streams: Array<{ url: string; mimeType: string; bitrate: number; videoOnly: boolean }> =
          data?.videoStreams ?? [];
        // prefer non-videoOnly (has audio too)
        const progressive = streams.filter((s) => !s.videoOnly && s.url);
        const pool = progressive.length ? progressive : streams.filter((s) => s.url);
        if (!pool.length) continue;
        const best = pool.reduce((a, b) => (b.bitrate > a.bitrate ? b : a));
        console.log(`[innertube/piped] ok via ${instance}`);
        return { url: best.url, contentType: best.mimeType.split(";")[0] || "video/mp4", title };
      }
    } catch (err) {
      console.warn(`[innertube/piped] ${instance} failed:`, String(err).slice(0, 60));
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
  for (const instance of INVIDIOUS_INSTANCES) {
    try {
      const res = await fetch(`${instance}/api/v1/videos/${videoId}?fields=title,adaptiveFormats,formatStreams`, {
        headers: { "Accept": "application/json" },
        signal: signal ?? AbortSignal.timeout(8_000),
      });

      if (!res.ok) { await res.body?.cancel(); continue; }

      const data = await res.json();
      const title: string = data?.title ?? "";

      const adaptive: Array<{ url: string; type: string; bitrate: string; encoding: string }> =
        data?.adaptiveFormats ?? [];
      const progressive: Array<{ url: string; type: string }> =
        data?.formatStreams ?? [];

      if (type === "audio") {
        const audio = adaptive.filter((f) => f.type?.startsWith("audio/") && f.url);
        if (!audio.length) continue;
        const best = audio.reduce((a, b) =>
          parseInt(b.bitrate) > parseInt(a.bitrate) ? b : a
        );
        console.log(`[innertube/invidious] ok via ${instance}`);
        return { url: best.url, contentType: best.type.split(";")[0] || "audio/mp4", title };
      } else {
        const pool = progressive.filter((f) => f.url);
        if (!pool.length) continue;
        console.log(`[innertube/invidious] ok via ${instance}`);
        return { url: pool[0].url, contentType: pool[0].type.split(";")[0] || "video/mp4", title };
      }
    } catch (err) {
      console.warn(`[innertube/invidious] ${instance} failed:`, String(err).slice(0, 60));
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
  // 1. yt-dlp -- best, always works if installed
  const ytdlp = await getStreamYtdlp(videoId, type, signal);
  if (ytdlp) return ytdlp;

  // 2. Piped -- open source, no cookies
  const piped = await getStreamPiped(videoId, type, signal);
  if (piped) return piped;

  // 3. Invidious -- final fallback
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
  // yt-dlp subprocess uses the race signal for cancellation during URL extraction.
  // Once we have the URL we open a FRESH controller for the actual stream fetch
  // so that ctl.abort() in raceProviders (which fires after a winner is found)
  // does NOT kill the response body mid-transfer.
  const stream = await getInnertubeStream(videoId, type, signal);
  if (!stream) return null;

  // Fresh controller — not wired to the race signal intentionally.
  // The HTTP connection lives until the caller (media.ts streamer) closes it.
  const streamCtl = new AbortController();

  try {
    const res = await fetch(stream.url, {
      headers: {
        "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/120 Safari/537.36",
        "Range": "bytes=0-",
        "Accept": "*/*",
        "Referer": "https://www.youtube.com/",
        "Origin": "https://www.youtube.com",
      },
      signal: streamCtl.signal,  // ← fresh signal, not the race signal
    });

    if (!res.ok && res.status !== 206) {
      console.warn(`[innertube] stream fetch HTTP ${res.status}`);
      await res.body?.cancel();
      return null;
    }

    const ct = (res.headers.get("content-type") || "").toLowerCase();
    if (ct.includes("html") || ct.includes("json") || ct.includes("mpegurl")) {
      await res.body?.cancel();
      return null;
    }

    return { response: res, title: stream.title };
  } catch (err) {
    console.warn("[innertube] stream open error:", String(err).slice(0, 80));
    return null;
  }
}

// ─── Health status ────────────────────────────────────────────────────────────

export function getInnertubeStatus() {
  return {
    ytdlp_available: ytdlpAvailable,
    piped_instances: PIPED_INSTANCES.length,
    invidious_instances: INVIDIOUS_INSTANCES.length,
    po_token_valid: false,
    po_token_age_min: null,
    po_token_refreshing: false,
  };
}
