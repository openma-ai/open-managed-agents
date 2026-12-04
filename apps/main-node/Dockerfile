# syntax=docker/dockerfile:1.7
#
# Self-host OMA — Node-side single-process image.
#
# Build:
#   docker build -f apps/main-node/Dockerfile -t openma/main-node:dev .
# Run (standalone):
#   docker run --rm -p 8787:8787 \
#     -v $(pwd)/data:/app/data \
#     -e ANTHROPIC_API_KEY=sk-... \
#     openma/main-node:dev
# Run (compose): see docker-compose.yml at repo root.
#
# What's intentionally NOT here yet (Phase G+ work):
#   - Compiled JS bundle. We run via tsx in the container too — same toolchain
#     as `pnpm --filter main-node start`. Adds ~30MB tsx + slows cold start
#     by ~150ms vs a pre-bundled dist; trivial relative to LLM round-trips.
#   - Distroless / scratch base. node:24-slim is ~150MB, fine for a self-host
#     audience. Switch to distroless when packaging matters.

# ─── Stage 1: deps (and native compile) ────────────────────────────────────
FROM node:24-slim AS deps

# better-sqlite3 loads its bundled prebuilt addon (pnpm-workspace.yaml
# disables its source build). python3 + build-essential stay for native
# modules a deployment adds on top.
RUN apt-get update \
  && apt-get install -y --no-install-recommends python3 build-essential \
  && rm -rf /var/lib/apt/lists/*

WORKDIR /app

# Workspace metadata. Copy first so a code-only change doesn't bust the
# pnpm install cache.
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml .pnpm-approve-builds.json ./
COPY apps/main-node/package.json apps/main-node/
COPY apps/matter/package.json apps/matter/
COPY apps/main-fly/package.json apps/main-fly/
COPY apps/main/package.json apps/main/
COPY apps/agent/package.json apps/agent/
COPY apps/integrations/package.json apps/integrations/
COPY apps/console/package.json apps/console/
COPY apps/docs/package.json apps/docs/
COPY packages packages

# Install workspace deps. --frozen-lockfile fails fast on lockfile drift.
# Build approval list at .pnpm-approve-builds.json covers better-sqlite3 +
# esbuild + workerd + the anthropic tokeniser.
RUN corepack enable \
  && pnpm install --frozen-lockfile

# Optional sandbox provider SDKs. Each isolated adapter imports its vendor SDK
# lazily and declares it as an *optional* peer, because the monorepo install
# stays provider-neutral (autoInstallPeers: false in pnpm-workspace.yaml). An
# image built without this installs no peer at all, so `SANDBOX_PROVIDER=e2b`
# would start fine and then fail on the first session turn. Name the SDKs this
# deployment needs, comma or space separated:
#   --build-arg SANDBOX_PROVIDERS=e2b
#   --build-arg "SANDBOX_PROVIDERS=e2b,@daytonaio/sdk"
#   --build-arg SANDBOX_PROVIDERS=@groundbox/sdk
# `boxrun` needs none (it talks to `boxlite serve` over HTTP).
ARG SANDBOX_PROVIDERS=""
RUN for pkg in $(echo "$SANDBOX_PROVIDERS" | tr ',' ' '); do \
      [ -z "$pkg" ] && continue; \
      echo "Installing sandbox provider SDK: $pkg"; \
      pnpm add -w "$pkg"; \
    done

# Now bring in the source code (cache-busts only on src changes, not deps).
COPY apps/main-node apps/main-node
# The OpenMatter service (Feishu). Same image; run it with
# `working_dir: /app/apps/matter` (see the `matter` service in docker-compose.yml).
COPY apps/matter apps/matter
COPY apps/main-fly apps/main-fly
COPY apps/main apps/main
COPY apps/agent apps/agent
COPY apps/console apps/console
COPY tsconfig.json ./

# Package the sandbox-owned relay for installation through sandbox adapters.
RUN pnpm --filter @open-managed-agents/sandbox-egress build

# Build console SPA. Vite produces /app/apps/console/dist; the runtime
# stage sets CONSOLE_DIR to that path and main-node's serveStatic
# middleware picks it up. Skip with --build-arg SKIP_CONSOLE=1 if you
# want a smaller API-only image (e.g. for SDK-only deploys).
ARG SKIP_CONSOLE=0
RUN if [ "$SKIP_CONSOLE" != "1" ]; then \
      pnpm --filter managed-agents-console build; \
    else \
      mkdir -p apps/console/dist; \
    fi

# ─── Stage 2: runtime ──────────────────────────────────────────────────────
FROM node:24-slim AS runtime

# Tools the agent's bash subprocess relies on. node:24-slim ships almost
# nothing — `curl`, `git`, `ca-certificates` are the bare minimum for the
# harness's bash + read/write/web_fetch tools to do anything useful.
# `python3` is here so build-tooling that shells out to `python` (mostly
# memory store demos + agent-written scripts) doesn't immediately die.
# tsx + better-sqlite3 native module also need basic runtime libs only.
# Keep corepack enabled for the optional Matter service, but start main-node
# through its workspace-local tsx entry below so an API container never needs
# to download pnpm from the registry during boot.
RUN apt-get update \
  && apt-get install -y --no-install-recommends \
       curl ca-certificates git python3 \
  && rm -rf /var/lib/apt/lists/* \
  && corepack enable
WORKDIR /app

# Copy the whole monorepo from deps (includes node_modules, source, schemas
# and the freshly-built apps/console/dist).
# An optimisation pass would `pnpm deploy --prod` to a slim subtree; for the
# PoC this is the simplest correct copy.
COPY --from=deps /app /app

# /app/data holds the sqlite db + per-session sandbox workdirs. Mount a
# volume here in production so state survives container restarts.
RUN mkdir -p /app/data && chown -R node:node /app/data

ENV NODE_ENV=production
ENV PORT=8787
ENV HOST=0.0.0.0
ENV DATABASE_PATH=/app/data/oma.db
ENV SANDBOX_WORKDIR=/app/data/sandboxes
# Console SPA is at /app/apps/console/dist (built in the deps stage).
# main-node's serveStatic middleware mounts it at "/*" with index.html
# fallback. Unset CONSOLE_DIR (or build with --build-arg SKIP_CONSOLE=1)
# to ship an API-only image.
ENV CONSOLE_DIR=/app/apps/console/dist

EXPOSE 8787
USER node
WORKDIR /app/apps/main-node

# tsx is the entry. SIGTERM is handled by main-node/src/index.ts for
# graceful shutdown. Calling the workspace-local bin avoids a runtime
# Corepack download when the container starts without registry DNS.
CMD ["./node_modules/.bin/tsx", "src/index.ts"]
