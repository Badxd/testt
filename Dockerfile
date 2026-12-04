# Zefron API — production image (Deno + yt-dlp)
# Build: docker compose up -d --build
FROM denoland/deno:2.2.12

WORKDIR /app

# ── System deps: yt-dlp + ffmpeg (audio extraction) ──────────────────────────
# Run as root for apt, then switch to deno user
USER root
RUN apt-get update -qq && \
    apt-get install -y --no-install-recommends \
        ca-certificates \
        curl \
        python3 \
        ffmpeg \
    && rm -rf /var/lib/apt/lists/* && \
    # Install yt-dlp binary (always latest stable)
    curl -sSL "https://github.com/yt-dlp/yt-dlp/releases/latest/download/yt-dlp" \
         -o /usr/local/bin/yt-dlp && \
    chmod +x /usr/local/bin/yt-dlp && \
    yt-dlp --version

RUN mkdir -p /data && chown -R deno:deno /app /data

# ── App ───────────────────────────────────────────────────────────────────────
# Dependencies first → layer-cached when only code changes
COPY --chown=deno:deno deno.json deno.lock ./
USER deno
RUN deno cache --frozen main.ts 2>/dev/null || deno cache main.ts
COPY --chown=deno:deno . .

# ── Runtime env ───────────────────────────────────────────────────────────────
# PORT is injected by Heroku/Fly/Render at runtime — never hardcode it.
# HOST must be 0.0.0.0 so external routers reach the dyno/container.
ENV HOST=0.0.0.0 \
    TRUST_PROXY=1 \
    MEDIA_CACHE_DIR=/data/media-cache \
    YTDLP_PATH=/usr/local/bin/yt-dlp

EXPOSE ${PORT:-8000}
VOLUME ["/data"]

# Liveness: hits /healthz (no auth, no work, instant)
HEALTHCHECK --interval=30s --timeout=5s --start-period=60s --retries=3 \
  CMD ["deno", "eval", \
       "fetch('http://127.0.0.1:'+(Deno.env.get('PORT')||'8000')+'/healthz').then(r=>Deno.exit(r.ok?0:1)).catch(()=>Deno.exit(1))"]

CMD ["run", "-A", "main.ts"]
