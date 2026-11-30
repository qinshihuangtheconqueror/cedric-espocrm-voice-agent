# Cedric EspoCRM voice agent — production image.
# Base: the official Playwright image whose bundled Chromium matches the `playwright` npm version
# (1.65.1), so no browser download happens at build or run time.

FROM mcr.microsoft.com/playwright:v1.65.1-noble AS build
WORKDIR /app
RUN npm install -g pnpm@10.34.9
COPY package.json pnpm-lock.yaml ./
RUN pnpm install --frozen-lockfile
COPY tsconfig.json tsconfig.server.json vite.config.ts ./
COPY src ./src
COPY web ./web
RUN pnpm run build

FROM mcr.microsoft.com/playwright:v1.65.1-noble
WORKDIR /app
ENV NODE_ENV=production
RUN npm install -g pnpm@10.34.9
COPY package.json pnpm-lock.yaml ./
RUN pnpm install --frozen-lockfile --prod && pnpm store prune
COPY --from=build /app/dist ./dist

# Chromium's own sandbox needs user namespaces, which Docker's default seccomp profile blocks.
# The container is the isolation boundary here; run it with its own network policy, or drop this
# and start the container with Playwright's documented seccomp profile instead.
ENV PORT=3100 \
    HEADLESS=true \
    CHROMIUM_NO_SANDBOX=true \
    TRACES_ENABLED=true \
    TRACE_DIR=/tmp/traces

USER pwuser
EXPOSE 3100
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s \
  CMD node -e "fetch('http://127.0.0.1:3100/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
CMD ["node", "dist/server/server.js"]
