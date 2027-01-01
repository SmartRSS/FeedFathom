# 0015 — Platform runtime: design decisions recorded from the code

- **Status:** accepted
- **Date:** 2026-11-20

## Context

These decisions were written as comments next to the code they govern. When the
codebase stopped carrying comments (ADR 0023), each one moved here. Every entry
names the file and symbol it governs; read it before changing that code.

## Redis connections

### Bun's Redis client retries forever and reconnects from onclose

**Where:** `src/platform/runtime.ts`, the `RedisClient` options and its `onclose` handler

Once `maxRetries` runs out, Bun closes the client for good and every later command fails with "Connection has failed", even after Redis returns. With Bun's backoff capped at about 2 s, 100 retries outlast only a three-minute outage, after which login and every outbound fetch fail until a restart that the healthchecks never trigger. `maxRetries` is therefore the largest u32 Bun accepts, which retries forever. A connect attempt that times out closes the client regardless, and a partition drops packets so reconnects end that way, so `onclose` reconnects after one second; that reconnect is what lets the per-attempt `connectionTimeout` stay short.

### Redis timeouts are configuration with fixed defaults

**Where:** `src/platform/config.ts`, `REDIS_CONNECT_TIMEOUT_MS` and `REDIS_QUIT_TIMEOUT_MS`; `src/platform/runtime.ts`, `connectionTimeout` and `close()`

The connect timeout (10 s) and the QUIT bound (5 s) are read from configuration so that `runtime-integration.test.ts` can run the real runtime with 500 ms values and prove both timeout paths in about two seconds instead of sixteen. Deployments leave them unset; `compose.yml` does not pass them through.

### SUBSCRIBE runs on its own connection that never gives up on a command

**Where:** `src/platform/runtime.ts`, `createSubscriber()`

SUBSCRIBE takes over the connection it runs on, so subscribers get a connection of their own. It has no retry budget (`maxRetriesPerRequest: null`), so a SUBSCRIBE sent while Redis is down still lands once Redis is back.

### BullMQ gets a configured ioredis connection

**Where:** `src/platform/runtime.ts`, `bullmqRedis`

BullMQ requires `maxRetriesPerRequest: null` on its connection, so it is given a configured ioredis instance rather than the URL alone.

### The server listens for worker replies on its own connection, opened on first use

**Where:** `src/platform/runtime.ts`, `workerRequests`, `openWorkerRequestEvents()`, `closeWorkerRequestEvents()`

`QueueEvents` blocks on its connection, so it gets one from `createSubscriber`. Both processes import the runtime, and only the server waits for replies, so the listener and its connection open on the first request rather than at import; the worker never opens them. BullMQ does not close a connection it was handed, so shutdown closes the listener and then disconnects its connection. An unhandled `error` event on an `EventEmitter` throws, so the listener logs it instead.

### QUIT is bounded at shutdown

**Where:** `src/platform/runtime.ts`, `close()`, bounded by `REDIS_QUIT_TIMEOUT_MS`

QUIT waits for Redis to answer. When an outage drops packets that answer never comes, and the open socket would hold shutdown until the orchestrator killed the process. After five seconds the connection is dropped instead; anything still queued on it could not have reached Redis anyway.

### Window counters are fixed windows set atomically in one Lua script

**Where:** `src/platform/redis-window-counter.ts`, `windowCountLua`, `countInWindow()`

Extends ADR 0004. The TTL is set when a counter first appears and the whole count expires together, which costs one key per window instead of one per hit. INCR and EXPIRE run in one script so no interruption can leave a counter without an expiry, and a key found with TTL -1 gets a fresh window. `windowCountLua` is exported as a Lua function so a caller's own script that gates one counter on another uses the same counting rule rather than a copy.

## Configuration

### A blank environment variable is unset

**Where:** `src/platform/config.ts`, `integerString()`, `optionalString()`, `configSchema`

`compose.yml` passes every variable through as `${X:-}`, so an unset variable arrives as an empty string and the defaults in `configSchema` are the only ones. A blank value decodes as unset, and optional strings are trimmed, so a blank one decodes to `undefined`. Treating "" as a value would override every default in a stock deployment.

### Durations are in seconds, and pruning settings are days on one activity clock

**Where:** `src/platform/config.ts`, `configSchema`

`LOCK_DURATION`, `CLEANUP_INTERVAL` and `GATHER_JOBS_INTERVAL` are seconds. `USER_DORMANT_AFTER_DAYS` is the days since a user's last request before they count as dormant for article pruning. `ARTICLE_STALE_AFTER_DAYS` is the days since an article was last seen in its feed before dormancy alone can prune it, so something published yesterday survives a dormant subscriber. `USER_EXPIRY_DAYS` deletes the account outright and is measured on the same last-activity timestamp, so dormancy is an earlier point on that clock, not a separate stateful event. 0 disables each of the three.

### FEEDFATHOM_BUILD is baked into the image

**Where:** `src/platform/config.ts`, `FEEDFATHOM_BUILD`; `Dockerfile`, `ARG FEEDFATHOM_BUILD`

The Dockerfile sets the commit an image was built from at build time, rather than the deployment supplying it, so it survives a moving tag such as `latest`. It is optional because a local build has no commit to claim.

### publicOrigin allows http only for loopback

**Where:** `src/platform/config.ts`, `AppConfig.publicOrigin`, `publicOrigin()`

`publicOrigin` is where mail links point. It is http only for loopback hosts, whose dev server has no certificate; every other host gets https.

### The newsletter address host drops the port and falls back to the app host

**Where:** `src/platform/config.ts`, `newsletterMailDomain()`

The address host is wherever inbound mail is routed, a separate deployment decision from where the app is served, so `MAIL_DOMAIN` wins and `FEED_FATHOM_DOMAIN` is only the single-domain fallback; it is undefined unless mail ingest is enabled. Either value may carry the public port for link building (localhost:3456 in dev), and an email address host never has one, so the port is stripped.

## Container images

### Build stages run on glibc

**Where:** `Dockerfile`, `installer`, `builder-spa`, `builder-base`

The SPA's compiler, `@solidjs/compiler`, ships no musl binary, and its WASI fallback does not load under Bun, so the build stages use the slim Debian image rather than Alpine. Only the build output reaches the release images.

### The server and worker run as AOT programs on the stock Bun image

**Where:** `bin/build-bundle.ts`, `program()`; `Dockerfile`, `release`, `feedfathom-server`, `feedfathom-worker`; `tsconfig.aot.json`

Bun 1.5 compiles both to machine code. Measured in December 2026 on x64 with one CPU against the same code on the JIT: the worker idles at 15 MiB instead of 50 and uses 43% less CPU on its first 240 feeds and 14% less once warm; the server holds 32 MiB after load instead of 96. The server's warm feed tree costs 16% more CPU and static assets 9% more, which its traffic does not notice. The migrator runs once and exits, so it stays a JavaScript bundle.

`runtime: false` writes only the program, and `bun --aot-program-file` runs it with the image's own Bun, which must be the exact version that compiled it. A standalone executable makes the server's small routes faster still, but leaves no `bun` in the image: the healthcheck in `compose.yml` runs `/usr/local/bin/bun`, so a compose file and an image from either side of that change would not work together, and a rollback pairs exactly those.

`tsconfig.aot.json` turns type checks off because the ArkType plugin rewrites validators into code that has lost its types; `bun run lint` checks the real sources. The SPA is read from disk, not embedded.

### Elysia's routes compile at build time

**Where:** `bin/build-bundle.ts`, `server`; `bin/server-routes.ts`; `src/server.ts`, `elysia/compiled`

Elysia otherwise generates each route's handler from a string at run time, which an AOT program can only interpret. Its build plugin writes those handlers into the bundle instead. Measured in December 2026 on x64 with one CPU, against 2.0.0-rc.1 without the plugin: 30% less CPU for a single article, 24% for the session check, 6% for an article list and 7% for the feed tree, with memory and startup unchanged and the same answers to 1,051 recorded requests. Part of the gain on small routes comes from 2.0.0-rc.10 itself.

The plugin imports a module to read the routes from it. `src/server.ts` would wait for PostgreSQL and Redis there, so `bin/server-routes.ts` builds the same app with no services; a route whose shape depended on a service or on any setting but `production` would break that. `elysia/compiled` is an empty module until the plugin replaces it, and it has to load before the app is created. `strip: true` fails the build when a route still needs the run-time generator, and leaves that generator out of the program.

A recorded layout order (`aotOrder`) and minifying changed nothing measurable. A standalone executable (`bun compile`) saved another 8% on the article list and 10% on the feed tree, and `--trim` added nothing to that: it removes 0.5 MB of 102, because msgpackr, ioredis and others load code at run time. Each release would then download about four times as much per image, so the images keep sharing one Bun.

### Release images run Bun with --no-addons

**Where:** `Dockerfile`, `release`, `BUN_OPTIONS`

No server, worker or migrator program loads a native addon (bullmq's msgpackr falls back to its JavaScript codec), so denying `process.dlopen` and `bun:ffi`'s `cc()` costs nothing and takes a code-execution primitive away from any injected JavaScript. The flag sits in `BUN_OPTIONS` because `--aot-program-file` must be Bun's first argument. The `dev` stage keeps addons, because Vite pulls in lightningcss, which is a real addon.

## Compose and Swarm

### compose.yml is written for Docker's legacy Swarm loader

**Where:** `compose.yml`, `x-database-env.DATABASE_URL`, every `depends_on`; the `name` in `deploy/compose.dev.yml` and `deploy/compose.smoke.yml`

`docker stack deploy` reads `compose.yml` with Docker's legacy Compose loader, which allows no top-level `name` (each Compose overlay names its project instead), no nested `${}` default and only short-form `depends_on`; `docs/running.md` lists the three. A nested default is not rejected but silently mangled into a malformed value, so `DATABASE_URL`'s default is flat and does not follow `POSTGRES_USER`, `POSTGRES_PASSWORD` or `POSTGRES_DB`. Short form orders starts, not readiness, so the migrator retries its first connection and the server and worker wait for the migrations journal (ADR 0014). The migrator is deliberately not a dependency of the server or worker: short form could not wait for it to finish, and `up --wait` would report its clean exit(0) as a failure.

### Redis is pinned to its major version

**Where:** `compose.yml`, `redis.image`; `.github/workflows/quality.yml`, `unit.services.redis`

An untagged `redis` followed `latest`, so a new major release would have reached production on an unrelated deploy, and CI tested a different line than production ran. The tag is `redis:8`, the major production was already on, and CI's service uses the same major. A newer major is a deliberate bump: Redis cannot load data a newer release wrote, so it never goes back down.

### The application containers run with a read-only root filesystem

**Where:** `compose.yml`, `read_only` of `migrator`, `server` and `worker`

The images hold only bundles and SQL, and nothing writes outside `/tmp`, which the server and worker mount as tmpfs. A read-only root keeps an injected script from changing the code that runs after it.

### The PostgreSQL healthcheck runs a real query

**Where:** `compose.yml`, `postgres.healthcheck`

`pg_isready` reports success during the first-run bootstrap, while the server still listens only on its private socket. Following it with `SELECT 1` is what makes `--wait` mean ready for the migrator.

### The application healthcheck's start_period is a migration budget

**Where:** `compose.yml`, `x-app-healthcheck.start_period`

Neither application service reports healthy until the schema it was compiled against is applied (ADR 0020), so `start_period` covers a cold start plus an ordinary migration. It binds only a plain `docker compose up -d`, where the migrator and the application start together; the Swarm deploy migrates to completion first, so its tasks find the schema in place and go healthy in seconds. A migration too slow for the budget is a manual rollout: run the migrator to completion, then start or update the application services.

### The worker gets two minutes to stop

**Where:** `compose.yml`, `worker.stop_grace_period`

SIGTERM starts BullMQ's graceful close, which waits out the active job, and a start-first rollout stops a worker only after its replacement is healthy. Two minutes usually lets the job finish; if it does not, SIGKILL leaves the job stalled and BullMQ hands it to another worker, so it is not lost.

### Volumes and the network are declared without a driver

**Where:** `compose.yml`, `volumes`, `networks`; `deploy/stack.yml`

`deploy/stack.yml` marks the volumes external and switches the network to overlay, which a driver named in the base file would conflict with.

### The Swarm rollout monitor covers failures after a task reports healthy

**Where:** `deploy/stack.yml`, `update_config.monitor` of `server` and `worker`

Swarm does not count a task with a healthcheck as running until it reports healthy, the updater waits for that with no time limit, and a task that fails first counts as an update failure whatever `monitor` is (moby `daemon/cluster/executor/container/controller.go`, swarmkit `manager/orchestrator/update/updater.go`). So `monitor` does not have to cover the healthcheck's `start_period`: it bounds how long after going healthy a crash still triggers the rollback. Swarm waits it once after the last batch before it marks the update `completed`, and `deploy/deploy.sh` waits for that state rather than adding a wait of its own, so a deploy pays it once, and it is ten seconds.

### A rollout batch waits only for its tasks' health

**Where:** `compose.yml`, `x-app-healthcheck.start_interval`, `redis.healthcheck.start_interval`; `deploy/stack.yml`, `update_config.delay` and `parallelism` of `server` and `worker`

Every deploy rolls the server two tasks at a time and the worker five at a time, so the wait per batch is multiplied. The server reserves no resources, so its larger batch needs no headroom on the node. During `start_period` the healthcheck probes every second rather than every five, so a task reports healthy about as soon as it is, and `delay` is one second because health already gates each batch. Before this the timers, not the services, set the length of the rollout. Redis probes every second during its start period for the same reason: `up --wait` in the image smoke otherwise waited for its first probe at five seconds, after the app was already healthy.

### The deploy script waits on every service at once

**Where:** `deploy/deploy.sh`, `wait_for_rollout`, `rollout_state`, `service_converged`

`docker stack deploy --detach=false` waits on the stack's services one after another, in random order (docker CLI `waitOnServices`). Each wait starts its own `monitor` clock when it first sees the service converged, so a service that converged while the CLI waited on another one is watched for the full window again, and each service the deploy left alone costs the default five seconds. The same rollout took 26 to 42 seconds depending on the order. The script now deploys with `--detach=true` and polls every service in one loop. A service is done when as many tasks as it has replicas run its spec's image, and any update that started after the deploy began (by the manager's clock, which the script reads on the manager) reports `completed`. Swarm reports `completed` only after its own monitor window, so the failure window is unchanged. An update that this deploy started and that reaches `paused` or a `rollback_` state fails the deploy at once; an update state left by an earlier deploy is ignored. In a single-node rehearsal with one updated and one untouched service, the poll took 12 to 13 seconds where the CLI took 14 to 18. Once the CLI also returned while Swarm still reported `updating`, and the next deploy failed with "update out of sequence"; the poll does not return before `completed`.

### Worker reservations leave room for a start-first batch

**Where:** `deploy/stack.yml`, `worker.deploy.resources.reservations`, `update_config.parallelism`

A start-first rollout runs each new task beside the one it replaces, so the node needs `parallelism` extra reservations of CPU beyond `WORKER_REPLICAS * WORKER_CPU_RESERVATION`. Without that headroom the new tasks cannot schedule until old ones stop, and old ones do not stop until the new ones are healthy, which deadlocks the rollout. Keep headroom when raising `WORKER_REPLICAS` or `parallelism` on a small node.

## Deploy script

### The deploy key may only run one checked program

**Where:** `deploy/feedfathom-deploy`; `.github/workflows/deploy-production.yml`, `Deploy Swarm stack`

The key in `SSH_PRIVATE_KEY` used to open a shell for a user with docker and passwordless sudo, so a leaked secret or a compromised action was root on a machine that runs more than FeedFathom. On the manager, `authorized_keys` now forces the key to `/usr/local/bin/feedfathom-deploy`, which answers only `live-image` and `deploy`.

A forced command alone would not help, because a stack file can mount `/`. The program therefore refuses any service key, image, volume, port or network outside its allow-lists, before and after docker renders the files, deploys exactly the rendered file it checked, and parses `deployment.env` instead of sourcing what CI sent. It never runs a script from CI: `deploy.sh` and the program itself are installed on the manager, owned by root, and a deploy whose copies differ stops with a message. Whoever holds the key can still deploy any published FeedFathom image and read FeedFathom's own data.

### The deploy reuses one SSH connection

**Where:** `.github/workflows/deploy-production.yml`, `Configure trusted SSH hosts`

The ancestry check and the deploy each open SSH to the same manager, and each handshake cost about two seconds on the deploy's critical path. The runner's `~/.ssh/config` sets `ControlMaster`, so they share the first connection.

### The deploy requires FEEDFATHOM_PORT

**Where:** `deploy/deploy.sh`, the check of `FEEDFATHOM_PORT`

`compose.yml` publishes the server on `FEEDFATHOM_PORT` and falls back to `3456` when it is empty. Production listens on its own port behind its proxy, so a missing variable would move it without a word; the script stops before it changes anything instead.

### Removing the migration job fails the deploy unless the job is gone

**Where:** `deploy/deploy.sh`, `remove_migration()`

The completed job service has been seen already gone when the cleanup runs, so a failed `docker service rm` is accepted when `docker service ls` no longer lists the service. Any other failure, such as an unreachable daemon, fails the deploy: a migration service left behind is the deployment lock, and the next deploy's `docker service create` would fail on its name, one deploy later and with no sign of the cause.

### The manager pulls only the migrator image

**Where:** `deploy/deploy.sh`, `docker pull "$MIGRATOR_IMAGE"`

The migrator is pulled only to pin its job service to an immutable digest. The nodes that run the server and worker pull those images themselves, with the credentials `--with-registry-auth` hands them, so pulling them on the manager too put hundreds of MB on the deploy's critical path.

### stack deploy runs with --quiet

**Where:** `deploy/deploy.sh`, `docker stack deploy --quiet --detach=false`

The per-task progress display redraws one line in place on a terminal, but under CI's non-TTY output it prints a fresh line many times a second and buries the rest of the log. `--quiet` does not change the waiting, which is `--detach=false`, and a failure still reports through the ERR trap's `diagnose()` dump and the image and public-root checks that follow.

### The public-root check asks for HTML

**Where:** `deploy/deploy.sh`, the `curl` of `http://${FEED_FATHOM_DOMAIN}/`

The server returns the SPA shell only to a request whose `Accept` header contains `text/html` (`wantsSpaShellFallback()` in `src/server-app.ts`), so curl's default `*/*` gets a 404 from a healthy production. The check sends the header a browser navigation sends.
