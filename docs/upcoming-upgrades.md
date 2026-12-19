# Upcoming major upgrades: Bun 1.5, Elysia 2.0, Solid 2.0, Drizzle 1.0

Researched 2026-08-16, versions rechecked 2026-09-07; Solid rows 2026-11-17.

| Package           | We use       | `latest` | `next` / prerelease |
| ----------------- | ------------ | -------- | ------------------- |
| bun               | 1.5.0        | 1.5.0    | —                   |
| elysia            | 2.0.0-rc.1   | 1.4.30   | 2.0.0-rc.0          |
| solid-js          | 2.0.0        | 2.0.0    | —                   |
| @solidjs/vite-plugin | 3.0.1     | 3.0.1    | —                   |
| arktype           | 3.0.2        | 3.0.2    | —                   |

`npm-check-updates` resolves elysia to its `experimental` dist-tag
(`2.0.0-exp.64`), which is a different line from the `next` beta the project
is on. Bumping elysia is a deliberate edit, not something to accept from
`ncu -u`.

## Bun 1.5

Released, and we're on it — 1.5.0 as of 2026-12-19. The version is pinned in
three places: `packageManager` (CI reads this via `oven-sh/setup-bun`'s
`bun-version-file`), `devDependencies["bun-types"]`, and 3 `oven/bun:` tags in
the `Dockerfile`. All three move together, and the suite is run against a
matching binary before the pin lands: a Bun release has changed test outcomes
in this repo before, so bumping the pin without running on it is not a bump,
it is a guess. A Bun bump can also change the bytes `Bun.build` writes for the
browser extension, which makes the release sign a new extension version.

1.5.0 needed one type change, for the wider `RedisClient.publish`. Against 1.4.4 on the same load, the worker used
about 14% less CPU once warm and the server's article list about 16% less.

### Bun AOT: waiting for a stable release

`bun build --compile --aot --trim` works for the server, worker and migrator
on Bun canaries, and the owner wants to ship it on a near-`scratch` base once
a stable Bun has it. The binaries need only glibc 2.17 or later, and DNS and
TLS work without a distribution because Bun embeds its own CA roots. The gain
is memory and image size, not throughput. Measured on canaries in October and
November 2026, each container capped at one CPU:

- Worker: idle memory 46→12 MiB, peak under load roughly halved, CPU for the
  same 8,819 sanitize requests about 30% lower, start ~335→~155 ms. The
  canary without `--aot` matched 1.4.4, so the gain is AOT itself.
- Server: memory 44→12 MiB, compressed image 61→43 MB, static assets about
  30% faster, but JSON and database routes 10–15% slower because of Elysia's
  `new Function` handler JIT. Elysia's AOT plugin removes that; see
  "Elysia 2.0" below.

The only source change needed is that `server.ts` passes
`` spaDirectory: `${import.meta.dir}/spa` ``, because the SPA is embedded with
`--asset spa` and a cwd-relative `Bun.file("spa/…")` does not see embedded
files. The AOT build type-checks against the strict tsconfig, so it reports
errors such as TS4111 on `process.env.X` that the normal build does not.
`bun --version` on a canary prints the stable version; `bun --revision` tells
them apart.

## Elysia 2.0

Already migrated — the codebase is on the 2.0 beta and uses the new API
throughout: `.onError(Class, fn)` instead of code-based `onError`, `.derive("plugin", …)`
instead of `resolve`, `typebox` 1.x instead of `@sinclair/typebox` 0.34 (FeedFathom has since moved to arktype). The
codemod (`bunx @elysia/codemod@latest`) has nothing left to do here.

Remaining work is a version bump when 2.0.0 goes stable: change the pin to
`^2.0.0`. Until then keep an exact prerelease pin rather than the `next` tag,
so a new release can't land unreviewed on a fresh install — moved beta.4 to
beta.14 on 2026-09-07 with no source changes, and beta.14 to rc.0 on
2026-10-19. The RC renamed the beta's short hooks back to `onRequest`,
`onAfterResponse` and `onError`, and those hooks now reach only routes
registered after them, so `server-app.ts` registers them before its `.use()`
calls.

rc.6 changed one behaviour. With the TypeBox schemas of the time, `normalize`
(default `exactMirror`) stripped undeclared fields from a body schema that
rejected them, so `POST /api/articles` with an extra field answered 200 where
rc.1 answered 422. `normalize: false` on the whole app restored rc.1's answers
on 3,590 recorded requests but broke two unit tests that rely on
normalization, so the setting would have to be per route. The schemas are
arktype now, each declaring `"+": "reject"` or `"+": "delete"` itself, so
re-run that comparison before moving the pin past rc.1. Apart from that, rc.6
answered every recorded request byte for byte as rc.1 did.

Worth evaluating once stable, both opt-in and both currently unused here:

- **AOT compilation** — `elysia/plugin/aot/bun` moves route compilation to
  build time. Measured in November 2026 on rc.6 with the plugin bundle
  compiled by Bun's `--aot`, it was the only setup that beat production on
  every route: memory after load 137→84 MiB, cold start 153→23 ms, the
  article routes 10–22% faster. The plugin imports `src/server.ts` to capture
  `app`, and `server.ts` blocks in `waitForMigration`, so the build needs a
  migrated PostgreSQL and a Redis reachable through `DATABASE_URL` and
  `REDIS_URL`, or it hangs. The owner waits for stable Elysia 2.0 and a stable
  Bun AOT before adopting it.
- **`defer`** — run work after the response flushes. Would suit the
  fire-and-forget paths that today call `.catch(console.error)` on a floating
  promise.

## Solid 2.0

Done: `solid-js` and `@solidjs/web` 2.0.0, built by `@solidjs/vite-plugin`
3.0.1 (the renamed `vite-plugin-solid`), since 2026-11-17. Solid 2.0 went
stable on 2026-11-16 ("The Long Hold" release post); the plugin's 3.0
release the next day ended the toolchain mismatch that blocked this.

The type checker caught the API changes: split `createEffect`,
`onMount` → `onSettled`, `classList` → `class` arrays and objects, no `on()`,
`createSelector` → `createProjection`, `Suspense`/`ErrorBoundary` →
`Loading`/`Errored`, lowercase `tabindex`/`readonly`, and the `JSX` types
moving to `@solidjs/web`. What follows is what it did not catch. The browser
suite runs on the Vite dev server, where Solid 2.0 reports these as coded
diagnostics; it passes with none.

**Writes are deferred.** A setter queues its write: the signal, every memo
over it, and the DOM keep the old value until Solid's next flush, a
microtask later. Code that sets a signal and then reads it, directly or
through a helper, sees the old value. The migration fixed 13 such sites, and
the fixes take three forms:

- Pass the value just computed instead of re-reading it (`selectRows(…,
  rows)`, `load(column, direction)` in `admin.tsx`).
- Call `flush()` after the write, in an event handler or after an `await`.
  It throws inside `onSettled` and does nothing in an effect's apply phase.
- Keep a plain field beside the signal for synchronous checks
  (`SessionRestore`).

Focus that waits for a pane to show goes through `whenPaneShown`, which
queues a microtask behind the flush.

**Inline conditional props make a memo on every read.** A prop given a
ternary or `&&` expression compiles to a getter that creates a memo. Reading
it inside `onSettled` or an effect's apply phase throws
(`PRIMITIVE_IN_FORBIDDEN_SCOPE`, `PRIMITIVE_IN_EFFECT_CALLBACK`). Give such a
prop a memo at the call site (`preview` in `dashboard.tsx`, `editedSource` in
`dashboard.tsx`).

**Reads outside a tracking scope warn.** A component body, a `<For>`/`<Show>`
callback body, and an effect's apply phase do not track. A read there that is
meant to happen once goes in `untrack()`. A read that should re-run something
belongs in an effect's compute function.

**Boolean attributes are presence or absence.** `aria-expanded={false}`
removes the attribute. ARIA states take the strings `"true"`/`"false"`.

**A `value` binding re-applies whenever its element's other bindings
change.** An input whose `value` is not written on every `onInput` loses what
the user typed. `PasswordInput` therefore requires `value`.

The shared runtime chunk grew from 33 KB to 88 KB minified (+21 KB gzipped
across the SPA). No dev diagnostics leak into it: this is the 2.0 runtime
itself.

## Drizzle 1.0: waiting for stable

We stay on drizzle-orm 0.45 and drizzle-kit 0.31 until 1.0 is stable. The
owner finds 1.0's migration model fragile: a folder per migration, a DAG of
`prevIds`, a commutativity check and `generate --fix-conflicts`, which deletes
conflicting branches. Applying every migration missing from the database in
order has worked well. rc.6 also rewrote codecs, removed the cache and
`.concurrently()`, and went ESM-only, so the RC line is not settled, and its
pure-JS `drizzle-orm/postgres` driver ships only inside the RC.

On upgrade, `pendingStatements` in `src/migrator.ts` and `waitForMigration` in
`src/platform/db/connection.ts` must move off `meta/_journal.json` and the
`created_at` column to folder names and the new `name` column, and
`drizzle()` drops its `{ schema }` argument. `isNotReady` in `connection.ts`
keys on `SQL.PostgresError` and Bun's `ERR_POSTGRES_*` codes, which a new
driver would change. `bulkInsert` and `pipeline` may then suit feed ingest.

## XML parsing: on `Bun.XML`

Both XML paths run on Bun 1.4's native parser. `fast-xml-parser` and its 6
transitive dependencies are gone.

- **OPML** — `src/features/feeds/xml.ts` wraps `Bun.XML`'s compact shape; `OpmlParser`
  uses it. `Bun.XML` throws on malformed input, so the separate `XMLValidator`
  pass is no longer needed.
- **Feeds** — `vendor/fast-xml-parser-shim` stands in for the package itself,
  reimplementing the only two things `@rowanmanning/feed-parser` uses
  (`XMLParser` in `preserveOrder` mode, `XMLBuilder` for `innerHtml`) on
  `Bun.XML`'s ordered tree shape. Same arrangement as `vendor/linkedom-shim`.

**The `overrides` entry is load-bearing, for both shims.** `feed-parser`
depends on `fast-xml-parser@^5.10.1`, which a `file:` spec does not satisfy,
so the dependency alone leaves bun installing the real package nested under
`feed-parser` and the shim silently bypassed.

`linkedom` learned this the expensive way. It had the direct dependency and a
patchfile stripping `linkedom` from `@extractus/article-extractor`'s own
dependencies, but no override. `patchedDependencies` keys carry an exact
version, so bumping `^9.0.0` to `^9.0.1` stopped the patch applying without a
word, bun installed the real 2.6 MB package nested, and the SPA bundle grew
from 340 KB to 529 KB. It now has an override and no patchfile.

The linkedom shim is also no longer purely standard API. `article-extractor`
9.0.1 replaced its `sanitize-html` pass with a hand-rolled walk over
`doc.documentElement.childNodes` and serializes back through `doc.childNodes`,
and those two are where the browser and linkedom disagree: handed a fragment,
linkedom roots the document at the fragment itself, while the browser always
synthesizes `<html><head><body>`. Under the native parser the walk deleted
head and body -- neither is an allowed tag -- and every extraction came back
null. The shim now hands back a fragment-rooted view of the document for that
case. `tests/browser/spa.spec.ts` "extracts article content with the alternate
extractor" is the check; it needs a real DOM, so it cannot live beside the
other shim tests.

`vendor/__tests__/shim-fidelity.test.ts` checks both, on every run: no nested
copy of either package, the installed one is the vendored one, and every name
the dependent imports is a name the shim exports. That last part is the
`ncu -u` alarm -- a bump reaching for an unimplemented shim API otherwise
fails only at runtime, on whichever feed happens to need it.

### What it was measured against

The 229 sources in production (208 fetched): **204 parse, 0 regressions.** The
2 failures are HTML redirect pages rather than feeds, and `fast-xml-parser`
rejected them too. `feed-parser`'s own integration suite passes 1029/1029 on
the real package, and every shim failure traces to those same feeds.

13 feeds produce different output, 12 of them fixes. `fast-xml-parser` leaves
numeric character references encoded and `html-entities` does not catch them
downstream, so `palant.info` lost **every publication date** to a `&#43;` in
its timezone offset, and several feeds carried `&#038;` in image URLs. The
13th is a trailing newline, because `feed-parser` trims raw text before
decoding entities, so an encoded `&#xA;` used to survive the trim.

### The cost, and what to watch

`Bun.XML` is a conforming processor: well-formed or `SyntaxError`, no
recovery. `fast-xml-parser` was deliberately tolerant.

That cost nothing on the production feeds, but it did on feeds nobody had
subscribed to yet: 7 of 675 public feeds (1.0%) failed, on a bare `&`,
whitespace before `<?xml`, a `<script>` after the root, or a control
character. An OPML export with `&nbsp;` or a bare `&` failed the whole
import. `parseRepairingXml` in `src/features/feeds/xml.ts` now retries a
rejected feed or OPML document once after repairing exactly those defects;
see [the feed parser research note](research/feed-parser-libraries.md).
Broken structure (mismatched or missing end tags) still fails.

`Bun.XML.parse` takes one option, `compact`. Other keys are accepted silently
and ignored, so treat the output shape as fixed.

## Done on this branch

- Removed `@sinclair/typebox` 0.34 — a dead dependency since the Elysia 2 move
  to standalone `typebox`, nothing imports it (it was in knip's ignore list,
  which is now gone too).
- Pinned `elysia` to an exact prerelease (now `2.0.0-rc.0`) instead of the
  floating `next` tag.
- Removed the hand-run `Value.Decode()` calls from the route handlers. Every
  2.0 prerelease from beta.1 on decodes Codec fields in `body`, `query` and
  `params` before the handler runs, so the handlers decoded a second time.
- Replaced `fast-xml-parser` with `Bun.XML` on both the OPML and feed paths.
