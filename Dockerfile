# syntax=docker/dockerfile:1.7
# Open Managed Agents v2 — Multi-Stage Production Host (`openma-host`)

FROM rust:1-bookworm AS rust-builder
WORKDIR /src

# Build workspace release binary (`openma-host` with PG/MySQL/SQLite + all Bonds)
COPY Cargo.toml Cargo.lock ./
COPY crates ./crates
COPY bonds ./bonds
RUN cargo build --release --locked -p openma-host && \
    strip /src/target/release/openma-host

FROM debian:bookworm-slim AS runtime
RUN apt-get update && \
    apt-get install -y --no-install-recommends ca-certificates curl && \
    rm -rf /var/lib/apt/lists/* && \
    useradd --uid 10001 --create-home --shell /usr/sbin/nologin openma && \
    mkdir -p /var/lib/openma/workdirs && \
    chown -R openma:openma /var/lib/openma

COPY --from=rust-builder /src/target/release/openma-host /usr/local/bin/openma-host

USER openma
WORKDIR /var/lib/openma
EXPOSE 8787

HEALTHCHECK --interval=15s --timeout=3s --start-period=5s --retries=3 \
  CMD curl -fsS http://127.0.0.1:8787/healthz >/dev/null || exit 1

ENTRYPOINT ["/usr/local/bin/openma-host"]
CMD ["--role", "all", "--bind", "0.0.0.0:8787", "--db", "sqlite:///var/lib/openma/openma.sqlite?mode=rwc", "--workdir", "/var/lib/openma/workdirs"]
