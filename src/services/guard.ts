/**
 * Abuse protection + block list.
 *
 *  - Per-IP rate limit on every request. Too many requests -> 429. Repeated or extreme
 *    flooding -> the IP is auto-blocked (time grows each time: 1 h, 2 h, 4 h ... max 24 h).
 *  - Per-user (API key) rate limit on downloads. Heavy flooding -> the user's API is
 *    blocked until the owner unblocks it (and their IP is blocked for a while too).
 *  - The OWNER is never limited: owner API key / owner Telegram id skip every check.
 *    TRUSTED_IPS (comma separated) can also be skipped.
 *  - Owner can block / unblock a user id or an IP by hand from the bot (/block, /unblock).
 *  - The owner gets a Telegram message whenever something is blocked automatically.
 *
 * The block list is stored in MongoDB (`blocklist`) and kept in RAM, so a check is a Map lookup.
 *
 * NOTE: this protects the app. A huge network-level DDoS must be stopped before it reaches
 * the VPS (use Caddy/Cloudflare in front and set TRUST_PROXY=1 or TRUST_CF=1).
 */
import { getDb } from "./db.ts";
import { isOwner, ownerIdList } from "./owner.ts";

const env = (name: string, fallback = "") => (Deno.env.get(name) ?? fallback).trim();
const num = (name: string, fallback: number) => {
  const v = Number(env(name));
  return Number.isFinite(v) && v > 0 ? v : fallback;
};

const IP_RATE_PER_MIN = num("IP_RATE_PER_MIN", 120); // above this: 429
const IP_FLOOD_PER_MIN = num("IP_FLOOD_PER_MIN", IP_RATE_PER_MIN * 4); // above this: instant block
const USER_RATE_PER_MIN = num("USER_RATE_PER_MIN", 30); // downloads per minute per user
const USER_FLOOD_PER_MIN = num("USER_FLOOD_PER_MIN", USER_RATE_PER_MIN * 4);
const STRIKES_MAX = num("RATE_STRIKES_MAX", 3); // times over the limit (within 10 min) before a block
const AUTO_BLOCK_MIN = num("AUTO_BLOCK_MINUTES", 60);
const MAX_BLOCK_MIN = 24 * 60;
const TRUSTED_IPS = new Set(env("TRUSTED_IPS").split(/[\s,]+/).filter(Boolean));

const WINDOW_MS = 60_000;
const STRIKE_MEMORY_MS = 10 * 60_000;

const esc = (v: string) => v.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

// ─── Block list ─────────────────────────────────────────────

export type BlockEntry = { value: string; kind: "ip" | "user"; reason: string; by: string; at: number; until: number | null };
const blockedIps = new Map<string, BlockEntry>();
const blockedUsers = new Map<string, BlockEntry>();

async function persist(entry: BlockEntry): Promise<void> {
  try {
    const db = await getDb();
    await db?.collection<any>("blocklist").replaceOne(
      { _id: `${entry.kind}:${entry.value}` },
      {
        _id: `${entry.kind}:${entry.value}`, kind: entry.kind, value: entry.value, reason: entry.reason,
        by: entry.by, at: new Date(entry.at), until: entry.until ? new Date(entry.until) : null,
      },
      { upsert: true },
    );
  } catch (err) {
    console.warn("blocklist save failed:", String(err).slice(0, 120));
  }
}

async function unpersist(kind: "ip" | "user", value: string): Promise<void> {
  try {
    const db = await getDb();
    await db?.collection<any>("blocklist").deleteOne({ _id: `${kind}:${value}` });
  } catch { /* best effort */ }
}

export async function loadBlocklist(): Promise<void> {
  try {
    const db = await getDb();
    if (!db) return;
    const docs = await db.collection<any>("blocklist").find({}).toArray();
    const now = Date.now();
    for (const d of docs) {
      const until = d.until ? new Date(d.until).getTime() : null;
      if (until && until <= now) {
        void unpersist(d.kind, d.value);
        continue;
      }
      const entry: BlockEntry = {
        value: String(d.value), kind: d.kind, reason: String(d.reason || ""), by: String(d.by || ""),
        at: new Date(d.at).getTime(), until,
      };
      (d.kind === "ip" ? blockedIps : blockedUsers).set(entry.value, entry);
    }
    console.log(`Block list loaded: ${blockedUsers.size} users, ${blockedIps.size} IPs`);
  } catch (err) {
    console.warn("blocklist load failed:", String(err).slice(0, 120));
  }
}

export function isUserBlocked(userId: string): boolean {
  return blockedUsers.has(userId);
}

export function getUserBlock(userId: string): BlockEntry | null {
  return blockedUsers.get(userId) ?? null;
}

export async function blockUser(userId: string, reason: string, by = "owner"): Promise<boolean> {
  if (isOwner(userId)) return false;
  const entry: BlockEntry = { value: userId, kind: "user", reason, by, at: Date.now(), until: null };
  blockedUsers.set(userId, entry);
  await persist(entry);
  return true;
}

export async function unblockUser(userId: string): Promise<boolean> {
  const had = blockedUsers.delete(userId);
  await unpersist("user", userId);
  userWin.delete(userId);
  return had;
}

export async function blockIp(ip: string, reason: string, by = "owner", minutes: number | null = null): Promise<boolean> {
  if (!ip || ip === "unknown" || TRUSTED_IPS.has(ip)) return false;
  const now = Date.now();
  const entry: BlockEntry = { value: ip, kind: "ip", reason, by, at: now, until: minutes ? now + minutes * 60_000 : null };
  blockedIps.set(ip, entry);
  await persist(entry);
  return true;
}

export async function unblockIp(ip: string): Promise<boolean> {
  const had = blockedIps.delete(ip);
  await unpersist("ip", ip);
  ipWin.delete(ip);
  return had;
}

export function listBlocked(): { users: BlockEntry[]; ips: BlockEntry[] } {
  const now = Date.now();
  for (const [ip, e] of blockedIps) if (e.until && e.until <= now) blockedIps.delete(ip);
  return { users: [...blockedUsers.values()], ips: [...blockedIps.values()] };
}

// ─── Owner alerts ───────────────────────────────────────────

const alertSeen = new Map<string, number>();

export function notifyOwners(text: string, dedupeKey?: string): void {
  const now = Date.now();
  if (dedupeKey) {
    if ((alertSeen.get(dedupeKey) ?? 0) > now - 5 * 60_000) return;
    alertSeen.set(dedupeKey, now);
    if (alertSeen.size > 500) alertSeen.clear();
  }
  const token = env("TELEGRAM_OUTPUT_BOT_TOKEN") || env("TELEGRAM_BOT_TOKEN");
  if (!token) return;
  for (const id of ownerIdList()) {
    void fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ chat_id: id, text, parse_mode: "HTML", disable_web_page_preview: true }),
      signal: AbortSignal.timeout(10_000),
    }).catch(() => {});
  }
}

// ─── Rate windows ───────────────────────────────────────────

type Win = { start: number; count: number; strikes: number; strikeAt: number; blocks: number };
const ipWin = new Map<string, Win>();
const userWin = new Map<string, Win>();

function bump(map: Map<string, Win>, key: string, now: number): Win {
  let w = map.get(key);
  if (!w) {
    w = { start: now, count: 0, strikes: 0, strikeAt: 0, blocks: 0 };
    map.set(key, w);
    if (map.size > 20_000) {
      for (const [k, v] of map) if (now - v.start > WINDOW_MS && v.blocks === 0) map.delete(k);
    }
  } else if (now - w.start >= WINDOW_MS) {
    w.start = now;
    w.count = 0;
    if (now - w.strikeAt > STRIKE_MEMORY_MS) w.strikes = 0;
  }
  w.count++;
  return w;
}

export type Gate =
  | { ok: true }
  | { ok: false; status: number; code: string; error: string; retryAfter: number };

const retryIn = (w: Win, now: number) => Math.max(1, Math.ceil((w.start + WINDOW_MS - now) / 1000));

// ─── IP gate (runs for every request) ───────────────────────

export function checkIp(ip: string, exempt: boolean): Gate {
  if (exempt || !ip || ip === "unknown" || TRUSTED_IPS.has(ip)) return { ok: true };
  const now = Date.now();

  const b = blockedIps.get(ip);
  if (b) {
    if (b.until && b.until <= now) {
      blockedIps.delete(ip);
      void unpersist("ip", ip);
    } else {
      return {
        ok: false, status: 403, code: "ip_blocked",
        error: "Your IP address is blocked because of abusive traffic.",
        retryAfter: b.until ? Math.ceil((b.until - now) / 1000) : 86_400,
      };
    }
  }

  const w = bump(ipWin, ip, now);
  if (w.count > IP_FLOOD_PER_MIN) {
    return autoBlockIp(ip, w, `flood: ${w.count} requests in under a minute`);
  }
  if (w.count > IP_RATE_PER_MIN) {
    if (w.count === IP_RATE_PER_MIN + 1) {
      w.strikes++;
      w.strikeAt = now;
      if (w.strikes >= STRIKES_MAX) return autoBlockIp(ip, w, `rate limit exceeded ${w.strikes} times`);
    }
    return {
      ok: false, status: 429, code: "rate_limited",
      error: "Too many requests. Slow down.", retryAfter: retryIn(w, now),
    };
  }
  return { ok: true };
}

function autoBlockIp(ip: string, w: Win, reason: string): Gate {
  const minutes = Math.min(MAX_BLOCK_MIN, AUTO_BLOCK_MIN * 2 ** Math.min(w.blocks, 5));
  w.blocks++;
  w.strikes = 0;
  void blockIp(ip, reason, "auto", minutes);
  notifyOwners(
    `🛡 <b>IP auto-blocked</b>\n\n<b>IP:</b> <code>${esc(ip)}</code>\n<b>Reason:</b> ${esc(reason)}\n<b>Block time:</b> ${minutes} min\n\nUnblock: <code>/unblock ${esc(ip)}</code>`,
    `ip:${ip}`,
  );
  return {
    ok: false, status: 403, code: "ip_blocked",
    error: "Your IP address is blocked because of abusive traffic.", retryAfter: minutes * 60,
  };
}

// ─── User gate (runs for every API / bot download) ──────────

export function checkUser(userId: string, ip?: string): Gate {
  if (isOwner(userId)) return { ok: true };
  if (blockedUsers.has(userId)) {
    return { ok: false, status: 403, code: "api_key_blocked", error: "This API key is blocked. Contact the owner.", retryAfter: 86_400 };
  }
  const now = Date.now();
  const w = bump(userWin, userId, now);
  if (w.count > USER_FLOOD_PER_MIN) return autoBlockUser(userId, w, ip, `flood: ${w.count} downloads in under a minute`);
  if (w.count > USER_RATE_PER_MIN) {
    if (w.count === USER_RATE_PER_MIN + 1) {
      w.strikes++;
      w.strikeAt = now;
      if (w.strikes >= STRIKES_MAX) return autoBlockUser(userId, w, ip, `rate limit exceeded ${w.strikes} times`);
    }
    return {
      ok: false, status: 429, code: "rate_limited",
      error: `Too many requests (max ${USER_RATE_PER_MIN} per minute). Slow down.`, retryAfter: retryIn(w, now),
    };
  }
  return { ok: true };
}

function autoBlockUser(userId: string, w: Win, ip: string | undefined, reason: string): Gate {
  w.blocks++;
  void blockUser(userId, reason, "auto");
  if (ip) void blockIp(ip, `user ${userId}: ${reason}`, "auto", AUTO_BLOCK_MIN);
  notifyOwners(
    `🛡 <b>User API auto-blocked</b>\n\n<b>User ID:</b> <code>${esc(userId)}</code>\n` +
      (ip ? `<b>IP:</b> <code>${esc(ip)}</code> (blocked ${AUTO_BLOCK_MIN} min)\n` : "") +
      `<b>Reason:</b> ${esc(reason)}\n\nDetails: <code>/user ${esc(userId)}</code>\nUnblock: <code>/unblock ${esc(userId)}</code>`,
    `user:${userId}`,
  );
  return { ok: false, status: 403, code: "api_key_blocked", error: "This API key is blocked. Contact the owner.", retryAfter: 86_400 };
}
