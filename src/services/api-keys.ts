/**
 * API keys, expiry and daily quota.
 *
 *  - Key format:  ZEFRONFREE + 8 digits + 1 letter   e.g. ZEFRONFREE59171428D
 *  - Validity:    30 days (KEY_TTL_DAYS), then "API key expired"
 *  - Quota:       owner = unlimited, everyone else = 1000 downloads / day
 *                 (DAILY_LIMIT). The quota belongs to the *user*, not to a
 *                 key, so generating more keys never gives more downloads.
 *  - Speed:       keys are cached in RAM for 60 s and usage is counted in RAM
 *                 and flushed to MongoDB in batches, so the hot path never
 *                 waits on the database.
 */
import { getDb } from "./db.ts";
import { isUserBlocked } from "./guard.ts";
import { isOwner } from "./owner.ts";

export { isOwner };

export const KEY_PREFIX = "ZEFRONFREE";
const KEY_DIGITS = Math.max(8, Math.min(16, Number(Deno.env.get("KEY_DIGITS") || 8)));
const KEY_REGEX = new RegExp(`^${KEY_PREFIX}\\d{${KEY_DIGITS}}[A-Z]$`);
export const KEY_TTL_DAYS = Math.max(1, Number(Deno.env.get("KEY_TTL_DAYS") || 30));
export const DAILY_LIMIT = Math.max(1, Number(Deno.env.get("DAILY_LIMIT") || 1000));
// "Per day" resets at midnight in this UTC offset (default IST = +330 min).
const DAY_OFFSET_MIN = Number(Deno.env.get("LIMIT_TZ_OFFSET_MIN") || 330);
const DAY_MS = 86_400_000;

type KeyRecord = { userId: string; digest: string; createdAt: Date; expiresAt: Date; enc?: string };

// ─── Re-viewable keys ───────────────────────────────────────
// Lookup still uses only the SHA-256 digest. In addition the key itself is stored AES-256-GCM
// encrypted, so /apikey can show it again whenever the user asks. The encryption secret lives
// in the environment (KEY_ENC_SECRET, falls back to the cache bot token), never in the database.

let encKeyPromise: Promise<CryptoKey | null> | null = null;
function encKey(): Promise<CryptoKey | null> {
  encKeyPromise ??= (async () => {
    const secret = Deno.env.get("KEY_ENC_SECRET") || Deno.env.get("TELEGRAM_BOT_TOKEN") || "";
    if (!secret) return null;
    const raw = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(`zefron-key-v1:${secret}`));
    return crypto.subtle.importKey("raw", raw, "AES-GCM", false, ["encrypt", "decrypt"]);
  })();
  return encKeyPromise;
}

const toB64 = (b: Uint8Array) => btoa(String.fromCharCode(...b));
const fromB64 = (s: string) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));

async function encryptKey(apiKey: string): Promise<string | undefined> {
  const k = await encKey();
  if (!k) return undefined;
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const data = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv }, k, new TextEncoder().encode(apiKey)));
  return `${toB64(iv)}.${toB64(data)}`;
}

async function decryptKey(enc: string | undefined): Promise<string | null> {
  const k = await encKey();
  if (!k || !enc) return null;
  try {
    const [iv, data] = enc.split(".");
    const plain = await crypto.subtle.decrypt({ name: "AES-GCM", iv: fromB64(iv) }, k, fromB64(data));
    return new TextDecoder().decode(plain);
  } catch {
    return null; // secret changed or record damaged: treat as an old key
  }
}

// ─── Owner key lookup (used by the IP rate limiter to never limit the owner) ───

const ownerDigests = new Set<string>();

/** True when this raw key is a known owner key (learned the first time the owner uses it). */
export async function isOwnerKey(raw: string | null): Promise<boolean> {
  if (!ownerDigests.size) return false;
  const key = normalizeKey(raw);
  return key ? ownerDigests.has(await digestOf(key)) : false;
}

// ─── Key helpers ────────────────────────────────────────────

function randInt(max: number): number {
  // Rejection sampling: no modulo bias.
  const limit = Math.floor(256 / max) * max;
  const byte = new Uint8Array(1);
  do crypto.getRandomValues(byte); while (byte[0] >= limit);
  return byte[0] % max;
}

export function generateKeyString(): string {
  let digits = "";
  for (let i = 0; i < KEY_DIGITS; i++) digits += randInt(10);
  return `${KEY_PREFIX}${digits}${String.fromCharCode(65 + randInt(26))}`;
}

async function digestOf(apiKey: string): Promise<string> {
  const bytes = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(apiKey));
  return Array.from(new Uint8Array(bytes), (b) => b.toString(16).padStart(2, "0")).join("");
}

export function normalizeKey(raw: string | null): string | null {
  const key = (raw || "").trim().toUpperCase();
  return KEY_REGEX.test(key) ? key : null;
}

/** Safe expiry timestamp: legacy/malformed records (no expiresAt) count as already expired. */
function expiryMs(value: unknown): number {
  if (value === undefined || value === null) return 0;
  const t = value instanceof Date ? value.getTime() : new Date(value as string | number).getTime();
  return Number.isFinite(t) ? t : 0;
}

let keysReady: Promise<import("mongodb").Collection<KeyRecord> | null> | null = null;
function keysCollection() {
  keysReady ??= (async () => {
    const db = await getDb();
    if (!db) return null;
    const col = db.collection<KeyRecord>("api_keys");
    await col.createIndex({ digest: 1 }, { unique: true });
    await col.createIndex({ userId: 1 });
    // Old-format keys (zefronapi_/zf_) are not accepted any more; also tidy up
    // keys that expired more than 90 days ago.
    await col.deleteMany({ expiresAt: { $lt: new Date(Date.now() - 90 * DAY_MS) } }).catch(() => {});
    return col;
  })().catch(() => null);
  return keysReady.then((col) => {
    if (!col) keysReady = null;
    return col;
  });
}

// ─── Issue / revoke / status ────────────────────────────────

const keyCache = new Map<string, { rec: KeyRecord; until: number }>();

export async function issueApiKey(
  userId: string,
): Promise<{ key: string; expiresAt: Date } | null> {
  const col = await keysCollection();
  if (!col) return null;
  // One active key per user: a new key replaces the old one.
  await revokeApiKey(userId);
  const now = new Date();
  const expiresAt = new Date(now.getTime() + KEY_TTL_DAYS * DAY_MS);
  for (let attempt = 0; attempt < 5; attempt++) {
    const key = generateKeyString();
    try {
      await col.insertOne({ userId, digest: await digestOf(key), createdAt: now, expiresAt, enc: await encryptKey(key) });
      return { key, expiresAt };
    } catch (err) {
      if ((err as { code?: number })?.code !== 11000) throw err; // only retry duplicates
    }
  }
  return null;
}

export async function revokeApiKey(userId: string): Promise<boolean> {
  const col = await keysCollection();
  if (!col) return false;
  const result = await col.deleteMany({ userId });
  for (const [digest, entry] of keyCache) {
    if (entry.rec.userId === userId) keyCache.delete(digest);
  }
  if (isOwner(userId)) ownerDigests.clear();
  return result.deletedCount > 0;
}

export async function getKeyStatus(
  userId: string,
): Promise<{ createdAt: Date; expiresAt: Date; expired: boolean } | null> {
  const col = await keysCollection();
  if (!col) return null;
  const rec = await col.find({ userId }).sort({ createdAt: -1 }).limit(1).next();
  if (!rec) return null;
  const expiresMs = expiryMs(rec.expiresAt);
  return {
    createdAt: new Date(expiryMs(rec.createdAt)),
    expiresAt: new Date(expiresMs),
    expired: expiresMs <= Date.now(),
  };
}

/** The user's current key in clear text, or null when it is expired or was created before keys became viewable. */
export async function getStoredKey(userId: string): Promise<{ key: string; expiresAt: Date } | null> {
  const col = await keysCollection();
  if (!col) return null;
  const rec = await col.find({ userId }).sort({ createdAt: -1 }).limit(1).next();
  if (!rec || expiryMs(rec.expiresAt) <= Date.now()) return null;
  const key = await decryptKey(rec.enc);
  return key ? { key, expiresAt: new Date(expiryMs(rec.expiresAt)) } : null;
}

// ─── Failed-attempt throttle (keys are short, so guessing must be slow) ─────

const FAIL_WINDOW_MS = 10 * 60_000;
const FAIL_MAX = Number(Deno.env.get("KEY_FAIL_MAX") || 20);
const failures = new Map<string, { count: number; resetAt: number }>();

function isBlocked(ip: string): number {
  const f = failures.get(ip);
  if (!f) return 0;
  if (f.resetAt <= Date.now()) {
    failures.delete(ip);
    return 0;
  }
  return f.count >= FAIL_MAX ? Math.ceil((f.resetAt - Date.now()) / 1000) : 0;
}

function noteFailure(ip: string): void {
  const now = Date.now();
  const f = failures.get(ip);
  if (!f || f.resetAt <= now) failures.set(ip, { count: 1, resetAt: now + FAIL_WINDOW_MS });
  else f.count++;
  if (failures.size > 5_000) {
    for (const [k, v] of failures) if (v.resetAt <= now) failures.delete(k);
  }
}

// ─── Authentication ─────────────────────────────────────────

export type AuthResult =
  | { ok: true; userId: string; owner: boolean; expiresAt: Date }
  | { ok: false; status: number; code: string; error: string; retryAfter?: number; expiredAt?: Date };

export async function authenticate(raw: string | null, ip: string): Promise<AuthResult> {
  const blocked = isBlocked(ip);
  if (blocked) {
    return { ok: false, status: 429, code: "too_many_invalid_keys", error: "Too many invalid API keys. Try again later.", retryAfter: blocked };
  }
  const key = normalizeKey(raw);
  if (!key) {
    noteFailure(ip);
    return { ok: false, status: 401, code: "invalid_api_key", error: "Valid api_key is required" };
  }
  const digest = await digestOf(key);

  let rec = keyCache.get(digest);
  if (!rec || rec.until <= Date.now()) {
    const col = await keysCollection();
    if (!col) {
      return { ok: false, status: 503, code: "key_service_unavailable", error: "API-key service temporarily unavailable" };
    }
    let found: KeyRecord | null;
    try {
      found = await col.findOne({ digest });
    } catch {
      return { ok: false, status: 503, code: "key_service_unavailable", error: "API-key service temporarily unavailable" };
    }
    if (!found) {
      keyCache.delete(digest);
      noteFailure(ip);
      return { ok: false, status: 401, code: "invalid_api_key", error: "Valid api_key is required" };
    }
    rec = { rec: found, until: Date.now() + 60_000 };
    if (keyCache.size > 20_000) keyCache.clear();
    keyCache.set(digest, rec);
  }

  if (expiryMs(rec.rec.expiresAt) <= Date.now()) {
    return {
      ok: false, status: 401, code: "api_key_expired",
      error: "API key expired. Generate a new key from the Telegram bot (/apikey).",
      expiredAt: rec.rec.expiresAt,
    };
  }
  const userId = rec.rec.userId;
  const owner = isOwner(userId);
  if (owner) ownerDigests.add(digest);
  else if (isUserBlocked(userId)) {
    return { ok: false, status: 403, code: "api_key_blocked", error: "This API key is blocked. Contact the owner." };
  }
  return { ok: true, userId, owner, expiresAt: rec.rec.expiresAt };
}

// ─── Daily quota ────────────────────────────────────────────

type Usage = { day: string; count: number; flushed: number };
const usage = new Map<string, Usage>();

function dayKey(now = Date.now()): string {
  return new Date(now + DAY_OFFSET_MIN * 60_000).toISOString().slice(0, 10);
}

export function nextResetAt(now = Date.now()): Date {
  const local = now + DAY_OFFSET_MIN * 60_000;
  return new Date(Math.floor(local / DAY_MS) * DAY_MS + DAY_MS - DAY_OFFSET_MIN * 60_000);
}

async function loadUsage(userId: string, day: string): Promise<Usage> {
  let count = 0;
  try {
    const db = await getDb();
    const doc = await db?.collection<{ _id: string; count: number }>("api_usage")
      .findOne({ _id: `${userId}:${day}` });
    count = doc?.count ?? 0;
  } catch { /* start from zero if the DB is down */ }
  return { day, count, flushed: count };
}

export type Quota = {
  ok: boolean;
  owner: boolean;
  limit: number | null; // null = unlimited
  used: number;
  remaining: number | null;
  resetAt: Date;
};

async function currentUsage(userId: string): Promise<Usage> {
  const day = dayKey();
  let u = usage.get(userId);
  if (!u || u.day !== day) {
    u = await loadUsage(userId, day);
    usage.set(userId, u);
  }
  return u;
}

function quotaOf(userId: string, u: Usage, ok: boolean): Quota {
  const owner = isOwner(userId);
  return {
    ok,
    owner,
    limit: owner ? null : DAILY_LIMIT,
    used: u.count,
    remaining: owner ? null : Math.max(0, DAILY_LIMIT - u.count),
    resetAt: nextResetAt(),
  };
}

/** Count one download. Returns ok:false (without counting) once the day's limit is used up. */
export async function reserveQuota(userId: string): Promise<Quota> {
  const u = await currentUsage(userId);
  if (!isOwner(userId) && u.count >= DAILY_LIMIT) return quotaOf(userId, u, false);
  u.count++;
  scheduleFlush();
  return quotaOf(userId, u, true);
}

/** Give a download back when it failed, so errors never eat the user's quota. */
export function refundQuota(userId: string): void {
  const u = usage.get(userId);
  if (u && u.count > 0) {
    u.count--;
    scheduleFlush();
  }
}

export async function getQuota(userId: string): Promise<Quota> {
  return quotaOf(userId, await currentUsage(userId), true);
}

let flushTimer: ReturnType<typeof setTimeout> | null = null;
function scheduleFlush(): void {
  if (flushTimer) return;
  flushTimer = setTimeout(() => {
    flushTimer = null;
    void flushUsage();
  }, 3_000);
}

export async function flushUsage(): Promise<void> {
  const db = await getDb();
  if (!db) return;
  const ops: Array<Record<string, unknown>> = [];
  const sent: Array<[Usage, number]> = [];
  for (const [userId, u] of usage) {
    const delta = u.count - u.flushed;
    if (delta === 0) continue;
    ops.push({
      updateOne: {
        filter: { _id: `${userId}:${u.day}` },
        update: { $inc: { count: delta }, $setOnInsert: { userId, day: u.day, createdAt: new Date() } },
        upsert: true,
      },
    });
    sent.push([u, delta]);
  }
  if (!ops.length) return;
  try {
    const col = db.collection("api_usage");
    await col.createIndex({ createdAt: 1 }, { expireAfterSeconds: 3 * 86_400 }).catch(() => {});
    await col.bulkWrite(ops as never);
    for (const [u, delta] of sent) u.flushed += delta;
  } catch (err) {
    console.warn("Usage flush failed:", String(err).slice(0, 120));
  }
  // Drop idle entries from yesterday.
  const today = dayKey();
  for (const [id, u] of usage) if (u.day !== today && u.count === u.flushed) usage.delete(id);
}
