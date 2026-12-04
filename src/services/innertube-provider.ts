/**
 * Media provider — yt-dlp primary, Piped/Invidious fallback.
 *
 * When yt-dlp hits YouTube bot-detection (Heroku shared IPs),
 * automatically falls back to Piped then Invidious APIs.
 * No cookies needed for any path.
 */
export type MediaType = "audio" | "video";

const enabled = () => Deno.env.get("ZEFRON_ENABLE_YOUTUBE_MEDIA") === "1";

// ── yt-dlp state ─────────────────────────────────────────────────────────────
let active = 0;
let ytdlpCooldown = 0;
let failures = 0;
let lastError: string | null = null;

const limit = () =>
  Math.max(1, Math.min(16, Number(Deno.env.get("MEDIA_PROVIDER_CONCURRENCY")) || 3));

const redact = (s: string) =>
  s.replace(/https?:\/\/\S+/g, "[url]").slice(-1800);

const ytdlpBin = () =>
  Deno.env.get("YTDLP_PATH") || "/opt/zefron-venv/bin/yt-dlp";

// ── SSRF guard ───────────────────────────────────────────────────────────────
const SAFE_HOST_RE = /^([\w-]+\.)?(googlevideo\.com|youtube\.com|ytimg\.com|kavin\.rocks|adminforge\.de|privacy\.com\.de|projectsegfau\.lt|syncpundit\.io|nadeko\.net|perennialte\.ch|privacydev\.net|piped\.\w+|invidious\.\w+)$/;

function safeUrl(raw: string): boolean {
  try {
    const u = new URL(raw);
    if (u.protocol !== "https:" && u.protocol !== "http:") return false;
    const h = u.hostname.toLowerCase();
    if (h === "localhost" || h.startsWith("127.") || h.startsWith("10.") ||
        h.startsWith("192.168.") || h.startsWith("169.254.") || h === "0.0.0.0") return false;
    return SAFE_HOST_RE.test(h) || h.endsWith(".googlevideo.com");
  } catch { return false; }
}

// ── Piped instances ───────────────────────────────────────────────────────────
const PIPED = [
  "https://pipedapi.kavin.rocks",
  "https://pipedapi.adminforge.de",
  "https://piped-api.privacy.com.de",
  "https://pipedapi.in.projectsegfau.lt",
  "https://pipedapi.syncpundit.io",
];

// ── Invidious instances ───────────────────────────────────────────────────────
const INVIDIOUS = [
  "https://invidious.kavin.rocks",
  "https://invidious.adminforge.de",
  "https://invidious.privacydev.net",
  "https://inv.nadeko.net",
  "https://invidious.perennialte.ch",
];

// ── Piped fetch ───────────────────────────────────────────────────────────────
async function fromPiped(
  id: string,
  type: MediaType,
): Promise<{ url: string; contentType: string; title: string } | null> {
  for (const base of PIPED) {
    try {
      const ctl = new AbortController();
      const t = setTimeout(() => ctl.abort(), 7_000);
      const res = await fetch(`${base}/streams/${id}`, {
        headers: { "Accept": "application/json" },
        signal: ctl.signal,
      });
      clearTimeout(t);
      if (!res.ok) { await res.body?.cancel(); continue; }
      const d = await res.json() as {
        title?: string;
        audioStreams?: Array<{ url: string; mimeType: string; bitrate: number }>;
        videoStreams?: Array<{ url: string; mimeType: string; bitrate: number; videoOnly: boolean }>;
      };
      if (type === "audio") {
        const list = (d.audioStreams ?? []).filter((s) => s.url);
        if (!list.length) continue;
        const best = list.reduce((a, b) => b.bitrate > a.bitrate ? b : a);
        if (!safeUrl(best.url)) continue;
        console.log(`[piped] ok via ${base}`);
        return { url: best.url, contentType: best.mimeType.split(";")[0] || "audio/mp4", title: d.title ?? id };
      } else {
        const list = (d.videoStreams ?? []).filter((s) => !s.videoOnly && s.url);
        const pool = list.length ? list : (d.videoStreams ?? []).filter((s) => s.url);
        if (!pool.length) continue;
        const best = pool.reduce((a, b) => b.bitrate > a.bitrate ? b : a);
        if (!safeUrl(best.url)) continue;
        console.log(`[piped] ok via ${base}`);
        return { url: best.url, contentType: best.mimeType.split(";")[0] || "video/mp4", title: d.title ?? id };
      }
    } catch (e) {
      if ((e as Error)?.name !== "AbortError") {
        console.warn(`[piped] ${base}: ${String(e).slice(0, 60)}`);
      }
    }
  }
  return null;
}

// ── Invidious fetch ───────────────────────────────────────────────────────────
async function fromInvidious(
  id: string,
  type: MediaType,
): Promise<{ url: string; contentType: string; title: string } | null> {
  for (const base of INVIDIOUS) {
    try {
      const ctl = new AbortController();
      const t = setTimeout(() => ctl.abort(), 8_000);
      const res = await fetch(
        `${base}/api/v1/videos/${id}?fields=title,adaptiveFormats,formatStreams`,
        { headers: { "Accept": "application/json" }, signal: ctl.signal },
      );
      clearTimeout(t);
      if (!res.ok) { await res.body?.cancel(); continue; }
      const d = await res.json() as {
        title?: string;
        adaptiveFormats?: Array<{ url: string; type: string; bitrate: string }>;
        formatStreams?: Array<{ url: string; type: string }>;
      };
      if (type === "audio") {
        const list = (d.adaptiveFormats ?? []).filter((f) => f.type?.startsWith("audio/") && f.url);
        if (!list.length) continue;
        const best = list.reduce((a, b) => parseInt(b.bitrate) > parseInt(a.bitrate) ? b : a);
        if (!safeUrl(best.url)) continue;
        console.log(`[invidious] ok via ${base}`);
        return { url: best.url, contentType: best.type.split(";")[0] || "audio/mp4", title: d.title ?? id };
      } else {
        const list = (d.formatStreams ?? []).filter((f) => f.url);
        if (!list.length) continue;
        if (!safeUrl(list[0].url)) continue;
        console.log(`[invidious] ok via ${base}`);
        return { url: list[0].url, contentType: list[0].type.split(";")[0] || "video/mp4", title: d.title ?? id };
      }
    } catch (e) {
      if ((e as Error)?.name !== "AbortError") {
        console.warn(`[invidious] ${base}: ${String(e).slice(0, 60)}`);
      }
    }
  }
  return null;
}

// ── Stream URL → Response ─────────────────────────────────────────────────────
async function urlToResponse(
  url: string,
  contentType: string,
  title: string,
): Promise<{ response: Response; title: string } | null> {
  try {
    const res = await fetch(url, {
      headers: {
        "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/120 Safari/537.36",
        "Range": "bytes=0-",
        "Accept": "*/*",
        "Referer": "https://www.youtube.com/",
        "Origin": "https://www.youtube.com",
      },
      signal: AbortSignal.timeout(10_000),
    });
    if (!res.ok && res.status !== 206) {
      await res.body?.cancel();
      return null;
    }
    const ct = (res.headers.get("content-type") || "").toLowerCase();
    if (ct.includes("html") || ct.includes("json") || ct.includes("mpegurl")) {
      await res.body?.cancel();
      return null;
    }
    return { response: res, title };
  } catch {
    return null;
  }
}

// ── Main export ───────────────────────────────────────────────────────────────
export async function openInnertubeResponse(
  id: string,
  type: MediaType,
  signal: AbortSignal,
): Promise<{ response: Response; title: string } | null> {
  if (!enabled() || !/^[\w-]{11}$/.test(id) || signal.aborted) return null;

  // ── Path 1: yt-dlp (download to temp file, full quality) ──────────────────
  const ytdlpOk = active < limit() && Date.now() >= ytdlpCooldown;
  if (ytdlpOk) {
    active++;
    let dir: string | undefined;
    let handedOff = false;
    try {
      dir = await Deno.makeTempDir({ prefix: "zefron-" });
      const ext = type === "audio" ? "mp3" : "mp4";
      const path = `${dir}/media.${ext}`;
      const ffmpeg = Deno.env.get("FFMPEG_LOCATION");
      const maxMb = Math.max(1, Math.min(150, Number(Deno.env.get("MEDIA_MAX_MB")) || 150));

      const args = [
        "--ignore-config", "--no-playlist",
        "--socket-timeout", "20",
        "--retries", "2", "--fragment-retries", "2",
        "--max-filesize", `${maxMb}M`,
        "--no-progress",
        "--print", "after_move:%(title)s",
        "-o", `${dir}/media.%(ext)s`,
        "--extractor-args", "youtube:player_client=ios,tv,mweb,web",
        "--no-check-certificates",
        ...(ffmpeg ? ["--ffmpeg-location", ffmpeg] : []),
        ...(type === "audio"
          ? ["-f", "bestaudio/best", "-x", "--audio-format", "mp3"]
          : ["-f", "best[ext=mp4]/best", "--recode-video", "mp4"]),
        `https://www.youtube.com/watch?v=${id}`,
      ];

      const result = await new Deno.Command(ytdlpBin(), {
        args, stdout: "piped", stderr: "piped", signal,
      }).output();

      if (result.code !== 0) {
        const errText = redact(new TextDecoder().decode(result.stderr));
        if (errText.includes("Sign in to confirm") || errText.includes("not a bot") || errText.includes("bot")) {
          ytdlpCooldown = Date.now() + 5 * 60 * 1_000;
          failures = 0;
          lastError = "bot_detected";
          console.warn("[yt-dlp] bot detection -- falling back to Piped/Invidious");
          // Fall through to Piped/Invidious below
        } else {
          throw new Error(`exit ${result.code}: ${errText}`);
        }
      } else {
        const info = await Deno.stat(path);
        if (!info.isFile || info.size < 1024 || info.size > maxMb * 1024 * 1024) {
          throw new Error("missing or invalid output size");
        }

        const file = await Deno.open(path, { read: true });
        const reader = file.readable.getReader();
        const ownedDir = dir;
        let cleaned = false;
        const cleanup = async () => {
          if (cleaned) return; cleaned = true;
          try { await Deno.remove(ownedDir, { recursive: true }); } catch { /* ok */ }
        };

        const body = new ReadableStream<Uint8Array>({
          async pull(ctl) {
            try {
              const r = await reader.read();
              if (r.done) { ctl.close(); await cleanup(); }
              else ctl.enqueue(r.value);
            } catch (e) { ctl.error(e); await cleanup(); }
          },
          async cancel(reason) {
            try { await reader.cancel(reason); } finally { await cleanup(); }
          },
        });

        const response = new Response(body, {
          headers: {
            "content-type": type === "audio" ? "audio/mpeg" : "video/mp4",
            "content-length": String(info.size),
          },
        });

        handedOff = true;
        failures = 0;
        lastError = null;
        return { response, title: new TextDecoder().decode(result.stdout).trim().slice(0, 300) || id };
      }
    } catch (err) {
      if (!signal.aborted) {
        lastError = "transfer_failed";
        console.warn(`[yt-dlp] ${redact(err instanceof Error ? err.message : String(err))}`);
        if (++failures >= 3) { ytdlpCooldown = Date.now() + 60_000; failures = 0; }
      }
    } finally {
      active--;
      if (dir && !handedOff) {
        try { await Deno.remove(dir, { recursive: true }); } catch { /* ok */ }
      }
    }
  }

  if (signal.aborted) return null;

  // ── Path 2: Piped API (no yt-dlp, no cookies) ─────────────────────────────
  console.log(`[provider] yt-dlp unavailable for ${id} -- trying Piped`);
  const piped = await fromPiped(id, type);
  if (piped) {
    const r = await urlToResponse(piped.url, piped.contentType, piped.title);
    if (r) { lastError = null; return r; }
  }

  if (signal.aborted) return null;

  // ── Path 3: Invidious API (final fallback) ─────────────────────────────────
  console.log(`[provider] Piped failed for ${id} -- trying Invidious`);
  const inv = await fromInvidious(id, type);
  if (inv) {
    const r = await urlToResponse(inv.url, inv.contentType, inv.title);
    if (r) { lastError = null; return r; }
  }

  console.warn(`[provider] all paths failed for ${id}`);
  return null;
}

export function getInnertubeStatus() {
  return {
    enabled: enabled(),
    active,
    concurrency: limit(),
    cooldown_until: ytdlpCooldown || null,
    provider: "local-ytdlp+piped+invidious",
    last_error: lastError,
    piped_instances: PIPED.length,
    invidious_instances: INVIDIOUS.length,
  };
}
