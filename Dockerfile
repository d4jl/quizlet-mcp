# syntax=docker/dockerfile:1

# Production dependencies only. The optional @napi-rs/keyring module is omitted: inside Docker the
# session lives in session.json (QUIZLET_SESSION_STORAGE=file) under the mounted data directory.
FROM node:22-bookworm-slim@sha256:c88745c2d38bc82ba20d2bdfdb18423b1d2b8968dbcfc6dbae140044ed14b31e AS deps

WORKDIR /app

COPY package.json package-lock.json ./
RUN npm ci --omit=dev --omit=optional --ignore-scripts --no-audit --no-fund

# Runtime image: Node.js + Chromium on a virtual X display (Xvfb) and tini.
# open_login in MCP Apps clients streams screenshots of Chromium over CDP, so no VNC server is needed.
# Clients without MCP Apps support sign in on the host with QUIZLET_SESSION_STORAGE=file and mount the
# data directory; auth_login / `quizlet login` inside the container explain this instead of opening an
# invisible window.
FROM node:22-bookworm-slim@sha256:c88745c2d38bc82ba20d2bdfdb18423b1d2b8968dbcfc6dbae140044ed14b31e

# The MCP Registry verifies OCI images by pulling the image config and comparing this label with server.json.
LABEL io.modelcontextprotocol.server.name="io.github.d4jl/quizlet-mcp"

RUN apt-get update \
 && apt-get install -y --no-install-recommends ca-certificates chromium fonts-liberation tini xvfb \
 && rm -rf /var/lib/apt/lists/*

ENV NODE_ENV=production \
    QUIZLET_CHROME_PATH=/usr/bin/chromium \
    QUIZLET_SESSION_STORAGE=file \
    QUIZLET_DOCKER=1 \
    DISPLAY=:99

WORKDIR /app

COPY --from=deps /app/node_modules ./node_modules
COPY package.json README.md LICENSE NOTICE ./
COPY bin ./bin
COPY src ./src
COPY scripts/docker-entrypoint.sh /usr/local/bin/quizlet-mcp-entrypoint
RUN chmod 755 /usr/local/bin/quizlet-mcp-entrypoint \
 && install -d -m 0700 -o node -g node /home/node/.quizlet-mcp

# Docker seeds a fresh named volume from this directory with its ownership; bind mounts keep the host's.
VOLUME ["/home/node/.quizlet-mcp"]

USER node

# tini reaps Chromium processes. The entrypoint starts Xvfb and runs the stdio server (or the CLI for arguments).
ENTRYPOINT ["tini", "--", "/usr/local/bin/quizlet-mcp-entrypoint"]
CMD []
