# Zefron API - production image (Deno). Build: docker compose up -d --build
FROM denoland/deno:2.2.12

WORKDIR /app
RUN mkdir -p /data && chown -R deno:deno /app /data

# Dependencies first, so code-only changes rebuild in seconds.
COPY --chown=deno:deno deno.json deno.lock ./
USER deno
COPY --chown=deno:deno . .
RUN deno cache main.ts

# PORT is injected by Heroku at runtime -- do not hardcode it.
# HOST must be 0.0.0.0 so Heroku's router can reach the dyno.
ENV HOST=0.0.0.0 \
    TRUST_PROXY=1 \
    MEDIA_CACHE_DIR=/data/media-cache

# Heroku ignores EXPOSE but keep it for local docker-compose.
EXPOSE ${PORT:-8000}
VOLUME ["/data"]

HEALTHCHECK --interval=30s --timeout=5s --start-period=40s --retries=3 \
  CMD ["deno", "eval", "fetch('http://127.0.0.1:'+(Deno.env.get('PORT')||'8000')+'/healthz').then(r=>Deno.exit(r.ok?0:1)).catch(()=>Deno.exit(1))"]

CMD ["run", "-A", "main.ts"]
