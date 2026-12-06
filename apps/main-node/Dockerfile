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

# Stage graph (what busts what):
#   manifests -> base -> console-deps -> console      install + SPA build
#                     -> prod-deps    -> runtime      prod-only node_modules
#   source ---------------------------> runtime      server source, thin layer
# A source edit re-runs only `source` (and its COPY into runtime). A lockfile or
# dependency edit re-runs the installs. A console edit re-runs only `console`.

# ─── manifests ─────────────────────────────────────────────────────────────
# Reduces every workspace package.json to the fields that decide what pnpm
# installs, so the install layers are keyed on dependency data, not on source,
# scripts, exports or descriptions. Source edits re-run this cheap step but
# yield byte-identical output, so BuildKit's content-based COPY cache keeps the
# installs. It covers every workspace in pnpm-workspace.yaml (including
# apps/codemode, main-vercel and web), so the frozen install sees the same
# importers as pnpm-lock.yaml. The source stage brings the full manifests back.
FROM node:24-slim AS manifests
RUN --mount=type=bind,source=.,target=/src \
    mkdir /out \
 && cd /src \
 && (echo package.json; find apps packages -maxdepth 2 -name package.json -not -path '*/node_modules/*' | sort) \
    | node -e '\
      const fs = require("fs"), path = require("path");\
      const keep = ["name","version","private","packageManager","engines","bin","dependencies","devDependencies","optionalDependencies","peerDependencies","peerDependenciesMeta","dependenciesMeta","workspaces","pnpm","resolutions","overrides","os","cpu"];\
      for (const f of fs.readFileSync(0, "utf8").trim().split("\n")) {\
        const p = JSON.parse(fs.readFileSync(f, "utf8"));\
        const out = Object.fromEntries(keep.filter((k) => k in p).map((k) => [k, p[k]]));\
        fs.mkdirSync(path.join("/out", path.dirname(f)), { recursive: true });\
        fs.writeFileSync(path.join("/out", f), JSON.stringify(out));\
      }'

# ─── base: pnpm + lockfile + manifests ─────────────────────────────────────
# No compiler toolchain: better-sqlite3 loads its bundled prebuilt addon
# (pnpm-workspace.yaml disables its source build) and no other dependency
# compiles at install time.
FROM node:24-slim AS base
WORKDIR /app
RUN corepack enable

# The pnpm content-addressable store lives in a BuildKit cache mount, so a
# lockfile change re-downloads only the packages that changed (given a builder
# that keeps its cache). The install layers are keyed on the lockfile and
# manifests alone. A cache-mount miss only costs download time: installs are
# plain --frozen-lockfile (no --offline), so they never depend on mount contents.
ENV pnpm_config_store_dir=/pnpm/store

COPY pnpm-lock.yaml pnpm-workspace.yaml .pnpm-approve-builds.json ./
COPY --from=manifests /out/ ./

# ─── console-deps: what the SPA build needs (dev tooling included) ─────────
# --frozen-lockfile fails fast on lockfile drift.
# Install-script approvals come from `allowBuilds` in pnpm-workspace.yaml.
FROM base AS console-deps
RUN --mount=type=cache,id=pnpm-store,target=/pnpm/store \
    pnpm install --frozen-lockfile --filter 'managed-agents-console...'

# ─── console: build the SPA ────────────────────────────────────────────────
# Own stage so a server-side edit (apps/main-node, packages the SPA does not
# import) never re-runs the vite build. Copies only what the build resolves:
# the SPA itself plus the workspace packages it imports, listed explicitly
# (api-types and sdk by package name, managed-agents-domain by relative path
# from src/pages/agents/harnessCatalog.ts). Importing another workspace
# package from the console fails this stage at `vite build` with a resolve
# error, which is the cue to add it here.
FROM console-deps AS console
COPY tsconfig.json ./
COPY packages/api-types packages/api-types
COPY packages/sdk packages/sdk
COPY packages/managed-agents-domain packages/managed-agents-domain
COPY apps/console apps/console
# Vite emits /app/apps/console/dist; the runtime stage sets CONSOLE_DIR to that
# path and main-node's serveStatic middleware picks it up. Skip with
# --build-arg SKIP_CONSOLE=1 for a smaller API-only image (e.g. SDK-only deploys).
ARG SKIP_CONSOLE=0
RUN if [ "$SKIP_CONSOLE" != "1" ]; then \
      pnpm --filter managed-agents-console build; \
    else \
      mkdir -p apps/console/dist; \
    fi

# ─── prod-deps: production node_modules for main-node and matter ───────────
# Installs only the runtime dependency closure of the two apps this image runs
# (--filter-prod walks dependencies, not devDependencies; --prod skips them).
# tsx, the sandbox adapters and the workspaces main-node imports at runtime are
# declared in `dependencies` in apps/*/package.json for exactly this reason.
# The same goes for every optional peer a documented config path loads lazily:
# the DB drivers pg and mysql2 (DATABASE_URL), ws (SANDBOX_PROVIDER=boxrun),
# postgres, better-sqlite3, croner, pino, prom-client, turndown and the AWS S3
# client. A peer left as a devDependency only reaches the image if some other
# package happens to depend on it. Vendor SDKs and OpenTelemetry stay opt-in
# through SANDBOX_PROVIDERS below.
#
# shamefully-hoist: many workspace packages declare their runtime libraries
# (better-sqlite3, mysql2, pg, pino, croner, the AWS and OpenTelemetry SDKs, the
# sandbox adapters' SDKs) as optional *peers* plus a devDependency, expecting
# the host app to supply them. A full install resolves each peer through that
# devDependency; --prod drops it, so the package could no longer import its own
# peer. Hoisting links the host's copy into /app/node_modules, where Node finds
# it from every /app/packages/* directory. Set through the environment so the
# provider-SDK `pnpm add` below sees the same modules-directory settings.
FROM base AS prod-deps
ENV pnpm_config_shamefully_hoist=true
RUN --mount=type=cache,id=pnpm-store,target=/pnpm/store \
    pnpm install --frozen-lockfile --prod \
      --filter-prod '@open-managed-agents/main-node...' \
      --filter-prod '@open-managed-agents/matter...'

# Optional sandbox provider SDKs. Each isolated adapter imports its vendor SDK
# lazily and declares it as an *optional* peer, because the monorepo install
# stays provider-neutral (autoInstallPeers: false in pnpm-workspace.yaml). An
# image built without this installs no peer at all, so `SANDBOX_PROVIDER=e2b`
# would start fine and then fail on the first session turn. Name the SDKs this
# deployment needs, comma or space separated:
#   --build-arg SANDBOX_PROVIDERS=e2b
#   --build-arg "SANDBOX_PROVIDERS=e2b,@daytonaio/sdk"
#   --build-arg SANDBOX_PROVIDERS=@groundbox/sdk
# `boxrun` needs none (it talks to `boxlite serve` over HTTP). Any other
# optional peer a deployment turns on can be named the same way, for example
# the OpenTelemetry SDK behind OTEL_EXPORTER_OTLP_ENDPOINT
# (@opentelemetry/sdk-node, @opentelemetry/exporter-trace-otlp-http and
# @opentelemetry/resources); without it the tracer falls back to a no-op.
ARG SANDBOX_PROVIDERS=""
RUN --mount=type=cache,id=pnpm-store,target=/pnpm/store \
    for pkg in $(echo "$SANDBOX_PROVIDERS" | tr ',' ' '); do \
      [ -z "$pkg" ] && continue; \
      echo "Installing sandbox provider SDK: $pkg"; \
      pnpm add -w --prod "$pkg"; \
    done

# ─── source: the server's own code, without node_modules ───────────────────
# Overlaid on prod-deps in the runtime stage. Includes the full package.json of
# every workspace (the install stages only saw the reduced ones; runtime
# resolution needs `exports`). Only the two apps the image runs, plus all of
# packages/ (the closure is ~150 of them, and they are small).
# The sandbox egress relay needs no build step here: its bundle is embedded in
# packages/sandbox-egress/src/relay-bundle.generated.ts, and nothing at runtime
# reads the dist/relay.cjs that `pnpm --filter sandbox-egress build` emits
# (only the test suites do).
FROM scratch AS source
COPY package.json tsconfig.json /app/
COPY packages /app/packages
COPY apps/main-node /app/apps/main-node
# The OpenMatter service (Feishu). Same image; run it with
# `working_dir: /app/apps/matter` (see the `matter` service in docker-compose.yml).
COPY apps/matter /app/apps/matter

# ─── runtime ───────────────────────────────────────────────────────────────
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

# Production node_modules first (changes with the lockfile), then source (changes
# with every commit), then the SPA. Separate layers, so a source-only change
# only re-pulls the thin source layer.
COPY --from=prod-deps /app /app
COPY --from=source /app /app
COPY --from=console /app/apps/console/dist /app/apps/console/dist

# /app/data holds the sqlite db + per-session sandbox workdirs. Mount a
# volume here in production so state survives container restarts.
RUN mkdir -p /app/data && chown -R node:node /app/data

ENV NODE_ENV=production
ENV PORT=8787
ENV HOST=0.0.0.0
ENV DATABASE_PATH=/app/data/oma.db
ENV SANDBOX_WORKDIR=/app/data/sandboxes
# Console SPA is at /app/apps/console/dist (built in the console stage).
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
