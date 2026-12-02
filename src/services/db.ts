/**
 * Single shared MongoDB connection for api keys, usage counters and the
 * Telegram media-cache index.
 */
import { type Db, MongoClient } from "mongodb";

let dbPromise: Promise<Db | null> | null = null;

export function getDb(): Promise<Db | null> {
  if (dbPromise) return dbPromise;
  dbPromise = (async () => {
    const uri = Deno.env.get("MONGODB_URI")?.trim();
    if (!uri) return null;
    const client = new MongoClient(uri, {
      serverSelectionTimeoutMS: 5_000,
      connectTimeoutMS: 5_000,
      maxPoolSize: 10,
    });
    try {
      await client.connect();
      return client.db(Deno.env.get("MONGODB_DB")?.trim() || "zefron");
    } catch (err) {
      await client.close().catch(() => {});
      console.warn("MongoDB unavailable:", err instanceof Error ? err.name : "connection error");
      return null;
    }
  })();
  // A failed connect must not be cached forever.
  dbPromise.then((db) => {
    if (!db) dbPromise = null;
  });
  return dbPromise;
}
