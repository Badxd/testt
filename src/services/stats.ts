/**
 * Usage telemetry.
 *
 *  - per user (collection `user_stats`): audio / video streams, total requests,
 *    first / last seen, last IP, name + @username  -> "who made how many requests"
 *  - platform lifetime (collection `global_stats`, doc "lifetime")
 *  - platform last 24 h (collection `hourly_stats`, one doc per hour, auto-deleted after 3 days)
 *
 * Counters live in RAM and are flushed to MongoDB in batches every few seconds, so the
 * download hot path never waits for the database (same idea as api-keys.ts).
 */
import { getDb } from "./db.ts";

export type Kind = "audio" | "video";
type Counts = { audio: number; video: number; requests: number };
type UserDelta = Counts & { lastSeen: number; name?: string; username?: string; ip?: string };

const HOUR_MS = 3_600_000;
const hourOf = (t = Date.now()) => Math.floor(t / HOUR_MS);

const userDelta = new Map<string, UserDelta>();
let lifeDelta: Counts = { audio: 0, video: 0, requests: 0 };
const hourDelta = new Map<number, Counts>();

// ─── Recording ──────────────────────────────────────────────

function deltaFor(userId: string): UserDelta {
  let d = userDelta.get(userId);
  if (!d) userDelta.set(userId, d = { audio: 0, video: 0, requests: 0, lastSeen: Date.now() });
  d.lastSeen = Date.now();
  return d;
}

/** Remember / refresh a person (called when they talk to the bot). Makes them a "registered user". */
export function touchUser(userId: string, info: { name?: string; username?: string; ip?: string } = {}): void {
  const d = deltaFor(userId);
  if (info.name) d.name = info.name;
  if (info.username) d.username = info.username;
  if (info.ip) d.ip = info.ip;
}

/** One download request (HTTP or bot). ok=true -> counted as a delivered audio/video stream. */
export function noteRequest(userId: string, kind: Kind, ok: boolean, ip?: string): void {
  const d = deltaFor(userId);
  if (ip) d.ip = ip;
  d.requests++;
  lifeDelta.requests++;
  const h = hourOf();
  let hd = hourDelta.get(h);
  if (!hd) hourDelta.set(h, hd = { audio: 0, video: 0, requests: 0 });
  hd.requests++;
  if (ok) {
    d[kind]++;
    lifeDelta[kind]++;
    hd[kind]++;
  }
}

// ─── Flushing ───────────────────────────────────────────────

let indexesReady = false;
let chain: Promise<void> = Promise.resolve();

export function flushStats(): Promise<void> {
  chain = chain.then(doFlush, doFlush);
  return chain;
}

async function doFlush(): Promise<void> {
  if (!userDelta.size && !lifeDelta.requests && !hourDelta.size) return;
  const db = await getDb();
  if (!db) return; // keep counting in RAM until the DB is back

  const users = new Map(userDelta);
  userDelta.clear();
  const life = lifeDelta;
  lifeDelta = { audio: 0, video: 0, requests: 0 };
  const hours = new Map(hourDelta);
  hourDelta.clear();

  try {
    if (!indexesReady) {
      indexesReady = true;
      await db.collection("user_stats").createIndex({ requests: -1 }).catch(() => {});
      await db.collection("user_stats").createIndex({ usernameLower: 1 }).catch(() => {});
      await db.collection("hourly_stats").createIndex({ createdAt: 1 }, { expireAfterSeconds: 3 * 86_400 }).catch(() => {});
    }
    if (users.size) {
      await db.collection<any>("user_stats").bulkWrite(
        [...users].map(([id, d]) => ({
          updateOne: {
            filter: { _id: id },
            update: {
              $inc: { audio: d.audio, video: d.video, requests: d.requests },
              $set: {
                lastSeen: new Date(d.lastSeen),
                ...(d.name ? { name: d.name } : {}),
                ...(d.username ? { username: d.username, usernameLower: d.username.toLowerCase() } : {}),
                ...(d.ip ? { lastIp: d.ip } : {}),
              },
              $setOnInsert: { firstSeen: new Date(d.lastSeen) },
            },
            upsert: true,
          },
        })) as never,
      );
    }
    if (life.requests) {
      await db.collection<any>("global_stats").updateOne(
        { _id: "lifetime" },
        { $inc: life },
        { upsert: true },
      );
    }
    if (hours.size) {
      await db.collection<any>("hourly_stats").bulkWrite(
        [...hours].map(([h, c]) => ({
          updateOne: {
            filter: { _id: h },
            update: { $inc: c, $setOnInsert: { createdAt: new Date(h * HOUR_MS) } },
            upsert: true,
          },
        })) as never,
      );
    }
  } catch (err) {
    console.warn("Stats flush failed:", String(err).slice(0, 120));
    // put everything back so nothing is lost
    for (const [id, d] of users) {
      const cur = deltaFor(id);
      cur.audio += d.audio; cur.video += d.video; cur.requests += d.requests;
      cur.name ??= d.name; cur.username ??= d.username; cur.ip ??= d.ip;
    }
    lifeDelta.audio += life.audio; lifeDelta.video += life.video; lifeDelta.requests += life.requests;
    for (const [h, c] of hours) {
      const cur = hourDelta.get(h) ?? { audio: 0, video: 0, requests: 0 };
      cur.audio += c.audio; cur.video += c.video; cur.requests += c.requests;
      hourDelta.set(h, cur);
    }
  }
}

setInterval(() => void flushStats(), 5_000);

// ─── Reading ────────────────────────────────────────────────

export type UserRow = {
  id: string;
  name: string;
  username: string;
  audio: number;
  video: number;
  requests: number;
  firstSeen?: Date;
  lastSeen?: Date;
  lastIp?: string;
};

function toRow(doc: any): UserRow {
  return {
    id: String(doc._id),
    name: String(doc.name || ""),
    username: String(doc.username || ""),
    audio: Number(doc.audio || 0),
    video: Number(doc.video || 0),
    requests: Number(doc.requests || 0),
    firstSeen: doc.firstSeen,
    lastSeen: doc.lastSeen,
    lastIp: doc.lastIp,
  };
}

export type MyStats = { audio: number; video: number; requests: number; rank: number; totalUsers: number };

export async function getUserStats(userId: string): Promise<MyStats> {
  await flushStats();
  const db = await getDb();
  if (!db) return { audio: 0, video: 0, requests: 0, rank: 0, totalUsers: 0 };
  const col = db.collection<any>("user_stats");
  const doc = await col.findOne({ _id: userId }).catch(() => null);
  const requests = Number(doc?.requests || 0);
  const [ahead, totalUsers] = await Promise.all([
    col.countDocuments({ requests: { $gt: requests } }).catch(() => 0),
    col.countDocuments({}).catch(() => 0),
  ]);
  return { audio: Number(doc?.audio || 0), video: Number(doc?.video || 0), requests, rank: ahead + 1, totalUsers };
}

export type Platform = {
  users: number;
  lifetime: Counts;
  last24h: Counts;
};

let platformCache: { at: number; value: Platform } | null = null;

export async function getPlatformStats(): Promise<Platform> {
  if (platformCache && Date.now() - platformCache.at < 10_000) return platformCache.value;
  await flushStats();
  const empty: Platform = {
    users: 0,
    lifetime: { audio: 0, video: 0, requests: 0 },
    last24h: { audio: 0, video: 0, requests: 0 },
  };
  const db = await getDb();
  if (!db) return empty;
  try {
    const h = hourOf();
    const ids = Array.from({ length: 24 }, (_, i) => h - i);
    const [users, life, hours] = await Promise.all([
      db.collection("user_stats").countDocuments({}),
      db.collection<any>("global_stats").findOne({ _id: "lifetime" }),
      db.collection<any>("hourly_stats").find({ _id: { $in: ids } }).toArray(),
    ]);
    const last24h = hours.reduce(
      (a: Counts, d: any) => ({
        audio: a.audio + Number(d.audio || 0),
        video: a.video + Number(d.video || 0),
        requests: a.requests + Number(d.requests || 0),
      }),
      { audio: 0, video: 0, requests: 0 },
    );
    const value: Platform = {
      users,
      lifetime: { audio: Number(life?.audio || 0), video: Number(life?.video || 0), requests: Number(life?.requests || 0) },
      last24h,
    };
    platformCache = { at: Date.now(), value };
    return value;
  } catch {
    return empty;
  }
}

// ─── Owner queries ──────────────────────────────────────────

export async function listUsers(page: number, pageSize = 10): Promise<{ rows: UserRow[]; total: number }> {
  await flushStats();
  const db = await getDb();
  if (!db) return { rows: [], total: 0 };
  const col = db.collection<any>("user_stats");
  const [docs, total] = await Promise.all([
    col.find({}).sort({ requests: -1, lastSeen: -1 }).skip(Math.max(0, page) * pageSize).limit(pageSize).toArray(),
    col.countDocuments({}),
  ]);
  return { rows: docs.map(toRow), total };
}

export async function getUserRow(userId: string): Promise<UserRow | null> {
  await flushStats();
  const db = await getDb();
  const doc = await db?.collection<any>("user_stats").findOne({ _id: userId }).catch(() => null);
  return doc ? toRow(doc) : null;
}

export async function findUserByUsername(username: string): Promise<UserRow | null> {
  const db = await getDb();
  const doc = await db?.collection<any>("user_stats")
    .findOne({ usernameLower: username.replace(/^@/, "").toLowerCase() }).catch(() => null);
  return doc ? toRow(doc) : null;
}
