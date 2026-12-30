FROM rust:1.100-trixie AS build

ENV CARGO_PROFILE_RELEASE_LTO=false \
    CARGO_PROFILE_RELEASE_CODEGEN_UNITS=16
RUN cargo install --locked --version 0.1.1 --root /opt/firecrawl firecrawl-local

FROM debian:trixie-slim AS base

LABEL org.opencontainers.image.source="https://github.com/firecrawl/firecrawl" \
      org.opencontainers.image.version="0.1.1" \
      org.opencontainers.image.licenses="AGPL-3.0-only"

RUN apt-get update \
    && apt-get install -y --no-install-recommends ca-certificates \
    && rm -rf /var/lib/apt/lists/* \
    && useradd --system --create-home firecrawl
COPY --from=build /opt/firecrawl/bin/firecrawl-local /usr/local/bin/
USER firecrawl
ENV FIRECRAWL_CLOUD=off FIRECRAWL_LOCAL_BROWSER=never
ENTRYPOINT ["firecrawl-local"]
CMD ["serve", "--host", "0.0.0.0", "--allowed-host", "firecrawl-local"]

FROM base AS browser

USER root
RUN apt-get update \
    && apt-get install -y --no-install-recommends \
        chromium \
        fonts-liberation \
    && rm -rf /var/lib/apt/lists/*
USER firecrawl
ENV FIRECRAWL_LOCAL_BROWSER=auto \
    FIRECRAWL_CHROME_PATH=/usr/bin/chromium

FROM base AS default
