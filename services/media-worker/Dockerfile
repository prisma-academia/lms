# LMS media worker: video → HLS, audio probe. See README.md and docs/media-pipeline.md.
# Build context is this directory (services/media-worker).
FROM node:24-bookworm-slim

RUN apt-get update \
 && apt-get install -y --no-install-recommends ffmpeg ca-certificates \
 && rm -rf /var/lib/apt/lists/*

WORKDIR /app
ENV NODE_ENV=production \
    WORK_DIR=/tmp/media

COPY package.json package-lock.json ./
RUN npm ci --omit=dev --no-audit --no-fund && npm cache clean --force

# Node 24 runs the TypeScript sources directly (type stripping): no build step.
COPY src ./src

RUN mkdir -p /tmp/media && chown node:node /tmp/media
USER node

# main.ts touches $WORK_DIR/.alive every 15 s while its event loop is alive.
HEALTHCHECK --interval=30s --timeout=5s --start-period=30s --retries=3 \
  CMD test -n "$(find "${WORK_DIR:-/tmp/media}/.alive" -mmin -2 2>/dev/null)" || exit 1

STOPSIGNAL SIGTERM
CMD ["node", "src/main.ts"]
