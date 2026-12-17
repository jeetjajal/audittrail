# ============================================================================
# Stage 1: Build Backend TypeScript
# ============================================================================
FROM node:20-slim AS builder
WORKDIR /app

RUN apt-get update && apt-get install -y --no-install-recommends python3 make g++ \
  && rm -rf /var/lib/apt/lists/*

COPY package.json package-lock.json ./
RUN npm ci --ignore-scripts

COPY tsconfig.json ./
COPY src ./src
RUN npm run typecheck && npm run build

RUN npm prune --omit=dev \
  && rm -rf node_modules/argon2/prebuilds \
  && npm rebuild argon2 --build-from-source \
  && node -e "const a = require('argon2'); if (typeof a.hash !== 'function') process.exit(1);" \
  && npm cache clean --force

# ============================================================================
# Stage 2: Production Runtime (Non-Root, Minimal, Production-Only Deps)
# ============================================================================
FROM node:20-slim AS runtime
WORKDIR /app

ENV NODE_ENV=production

COPY --from=builder /app/package.json /app/package-lock.json ./
COPY --from=builder /app/node_modules ./node_modules
COPY --from=builder /app/dist ./dist
COPY sql ./sql

RUN chown -R node:node /app
USER node

EXPOSE 3000

HEALTHCHECK --interval=30s --timeout=5s --start-period=15s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:' + (process.env.PORT || 3000) + '/health').then(r => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"

CMD ["node", "dist/server.js"]
