# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Project

MCP server that helps users design Renovate configurations interactively. TypeScript, Node `^24.22.3 || ^26.13.1` (aligns with Renovate's own engine requirement), built with `@modelcontextprotocol/server` 2.x (the MCP TypeScript SDK v2). Two transports: stdio (default) and an HTTP service mode (`renovate-mcp serve`).

The surface is intentionally small; tools, resources and prompts are listed in `README.md`. Don't grow it without a tracked decision (`docs/roadmap.md`).

## Commands

```bash
npm install
npm run typecheck         # tsc --noEmit (covers src + test)
npm run build             # tsc -p tsconfig.build.json → dist/
npm run dev               # build watch mode
npm start                 # run built server over stdio
npm test                  # vitest run (auto-builds via pretest)
npm run test:watch        # vitest watch mode
npm run test:coverage     # vitest run --coverage (writes coverage/ report)
npm run generate:presets  # regenerate src/data/presets.generated.ts
npm run generate:managers # regenerate src/data/managers.generated.ts
npm run generate:migrations # regenerate src/data/migrations.generated.ts
npm run generate:options  # regenerate src/data/options.generated.ts
npm run generate:datasources # regenerate src/data/datasources.generated.ts
npm run sync:jsonata-pin  # sync package.json's jsonata pin to Renovate's own
npm run check:snapshot-versions # fail if any src/data/*.generated.ts is stale vs installed renovate
```

Run a single test file: `npx vitest run test/unit/configLocations.test.ts`. Filter by name: `npx vitest run -t "renovate.json5"`.

If `node --version` is below 24, run every npm/npx command through a Node 24 instead: `npx -y -p node@24 npm run typecheck`, `npx -y -p node@24 npx vitest run <file>`. On Node 22 tests fail on missing APIs (`RegExp.escape`), not on your change.

Locally, run `npm run typecheck` and only the test files your change touches (run `npm run build` first when they are integration tests, which start the built server). Don't run the full suite (`npm test`, `test:coverage`) locally; CI runs it on every pull request.

Two tsconfigs: the root `tsconfig.json` includes both `src/` and `test/` and is used by `typecheck`; `tsconfig.build.json` narrows to `src/` only and is what `build` uses so tests never leak into `dist/`.

## Invariants

- Never import `renovate` in the main process. The CLI goes through `src/lib/renovateCli.ts`; library exports run only in worker threads through `runRenovateWorker` (`src/lib/renovateWorker.ts`). A new worker carve-out needs its own ADR. The generator scripts (`scripts/generate-*.mjs`) and code under `test/` may import it.
- One `register<Name>(server, mode)` function per file under `src/tools/`, `src/resources/`, `src/prompts/`, wired in `src/server.ts`.
- Shared input rules live in `src/lib/toolInputs.ts`. Add a rule there, not per tool.
- Config discovery lives in `src/lib/configLocations.ts` and mirrors Renovate's order; a drift test guards the list.
- `write_config` is temp file, validate, atomic rename. Never a direct write. `force: true` still uses the rename.
- `src/lib/configWriter.ts` is the only place that builds config bytes for disk and the only importer of `jsonc-parser`. `json5` stays for parse-only callers. `package.json` is edited under the `renovate` key only, also with `force: true`.
- `dry_run` takes the report from Renovate's report file, not from stdout. Never write into `repoPath`: flattened presets and `configContent` drafts go into the temporary copy.
- Tokens are env-bound and host-scoped. No call input and no repo content may bind an env token to a host.
- `preview_custom_manager` and `suggest_presets` are offline and in-process. Never route them through `renovateCli.ts`; never run the merge worker on a `suggest_presets` draft.
- User regexes and JSONata run only in the timeout-guarded worker. The main process never loads `jsonata`.
- `resolve_config` never shells out and does no network I/O unless `externalPresets: true`. `endpoint` routes `local>` presets only.
- Spawn errors reach users only through `formatMissingBinaryError`.
- Service mode registers no input that names a server path, carries a credential or chooses a host. A guard test enforces it.
- Repositories reach service mode only through `src/lib/repoFetch.ts`. Symlinks are never materialised.
- The allowlist is checked before any repository fetch. It is not a boundary for preset fetches; the shared token's scope is.
- Service-mode tool results contain no server path.
- Service mode stores no report. A `dry_run` result over `RENOVATE_MCP_MAX_REPORT_BYTES` is narrowed (`updates`, then an index), not parked for later (ADR-0014).
- Service-mode `dry_run` runs `--platform=local` only. Nothing in service mode executes fetched content: no remote-platform run, no artifact updates (ADR-0013).
- Service mode registers `write_config` only with `RENOVATE_MCP_WRITE_TOKEN`. That token is never a read token and never reads: `src/lib/repoPublish.ts` is its only reader, for the push of the service's own branch and the pull-request API calls (find, open, update) to the env home platform.
- Service-mode OAuth (ADR-0014) is opt-in and stateless: every client id, code and token is a sealed blob (`src/lib/oauthSeal.ts`), and nothing is stored beyond the per-replica set of redeemed codes. A client registers only redirect URIs on `RENOVATE_MCP_OAUTH_REDIRECT_URIS`. The upstream is reached only at hosts from server configuration. The static bearer path stays unchanged next to it.
- Service-mode `write_config` changes one Renovate config file on the server-named branch for the base branch (`branchFor`) and reuses the open pull request from it. No `force`, no caller-named branch, no push to any other ref. The branch is replaced only under a lease on a tip that is the service's own single commit.
- Integration tests use real stdio sessions and fake binaries. No `vi.mock` of `child_process`.
- `src/data/*.generated.ts` are generated. Regenerate, never hand-edit.
- `jsonata` is pinned to Renovate's exact pin; `minimatch` stays on Renovate's major.
- The `write_config` refusal reasons and the `YES_OVERRIDE_VALIDATION` sentinel are user-facing contract (a test guards them in `docs/tools.md`).

## Read when needed

| When you touch | Read |
|---|---|
| A worker (`*Worker.ts`, `*WorkerImpl.ts`) | `docs/architecture.md`, the matching "Worker isolation" section, and ADR-0001 / 0004 / 0006 / 0007 / 0009 / 0011 (`docs/adrs/`) |
| `write_config` or `configWriter.ts` | ADR-0002, `docs/tools.md#write_config` |
| `preview_custom_manager` | ADR-0003, `docs/tools.md#preview_custom_manager`, `docs/architecture.md#jsonata-worker-isolation` |
| `suggest_presets` | ADR-0005 |
| Tokens, hosts, `endpoint`, `platform` | ADR-0008, `docs/security.md` |
| Service mode, `serve`, `repoFetch`, the allowlist | ADR-0010, ADR-0013, ADR-0014, `docs/deployment.md`, `docs/security.md` |
| Service-mode OAuth, CORS, `oauthServer`, `oauthUpstream`, `oauthSeal` | ADR-0014, `docs/security.md#service-mode-oauth-for-hosted-connectors`, `docs/deployment.md#hosted-connectors-oauth` |
| Service-mode `write_config`, `repoPublish`, the write token | ADR-0012, `docs/security.md#service-mode-the-write-token`, `docs/tools.md#service-mode-a-pull-request` |
| `dry_run` | ADR-0009, ADR-0014, `docs/tools.md#dry_run`, `docs/operations.md` |
| Presets, options, managers, datasources data | `docs/architecture.md#preset-catalogue`, `docs/development.md#snapshot-files` |
| CI, weekly drift run, releases | `docs/development.md` |
| MCP SDK registration forms | `docs/architecture.md#mcp-sdk-conventions` |
| A tool's inputs, outputs or docs | `docs/development.md#keeping-docs-in-sync`, `docs/development.md#guard-tests` |

## Workflow

When a change is done, open a pull request; don't commit on `main`. Branch from `origin/main`, and right before pushing run `git fetch origin && git rebase origin/main` (main moves while you work; when resolving conflicts in ADR or doc references, keep both sides). Then push the branch and open the PR with `gh pr create`.

## Docs

- Docs are part of the feature: change them in the same commit as the code.
- The docs-sync test enforces README rows, `docs/tools.md` sections and the `write_config` contract strings.
- Which file to update for which change: `docs/development.md#keeping-docs-in-sync`.
- Re-read the README example session whenever a tool it uses changes.

## Roadmap

Post-v1 ideas are tracked as GitHub issues and summarised in `docs/roadmap.md`.
Don't grow the tool surface without a tracked decision.
The working file the roadmap interview reads and writes is the gitignored `.planning/ROADMAP.md`.
