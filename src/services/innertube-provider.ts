/**
 * Media provider — Pure Innertube API, zero cookies, zero proxy, zero PO token.
 *
 * KEY FINDING from yt-dlp source (extractor/youtube/_base.py):
 *
 * These clients have NO GVS_PO_TOKEN_POLICY = YouTube never asks for bot verification:
 *   - ios_producer    (IOS_PRODUCER, clientName=92)   ← PRIMARY
 *   - visionOS        (Apple Vision Pro client)         ← SECONDARY
 *   - tv_samsung      (Samsung Smart TV)               ← TERTIARY
 *   - tv_downgraded   (TV HTML5 downgraded)            ← FALLBACK
 *
 * ANDROID_TESTSUITE from pytubefix: require_po_token=False, no JS player needed.
 *
 * None of these require cookies, PO tokens, or proxy.
 * Heroku IP ban only affects web/android/ios clients that YouTube tracks.
 * TV and producer clients use different YouTube infrastructure paths.
 */

export type MediaType = "audio" | "video";

const enabled = () => Deno.env.get("ZEFRON_ENABLE_YOUTUBE_MEDIA") === "1";
let lastError: string | null = null;
let active = 0;
const limit = () => Math.max(1, Math.min(16, Number(Deno.env.get("MEDIA_PROVIDER_CONCURRENCY")) || 3));

// ── Client definitions (NO PO token required) ─────────────────────────────────

const API_KEY = "AIzaSyA8eiZmM1FaDVjRy-df2KTyQ_vz_yYM39w";
const API_KEY_TESTSUITE = "AIzaSyAO_FJ2SlqU8Q4STEHLGCilw_Y9_11qcW8";

interface InnertubeClient {
  name: string;
  context: Record<string, unknown>;
  headers: Record<string, string>;
  apiKey: string;
}

const CLIENTS: InnertubeClient[] = [
  // ── ios_producer: NO PO token policy in yt-dlp source ──
  {
    name: "ios_producer",
    context: {
      context: {
        client: {
          clientName: "IOS_PRODUCER",
          clientVersion: "0.147.945",
          deviceMake: "Apple",
          deviceModel: "iPhone16,2",
          userAgent: "com.google.ios.youtubeproducer/0.147.945 (iPhone16,2; U; CPU iOS 18_3_2 like Mac OS X;)",
          osName: "iPhone",
          osVersion: "18.3.2.22D82",
        },
      },
    },
    headers: {
      "User-Agent": "com.google.ios.youtubeproducer/0.147.945 (iPhone16,2; U; CPU iOS 18_3_2 like Mac OS X;)",
      "X-Youtube-Client-Name": "92",
      "X-Youtube-Client-Version": "0.147.945",
      "Content-Type": "application/json",
    },
    apiKey: API_KEY,
  },

  // ── ANDROID_TESTSUITE: require_po_token=False (pytubefix source) ──
  {
    name: "android_testsuite",
    context: {
      context: {
        client: {
          clientName: "ANDROID_TESTSUITE",
          clientVersion: "1.9",
          platform: "MOBILE",
          osName: "Android",
          osVersion: "14",
          androidSdkVersion: "34",
        },
      },
    },
    headers: {
      "User-Agent": "com.google.android.youtube/",
      "X-Youtube-Client-Name": "30",
      "X-Youtube-Client-Version": "1.9",
      "Content-Type": "application/json",
    },
    apiKey: API_KEY_TESTSUITE,
  },

  // ── visionOS: NO PO token policy in yt-dlp source ──
  {
    name: "visionos",
    context: {
      context: {
        client: {
          clientName: "VISIONOS",
          clientVersion: "1.02",
          deviceMake: "Apple",
          deviceModel: "RealityDevice17,1",
          userAgent: "Mozilla/5.0 (Macintosh; Intel Mac OS X 15_7_3) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.0 Safari/605.1.15",
          osName: "visionOS",
          osVersion: "26.5.23O471",
        },
      },
    },
    headers: {
      "User-Agent": "Mozilla/5.0 (Macintosh; Intel Mac OS X 15_7_3) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.0 Safari/605.1.15",
      "X-Youtube-Client-Name": "101",
      "X-Youtube-Client-Version": "1.02",
      "Content-Type": "application/json",
    },
    apiKey: API_KEY,
  },

  // ── tv_samsung: NO PO token policy ──
  {
    name: "tv_samsung",
    context: {
      context: {
        client: {
          clientName: "TVHTML5",
          clientVersion: "5.20260707",
          deviceMake: "Samsung",
          deviceModel: "UKS9800",
          userAgent: "Mozilla/5.0 (SMART-TV; Linux; Tizen 2.4.0) AppleWebKit/538.1 (KHTML, like Gecko) Version/2.4.0 TV Safari/538.1",
          osName: "Tizen",
          osVersion: "2.4.0",
        },
      },
    },
    headers: {
      "User-Agent": "Mozilla/5.0 (SMART-TV; Linux; Tizen 2.4.0) AppleWebKit/538.1 (KHTML, like Gecko) Version/2.4.0 TV Safari/538.1",
      "X-Youtube-Client-Name": "7",
      "X-Youtube-Client-Version": "5.20260707",
      "Content-Type": "application/json",
    },
    apiKey: API_KEY,
  },

  // ── tv_downgraded: NO PO token policy ──
  {
    name: "tv_downgraded",
    context: {
      context: {
        client: {
          clientName: "TVHTML5",
          clientVersion: "5.20260707",
          userAgent: "Mozilla/5.0 (ChromiumStylePlatform) Cobalt/Version",
        },
      },
    },
    headers: {
      "User-Agent": "Mozilla/5.0 (ChromiumStylePlatform) Cobalt/Version",
      "X-Youtube-Client-Name": "7",
      "X-Youtube-Client-Version": "5.20260707",
      "Content-Type": "application/json",
    },
    apiKey: API_KEY,
  },
];

// ── Innertube player API call ─────────────────────────────────────────────────

interface StreamFormat {
  url?: string;
  mimeType?: string;
  bitrate?: number;
  audioQuality?: string;
  quality?: string;
  fps?: number;
}

interface PlayerResponse {
  playabilityStatus?: { status: string; reason?: string };
  streamingData?: {
    adaptiveFormats?: StreamFormat[];
    formats?: StreamFormat[];
  };
  videoDetails?: { title?: string };
}

async function fetchPlayer(
  client: InnertubeClient,
  videoId: string,
  signal?: AbortSignal,
): Promise<PlayerResponse | null> {
  try {
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), 15_000);
    const fetchSignal = signal
      ? AbortSignal.any([signal, ctl.signal])
      : ctl.signal;

    const res = await fetch(
      `https://www.youtube.com/youtubei/v1/player?key=${client.apiKey}&prettyPrint=false`,
      {
        method: "POST",
        headers: client.headers,
        body: JSON.stringify({ ...client.context, videoId }),
        signal: fetchSignal,
      },
    );
    clearTimeout(timer);

    if (!res.ok) {
      console.warn(`[innertube/${client.name}] HTTP ${res.status}`);
      await res.body?.cancel();
      return null;
    }

    const data = await res.json() as PlayerResponse;
    const status = data?.playabilityStatus?.status;

    if (status !== "OK") {
      console.warn(`[innertube/${client.name}] status=${status} ${data?.playabilityStatus?.reason ?? ""}`);
      return null;
    }

    return data;
  } catch (err) {
    if ((err as Error)?.name !== "AbortError") {
      console.warn(`[innertube/${client.name}] error: ${String(err).slice(0, 80)}`);
    }
    return null;
  }
}

function pickBestAudio(formats: StreamFormat[]): StreamFormat | null {
  const audio = formats.filter((f) => f.mimeType?.startsWith("audio/") && f.url);
  if (!audio.length) return null;
  return audio.reduce((a, b) => ((b.bitrate ?? 0) > (a.bitrate ?? 0) ? b : a));
}

function pickBestVideo(formats: StreamFormat[]): StreamFormat | null {
  const video = formats.filter((f) => f.mimeType?.startsWith("video/") && f.url);
  if (!video.length) return null;
  return video.reduce((a, b) => ((b.bitrate ?? 0) > (a.bitrate ?? 0) ? b : a));
}

async function getStream(
  videoId: string,
  type: MediaType,
  signal?: AbortSignal,
): Promise<{ url: string; contentType: string; title: string } | null> {
  for (const client of CLIENTS) {
    if (signal?.aborted) return null;

    const data = await fetchPlayer(client, videoId, signal);
    if (!data) continue;

    const adaptive = data.streamingData?.adaptiveFormats ?? [];
    const progressive = data.streamingData?.formats ?? [];
    const all = [...adaptive, ...progressive];

    const format = type === "audio"
      ? pickBestAudio(all)
      : (pickBestVideo(progressive) ?? pickBestVideo(adaptive));

    if (!format?.url) {
      console.warn(`[innertube/${client.name}] no direct URL in formats`);
      continue;
    }

    console.log(`[innertube/${client.name}] ok: ${data.videoDetails?.title?.slice(0, 50)}`);
    return {
      url: format.url,
      contentType: (format.mimeType ?? "").split(";")[0] || (type === "audio" ? "audio/mp4" : "video/mp4"),
      title: data.videoDetails?.title ?? videoId,
    };
  }
  return null;
}

// ── Main export ───────────────────────────────────────────────────────────────

// ── Termux proxy path ─────────────────────────────────────────────────────────
// Step 1: Ask Termux for direct stream URL (fast, ~5s)
// Step 2: Heroku fetches stream URL directly -- bypasses H12 30s timeout
// Termux only does yt-dlp URL extraction, not full download transfer

async function fromTermuxProxy(
  id: string,
  type: MediaType,
  signal: AbortSignal,
): Promise<{ response: Response; title: string } | null> {
  const proxyUrl = Deno.env.get("MEDIA_PROXY_URL");
  const proxySecret = Deno.env.get("MEDIA_PROXY_SECRET");
  if (!proxyUrl || !proxySecret) return null;

  try {
    console.log(`[proxy] fetching URL from Termux for ${id}`);

    // Step 1: Get stream URL from Termux (yt-dlp --get-url, fast)
    const metaRes = await fetch(`${proxyUrl}/fetch?id=${id}&type=${type}`, {
      headers: { "X-Proxy-Secret": proxySecret, "Accept": "application/json" },
      signal: AbortSignal.any([signal, AbortSignal.timeout(20_000)]),
    });

    if (!metaRes.ok) {
      const err = await metaRes.text();
      console.warn(`[proxy] meta HTTP ${metaRes.status}: ${err.slice(0, 100)}`);
      return null;
    }

    const meta = await metaRes.json() as { url?: string; title?: string; error?: string };

    if (!meta.url) {
      console.warn(`[proxy] no URL in response: ${meta.error ?? "unknown"}`);
      return null;
    }

    console.log(`[proxy] got URL, streaming: ${meta.title?.slice(0, 50)}`);

    // Step 2: Stream directly from YouTube CDN URL
    // Fresh AbortController -- not wired to race signal
    const streamRes = await fetch(meta.url, {
      headers: {
        "User-Agent": "com.google.ios.youtubeproducer/0.147.945 (iPhone16,2; U; CPU iOS 18_3_2 like Mac OS X;)",
        "Range": "bytes=0-",
        "Accept": "*/*",
        "Referer": "https://www.youtube.com/",
        "Origin": "https://www.youtube.com",
      },
      signal: new AbortController().signal,
    });

    if (!streamRes.ok && streamRes.status !== 206) {
      console.warn(`[proxy] stream fetch HTTP ${streamRes.status}`);
      await streamRes.body?.cancel();
      return null;
    }

    const ct = (streamRes.headers.get("content-type") || "").toLowerCase();
    if (ct.includes("html") || ct.includes("json") || ct.includes("mpegurl")) {
      await streamRes.body?.cancel();
      return null;
    }

    console.log(`[proxy] streaming ok for ${id}`);
    return { response: streamRes, title: meta.title ?? id };
  } catch (err) {
    if ((err as Error)?.name !== "AbortError") {
      console.warn(`[proxy] error: ${String(err).slice(0, 100)}`);
    }
    return null;
  }
}

export async function openInnertubeResponse(
  id: string,
  type: MediaType,
  signal: AbortSignal,
): Promise<{ response: Response; title: string } | null> {
  if (!enabled() || !/^[\w-]{11}$/.test(id) || active >= limit() || signal.aborted) return null;

  active++;
  try {
    // Path 1: Termux proxy -- clean IP, full yt-dlp power
    const proxy = await fromTermuxProxy(id, type, signal);
    if (proxy) { lastError = null; return proxy; }

    if (signal.aborted) return null;

    const stream = await getStream(id, type, signal);
    if (!stream || signal.aborted) return null;

    // Fresh AbortController -- NOT wired to race signal.
    // raceProviders() aborts the race when winner found,
    // which must NOT cut the winning stream mid-transfer.
    const res = await fetch(stream.url, {
      headers: {
        "User-Agent": "com.google.ios.youtubeproducer/0.147.945 (iPhone16,2; U; CPU iOS 18_3_2 like Mac OS X;)",
        "Range": "bytes=0-",
        "Accept": "*/*",
        "Referer": "https://www.youtube.com/",
        "Origin": "https://www.youtube.com",
      },
      signal: new AbortController().signal, // fresh -- intentionally not race signal
    });

    if (!res.ok && res.status !== 206) {
      console.warn(`[innertube] stream fetch HTTP ${res.status} for ${id}`);
      await res.body?.cancel();
      return null;
    }

    const ct = (res.headers.get("content-type") || "").toLowerCase();
    if (ct.includes("html") || ct.includes("json") || ct.includes("mpegurl")) {
      await res.body?.cancel();
      return null;
    }

    lastError = null;
    return { response: res, title: stream.title };
  } catch (err) {
    if ((err as Error)?.name !== "AbortError") {
      lastError = "stream_failed";
      console.warn(`[innertube] stream error: ${String(err).slice(0, 80)}`);
    }
    return null;
  } finally {
    active--;
  }
}

export function getInnertubeStatus() {
  const proxyUrl = Deno.env.get("MEDIA_PROXY_URL");
  return {
    enabled: enabled(),
    active,
    concurrency: limit(),
    cooldown_until: null,
    provider: proxyUrl ? "termux-proxy+innertube" : "innertube-no-pot",
    proxy_configured: !!proxyUrl,
    clients: CLIENTS.map((c) => c.name),
    last_error: lastError,
  };
}
