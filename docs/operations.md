# Operational notes

Timeouts, caps, escape hatches, and runtime behavior that power users need to know.

## `preview_custom_manager` caps & timeouts

**Walk vs match caps (two separate budgets).** `preview_custom_manager` exposes two safety caps so the warning text can name which one tripped:

- `maxFilesWalked` (default 2000) — bounds the directory walk before any `managerFilePatterns` testing.
- `maxFilesMatched` (default 500) — bounds the result set after `managerFilePatterns` is applied.

(`managerFilePatterns` is the input name; the older `fileMatch` name is still accepted as a deprecated alias and converted to `/…/`-wrapped `managerFilePatterns` entries.)

Splitting the two lets the warning text say which one to raise — a single combined cap couldn't tell the user whether to narrow `managerFilePatterns` or widen the walk.

**File size cap.** `maxFileBytes` (default 5 MiB) — each matched file is `stat`'d before reading; anything larger is skipped with a warning. A stray lockfile, generated artifact, or SQL dump caught by a loose `managerFilePatterns` entry can't OOM the server.

**Per-file output cap.** `maxHitsPerFile` (default 100) bounds output size separately from input size.

**Regex / JSONata timeout.** `matchTimeoutMs` (default 2 s) — every user-supplied regex and every JSONata expression runs inside a `worker_threads` worker with this wall-clock budget. Pathological patterns (catastrophic backtracking like `^(a+)+b$` against `aaaa…c`, or runaway JSONata) would otherwise pin the MCP server's event loop indefinitely. On timeout the worker is terminated and a warning is appended identifying which `managerFilePatterns[i]` or `matchStrings[i]` was aborted (e.g. `managerFilePatterns[i] /…/ exceeded …`), so the user can simplify the pattern or raise the budget. The budget clocks the work itself: it starts when the worker thread comes online, so `worker_threads` spin-up and module compilation are not charged against it — a trivial pattern won't spuriously time out from bootstrap latency on a slow host, even at a tight `matchTimeoutMs`.

**`.gitignore` honoring.** The walk honors `.gitignore` (including nested `.gitignore`s and `.git/info/exclude`), so generated/vendored directories like `dist/`, `.next/`, `target/`, `__pycache__/` don't crowd out real hits against the `maxFilesWalked` cap. `node_modules/` and `.git/` are always skipped as a safety net even when no `.gitignore` is present.

## `suggest_presets` caps

`suggest_presets` is pure in-process CPU work with no spawn, no network, and no untrusted regex execution, so it needs no worker or timeout — but it does index a user-supplied local directory and emit bounded output.

- **Built-in corpus.** The committed catalogue (`src/data/presets.generated.ts`) is built into a searchable corpus once per process and memoized; subsequent calls reuse it.
- **Local-repo scan.** `maxFilesIndexed` (default 2000) bounds how many preset files are scanned in `presetsPath`; `maxPresetsIndexed` (default 500) bounds how many are actually indexed. The scan is flat (no subdirectory recursion) and only `*.json` / `*.json5` files are considered. Hitting either cap appends a `warnings` entry; a file that fails to read or parse becomes a warning and is skipped rather than aborting the call.
- **Result size.** `limit` (default 10) caps matches returned per corpus (`builtIn` and `local` separately); `minScore` (default 0.12) trims the weak tail. `includeBody` is **false** by default, so matched preset bodies are not inlined unless asked — fetch `renovate://preset/{name}` for a body instead. `query` is capped at 2048 bytes by the input schema.
- **Draft.** Assembled in-process from the curated facet taxonomy and returned unvalidated; the tool never spawns the validator. Emitted only when coverage is not strong or ≥2 facets are recognized, and suppressible with `includeDraft: false`.

## `resolve_config` / `explain_config` merge worker

Preset *expansion* is in-process and instant, but the *merge* of expanded presets runs Renovate's real `mergeChildConfig` inside a `worker_threads` worker (so the main process never imports `renovate`). A config that merges fewer than two sources — no `extends`, or a single preset with no own keys — skips the worker entirely. When the worker does run, the first call pays a one-time cold start (~1-3 s) loading Renovate's module graph and manager registry via `getOptions()`; the worker is terminated after each call.

**Timeout / fallback.** The worker has a 30 s wall-clock budget (`WorkerTimeoutError`). On timeout — or any worker failure, including a missing or corrupt bundled `renovate` — both tools **fall back** to a simplified in-process merge (arrays concat, objects merge, scalars overwrite), append a `warnings` entry naming the cause, and report `mergeQuality: "preview"` instead of `"faithful"`. A merge-worker problem never hard-fails the call.

## `test_package_rules` / `annotate_dry_run` / `explain_dependency` packageRules worker

Rule *matching* runs Renovate's real `packageRules` matchers inside a `worker_threads` worker (so the main process never imports `renovate`). All dependency contexts are evaluated in a **single round-trip** — `annotate_dry_run` batches every update from the report into one worker call (`explain_dependency` does the same for every hit of the requested dependency, and skips the worker entirely when no config source is given), so a 50-update report still pays only one cold start (~1-3 s, loading Renovate's matcher registry + versioning subsystem); the worker is terminated after each call. A call with no `packageRules` skips the worker entirely — except `test_package_rules`, which always needs the worker for its `rendered` names (that adds Renovate's branch-name generator and option defaults to the cold load, a few milliseconds).

**Timeout / fallback.** The worker has a 30 s wall-clock budget (`WorkerTimeoutError`). On timeout — or any worker failure, including a missing or corrupt bundled `renovate` — both tools **fall back** to an approximate in-process glob-only matcher (only `matchPackageNames` / `matchDepNames` / `matchManagers` / `matchDatasources` / `matchFileNames` / `matchCategories`; rules using any other matcher are reported as unevaluatable), append a `warnings` entry, and report `matchQuality: "preview"` instead of `"faithful"`. A worker problem never hard-fails the call. `matchConfidence` is always unevaluatable offline (it needs the merge-confidence API), and matchers needing post-lookup data the caller didn't supply are reported as unevaluatable, never as silent non-matches.

## `explain_schedule` schedule worker

Schedule evaluation runs Renovate's real schedule validator and matcher inside a `worker_threads` worker (so the main process never imports `renovate`). One round-trip per call: the worker probes every local hour over a fixed **366-day horizon** (one full year, so an annual schedule shows up at least once) and stops as soon as `count` windows are found, so a weekly schedule with the default `count` of 5 costs a few hundred probes; a sparse or never-firing schedule walks the whole horizon (well under 5 s, cron entries being the slower kind because `cronMatches` re-parses per probe). Cold start is the same ~1-3 s as the other workers; the worker is terminated after each call.

**Timeout / no fallback.** The worker has the shared 30 s wall-clock budget (`WorkerTimeoutError`). On timeout — or any worker failure, including a missing or corrupt bundled `renovate` — the tool returns `isError` (`explain_schedule failed: …`). Unlike the merge and packageRules workers there is **no** approximate in-process fallback: nothing outside the worker can evaluate a later-text schedule, and a guessed window would be worse than none.

## `check_setup` bundled-binary fast path

Each Renovate CLI binary is `node node_modules/renovate/dist/<cli>.js`, and a cold `--version` spawn loads Renovate's full ESM graph (~2 s per binary). Two of those at every MCP session start used to dominate cold-start latency and could blow past clients' `initialize` timeout.

When the binary resolves via the bundled path (the default install), `check_setup` reads the version directly from `node_modules/renovate/package.json` — no spawn — bringing the probe to a few milliseconds. The `RENOVATE_BIN` / `RENOVATE_CONFIG_VALIDATOR_BIN` env overrides keep the spawn-based check (a user pointing those at a custom binary wants real proof of life).

**Side effect:** runtime warnings derived from `--version` stderr (e.g. RE2 dlopen failure) no longer appear in the startup banner for the bundled path; they still fire on the first actual tool call, so users see the warning on first use rather than at session start.

**Endpoint probe timeout.** The separate `repoPath` endpoint-reachability probe (see [Tool reference — check_setup](tools.md#check_setup)) gives up and reports the endpoint unreachable after 3 s.

## RE2 runtime degradation

`check_setup` and the shell-out tools (`validate_config`, `write_config`, `dry_run`) detect when Renovate's bundled `re2` native module fails to load — typically after a Node major-version upgrade leaves a prebuilt `re2.node` compiled against the old ABI.

When the WARN appears in Renovate's stderr, the tool response carries a `warnings: [{ kind: "re2-unusable", … }]` entry alongside its normal output, and `check_setup` aggregates the same warning into `SetupStatus.warnings` plus the startup `instructions` banner. Renovate keeps running on JavaScript `RegExp` so calls don't fail, but regex-heavy operations (custom managers, validation, lookups) are noticeably slower.

The fix hint is to reinstall renovate-mcp (which reinstalls the bundled `renovate` and rebuilds its native deps), or run `npm rebuild re2` inside the renovate-mcp install's `node_modules/renovate`. This is passive detection only — the server doesn't rebuild anything itself.

## `dry_run` — `ok` semantics and benign-noise filtering

`dry_run` returns a top-level `ok` boolean that is `false` whenever the CLI exited non-zero OR the structured report contains a validation/error-level problem (`level >= 50`, i.e. bunyan ERROR/FATAL, `message === "config-validation"`, or a non-empty `validationError` field). Renovate frequently writes exit-code 0 alongside report-level failures — trusting the exit code alone hides runs that did nothing. WARN-level (`level: 40`) report problems stay visible in the returned report but do not fail the run.

Two specific kinds of in-report problems are **filtered out** of `reportErrors` because they describe benign degradation rather than a failed run:

1. **The bundled RE2 native module failing to load** — Renovate falls back to JS `RegExp` and keeps running. Still surfaced under `warnings`.
2. **Renovate's own `Unsupported node environment` notice** — the run still produces a usable report. Surfaced under a separate `environmentWarnings[]` array.

For the nodeEnv case, `ok` also stays `true` even when Renovate exits non-zero, because the report is intact.

## `dry_run` — timeouts and output capture

**Timeout.** `timeoutMs` defaults to 5 minutes (300 000 ms) and is capped at 15 minutes. On overrun the Renovate child is killed together with its whole process group (`git`, package-manager helpers) and the tool returns an `isError` that says `timed out after` and points at `timeoutMs` — never the missing-binary error, which is reserved for spawn failures. A cancelled call is answered with `dry_run cancelled.`, and a failure before Renovate is spawned (for example an unwritable temp directory) with `dry_run failed: <reason>` — neither points at `check_setup`. If the MCP server itself exits, or receives `SIGINT` / `SIGTERM`, while a run is in flight, the live Renovate process group is killed on the way out rather than left orphaned. When the client cancels a `dry_run` call (`notifications/cancelled`), the same process-group kill runs at once (and any running preset-flattening worker is terminated), and the temp report, host-rules directory and repo copy are removed. `validate_config` / `write_config` have a 30 s validator budget with the same timeout-vs-missing distinction. `RENOVATE_MCP_VALIDATOR_TIMEOUT_MS` overrides the 30 s `renovate-config-validator` budget; intended for tests.

**Capture cap.** The child's stdout and stderr are each capped at 4 MiB in memory; beyond that only the tail is kept (line observers driving progress notifications still see every line). When the cap was hit the `dry_run` result carries `outputTruncated: true`. `logTail` (last 40 non-empty lines, secrets scrubbed) is included whenever the exit code is non-zero or no report was produced.

## `dry_run` — local presets in local mode

`dry_run` defaults to `--platform=local` so no host token is required, but that mode can't resolve `local>` presets. Instead of failing with an opaque `config-validation`, local runs in every `dryRunMode` flatten them first: Renovate's own preset resolver runs in a worker, the result is written into a temporary copy of the repository, and Renovate runs there (details and refusals: [`dry_run` — local presets in local mode](tools.md#dry_run)). A draft config passed as `configContent` uses the same copy, flattened or not, so everything below applies to draft runs too.

Caps on the copy, checked against the file listing and an `lstat` byte sum before anything is copied: **50,000 files** (`REPO_COPY_MAX_FILES`) and **512 MiB** (`REPO_COPY_MAX_BYTES`), both in `src/lib/inputLimits.ts`. A repository over either cap is refused before the run, for a draft run as for a flattening one. The route of the local presets and `RENOVATE_MCP_HOST_TOKENS` are checked before the copy is made, so those refusals cost no copy; a preset that cannot be fetched is only found after it. A failed copy is removed once every in-flight file operation has stopped. A non-git directory is copied whole, so a checked-out `node_modules` counts towards both caps; a git repository only copies tracked files, so untracked or gitignored files Renovate would read from disk (a local `.npmrc`) are missing from the run. Copies use copy-on-write clones where the filesystem supports them.

Timing: the resolver worker gets its own `timeoutMs` budget before Renovate starts, and pays a cold load of Renovate's resolver and validator (a few seconds) plus the preset fetches.

## Platform-source precedence is visible to callers

Resolution is `platform` input → `RENOVATE_PLATFORM` env → `local`, and the response echoes which step won via `platformSource: "input" | "env" | "default"` (`"service"` in service mode, which always runs `local`) and `effectivePlatform`. Both preflight error messages (missing `repository`, missing token for a remote platform) carry an origin tag so a surprising `gitlab` value can be traced without reading source.

When `platform` is unset and the env fallback yields a non-local platform, an advisory entry is appended to `warnings` reminding the caller they can pass `platform: 'local'` to override.

## Large-report escape hatch

MCP harnesses truncate tool responses at modest sizes (≈75 KB on Claude Desktop), and a real Renovate report easily exceeds that.

`dry_run` accepts `reportOutputPath` (absolute path inside an existing directory, and not existing yet itself — both are checked before Renovate is spawned; the full report is created there with `O_EXCL` and mode 0600 — a pre-existing file or symlink is refused with `already exists`, never overwritten), which collapses `summary.report` to `{ reportPath, repoCount, updateCount }` so nothing per-repo stays inline.

`dry_run_diff` accepts each input as either an inline report or `{ reportPath: … }`, so the iterative workflow becomes:

```
dry_run({ reportOutputPath: "/tmp/before.json" })
# tweak config
dry_run({ reportOutputPath: "/tmp/after.json" })
dry_run_diff({ before: { reportPath: "/tmp/before.json" }, after: { reportPath: "/tmp/after.json" } })
```

`warnings` / `problems` / `reportErrors` / `environmentWarnings` always stay inline — those are the actionable bits.

In both modes, `reportScope: "updates"` and `packageFiles` shrink the inline report without a file ([Tools — `dry_run`, Narrowing the report](tools.md#dry_run)). The service has no `reportOutputPath`: there, a result over `RENOVATE_MCP_MAX_REPORT_BYTES` (default 64,000) is narrowed to the dependencies with updates and then to an index of package files ([ADR-0014](adrs/0014-service-mode-large-dry-run-reports.md)). Raise it only as far as every client of the service accepts; the default sits below the ≈75 KB above. The upper bound is 10,000,000, the cap on a report passed back inline.

## Service mode

- **Busy refusals.** Repository fetches (`RENOVATE_MCP_MAX_CONCURRENT_FETCHES`, default 4) and dry runs (`RENOVATE_MCP_MAX_CONCURRENT_RUNS`, default 2) are limited, not queued. A call over a limit gets an `isError` at once: `Service is busy: <n> repository fetches are already in flight. Retry shortly.` or `Service is busy: <n> dry runs are already in flight. Retry shortly.` A `dry_run` holds its run slot from before the fetch until the clone is removed. A `check_setup` probe (`probe: true`) holds a fetch slot for its `git ls-remote`; when none is free it reports the busy message as `repo.error` instead of failing the call.
- **Fetch timeout.** A clone gets 120 s (`FETCH_TIMEOUT_MS` in `src/lib/repoFetch.ts`); on overrun the call returns ``Fetching `<repo>` timed out after 120 s.`` and the temporary directory is removed. A client that disconnects mid-fetch cancels it.
- **Inline-report limit.** Reports are inline only. The request body cap is twice `REPORT_JSON_MAX_BYTES` (10 MB) plus 1 MiB, since `dry_run_diff` carries two reports; over it, 413. There is no `reportOutputPath` in service mode: a `dry_run` result over `RENOVATE_MCP_MAX_REPORT_BYTES` is narrowed, and in the end replaced by an index of package files ([above](#large-report-escape-hatch)). A report from a real run that is too large to pass inline stays a stdio job (`reportPath`, `logPath`).
- **Tool-call log.** Every tool call that reaches a tool writes one stderr line: `[renovate-mcp] tool=<tool> repo=<repo or -> ms=<n> outcome=<ok|error|threw>`. `outcome` is `ok`, `error` (an `isError` result) or `threw` (the handler threw). `repo` appears only when the input passes the repository-name validation, otherwise `-`. No other input content is logged. A call rejected by input-schema validation never reaches a tool and produces no line.

- **Pull requests.** Only with `RENOVATE_MCP_WRITE_TOKEN`. Each request `write_config` opens or updates writes one more stderr line: `[renovate-mcp] pull_request action=<opened|updated> repo=<repo> branch=<branch> commit=<sha> url=<url or ->`. That line is the audit trail: the service has no per-user identity, so the forge shows the token's identity as the author. The local git steps get 30 s each, the look at the service's existing branch 30 s plus up to 60 s to fetch it, the push 60 s, each API request 30 s; none of these are counted against the fetch limit. git's own output on a failed commit or push is logged (token scrubbed) and never returned.

- **OAuth sign-ins.** Only with `RENOVATE_MCP_OAUTH_PROVIDER`. Each sign-in through `/oauth/callback` writes one stderr line: `[renovate-mcp] oauth event=<sign_in|sign_in_refused|sign_in_failed> user=<name or -> [detail="…"]`. `user` is the verified email or subject for OIDC and the login for GitHub; `sign_in_refused` means the person signed in upstream but is not on `RENOVATE_MCP_OAUTH_ALLOWED_USERS`; `sign_in_failed` carries the reason (the identity provider unreachable or answering an error, a nonce or audience mismatch). Token requests and `/mcp` calls with an OAuth token log nothing extra; the tool-call line above stays the same. Upstream requests get 15 s each.

**Reading the log.** `[renovate-mcp] tool=dry_run repo=acme/app ms=84213 outcome=error` is one finished call: a long `ms` with `outcome=error` on `dry_run` is usually the 5-minute default timeout or a failed fetch; `outcome=threw` is a bug worth a report. A busy refusal is an `isError` result, so it logs `outcome=error` with a short `ms`.

**Tuning the busy refusals.** Raise `RENOVATE_MCP_MAX_CONCURRENT_RUNS` (chart: `config.maxConcurrentRuns`) and `RENOVATE_MCP_MAX_CONCURRENT_FETCHES` (`config.maxConcurrentFetches`) only together with CPU, memory and `/tmp` size: the caps apply per replica, and replicas need no sticky routing, so adding replicas is the other way to add capacity.

**A failed `write_config`** names its stage in `reason`. `push-failed`: check that the write token can push to that repository and that no push rule rejects the commit author (`RENOVATE_MCP_GIT_AUTHOR`); the stderr line above the tool-call line has git's message. `pull-request-failed`: the hint carries the platform's status and message (a 403 or 404 is the token's pull-request permission, which must cover reading and opening). When it says nothing was pushed, the lookup for an open request failed. Otherwise the request could not be opened: a branch this call created was deleted again unless `branchRemoved` is `false`, and a branch from an earlier call stays, so the next call can open the request from it. `branch-modified`: the service's branch (`renovate-mcp/config-<base>`) has a commit by someone else, or its open request targets another base branch. Merge or close that request and delete the branch, then call again. The same answer follows a change of `RENOVATE_MCP_GIT_AUTHOR`, because the committer email is how the service recognises its own commit. A client that disconnects during the push cancels it; once the push is through, the pull request is opened or updated regardless.

**A fetch failure** means the service could not clone `repo` at `ref`: the repository or ref does not exist or the shared token cannot read it, the repository is not on the allowlist (refused before any network call), it is over the 50,000 file or 512 MiB cap, or the 120 s timeout hit. The message names the repository, never a server path. Check the token's scope first.

**Sizing.** Each `dry_run` is one Renovate process plus a clone of the repository in `/tmp`, held until the call ends. Size memory for `maxConcurrentRuns` Renovate processes, and `/tmp` (`tmp.sizeLimit`, default 2Gi) for the largest allowlisted repositories cloned at the same time. The 50,000-file / 512 MiB cap (`REPO_COPY_MAX_BYTES`) is checked after the clone finishes, so an oversize repository is written to `/tmp` in full (for up to the 120 s fetch timeout) before it is refused. The fetch slot is released when the clone returns, so tools that do not take a run slot hold their clone beyond the fetch cap. A `dry_run` with `configContent` or `local>` presets makes a second working copy, so it holds two. Exceeding `tmp.sizeLimit` evicts the pod and every in-flight call dies. With Docker, `--tmpfs` is RAM-backed, so `/tmp` counts against memory.

## Progress notifications

`dry_run` emits MCP progress notifications only when the caller's `tools/call` includes `_meta.progressToken` — no-op otherwise, so legacy clients see zero overhead. A 5-second heartbeat ticks while the child runs; each tick's message is best-effort enriched with the latest Renovate JSON-log `msg` seen on stdout. Notifications are also emitted at start and completion. We deliberately don't couple to Renovate's log schema beyond reading `msg`, since that schema isn't a stable API.
