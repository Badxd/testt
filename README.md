<div align="center">
  <img src="assets/ZefronLogo.png" alt="Zefron API" width="120">
  <h1>Zefron API</h1>
  <p>YouTube Music search & lyrics + <b>API-key audio / video downloads</b> with a Telegram bot</p>
</div>

---

## Highlights

| | |
|---|---|
| 🔑 **API-key only downloads** | `/download` needs a personal key. No public stream / proxy / download endpoints |
| 🎵🎬 **Audio and video** | `type=audio` (MP3/M4A) or `type=video` (MP4) |
| 🏁 **3-source race** | TeamInflex, AloneMusic and AnanyaXMusic are asked *at the same time*; the first usable answer wins, the others are cancelled. No other fallbacks |
| ⚡ **4-level cache** | RAM → disk → Telegram channel → race. The first request is cached while it streams to the user |
| 🆓 **Free plan** | 1000 downloads / day, key valid 30 days. **Owner = unlimited** |
| 🤖 **Telegram bot** | type a **song name** and tap a result, or `/song`, `/video`, `/apikey`, `/usage`, `/help` |
| ⏱ **Speed in ms** | every response carries `X-Response-Time-Ms` and `X-Cache` |

## API key

Get your key from the Telegram bot: send `/start` → **🔑 API Key** (or `/apikey` in a private chat).

```
ZEFRONFREE59171428D        ZEFRONFREE + 8 digits + 1 letter
```

* Valid for **30 days**, then `401 api_key_expired` → generate a new one in the bot.
* One active key per user. A new key replaces the old one (this also stops anyone from multiplying the daily limit).
* The limit belongs to the **user**, not to the key. It is shared between the API and the bot.
* Keys are stored only as SHA-256 hashes, so the bot can show a key **once** (when it is created).
* Send the key as `?api_key=KEY` or the `X-API-Key` header. Use HTTPS.

## Download

```
GET /download?url=<YouTube ID or link>&type=audio|video&api_key=KEY[&filename=name]
```

| Param | Required | Meaning |
|---|---|---|
| `url` | ✅ | 11-character video ID, `youtu.be`, `watch?v=`, `shorts/` … link (`id` also works) |
| `type` | – | `audio` (default) or `video` |
| `api_key` | ✅ | your key (or `X-API-Key` header) |
| `filename` | – | download name without extension |

```bash
# song
curl -OJ "https://YOUR-API/download?url=dQw4w9WgXcQ&type=audio&api_key=ZEFRONFREE59171428D"
# video
curl -OJ "https://YOUR-API/download?url=dQw4w9WgXcQ&type=video&api_key=ZEFRONFREE59171428D"
```

Cached files support HTTP `Range` (seeking / resume).

### Response headers

| Header | Example | Meaning |
|---|---|---|
| `X-Response-Time-Ms` | `3` | time until the response started, in **milliseconds** |
| `X-Cache` | `HIT-RAM` | where it came from (below) |
| `X-RateLimit-Limit` | `1000` / `unlimited` | daily limit |
| `X-RateLimit-Remaining` | `874` | downloads left today |
| `X-RateLimit-Reset` | `1793993400` | unix time of the daily reset |
| `Server-Timing` | `ready;dur=3` | same timing for browser dev-tools |

### Speed (`X-Cache`)

| `X-Cache` | Source | What to expect* |
|---|---|---|
| `HIT-RAM` | hot small songs in memory | about 1 ms |
| `HIT-DISK` | local disk cache | a few ms |
| `HIT-TELEGRAM` | Telegram cache channel (files ≤ 20 MB), also copied to disk | tens to hundreds of ms |
| `MISS` | first request: 3 sources race, bytes are streamed to you *and* cached | time of the fastest source |

\*Typical orders of magnitude, they depend on your host. Measure your own: `GET /health` shows `avg_win_ms` per source and every response has `X-Response-Time-Ms`. Several users asking for the same new song at once share **one** download.

### Errors

| Status | `code` | Meaning |
|---|---|---|
| 400 | `missing_url` `invalid_url` `invalid_type` | bad input |
| 401 | `invalid_api_key` | missing / wrong key |
| 401 | `api_key_expired` | older than 30 days (`expired_at` is returned) |
| 429 | `daily_limit_reached` | limit used up; `resets_at` + `Retry-After` |
| 429 | `too_many_invalid_keys` | too many wrong keys from one IP, wait `Retry-After` seconds |
| 502 | `media_unavailable` | no source could serve it (the download is **not** counted) |
| 503 | `key_service_unavailable` | database down |

Every error is JSON: `{ "error": "...", "code": "...", "took_ms": 12 }`. Failed downloads never use up your quota.

## Usage

```
GET /usage?api_key=KEY
```
```json
{
  "plan": "free",
  "limit_per_day": 1000,
  "used_today": 126,
  "remaining_today": 874,
  "resets_at": "2026-11-06T18:30:00.000Z",
  "key_expires_at": "2026-12-06T09:33:00.000Z",
  "key_days_left": 30,
  "key_validity_days": 30,
  "took_ms": 2
}
```
Owner: `"plan": "owner"` and `"unlimited"` values. The day resets at midnight **IST** (change with `LIMIT_TZ_OFFSET_MIN`).

## Telegram bot

| Command | What it does |
|---|---|
| `/start` | welcome photo + menu (API key, usage, docs) |
| `/apikey` | create your key (private chat only) / show its status |
| `/usage` | used today, remaining, key validity |
| *(any text)* | in a private chat: searches songs, tap a result to get it (🎵 audio / 🎬 video) |
| `/search <name>` | same search on demand (also works in groups) |
| `/song <name, ID or link>` | song delivered in the chat (a bare YouTube link works too) |
| `/video <name, ID or link>` | video delivered in the chat (large files need MTProto, see below) |
| `/help` | simple how-to guide (`/docs` = API docs) |
| `/revokeapikey` | delete your key |
| `/docs` | API docs card |
| `/ping` `/status` `/restart` | owner only |
| `/reload <ID> [audio\|video]` | owner only, on the cache bot: download again and replace the cached file |

Each delivery shows its speed, e.g. `Zefron • ⚡ 140 ms • cached • 873 baaki`.

## Sources

| Source | Audio | Video |
|---|:--:|:--:|
| TeamInflex (`TEAMINFLEX_API_KEY`) | ✅ | ✅ |
| AloneMusic (`ALONEMUSIC_API_KEY`) | ✅ | ✅ |
| AnanyaXMusic (`ANANYAXMUSIC_API_KEY`) | ✅ | – |

Only sources with a key set take part. Video races TeamInflex and AloneMusic. Yuki, Piped/Invidious, yt-dlp, InnerTube, cookies and Google Drive were removed.

## Other endpoints (no key needed)

Search, metadata, discovery and lyrics are unchanged:

| Endpoint | Description |
|---|---|
| `/api/search?q=&filter=` · `/api/yt_search` · `/api/search/suggestions` | search |
| `/api/songs/:videoId` · `/api/albums/:id` · `/api/artists/:id` · `/api/playlists/:id` · `/api/chain/:id` | content |
| `/api/related/:id` · `/api/radio` · `/api/similar` · `/api/charts` · `/api/trending` · `/api/moods` · `/api/top/artists` · `/api/top/tracks` | discovery |
| `/api/lyrics?title=&artist=` · `/api/artist/info` · `/api/track/info` | lyrics & info |
| `/health` | status + per-source stats (`wins`, `fails`, `avg_win_ms`), cache sizes |

## Setup (local test)

```bash
cp .env.example .env     # fill it in
deno task start          # http://localhost:8000
```

1. Create two Telegram bots (cache bot and user bot) and a channel; make **both bots admins** of the channel.
2. Set `MONGODB_URI`, the two tokens, `TELEGRAM_CACHE_CHANNEL_ID`, at least one source key and `OWNER_ID` (your Telegram user ID).
3. Set `API_BASE_URL` so the bot prints your real download URL.

See [`.env.example`](.env.example) for every setting.

## Deploy on a VPS (Docker + automatic HTTPS)

Any Ubuntu/Debian VPS with 1 GB RAM works. You need a domain whose **A record** points to the VPS IP.

```bash
git clone <your-repo-url> zefron && cd zefron      # or upload the folder
sudo ./deploy/vps.sh setup      # installs Docker, opens ports 22/80/443, creates .env
nano .env                       # fill in DOMAIN, API_BASE_URL, MONGODB_URI, tokens, keys ...
./deploy/vps.sh start           # builds and starts the API + Caddy (HTTPS certificate is automatic)
```

| Command | What it does |
|---|---|
| `./deploy/vps.sh status` | containers + `/health` |
| `./deploy/vps.sh logs` | live logs |
| `./deploy/vps.sh update` | `git pull` + rebuild with no manual steps |
| `./deploy/vps.sh restart` / `stop` | restart / stop |

How it is wired: `Caddy (80/443, HTTPS) -> app (Deno, port 8000, only reachable from the VPS itself)`. The app saves usage counters on
`SIGTERM`, so `restart` and `update` never lose them. The media cache lives in the `zefron-data` Docker volume and survives updates and reboots
(everything is also in your Telegram cache channel, so losing it only costs speed). Containers restart automatically after a reboot.

* **SSH not on port 22?** run `SSH_PORT=2222 sudo ./deploy/vps.sh setup` so the firewall does not lock you out.
* **No domain?** `setup` automatically uses `<your-ip>.sslip.io` (free, real HTTPS), e.g. `https://1-2-3-4.sslip.io`. Edit `DOMAIN` / `API_BASE_URL` in `.env` whenever you get a real domain.
* **API keys** are stored hashed (for lookup) plus AES-256-GCM encrypted with `KEY_ENC_SECRET`, so `/apikey` can show the key again any time. Keep that secret backed up.
* **Without Docker:** use [`deploy/zefron.service`](deploy/zefron.service) (systemd) and any reverse proxy; set `HOST=127.0.0.1` and `TRUST_PROXY=1`.
* Run **one** app instance only: usage counters are kept in memory and saved to MongoDB every few seconds.

**MongoDB collections:** `api_keys` (hashed keys, expiry), `api_usage` (per user per day, auto-deleted after 3 days), `media_cache` (Telegram file index; songs cached by older versions in `audio_cache` are still found).

## Project structure

```
main.ts                     entry point, routing, graceful shutdown
Dockerfile, docker-compose.yml, deploy/   VPS deployment (Caddy HTTPS, systemd, vps.sh)
ui.ts                       web UI (docs, player, tester)
src/
├── routes/download.ts      /download, /usage
├── services/
│   ├── media.ts            race, RAM/disk/Telegram cache, audio + video
│   ├── api-keys.ts         key format, 30-day expiry, daily quota, owner
│   ├── telegram-bot.ts     user bot + cache bot
│   └── db.ts               MongoDB connection
└── (search, content, discover, info, feed routes + ytmusic services)
```


## Large files (up to 2 GB)

Set `TELEGRAM_API_ID` and `TELEGRAM_API_HASH` (from <https://my.telegram.org>). The cache bot then uses MTProto
(GramJS) to upload and read back files **bigger than 50 MB**; delivery to users uses `copyMessage`, which has no size limit.
The login session is stored in MongoDB (`mtproto_session`). Without these two variables everything works as before (50 MB limit).
Raise `MEDIA_MAX_MB` (default 150) if you want bigger files cached on disk.

## Usage telemetry + owner panel

`/usage` in the bot shows your audio / video streams, total requests and rank, your quota, platform activity of the last 24 h and
the lifetime totals. Collections: `user_stats`, `global_stats`, `hourly_stats`.

Owner-only commands (private chat with the user bot): `/admin`, `/users [page]`, `/user <id|@name>`,
`/block <id|@name|ip> [reason]`, `/unblock <id|@name|ip>`, `/blocklist`.

## Abuse protection

* Per-IP rate limit (`IP_RATE_PER_MIN`) and per-user rate limit (`USER_RATE_PER_MIN`). The owner API key / owner id is never limited.
* Repeated or extreme flooding blocks the IP automatically (1 h, doubling each time, max 24 h). A user who floods has their API
  blocked until the owner runs `/unblock`. The owner gets a Telegram alert for every automatic block.
* Blocked IPs get `403 ip_blocked`, blocked users `403 api_key_blocked`, rate limited requests `429 rate_limited`.
* Behind Caddy/nginx set `TRUST_PROXY=1` (already set in the Docker setup); behind Cloudflare set `TRUST_CF=1`. Without one of them the
  socket address is used and `X-Forwarded-For` is ignored, so nobody can fake an IP. This guard protects the app; network-level DDoS
  needs Cloudflare or similar in front.
