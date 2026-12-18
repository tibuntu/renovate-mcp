# 0013. No remote-platform dry runs in service mode

**Date:** 2026-12-16

**Status:** Accepted. Settles a follow-up of [ADR-0010](0010-service-mode-and-its-trust-model.md): "`dry_run` is local-only" is now a decision, not a deferral.

## Context

Service-mode `dry_run` runs `--platform=local` on the fetched copy ([ADR-0010](0010-service-mode-and-its-trust-model.md)). Renovate stops such a run at lookup, so the report has no `branches` and none of the verdicts Renovate records there (`pending`, `needs-approval`, `not-scheduled`, …). [#549](https://github.com/tibuntu/renovate-mcp/issues/549) asked for a run against the home platform instead, with this sketch: apply the allowlist to the repository argument Renovate receives, run with the shared token, and document that the token's scope is the boundary.

The allowlist part is simple. `repo` is checked before anything else happens, and the same name can be handed to Renovate. The run itself is the problem. Checked against Renovate 45.12.1, the version installed when this was written:

- **Verdicts need a `full` run.** Renovate processes branches only when `dryRun` is neither `extract` nor `lookup` (`lib/workers/repository/index.ts`). A remote run at `lookup` reports no branches either.
- **A `full` dry run still updates artifacts.** `processBranch` returns the early verdicts first. A branch that is due goes on to `getUpdatedPackageFiles`, `getAdditionalFiles` and `executePostUpgradeCommands`, and none of them looks at `dryRun`. Only the commit, the push and the platform writes do. So the run starts the package managers it finds on `PATH` (the image ships `npm`) and, for some managers, a script from the repository.
- **No switch closes that from outside the repository.**
  - `allowedCommands` and `allowedUnsafeExecutions` are global-only and empty by default. The second covers five named cases (`gradleWrapper`, `bazelModDeps`, `goGenerate`, `mise`, `pixi`). The Maven wrapper update runs the repository's own `./mvnw` and is not one of them.
  - `skipArtifactsUpdate` skips the artifact step, and the global `force` object is meant to pin an option. But a repository config that sets `force` itself only gets a validation warning and then wins the merge: `{"force": {"skipArtifactsUpdate": false}}` in `renovate.json` turns the step back on. Tested with `migrateAndValidate` and `mergeChildConfig`.
- **Renovate clones the repository itself**, not through `src/lib/repoFetch.ts`. Symlinks are checked out as symlinks, and Renovate's file reads check the path string, not where a link leads. A manager that reads a file next to a manifest (an `.npmrc`, a lock file) follows it.

Code started from repository content runs as the service's user, next to everything the service holds. It can read the Renovate child's environment and host-rules file (the read tokens) and the server process (the bearer token and the write token: deleting a variable from `process.env` does not remove it from `/proc/<pid>/environ`).

That is the case ADR-0010 excludes. Its consequences name the property ("no package-manager tooling runs on fetched content"), and `test/unit/localPlatformDryRunDrift.test.ts` pins the Renovate behaviour it rests on.

## Considered Options

### Option 1: The sketch. A remote `full` run with the shared token

Delivers the verdicts with a small change.

**Cons:** whoever can push to an allowlisted repository can run code in the service and read every credential it holds. The allowlist and the token's scope bound which repositories are read; they do not bound what a repository's content does once Renovate executes it. Rejected.

### Option 2: A remote `full` run with execution switched off through Renovate's options

Force `skipArtifactsUpdate`, keep `allowedCommands` and `allowedUnsafeExecutions` empty, give the child a `PATH` without package managers.

**Cons:** each layer has a known gap (above), and a reduced `PATH` does not stop `./mvnw`, which the shell runs by path. The set of commands Renovate starts changes with its releases, and the weekly drift run adopts them. A boundary that needs an audit of every command Renovate can start, repeated per release, is not a boundary. Rejected.

### Option 3: An operator opt-in that accepts the execution

Like the write token ([ADR-0012](0012-service-mode-pull-requests.md)): off by default, on with a variable and a trust statement.

**Cons:** the statement would be "whoever can push to an allowlisted repository can read every credential the service holds". The write token's statement has a control behind it (a person reviews the pull request); this one has none. The gain is the verdicts, and those can be had another way (below). Rejected.

### Option 4: A remote run capped at `lookup`

No artifact step runs.

**Cons:** no branches, so no verdicts: it does not answer the request. Renovate's own clone, with its symlinks, remains. Rejected.

### Option 5: Stay local-only (chosen)

## Decision

**Service-mode `dry_run` stays `--platform=local`. No remote-platform run is offered there, with or without an opt-in.**

- No input and no variable selects a remote run in service mode. `platform`, `repository`, `baseBranches` and `readConfigFromBaseBranch` stay out of the service schema; the guard test keeps them out.
- **Branch verdicts come from a report made elsewhere.** A stdio `dry_run` with `platform: github` / `gitlab` runs under the user's own token on the user's own machine, and the Renovate bot's own run can write a report (`reportType`). `explain_dependency`, `annotate_dry_run` and `dry_run_diff` take either inline as `report` in service mode.
- **Revisit when a run can be isolated.** That means a boundary per run inside which repository content executes with nothing in reach but the read token that run needs: not the server process, not the other tokens, not the service's network position. Or a Renovate dry run that provably starts no command and that a drift test can pin, as the local cap is pinned today.

## Consequences

**Easier:**
- The trust model of ADR-0010 and ADR-0012 is unchanged. Nothing new to configure, deploy or review.
- The rule for later proposals is short: nothing in service mode may execute fetched content.

**Harder:**
- A user who has only the service gets no branch verdict from it. They need a report from a real run or from a stdio remote dry run, and have to pass it inline.

**Tradeoffs accepted:**
- The findings are tied to one Renovate version. They are reasons not to build something, so nothing breaks when Renovate changes; the decision is revisited on the conditions above, not on every release.
- `/proc/<pid>/environ` keeps the write token readable for a process of the same user after the variable is deleted. Nothing in service mode runs fetched content, so no such process exists. It is one more reason to keep it that way.

**Follow-ups (completed with this decision):**
- `CLAUDE.md`, `docs/security.md`, `docs/deployment.md`, `docs/tools.md` and `docs/roadmap.md` updated; ADR-0010's status line points here.
