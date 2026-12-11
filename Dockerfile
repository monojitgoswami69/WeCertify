FROM node:24-bookworm-slim AS build

WORKDIR /app

COPY worker/package.json worker/package-lock.json worker/
RUN npm ci --include=dev --prefix worker

COPY src ./src
COPY worker/tsconfig.json worker/
COPY worker/src ./worker/src
RUN npm run build --prefix worker

FROM node:24-bookworm-slim

RUN apt-get update \
  && apt-get install -y --no-install-recommends fontconfig fonts-liberation ca-certificates \
  && rm -rf /var/lib/apt/lists/*

WORKDIR /app

COPY worker/package.json worker/package-lock.json worker/
RUN npm ci --omit=dev --prefix worker && npm cache clean --force

COPY --from=build /app/worker/dist ./worker/dist

WORKDIR /app/worker
ENV NODE_ENV=production
USER node

# The private listener stays off until WORKER_PORT is set. 8081 matches worker/.env.example.
EXPOSE 8081
CMD ["node", "dist/worker/src/index.js"]
