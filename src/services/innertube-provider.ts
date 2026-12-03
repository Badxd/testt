/**
 * Self-hosted YouTube provider — multi-client Innertube.
 *
 * Client priority (most reliable first):
 *   1. TV Embedded  — never blocked, no token, no cookies ever
 *   2. iOS          — trusted mobile client, clean streams
 *   3. Android      — fallback
 *
 * No cookies. No proxy. No PO token needed.
 */

export type MediaType = "audio" | "video";

const PLAYER_URL = "https://www.youtube.com/youtubei/v1/player";

// ─── Client definitions ───────────────────────────────────────────────────────

const CLIENTS = {
  /**
   * TV Embedded client — YouTube never applies bot-detection here.
   * Used by smart TVs and game consoles. Streams are always direct URLs.
   * clientName=85, no API key required.
   */
  tvEmbedded: {
    headers: {
      "User-Agent": "Mozilla/5.0 (SMART-TV; LINUX; Tizen 6.0) AppleWebKit/538.1 (KHTML, like Gecko) Version/6.0 TV Safari/538.1",
      "Content-Type": "application/json",
      "Accept-Language": "en-US,en;q=0.9",
    },
    body: (videoId: string) => ({
      context: {
        client: {
          clientName: "TVHTML5_SIMPLY_EMBEDDED_PLAYER",
          clientVersion: "2.0",
          hl: "en",
          gl: "US",
        },
        thirdParty: {
          embedUrl: "https://www.youtube.com/",
        },
      },
      videoId,
    }),
    urlSuffix: "?prettyPrint=false",
  },

  /**
   * iOS client — trusted, clean audio/video streams, no bot-check.
   * clientName=5
   */
  ios: {
    headers: {
      "User-Agent": "com.google.ios.youtube/19.29.1 (iPhone16,2; U; CPU iOS 17_5_1 like Mac OS X;)",
      "X-YouTube-Client-Name": "5",
      "X-YouTube-Client-Version": "19.29.1",
      "Content-Type": "application/json",
      "Accept-Language": "en-US,en;q=0.9",
    },
    body: (videoId: string) => ({
      context: {
        client: {
          clientName: "IOS",
          clientVersion: "19.29.1",
          deviceModel: "iPhone16,2",
          hl: "en",
          gl: "US",
          userAgent: "com.google.ios.youtube/19.29.1 (iPhone16,2; U; CPU iOS 17_5_1 like Mac OS X;)",
        },
      },
      videoId,
      params: "2AMBCgIQBg==",
    }),
    urlSuffix: "?key=AIzaSyB-63vPrdThhKuerbB2N_l7Kwwcxj6yUAc&prettyPrint=false",
  },

  /**
   * Android client — fallback, sometimes flagged but still works.
   * clientName=3
   */
  android: {
    headers: {
      "User-Agent": "com.google.android.youtube/19.44.38 (Linux; U; Android 14; en_US; sdk_gphone64_x86_64) gzip",
      "X-YouTube-Client-Name": "3",
      "X-YouTube-Client-Version": "19.44.38",
      "Content-Type": "application/json",
      "Accept-Language": "en-US,en;q=0.9",
    },
    body: (videoId: string) => ({
      context: {
        client: {
          clientName: "ANDROID",
          clientVersion: "19.44.38",
          androidSdkVersion: 34,
          hl: "en",
          gl: "US",
          userAgent: "com.google.android.youtube/19.44.38 (Linux; U; Android 14) gzip",
        },
      },
      videoId,
      params: "2AMBCgIQBg==",
    }),
    urlSuffix: "?key=AIzaSyA8eiZmM1FaDVjRy-df2KTyQ_vz_yYM39w&prettyPrint=false",
  },
} as const;

type ClientName = keyof typeof CLIENTS;

// ─── Shared types ─────────────────────────────────────────────────────────────

interface StreamFormat {
  url?: string;
  signatureCipher?: string;
  mimeType?: string;
  bitrate?: number;
  contentLength?: string;
  quality?: string;
  audioQuality?: string;
  fps?: number;
  width?: number;
  height?: number;
}

interface PlayerResponse {
  playabilityStatus?: { status: string; reason?: string };
  streamingData?: {
    adaptiveFormats?: StreamFormat[];
    formats?: StreamFormat[];
    expiresInSeconds?: string;
  };
  videoDetails?: { title?: string; videoId?: string; lengthSeconds?: string };
}

// ─── Helpers ──────────────────────────────────────────────────────────────────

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

function extractStream(
  data: PlayerResponse,
  type: MediaType,
  clientName: ClientName,
): { url: string; contentType: string; title: string } | null {
  const status = data?.playabilityStatus?.status;
  if (status !== "OK") {
    console.warn(`[innertube/${clientName}] status=${status}`, data?.playabilityStatus?.reason ?? "");
    return null;
  }

  const adaptive = data.streamingData?.adaptiveFormats ?? [];
  const progressive = data.streamingData?.formats ?? [];
  const all = [...adaptive, ...progressive];

  const format = type === "audio"
    ? pickBestAudio(all)
    : (pickBestVideo(progressive) ?? pickBestVideo(adaptive));

  if (!format?.url) {
    console.warn(`[innertube/${clientName}] no direct URL in formats (signatureCipher present: ${!!format?.signatureCipher})`);
    return null;
  }

  return {
    url: format.url,
    contentType: (format.mimeType ?? "").split(";")[0] || (type === "audio" ? "audio/mp4" : "video/mp4"),
    title: data.videoDetails?.title ?? "",
  };
}

// ─── Single client fetch ──────────────────────────────────────────────────────

async function fetchClient(
  clientName: ClientName,
  videoId: string,
  type: MediaType,
  signal?: AbortSignal,
): Promise<{ url: string; contentType: string; title: string } | null> {
  const client = CLIENTS[clientName];
  try {
    const res = await fetch(`${PLAYER_URL}${client.urlSuffix}`, {
      method: "POST",
      headers: client.headers,
      body: JSON.stringify(client.body(videoId)),
      signal,
    });

    if (!res.ok) {
      console.warn(`[innertube/${clientName}] HTTP ${res.status}`);
      await res.body?.cancel();
      return null;
    }

    const data: PlayerResponse = await res.json();
    return extractStream(data, type, clientName);
  } catch (err) {
    console.warn(`[innertube/${clientName}] error:`, String(err).slice(0, 100));
    return null;
  }
}

// ─── Combined: TV → iOS → Android ────────────────────────────────────────────

export async function getInnertubeStream(
  videoId: string,
  type: MediaType,
  signal?: AbortSignal,
): Promise<{ url: string; contentType: string; title: string } | null> {
  for (const client of ["tvEmbedded", "ios", "android"] as ClientName[]) {
    const result = await fetchClient(client, videoId, type, signal);
    if (result) {
      console.log(`[innertube] success via ${client}`);
      return result;
    }
  }
  console.warn("[innertube] all clients failed for", videoId);
  return null;
}

/**
 * Returns a verified Response ready for streaming.
 *
 * YouTube stream URLs reject plain HEAD / GET without a Range header and
 * the right User-Agent. We fetch with `Range: bytes=0-` so YouTube returns
 * 206 Partial Content -- which usable() accepts -- and the body streams fine.
 */
export async function openInnertubeResponse(
  videoId: string,
  type: MediaType,
  signal: AbortSignal,
): Promise<{ response: Response; title: string } | null> {
  const stream = await getInnertubeStream(videoId, type, signal);
  if (!stream) return null;

  try {
    const res = await fetch(stream.url, {
      headers: {
        "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/120 Safari/537.36",
        "Range": "bytes=0-",           // ← forces 206, bypasses YouTube 403
        "Accept": "*/*",
        "Referer": "https://www.youtube.com/",
        "Origin": "https://www.youtube.com",
      },
      signal,
    });

    // 200 or 206 both fine
    if (!res.ok && res.status !== 206) {
      console.warn(`[innertube] stream fetch failed: HTTP ${res.status}`);
      await res.body?.cancel();
      return null;
    }

    const ct = (res.headers.get("content-type") || "").toLowerCase();
    // reject HLS/DASH manifests
    if (ct.includes("mpegurl") || ct.includes("hls") || ct.includes("html") || ct.includes("json")) {
      await res.body?.cancel();
      return null;
    }

    return { response: res, title: stream.title };
  } catch (err) {
    console.warn("[innertube] stream open error:", String(err).slice(0, 80));
    return null;
  }
}

// ─── Health status (no PO token anymore — just client names) ─────────────────

export function getInnertubeStatus() {
  return {
    clients: ["tvEmbedded", "ios", "android"],
    po_token_valid: false,   // not used — kept for health endpoint compat
    po_token_age_min: null,
    po_token_refreshing: false,
  };
}
