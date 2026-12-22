# The service image for a self-hosted install.
#
# Build and runtime both install from the LOCKFILE, so a build is reproducible.
# The context is this folder (package.json, package-lock.json, tsconfig.json,
# src/, eval/); docker-compose.yml at the root of the repository builds it.
#
# Two commands besides the server ship in dist/ and are what a first start uses:
#   node dist/first-run.js   writes the generated secrets into the secrets volume
#   node dist/first-key.js   mints the first user key over HTTP, once
FROM node:22-bookworm-slim AS build

WORKDIR /app
COPY package.json package-lock.json tsconfig.json ./
COPY src ./src
RUN npm ci
RUN npm run build

FROM node:22-bookworm-slim AS runtime

ENV NODE_ENV=production
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev
COPY --from=build /app/dist ./dist
# The nightly recall test reads eval/cases.json from join(__dirname, "..", "eval").
COPY eval/cases.json ./eval/cases.json

# The generated secrets live in a volume mounted here, never in the image.
# Created owned by node (uid 1000), the user the api and secrets containers run
# as, so the owner-only files inside are readable and rewritable by them and by
# nobody else. Docker copies this ownership into the named volume on first use.
RUN mkdir -p /data && chown node:node /data && chmod 700 /data
VOLUME ["/data"]

EXPOSE 8080
CMD ["node", "dist/index.js"]
