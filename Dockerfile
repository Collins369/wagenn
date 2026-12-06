# syntax=docker/dockerfile:1
# Wagenn production image (Railway). Never copies `.env` into the image.
FROM oven/bun:1-alpine

WORKDIR /app

ENV NODE_ENV=production
ENV PORT=3000

# Install production dependencies from the committed lockfile only.
COPY package.json bun.lock ./
RUN bun install --frozen-lockfile --production

# Application source and build-time configs (no secrets, no tests).
COPY tsconfig.json drizzle.config.ts ./
COPY src ./src
# Committed Drizzle migrations + operational scripts. Migrations are applied at
# container start (runtime), never at `docker build` (DB strategy is `db:migrate`).
COPY drizzle ./drizzle
COPY scripts ./scripts

EXPOSE 3000

USER bun

# Healthcheck is driven by `railway.json` (`/health`). Migrations run at runtime
# in start-prod.ts before the server boots.
CMD ["bun", "run", "scripts/start-prod.ts"]
