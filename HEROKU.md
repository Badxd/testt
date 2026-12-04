# Heroku deployment
Use the container stack, not Python or Node buildpacks. Upload the contents of this archive to the Git repository root (Dockerfile and heroku.yml must be at root).

1. `heroku login`
2. `heroku create YOUR-APP --stack container` (or use an existing app).
3. `bash deploy/heroku-setup.sh YOUR-APP`
4. Configure required MongoDB, Telegram and API secrets listed in app.json via Heroku Settings > Config Vars. Set `ZEFRON_ENABLE_YOUTUBE_MEDIA=1` only for authorized media retrieval.
5. `git push heroku HEAD:main`
6. `heroku logs --tail -a YOUR-APP`

Verify binaries on a running app:
`heroku run 'yt-dlp --version && ffmpeg -version && deno --version' -a YOUR-APP`

The Docker build installs yt-dlp[default] from requirements.txt into /opt/zefron-venv, checks the executable, and installs FFmpeg. Deno is the JavaScript runtime. Rebuild to update yt-dlp; do not install packages on a running dyno. The filesystem is ephemeral. Heroku assigns PORT automatically. Long synchronous downloads may exceed the router's initial response timeout. Installation does not guarantee upstream access or prevent IP restrictions. Docker/Heroku live build not verified in the editing environment.

## Telegram bot startup
Use one web dyno only for polling. Set TELEGRAM_OUTPUT_BOT_TOKEN, MONGODB_URI, OWNER_ID and API_BASE_URL in Heroku Config Vars. Set TELEGRAM_BOT_TOKEN and TELEGRAM_CACHE_CHANNEL_ID for media delivery. The output bot can issue keys without a cache channel if MongoDB is available. Stop other deployments polling the same token; remove an existing webhook if migrating to polling. Identical input/output tokens use output polling only (input /reload polling is disabled). Check `heroku logs --tail -a APP` for startup and Telegram HTTP errors. Never share bot tokens or MongoDB credentials. Heroku uses runtime environment variables, not a committed .env file.
