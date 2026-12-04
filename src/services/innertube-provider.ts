/** Local yt-dlp transfer for media the caller is authorized to retrieve. */
export type MediaType = "audio" | "video";

const enabled = () => Deno.env.get("ZEFRON_ENABLE_YOUTUBE_MEDIA") === "1";

let active = 0;
let cooldown = 0;
let failures = 0;
let lastError: string | null = null;

const limit = () =>
  Math.max(1, Math.min(16, Number(Deno.env.get("MEDIA_PROVIDER_CONCURRENCY")) || 3));

const redact = (s: string) =>
  s.replace(/https?:\/\/\S+/g, "[url]").slice(-1800);

const ytdlpBin = () =>
  Deno.env.get("YTDLP_PATH") || "/opt/zefron-venv/bin/yt-dlp";

export async function openInnertubeResponse(
  id: string,
  type: MediaType,
  signal: AbortSignal,
): Promise<{ response: Response; title: string } | null> {
  if (
    !enabled() ||
    !/^[\w-]{11}$/.test(id) ||
    active >= limit() ||
    Date.now() < cooldown ||
    signal.aborted
  ) return null;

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
      "--ignore-config",
      "--no-playlist",
      "--socket-timeout", "20",
      "--retries", "2",
      "--fragment-retries", "2",
      "--max-filesize", `${maxMb}M`,
      "--no-progress",
      "--print", "after_move:%(title)s",
      "-o", `${dir}/media.%(ext)s`,
      // Bot detection bypass -- ios client most reliable on shared IPs
      "--extractor-args", "youtube:player_client=ios,tv,mweb,web",
      // No cookies needed with ios client
      "--no-check-certificates",
      ...(ffmpeg ? ["--ffmpeg-location", ffmpeg] : []),
      ...(type === "audio"
        ? ["-f", "bestaudio/best", "-x", "--audio-format", "mp3"]
        : ["-f", "best[ext=mp4]/best", "--recode-video", "mp4"]),
      `https://www.youtube.com/watch?v=${id}`,
    ];

    const result = await new Deno.Command(ytdlpBin(), {
      args,
      stdout: "piped",
      stderr: "piped",
      signal,
    }).output();

    if (result.code !== 0) {
      const errText = redact(new TextDecoder().decode(result.stderr));
      // Bot detection -- increase cooldown
      if (errText.includes("Sign in to confirm") || errText.includes("not a bot")) {
        cooldown = Date.now() + 5 * 60 * 1000; // 5 min cooldown
        failures = 0;
        lastError = "bot_detected";
        console.warn("[yt-dlp] bot detection triggered -- 5 min cooldown");
        return null;
      }
      throw new Error(`exit ${result.code}: ${errText}`);
    }

    const info = await Deno.stat(path);
    if (!info.isFile || info.size < 1024 || info.size > maxMb * 1024 * 1024) {
      throw new Error("missing or invalid output size");
    }

    const file = await Deno.open(path, { read: true });
    const reader = file.readable.getReader();
    const ownedDir = dir;
    let cleaned = false;

    const cleanup = async () => {
      if (cleaned) return;
      cleaned = true;
      try { await Deno.remove(ownedDir, { recursive: true }); } catch { /* best effort */ }
    };

    // Fresh AbortController -- NOT wired to race signal
    // raceProviders() aborts the race signal after winner found,
    // which must NOT cancel the winning stream body mid-transfer.
    const streamCtl = new AbortController();

    const body = new ReadableStream<Uint8Array>({
      async pull(controller) {
        try {
          const r = await reader.read();
          if (r.done) {
            controller.close();
            await cleanup();
          } else {
            controller.enqueue(r.value);
          }
        } catch (e) {
          controller.error(e);
          await cleanup();
        }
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

    return {
      response,
      title: new TextDecoder().decode(result.stdout).trim().slice(0, 300) || id,
    };
  } catch (err) {
    if (!signal.aborted) {
      lastError = "transfer_failed";
      const msg = err instanceof Error ? err.message : String(err);
      console.warn(`[yt-dlp] ${redact(msg)}`);
      if (++failures >= 3) {
        cooldown = Date.now() + 60_000;
        failures = 0;
      }
    } else {
      lastError = "transfer_aborted";
    }
    return null;
  } finally {
    active--;
    if (dir && !handedOff) {
      try { await Deno.remove(dir, { recursive: true }); } catch { /* best effort */ }
    }
  }
}

export function getInnertubeStatus() {
  return {
    enabled: enabled(),
    active,
    concurrency: limit(),
    cooldown_until: cooldown || null,
    provider: "local-ytdlp",
    last_error: lastError,
  };
}
