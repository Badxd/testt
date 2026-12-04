# ZEFRON integrated development build

The original Deno server, Telegram bot, database, key/quota and media cache code are retained. The three legacy external download providers and public Piped/Invidious fallback were removed. Local yt-dlp is opt-in (`ZEFRON_ENABLE_YOUTUBE_MEDIA=1`) for authorized content only. Existing cached media can still be served. No cookies are configured; upstream restrictions remain possible. Resolver concurrency and cooldown are bounded, but concurrent active media streams are not globally bounded by the new resolver limit. No permanent IP-block immunity is promised.

## Deploy
Copy `.env.example` to `.env`, configure original MongoDB/Telegram credentials, and optional platform credentials. Use `docker compose up -d --build` on the VPS. Dockerfile now copies sources before dependency caching. For non-Docker use install Deno and yt-dlp separately. For local Deno run `deno run -A --env-file=.env main.ts`. Use one server instance as original quota counters are local. Check `/health` and `/healthz`.

## Platform API
`GET /api/v1/platforms` lists capabilities and configuration status. `GET /api/v1/info?url=...` requires a ZEFRON API key in `X-API-Key`.

- Spotify: client credentials, track/artist/album/playlist metadata and preview URL when returned by Spotify.
- Apple Music: developer token, catalog metadata and preview when supplied.
- Instagram: Meta oEmbed token and appropriate app access; public post/reel embed metadata only.
- SoundCloud: public oEmbed or authenticated resolve with access token; metadata only.
- YouTube: original search/content endpoints and `/download` for authorized media, subject to source availability. The new info endpoint is for the four additional platforms, not YouTube.

No full-track Spotify/Apple downloads, Instagram media downloads, or SoundCloud streaming/download are implemented in this build. No automatic cross-platform matching. Metadata responses include raw provider-specific metadata. Platform credentials and API access policies must be verified on deployment.

## SDKs
Lightweight ZEFRON-native clients inspired by the supplied ApiMusicBot SDK interface; not a drop-in port of its complete Python package. MIT attribution included in sdk/LICENSE. All SDKs call your ZEFRON deployment only.

Python: `pip install ./sdk/python`, then `from zefron import ZefronClient`; `c=ZefronClient('https://your-domain','KEY')`; `c.search('Punjabi songs')`, `c.info('https://soundcloud.com/artist/track')`, `c.download('VIDEO_ID','song.m4a')`. Match filename extension to actual content type; conversion is not implemented. Partial files remain on error.

JS/TS: `npm install ./sdk/js`, `const {ZefronClient}=require('zefron-client')`; `await new ZefronClient('https://your-domain','KEY').search('song')`. Download returns a Fetch Response. TypeScript declarations included.

Go: `sdk/go` is a local module; methods return HTTP responses, caller closes body. C/C++: compile `sdk/c/zefron.c` with libcurl and link it; C++ wrapper in `sdk/cpp/zefron.hpp`. These are minimal clients, not full feature parity. Use HTTPS in production.

## Validation and limitations
- JavaScript syntax and mocked request test passed; Python byte compilation passed; Go compilation via go test passed (no Go tests); C/C++ syntax checks passed.
- Modified TypeScript transpilation syntax checked using TypeScript compiler; Deno not installed here, so Deno type checking, backend startup, Docker build, Deno tests and live integrations were not run. Run `deno check main.ts` and `deno test -A tests/` before deployment.
- No live credentials, throughput measurements, or media download verification. This is a development build, not a certified production release. SDK retries/resume and complete dashboard redesign are not implemented.
