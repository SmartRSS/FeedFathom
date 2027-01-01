## Architecture

Read `CONTEXT.md` at the repo root before creating a file. It states the four
layers, the declared feature DAG, and the one-sentence rule for where a new
file goes:

> Put a file in the feature that owns the behaviour it implements. If more than
> one feature owns it, it belongs in `platform` (infrastructure) or `shared`
> (contracts, types, dependency-free helpers) — not in a third feature.

Cross-directory imports use the `#shared/*`, `#platform/*` and `#features/*`
subpath imports, with the `.ts` suffix. `feedfathom/layer-boundaries` in
`tools/oxlint-plugin.js` fails CI on an import that runs upward or sideways
into an undeclared feature; adding a feature-to-feature edge means editing that
rule's options in `.oxlintrc.json`.

Tests live in a `__tests__/` subdirectory next to the module they cover, in
`bin/`, `tools/` and `vendor/` as well as `src/`. `tests/` holds only the
Playwright specs. A test that needs a real PostgreSQL takes the
`*-integration.test.ts` suffix, which keeps it out of `test:unit`.

Decisions live in `docs/adr/`. Source files carry no prose comments
(`feedfathom/no-comments`, ADR 0023): a reason that would have been a comment
becomes an entry in the area ADR (0008–0022), and a workaround becomes an issue.
`/delete-comment` audits code that still has comments.

## Deploying

"Deploy" authorizes the whole chain, unattended: open a pull request into
`main`, wait for its checks, merge it by hand (auto-merge is off), then watch
the Release Pipeline (`release.yml`) run for the merge commit until it
succeeds. When the pull request falls behind `main`, merge `origin/main` into
it and push without asking. Find your run by `headSha`: other sessions merge
too, and "Wait for older merges to finish" queues behind their deploys. A
change only to `docs/` skips `release.yml` and goes live through `pages.yml`.

The manager runs its own root-owned copies of `deploy/deploy.sh` and
`deploy/feedfathom-deploy`, and refuses a deploy when they differ from the
repo's (ADR 0015). After a change to either, or to what the stack files may
contain, install them right before merging:
`ssh <manager> 'sudo install -D -m 755 /dev/stdin /usr/local/lib/feedfathom/deploy.sh' < deploy/deploy.sh`
and the same for `/usr/local/bin/feedfathom-deploy`.

## Agent skills

### Issue tracker

Issues live in GitHub Issues (SmartRSS/FeedFathom; the org is named after the archived Smart RSS browser extension), via the `gh` CLI. See `docs/agents/issue-tracker.md`.

### Triage labels

Default vocabulary: `needs-triage`, `needs-info`, `ready-for-agent`, `ready-for-human`, `wontfix`. See `docs/agents/triage-labels.md`.

### Domain docs

Single-context — `CONTEXT.md` + `docs/adr/` at the repo root. See `docs/agents/domain.md`.
