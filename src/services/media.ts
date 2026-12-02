/**
 * Media engine: audio + video downloads.
 *
 *   request ─► RAM ─► disk ─► (already downloading? wait) ─► Telegram ─► provider race
 *
 * Provider race: TeamInflex, AloneMusic and AnanyaXMusic are asked at the same
 * time and the first one that answers with usable media wins; the other two
 * are aborted. There are no other fallbacks.
 *
 * A cache miss is streamed to the user while the same bytes are written to
 * disk (stream "tee"), then uploaded to the Telegram cache channel in the
 * background. The next request is served from RAM/disk in milliseconds.
 */
import { getDb } from "./db.ts";
import { mtDownloadStream, mtprotoEnabled, mtUpload } from "./mtproto.ts";
import { getInnertubeStream, getInnertubeStatus } from "./innertube-provider.ts";

export type MediaType = "audio" | "video";

const env = (name: string, fallback = "") => (Deno.env.get(name) ?? fallback).trim();
const num = (name: string, fallback: number) => {
  const v = Number(env(name));
  return Number.isFinite(v) && v > 0 ? v : fallback;
};
const MB = 1024 * 1024;

const RACE_TIMEOUT_MS = num("RACE_TIMEOUT_MS", 45_000); // time allowed until a provider sends headers
const MAX_FILE_BYTES = num("MEDIA_MAX_MB", 150) * MB; // bigger files are streamed but not cached
const MIN_FILE_BYTES = 1024;
const DISK_DIR = env("MEDIA_CACHE_DIR") || env("VIDEO_CACHE_DIR") || "./.cache/media";
const DISK_MAX_BYTES = num("MEDIA_CACHE_MAX_MB", num("VIDEO_CACHE_MAX_MB", 1024)) * MB;
const DISK_TTL_MS = num("MEDIA_CACHE_TTL_HOURS", 24 * 7) * 3_600_000;
const RAM_MAX_BYTES = num("RAM_CACHE_MB", 48) * MB;
const RAM_MAX_FILE = num("RAM_CACHE_FILE_MB", 6) * MB;
const BOT_UPLOAD_LIMIT = 49 * MB; // Bot API upload limit is 50 MB
const MT_UPLOAD_LIMIT = 1_990 * MB; // MTProto (api_id + api_hash) limit is 2 GB
/** Biggest file that can be put into the cache channel right now. */
export const tgUploadLimit = () => (mtprotoEnabled() ? MT_UPLOAD_LIMIT : BOT_UPLOAD_LIMIT);
const TG_DOWNLOAD_LIMIT = 20 * MB; // Bot API getFile limit is 20 MB
const TG_UPLOAD_DELAY_MS = num("TELEGRAM_UPLOAD_DELAY_MS", 1_100);
const TG_UPLOAD_RETRIES = Math.min(6, num("TELEGRAM_UPLOAD_RETRIES", 4));
const UA = "Mozilla/5.0";

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const keyOf = (type: MediaType, id: string) => `${type}:${id}`;

export function parseVideoId(input: string): string | null {
  const value = (input || "").trim();
  if (/^[A-Za-z0-9_-]{11}$/.test(value)) return value;
  try {
    const url = new URL(value);
    const id = url.hostname === "youtu.be"
      ? url.pathname.slice(1).split("/")[0]
      : url.searchParams.get("v") || url.pathname.match(/\/(?:shorts|embed|live)\/([^/?]+)/)?.[1];
    return id && /^[A-Za-z0-9_-]{11}$/.test(id) ? id : null;
  } catch {
    return null;
  }
}

// ─── Content types ──────────────────────────────────────────

function normalizeType(raw: string, type: MediaType): string {
  const c = raw.split(";")[0].trim().toLowerCase();
  if (type === "audio") return c.startsWith("audio/") ? c : "audio/mpeg";
  return c.startsWith("video/") ? c : "video/mp4";
}

function extFor(contentType: string, type: MediaType): string {
  if (contentType.includes("mpeg")) return "mp3";
  if (contentType.includes("mp4") || contentType.includes("m4a") || contentType.includes("aac")) {
    return type === "audio" ? "m4a" : "mp4";
  }
  if (contentType.includes("webm")) return "webm";
  if (contentType.includes("ogg") || contentType.includes("opus")) return "ogg";
  return type === "audio" ? "mp3" : "mp4";
}

function contentTypeForExt(ext: string, type: MediaType): string {
  switch (ext) {
    case "mp3": return "audio/mpeg";
    case "m4a": return "audio/mp4";
    case "ogg": return "audio/ogg";
    case "webm": return type === "audio" ? "audio/webm" : "video/webm";
    default: return type === "audio" ? "audio/mpeg" : "video/mp4";
  }
}

// ─── Provider race ──────────────────────────────────────────

type Opened = { response: Response; title: string };

function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("timeout")), ms);
    promise.then((v) => { clearTimeout(timer); resolve(v); }, (e) => { clearTimeout(timer); reject(e); });
  });
}

/** fetch() whose timeout covers only the wait for headers, not the body. */
async function fetchHeaders(url: string, init: RequestInit, ms: number, parent?: AbortSignal): Promise<Response> {
  const ctl = new AbortController();
  const onAbort = () => ctl.abort();
  if (parent?.aborted) ctl.abort();
  parent?.addEventListener("abort", onAbort, { once: true });
  const timer = setTimeout(() => ctl.abort(), ms);
  try {
    return await fetch(url, { ...init, signal: ctl.signal });
  } finally {
    clearTimeout(timer);
    parent?.removeEventListener("abort", onAbort); // the body of a winner must not be aborted later
  }
}

function usable(res: Response): boolean {
  if (!res.ok && res.status !== 206) return false;
  const ct = (res.headers.get("content-type") || "").toLowerCase();
  if (ct.includes("mpegurl") || ct.includes("hls")) return false;
  if (ct.startsWith("text/") || ct.includes("html") || ct.includes("json") || ct.includes("xml")) return false;
  const len = res.headers.get("content-length");
  if (len !== null && Number(len) > 0 && Number(len) < MIN_FILE_BYTES) return false;
  return Boolean(res.body);
}

const baseUrl = (name: string, fallback: string) => env(name, fallback).replace(/\/+$/, "");
const watchUrl = (id: string) => `https://www.youtube.com/watch?v=${id}`;

type Provider = {
  name: string;
  enabled: boolean;
  types: MediaType[];
  open(id: string, type: MediaType, signal: AbortSignal): Promise<Opened | null>;
};

/** TeamInflex: POST /download {url,type} + X-API-KEY  ->  { stream_url } */
const INFLEX_URL = baseUrl("TEAMINFLEX_API_URL", "http://187.127.120.51");
const INFLEX_KEY = env("TEAMINFLEX_API_KEY");
async function openInflex(id: string, type: MediaType, signal: AbortSignal): Promise<Opened | null> {
  const api = await fetch(`${INFLEX_URL}/download`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "Accept": "application/json", "X-API-KEY": INFLEX_KEY },
    body: JSON.stringify({ url: watchUrl(id), type }),
    signal: AbortSignal.any([signal, AbortSignal.timeout(RACE_TIMEOUT_MS)]),
  });
  if (!api.ok) {
    await api.body?.cancel();
    return null;
  }
  const data = await api.json();
  const streamUrl = typeof data?.stream_url === "string" ? data.stream_url : "";
  if (!streamUrl) return null;
  const media = new URL(streamUrl, INFLEX_URL);
  if (media.protocol !== "https:" && media.protocol !== "http:") return null;
  const sameOrigin = media.origin === new URL(INFLEX_URL).origin;
  const res = await fetchHeaders(media.toString(), {
    headers: { "User-Agent": UA, "Accept": "*/*", ...(sameOrigin ? { "X-API-KEY": INFLEX_KEY } : {}) },
  }, RACE_TIMEOUT_MS, signal);
  if (!usable(res)) {
    await res.body?.cancel();
    return null;
  }
  return { response: res, title: String(data?.title || "") };
}

/** "GET + query" providers: answer is either the media itself or JSON holding a stream URL. */
type GetApi = {
  name: string;
  base: string;
  key: string;
  path: string;
  urlParam: string;
  keyParam: string;
  types: MediaType[];
  extra?: (type: MediaType) => Record<string, string>;
};

async function openGetApi(api: GetApi, id: string, type: MediaType, signal: AbortSignal): Promise<Opened | null> {
  const params = new URLSearchParams({
    [api.urlParam]: watchUrl(id),
    [api.keyParam]: api.key,
    ...(api.extra?.(type) ?? {}),
  });
  const headers = { "User-Agent": UA, "Accept": "*/*" };
  const first = await fetchHeaders(`${api.base}${api.path}?${params}`, { headers }, RACE_TIMEOUT_MS, signal);
  const ct = (first.headers.get("content-type") || "").toLowerCase();
  if (!ct.includes("json")) {
    if (!usable(first)) {
      await first.body?.cancel();
      return null;
    }
    return { response: first, title: "" };
  }
  if (!first.ok) {
    await first.body?.cancel();
    return null;
  }
  const data = await withTimeout(first.json(), 10_000);
  const streamUrl = [data?.stream_url, data?.download_url, data?.url, data?.link]
    .find((v) => typeof v === "string" && v) as string | undefined;
  if (!streamUrl) return null;
  const media = new URL(streamUrl, api.base);
  if (media.protocol !== "https:" && media.protocol !== "http:") return null;
  const res = await fetchHeaders(media.toString(), { headers }, RACE_TIMEOUT_MS, signal);
  if (!usable(res)) {
    await res.body?.cancel();
    return null;
  }
  return { response: res, title: String(data?.title || "") };
}

// AloneMusic: GET /download?query=<url>&dl_type=audio|video&api_key=KEY
const ALONE: GetApi = {
  name: "alonemusic",
  base: baseUrl("ALONEMUSIC_API_URL", "https://api.riteshyt.in"),
  key: env("ALONEMUSIC_API_KEY"),
  path: "/download",
  urlParam: "query",
  keyParam: "api_key",
  types: ["audio", "video"],
  extra: (type) => ({ dl_type: type }),
};
// AnanyaXMusic: GET /audio?url=<url>&key=KEY   (audio only)
const ANANYA: GetApi = {
  name: "ananyaxmusic",
  base: baseUrl("ANANYAXMUSIC_API_URL", "https://ananyaxmusic-h-2fcc6ccbfb4f.herokuapp.com"),
  key: env("ANANYAXMUSIC_API_KEY"),
  path: "/audio",
  urlParam: "url",
  keyParam: "key",
  types: ["audio"],
};

const PROVIDERS: Provider[] = [
  // ── Innertube: always on, no API key, no cookies, no proxy ──
  // Android client first, PO-token web client as its own fallback.
  // Listed FIRST so it wins the race when third-party APIs are dead.
  {
    name: "innertube-android",
    enabled: true,
    types: ["audio", "video"],
    async open(id: string, type: MediaType, signal: AbortSignal) {
      const stream = await getInnertubeStream(id, type, signal);
      if (!stream) return null;
      const res = await fetchHeaders(
        stream.url,
        { headers: { "User-Agent": UA } },
        RACE_TIMEOUT_MS,
        signal,
      );
      if (!usable(res)) { await res.body?.cancel(); return null; }
      return { response: res, title: stream.title };
    },
  },

  // ── Third-party APIs (raced in parallel alongside innertube) ──
  { name: "teaminflex", enabled: Boolean(INFLEX_KEY), types: ["audio", "video"], open: openInflex },
  { name: "alonemusic", enabled: Boolean(ALONE.key), types: ALONE.types, open: (i, t, s) => openGetApi(ALONE, i, t, s) },
  { name: "ananyaxmusic", enabled: Boolean(ANANYA.key), types: ANANYA.types, open: (i, t, s) => openGetApi(ANANYA, i, t, s) },
];

const providerStats = new Map<string, { wins: number; fails: number; winMs: number }>();
const statOf = (name: string) => {
  let s = providerStats.get(name);
  if (!s) providerStats.set(name, s = { wins: 0, fails: 0, winMs: 0 });
  return s;
};

/** First provider with usable media headers wins; the rest are aborted. */
async function raceProviders(id: string, type: MediaType, parent?: AbortSignal): Promise<(Opened & { provider: string; ms: number }) | null> {
  const list = PROVIDERS.filter((p) => p.enabled && p.types.includes(type));
  if (!list.length) return null;
  const ctl = new AbortController();
  parent?.addEventListener("abort", () => ctl.abort(), { once: true });
  const startedAt = Date.now();

  return await new Promise((resolve) => {
    let pending = list.length;
    let settled = false;
    for (const p of list) {
      p.open(id, type, ctl.signal).catch(() => null).then((opened) => {
        pending--;
        if (opened && !settled) {
          settled = true;
          const ms = Date.now() - startedAt;
          const s = statOf(p.name);
          s.wins++;
          s.winMs += ms;
          ctl.abort(); // stop the slower providers
          resolve({ ...opened, provider: p.name, ms });
          return;
        }
        if (opened) void opened.response.body?.cancel().catch(() => {}); // lost the race
        else if (!settled) statOf(p.name).fails++; // aborted losers are not failures
        if (pending === 0 && !settled) resolve(null);
      });
    }
  });
}

// ─── RAM cache (small audio files) ──────────────────────────

type RamEntry = { bytes: Uint8Array; contentType: string; title: string };
const ram = new Map<string, RamEntry>();
let ramBytes = 0;

function ramGet(key: string): RamEntry | null {
  const e = ram.get(key);
  if (!e) return null;
  ram.delete(key); // refresh LRU position
  ram.set(key, e);
  return e;
}

function ramPut(key: string, entry: RamEntry): void {
  if (entry.bytes.byteLength > RAM_MAX_FILE || ram.has(key)) return;
  while (ramBytes + entry.bytes.byteLength > RAM_MAX_BYTES && ram.size) {
    const oldest = ram.keys().next().value as string;
    ramBytes -= ram.get(oldest)!.bytes.byteLength;
    ram.delete(oldest);
  }
  ram.set(key, entry);
  ramBytes += entry.bytes.byteLength;
}

// ─── Disk cache ─────────────────────────────────────────────

type DiskEntry = {
  type: MediaType;
  id: string;
  path: string;
  size: number;
  contentType: string;
  title: string;
  createdAt: number;
  lastUsed: number;
};
const disk = new Map<string, DiskEntry>();
let diskBytes = 0;

async function scanDisk(): Promise<void> {
  try {
    await Deno.mkdir(DISK_DIR, { recursive: true });
    for await (const f of Deno.readDir(DISK_DIR)) {
      if (!f.isFile) continue;
      const path = `${DISK_DIR}/${f.name}`;
      const m = f.name.match(/^(audio|video)\.([A-Za-z0-9_-]{11})\.(\w+)$/);
      if (!m) {
        await Deno.remove(path).catch(() => {}); // stale .part files etc.
        continue;
      }
      const stat = await Deno.stat(path);
      if (stat.size < MIN_FILE_BYTES) {
        await Deno.remove(path).catch(() => {});
        continue;
      }
      const type = m[1] as MediaType;
      const created = stat.mtime?.getTime() ?? Date.now();
      disk.set(keyOf(type, m[2]), {
        type, id: m[2], path, size: stat.size, title: "",
        contentType: contentTypeForExt(m[3], type), createdAt: created, lastUsed: created,
      });
      diskBytes += stat.size;
    }
    evictDisk();
  } catch (err) {
    console.warn("Disk cache scan failed:", String(err).slice(0, 120));
  }
}
export const mediaCacheReady: Promise<void> = scanDisk();

function dropDisk(key: string): void {
  const e = disk.get(key);
  if (!e) return;
  disk.delete(key);
  diskBytes -= e.size;
  void Deno.remove(e.path).catch(() => {});
}

function evictDisk(keep?: string): void {
  const now = Date.now();
  for (const [k, e] of disk) if (now - e.createdAt > DISK_TTL_MS) dropDisk(k);
  if (diskBytes <= DISK_MAX_BYTES) return;
  const byAge = [...disk.entries()].filter(([k]) => k !== keep).sort((a, b) => a[1].lastUsed - b[1].lastUsed);
  for (const [k] of byAge) {
    if (diskBytes <= DISK_MAX_BYTES) break;
    dropDisk(k);
  }
}

function diskGet(type: MediaType, id: string): DiskEntry | null {
  const k = keyOf(type, id);
  const e = disk.get(k);
  if (!e) return null;
  if (Date.now() - e.createdAt > DISK_TTL_MS) {
    dropDisk(k);
    return null;
  }
  e.lastUsed = Date.now();
  return e;
}

/**
 * One in-flight download per file. The claim is taken *before* the providers are
 * asked, so simultaneous requests for the same song wait for the first one
 * instead of starting their own race.
 */
const diskJobs = new Map<string, Promise<DiskEntry | null>>();

type Claim = { done(entry: DiskEntry | null): void };

function claimJob(key: string): Claim | null {
  if (diskJobs.has(key)) return null;
  let finish!: (entry: DiskEntry | null) => void;
  diskJobs.set(key, new Promise<DiskEntry | null>((resolve) => (finish = resolve)));
  let finished = false;
  return {
    done(entry) {
      if (finished) return;
      finished = true;
      diskJobs.delete(key);
      finish(entry);
    },
  };
}

/** Write a media stream to disk (atomic: .part file, then rename). */
async function persistStream(
  type: MediaType,
  id: string,
  stream: ReadableStream<Uint8Array>,
  contentType: string,
  title: string,
): Promise<DiskEntry | null> {
  const key = keyOf(type, id);
  const ct = normalizeType(contentType, type);
  const final = `${DISK_DIR}/${type}.${id}.${extFor(ct, type)}`;
  const part = `${final}.part-${crypto.randomUUID().slice(0, 8)}`;
  try {
    await Deno.mkdir(DISK_DIR, { recursive: true });
    const file = await Deno.open(part, { write: true, create: true, truncate: true });
    let size = 0;
    const counter = new TransformStream<Uint8Array, Uint8Array>({
      transform(chunk, controller) {
        size += chunk.byteLength;
        if (size > MAX_FILE_BYTES) controller.error(new Error("file too large to cache"));
        else controller.enqueue(chunk);
      },
    });
    await stream.pipeThrough(counter).pipeTo(file.writable);
    if (size < MIN_FILE_BYTES) throw new Error("file too small");
    await Deno.rename(part, final);
    const previous = disk.get(key);
    if (previous) diskBytes -= previous.size;
    const now = Date.now();
    const entry: DiskEntry = { type, id, path: final, size, contentType: ct, title, createdAt: now, lastUsed: now };
    disk.set(key, entry);
    diskBytes += size;
    evictDisk(key);
    return entry;
  } catch {
    await Deno.remove(part).catch(() => {});
    return null;
  }
}

// ─── Responses ──────────────────────────────────────────────

function parseRange(header: string | null, size: number): { start: number; end: number } | "invalid" | null {
  if (!header) return null;
  const m = header.match(/^bytes=(\d*)-(\d*)$/);
  if (!m || (m[1] === "" && m[2] === "")) return null;
  let start: number;
  let end: number;
  if (m[1] === "") {
    const n = Number(m[2]);
    start = Math.max(0, size - n);
    end = size - 1;
  } else {
    start = Number(m[1]);
    end = m[2] === "" ? size - 1 : Math.min(Number(m[2]), size - 1);
  }
  return start > end || start >= size ? "invalid" : { start, end };
}

function safeName(value: string): string {
  return value.replace(/[\\/:*?"<>|\u0000-\u001f]/g, "").replace(/\s+/g, " ").trim().slice(0, 120);
}

type HeaderOpts = {
  id: string;
  type: MediaType;
  contentType: string;
  title: string;
  filename?: string;
  cache: string;
  startedAt: number;
  length?: number | null;
  ranges: boolean;
};

function mediaHeaders(o: HeaderOpts): Headers {
  const name = safeName(o.filename || o.title) || `Zefron-${o.id}`;
  const file = `${name}.${extFor(o.contentType, o.type)}`;
  const ascii = file.replace(/[^\x20-\x7e]/g, "_").replace(/"/g, "'");
  const ms = Date.now() - o.startedAt;
  const h = new Headers({
    "Content-Type": o.contentType,
    "Content-Disposition": `attachment; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(file)}`,
    "Cache-Control": "private, no-store",
    "X-Cache": o.cache,
    "X-Response-Time-Ms": String(ms),
    "Server-Timing": `ready;dur=${ms}`,
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Expose-Headers": "X-Cache, X-Response-Time-Ms, X-RateLimit-Limit, X-RateLimit-Remaining, X-RateLimit-Reset, Server-Timing, Content-Disposition, Content-Range, Accept-Ranges",
  });
  if (o.ranges) h.set("Accept-Ranges", "bytes");
  if (o.length) h.set("Content-Length", String(o.length));
  return h;
}

function bytesResponse(e: RamEntry, o: Omit<HeaderOpts, "length" | "ranges" | "contentType" | "title">, req: Request): Response {
  const size = e.bytes.byteLength;
  const range = parseRange(req.headers.get("range"), size);
  const base = { ...o, contentType: e.contentType, title: e.title, ranges: true };
  if (range === "invalid") {
    const h = mediaHeaders({ ...base, length: null });
    h.set("Content-Range", `bytes */${size}`);
    return new Response(null, { status: 416, headers: h });
  }
  if (range) {
    const part = e.bytes.subarray(range.start, range.end + 1);
    const h = mediaHeaders({ ...base, length: part.byteLength });
    h.set("Content-Range", `bytes ${range.start}-${range.end}/${size}`);
    return new Response(part as BodyInit, { status: 206, headers: h });
  }
  return new Response(e.bytes as BodyInit, { headers: mediaHeaders({ ...base, length: size }) });
}

async function diskResponse(
  e: DiskEntry,
  o: Omit<HeaderOpts, "length" | "ranges" | "contentType" | "title">,
  req: Request,
): Promise<Response | null> {
  let file: Deno.FsFile;
  try {
    file = await Deno.open(e.path, { read: true });
  } catch {
    dropDisk(keyOf(e.type, e.id));
    return null;
  }
  const base = { ...o, contentType: e.contentType, title: e.title, ranges: true };
  const range = parseRange(req.headers.get("range"), e.size);
  if (range === "invalid") {
    file.close();
    const h = mediaHeaders({ ...base, length: null });
    h.set("Content-Range", `bytes */${e.size}`);
    return new Response(null, { status: 416, headers: h });
  }
  if (!range) return new Response(file.readable, { headers: mediaHeaders({ ...base, length: e.size }) });

  await file.seek(range.start, Deno.SeekMode.Start);
  let remaining = range.end - range.start + 1;
  const length = remaining;
  const body = new ReadableStream<Uint8Array>({
    async pull(controller) {
      if (remaining <= 0) {
        file.close();
        controller.close();
        return;
      }
      const buf = new Uint8Array(Math.min(256 * 1024, remaining));
      const n = await file.read(buf);
      if (n === null) {
        file.close();
        controller.close();
        return;
      }
      remaining -= n;
      controller.enqueue(buf.subarray(0, n));
    },
    cancel() {
      try { file.close(); } catch { /* already closed */ }
    },
  });
  const h = mediaHeaders({ ...base, length });
  h.set("Content-Range", `bytes ${range.start}-${range.end}/${e.size}`);
  return new Response(body, { status: 206, headers: h });
}

// ─── Telegram cache ─────────────────────────────────────────

export type TgRecord = {
  videoId: string;
  type: MediaType;
  fileId: string;
  messageId: number;
  size: number;
  contentType: string;
  title: string;
  createdAt: Date;
};

const tgToken = () => env("TELEGRAM_BOT_TOKEN");
const tgChannel = () => env("TELEGRAM_CACHE_CHANNEL_ID") || env("TELEGRAM_CHANNEL_ID");
export const telegramCacheEnabled = () => Boolean(tgToken() && tgChannel());

const tgMem = new Map<string, { rec: TgRecord; until: number }>();
let tgIndexReady = false;

async function tgCollection() {
  const db = await getDb();
  if (!db) return null;
  const col = db.collection<TgRecord>("media_cache");
  if (!tgIndexReady) {
    tgIndexReady = true;
    await col.createIndex({ videoId: 1, type: 1 }, { unique: true }).catch(() => {});
  }
  return col;
}

export async function getTgRecord(id: string, type: MediaType): Promise<TgRecord | null> {
  const key = keyOf(type, id);
  const mem = tgMem.get(key);
  if (mem && mem.until > Date.now()) return mem.rec;
  try {
    const col = await tgCollection();
    if (!col) return null;
    let rec = await col.findOne({ videoId: id, type });
    if (!rec && type === "audio") {
      // Songs cached by the previous version live in `audio_cache`.
      const db = await getDb();
      const old = await db?.collection("audio_cache").findOne({ videoId: id, format: "mp3", provider: "telegram" });
      if (old?.telegramFileId && old?.telegramMessageId) {
        rec = {
          videoId: id, type: "audio", fileId: String(old.telegramFileId), messageId: Number(old.telegramMessageId),
          size: Number(old.size || 0), contentType: String(old.contentType || "audio/mpeg"),
          title: String(old.title || ""), createdAt: old.createdAt || new Date(),
        };
      }
    }
    if (rec) tgMem.set(key, { rec, until: Date.now() + 10 * 60_000 });
    return rec ?? null;
  } catch {
    return null;
  }
}

async function tgCall(method: string, body: unknown, ms = 15_000): Promise<any | null> {
  try {
    const res = await fetch(`https://api.telegram.org/bot${tgToken()}/${method}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(ms),
    });
    const data = await res.json();
    return data?.ok ? data.result : null;
  } catch {
    return null;
  }
}

const tgUrlCache = new Map<string, { url: string; until: number }>();
async function tgFileUrl(fileId: string): Promise<string | null> {
  const hit = tgUrlCache.get(fileId);
  if (hit && hit.until > Date.now()) return hit.url;
  const file = await tgCall("getFile", { file_id: fileId });
  if (!file?.file_path) return null;
  const url = `https://api.telegram.org/file/bot${tgToken()}/${file.file_path}`;
  tgUrlCache.set(fileId, { url, until: Date.now() + 45 * 60_000 });
  if (tgUrlCache.size > 2_000) tgUrlCache.delete(tgUrlCache.keys().next().value as string);
  return url;
}

let uploadTail: Promise<unknown> = Promise.resolve();
let uploadReadyAt = 0;

async function uploadViaBotApi(e: DiskEntry): Promise<TgRecord | null> {
  const ct = e.contentType;
  const asAudio = e.type === "audio" && (ct.includes("mpeg") || ct.includes("mp4"));
  const asVideo = e.type === "video" && ct.includes("mp4");
  const method = asAudio ? "sendAudio" : asVideo ? "sendVideo" : "sendDocument";
  const field = asAudio ? "audio" : asVideo ? "video" : "document";
  const bytes = await Deno.readFile(e.path);
  const filename = `zefron-${e.id}.${extFor(ct, e.type)}`;

  for (let attempt = 0; attempt <= TG_UPLOAD_RETRIES; attempt++) {
    try {
      const form = new FormData();
      form.set("chat_id", tgChannel());
      form.set("caption", `Zefron cache\n${e.type.toUpperCase()} • ${e.id}`);
      if (asVideo) form.set("supports_streaming", "true");
      if (asAudio && e.title) form.set("title", e.title.slice(0, 120));
      form.set(field, new File([bytes], filename, { type: ct }));
      const res = await fetch(`https://api.telegram.org/bot${tgToken()}/${method}`, {
        method: "POST",
        body: form,
        signal: AbortSignal.timeout(180_000),
      });
      const payload = await res.json().catch(() => null);
      const msg = res.ok && payload?.ok ? payload.result : null;
      const fileId = msg?.audio?.file_id || msg?.video?.file_id || msg?.document?.file_id;
      if (fileId && msg?.message_id) {
        return {
          videoId: e.id, type: e.type, fileId, messageId: msg.message_id,
          size: e.size, contentType: ct, title: e.title, createdAt: new Date(),
        };
      }
      const retryable = res.status === 429 || res.status >= 500;
      if (!retryable || attempt >= TG_UPLOAD_RETRIES) return null;
      const retryAfter = Number(payload?.parameters?.retry_after || 0) * 1_000;
      await sleep(Math.max(retryAfter, Math.min(15_000, 1_000 * 2 ** attempt)));
    } catch {
      if (attempt >= TG_UPLOAD_RETRIES) return null;
      await sleep(Math.min(15_000, 1_000 * 2 ** attempt));
    }
  }
  return null;
}

/** Big files (and Bot API failures): upload with MTProto, limit 2 GB. */
async function uploadViaMtproto(e: DiskEntry): Promise<TgRecord | null> {
  const ct = e.contentType;
  const sent = await mtUpload({
    path: e.path,
    filename: `zefron-${e.id}.${extFor(ct, e.type)}`,
    mime: ct,
    size: e.size,
    kind: e.type,
    title: e.title,
    caption: `Zefron cache\n${e.type.toUpperCase()} • ${e.id}`,
  });
  if (!sent) return null;
  // MTProto does not return a Bot API file_id: fileId stays empty and the file is read back by message id.
  return {
    videoId: e.id, type: e.type, fileId: "", messageId: sent.messageId,
    size: e.size, contentType: ct, title: e.title, createdAt: new Date(),
  };
}

async function uploadToTelegram(e: DiskEntry): Promise<TgRecord | null> {
  if (e.size > BOT_UPLOAD_LIMIT) return await uploadViaMtproto(e);
  const viaBot = await uploadViaBotApi(e);
  if (viaBot || !mtprotoEnabled()) return viaBot;
  return await uploadViaMtproto(e);
}

function queueUpload(e: DiskEntry): Promise<TgRecord | null> {
  const run = uploadTail.catch(() => {}).then(async () => {
    const wait = uploadReadyAt - Date.now();
    if (wait > 0) await sleep(wait);
    try {
      return await uploadToTelegram(e);
    } finally {
      uploadReadyAt = Date.now() + TG_UPLOAD_DELAY_MS;
    }
  });
  uploadTail = run;
  return run;
}

const tgJobs = new Map<string, Promise<{ record: TgRecord | null; error?: "too_large" | "unavailable" }>>();

/** Make sure the file is stored in the Telegram cache channel (used by the bot and for background caching). */
export function ensureOnTelegram(
  id: string,
  type: MediaType,
  force = false,
): Promise<{ record: TgRecord | null; error?: "too_large" | "unavailable" }> {
  const key = keyOf(type, id);
  const active = tgJobs.get(key);
  if (active) return active;
  const job = (async () => {
    if (force) {
      // /reload: throw away the local copies, download again, replace the Telegram file.
      dropDisk(key);
      ram.delete(key);
    } else {
      const existing = await getTgRecord(id, type);
      if (existing) return { record: existing };
    }
    if (!telegramCacheEnabled()) return { record: null, error: "unavailable" as const };
    const entry = await ensureOnDisk(id, type);
    if (!entry) return { record: null, error: "unavailable" as const };
    if (entry.size > tgUploadLimit()) return { record: null, error: "too_large" as const };
    const record = await queueUpload(entry);
    if (!record) return { record: null, error: "unavailable" as const };
    tgMem.set(key, { rec: record, until: Date.now() + 10 * 60_000 });
    try {
      const col = await tgCollection();
      await col?.replaceOne({ videoId: id, type }, record, { upsert: true });
    } catch (err) {
      console.warn("media_cache write failed:", String(err).slice(0, 120));
    }
    return { record };
  })().finally(() => {
    tgJobs.delete(key);
  });
  tgJobs.set(key, job);
  return job;
}

// ─── Public API ─────────────────────────────────────────────

/** Get the file onto local disk without answering any HTTP client (bot deliveries, background caching). */
export async function ensureOnDisk(id: string, type: MediaType): Promise<DiskEntry | null> {
  await mediaCacheReady;
  const key = keyOf(type, id);
  const hit = diskGet(type, id);
  if (hit) return hit;
  const claim = claimJob(key);
  if (!claim) {
    const running = diskJobs.get(key);
    const entry = running ? await withTimeout(running, RACE_TIMEOUT_MS * 2).catch(() => null) : null;
    return entry ?? diskGet(type, id);
  }
  let entry: DiskEntry | null = null;
  try {
    const won = await raceProviders(id, type);
    if (won?.response.body) {
      entry = await persistStream(type, id, won.response.body, won.response.headers.get("content-type") || "", won.title);
    }
  } finally {
    claim.done(entry);
  }
  return entry;
}

export type ServeResult = { response: Response | null; cache: string; error?: string };

export async function serveMedia(
  id: string,
  type: MediaType,
  req: Request,
  opts: { filename?: string } = {},
): Promise<ServeResult> {
  const startedAt = Date.now();
  await mediaCacheReady;
  const key = keyOf(type, id);
  const common = (cache: string) => ({ id, type, filename: opts.filename, cache, startedAt });

  // 1) RAM
  const inRam = ramGet(key);
  if (inRam) return { response: bytesResponse(inRam, common("HIT-RAM"), req), cache: "HIT-RAM" };

  // 2) Disk (and promote small audio files to RAM for next time)
  const fromDisk = async (): Promise<ServeResult | null> => {
    const entry = diskGet(type, id);
    if (!entry) return null;
    const response = await diskResponse(entry, common("HIT-DISK"), req);
    if (!response) return null;
    if (entry.size <= RAM_MAX_FILE) {
      void Deno.readFile(entry.path)
        .then((bytes) => ramPut(key, { bytes, contentType: entry.contentType, title: entry.title }))
        .catch(() => {});
    }
    return { response, cache: "HIT-DISK" };
  };
  const disked = await fromDisk();
  if (disked) return disked;

  // 3) Somebody else is already downloading this file: wait for it instead of asking the providers again.
  let claim = claimJob(key);
  if (!claim) {
    const running = diskJobs.get(key);
    if (running) await withTimeout(running, RACE_TIMEOUT_MS * 2).catch(() => null);
    const again = await fromDisk();
    if (again) return again;
    claim = claimJob(key); // the other download failed: try ourselves (may still be null if a third request got there first)
  }

  // Stream a remote body to the user and, at the same time, to the disk cache.
  const teeToUser = (
    body: ReadableStream<Uint8Array>,
    contentTypeRaw: string,
    title: string,
    length: string | null,
    cache: string,
  ): Response => {
    const contentType = normalizeType(contentTypeRaw, type);
    const lengthNum = Number(length) || 0;
    let userBody = body;
    if (!lengthNum || lengthNum <= MAX_FILE_BYTES) {
      const [a, b] = body.tee();
      userBody = a;
      void persistStream(type, id, b, contentTypeRaw, title).then((entry) => {
        claim?.done(entry);
        if (entry && telegramCacheEnabled()) void ensureOnTelegram(id, type).catch(() => {});
      });
    } else {
      claim?.done(null);
    }
    return new Response(userBody, {
      headers: mediaHeaders({ ...common(cache), contentType, title, length: lengthNum || null, ranges: false }),
    });
  };

  try {
    // 4) Telegram cache channel (files up to 20 MB can be read back through the Bot API)
    const rec = await getTgRecord(id, type);
    if (rec && telegramCacheEnabled()) {
      // 4a) Bot API read-back (only works up to 20 MB)
      if (rec.fileId && rec.size <= TG_DOWNLOAD_LIMIT) {
        try {
          const url = await tgFileUrl(rec.fileId);
          if (url) {
            const res = await fetchHeaders(url, { headers: { "User-Agent": UA } }, 10_000);
            if (res.ok && res.body) {
              return {
                response: teeToUser(res.body, rec.contentType, rec.title, res.headers.get("content-length"), "HIT-TELEGRAM"),
                cache: "HIT-TELEGRAM",
              };
            }
            await res.body?.cancel();
          }
        } catch { /* fall through */ }
      }
      // 4b) MTProto read-back: any size up to 2 GB (needs api_id + api_hash)
      if (mtprotoEnabled() && rec.messageId) {
        const stream = await mtDownloadStream(rec.messageId);
        if (stream) {
          return {
            response: teeToUser(stream, rec.contentType, rec.title, rec.size ? String(rec.size) : null, "HIT-TELEGRAM"),
            cache: "HIT-TELEGRAM",
          };
        }
      }
    }

    // 5) Provider race
    const won = await raceProviders(id, type, req.signal);
    if (!won?.response.body) {
      claim?.done(null);
      return { response: null, cache: "MISS", error: "No provider could serve this media right now" };
    }
    return {
      response: teeToUser(
        won.response.body,
        won.response.headers.get("content-type") || "",
        won.title,
        won.response.headers.get("content-length"),
        "MISS",
      ),
      cache: "MISS",
    };
  } catch (err) {
    claim?.done(null);
    throw err;
  }
}

export function getMediaStats() {
  return {
    providers: PROVIDERS.map((p) => {
      const s = providerStats.get(p.name);
      return {
        name: p.name,
        enabled: p.enabled,
        types: p.types,
        wins: s?.wins ?? 0,
        fails: s?.fails ?? 0,
        avg_win_ms: s?.wins ? Math.round(s.winMs / s.wins) : null,
      };
    }),
    ram: { entries: ram.size, bytes: ramBytes, max_bytes: RAM_MAX_BYTES },
    disk: { entries: disk.size, bytes: diskBytes, max_bytes: DISK_MAX_BYTES },
    telegram_cache: telegramCacheEnabled(),
    mtproto_large_files: mtprotoEnabled(),
    max_upload_mb: Math.round(tgUploadLimit() / MB),
  };
}
