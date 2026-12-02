/**
 * MTProto client (GramJS) for the cache bot.
 *
 * Why: the plain Bot API can only upload 50 MB and read back 20 MB. With an
 * api_id + api_hash the same bot talks MTProto, which allows files up to 2 GB
 * both ways. Delivery to users still uses copyMessage (server-side copy, no size limit).
 *
 * Needed env vars:
 *   TELEGRAM_API_ID    (number from https://my.telegram.org)
 *   TELEGRAM_API_HASH  (string from https://my.telegram.org)
 *   TELEGRAM_BOT_TOKEN (the cache bot - it logs in as this bot)
 *   TELEGRAM_CACHE_CHANNEL_ID
 *
 * The login session is stored in MongoDB (collection `mtproto_session`) so restarts
 * do not log in again (Telegram rate-limits bot logins).
 */
import { Api, TelegramClient } from "telegram";
import { StringSession } from "telegram/sessions/index.js";
import { CustomFile } from "telegram/client/uploads.js";
import bigInt from "big-integer";
import { getDb } from "./db.ts";

const env = (name: string) => (Deno.env.get(name) ?? "").trim();
const apiId = () => Number(env("TELEGRAM_API_ID") || env("API_ID")) || 0;
const apiHash = () => env("TELEGRAM_API_HASH") || env("API_HASH");
const botToken = () => env("TELEGRAM_BOT_TOKEN");
const channelId = () => env("TELEGRAM_CACHE_CHANNEL_ID") || env("TELEGRAM_CHANNEL_ID");

export const mtprotoEnabled = (): boolean => Boolean(apiId() && apiHash() && botToken() && channelId());

// ─── Connection ─────────────────────────────────────────────

let clientPromise: Promise<TelegramClient | null> | null = null;
let retryAfter = 0;

async function connect(): Promise<TelegramClient> {
  const db = await getDb();
  const col = db?.collection<{ _id: string; session: string; botId: string }>("mtproto_session");
  const botId = botToken().split(":")[0];
  const saved = await col?.findOne({ _id: "cache_bot" }).catch(() => null);
  // A session belongs to one bot: if the token was changed, start fresh.
  const initial = saved && saved.botId === botId ? saved.session : "";

  const session = new StringSession(initial);
  const client = new TelegramClient(session, apiId(), apiHash(), {
    connectionRetries: 5,
    autoReconnect: true,
    useWSS: false,
  });
  client.setLogLevel("error" as never);
  await client.start({
    botAuthToken: botToken(),
    onError: (err: Error) => console.warn("MTProto login error:", String(err).slice(0, 160)),
  } as never);

  const current = session.save();
  if (current && current !== initial) {
    await col?.replaceOne({ _id: "cache_bot" }, { _id: "cache_bot", session: current, botId }, { upsert: true })
      .catch(() => {});
  }
  console.log("MTProto client connected (large file support enabled)");
  return client;
}

export function getClient(): Promise<TelegramClient | null> {
  if (!mtprotoEnabled()) return Promise.resolve(null);
  if (clientPromise) return clientPromise;
  if (Date.now() < retryAfter) return Promise.resolve(null);
  clientPromise = connect().catch((err) => {
    console.warn("MTProto connect failed:", String(err).slice(0, 200));
    clientPromise = null;
    retryAfter = Date.now() + 60_000; // do not hammer Telegram's bot-login limit
    return null;
  });
  return clientPromise;
}

/** Call once at boot so the first big upload does not pay the login time. */
export function warmUpMtproto(): void {
  if (mtprotoEnabled()) void getClient();
}

// ─── Cache channel peer ─────────────────────────────────────

let peerPromise: Promise<unknown> | null = null;

async function channelPeer(client: TelegramClient): Promise<any> {
  peerPromise ??= (async () => {
    const id = channelId();
    try {
      return await client.getInputEntity(id as never);
    } catch { /* not in the entity cache yet: ask Telegram (bots may use access_hash 0 for chats they are in) */ }
    const raw = id.replace(/^-100/, "").replace(/^-/, "");
    const res: any = await client.invoke(
      new Api.channels.GetChannels({
        id: [new Api.InputChannel({ channelId: bigInt(raw), accessHash: bigInt(0) })],
      }),
    );
    const chat = res?.chats?.[0];
    if (!chat) throw new Error("cache channel not found - is the bot an admin there?");
    return new Api.InputPeerChannel({ channelId: chat.id, accessHash: chat.accessHash });
  })().catch((err) => {
    peerPromise = null;
    throw err;
  });
  return await peerPromise;
}

// ─── Upload (up to 2 GB) ────────────────────────────────────

export async function mtUpload(o: {
  path: string;
  filename: string;
  mime: string;
  size: number;
  kind: "audio" | "video";
  title?: string;
  caption: string;
}): Promise<{ messageId: number } | null> {
  try {
    const client = await getClient();
    if (!client) return null;
    const peer = await channelPeer(client);
    const file = new CustomFile(o.filename, o.size, o.path);
    const attributes = o.kind === "audio"
      ? [new Api.DocumentAttributeAudio({ duration: 0, title: o.title?.slice(0, 120) || undefined })]
      : undefined;
    const msg: any = await client.sendFile(peer, {
      file,
      caption: o.caption,
      forceDocument: false,
      supportsStreaming: o.kind === "video",
      attributes,
      workers: 4,
    });
    return msg?.id ? { messageId: Number(msg.id) } : null;
  } catch (err) {
    console.warn("MTProto upload failed:", String(err).slice(0, 200));
    return null;
  }
}

// ─── Download (any size) as a web stream ────────────────────

export async function mtDownloadStream(messageId: number): Promise<ReadableStream<Uint8Array> | null> {
  try {
    const client = await getClient();
    if (!client) return null;
    const peer = await channelPeer(client);
    const [msg]: any[] = await client.getMessages(peer, { ids: [messageId] });
    if (!msg?.media) return null;
    const iterator = client.iterDownload({ file: msg.media, requestSize: 1024 * 1024 })[Symbol.asyncIterator]();
    return new ReadableStream<Uint8Array>({
      async pull(controller) {
        try {
          const { value, done } = await iterator.next();
          if (done) controller.close();
          else controller.enqueue(new Uint8Array(value));
        } catch (err) {
          controller.error(err);
        }
      },
      cancel() {
        void iterator.return?.(undefined);
      },
    });
  } catch (err) {
    console.warn("MTProto download failed:", String(err).slice(0, 200));
    return null;
  }
}
