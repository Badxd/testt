FROM denoland/deno:2.2.12
USER root
WORKDIR /app
RUN apt-get update -qq && apt-get install -y --no-install-recommends \
    ca-certificates python3 python3-venv ffmpeg \
    && rm -rf /var/lib/apt/lists/*
COPY requirements.txt /tmp/zefron-requirements.txt
RUN python3 -m venv /opt/zefron-venv \
    && /opt/zefron-venv/bin/python -m pip install --no-cache-dir -r /tmp/zefron-requirements.txt \
    && /opt/zefron-venv/bin/yt-dlp --version \
    && ffmpeg -version && deno --version
ENV PATH=/opt/zefron-venv/bin:$PATH \
    YTDLP_PATH=/opt/zefron-venv/bin/yt-dlp \
    HOST=0.0.0.0 TRUST_PROXY=1 MEDIA_CACHE_DIR=/tmp/zefron-media \
    DENO_DIR=/opt/deno-cache
RUN mkdir -p /data /opt/deno-cache && chown -R deno:deno /app /data /opt/deno-cache
COPY --chown=deno:deno . .
USER deno
RUN deno cache main.ts && chmod -R a+rX /app /opt/deno-cache
# Heroku may run as an arbitrary non-root UID; writable runtime cache lives in /tmp.
ENV DENO_DIR=/tmp/zefron-deno-cache
USER root
RUN cp -a /opt/deno-cache /tmp/zefron-deno-cache && chmod -R a+rwX /tmp/zefron-deno-cache && if [ -d /app/node_modules ]; then chmod -R a+rwX /app/node_modules; fi
USER deno
ENTRYPOINT []
CMD ["deno", "run", "-A", "main.ts"]
