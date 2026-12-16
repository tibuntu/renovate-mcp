# syntax=docker/dockerfile:1
FROM --platform=$BUILDPLATFORM node:24.24.0-bookworm-slim@sha256:115c0283a4266dd3efe6c0cd3841738842d8fd66fb8b4fd2eebbaee2ff7d27b8 AS pack
WORKDIR /src
COPY package.json package-lock.json ./
RUN npm ci
COPY . .
RUN npm pack

FROM node:24.24.0-bookworm-slim@sha256:115c0283a4266dd3efe6c0cd3841738842d8fd66fb8b4fd2eebbaee2ff7d27b8
LABEL org.opencontainers.image.source="https://github.com/tibuntu/renovate-mcp" \
      org.opencontainers.image.licenses="MIT"
RUN apt-get update \
 && apt-get install -y --no-install-recommends git ca-certificates \
 && rm -rf /var/lib/apt/lists/*
COPY --from=pack /src/renovate-mcp-*.tgz /tmp/
RUN npm install -g /tmp/renovate-mcp-*.tgz && rm /tmp/renovate-mcp-*.tgz && npm cache clean --force
# HOME=/tmp lets git, npm and Renovate work as any UID on a read-only root filesystem.
ENV NODE_ENV=production HOME=/tmp RENOVATE_MCP_PORT=8080
USER 1000:1000
EXPOSE 8080
ENTRYPOINT ["renovate-mcp", "serve"]
