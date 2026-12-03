# syntax=docker/dockerfile:1.7
#
# One recipe, two runtimes (ADR 003): `docker build --target api .` or `--target worker .`.
# Only the worker carries FFmpeg, a static build pinned by version AND digest (ADR 019).
# CI installs the same binaries (.github/workflows/ci.yml); bump all three together.

ARG NODE_IMAGE=node:24-bookworm-slim
ARG FFMPEG_IMAGE=mwader/static-ffmpeg:9.1@sha256:dd09509d8c2152bfa601c8c20e3dd166bde906d37951b9f7e8bbd922267f5ac9

# ── Build: dependencies, the Prisma client, compiled JavaScript ──────────────
FROM ${NODE_IMAGE} AS build
WORKDIR /app
# Only so `prisma generate` (postinstall) can load prisma7.config.ts. Nothing connects.
ENV DATABASE_URL=postgresql://build:build@localhost:5432/build
COPY . .
RUN npm ci \
 && npm run build \
 && npm prune --omit=dev

# ── Runtime base: production dependencies and dist/ only ────────────────────
FROM ${NODE_IMAGE} AS runtime
WORKDIR /app
ENV NODE_ENV=production
COPY --from=build /app/package.json ./
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
USER node

# ── api: the internal HTTP API ───────────────────────────────────────────────
FROM runtime AS api
EXPOSE 3000
CMD ["node", "dist/main.api.js"]

# ── worker: consumers and pipelines, with FFmpeg ─────────────────────────────
FROM ${FFMPEG_IMAGE} AS ffmpeg

FROM runtime AS worker
COPY --from=ffmpeg /ffmpeg /ffprobe /usr/local/bin/
ENV FFMPEG_PATH=/usr/local/bin/ffmpeg \
    FFPROBE_PATH=/usr/local/bin/ffprobe
EXPOSE 3001
CMD ["node", "dist/main.worker.js"]
