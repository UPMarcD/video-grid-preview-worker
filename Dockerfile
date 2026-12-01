# Hugging Face Space: video-grid preview worker
# One container: Node 22 runs the worker, Python's yt-dlp and ffmpeg do the media.
FROM python:3.12-slim

ENV NODE_VERSION=22.11.0 \
    DENO_INSTALL=/usr/local \
    PORT=7860 \
    HOME=/home/app

RUN apt-get update \
    && apt-get install -y --no-install-recommends ffmpeg curl ca-certificates xz-utils unzip \
    && rm -rf /var/lib/apt/lists/*

# Node 22 for the worker itself.
RUN curl -fsSL "https://nodejs.org/dist/v${NODE_VERSION}/node-v${NODE_VERSION}-linux-x64.tar.xz" \
      | tar -xJ -C /usr/local --strip-components=1 \
    && node --version && npm --version

# Deno, because the worker passes --js-runtimes deno to yt-dlp for YouTube.
RUN curl -fsSL https://deno.land/install.sh | DENO_INSTALL=/usr/local sh -s -- -y \
    && deno --version

# yt-dlp with its default extras (curl_cffi for impersonation, websockets, certifi).
RUN pip install --no-cache-dir "yt-dlp[default]" \
    && yt-dlp --version && ffmpeg -version | head -1

RUN useradd --create-home --uid 1000 app
WORKDIR /home/app

COPY --chown=app:app package.json ./
RUN npm install --omit=dev --no-audit --no-fund

COPY --chown=app:app worker.mjs server.mjs ./
COPY --chown=app:app lib ./lib

USER app
EXPOSE 7860

CMD ["node", "server.mjs"]
