# ==============================================================================
# Stage 1: Builder — install all deps, generate Prisma client, compile NestJS
# ==============================================================================
FROM node:22-bookworm-slim AS builder

WORKDIR /app

RUN apt-get update \
  && apt-get install -y --no-install-recommends openssl ca-certificates \
  && rm -rf /var/lib/apt/lists/*

COPY package.json package-lock.json ./
COPY prisma ./prisma

RUN npm ci
RUN npx prisma generate

COPY nest-cli.json tsconfig.json tsconfig.build.json ./
COPY src ./src

RUN npm run build

# ==============================================================================
# Stage 2: Runner — minimal production runtime (glibc for sharp, argon2, Prisma)
# ==============================================================================
FROM node:22-bookworm-slim AS runner

WORKDIR /app

ENV NODE_ENV=production
ENV PORT=3000
ENV CHECKPOINT_DISABLE=1
ENV PRISMA_HIDE_UPDATE_MESSAGE=1

RUN apt-get update \
  && apt-get install -y --no-install-recommends openssl ca-certificates curl \
  && rm -rf /var/lib/apt/lists/*

COPY package.json package-lock.json ./
COPY prisma ./prisma

# Install prod dependencies + exact matching Prisma CLI for in-container `prisma db push`
RUN npm ci --omit=dev \
  && PRISMA_VERSION="$(node -p "require('./node_modules/@prisma/client/package.json').version")" \
  && npm install --no-save "prisma@${PRISMA_VERSION}" \
  && ./node_modules/.bin/prisma generate \
  && npm cache clean --force

COPY --from=builder /app/dist ./dist

RUN chown -R node:node /app

USER node

EXPOSE 3000

HEALTHCHECK --interval=30s --timeout=5s --start-period=25s --retries=3 \
  CMD curl -fsS http://127.0.0.1:3000/api/v1/health || exit 1

CMD ["node", "dist/src/main.js"]
