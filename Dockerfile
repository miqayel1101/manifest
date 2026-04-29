FROM node:20-slim

# System deps: curl for the Claude CLI installer, git + ca-certs for general
# operation, procps so `ps`/`kill` work when debugging the watchdog.
RUN apt-get update && apt-get install -y --no-install-recommends \
      curl \
      git \
      ca-certificates \
      procps \
  && rm -rf /var/lib/apt/lists/*

# Claude Code refuses --permission-mode bypassPermissions (and
# --dangerously-skip-permissions) when running as root. We therefore run the
# whole toolchain as the built-in `node` user (uid 1000, shipped in the
# node:20-slim base image).
RUN mkdir -p /app && chown -R node:node /app
WORKDIR /app
USER node

# Install Claude CLI into the node user's home. Installer writes the binary
# to ~/.local/bin.
RUN curl -fsSL https://claude.ai/install.sh | bash

# npm global prefix under the user's home so `npm link` works without sudo.
ENV NPM_CONFIG_PREFIX=/home/node/.npm-global
ENV PATH="/home/node/.local/bin:/home/node/.npm-global/bin:${PATH}"
RUN mkdir -p /home/node/.npm-global

# Install node deps first so source edits don't bust the deps cache.
COPY --chown=node:node package.json package-lock.json ./
RUN npm ci

# Copy the rest of the project and make `manifest` callable on PATH.
COPY --chown=node:node . .
RUN npm link

# Keep container alive for `docker compose exec`. The tool is interactive —
# you get a shell, not a one-shot entrypoint.
CMD ["tail", "-f", "/dev/null"]
