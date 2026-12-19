FROM oven/bun:1.5.0-alpine AS dev
WORKDIR /app
COPY package.json bun.lock /app/
COPY vendor/ /app/vendor/
RUN bun install --frozen-lockfile
COPY tsconfig.json /app/
USER 65532:65532
ENTRYPOINT ["/usr/local/bin/bun"]

FROM oven/bun:1.5.0-slim AS installer
WORKDIR /app
COPY package.json bun.lock /app/
COPY vendor/ /app/vendor/
RUN bun install --frozen-lockfile --production
COPY tsconfig.json tsconfig.aot.json /app/

FROM installer AS builder-spa
COPY bin/build-spa.ts /app/bin/
COPY src/shared/ /app/src/shared/
COPY src/spa/ /app/src/spa/
RUN bun run build-spa

FROM installer AS builder-base
COPY bin/build-bundle.ts bin/server-routes.ts /app/bin/
COPY drizzle/meta/_journal.json /app/drizzle/meta/_journal.json
COPY src/shared/ /app/src/shared/
COPY src/platform/ /app/src/platform/
COPY src/features/ /app/src/features/
COPY src/*.ts /app/src/

FROM builder-base AS builder-server
RUN bun run build-server-bundle

FROM builder-base AS builder-worker
RUN bun run build-worker

FROM builder-base AS builder-migrator
RUN bun run build-migrator

FROM oven/bun:1.5.0-distroless AS release
WORKDIR /app
ENV NODE_ENV=production
USER 65532:65532
ARG FEEDFATHOM_BUILD=""
ENV FEEDFATHOM_BUILD=$FEEDFATHOM_BUILD
ENV BUN_OPTIONS=--no-addons
ENTRYPOINT ["/usr/local/bin/bun", "--aot-program-file"]

FROM release AS feedfathom-server
COPY --chown=65532:65532 --from=builder-spa /app/build/ /app/
COPY --chown=65532:65532 --from=builder-server /app/build/ /app/
CMD ["server.aot"]

FROM release AS feedfathom-worker
COPY --chown=65532:65532 --from=builder-worker /app/build/ /app/
CMD ["worker.aot"]

FROM release AS feedfathom-migrator
COPY --chown=65532:65532 drizzle/ /app/drizzle/
COPY --chown=65532:65532 --from=builder-migrator /app/build/ /app/
ENTRYPOINT ["/usr/local/bin/bun"]
CMD ["migrator.js"]
