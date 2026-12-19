# syntax=docker/dockerfile:1
FROM --platform=$BUILDPLATFORM node:24.24.0-bookworm-slim@sha256:b8ef318092bacd1c39b6c63bd42e4b517f26858d5103f88c9f91bd05a5c7745a AS pack
WORKDIR /src
COPY package.json package-lock.json ./
RUN npm ci
COPY . .
RUN npm pack

# Target platform on purpose: native and optional packages must match the target
# architecture. The tarball carries no lockfile, so `npm ci` against the repo's
# package-lock.json pins every transitive dependency (and fails if the lock and
# the packed package.json disagree).
FROM node:24.24.0-bookworm-slim@sha256:b8ef318092bacd1c39b6c63bd42e4b517f26858d5103f88c9f91bd05a5c7745a AS deps
COPY --from=pack /src/renovate-mcp-*.tgz /tmp/
RUN mkdir -p /usr/local/lib/node_modules/renovate-mcp \
 && tar -xzf /tmp/renovate-mcp-*.tgz --strip-components=1 -C /usr/local/lib/node_modules/renovate-mcp
COPY package-lock.json /usr/local/lib/node_modules/renovate-mcp/
WORKDIR /usr/local/lib/node_modules/renovate-mcp
# re2 is approved in package.json's allowScripts: npm 12 blocks unapproved install
# scripts, and without its native build Renovate falls back to JS RegExp. The
# warning for the other packages (protobufjs, ...) is harmless.
RUN npm ci --omit=dev && npm cache clean --force

FROM node:24.24.0-bookworm-slim@sha256:b8ef318092bacd1c39b6c63bd42e4b517f26858d5103f88c9f91bd05a5c7745a
LABEL org.opencontainers.image.source="https://github.com/tibuntu/renovate-mcp" \
      org.opencontainers.image.licenses="MIT"
RUN apt-get update \
 && apt-get install -y --no-install-recommends git ca-certificates tini \
 && rm -rf /var/lib/apt/lists/*
COPY --from=deps /usr/local/lib/node_modules/renovate-mcp /usr/local/lib/node_modules/renovate-mcp
RUN ln -s ../lib/node_modules/renovate-mcp/dist/index.js /usr/local/bin/renovate-mcp
# HOME=/tmp lets git, npm and Renovate work as any UID on a read-only root filesystem.
ENV NODE_ENV=production HOME=/tmp RENOVATE_MCP_PORT=8080
USER 1000:1000
EXPOSE 8080
# Node as PID 1 never reaps orphaned grandchildren after a SIGKILLed process group.
ENTRYPOINT ["tini", "--", "renovate-mcp", "serve"]
