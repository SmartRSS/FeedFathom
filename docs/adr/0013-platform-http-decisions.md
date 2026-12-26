# 0013 — Platform HTTP: design decisions recorded from the code

- **Status:** accepted
- **Date:** 2026-11-20

## Context

These decisions were written as comments next to the code they govern. When the
codebase stopped carrying comments (ADR 0023), each one moved here. Every entry
names the file and symbol it governs; read it before changing that code.

## Rate limiting and pacing

### Both priorities share one per-host clock kept in Redis time

**Where:** `src/platform/http/http-rate-limiter.ts`, `HostIntervals`, `reserveScript`

Extends ADR 0002. Each priority has its own gap, measured since the last request of either priority to the same host, so any mix of the two stays at no more than one request per interactive gap. The reserve script reads Redis's `TIME`, not the caller's clock, so every server and worker instance agrees. The key only needs to outlive the longest gap.

### Background work defers on a busy host; interactive work waits inside its deadline

**Where:** `src/platform/http/http-rate-limiter.ts`, `Priority`, `HttpRateLimiter.reserve()`

Background work is the poller, which has other sources to poll and can come back later, so a blocked or busy host defers it at once instead of holding a worker slot. Interactive work has a person waiting and the SPA has no retry for a deferral, so a block that clears inside the request deadline is slept through. Concurrent interactive waiters on one host take the clock in turn, one interactive gap apart, and keep waiting past the first interval, so the third of three queued requests is served rather than deferred with most of its deadline left. The block is read again before every turn, because the request a waiter queued behind may be the one that brought it. A wait that cannot finish inside the deadline is deferred up front instead of being slept into a deadline error.

### The limiter's own pacing has its own error type because it always clears

**Where:** `src/platform/http/http-deferred-error.ts`, `HttpPacedError`; `src/features/feeds/favicon-refresher.ts`

A block the origin asked for raises `HttpDeferredError`. A deferral caused by this instance's per-host interval raises the subclass `HttpPacedError`, so a caller can tell the two apart. A paced deferral always clears once the callers ahead of it have had their turn, whatever the origin says, so `favicon-refresher` never counts it toward its deferral horizon. Folding it back into `HttpDeferredError` would let routine pacing give up on favicons.

### Paced background callers queue for turns

**Where:** `src/platform/http/http-rate-limiter.ts`, `reserveSlotScript`, `slotGapMs()`, `HttpRateLimiter.pacedToTurn()`

A gather queues every due feed at once, and N feeds on one host used to retry together each time the host came free: one went through and the rest deferred again, about N²/2 runs for N feeds. Each paced caller now books a turn of its own, one background interval plus two seconds of slack apart, so N feeds take about 2N runs. The slack absorbs the lateness of a delayed job. A turn is a time to try again, not a reservation: a person's request still goes first, and the caller it displaces books another turn. The favicon refresher books its slots with the same script under its own keys, because its jobs wait on several hosts at once (ADR 0008).

### The interactive waiter counter expires on its own and never goes negative

**Where:** `src/platform/http/http-rate-limiter.ts`, `registerWaiterScript`, `releaseWaiterScript`, `waiterGraceMs`

Each interactive waiter increments a per-host counter whose expiry only ever grows, to the last waiter's deadline plus a one-second grace that lets its final attempt and cleanup land, so a waiter that crashes leaves state that still disappears. Release leaves no key, never a counter at -1, when the counter has already expired, and the last waiter out deletes the key. The release runs outside the deadline, unawaited, with its error ignored: a request that ran out of time still gives its slot back, and the expiry covers a release that fails.

### An unusable Retry-After blocks the host for five minutes

**Where:** `src/platform/http/http-rate-limiter.ts`, `retryAtFrom()`

Retry-After may be delta-seconds, an HTTP date, or nonsense. A refusal that carries rate-limit headers but no Retry-After uses their reset, and one that carries both uses the later. A missing or unusable value falls back to five minutes, not to "now", so a malformed header cannot turn a 429 into a hot retry loop against a host that has just asked us to stop. A date in the past is honoured as-is, meaning "try again now".

### Origin RateLimit headers stop us at one remaining, in either name form and either reset unit

**Where:** `src/platform/http/http-rate-limiter.ts`, `rateLimitBlockUntil()`, `resetEpochThresholdSeconds`

The block starts when one unit remains, not zero, because the request that would spend the last unit is the one worth holding back. Both the RFC 9331 names and the older `X-RateLimit-*` forms are read, since the `X-` forms are still the common ones. RFC 9331 defines the reset as delta-seconds while GitHub and others send a Unix timestamp; the magnitudes do not overlap (1e9 seconds is September 2001 as an epoch and 31 years as a delta), so smaller values are deltas and larger ones epochs. Reading a delta of 60 as an epoch would give 1970 and silently drop the header. Some origins send the epoch in milliseconds, which is any value from 1e12 up.

### A host's block only grows, and never past a week

**Where:** `src/platform/http/http-rate-limiter.ts`, `blockScript`, `maximumBlockMs`

Requests already in flight can each bring back a block, so the script keeps the latest of them. The week bounds a nonsense value, which would otherwise stop every feed on that host for good: nothing is sent while a block stands, so no later answer could correct it.

### A deferral or an expired deadline is never blamed on the fetched URL

**Where:** `src/platform/http/http-deferred-error.ts`, `isNoAnswerError()`

`HttpDeferredError` and `HttpDeadlineError` both mean no answer was received, and the error hook maps them to 429 and 504. A caller that classifies fetch failures, such as discovery of a user-supplied URL, must re-raise these instead of reporting the URL as broken; otherwise a busy host or a slow moment reads as "this address doesn't serve a feed".

## Retries, redirects and deadlines

### One wall-clock deadline bounds a whole outbound request

**Where:** `src/platform/http/request-deadline.ts`, `RequestDeadline`

The fetch, every retry, every redirect hop and the sleeps between them share one budget, because a per-attempt timeout does not bound a request that keeps making progress: five retries each just under their limit, or an endless redirect chain, run far past what the caller would wait. The transport gets the deadline's abort signal, so expiry cancels an in-flight read. A `sleep()` longer than the remaining budget rejects with `HttpDeadlineError` instead of sleeping past the deadline, and `endsAt` lets a caller about to wait check whether the wait fits. `dispose()` clears the timer, which otherwise keeps the process alive after a fast request.

### Retries are interactive-only and each attempt reserves the host again

**Where:** `src/platform/http/http-client.ts`, `maxAttempts`, the retry loop

An interactive caller gets one request and two retries; background work does not retry in place. Each attempt reserves the host's slot again, so the attempts sit an interval apart instead of three requests landing inside an interval that exists to allow one. A fixed backoff would ignore the per-host pacing.

### Retry-After is honoured on any error status

**Where:** `src/platform/http/http-client.ts`, `deferIfLimited()`

Retry-After is not a 429-only header (RFC 9110 10.2.3). The client records the host's rate-limit headers and defers on a 429 or on any error response that carries Retry-After, such as a 503, destroying the response first. Treating a 503 with Retry-After as an ordinary retryable error would re-request it within a fraction of a second, the opposite of what the origin asked for.

### Redirects are followed by hand, one reserved request per hop

**Where:** `src/platform/http/redirect-policy.ts`, `RedirectPolicy`

Extends ADR 0002. Each hop is its own request to a host of its own, so it is reserved against that host's rate limiter inside the loop rather than once per call; this is also what gives a retry its interval, since every attempt re-enters the loop. A resolved chain counts as permanent only if every hop was 301 or 308, because one temporary hop means the URL could change back. Reading the hostname for the reservation is safe because the first URL is validated and every later one is built by `new URL`.

### A redirect hop waits its turn, and a loop stops at the first repeat

**Where:** `src/platform/http/redirect-policy.ts`, `RedirectPolicy.follow()`, `RedirectPolicy.reserveHop()`

A background fetch defers when its host is busy, but only before its first request. A redirect inside one host always finds that host busy, because the first hop has just taken its slot. Deferring there restarted the fetch from the first hop every ten seconds and never reached the feed: one source sent its publisher about 8,900 requests in a day. Later hops therefore wait for the interactive gap inside the request deadline, whatever the priority. If that wait does not fit, the hop raises a plain `HttpDeferredError`, not `HttpPacedError`, so `parseSource` applies its five-minute floor. `HttpPacedError` means that nothing was sent. A redirect to a URL already visited in the same fetch fails at once, because we send no cookies and the same request would get the same answer.

### post() is paced like get() but never cached or redirect-following

**Where:** `src/platform/http/http-client.ts`, `HttpClient.post()`

The WebSub hub POST reserves the host's interval, honours its block and records a Retry-After it sends back, because a handful of shared hubs carry a large share of all feeds and an import would otherwise fire them back to back. A POST body is not cacheable, and a 3xx target is fully hub-controlled, so a redirecting hub is reported to the caller as its status. The hub URL comes from the feed, so the POST is held to the same private-network guard as `get()`, whatever `requestHubSubscription` checks first. It runs at interactive priority although both callers are the worker, because a subscribe is a one-shot side effect with no retry queue behind it.

### A hostname's next address is tried only when the last one never connected

**Where:** `src/platform/http/http-native-transport.ts`, `createNativeHttpTransport()`, `HttpUnreachableError`, `connectTimeoutMs`

A host that publishes an unreachable IPv6 address, or one dead address among several, used to fail every poll although another address worked. The addresses are tried in resolver order. Only a failed or timed-out connect moves on, because then no byte of the request was sent, so the host still sees one request and a hub POST cannot run twice. An address gets five seconds to connect while others remain; the last one has the rest of the deadline. A reused socket is already connected and emits no `connect`, so the limit is set only on a socket that is still connecting. Every address of the answer is checked against the private-network guard before the first is dialled.

### Every request asks for a compressed body

**Where:** `src/platform/http/http-native-transport.ts`, `createNativeHttpTransport()`

`node:http` sends no Accept-Encoding of its own, so without the header an origin sends every feed uncompressed. `deflate` is decoded when an origin sends it but not asked for, because servers disagree on whether it means zlib or raw deflate.

## HTTP cache

### The cache stores only 200 responses

**Where:** `src/platform/http/http-cache-policy.ts`, `cachedResponseSchema`, `cacheable()`; `src/platform/http/http-client.ts`, the 304 branch of the fetch path

Every caller reads only a 200. A stored 304 has no body to serve and would be refreshed by every later 304, sticking the feed (#1078); a legacy entry with any other status fails the schema read and is deleted. Some CDNs answer an unconditional request with a 304: with nothing cached that is an origin failure (`HttpPolicyError`), not an empty success, and nothing is stored, so the next request goes out unconditional.

The body is read only when it is needed, so Redis can evict it after the metadata was read. A 304 whose stored body is gone drops the entry and fetches once more without validators, instead of failing the feed for the cache's loss.

### A response body may fail before anyone reads it

**Where:** `src/platform/http/http-native-transport.ts`, `toNativeResponse()`

Some origins send `Content-Encoding: gzip` on a 304, and the decoder then fails on the empty body. While the caller waits on Redis nothing listens for that error, and an unhandled stream error ends the process: it restarted production workers about 50 times an hour. Every stream therefore has a listener that ignores the error. A reader that comes later still gets it, because a failed stream rejects its iterator.

### An error response leaves the stored response alone

**Where:** `src/platform/http/http-client.ts`, `statusesReplacingStored`

A 502 or a 403 says nothing about the stored feed, so its validators stay and the next poll is still conditional. Only a 200 that may not be stored, a 404 and a 410 delete the entry.

### A private or cookie-setting response is stored, without the cookie

**Where:** `src/platform/http/http-cache-policy.ts`, `storageAllowed()`, `cacheable()`, `refresh()`

Only `no-store` and `Vary: *` keep a response out of the cache. RFC 9111 bars a shared cache from storing `private` because it could hand one requester's data to another, but every request here is anonymous: it carries no cookie, no credentials and nothing about the user, so the origin has one requester, this instance. Feeds behind Cloudflare set a bot-management cookie on every response, and GitHub's say `private`; refusing both meant a full body on every poll of feeds that send an `ETag`. The cookie itself is dropped before the entry is written and is never sent back. If a request ever carries a user's credentials, it must bypass this cache.

### Freshness rules are conservative toward origins and intermediaries

**Where:** `src/platform/http/http-cache-policy.ts`, `deltaSeconds()`, `currentAge()`, `expiresAt()`, `refresh()`

A delta-seconds value counts only as a bare non-negative integer, optionally quoted because some origins quote Age, and is capped at 2^31 as RFC 9111 1.2.2 asks; anything else is absent rather than zero, so a malformed value falls through to the next rule. Current age is the greater of the gap since Date and any reported Age, so a lying intermediary can shorten freshness but never extend it. `s-maxage` outranks `max-age` because this is a shared cache, a repeated or unparseable `max-age` expires immediately, and the carried age is subtracted. On a 304 refresh, Age is dropped unless the 304 restated it and Date is stamped to now if the 304 omitted it, so the refreshed entry does not look as old as the response it replaced.

### Nothing counts as fresh for more than a week

**Where:** `src/platform/http/http-cache-policy.ts`, `maximumFreshnessMs`, `isFresh()`

A year of `max-age` is meant for a file whose URL changes with its content. On a feed it is a mistake, and followed to the letter it froze one source in production from September 2026 to September 2027. A cache may always revalidate early (RFC 9111 4.2), and once a week that costs one conditional request. An entry stored before the cap can still claim more than a week, so `isFresh` does not believe it.

### Freshness is reported even when the response is not stored

**Where:** `src/platform/http/http-client.ts`, `HttpResponse.freshUntil`

`freshUntil` sets the source's next poll. An origin that sends `max-age=3600` with `no-store` forbids the copy, not the hour, so the poller still waits it out.

### A stale response with a validator is still cached, under its final URL

**Where:** `src/platform/http/http-cache-policy.ts`, `cacheable()`

An already-stale response is worth storing when it carries a validator, because the next fetch becomes a conditional request that can return 304. The entry records the response's own post-redirect URL, falling back to the requested one, because that is what a later request must revalidate against.

### A seeded cache entry keeps only content-type and link

**Where:** `src/platform/http/http-client.ts`, `seededCacheHeaders`, `seedCache()`

Extends ADR 0003. The hub's signature, its cache directives and its Date describe the push, not the feed document, so only the headers the parser reads are stored with the seeded body.

### Validators go only to the URL that issued them

**Where:** `src/platform/http/redirect-policy.ts`, `RedirectPolicy.follow()`; `src/platform/http/http-client.ts`, `validatorsOf()`

An ETag or a Last-Modified describes one resource. Sent to every hop, the Last-Modified of an old redirect target makes a new target answer 304, and the old target's body is served as the new one's. A 304 from any other URL than the stored one is treated as a 304 with nothing cached.

### A cache hit never reports a permanent redirect

**Where:** `src/platform/http/http-client.ts`, the cache-hit response mapping

A response served from the cache sets `redirectedPermanently: false`. A cache hit is not a fresh redirect decision, and the fetch that stored the entry already persisted any permanent redirect. A 304 is a fresh answer, so it does report one: a feed first fetched by a preview has no source row to persist the redirect on yet.

### The stored body is read only to be answered with, and written only when it changed

**Where:** `src/platform/http/http-cache-store.ts`, `HttpCacheStore.getCached()`, `getBody()`, `saveRevalidated()`; `src/platform/http/http-client.ts`, `HttpClient.getWhileCacheLocked()`

A lookup reads the metadata and the body's length. The body, up to 24 MiB, is loaded once the entry is fresh or the origin answered 304. Most lookups end sooner: every feed waiting its turn on a shared host looks its entry up each time it wakes. A 304 extends the stored body's expiry instead of writing the same bytes to Redis and its append-only file again.

### Metadata is written last and removed first

**Where:** `src/platform/http/http-cache-store.ts`, `HttpCacheStore.saveCached()`, `HttpCacheStore.saveRevalidated()`

The entry is two keys. New metadata beside an old body would revalidate the old body with the new ETag, get 304 from then on and stick the feed, as in #1078. Written in this order, a failure part-way leaves an entry with no metadata, which is dropped on the next read. Both keys outlive the freshness by a week, so an entry with a long max-age can still be revalidated.

### The feed body cap is one global ceiling sized off the largest real feed

**Where:** `src/platform/http/http-cache-store.ts`, `maximumFeedBodyBytes`

The 24 MiB cap is sized off the largest feed actually polled: Project Zero inlines full exploit write-ups (12.6 MiB, growing about 1.3 MiB per post), while the rest of a 227-source corpus fits under 1 MiB. It is one global ceiling, not a per-source budget. The worst case is `WORKER_CONCURRENCY` downloads all at the cap against the worker's memory limit, which is safe only because a single source is that large; add per-source budgets if a second heavyweight appears.

### copyBody uses the Uint8Array constructor

**Where:** `src/platform/http/http-client.ts`, `copyBody()`

The body is copied so the caller never sees Buffer's shared pool. The `Uint8Array` constructor copies in bulk; `Uint8Array.from` iterates byte by byte and held about 440 MiB to copy a 20 MiB body (#1031).

### A failed cache lock release is ignored

**Where:** `src/platform/http/http-cache-store.ts`, `HttpCacheStore.acquireCacheLock()`, `HttpCacheStore.releaseCacheLock()`

Release deletes the per-URL lock only while its token still matches. A failure to release is swallowed because the lock expires shortly after the request deadline anyway. A request that gives up while its `SET NX` is in flight releases the lock if Redis granted it after all: nobody else releases it, and every fetch of that URL would wait out the 35-second expiry, which a preview cancelled and retried in the add-feed dialog would hit.

## Request identity

### The User-Agent reports subscribers the way Feedfetcher did, and only when real

**Where:** `src/platform/http/identity.ts`, `buildUserAgentPrefix()`, `buildUserAgent()`; `src/platform/http/http-client.ts`, `HttpRequestOptions.subscribers`

Subscriber counts in the User-Agent are often the only audience feedback RSS gives a publisher. Google's Feedfetcher set the shape (`...; 4 subscribers; feed-id=...`) and publishers scrape the literal word, so "subscribers" stays plural even at one. Fetches with no subscribers behind them (discovery, preview, favicons) omit the clause, and a non-integer count is dropped, since a phantom count would poison the numbers this exists to make truthful. The build tag and instance host tell instances apart; the build tag is omitted when `FEEDFATHOM_BUILD` is unset rather than guessed from the image tag, and the `+` slot keeps the project URL because a self-hosted domain tells the publisher nothing.

### Identity values are filtered, not escaped, before they enter a header

**Where:** `src/platform/http/identity.ts`, `sanitizeIdentity()`

The instance host and build tag come from environment variables and land in an outgoing header. Every character outside `[\w.:-]` is dropped, which still covers hostnames with a port and every tag shape the build produces, and excludes the `;`, `)`, CR and LF that would let a mis-set variable break the header or forge the convention's grammar. An empty result counts as absent.

## Internal routes

### The healthcheck answers only exact loopback addresses

**Where:** `src/platform/http/internal-routes.ts`, `healthcheckResponse()`, `createInternalRoutes()`

The probe runs inside the container and nobody outside needs to learn whether the process is up, so any peer other than `127.0.0.1`, `::1` or `::ffff:127.0.0.1` gets 403. Exact literals replace a range check because the local peer address is always one of those three. The server's route always reports ready; ADR 0020 records why that is safe.

### The container port is a literal that compose.yml repeats

**Where:** `src/platform/http/internal-routes.ts`, `containerPort`; `compose.yml`, `x-app-healthcheck`

Both processes listen on port 3000 inside their container, and the compose healthcheck probes that port as a literal. Changing `containerPort` without changing the compose healthcheck marks every container unhealthy.
