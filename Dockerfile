FROM oven/bun:1.3.8 AS bun

FROM node:22-bookworm-slim AS build
COPY --from=bun /usr/local/bin/bun /usr/local/bin/bun
RUN apt-get update \
  && apt-get install -y --no-install-recommends build-essential python3 \
  && rm -rf /var/lib/apt/lists/*
WORKDIR /app
COPY package.json bun.lock ./
RUN bun install --frozen-lockfile
COPY src ./src
RUN bun run build

FROM node:22-bookworm-slim AS runtime
ENV NODE_ENV=production \
  FEEDGEN_PORT=3000 \
  FEEDGEN_LISTENHOST=0.0.0.0 \
  FEEDGEN_SQLITE_LOCATION=/data/acrostics.db
WORKDIR /app
RUN mkdir -p /data
COPY --from=build /app/package.json ./package.json
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
EXPOSE 3000
CMD ["node", "dist/index.js"]
