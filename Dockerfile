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

EXPOSE 3000

USER bun

CMD ["bun", "run", "src/index.ts"]
