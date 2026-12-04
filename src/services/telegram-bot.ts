/**
 * Telegram bots
 *
 *  - Output bot (TELEGRAM_OUTPUT_BOT_TOKEN): what users talk to. /start, API keys,
 *    usage, /song and /video delivery.
 *  - Input bot (TELEGRAM_BOT_TOKEN): owns the cache channel; only needed for
 *    uploads and the admin /reload command.
 */
import {
  DAILY_LIMIT,
  getKeyStatus,
  getQuota,
  isOwner,
  getStoredKey, issueApiKey,
  KEY_TTL_DAYS,
  refundQuota,
  reserveQuota,
  revokeApiKey,
} from "./api-keys.ts";
import { ensureOnTelegram, getTgRecord, type MediaType, parseVideoId, tgUploadLimit } from "./media.ts";
import { checkUser, isUserBlocked } from "./guard.ts";
import { getPlatformStats, getUserStats, type MyStats, noteRequest, type Platform, touchUser } from "./stats.ts";
import { ownerCallback, ownerCommand, type Reply } from "./admin.ts";
import type { YTMusic } from "./ytmusic.ts";

type BotConfig = { token: string; channelId: string; adminChatId?: string };

const START_IMAGE = (Deno.env.get("START_IMAGE_URL") || "https://PurviBox.vercel.app/1793959023191.jpg").trim();
const DEFAULT_API_BASE = Deno.env.get("DOMAIN")?.match(/^[a-z0-9.-]+\.[a-z]{2,}$/i)
  ? `https://${Deno.env.get("DOMAIN")}`
  : "http://localhost:8000";
const API_BASE = (Deno.env.get("API_BASE_URL") || DEFAULT_API_BASE).trim().replace(/\/+$/, "");
const DEMO_VIDEO_ID = "G8PU1HjZZj4";

function channelId(): string | undefined {
  return (Deno.env.get("TELEGRAM_CACHE_CHANNEL_ID") || Deno.env.get("TELEGRAM_CHANNEL_ID"))?.trim() || undefined;
}

function buildConfig(tokenName: string): BotConfig | null {
  const token = Deno.env.get(tokenName)?.trim();
  const channel = channelId();
  if (!token) {
    console.warn(`Telegram: ${tokenName} missing; bot disabled`);
    return null;
  }
  if (!channel) {
    console.warn("Telegram cache channel missing; media delivery disabled");
    if (tokenName === "TELEGRAM_BOT_TOKEN") return null;
  }
  return { token, channelId: channel || "", adminChatId: Deno.env.get("TELEGRAM_ADMIN_CHAT_ID")?.trim() || undefined };
}
const config = () => buildConfig("TELEGRAM_BOT_TOKEN");
const outputConfig = () => buildConfig("TELEGRAM_OUTPUT_BOT_TOKEN");

// ─── Telegram helpers ───────────────────────────────────────

async function telegramApi(
  token: string,
  method: string,
  body: unknown,
  timeoutMs = 35_000,
  signal?: AbortSignal,
): Promise<any | null> {
  try {
    const requestSignal = signal ? AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]) : AbortSignal.timeout(timeoutMs);
    const response = await fetch(`https://api.telegram.org/bot${token}/${method}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
      signal: requestSignal,
    });
    const data = await response.json().catch(() => null);
    if (!data?.ok) {
      const code = Number(data?.error_code || response.status);
      const hint = code === 409 ? " (another polling instance or active webhook)" : code === 401 ? " (invalid bot token)" : code === 429 ? " (rate limited)" : "";
      console.warn(`Telegram ${method} failed: HTTP ${code}${hint}`);
    }
    return data?.ok ? data.result : null;
  } catch {
    if (!signal?.aborted) console.warn(`Telegram ${method}: network error or timeout`);
    return null;
  }
}

type Keyboard = { inline_keyboard: Array<Array<{ text: string; callback_data: string }>> };

async function sendMessage(
  token: string,
  chatId: string | number,
  text: string,
  options: { html?: boolean; keyboard?: Keyboard } = {},
): Promise<void> {
  await telegramApi(token, "sendMessage", {
    chat_id: chatId,
    text,
    disable_web_page_preview: true,
    ...(options.html ? { parse_mode: "HTML" } : {}),
    ...(options.keyboard ? { reply_markup: options.keyboard } : {}),
  });
}

async function editMessage(
  token: string,
  chatId: string | number,
  messageId: number,
  reply: Reply,
): Promise<void> {
  const ok = await telegramApi(token, "editMessageText", {
    chat_id: chatId,
    message_id: messageId,
    text: reply.text,
    parse_mode: "HTML",
    disable_web_page_preview: true,
    ...(reply.keyboard ? { reply_markup: reply.keyboard } : {}),
  });
  if (!ok) await sendMessage(token, chatId, reply.text, { html: true, keyboard: reply.keyboard });
}

/** Shows a screen by EDITING the message the user tapped (text or photo caption); sends a new one if that is not possible. */
async function showScreen(
  token: string,
  chatId: string | number,
  messageId: number | null,
  text: string,
  keyboard?: Keyboard,
): Promise<void> {
  if (messageId) {
    const body = {
      chat_id: chatId,
      message_id: messageId,
      parse_mode: "HTML",
      ...(keyboard ? { reply_markup: keyboard } : {}),
    };
    const edited = await telegramApi(token, "editMessageText", { ...body, text, disable_web_page_preview: true }) ??
      await telegramApi(token, "editMessageCaption", { ...body, caption: text });
    if (edited) return;
  }
  await sendMessage(token, chatId, text, { html: true, keyboard });
}

const esc = (value: string) => value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

function istDate(date: Date): string {
  return new Intl.DateTimeFormat("en-IN", {
    dateStyle: "medium",
    timeStyle: "short",
    timeZone: "Asia/Kolkata",
  }).format(date) + " IST";
}

// ─── Messages (English) ─────────────────────────────────────

const MSG = {
    searchHint: "🔎 Send a <b>song name</b>, e.g.\n<code>kesariya arijit singh</code>\n\nOr send a YouTube <b>link</b>.",
    needName: "🔎 Send a song name, e.g. <code>/search tum hi ho</code>",
    noResults: "😕 No songs found. Try the song name with the artist, or send a YouTube link.",
    searchFailed: "😕 Search is not working right now. Please try again in a moment.",
    results: "🔎 Results for <b>{q}</b>\nTap a song to get it (🎬 = video):\n<i>Not it? Add the artist name and search again.</i>",
    preparing: "⏳ Preparing your {what}… just a few seconds.",
    song: "🎵 song",
    video: "🎬 video",
    busy: "⏳ This file is already being prepared. You will receive it as soon as it is ready.",
    blocked: "🚫 Your access is blocked. Contact the owner.",
    slowDown: "⏳ Too many requests. Please wait {s}s and try again.",
    limitReached: "⛔ Today's limit ({n} downloads) has been reached.\nResets: {t}",
    tooLarge: "⚠️ This file is larger than {mb} MB and cannot be sent on Telegram. Please try a shorter video.",
    fetchFailed: "😕 Could not fetch this file right now. Please try again later. (It was not counted.)",
    deliverFailed: "😕 Could not deliver the file. Please try again later.",
    wentWrong: "😕 Something went wrong. Please try again later.",
    moreVideo: "🎬 Get the video",
    moreAudio: "🎵 Audio only",
    moreSearch: "🔎 Search more",
    privateOnly: "Please open the bot in a private chat.",
} as const;
const t = (key: keyof typeof MSG, vars: Record<string, string | number> = {}): string =>
  MSG[key].replace(/\{(\w+)\}/g, (_, k) => String(vars[k] ?? ""));

// ─── Friendly helpers: menu, typing indicator, song search ──

let ytmusicRef: YTMusic | null = null;

const BOT_COMMANDS = [
  { command: "start", description: "Start & main menu" },
  { command: "song", description: "Get a song (name, ID or link)" },
  { command: "video", description: "Get a video (ID or link)" },
  { command: "search", description: "Search songs by name" },
  { command: "apikey", description: "Show your API key" },
  { command: "usage", description: "Your usage & limits" },
  { command: "help", description: "How to use this bot" },
];

/** Shows the command list next to the message box in Telegram. */
async function registerCommands(token: string): Promise<void> {
  await telegramApi(token, "setMyCommands", { commands: BOT_COMMANDS });
}

/** "typing..." / "sending audio..." indicator, refreshed until stop() is called. */
function showAction(token: string, chatId: string, action: string): () => void {
  const send = () => void telegramApi(token, "sendChatAction", { chat_id: chatId, action }, 5_000);
  send();
  const timer = setInterval(send, 4_500); // Telegram hides the indicator after ~5 s
  return () => clearInterval(timer);
}

type SearchHit = { id: string; title: string; artist: string; duration: string };

const searchCache = new Map<string, { at: number; hits: SearchHit[] }>();
const searchCooldown = new Map<string, number>();
const SEARCH_CACHE_MS = 10 * 60_000;
const SEARCH_COOLDOWN_MS = 2_000;

// Keep the maps small on a long-running VPS.
setInterval(() => {
  const now = Date.now();
  for (const [key, v] of searchCache) if (now - v.at > SEARCH_CACHE_MS) searchCache.delete(key);
  for (const [key, at] of searchCooldown) if (now - at > 60_000) searchCooldown.delete(key);
}, 5 * 60_000);

async function searchSongs(query: string): Promise<SearchHit[]> {
  const key = query.trim().toLowerCase();
  const cached = searchCache.get(key);
  if (cached && Date.now() - cached.at < SEARCH_CACHE_MS) return cached.hits;
  if (!ytmusicRef) return [];
  const data: any = await ytmusicRef.search(query, "songs");
  const hits: SearchHit[] = (data?.results || [])
    .filter((r: any) => r?.videoId && /^[A-Za-z0-9_-]{11}$/.test(r.videoId))
    .slice(0, 5)
    .map((r: any) => ({
      id: r.videoId,
      title: String(r.title || "Unknown").slice(0, 60),
      artist: String(r.artists?.[0]?.name || "").slice(0, 40),
      duration: String(r.duration || ""),
    }));
  if (hits.length) searchCache.set(key, { at: Date.now(), hits });
  return hits;
}

async function handleSearchQuery(token: string, chatId: string, senderId: string, query: string): Promise<void> {
  const q = query.trim().slice(0, 100);
  if (q.length < 2) {
    return await sendMessage(token, chatId, t("needName"), { html: true });
  }
  const last = searchCooldown.get(senderId) ?? 0;
  if (Date.now() - last < SEARCH_COOLDOWN_MS) return; // silently ignore rapid-fire searches
  searchCooldown.set(senderId, Date.now());

  const stop = showAction(token, chatId, "typing");
  try {
    const hits = await searchSongs(q);
    if (!hits.length) {
      return await sendMessage(token, chatId, t("noResults"));
    }
    const rows = hits.map((h) => [
      {
        text: `🎵 ${h.title}${h.artist ? ` – ${h.artist}` : ""}${h.duration ? ` (${h.duration})` : ""}`.slice(0, 60),
        callback_data: `dl_a:${h.id}`,
      },
      { text: "🎬", callback_data: `dl_v:${h.id}` },
    ]);
    await sendMessage(
      token, chatId,
      t("results", { q: esc(q) }),
      { html: true, keyboard: { inline_keyboard: rows } },
    );
  } catch (err) {
    console.warn("Bot search failed:", String(err).slice(0, 120));
    await sendMessage(token, chatId, t("searchFailed"));
  } finally {
    stop();
  }
}

function helpCard(): string {
  return (
    `<b>📖 How to use Zefron Bot</b>\n\n` +
    `<b>1️⃣ Type a song name</b>\nExample: <code>kesariya arijit singh</code> — pick a result and it arrives in seconds.\n\n` +
    `<b>2️⃣ Or send a YouTube link / ID</b>\nA plain link gives you the 🎵 song. For 🎬 video use <code>/video &lt;link&gt;</code>.\n\n` +
    `<b>3️⃣ Developers</b>\n<code>/apikey</code> — your API key, any time · <code>/docs</code> — API docs\n\n` +
    `Free plan: ${DAILY_LIMIT} downloads / day.`
  );
}

// ─── Cards ──────────────────────────────────────────────────

const menuKeyboard = (): Keyboard => ({
  inline_keyboard: [
    [{ text: "🔎 Search a song", callback_data: "search_hint" }],
    [{ text: "🔑 My API Key", callback_data: "api_key" }, { text: "📊 My Usage", callback_data: "usage" }],
    [{ text: "📖 Help", callback_data: "help" }, { text: "📚 API Docs", callback_data: "api_docs" }],
  ],
});

const backRow = [{ text: "⬅️ Back", callback_data: "home" }];

const keyKeyboard = (): Keyboard => ({
  inline_keyboard: [
    [{ text: "📊 My Usage", callback_data: "usage" }, { text: "📚 API Docs", callback_data: "api_docs" }],
    backRow,
  ],
});

const backKeyboard = (): Keyboard => ({ inline_keyboard: [backRow] });

function startCaption(name: string): string {
  const who = esc(name || "friend");
  return (
    `<b>🎧 Zefron Music Bot</b>\n\nHello <b>${who}</b>! Get any YouTube <b>song</b> or <b>video</b> right here — fast and free.\n\n` +
    `<b>⚡ Just 2 steps</b>\n1️⃣ Type a song name (e.g. <code>tum hi ho</code>)\n2️⃣ Tap the result — done!\n\n` +
    `You can also send a YouTube link.\n🆓 ${DAILY_LIMIT} downloads / day · repeat songs arrive instantly`
  );
}

function downloadUrl(key: string, type: MediaType, videoId = DEMO_VIDEO_ID): string {
  return `${API_BASE}/download?url=${videoId}&type=${type}&api_key=${key}`;
}

function apiKeyCard(key: string, expiresAt: Date, used?: number, limit?: number | null): string {
  const daysLeft = Math.max(0, Math.ceil((expiresAt.getTime() - Date.now()) / 86_400_000));
  return (
    `<b>🔑 Your Zefron API Key</b>\n\n` +
    `<code>${key}</code>\n<i>(tap the key to copy)</i>\n\n` +
    `<b>Status:</b> 🟢 Active · ${daysLeft} days left\n` +
    `<b>Valid till:</b> ${istDate(expiresAt)}\n` +
    (used === undefined
      ? `<b>Limit:</b> ${DAILY_LIMIT} downloads / day\n\n`
      : `<b>Used today:</b> ${used}${limit === null ? " (unlimited 👑)" : ` / ${limit}`}\n\n`) +
    `<b>🎵 Audio demo</b>\n<code>${esc(downloadUrl(key, "audio"))}</code>\n\n` +
    `<b>🎬 Video demo</b>\n<code>${esc(downloadUrl(key, "video"))}</code>\n\n` +
    `Replace <code>${DEMO_VIDEO_ID}</code> with any YouTube video ID or link.\n` +
    `Send /apikey any time to see this key again. Keep it private — generating a new key deactivates this one.`
  );
}

function keyStatusCard(expiresAt: Date, used: number, limit: number | null): string {
  const daysLeft = Math.max(0, Math.ceil((expiresAt.getTime() - Date.now()) / 86_400_000));
  return (
    `<b>🔑 Your API key is active</b>\n\n` +
    `<b>Valid till:</b> ${istDate(expiresAt)} (${daysLeft} days left)\n` +
    `<b>Used today:</b> ${used}${limit === null ? " (unlimited 👑)" : ` / ${limit}`}\n\n` +
    `This key was created before keys could be shown again, so it cannot be displayed. ` +
    `Tap <b>Generate new key</b> once — the new key can be viewed any time with /apikey. The old key stops working immediately.`
  );
}

const fmt = (n: number) => n.toLocaleString("en-US");

/** "Usage Telemetry" card: your activity, quota, platform last 24 h and lifetime. */
function usageCard(
  mine: MyStats,
  platform: Platform,
  quota: { limit: number | null; used: number; remaining: number | null; resetAt: Date },
  expiresAt?: Date,
): string {
  const keyLine = expiresAt
    ? `${istDate(expiresAt)} (${Math.max(0, Math.ceil((expiresAt.getTime() - Date.now()) / 86_400_000))} days left)`
    : "not created yet — send /apikey";
  const rank = mine.rank && mine.requests > 0 ? `<code>#${fmt(mine.rank)}</code> of <code>${fmt(mine.totalUsers)}</code>` : "<code>—</code>";
  const day = platform.last24h;
  const life = platform.lifetime;
  return (
    `╭━━━〔 📊 <b>𝐔sᴀɢᴇ 𝐓ᴇʟᴇᴍᴇᴛʀʏ</b> 〕━━━╮\n` +
    `┃ 👤 <b>Your Activity</b>\n` +
    `┃ • 🎵 Audio Streams: <code>${fmt(mine.audio)}</code>\n` +
    `┃ • 🎬 Video Streams: <code>${fmt(mine.video)}</code>\n` +
    `┃ • ⚡ Total Requests: <code>${fmt(mine.requests)}</code>\n` +
    `┃ • 🏆 Your Rank: ${rank}\n` +
    `┃\n` +
    `┃ 🎟 <b>Plan &amp; Quota</b>\n` +
    `┃ • Plan: ${quota.limit === null ? "👑 Owner (unlimited)" : "🆓 Free"}\n` +
    `┃ • Used Today: <code>${fmt(quota.used)}${quota.limit === null ? "" : ` / ${fmt(quota.limit)}`}</code>\n` +
    `┃ • Remaining: <code>${quota.remaining === null ? "unlimited" : fmt(quota.remaining)}</code>\n` +
    `┃ • Resets: ${istDate(quota.resetAt)}\n` +
    `┃ • Key Valid Till: ${keyLine}\n` +
    `┃\n` +
    `┃ 🔥 <b>Platform — Last 24h</b>\n` +
    `┃ • 🎵 Songs: <code>${fmt(day.audio)}</code>\n` +
    `┃ • 🎬 Videos: <code>${fmt(day.video)}</code>\n` +
    `┃ • 🚀 Requests: <code>${fmt(day.requests)}</code>\n` +
    `┃\n` +
    `┃ 🌐 <b>Platform — Lifetime</b>\n` +
    `┃ • 👥 Registered Users: <code>${fmt(platform.users)}</code>\n` +
    `┃ • 🎵 Total Audio Plays: <code>${fmt(life.audio)}</code>\n` +
    `┃ • 🎬 Total Video Plays: <code>${fmt(life.video)}</code>\n` +
    `┃ • 🚀 Total Requests: <code>${fmt(life.requests)}</code>\n` +
    `╰━━━━━━━━━━━━━━━━━━━━━━━╯`
  );
}

function apiDocsCard(): string {
  const base = API_BASE;
  return (
    `<b>📚 Zefron API Docs</b>\n\n` +
    `<b>Download</b>\n<code>GET ${esc(base)}/download?url=VIDEO_ID&amp;type=audio&amp;api_key=KEY</code>\n\n` +
    `<b>🎵 Audio demo</b>\n<code>${esc(downloadUrl("YOUR_API_KEY", "audio"))}</code>\n\n` +
    `<b>🎬 Video demo</b>\n<code>${esc(downloadUrl("YOUR_API_KEY", "video"))}</code>\n\n` +
    `<b>Parameters</b>\n` +
    `<code>url</code> — YouTube ID or link\n` +
    `<code>type</code> — audio or video\n` +
    `<code>api_key</code> — ZEFRONFREE...\n` +
    `<code>filename</code> — optional\n\n` +
    `<b>Usage check</b>\n<code>GET ${esc(base)}/usage?api_key=KEY</code>\n\n` +
    `<b>Speed (ms)</b>\n` +
    `Every response includes <code>X-Response-Time-Ms</code> and <code>X-Cache</code> headers:\n` +
    `• <code>HIT-RAM</code> / <code>HIT-DISK</code> — milliseconds\n` +
    `• <code>HIT-TELEGRAM</code> — served from the Telegram cache\n` +
    `• <code>MISS</code> — first request; 3 sources race and the fastest wins\n\n` +
    `<b>Errors</b>\n` +
    `401 <code>invalid_api_key</code> / <code>api_key_expired</code>\n` +
    `403 <code>api_key_blocked</code> / <code>ip_blocked</code>\n` +
    `429 <code>daily_limit_reached</code> / <code>rate_limited</code>\n` +
    `502 <code>media_unavailable</code>`
  );
}

// ─── Delivery (/song, /video) ───────────────────────────────

const deliveryJobs = new Set<string>();

async function deliver(
  token: string,
  chatId: string,
  channel: string,
  senderId: string,
  videoId: string,
  type: MediaType,
): Promise<void> {
  if (!channel) {
    await sendMessage(token, chatId, "Media delivery is not configured. API keys are still available.");
    return;
  }
  const jobKey = `${chatId}:${type}:${videoId}`;
  if (deliveryJobs.has(jobKey)) {
    await sendMessage(token, chatId, t("busy"));
    return;
  }
  deliveryJobs.add(jobKey);
  const startedAt = Date.now();
  const stopAction = showAction(token, chatId, type === "audio" ? "upload_voice" : "upload_video");
  let prep: any = null;
  try {
    const gate = checkUser(senderId);
    if (!gate.ok) {
      await sendMessage(
        token, chatId,
        gate.status === 403 ? t("blocked") : t("slowDown", { s: gate.retryAfter }),
      );
      return;
    }
    const quota = await reserveQuota(senderId);
    if (!quota.ok) {
      await sendMessage(
        token, chatId,
        t("limitReached", { n: quota.limit ?? 0, t: istDate(quota.resetAt) }),
      );
      return;
    }

    let record = await getTgRecord(videoId, type);
    const cached = Boolean(record);
    if (!record) {
      prep = await telegramApi(token, "sendMessage", {
        chat_id: chatId,
        text: t("preparing", { what: type === "audio" ? t("song") : t("video") }),
      });
      const result = await ensureOnTelegram(videoId, type);
      record = result.record;
      if (!record) {
        refundQuota(senderId);
        noteRequest(senderId, type, false);
        await sendMessage(
          token, chatId,
          result.error === "too_large"
            ? t("tooLarge", { mb: Math.round(tgUploadLimit() / 1048576) })
            : t("fetchFailed"),
        );
        return;
      }
    }

    const left = quota.remaining === null ? "👑 unlimited" : `${quota.remaining} left`;
    const caption = `<b>Zefron</b> • ⚡ ${Date.now() - startedAt} ms • ${cached ? "cached" : "fresh"} • ${left}`;
    const sent = await telegramApi(token, "copyMessage", {
      chat_id: chatId,
      from_chat_id: channel,
      message_id: record.messageId,
      caption,
      parse_mode: "HTML",
      // One-tap follow-ups under every delivered file.
      reply_markup: {
        inline_keyboard: [[
          {
            text: type === "audio" ? t("moreVideo") : t("moreAudio"),
            callback_data: `dl_${type === "audio" ? "v" : "a"}:${videoId}`,
          },
          { text: t("moreSearch"), callback_data: "search_hint" },
        ]],
      },
    });
    if (!sent) {
      refundQuota(senderId);
      noteRequest(senderId, type, false);
      await sendMessage(token, chatId, t("deliverFailed"));
    } else {
      noteRequest(senderId, type, true);
    }
  } catch (err) {
    refundQuota(senderId);
    console.warn("Telegram delivery failed:", String(err).slice(0, 160));
    await sendMessage(token, chatId, t("wentWrong"));
  } finally {
    if (prep?.message_id) void telegramApi(token, "deleteMessage", { chat_id: chatId, message_id: prep.message_id }, 5_000);
    stopAction();
    deliveryJobs.delete(jobKey);
  }
}

// ─── API key flows ──────────────────────────────────────────

async function showKey(
  token: string,
  chatId: string,
  senderId: string,
  regenerate: boolean,
  messageId: number | null = null,
): Promise<void> {
  try {
    if (!regenerate) {
      // Always show the current key in full, whenever the user asks.
      const stored = await getStoredKey(senderId);
      if (stored) {
        const quota = await getQuota(senderId);
        return await showScreen(token, chatId, messageId, apiKeyCard(stored.key, stored.expiresAt, quota.used, quota.limit), regenKeyboard());
      }
      const status = await getKeyStatus(senderId);
      if (status && !status.expired) {
        // Key created before keys became viewable: it cannot be shown, only replaced.
        const quota = await getQuota(senderId);
        return await showScreen(token, chatId, messageId, keyStatusCard(status.expiresAt, quota.used, quota.limit), regenKeyboard());
      }
    }
    const issued = await issueApiKey(senderId);
    if (!issued) {
      return await showScreen(token, chatId, messageId, "Could not generate an API key right now. Please try again later.", backKeyboard());
    }
    await showScreen(token, chatId, messageId, apiKeyCard(issued.key, issued.expiresAt), regenKeyboard());
  } catch (err) {
    console.error("showKey failed:", err);
    await showScreen(token, chatId, messageId, "Could not load your API key. Please try again later.", backKeyboard());
  }
}

const regenKeyboard = (): Keyboard => ({
  inline_keyboard: [
    [{ text: "🔄 Generate new key", callback_data: "key_regen" }],
    [{ text: "📊 My Usage", callback_data: "usage" }, { text: "📚 API Docs", callback_data: "api_docs" }],
    backRow,
  ],
});

async function showUsage(token: string, chatId: string, senderId: string, messageId: number | null = null): Promise<void> {
  const [quota, status, mine, platform] = await Promise.all([
    getQuota(senderId),
    getKeyStatus(senderId).catch(() => null),
    getUserStats(senderId),
    getPlatformStats(),
  ]);
  await showScreen(
    token, chatId, messageId,
    usageCard(mine, platform, quota, status && !status.expired ? status.expiresAt : undefined),
    keyKeyboard(),
  );
}

// ─── Output bot ─────────────────────────────────────────────

async function handleStart(token: string, chatId: string, firstName: string): Promise<void> {
  const caption = startCaption(firstName);
  const sent = await telegramApi(token, "sendPhoto", {
    chat_id: chatId,
    photo: START_IMAGE,
    caption,
    parse_mode: "HTML",
    reply_markup: menuKeyboard(),
  });
  if (!sent) await sendMessage(token, chatId, caption, { html: true, keyboard: menuKeyboard() });
}

function handleAdminCommand(
  token: string,
  chatId: string,
  senderId: string,
  command: string,
  adminChatId?: string,
): boolean {
  if (command !== "/ping" && command !== "/status" && command !== "/restart") return false;
  const allowed = isOwner(senderId) || isOwner(chatId) || Boolean(adminChatId && (chatId === adminChatId || senderId === adminChatId));
  if (!allowed) return true;
  if (command === "/ping") {
    void sendMessage(token, chatId, "pong — bots online");
  } else if (command === "/status") {
    void sendMessage(
      token, chatId,
      `Zefron bot status: online\nInput bot: ${config() ? "enabled" : "disabled"}\nOutput bot: ${outputConfig() ? "enabled" : "disabled"}`,
    );
  } else {
    void sendMessage(token, chatId, "Restarting bot polling...");
    restartTelegramBots();
  }
  return true;
}

async function processOutputUpdate(current: BotConfig, update: any): Promise<void> {
  const { token, channelId: channel, adminChatId } = current;
  if (update.callback_query) {
    await processCallback(token, channel, update.callback_query);
    return;
  }
  const message = update.message;
  const text = String(message?.text || "").trim();
  if (!message || !text) return;

  const chatId = String(message.chat?.id || "");
  const senderId = String(message.from?.id || "");
  if (!chatId || !senderId) return;
  const [rawCommand, input] = text.split(/\s+/);
  const command = rawCommand.toLowerCase().split("@")[0];
  touchUser(senderId, {
    name: String(message.from?.first_name || ""),
    username: String(message.from?.username || ""),
  });
  if (handleAdminCommand(token, chatId, senderId, command, adminChatId)) return;

  // Owner panel: /admin /users /user /block /unblock /blocklist
  if (isOwner(senderId) && message.chat?.type === "private") {
    const reply = await ownerCommand(command, text.split(/\s+/).slice(1));
    if (reply) {
      await sendMessage(token, chatId, reply.text, { html: true, keyboard: reply.keyboard });
      if (reply.notify) await sendMessage(token, reply.notify.userId, reply.notify.text);
      return;
    }
  }

  // Blocked users get nothing but a short notice.
  if (!isOwner(senderId) && isUserBlocked(senderId)) {
    return await sendMessage(token, chatId, "🚫 You are blocked from using this bot. Contact the owner if this is a mistake.");
  }

  switch (command) {
    case "/start":
      return await handleStart(token, chatId, String(message.from?.first_name || ""));
    case "/help":
      return await sendMessage(token, chatId, helpCard(), { html: true, keyboard: menuKeyboard() });
    case "/docs":
      return await sendMessage(token, chatId, apiDocsCard(), { html: true, keyboard: keyKeyboard() });
    case "/search":
      return await handleSearchQuery(token, chatId, senderId, text.split(/\s+/).slice(1).join(" "));
    case "/apikey":
    case "/key":
      if (message.chat?.type !== "private") {
        return await sendMessage(token, chatId, "🔒 API keys are only available in private chat. Please DM me /apikey.");
      }
      return await showKey(token, chatId, senderId, false);
    case "/usage":
      return await showUsage(token, chatId, senderId);
    case "/revokeapikey": {
      if (message.chat?.type !== "private") {
        return await sendMessage(token, chatId, "🔒 Please send this command in private chat.");
      }
      const revoked = await revokeApiKey(senderId).catch(() => false);
      return await sendMessage(
        token, chatId,
        revoked ? "✅ Your API key has been revoked." : "You do not have an active API key.",
      );
    }
    case "/song":
    case "/download":
    case "/video":
      break;
    default: {
      if (command.startsWith("/")) return;
      // A YouTube link works like /song.
      const linkId = parseVideoId(text);
      if (linkId) return await deliver(token, chatId, channel, senderId, linkId, "audio");
      // Plain text in a private chat = song search. Groups stay quiet to avoid noise.
      if (message.chat?.type === "private") return await handleSearchQuery(token, chatId, senderId, text);
      return;
    }
  }

  const rest = text.split(/\s+/).slice(1).join(" ");
  const videoId = rest && !/\s/.test(rest) ? parseVideoId(rest) : null;
  const type: MediaType = command === "/video" ? "video" : "audio";
  if (!videoId) {
    // "/song tum hi ho" -> search instead of an error.
    if (rest) return await handleSearchQuery(token, chatId, senderId, rest);
    return await sendMessage(
      token, chatId,
      `Send a song name or link after the command, e.g.\n<code>${command} tum hi ho</code>\n<code>${command} https://youtu.be/dQw4w9WgXcQ</code>`,
      { html: true },
    );
  }
  await deliver(token, chatId, channel, senderId, videoId, type);
}

async function processCallback(token: string, channel: string, query: any): Promise<void> {
  const callbackId = String(query.id || "");
  const data = String(query.data || "");
  const chatId = String(query.message?.chat?.id || "");
  const senderId = String(query.from?.id || "");
  if (!callbackId) return;
  const answer = (text?: string) =>
    telegramApi(token, "answerCallbackQuery", { callback_query_id: callbackId, ...(text ? { text, show_alert: true } : {}) });
  if (!chatId || !senderId) return void await answer();

  if (data.startsWith("adm_")) {
    await answer();
    if (!isOwner(senderId)) return;
    const reply = await ownerCallback(data);
    const messageId = Number(query.message?.message_id || 0);
    if (reply && messageId) await editMessage(token, chatId, messageId, reply);
    else if (reply) await sendMessage(token, chatId, reply.text, { html: true, keyboard: reply.keyboard });
    return;
  }
  if (!isOwner(senderId) && isUserBlocked(senderId)) return void await answer("You are blocked.");
  touchUser(senderId, { name: String(query.from?.first_name || ""), username: String(query.from?.username || "") });

  const isPrivate = query.message?.chat?.type === "private";
  if ((data === "api_key" || data === "key_regen") && !isPrivate) {
    return void await answer(t("privateOnly"));
  }
  await answer();
  // Buttons under a delivered song/video must not rewrite that file's caption: reply with a new message there.
  const onMedia = query.message?.audio || query.message?.video || query.message?.document || query.message?.voice;
  const messageId = onMedia ? null : Number(query.message?.message_id || 0) || null;
  const dl = data.match(/^dl_([av]):([A-Za-z0-9_-]{11})$/);
  if (dl) {
    return await deliver(token, chatId, channel, senderId, dl[2], dl[1] === "a" ? "audio" : "video");
  }
  // Menu navigation edits the same message instead of sending a new one each time.
  switch (data) {
    case "home":
      return await showScreen(token, chatId, messageId, startCaption(String(query.from?.first_name || "")), menuKeyboard());
    case "search_hint":
      return await showScreen(token, chatId, messageId, t("searchHint"), backKeyboard());
    case "help":
      return await showScreen(token, chatId, messageId, helpCard(), backKeyboard());
    case "api_key":
      return await showKey(token, chatId, senderId, false, messageId);
    case "key_regen":
      return await showKey(token, chatId, senderId, true, messageId);
    case "usage":
      return await showUsage(token, chatId, senderId, messageId);
    case "api_docs":
      return await showScreen(token, chatId, messageId, apiDocsCard(), keyKeyboard());
  }
}

// ─── Input bot (/reload) ────────────────────────────────────

async function processInputUpdate(current: BotConfig, update: any): Promise<void> {
  const { token, channelId: channel, adminChatId } = current;
  const message = update.message || update.channel_post;
  const text = String(message?.text || "").trim();
  if (!message || !text) return;

  const chatId = String(message.chat?.id || "");
  const senderId = String(message.from?.id || "");
  const [rawCommand, input, kind] = text.split(/\s+/);
  const command = rawCommand.toLowerCase().split("@")[0];
  if (handleAdminCommand(token, chatId, senderId, command, adminChatId)) return;
  if (command !== "/reload") return;

  const allowed = isOwner(senderId) || (adminChatId ? senderId === adminChatId || chatId === adminChatId : chatId === channel);
  if (!allowed) return;

  const videoId = input ? parseVideoId(input) : null;
  if (!videoId) {
    await sendMessage(token, chatId, "Usage: /reload <YouTube video ID or URL> [audio|video]");
    return;
  }
  const type: MediaType = kind?.toLowerCase() === "video" ? "video" : "audio";
  await sendMessage(token, chatId, `Reloading ${type} ${videoId}...`);
  const result = await ensureOnTelegram(videoId, type, true);
  await sendMessage(token, chatId, result.record ? `Reloaded and cached ${videoId}.` : `Reload failed (${result.error || "unavailable"}).`);
}

// ─── Polling ────────────────────────────────────────────────

const botControllers = new Map<"input" | "output", AbortController>();
const botOffsets = new Map<"input" | "output", number>();

async function poll(current: BotConfig, role: "input" | "output", controller: AbortController): Promise<void> {
  let offset = botOffsets.get(role) ?? 0;
  let failures = 0;
  console.log(`Telegram ${role} bot enabled`);
  const identity = await telegramApi(current.token, "getMe", {}, 15_000, controller.signal);
  if (controller.signal.aborted) return;
  if (identity) console.log(`Telegram ${role} authenticated`);
  const webhook = await telegramApi(current.token, "getWebhookInfo", {}, 15_000, controller.signal);
  if (controller.signal.aborted) return;
  if (webhook?.url) console.warn(`Telegram ${role}: active webhook must be removed before polling`);
  if (role === "output") void registerCommands(current.token);
  while (!controller.signal.aborted) {
    const updates = await telegramApi(current.token, "getUpdates", {
      offset,
      timeout: 25,
      allowed_updates: ["message", "channel_post", "callback_query"],
    }, 35_000, controller.signal);
    if (controller.signal.aborted) return;
    if (!Array.isArray(updates)) {
      // Network or Telegram hiccup: wait a little longer after each failure (3 s ... 30 s).
      failures = Math.min(failures + 1, 10);
      await new Promise((resolve) => setTimeout(resolve, Math.min(30_000, 3_000 * failures)));
      continue;
    }
    failures = 0;
    for (const update of updates) {
      offset = Math.max(offset, Number(update.update_id || 0) + 1);
      botOffsets.set(role, offset);
      // Not awaited: one slow download must never block everyone else.
      const run = role === "input" ? processInputUpdate(current, update) : processOutputUpdate(current, update);
      run.catch((err) => console.warn(`Telegram ${role} update failed:`, String(err).slice(0, 160)));
    }
  }
}

function startConfiguredTelegramBots(): void {
  for (const controller of botControllers.values()) controller.abort();
  botControllers.clear();
  const input = config();
  const output = outputConfig();
  if (input && output && input.token === output.token) {
    console.warn("Telegram: identical tokens; starting output polling only to avoid conflict");
  }
  for (const [role, current] of [["input", input && output && input.token === output.token ? null : input], ["output", output]] as const) {
    if (!current) continue;
    const controller = new AbortController();
    botControllers.set(role, controller);
    void poll(current, role, controller).catch((err) =>
      console.warn(`Telegram ${role} bot stopped:`, String(err).slice(0, 160))
    );
  }
}

export function restartTelegramBots(): void {
  startConfiguredTelegramBots();
}

export function startTelegramBot(ytmusic?: YTMusic): void {
  if (ytmusic) ytmusicRef = ytmusic;
  startConfiguredTelegramBots();
}

/** Stops polling (used on SIGTERM / SIGINT before the process exits). */
export function stopTelegramBots(): void {
  for (const controller of botControllers.values()) controller.abort();
  botControllers.clear();
}
