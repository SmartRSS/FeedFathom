# FeedFathom — context

FeedFathom is a self-hosted RSS and newsletter reader. A **server** serves the
SPA and the JSON API, a **worker** fetches and parses feeds on a schedule and
does every fetch, parse and sanitize a request needs, a **migrator** brings the
schema up to date and exits, and optional browser extensions add feed discovery
and reader views. PostgreSQL stores accounts, subscriptions and articles. Redis
holds the job queues and the HTTP cache, carries the server's requests to the
worker and the replies back (ADR 0012), and carries the worker's new-article
signals to the server (ADR 0007).

## Where a new file goes

> Put a file in the feature that owns the behaviour it implements. If more than
> one feature owns it, it belongs in `platform` (infrastructure) or `shared`
> (contracts, types, dependency-free helpers) — not in a third feature.

## Layers

Four layers. Each may depend only **downward**.

| Layer | Holds | May import |
| --- | --- | --- |
| `src/shared/` | Contracts, validation policy, shared types, dependency-free helpers, the feed scanners | nothing inside `src/` |
| `src/platform/` | Config, DB connection and table definitions, HTTP client and transport, Redis, queue, worker requests | `shared` |
| `src/features/*` | One feature's routes, data services and domain logic, together | `platform`, `shared`, declared sibling features |
| `src/spa/`, `src/extension/` | Client applications with their own build targets | `shared` |

Entrypoints (`src/server.ts`, `src/worker.ts`, `src/migrator.ts`),
`src/server-app.ts` and `src/worker-app.ts` sit at the `src/` root and may
import any layer.

`src/platform/runtime.ts` constructs the shared connections, queue and HTTP
client once per process. Each feature's `services.ts` constructs its service
instances from those resources. Only the entrypoints, and a dependent
feature's `services.ts` constructing its own, import those instances:
`server.ts` passes them to `createServerApp` and `worker.ts` to `MainWorker`,
and each route group and handler takes the services it declares as an
argument. Routes and jobs import the service modules for their types alone, so
a unit test passes `strictFake` doubles (`src/shared/__tests__/strict-fake.ts`)
instead of mocking modules. Constructors marked `@__PURE__` only store
their arguments; the marker lets the bundler remove unused service instances.

`tools/oxlint-plugin.js` enforces this with the `feedfathom/layer-boundaries`
rule, which carries the DAG in its `.oxlintrc.json` options. Relative
specifiers are resolved and judged by the same rule, so `../../` is not an
escape hatch.

Co-located `*.test.ts` files are exempt: a test arranges state rather than
wiring the product, and ships in no bundle. Anything two programs both need
is `shared` by that same definition: the scanner rules, the reader-bridge
protocol in `reader-bridge.ts`, the SPA routes the server and the extension
link to in `contracts/spa-routes.ts`, and the URL rules in `util/safe-url.ts`
(an http(s) URL without credentials, a secure instance origin). Messages and
storage that only the extension's own scripts exchange stay in
`src/extension/` (`messages.ts`, `settings.ts`).

## Features

`auth`, `feeds`, `reader`, `admin`, `mail-ingest`, `jobs`.

Cross-feature dependencies are real and are written down rather than wished
away. The declared DAG:

```
auth        → (none)
feeds       → auth
reader      → feeds, auth
admin       → feeds, auth
mail-ingest → feeds
jobs        → feeds
```

Each feature mounts its own routes as one group (`auth/routes.ts`,
`feeds/routes.ts`, `reader/routes.ts`, `admin/routes.ts`,
`mail-ingest/routes/mail.ts`), and `server-app.ts` composes the groups. A
route belongs to the feature that owns its behaviour, whatever its URL:
`/api/options/opml` is feeds', `/api/options/password` and
`/api/options/sessions` are auth's. Each handler answers through
`json(contract, value)` from `platform/http/json.ts`, typed against the
schema in `#shared/contracts` that clients decode with.

Any edge not on that list is a lint error. The list must also stay acyclic,
which is checked in review rather than by the rule. That's the point of
keeping the edges in a config file: adding one is a deliberate act that shows
up in the diff, instead of arriving as a quiet new import.

- **`auth`** — sessions, registration, activation, password change and reset,
  the throttle over the four endpoints that check a password or send mail,
  the users data service, and the mail sender that carries activation and reset mail. The session plugin lives here rather than
  in `platform`: session verification is domain logic about users, not
  infrastructure, and the admin variant of it is the same derive with one more
  test rather than a second plugin.
- **`feeds`** — getting content and the store it lands in: feed parsing
  (RSS/Atom, JSON Feed, microformats), OPML import and export, discovery and
  preview, subscription, WebSub, favicons, article extraction and link
  rewriting, retention, and the sources, articles, user-sources and folders
  data services. It also owns what its jobs carry and how they run: the
  ParseSource and WebSub discovery payloads, job ids and the pending-refresh
  marker live in `source-enqueue.ts`, the favicon job's in
  `favicon-refresher.ts`, each cadence beside the query it bounds. Only the
  worker calls `source-enqueue.ts`: a route asks for a refresh, a WebSub push
  or a discovery with a worker job whose two sides live in `source-jobs.ts`.
  Find, preview, the subscribe-time preview lookup and import, OPML parsing
  and the reader's re-sanitize run in the worker as requests whose two sides
  live in `feed-requests.ts`: the routes keep the budget, the database reads
  and writes, and the response. The server never reads the preview cache or
  the HTTP cache, and stores a subscription's snapshot as an opaque string. Retention deletes expired users and
  sessions, which are `auth`'s tables, first: every other rule reads the set
  of current subscribers, which the cascade from an expired user shrinks.
- **`reader`** — the reading surface over that store: the articles, article,
  folders, tree and source routes, and the `/api/events` stream that tells an
  open dashboard to reload the tree.
- **`admin`** — the `/api/admin` routes. The group carries
  `createAdminPlugin`, so the authorisation check is a property of the group
  instead of something each handler has to restate.
- **`mail-ingest`** — inbound newsletter mail: the `/api/mail` webhook, the
  email handler, which runs in the worker as the request in
  `mail-requests.ts`, and the Cloudflare email worker.
- **`jobs`** — the worker main loop: validates each job and hands it to the
  `feeds` service that runs it, and turns what is thrown into BullMQ's
  acknowledge-or-delay. It also runs the request worker, which answers the
  server's requests by name from the handler lists `src/worker.ts` merges,
  and runs the server's worker jobs from handler lists merged the same way, so
  it needs no edge to the features that own them.

## Imports

Cross-directory imports use package.json subpath imports — `#shared/*`,
`#platform/*`, `#features/*` — not relative paths and not `tsconfig` `paths`.
Bun, TypeScript's bundler resolution, Vite and knip all resolve them natively,
whereas `paths` would need mirroring in each. Within a directory, relative
imports are fine.

`import/extensions: ["error", "always"]` applies to subpath imports too:
specifiers keep their `.ts` suffix.

## Errors

An error type with a canonical HTTP representation is mapped once, in the
composition root's error hook, next to the types already mapped there —
`NotFound`, `ValidationError`, `ParseError`, `DecodeError`, `HttpDeferredError`,
`HttpDeadlineError` and `MailRejectedError`.

A route handler catches an error only when it can do something a central
mapping could not. `find` is the example: its worker handler knows the URL it
just failed to fetch came from the user, so it answers that failure as invalid
and the route turns it into a client error rather than a server one. It
re-raises anything else.

## Outbound HTTP

Every request the application makes to a feed, a hub or a favicon goes through
`HttpClient` (`get` for feeds and favicons, `post` for a WebSub hub
subscribe). One path, so one place governs politeness: the per-host interval
and block in `http-rate-limiter.ts`, the cache in `http-cache-policy.ts`, and
the private-network guard in the native transport. A second outbound path that
reaches for the global `fetch` gets none of that, which is how the hub
subscribe drifted out of the rate limiter.

The rate-limit keys are per hostname; ADR 0002 records why, and what evidence
would justify revisiting it. Inbound throttling is a separate scheme with a
separate problem — a per-account counter is a lockout anyone can trigger — and
ADR 0004 records how the login and password-reset counters are keyed instead.

## Extracting logic

Decision logic lives in a dependency-free module beside whatever uses it, with
a co-located test. Classes and components keep I/O, storage and rendering. A
verdict, an interval, a transition or a selection is a candidate as soon as
answering it requires a database, a Redis, a browser or a network — that
requirement is the bug, not the size of the file holding it.

The criterion is testability, not line count. A long file whose decisions are
all extracted is finished. Splitting it further buys a smaller file and
nothing else.

The cache read/write half of the HTTP client was deliberately left in place on
exactly that basis: it is pure I/O with the decisions already lifted out, so
moving it would cost a rewiring across its callers and gain no test.

Extracted SPA logic goes in a module named for what it decides, beside the
component that uses it: `routes.ts` holds the routes, `panes.ts` the pane
layout and history, `feed-tree.ts` the tree helpers, `article-selection.ts`
the list selection algebra. A single shared module would become the new large
file and would change for several unrelated reasons.

The dashboard is wiring over one controller per concern (`article-list.ts`,
`session-restore.ts`, `reader-content.ts`, `new-article-signal.ts`,
`offline-sync.ts`) and one component per pane. A controller takes its
requests, timers and storage as arguments, so `bun test` drives it with fakes;
`bun test` runs Solid's server build, where effects never run, so a
controller's decisions sit in plain methods and only its thin `createX`
wrapper uses effects.

## Tests

`test:unit` and CI use Bun's `--parallel=2`, which runs worker processes with
an isolated module registry per test file. No test uses `mock.module`: Bun's
module mocks are process-wide, so without `--parallel` they leak into every
file loaded afterwards. Route, job and startup tests pass their services in
instead, the startup test through `runWorker` in `src/worker-app.ts`, so the
suite also passes in one process. Cases within one file run sequentially.

Unit tests are co-located: `foo.test.ts` sits in a `__tests__/` subdirectory
next to `foo.ts` (i.e. `__tests__/foo.test.ts`).

A co-located test that needs a real PostgreSQL is named
`foo-integration.test.ts`. `test:unit` skips every `*-integration.test.ts`
wherever it lives and `test:integration` runs exactly those, so `bun run
test:unit` stays runnable with nothing but the repo checked out. Needing a
database is not a reason to move a test away from its module.

Those tests read `MIGRATION_TEST_DATABASE_URL` and drop the `public` schema
before every run, so the URL goes through `requireDisposableDatabaseUrl`
(`src/platform/db/__tests__/`), which refuses anything whose database name
does not carry a `test` or `disposable` marker. One copy of that check, read
from one variable: it is the only thing standing between a mistyped value and
a real database.

This holds outside `src/` too: `bin/`, `tools/` and `vendor/` each carry their
own `__tests__/`. `tests/` holds only the Playwright specs under
`tests/browser/`, which test a running app rather than a module.

A test that asserts on a module's file path, its directory, or which file an
export comes from tests structure rather than behaviour. Delete the assertion.

There is no component test harness. No test imports a `.tsx`: `bun test`
resolves `.tsx` against React's JSX runtime rather than the configured
`@solidjs/web` one, and the SPA's `.svg?raw` imports are a Vite feature the test
runner cannot resolve. Component behaviour is covered by the Playwright specs.
Anything that needs a unit test has to come out of the component first.

## Glossary

- **Source** — a feed as the system stores it, fetched once and shared by every
  subscriber. Distinct from a **user source**, one user's subscription to it.
- **Article** — an entry parsed out of a source. **User article** carries the
  per-user read state.
- **Scanner** — a strategy that inspects a fetched page and reports the feeds it
  advertises. Runs both in the worker and inside the extension content script,
  which is why the scanners live in `shared`. Each side builds the page the
  scanners read with its own extractor from one selector table: the
  extension from the live `Document` in `extension/content-script.ts`, the
  worker with Bun's `HTMLRewriter` in `features/feeds/html-scanner.ts`. The OpenRSS fallback is not a
  scanner: it sends the page address to a third party, so each caller decides
  whether to offer it.
- **Feed preview** — a parsed-but-not-subscribed feed held in Redis between the
  discovery request and the subscribe request. Only the worker reads and
  writes it; subscribe gets it back as an opaque snapshot string.
- **Worker request** — work the server hands the worker and waits for: a job
  on the `requests` queue whose return value is the reply (ADR 0012). Not a
  ParseSource job, which nobody waits for.
- **Worker job** — work the server hands the worker without waiting: a named
  job on the main queue that a feature's handler runs, such as
  `REFRESH_SOURCES` (ADR 0012).
- **Deferred response** — a 429 telling the client the work is queued and to
  retry, rather than blocking on a fetch.
- **Account header** — `X-FeedFathom-Account`, the account id a request was
  made for, in canonical decimal. The page sets it on every API request but
  the session request, from its last `/api/session` answer.
- **Account mismatch** — the 412 the server answers when the account header
  names another account than the session cookie's. The page reloads on it and
  a replaying service worker drops the queued removal (ADR 0009, ADR 0018).
- **Cache scope** — one sign-in period's API cache in the service worker,
  named `api-v8-<uuid>`. A sign-in or logout starts a new scope and deletes the
  others.
- **Queued removal** — a removal the service worker accepted offline and keeps
  in IndexedDB until it replays. It carries the account its request named, is
  replayed for that account only, and is hidden from that account's offline
  article list only.
