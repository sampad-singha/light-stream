# syntax=docker/dockerfile:1.7
#
# One recipe, two runtimes (ADR 003): `docker build --target api .` or `--target worker .`.
# Only the worker carries FFmpeg, a static build pinned by version AND digest (ADR 019).
# CI installs the same binaries (.github/workflows/ci.yml); bump all three together.

ARG NODE_IMAGE=node:24-bookworm-slim
ARG FFMPEG_IMAGE=mwader/static-ffmpeg:9.1@sha256:dd09509d8c2152bfa601c8c20e3dd166bde906d37951b9f7e8bbd922267f5ac9

# ── Dependencies: every package, and the Prisma client ──────────────────────
FROM ${NODE_IMAGE} AS deps
WORKDIR /app
# Only so `prisma generate` (postinstall) can load prisma7.config.ts. Nothing connects.
ENV DATABASE_URL=postgresql://build:build@localhost:5432/build
# Dependencies first: this layer is reused until the lockfile or the schema changes.
COPY package.json package-lock.json prisma7.config.ts ./
COPY prisma ./prisma
RUN npm ci

# ── Build: compiled JavaScript, then production dependencies only ───────────
FROM deps AS build
COPY . .
RUN npm run build \
 && npm prune --omit=dev

# ── Runtime base: production dependencies and dist/ only ────────────────────
# Hardened (ADR 027 §6, docs/security.md): the code belongs to root and is read-only to the
# process, which runs as uid 1000 (`node`), given by number so an orchestrator can verify
# runAsNonRoot. Run it with a read-only root filesystem, all capabilities dropped and
# no-new-privileges; only /tmp (both images) and /work (the worker) are writable mounts.
FROM ${NODE_IMAGE} AS runtime
# The base's OS security updates, and no package manager at run time: the images only run
# `node`, and npm's bundled dependencies would be findings of their own (Trivy, ADR 027 §5).
# CI passes the date as OS_UPDATES_STAMP, so this layer is rebuilt with fresh updates daily.
ARG OS_UPDATES_STAMP=local
RUN echo "OS updates: ${OS_UPDATES_STAMP}" \
 && apt-get update \
 && apt-get upgrade -y --no-install-recommends \
 && rm -rf /var/lib/apt/lists/* \
 && rm -rf /usr/local/lib/node_modules/npm /usr/local/lib/node_modules/corepack \
           /usr/local/bin/npm /usr/local/bin/npx /usr/local/bin/corepack
WORKDIR /app
ENV NODE_ENV=production
COPY --from=build /app/package.json ./
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
USER 1000:1000

# ── api: the internal HTTP API ───────────────────────────────────────────────
FROM runtime AS api
EXPOSE 3000 3002
CMD ["node", "dist/main.api.js"]

# ── worker: consumers and pipelines, with FFmpeg ─────────────────────────────
FROM ${FFMPEG_IMAGE} AS ffmpeg

FROM runtime AS worker
COPY --from=ffmpeg /ffmpeg /ffprobe /usr/local/bin/
# The job scratch space (WORKER_TEMP_DIR): mount a volume here, sized for the largest source
# (VIDEO_DISK_*). Created owned by uid 1000, so a fresh named volume is too.
USER root
RUN mkdir /work && chown 1000:1000 /work
USER 1000:1000
ENV FFMPEG_PATH=/usr/local/bin/ffmpeg \
    FFPROBE_PATH=/usr/local/bin/ffprobe \
    WORKER_TEMP_DIR=/work
EXPOSE 3001
CMD ["node", "dist/main.worker.js"]

# ── migrate: `prisma migrate deploy`, run once per release, then exits ───────
# Never on boot (CLAUDE.md): a separate one-shot step before the api and the worker start
# (docker-compose.staging.yml). Needs the Prisma CLI, a dev dependency the runtime images drop.
FROM deps AS migrate
# DATABASE_URL comes from the environment at run time, never the build placeholder.
ENV DATABASE_URL= \
    CHECKPOINT_DISABLE=1
USER 1000:1000
CMD ["node", "node_modules/prisma/build/index.js", "migrate", "deploy"]
