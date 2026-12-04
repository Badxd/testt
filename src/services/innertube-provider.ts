/**
 * Media provider — @ybd-project/ytdl-core (pure JS innertube, no cookies, no yt-dlp).
 *
 * ytdl-core handles bot detection bypass internally using the same
 * Android/iOS innertube client rotation that the official YouTube apps use.
 * No cookies. No proxy. No yt-dlp subprocess.
 *
 * yt-dlp kept as optional secondary path if ZEFRON_ENABLE_YTDLP=1.
 */

// deno-lint-ignore-file no-explicit-any
import ytdl from "npm:@ybd-project/ytdl-core@6.0.7";

export type MediaType = "audio" | "video";

const enabled = () => Deno.env.get("ZEFRON_ENABLE_YOUTUBE_MEDIA") === "1";

let lastError: string | null = null;
let active = 0;

const limit = () =>
  Math.max(1, Math.min(16, Number(Deno.env.get("MEDIA_PROVIDER_CONCURRENCY")) || 3));

// ── ytdl-core path ────────────────────────────────────────────────────────────

async function fromYtdlCore(
  id: string,
  type: MediaType,
): Promise<{ url: string; contentType: string; title: string } | null> {
  try {
    const url = `https://www.youtube.com/watch?v=${id}`;

    const info = await ytdl.getInfo(url, {
      // Android client -- most reliable for direct stream URLs without cookies
      playerClients: ["ANDROID", "IOS", "TV_EMBEDDED"],
    });

    const title = info.videoDetails?.title ?? id;

    if (type === "audio") {
      // Audio only -- best bitrate
      const formats = ytdl.filterFormats(info.formats, "audioonly");
      if (!formats.length) {
        console.warn(`[ytdl-core] no audio-only formats for ${id}`);
        return null;
      }
      const best = ytdl.chooseFormat(formats, { quality: "highestaudio" });
      if (!best?.url) return null;

      console.log(`[ytdl-core] audio ok: ${title.slice(0, 50)} (${best.mimeType})`);
      return {
        url: best.url,
        contentType: (best.mimeType ?? "audio/mp4").split(";")[0],
        title,
      };
    } else {
      // Video -- prefer progressive (audio+video combined)
      const formats = ytdl.filterFormats(info.formats, "audioandvideo");
      if (!formats.length) {
        console.warn(`[ytdl-core] no progressive formats for ${id}`);
        return null;
      }
      const best = ytdl.chooseFormat(formats, { quality: "highestvideo" });
      if (!best?.url) return null;

      console.log(`[ytdl-core] video ok: ${title.slice(0, 50)} (${best.mimeType})`);
      return {
        url: best.url,
        contentType: (best.mimeType ?? "video/mp4").split(";")[0],
        title,
      };
    }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    console.warn(`[ytdl-core] error for ${id}: ${msg.slice(0, 150)}`);
    return null;
  }
}

// ── Stream URL → Response ─────────────────────────────────────────────────────
// Fresh AbortController -- not wired to race signal so stream body
// is never cut mid-transfer when raceProviders() aborts the race.

async function urlToResponse(
  url: string,
  contentType: string,
  title: string,
): Promise<{ response: Response; title: string } | null> {
  try {
    const res = await fetch(url, {
      headers: {
        "User-Agent": "com.google.android.youtube/19.44.38 (Linux; U; Android 14) gzip",
        "Range": "bytes=0-",
        "Accept": "*/*",
        "Referer": "https://www.youtube.com/",
        "Origin": "https://www.youtube.com",
      },
      signal: AbortSignal.timeout(15_000),
    });

    if (!res.ok && res.status !== 206) {
      console.warn(`[ytdl-core] stream fetch HTTP ${res.status}`);
      await res.body?.cancel();
      return null;
    }

    const ct = (res.headers.get("content-type") || "").toLowerCase();
    if (ct.includes("html") || ct.includes("json") || ct.includes("mpegurl")) {
      await res.body?.cancel();
      return null;
    }

    return { response: res, title };
  } catch (err) {
    console.warn(`[ytdl-core] stream open: ${String(err).slice(0, 80)}`);
    return null;
  }
}

// ── Optional yt-dlp fallback ──────────────────────────────────────────────────

let ytdlpCooldown = 0;
let ytdlpFailures = 0;

const redact = (s: string) => s.replace(/https?:\/\/\S+/g, "[url]").slice(-1800);
const ytdlpBin = () => Deno.env.get("YTDLP_PATH") || "/opt/zefron-venv/bin/yt-dlp";

async function fromYtdlp(
  id: string,
  type: MediaType,
  signal: AbortSignal,
): Promise<{ response: Response; title: string } | null> {
  if (Date.now() < ytdlpCooldown) return null;

  let dir: string | undefined;
  let handedOff = false;
  try {
    dir = await Deno.makeTempDir({ prefix: "zefron-" });
    const ext = type === "audio" ? "mp3" : "mp4";
    const path = `${dir}/media.${ext}`;
    const ffmpeg = Deno.env.get("FFMPEG_LOCATION");
    const maxMb = Math.max(1, Math.min(150, Number(Deno.env.get("MEDIA_MAX_MB")) || 150));

    const result = await new Deno.Command(ytdlpBin(), {
      args: [
        "--ignore-config", "--no-playlist",
        "--socket-timeout", "20", "--retries", "2", "--fragment-retries", "2",
        "--max-filesize", `${maxMb}M`, "--no-progress",
        "--print", "after_move:%(title)s",
        "-o", `${dir}/media.%(ext)s`,
        "--extractor-args", "youtube:player_client=ios,tv,mweb,web",
        "--no-check-certificates",
        ...(ffmpeg ? ["--ffmpeg-location", ffmpeg] : []),
        ...(type === "audio"
          ? ["-f", "bestaudio/best", "-x", "--audio-format", "mp3"]
          : ["-f", "best[ext=mp4]/best", "--recode-video", "mp4"]),
        `https://www.youtube.com/watch?v=${id}`,
      ],
      stdout: "piped", stderr: "piped", signal,
    }).output();

    if (result.code !== 0) {
      const e = redact(new TextDecoder().decode(result.stderr));
      if (e.includes("Sign in") || e.includes("not a bot")) {
        ytdlpCooldown = Date.now() + 5 * 60_000;
        console.warn("[yt-dlp] bot detection");
      } else {
        if (++ytdlpFailures >= 3) { ytdlpCooldown = Date.now() + 60_000; ytdlpFailures = 0; }
        console.warn(`[yt-dlp] exit ${result.code}: ${e.slice(0, 100)}`);
      }
      return null;
    }

    const info = await Deno.stat(path);
    if (!info.isFile || info.size < 1024) return null;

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

    handedOff = true;
    ytdlpFailures = 0;
    return {
      response: new Response(body, {
        headers: {
          "content-type": type === "audio" ? "audio/mpeg" : "video/mp4",
          "content-length": String(info.size),
        },
      }),
      title: new TextDecoder().decode(result.stdout).trim().slice(0, 300) || id,
    };
  } catch (err) {
    if (!signal.aborted) console.warn(`[yt-dlp] ${redact(String(err))}`);
    return null;
  } finally {
    active--;
    if (dir && !handedOff) try { await Deno.remove(dir, { recursive: true }); } catch { /* ok */ }
  }
}

// ── Main export ───────────────────────────────────────────────────────────────

export async function openInnertubeResponse(
  id: string,
  type: MediaType,
  signal: AbortSignal,
): Promise<{ response: Response; title: string } | null> {
  if (!enabled() || !/^[\w-]{11}$/.test(id) || signal.aborted) return null;

  active++;
  try {
    // Path 1: ytdl-core -- pure JS, no subprocess, no cookies, bot bypass built-in
    const stream = await fromYtdlCore(id, type);
    if (stream && !signal.aborted) {
      const r = await urlToResponse(stream.url, stream.contentType, stream.title);
      if (r) { lastError = null; return r; }
    }

    if (signal.aborted) return null;

    // Path 2: yt-dlp subprocess (optional, may hit bot detection on Heroku)
    if (active <= limit()) {
      const r = await fromYtdlp(id, type, signal);
      if (r) { lastError = null; return r; }
    }

    lastError = "all_failed";
    return null;
  } finally {
    active--;
  }
}

export function getInnertubeStatus() {
  return {
    enabled: enabled(),
    active,
    concurrency: limit(),
    cooldown_until: ytdlpCooldown || null,
    provider: "ytdl-core+ytdlp",
    last_error: lastError,
  };
}
