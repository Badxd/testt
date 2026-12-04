#!/usr/bin/env bash
set -e
if [ -d /app/.apt/usr/lib ]; then
  extra="$(find /app/.apt/usr/lib /app/.apt/lib -type d \( -name pulseaudio -o -name blas -o -name lapack -o -name openblas-pthread -o -name openblas-openmp -o -name openblas-serial \) 2>/dev/null | paste -sd: -)"
  export LD_LIBRARY_PATH="/app/.apt/usr/lib/x86_64-linux-gnu${extra:+:$extra}${LD_LIBRARY_PATH:+:$LD_LIBRARY_PATH}"
fi
for tool in ffmpeg ffprobe yt-dlp; do
  if ! command -v "$tool" >/dev/null; then echo "[startup] $tool missing" >&2; continue; fi
  if [ "$tool" = yt-dlp ]; then "$tool" --version || echo "[startup] yt-dlp failed" >&2; else "$tool" -version | head -n 1 || true; fi
done
exec deno run -A main.ts
