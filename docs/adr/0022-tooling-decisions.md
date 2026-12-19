# 0022 — Tooling: design decisions recorded from the code

- **Status:** accepted
- **Date:** 2026-11-20

## Context

These decisions were written as comments next to the code they govern. When the
codebase stopped carrying comments (ADR 0023), each one moved here. Every entry
names the file and symbol it governs; read it before changing that code.

## Vendored shims

### Two dependencies are replaced by partial shims, guarded by a fidelity test

**Where:** `vendor/`; `vendor/__tests__/shim-fidelity.test.ts`; `package.json`, `overrides`

`fast-xml-parser` (reimplemented on Bun.XML for `@rowanmanning/feed-parser`) and `linkedom` (the browser's own DOMParser, for `@extractus/article-extractor`) are replaced by a few lines in `vendor/` instead of installed. Both implement only what their one dependent uses, so a dependency bump is the risk: a new API the shim lacks, or the real package landing nested under the dependent, fails only at runtime, as a crash on an untested feed or 189 KB of pure-JS DOM back in the SPA bundle. The fidelity test is that bump's alarm. It compares what the dependent resolves, not where the shim sits, because Bun may nest the shim itself since its lockfile records the override under the dependent; an empty set of imported names fails the test, because it means the regexes stopped matching.

### The fast-xml-parser shim implements only what feed-parser uses

**Where:** `vendor/fast-xml-parser-shim/index.js`, `XMLParser`, `XMLBuilder`; `vendor/fast-xml-parser-shim/__tests__/fast-xml-parser-shim.test.ts`

feed-parser uses `XMLParser` in preserveOrder mode and `XMLBuilder` to re-serialise an element's children for `innerHtml`. Nothing else is implemented, so a future feed-parser that reaches for `XMLValidator` or another option fails loudly instead of behaving differently. The expected shapes in the tests were captured from fast-xml-parser 5.10.1 configured as feed-parser configures it and matched byte for byte; the real package is not installed, so they are recorded rather than compared live. Comments and processing instructions are dropped, as the real parser does without `commentPropName`, and the adjacent text runs this leaves are merged; the builder escapes all five predefined entities and never self-closes. The one deliberate divergence: malformed XML throws, because Bun.XML is a conforming processor, where the real parser returned silently truncated data. The repo's own code calls Bun.XML through `src/features/feeds/xml.ts`, not through the shim.

### The linkedom shim needs an override and presents a fragment as its own document

**Where:** `vendor/linkedom-shim/index.js`, `fragmentView()`; `package.json`, `overrides.linkedom`

article-extractor only makes standard DOM calls and runs only in the browser (`src/spa/extension-reader.ts`), so the native DOMParser replaces linkedom. A direct `file:` dependency is not enough: it held only while a patchfile removed linkedom from article-extractor's dependencies, and when that patch stopped applying on a bump, Bun installed the real 2.6 MB package nested under article-extractor and the SPA bundle grew by 189 KB. The `overrides` entry does the same job with no version to keep in step. linkedom makes a fragment's root the `documentElement`, while the browser wraps it in `<html>`, `<head>` and `<body>`, and article-extractor 9.0.1 walks `documentElement.childNodes`, deleting head and body and returning nothing; so a fragment gets a view whose `documentElement` and `childNodes` are the fragment root, and everything else is the native document untouched.

## Lint plugin

### The lint plugin is plain JavaScript and resets per-file state in before()

**Where:** `tools/oxlint-plugin.js`, `createOnce`, `before()`

`bun lint` reads `.oxlintrc.json` and runs the plugin through the oxlint plugin API, so both keep oxlint's names although oxlint is no longer installed. A rule is a plain object: `definePlugin` and `defineRule` from `@oxlint/plugins` only add types, so the package is not a dependency. Every rule uses `createOnce`, which runs once per lint run, not per file, so per-file state resets in `before()` and never in the `createOnce` body. Node type names are ESTree-standard (`MemberExpression`, not `StaticMemberExpression`).

### no-barrel-file catches named re-exports

**Where:** `tools/oxlint-plugin.js`, `noBarrelFile`

The built-in `oxc/no-barrel-file` counts only `export * from`, which this repo does not use. The local rule catches the named re-export form too, so the built-in cannot replace it.

### Lint plugin tests run `bun lint` against temp fixtures

**Where:** `tools/__tests__/oxlint-plugin.test.ts`

The tests run the real linter against fixtures written to a temp directory. That exercises plugin loading end to end and keeps the deliberately broken fixtures out of the repo's own lint run.

## Lint configuration

### A rule is enabled only once the tree already passes it

**Where:** `.oxlintrc.json`, `rules`

Every rule was at zero violations against the tree in the commit that enabled it. The configuration locks in conventions the code already follows instead of scheduling a refactor, so adding a rule means measuring first and enabling only what is already true.

### no-barrel-file allows the drizzle-kit schema entry point

**Where:** `.oxlintrc.json`, `feedfathom/no-barrel-file`, `allow`; `src/platform/db/schema.ts`

`drizzle/config.json` names `src/platform/db/schema.ts` as its schema, and drizzle-kit discovers tables through it, so it is a barrel by necessity. Without it `generate` sees no tables and emits a DROP TABLE for every one of them.

### promise/always-return is off

**Where:** `.oxlintrc.json`, `promise/always-return`

The rule fires on a `.then()` that only has side effects, such as settling a deferred or awaiting a decode, where there is nothing to return. `typescript/no-floating-promises` already protects the value it guards.

### Async functions may be JSX event handlers

**Where:** `.oxlintrc.json`, `typescript/no-misused-promises`, `checksVoidReturn.attributes`

Solid ignores the promise an event handler returns, so the attribute check is off and an async function may be passed as a handler. Nothing awaits that promise, so the handler has to catch its own failures; no rule checks that. Every other void-return position still has to handle the promise.

### sort-keys is off where key order carries meaning

**Where:** `.oxlintrc.json`, the `sort-keys` override; `src/platform/db/schemas/**`, `src/platform/db/schema.ts`, `src/platform/config.ts`

A Drizzle table definition lists the id first and then the columns in the order the migration created them, and `configSchema` in `config.ts` keeps variables that interact next to each other. Sorting either alphabetically scatters the grouping that carries the meaning.

### Tool configs and the email Worker entry keep a default export

**Where:** `.oxlintrc.json`, the `import/no-default-export` override; `**/*.config.ts`; `src/features/mail-ingest/email-worker.ts`

The tools that load these configs and the Cloudflare Workers runtime require a default export.

### Tests may use untyped values

**Where:** `.oxlintrc.json`, the override for `**/__tests__/**` and `tests/**`

The five `typescript/no-unsafe-*` rules are off because tests assert directly on untyped values, such as response bodies and `page.evaluate` results: the `expect` call is the check, so narrowing the value first would only repeat it.

### `bun run lint` is the only typecheck, and Bun is the whole lint toolchain

**Where:** `.oxlintrc.json`, `options.typeAware`, `options.typeCheck`; `package.json`, `scripts.format`, `scripts.lint`

`bun lint`'s type-aware pass already builds the whole program for its type-aware rules, and with `typeCheck` it also reports the compiler's errors, so there is no separate `tsc` or `bun check` step. Bun 1.5 replaced oxlint, oxfmt, `@oxlint/plugins` and `tsrs`: the linter's version now moves with the runtime's, and 348 files take 0.2 s instead of 0.5 s. Before the switch, both linters ran on this tree with its 51 files of suppressions removed and a file of planted violations added. They agreed on 198 of 200 findings. `bun lint` reports `unicorn/prefer-regexp-test` only where the match is itself the condition, not one operand of an `||`, and it reports a `[0]` after `filter()` through `typescript/prefer-find` alone. `bun lint` has no language server, so an editor shows type errors but not lint errors. `--no-script` is needed because this package has a script named `lint`, which `bun lint` would otherwise run.

## Dev and packaging scripts

### Dev startup starts every service, then waits only on server and worker

**Where:** `bin/dev.ts`, `startup`; `.github/actions/smoke-images/action.yml`, the start step

`docker compose up --wait` reports the migrator's clean exit(0) as a failure, and naming services does not help because a named service's dependencies are waited on too. So the script starts everything first, then waits only on the two services that stay up. Nothing is lost: the worker stays unready until the schema exists, so waiting for it to report healthy already waits for migrations to succeed.

### popup.html is packaged though the manifest does not name it

**Where:** `bin/generate-packages.ts`, `runtimePages`

No manifest entry names `popup.html`: `background-event.ts` sets it as the toolbar popup at runtime on browsers without a `contextMenus` API (ADR 0019). The packager lists it separately so it is not dropped as unused.

### The extension zips come from Bun.Archive

**Where:** `bin/generate-packages.ts`, `buildTarget()`

`web-ext build` only zipped the directory `generate-packages.ts` had just written. `Bun.Archive` writes a zip with the same files and contents. Signing talks to AMO directly through `bin/amo-sign.ts`, so nothing else used `web-ext`.

## Libraries not adopted

### Effect is not adopted

**Where:** `src/platform/http/`, `HttpClient`; `src/features/mail-ingest/email-worker.ts`

Effect v4 was measured across the repo in November 2026. It grew the email Worker from 3.7 KB to about 79 KB, which brings back the cold-start cost ADR 0011 removed. `effect/Schema` validated about eight times slower than the compiled validator then in use. Under Bun's `--aot`, its `yield*` service lookups compile to untyped slow paths, which works against shipping AOT binaries (`docs/upcoming-upgrades.md`). The hard parts of this codebase are the Redis Lua scripts, the shared rate-limit clock, the SSRF-safe transport, the TLA+-modelled enqueue protocol and the worker that acknowledges every job, and Effect replaces none of them. Its typed errors would be erased at every process boundary, and dependencies are already explicit through `Pick` types and `strictFake`. Revisit only if bugs from unhandled async errors or leaked resources show up in `src/platform/http/`, and then pilot it inside `HttpClient` behind its Promise interface.

## CI workflows

### Untrusted values reach run scripts through env

**Where:** `.github/workflows/deploy-production.yml`, `deploy_email_worker`; `.github/workflows/release.yml`, `create_release`

A `${{ }}` expression is pasted into a script before the shell parses it, so dynamic values interpolated there can inject commands. Such values go into `env`, and the script reads them as variables. `deploy_email_worker` hands `MAIL_RELAY_SECRET` to jq as `$ENV.MAIL_RELAY_SECRET` rather than `--arg` for a second reason: the secret then never appears in a process argument list.

### Workflows are split by lifecycle

**Where:** `.github/workflows/ci.yml`, `release.yml`, `redeploy.yml`, `deploy-production.yml`, `pages.yml`

Pull requests run `ci.yml` on any target branch (so ad-hoc integration branches get full checks without triggering releases), with `pr_smoke` running in parallel with `quality`. Merges to `main` trigger `release.yml` (skipping `.dockerignore`-excluded docs and editor files) and auto-release; docs edits under `docs/**` trigger `pages.yml` directly. Manual rollbacks live in `redeploy.yml`, sharing `deploy-production.yml` with `release.yml` so the two paths never share a skipped-ancestor diamond or drift on production environment variables.

### Actions are pinned to commit SHAs and Dependabot bumps them

**Where:** every `uses:` of another repository in `.github/workflows/` and `.github/actions/`; `.github/dependabot.yml`

A version tag is a pointer its owner can move, and several of these actions handle secrets: `webfactory/ssh-agent` loads the deploy SSH key, `docker/login-action` the registry credentials, and every action runs with the job's token. Each one is pinned to the full commit SHA of a release, with that release's exact version as a trailing comment, which Dependabot reads and rewrites when it bumps the pin (#1259). Renovate stays disabled (see below), so Dependabot covers only the `github-actions` ecosystem. Its `directories` list the composite actions as well as the root, because the root entry scans only `.github/workflows/`, and all bumps arrive as one weekly grouped pull request.

### Required checks are pinned by job name, and pr_gate always reports

**Where:** `.github/workflows/quality.yml`, the three job names; `.github/workflows/ci.yml`, `pr_gate`

The `main` ruleset pins required checks by context name, which for a reusable workflow is `<caller job> / <called job's name, or its id>`. Renaming a job, or adding or removing its `name:`, retires the check pinned to it, and every PR then waits on a check that can never report, so the job and the ruleset contexts change together. `bin/check-required-checks.ts` runs in the Lint job and fails when a required context matches no job that runs on `pull_request`. The ruleset pins `PR gate` rather than `pr_smoke`: `pr_smoke` needs registry credentials, which a pull request from a fork never receives, and a skipped reusable workflow never creates its nested job, so a check pinned to it would stay pending forever. `pr_gate` runs on `always()` and decides itself: quality must pass, and the image smoke must pass unless the pull request comes from a fork.

### Every job that runs steps has a timeout

**Where:** `timeout-minutes` on every step-running job in `.github/workflows/`

Each timeout sits well above the job's real runtime. A runner that hangs instead of failing would otherwise sit at GitHub's six-hour default, and `await_turn` holds every later run on `main` behind it, so one stuck job stalls the release queue.

### The Bun version comes from package.json and Playwright is cached by package version

**Where:** `.github/actions/bun-project/action.yml`, `bun-version-file`, `playwright-cache`; `package.json`, `packageManager`; `.github/actions/smoke-images/action.yml`, "Select smoke browser"

CI reads the Bun version from `packageManager`, so local runs and CI cannot drift apart. Bun's install cache is not restored: restoring its 174 MB took 3.5 to 6.3 seconds, more than a cold `bun install --frozen-lockfile` from the registry. Renovate is disabled in `.github/renovate.json`, so every extra pin would be maintained by hand. The Playwright browser cache is keyed on the installed `@playwright/test` version rather than `bun.lock`, so unrelated dependency bumps do not evict Chromium, and `ubuntu-latest` already ships Chromium's runtime libraries so `playwright install` skips `--with-deps`. The production smoke test loads no extension and uses the runner's preinstalled Chrome (`PLAYWRIGHT_CHANNEL=chrome`) when available.

### Unit tests run in full and browser tests run in parallel

**Where:** `.github/workflows/quality.yml`, `unit`, `browser_shard`, `browser`; `tests/browser/playwright.config.ts`

Full unit tests finish in under ten seconds, so running them in full on every pull request avoids a shallow-vs-deep checkout dance and keeps PR coverage identical to `main`. Playwright's `--only-changed` sees only what a spec imports statically, not the app code loaded over HTTP, so the browser job runs every spec with `fullyParallel: true` (and four workers in CI) so `spa.spec.ts` does not serialize on a single core. Even so it was the longest pull request check, so `browser_shard` splits the tests across three runners. With two, the first shard drew all six extension specs, which take four to seven seconds each, and ran up to 85 seconds while the image smoke took under 50. The `unit` job starts the unit suite in the background and runs the integration suite beside it: the unit suite needs neither service, and the two together take as long as the integration suite alone. The `browser` job only joins them, which keeps the required check `quality / Browser tests` under its pinned name; it runs on `!cancelled()` and passes only when every shard did, because a skipped required check counts as passing.

### The lint job builds all targets, checks the deploy script, and caches TLA+

**Where:** `.github/workflows/quality.yml`, `lint`; `bin/model-check.sh`

`bun run build-project` finishes in a couple of seconds, so it runs inside `lint` instead of booting a separate runner. Running `shellcheck` on `deploy/deploy.sh` and `bin/ci-background.sh` in `lint` catches broken edits on the PR instead of mid-deploy. `tla2tools.jar` is cached by `bin/model-check.sh`'s hash, and `model-check.sh` runs all seven TLC configurations in parallel.

## Release pipeline

### Release versions are date fields offset so none needs a leading zero

**Where:** `bin/release-version.sh`; `.github/workflows/release.yml`, `build_images`; `.github/workflows/extension-release.yml`, `build_extension`

The version is the year minus 1900, then the day of the year plus 100, the minute of the day plus 1000, and the second plus 10. A WebExtension manifest version forbids a leading zero in any field, and the same string is the release tag and the images' `FEEDFATHOM_BUILD`, so each offset lifts its field above the range that would need padding and keeps it fixed-width. `bin/release-version.sh` reads the workflow run's `run_started_at` timestamp from the GitHub API. The year field needs its offset too: a two-digit year falls from 99 to 0 in 2100, and browsers compare versions field by field, so no later build would update an installed extension. Minus 1900 gives 126 in 2026, above the 26 that every version issued with the two-digit year carries.

### Each architecture's images are built and smoked on its own runner

**Where:** `Dockerfile`, `installer`; `deploy/docker-bake.hcl`, `PLATFORMS`; `.github/workflows/release.yml`, `build_images`, `publish`; `.github/workflows/release-smoke.yml`

Bun compiles AOT programs only for the machine it runs on (ADR 0015), so one amd64 runner can no longer build both platforms. `build_images` runs once on amd64 and once on arm64, pushes each result under `<sha>-<arch>`, and `publish` joins the two into the `<sha>` manifest that everything else uses. No stage names `$BUILDPLATFORM`: a cross build would put the builder's machine code in the other platform's image, and without it such a build fails at its first `RUN` instead. The pull request smoke covers both architectures too. Production is arm64, and before this only amd64 images were ever smoked.

### Image builds use no GitHub Actions layer cache

**Where:** `.github/workflows/release.yml`, `build_images`; `.github/workflows/release-smoke.yml`, "Start fetching the images under test"

A build with nothing cached does about three seconds of work: the production install and four bundles. Saving the layer cache cost twelve to fourteen seconds per image on every release, and loading it needed the docker-container driver, whose setup took eleven seconds on every pull request. Without it a pull request's smoke build takes about eighteen seconds instead of about thirty, and the cache no longer fills the repository's Actions quota. Both builds use Docker's built-in builder. The runner's Docker keeps images in the containerd store, so that builder can push directly, and starting a separate container builder cost the release seven to nine seconds plus two to three seconds of cleanup.

### Each image build stage copies only the sources it bundles

**Where:** `Dockerfile`, `installer`, `builder-spa`, `builder-base`; `package.json`, `build-server-bundle`, `dependencies`; `.dockerignore`, `**/__tests__`

A file outside a stage's inputs cannot invalidate that stage's cache. The server reads the SPA from `spa/` at runtime rather than bundling it, so `builder-spa` builds it from `src/spa` and `src/shared` alone, and the server image takes it as its own layer: an SPA edit rebuilds neither the worker nor the migrator, and a backend edit does not rerun Vite. `builder-base` copies `src/shared`, `src/platform`, `src/features` and the entry files, leaving out `src/extension`, which no image ships. The build stages start from `installer` instead of copying `node_modules` after the sources, so a source edit no longer recopies the dependency tree. The migrator image takes `drizzle/` from the context; only the journal is a build input (ADR 0014).

`installer` runs `bun install --production`, which halves `node_modules` (410 MB to 200 MB) and the install time. That is why `vite` and `@solidjs/vite-plugin` sit in `dependencies` though nothing loads them at runtime: in this repository `dependencies` means what the image build needs, and the bundles carry everything the runtime does.

### The image prefix is a literal

**Where:** `deploy/docker-bake.hcl`; `.github/workflows/release.yml`, `redeploy.yml`, `deploy-production.yml`, `env.IMAGE_PREFIX`

`compose.yml` and `deploy/compose.smoke.yml` hardcode `ghcr.io/smartrss/feedfathom`, so deriving the prefix per job from the repository name bought no portability.

### Main does not re-run quality

**Where:** `.github/workflows/release.yml`, `build_images`; the `main` ruleset

The `main` ruleset requires a pull request and strict, up-to-date status checks, with no bypass actors, so every merge commit on `main` has the tree its pull request tested, and quality already passed on it. Re-running quality on `main` could only catch a flake or runner drift, and a flake then blocked deploying code that had already passed. `build_images` still smokes the images it publishes before its turn comes.

### The release smokes the images it built and checks they are the ones it pushed

**Where:** `.github/workflows/release.yml`, `build_images`; `.github/actions/smoke-images/action.yml`

On each architecture's runner, one BuildKit daemon runs two bakes at once: one loads the images into the runner's Docker, the other pushes them to GHCR. BuildKit shares their common steps, so the push costs little more than the upload. The smoke runs on the loaded images while the push finishes, then "Require the published images to be the smoked ones" compares the published layer digests, environment, entrypoint and command with the smoked images and fails on any difference. Pulling the published images back from GHCR took 12 to 50 seconds, and the separate version, smoke and turn jobs added two to three seconds of scheduling each. Both smoke paths start the runner's Chrome once in the background while the images build: the first launch from a cold disk took up to 17 seconds of a smoke whose test body took three to six.

### Slow setup steps overlap through bin/ci-background.sh

**Where:** `bin/ci-background.sh`; `.github/workflows/release.yml`, `build_images`, `build_extension`; `.github/workflows/release-smoke.yml`; `.github/workflows/quality.yml`, `unit`

A step's commands run one after another, so an image build, a registry pull, a GitHub API lookup, Firefox AMO signing, or a test suite that does not need Bun starts in the background and runs while Bun sets up, Chromium packs, or the integration suite runs. `bin/ci-background.sh start` records each command's output and exit code under `$RUNNER_TEMP`, and `wait` prints each output in its own log group and fails with the first non-zero code it finds. The wait gives up after 15 minutes by default (`CI_BACKGROUND_TIMEOUT` overrides it, e.g. 960s around `web-ext sign`'s 900s timeout), below every job's timeout. A runner keeps such processes alive until the job ends. `release-smoke.yml` takes the helper and the smoke action from the workflow's own commit, not from `checkout_ref`, because a manual redeploy can smoke a commit older than both.

### Deploys run in merge order through await_turn, not a concurrency group

**Where:** `.github/workflows/release.yml`, `publish`, "Wait for older merges to finish"; `.github/workflows/redeploy.yml`, `await_turn`; `.github/workflows/deploy-production.yml`, `deploy`

Deploys run one at a time in merge order, while the jobs before them stay parallel. A `concurrency` group keeps only one pending run, so a third arrival cancels the second and drops the merge in the middle; that is how production once ended up on an arbitrary commit. The last step of `publish` in `release.yml` instead waits until no older run of `release.yml` on `main` is in flight: run ids rise monotonically per repository and a push creates its run when the merge lands, so a lower id is an earlier merge. Because a run counts as in flight for its whole lifetime, the wait is both the ordering and the mutual exclusion, with no lock that a cancelled job can leave behind; and because it runs in `publish` rather than in `deploy`, nothing holds the `production` group while it waits. `publish` needs the smoked `build_images`, so `promote` and `deploy` need only `publish`, and a turn is never spent on a release that failed its smoke. A re-run keeps its original id, and the ancestry check in `deploy` stops it rolling production back. `redeploy.yml` waits for any in-flight `release.yml` runs on `main` and any older `redeploy.yml` runs before calling `deploy-production.yml`, which also holds the shared `production` concurrency group.

### Production does not roll backwards on a push

**Where:** `.github/workflows/deploy-production.yml`, `deploy`, "Refuse to roll production backwards", "Checkout deploy script"

`await_turn` orders merges; this step is the backstop for what it cannot see, such as a re-run of an older pipeline or a gate that timed out, on the one action that is not cheap to undo. It reads the live commit from the Swarm service itself, because the running service is the only record that cannot disagree with what is deployed, and stands down when GitHub's compare reports `behind` or `identical`. `diverged`, after a revert or a force-push, still deploys, because moving forward is the intent. Manual redeploys pass `refuse_rollback: false` so rollbacks are allowed. The deploy script comes from the workflow's own commit, not from `deploy_tag`, because a manual redeploy can target a commit older than the script.

### Jobs below a join that runs past a skipped need check their needs' results

**Where:** `bin/__tests__/workflow-skipped-ancestors.test.ts`

An `if:` that names no status function is an implicit `success()`, which is false when any ancestor was skipped. Splitting `release.yml` and `redeploy.yml` removed the skipped-ancestor join from the release pipeline, and `workflow-skipped-ancestors.test.ts` remains as a guardrail against reintroducing one.

### The email Worker never deploys over a newer server

**Where:** `.github/workflows/deploy-production.yml`, `deploy_email_worker`

`docs/running.md` records why the Worker deploys after `deploy` and how its content hash works. The job also stands down when `deploy` did: a deploy that found production already on a newer commit reports success with `skipped`, and uploading this run's Worker then would put an older relay in front of a newer server. The hash rides on the script as a `content:` tag, so Cloudflare itself records what is deployed, and unlike a runner cache that record cannot go stale or differ between branches. The Worker answers no HTTP request, because its bundle exports only an `email` handler, so the final settings call, which checks the tag and the exact binding names, is the check that the right artifact landed. The job sets up Bun without installing dependencies: the Worker imports no npm package, so `bun build` needs only the sources.

### The extension signs and publishes in its own workflow without blocking deploys

**Where:** `.github/workflows/extension-release.yml`; `.github/workflows/extension-poll.yml`; `bin/amo-sign.ts`; `bin/previous-extension-hash.sh`

AMO can hold an unlisted extension version in review for hours, so signing runs in `extension-release.yml` instead of `release.yml`: app image builds, deploys, and `v*` releases never wait on AMO, and `release.yml`'s `Wait for older merges to finish` never stalls behind an AMO review. The content hash covers the built files of both variants (excluding each manifest's `version`), and the last published hash travels as an asset of the `extension-v*` release. When AMO has not approved a submission within 6 minutes, `extension-release.yml` records the AMO `versionId` and `contentHash` in a draft `extension-v*` release, enables `extension-poll.yml` (`*/30 * * * *`), and exits cleanly; subsequent pushes and `extension-poll.yml` poll that existing `versionId` instead of submitting duplicate versions. Once AMO approves and publishes the release (or when no pending draft exists), `extension-release.yml` disables `extension-poll.yml` so zero scheduled runs fire while idle.

### Release notes start at the last stable release

**Where:** `.github/workflows/release.yml`, `create_release`

Notes are generated from the last non-draft, non-prerelease release so historical prereleases never truncate stable release notes. A release whose extension is unchanged carries no extension assets: the previous release already has that exact build, and the docs site still serves it.

### The docs site publishes on docs edits and extension changes

**Where:** `.github/workflows/pages.yml`; `.github/workflows/release.yml`, `pages`

`pages.yml` runs on `push` to `main` touching `docs/**` so docs edits go live quickly without triggering Docker builds or Swarm rollouts, and `release.yml` calls `pages.yml` after `await_turn` whenever `build_extension` produced a newly signed extension. A run that built no extension copies the XPI, ZIP and CRX from the newest stable release that has them, and reads the version and build date from that XPI's own manifest and release so every install link and update manifest agrees with the copied bytes. That lookup pages through releases until it finds one, so an unchanged extension older than one page of 100 releases never breaks a docs deploy. The Pages artifact is named per run attempt: a rerun of the failed job uploads into the same run, where the earlier attempt's artifact still sits, and `deploy-pages` then fails on two artifacts with one name.
