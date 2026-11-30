# Development

Build, test, and CI plumbing. The [README](../README.md) lists the npm scripts; this file covers the surrounding machinery.

## Snapshot files

The five `src/data/*.generated.ts` files are committed snapshots of Renovate's built-in presets, manager registry, config option registry, renamed-property map, and datasource registry:

- `src/data/presets.generated.ts` — preset catalogue
- `src/data/managers.generated.ts` — valid manager names for `lint_config`'s `matchManagers-unknown-name` rule, and for the `renovate://managers` resource
- `src/data/migrations.generated.ts` — deprecated-key rename map for `lint_config`'s `deprecated-key` rule
- `src/data/options.generated.ts` — config option definitions for the `renovate://options` / `renovate://option/{name}` resources
- `src/data/datasources.generated.ts` — valid datasource ids for `lint_config`'s `matchDatasources-unknown-name` rule, the ids without release-timestamp support for its `release-age-without-timestamp` rule, and for the `renovate://datasources` resource

The main server process never imports the `renovate` package at runtime — only the build-time `scripts/generate-*.mjs` scripts do. The five `*WorkerImpl.ts` workers (migration, config merge, packageRules, schedule, preset flattening) are the narrow, documented exception: they import `renovate` library exports inside an isolated `worker_threads` worker, never from the main process — see CLAUDE.md's worker-isolation carve-outs. All five generated files are wired into a `postUpgradeTasks` block in this repo's `renovate.json` so a Renovate dependency bump auto-regenerates them on the bot's branch: `npm install` (not `npm ci` — the tasks run against the bumped `package.json` before the lockfile is refreshed), `npm run sync:jsonata-pin` (syncs the `jsonata` pin to Renovate's own), `npm install`, then the five `npm run generate:*` commands — assuming the operator's `RENOVATE_ALLOWED_POST_UPGRADE_COMMANDS` permits all of them; regenerate manually otherwise.

`npm run check:snapshot-versions` (also run in CI) compares the embedded version against `node_modules/renovate/package.json#version` and fails fast naming the stale file(s) and the `npm run generate:*` command to fix them. `npm run sync:jsonata-pin` keeps the `jsonata` dependency pin in `package.json` matching Renovate's own pin (see CLAUDE.md's JSONata worker-isolation note).

Two hand-maintained allow-lists in `src/lib` mirror Renovate without a generated snapshot — `LATER_TEXT_ANCHOR_TOKENS` in `configLinter.ts` (the `invalid-schedule` lint rule) and `SKIP_HINTS` in `dependencyExplainer.ts` (`explain_dependency`). `test/unit/allowListDrift.test.ts` checks each against the installed `renovate` (the `@breejs/later` it bundles and its `SkipReason` type), the same way `test/unit/presetSuggester.test.ts` guards the `suggest_presets` facet taxonomy — so the nightly `renovate@latest` run surfaces an upstream addition or rename before the dependency bump lands.

## Release flow

Releases are driven by [Conventional Commits](https://www.conventionalcommits.org/) and [release-please](https://github.com/googleapis/release-please):

1. Commits to `main` use Conventional Commit prefixes (`feat:`, `fix:`, `chore:`, …).
2. `.github/workflows/release.yaml` runs `release-please` on every push to `main`. It opens/updates a release PR that bumps the version and rewrites `CHANGELOG.md` from those prefixes. The PR is opened with the `RELEASE_PLEASE_TOKEN` PAT rather than the default `GITHUB_TOKEN`, because a `GITHUB_TOKEN`-authored PR would not trigger `ci.yml`'s `pull_request` event — leaving the PR permanently blocked by the required `build-test` check.
3. Merging the release PR makes release-please tag the release and publish a GitHub Release.
4. The same workflow's `dispatch-publish` job then runs `gh workflow run publish.yml --ref <tag>` — a `workflow_dispatch` trigger rather than `release: published`, so npm's trusted-publisher OIDC check binds its `workflow_ref` claim to `publish.yml` itself (calling it as a reusable `workflow_call` would shift that claim to `release.yaml` and break the OIDC match). `dispatch-publish` intentionally uses the plain `GITHUB_TOKEN`, not the release-please PAT — the two tokens are not interchangeable here.
5. `publish.yml` checks out the tag, runs `typecheck` / `build` / `test`, then smoke-tests the actual artifact: `npm pack`, a global install of the resulting tarball, and `node scripts/smoke-test-tarball.mjs` (verifies the installed `renovate-mcp` binary answers an MCP `initialize` request) — catching `files` / `bin` / shebang / startup regressions the in-tree tests can't see. Finally `npm publish` runs with OIDC provenance (`id-token: write`; requires npm ≥ 11.5.1 for Trusted Publishers).
6. Still in `publish.yml`, after `npm publish`, `mcp-publisher` (pinned by `MCP_PUBLISHER_VERSION`, cosign-verified) runs `login github-oidc` and `publish` to list `server.json` in the MCP Registry. No secret is used; the job's `id-token: write` provides the OIDC login. The registry checks the npm tarball for `mcpName`, so `mcpName` must reach npm before the registry accepts that version. npm can take a minute or more to serve a fresh version, so the publish step retries for up to five minutes.
7. `server.json`'s `version` and `packages[0].version` are bumped by release-please with `package.json` (`.release-please-config.json` extra-files). `test/unit/serverJson.test.ts` fails if `name`, `mcpName`, or either version drifts.

**First registry publish (one-time, manual):** after a release that carries `mcpName` is on npm, run `mcp-publisher login github` and then `mcp-publisher publish` from the repo root on the matching `server.json`. Later releases publish from CI.

Node version for every workflow above comes from `.nvmrc` (currently 24) via `actions/setup-node`'s `node-version-file` input, rather than being hardcoded per workflow.

## CI workflows

**Per-PR CI** (`.github/workflows/ci.yml`) runs `typecheck`, `build`, and `test:coverage` on the `.nvmrc`-pinned Node version for every PR and push to `main`, across an OS matrix of `ubuntu-latest` and `macos-latest` with `fail-fast: false` so a platform-specific regression on either side surfaces. Coverage is uploaded as a per-run artifact from the Ubuntu job only (to avoid name collisions). `vitest.config.ts` enforces regression-floor coverage thresholds (statements / branches / functions / lines) via the v8 provider; files that are only exercised out-of-process — `src/index.ts`, `src/tools/**`, `src/prompts/**`, `src/resources/**`, `src/lib/*WorkerImpl.ts`, and `src/data/**` — are excluded from the measurement, since the integration tests that exercise them run in a separately spawned process the in-process v8 instrumentation can't see. A `gate` job skips the post-merge re-run on a push to `main` when that commit already arrived via a merged PR (the required `build-test` check already ran and passed there); a direct push to `main` still runs the full job. The Ubuntu job also re-runs `npm install --package-lock-only` and fails on a non-empty diff, catching drift between `package.json` root metadata (`os`, `engines`, `bin`, dep ranges) and `package-lock.json` that `npm ci` does not validate. The `build-test (ubuntu-latest)` / `build-test (macos-latest)` jobs are **required status checks** on `main`, but `ci.yml` skips them for PRs that only touch docs / non-build files (its `paths-ignore` list).

**Real-validator coverage** (`test/integration/realValidator.test.ts`, part of the same `test:coverage` run above) exercises the actual bundled `renovate-config-validator` binary — no `RENOVATE_CONFIG_VALIDATOR_BIN` fake — invoked with `--no-global`, the flag `validate_config` passes by default and `write_config` always passes in production. It covers `validate_config` (a global-only option such as `token` is rejected as a repo config; `{ platform, autodiscover }` is accepted with `configType: "global"`) and `write_config`'s full temp-file → validate → rename path: a fresh write, a comment-preserving round-trip (the validator is handed JSONC, not plain JSON), and a refused write that leaves the existing file byte-identical. This closes the gap the fake-binary integration tests can't see: a real-validator-only regression (e.g. a CLI flag it no longer accepts, or the temp-file `.json` suffix it dispatches on — the bug fixed in 1.5.0) now fails per-PR instead of only surfacing on the nightly `renovate@latest` run. The file skips itself (`describe.skipIf`) when the bundled binary can't be resolved, so the fake-binary suite still runs on a machine without Renovate; when `CI` is set, that same condition fails a dedicated test instead, so a resolution regression can't hide as a silent skip.

**Required-check bypass** (`.github/workflows/ci-required-bypass.yml`) closes the gap that skip creates: a required check that is never reported leaves a PR permanently blocked (this is what stranded Renovate PRs that only bump a path-ignored workflow file). The companion workflow has the same `build-test` job name and OS matrix as `ci.yml` — so it reports identical check contexts — but as instant no-ops, and its `paths` filter is the exact inverse of `ci.yml`'s `paths-ignore`. The two lists must be kept in sync: any pattern added to `ci.yml`'s `paths-ignore` must also be added to this workflow's `paths`.

**Nightly upstream-drift check** (`.github/workflows/nightly-real-renovate.yml`) runs daily at 04:17 UTC, installs `renovate@latest` on top of `npm ci`, and re-runs the full suite — including the real-validator tests above, so upstream changes to the validator's CLI surface are caught before the next dependency bump. Failures notify the maintainer by email and do not gate per-PR CI.

**Dependency review** (`.github/workflows/dependency-review.yml`) runs [`actions/dependency-review-action`](https://github.com/actions/dependency-review-action) on every PR and fails the check when a newly introduced dependency carries a CVE of `high` severity or above. Findings also render inline in the PR's "Files changed" / Conversation tabs.

**Maintainer tooling** (`.github/workflows/claude.yml`) lets the repo owner trigger [`anthropics/claude-code-action`](https://github.com/anthropics/claude-code-action) by mentioning `@claude` in an issue, comment, or review. Gated on `sender.login == repository_owner`, so mentions from anyone else are ignored. Needs the `CLAUDE_CODE_OAUTH_TOKEN` secret on the repo; outside contributors and forks do not need any Anthropic credentials to work on this project. `.github/workflows/claude-code-review.yml` is a manual (`workflow_dispatch`) run that takes a PR number and runs the `code-review` plugin against that PR, using the same secret.

## Integration testing

Integration tests spawn the built `dist/index.js` as a real child process and speak JSON-RPC over stdio. For code that shells out to Renovate, the tests generate executable Node scripts at runtime and point `RENOVATE_BIN` / `RENOVATE_CONFIG_VALIDATOR_BIN` at them. The one exception is `test/integration/realValidator.test.ts`, which clears that override and runs the real bundled `renovate-config-validator` — see [Real-validator coverage](#ci-workflows) above. See [Architecture — Integration testing](architecture.md#integration-testing--real-spawn-fake-binaries) for the rationale.

### Guard tests

Three integration tests guard the tool surface rather than a tool's behaviour:

- `test/integration/docsSync.test.ts` fails when a registered tool has no row in the README tool table or no section in `docs/tools.md` (and the reverse), or when a `write_config` contract string is missing from `docs/tools.md`.
- `test/integration/toolDescriptions.test.ts` fails when a tool or parameter description instructs the model ("call this first", "you must"). Such guidance belongs in the server instructions or in tool results.
- `test/integration/toolListBudget.test.ts` fails when the `tools/list` payload exceeds 54,000 characters, and prints each tool's size. Every client that loads tool schemas up front pays for it on every request, so raise the ceiling only in the commit that needs it. Long behavioural detail belongs in `docs/tools.md`, not in a tool description.

### Network stub

Tests that need a preset host answer HTTPS requests from a table instead of the network: `test/fixtures/fetch-stub.mjs`, preloaded through `NODE_OPTIONS=--import=<file-url>` (`fetchStubEnv` in `test/helpers/fetchStub.ts`). The routes come from `RENOVATE_MCP_TEST_FETCH_ROUTES` (exact URL → `{ status, body, headers }`, anything else is a 404), and `RENOVATE_MCP_TEST_FETCH_LOG` records each request's URL, method and auth header. It stubs both `globalThis.fetch` and `https.request`, the call Renovate's `got` client makes.

Why a preload and not a mock or a local server: the requests happen in the MCP server child and in the Renovate worker it spawns, out of reach of `vi.mock`, and Node runs `--import` preloads in every worker thread. A local server is out because `endpoint` refuses loopback hosts and plain http, and the tests must not weaken that check. Spawn, stdio, the workers and the fake `renovate` binary stay real; only the HTTPS answers are canned. The stub does nothing when the routes variable is unset, since every child that inherits `NODE_OPTIONS` loads it too.
