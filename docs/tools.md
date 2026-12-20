# Tool reference

Detailed reference for every tool and resource exposed by `renovate-mcp`. The [README](../README.md) has a one-line summary table; this file holds the full prose.

## Tools

- [`check_setup`](#check_setup)
- [`get_version`](#get_version)
- [`read_config`](#read_config)
- [`suggest_presets`](#suggest_presets)
- [`resolve_config`](#resolve_config)
- [`explain_config`](#explain_config)
- [`preview_custom_manager`](#preview_custom_manager)
- [`validate_config`](#validate_config)
- [`lint_config`](#lint_config)
- [`dry_run`](#dry_run)
- [`dry_run_diff`](#dry_run_diff)
- [`resolve_config_diff`](#resolve_config_diff)
- [`test_package_rules`](#test_package_rules)
- [`annotate_dry_run`](#annotate_dry_run)
- [`explain_dependency`](#explain_dependency)
- [`explain_schedule`](#explain_schedule)
- [`explain_paths`](#explain_paths)
- [`migrate_config`](#migrate_config)
- [`write_config`](#write_config)

## Resources

- [`renovate://presets`](#renovatepresets)
- [`renovate://presets/{namespace}`](#renovatepresetsnamespace)
- [`renovate://preset/{name}`](#renovatepresetname)
- [`renovate://options`](#renovateoptions)
- [`renovate://option/{name}`](#renovateoptionname)
- [`renovate://managers`](#renovatemanagers)
- [`renovate://datasources`](#renovatedatasources)

## Prompt index

- [`design-renovate-config`](#design-renovate-config)
- [`debug-package-rule`](#debug-package-rule)
- [`author-custom-manager`](#author-custom-manager)
- [`onboard-repo`](#onboard-repo)
- [`check-config-after-upgrade`](#check-config-after-upgrade)

## Common input rules

Rules every tool applies the same way (implemented once in `src/lib/toolInputs.ts`):

- **`repoPath` must be an absolute path to an existing directory.** A relative path, a nonexistent path, or a file returns `isError` with `repoPath must be an absolute path to an existing directory (got: <value>)` before the tool does anything else. No tool creates a missing `repoPath`. (`check_setup` is the one exception: a diagnostic never returns `isError`.)
- **A config source is `repoPath` or `configContent`, never both.** The tools that read a config this way (`resolve_config`, `explain_config`, each side of `resolve_config_diff`, `test_package_rules`, `annotate_dry_run`, `explain_dependency`) return `isError` for both inputs together (`Pass either repoPath or configContent, not both.`), for neither (`Provide either repoPath or configContent.`), and for a repo with no Renovate config (`No Renovate configuration found in <repoPath>.`). `resolve_config_diff` prefixes the failing side (`before: …` / `after: …`). `read_config` is the exception on the last point: there, no config is an ordinary result that points at `write_config`.
- **`configPath` / `configContent`: exactly one, and the path must be absolute.** `validate_config`, `lint_config` and `migrate_config` share one loader: passing both, or neither, is `isError` with ``Pass exactly one of `configPath` or `configContent`.`` (presence counts, so `configPath: ""` next to `configContent` is "both"), and a relative `configPath` is `` `configPath` must be an absolute path. `` `lint_config` and `migrate_config` then parse the file as JSON, JSONC or JSON5: unreadable or unparseable is `Could not read or parse config at <path>: <reason>`, and a file that is not a JSON object is `Config at <path> must be a JSON object.` `validate_config` hands the path to the validator, so it applies only the first two checks (plus its data-format rule).
- **A path input and its inline twin are never passed together.** The same rule covers the report of `annotate_dry_run` and `explain_dependency` (`reportPath` / `report` / `logPath`): two at once is `isError` with `Pass either <a> or <b>, not both.` (all three: `Pass only one of report, reportPath or logPath.`); none keeps each tool's existing `Provide either …` message. `dry_run_diff` takes the same three per side, as the `{ reportPath }` / `{ logPath }` / inline union.
- **A `logPath` is a Renovate debug log, read as a report.** The file must be JSON lines from `LOG_LEVEL=debug LOG_FORMAT=json`; lines that are not JSON are skipped. A log with neither the `packageFiles with updates` nor the `branches info extended` line is `isError` naming both settings. See [`dry_run_diff`](#dry_run_diff) for what is read.
- **Every tool carries MCP annotations** (`readOnlyHint`, `destructiveHint`, `idempotentHint`, `openWorldHint`) so clients can decide which calls need a permission prompt. `write_config` is the only tool that writes (`readOnlyHint: false`, `destructiveHint: true`; in [service mode](#service-mode-a-pull-request) it is open-world as well, `openWorldHint: true`: it replaces the service's own earlier proposal on the host); every other tool is read-only and idempotent. Open-world (`openWorldHint: true`) are the tools that can reach the network under some input: `check_setup` (endpoint probe), `dry_run` (registries and the platform API), and the tools that accept `externalPresets` (`resolve_config`, `explain_config`, `resolve_config_diff`, `test_package_rules`, `annotate_dry_run`, `explain_paths`). The rest are offline — `validate_config`, `migrate_config` and `explain_schedule` spawn a local validator / worker but never touch the network.
- **Some tools also return structured output.** `lint_config` and `explain_schedule` declare an MCP `outputSchema` in `tools/list` and return their result as `structuredContent` that matches it, so clients with structured-output support can read the result without parsing text. The same document also comes back as an indented JSON text block, so clients without that support see no change. Error results (`isError: true`) are text only and are not checked against the schema. The other tools return text only for now.
- **Symlinked config targets are written through.** When the file `write_config` targets is a symlink, the write lands on the link's real path — the link survives and the file it points at changes (a dangling link, whose target does not exist, is replaced by a regular file instead). The escape check runs against that real path, so a link pointing outside `repoPath` is refused with `filename escapes repoPath` and nothing is written. Format decisions — the `package.json` nested round-trip and the `.json5` refusal — follow the requested `filename`, not the link's real name.

---

## Service mode

`renovate-mcp serve` runs the same server over HTTP as a shared service (see [Deployment](deployment.md)). The tools are the same, with these input changes; anything not listed is unchanged. `write_config` is offered only when the operator has set a write token (`RENOVATE_MCP_WRITE_TOKEN`), and then it opens a pull request instead of writing a file: see [`write_config` — service mode](#service-mode-a-pull-request).

| Input (stdio) | Service mode |
|---|---|
| `repoPath` | replaced by `repo` (`owner/repo`, nested groups allowed) and optional `ref` (branch or tag; default branch otherwise) |
| `configPath`, `reportPath`, `logPath`, `reportOutputPath` | removed. Configs come as `configContent`, reports as inline `report` |
| `annotate_dry_run`, `explain_dependency`, `dry_run_diff` | reports are inline only. A report shaped like a pointer (`{ reportPath }`, or a summary whose `report` is one) is treated as report data and no file is read. `annotate_dry_run` and `explain_dependency` take the config from `configContent` or `repo` |
| `suggest_presets`' `presetsPath`, `maxFilesIndexed`, `maxPresetsIndexed` | removed. Service mode suggests from the built-in catalogue only, so the tool stays offline and in-process |
| `token`, `hostRules` | removed |
| `platform`, `endpoint`, `presetPlatform` | removed. Routing comes from the server env only |
| `dry_run`'s `repository`, `baseBranches`, `readConfigFromBaseBranch` | removed with remote runs, which service mode does not offer ([ADR-0013](adrs/0013-no-remote-dry-runs-in-service-mode.md)). `ref` covers "try the config on a feature branch" |
| `write_config`'s `force`, `confirmForce` | removed. `filename` is one of Renovate's config locations, and `title` / `body` describe the pull request |

A removed input is absent from the tool's schema, and a call that sends one anyway is rejected before anything is fetched. `repo` is fetched as a shallow clone of an allowlisted repository, and messages name the repository (`acme/app`), never a server path. `test_package_rules` keeps its `repository` input in both modes: it is the synthetic value `matchRepositories` is tested against, not the repository to read.

`check_setup` in service mode reports the service, not a repository: it takes an optional `repo` and an optional `probe`, fetches nothing unless `probe: true`, and prints no path and no token value. It returns one summary line, a blank line, then JSON: `mode: "service"`, `ok` (both Renovate binaries found), `renovate` and `renovateConfigValidator` (`found`, `version`), `git` (`found`, `version`), `platform`, `cloneHost` (the host of the clone URL), `allowlistSet`, `authRequired` (a bearer token or OAuth is required on `/mcp`), `oauth` (the OAuth sign-in provider, `oidc` or `github`, or `null` when OAuth is off), `pullRequests` (whether `write_config` is offered, that is, whether a write token is set), `tokensPresent` and `hostTokens` (names and presence only), `repo` when given (see below), and `hints` (for example `No token is set for github.com: only public repositories can be fetched.`). `command`, `source`, `envOverrides`, `renovateEndpoint` and `repoContext` are not part of it, and a `repoPath` input is rejected.

`repo` is `{ name, error }` for a malformed name, else `{ name, allowed }`. `allowed` is the allowlist's answer and nothing more: the allowlist is not an access boundary ([ADR-0010](adrs/0010-service-mode-and-its-trust-model.md)), so a repository can be allowed and still unreadable for the service's token, typically a private repository that the token (or a fine-grained GitHub token's repository selection) does not include. Without `probe`, an allowed repository gets a hint that says so.

`probe: true` (with an allowed `repo`) asks the clone host: one `git ls-remote` for `HEAD` through the same path as a fetch (name and allowlist checks first, the same token and git hardening, one of the `RENOVATE_MCP_MAX_CONCURRENT_FETCHES` slots, 30 s timeout), with no clone and nothing written. The result is added to `repo`:

| `repo` | Meaning |
|---|---|
| `{ name, allowed: true, readable: true }` | The token can read the repository; a fetch of the default branch will work. |
| `{ name, allowed: true, readable: true, empty: true }` | The token can read the repository, but it has no commits, so tools that fetch it still fail. A hint says so. |
| `{ name, allowed: true, readable: false, error }` | The host refused or has no such repository. `error` is the message a fetch returns, which does not say which. |
| `{ name, allowed: true, error }` | The probe could not answer: the service is busy, the probe timed out or was cancelled, or git could not be run. |

A repository that is malformed or not allowed is never probed, and `probe` without `repo` only adds a hint. The probe checks the default branch, not a `ref`.

The server instructions and the five workflow prompts (`design-renovate-config`, `debug-package-rule`, `author-custom-manager`, `onboard-repo`, `check-config-after-upgrade`) are rewritten for service mode: the prompts take `repo` (`owner/repo`) instead of `repoPath`, hand reports between tools as the inline `report` from the previous result, and end by asking the assistant to give the user the final config to commit, since the service cannot write files. On a service with a write token the last step is `write_config` instead, only after the user's explicit confirmation, and the instructions keep the `write_config` step, worded as a pull request. There is no startup banner in service mode; startup already refuses a broken install. Stdio instructions and prompts are unchanged.

`dry_run` in service mode is local-only: it always runs `--platform=local` on the fetched copy of `repo`, whatever `RENOVATE_PLATFORM` says (`platformSource: "service"`, no "Running as …" advisory). Renovate stops a local run at lookup, so `dryRunMode: "full"`, the default, behaves as `lookup` and the report has no `branches`. For branch verdicts (`pending`, `needs-approval`, …) pass a report from a real run inline to `explain_dependency`, `annotate_dry_run` or `dry_run_diff`: the Renovate bot's own report (`reportType`), or a stdio `dry_run` with `platform: github` / `gitlab`. `ref` is how to try a config that lives on a feature branch: the branch is fetched and Renovate reads its config from there. `configContent` runs a draft in a temporary copy of the clone, as in stdio. Env token host rules and the flattening of `local>` presets (routed from the clone's origin, which is the service's own clone URL) work as in a stdio local run. Each call holds one of `RENOVATE_MCP_MAX_CONCURRENT_RUNS` slots from before the fetch until the clone is removed; a call over the limit is refused at once with `Service is busy: <n> dry runs are already in flight. Retry shortly.` Server paths are replaced in every output, progress messages and `logTail` included: the clone and the temporary copy by the repo name, the report and host-rules files by `<temp file>`, the Renovate binary by `renovate`, and `RENOVATE_CACHE_DIR`, `RENOVATE_BASE_DIR`, `$HOME` and the temp dir by `<renovate-cache>`, `<renovate-base>`, `<home>` and `<tmp>` (as given and resolved; only whole paths, so `/tmpl`, `docker/tmp/Dockerfile` and `https://example.com/tmp/x` stay). The report is always inline, and the service stores none ([ADR-0014](adrs/0014-service-mode-large-dry-run-reports.md)). A result over `RENOVATE_MCP_MAX_REPORT_BYTES` (default 64,000 bytes of result text) is narrowed instead: with `reportScope: "all"` the report is first cut to `reportScope: "updates"` (the result says `reportScope: "updates"`), and if it is still over the limit, `report` is replaced by an index: `{ omitted: true, bytes, maxBytes, repoCount, depCount, updateCount, packageFileCount, packageFiles }`, where `packageFiles` lists up to 100 `{ manager, packageFile, deps, updates }`, most updates first. Either step adds a warning at the top of `warnings`, and neither changes `ok` or `isError`. Run `dry_run` again with `packageFiles` (and `reportScope: "updates"`) set from the index. `dry_run_diff`, `annotate_dry_run` and `explain_dependency` refuse an index with an `isError` that says so, rather than reading it as an empty report.

---

## `check_setup`

Report Renovate CLI + validator availability, versions, and install hints. Also runs at server startup. Never returns `isError`: an incomplete setup is a successful diagnosis, reported through `ok: false` and `hints`.

Surfaces a `platformContext` block with `RENOVATE_PLATFORM` / `RENOVATE_ENDPOINT` values, token-presence booleans, the `RENOVATE_MCP_HOST_TOKENS` entries as `hostTokens` (`matchHost`, `hostType`, `tokenEnv`, `present`), `hostTokensError` when that variable is malformed, the platform `dry_run` would pick when its input is unset, and notes about likely misconfigurations — so callers can verify env before invoking `dry_run`. Token values are never echoed; only variable names and presence booleans. When `RENOVATE_PLATFORM` is `github` / `gitlab`, the notes name the token `dry_run` would export as `RENOVATE_TOKEN` (the one bound to the API host: `RENOVATE_ENDPOINT`'s host, else api.github.com / gitlab.com), say when that per-platform token makes `RENOVATE_TOKEN` unused, or list the variables tried when none applies. A malformed `RENOVATE_MCP_HOST_TOKENS` and an entry whose variable is unset each get a note.

Compares the running Node version against the bundled Renovate's declared `engines.node` range and emits an actionable hint when they're incompatible — the same condition Renovate would otherwise log only as `Unsupported node environment` during a `dry_run`.

**Inputs:**

- `repoPath` (optional, string, max 4096 bytes) — absolute path to a repository root. When set, adds the `repoContext` block described below. A relative, missing or empty `repoPath` (or a file) adds the usual `repoPath must be an absolute path to an existing directory` message to `hints`, omits `repoContext`, and still runs the rest of the check.

### Optional `repoPath` — repo-aware diagnosis

Pass an absolute `repoPath` to add a `repoContext` block. Three signals are combined into actionable hints *before* the user runs `dry_run`:

1. **Git origin remote** — read directly from `.git/config` (no `git` spawn); a `.git` file, as in a worktree or submodule, is followed through its `gitdir:` line (and a worktree's `commondir`), but only into a git dir of the shape git writes (`…/.git`, `…/.git/worktrees/<name>`, `…/.git/modules/…`); any other target counts as no origin. Both SSH (`git@host:owner/repo.git`) and HTTPS (`https://host/owner/repo`) forms parse; nested GitLab subgroup paths are preserved. Credentials embedded in an `https://user:token@host/…` origin (or in an `endpoint` / `RENOVATE_ENDPOINT` URL) are shown as `<redacted>@` and never echoed. The host is classified as `github` (`github.com`), `gitlab` (`gitlab.com`), `bitbucket` (`bitbucket.org`), `gitea` (`gitea.com`), `forgejo` (`codeberg.org`, `code.forgejo.org`), or `self-hosted` with a best-effort flavor (`github` / `gitlab` / `gitea` / `forgejo` / `unknown` — never `bitbucket`, since a self-hosted Bitbucket is Server/Data Center with a different API).
2. **Repo config endpoint / platform** — uses the same discovery path as [`read_config`](#read_config) to locate `renovate.json` / `renovate.jsonc` / `renovate.json5` / etc., then pulls top-level `endpoint` and `platform` if present. Mismatches against the origin host land in `repoContext.inconsistencies`.
3. **Endpoint reachability** — best-effort HEAD (fallback GET on 405) against the resolved endpoint. Probe URL precedence: `config.endpoint` → `RENOVATE_ENDPOINT` → defaults derived from origin (`https://api.github.com`, `https://gitlab.com/api/v4/version`). Redirects are not followed (a 3xx counts as reachable), so the probe never leaves the host that passed the endpoint allowlist. Self-hosted with no configured endpoint deliberately skips the probe — the tool won't guess a path on a private host.

**Security invariant:** every probe URL goes through the same allowlist validator (`https://`-only, no userinfo, no RFC1918 / loopback / link-local / cloud-metadata addresses) used by `dry_run`, `resolve_config`, and `externalPresetFetcher`. Blocked URLs surface as a hint with `skipped: "endpoint-blocked"` and never reach `fetch`. The probe sends no credentials — it's a bare HEAD / GET with no `Authorization` header. See [Security & secrets — endpoint validation](security.md#endpoint-validation).

**Hint synthesis.** Examples of the hints the cross-reference can emit:

- Origin is `github.com` and no `GITHUB_TOKEN` / `RENOVATE_TOKEN` is set → "your github-actions deps will be skipped at `dry_run` time."
- Origin is `gitlab.com`, `bitbucket.org`, `gitea.com`, or `codeberg.org` (or a self-hosted `gitea.`/`forgejo.` host) and neither the matching `GITLAB_TOKEN` / `BITBUCKET_TOKEN` / `GITEA_TOKEN` / `FORGEJO_TOKEN` nor `RENOVATE_TOKEN` is set → names the var, the `resolve_config` `platform` value that routes `local>` presets through that host, and that `RENOVATE_TOKEN` only counts when `RENOVATE_PLATFORM` names that platform (a call's `platform` never binds it). A Forgejo origin other than `code.forgejo.org` (Codeberg, say) without an `endpoint` in the repo config additionally gets told to reference its presets as `local>` with `platform: "forgejo"` and `endpoint: "https://<host>/api/v1"`, since `forgejo>` always means `code.forgejo.org`.
- Origin is `github.com`, the default `dry_run` `platform: local` would be used, and no token is bound to api.github.com (no `GITHUB_TOKEN`, `GITHUB_COM_TOKEN` or matching `RENOVATE_MCP_HOST_TOKENS` entry) → github.com *datasource* lookups would run anonymously; when only `RENOVATE_TOKEN` is set, the hint adds that it is bound only to the `RENOVATE_PLATFORM` / `RENOVATE_ENDPOINT` host and that the origin never moves it, and points at the remedies (set `GITHUB_TOKEN` or `GITHUB_COM_TOKEN`, or `RENOVATE_PLATFORM=github` when `RENOVATE_TOKEN` is a github.com token). This reconciles the otherwise-confusing split between `repoContext.effectivePlatform` (origin-derived, can read `github`) and `platformContext.effectiveDryRunPlatform` (what `dry_run` actually defaults to: `local`). See [Security — `GITHUB_COM_TOKEN`](security.md#github_com_token--a-separate-role).
- Origin is a self-hosted GitLab / GitHub Enterprise / Gitea / Forgejo, its platform's token (`GITLAB_TOKEN`, …) is set, but nothing binds it to that host → says the token is bound to the public host (gitlab.com, …) and names the fixes: `RENOVATE_PLATFORM` + `RENOVATE_ENDPOINT` on the server (a `platform` + `endpoint` per call routes but never moves a token), or a `RENOVATE_MCP_HOST_TOKENS` entry for the host.
- Origin is `gitlab.example.com` (self-hosted) and no `endpoint` is configured → "set `endpoint` in renovate.json or `RENOVATE_ENDPOINT` in the MCP server's env."
- Origin and `config.endpoint` point at different hosts → recorded under `inconsistencies` (Renovate will use the config endpoint). So is a `RENOVATE_PLATFORM` that names another platform than the origin, unless the origin host could not be classified (then `RENOVATE_PLATFORM` is how the platform gets named).
- Endpoint probe failed → "If you're behind a VPN/proxy, `dry_run` will fail with the same network error."

Token-presence checks count the origin platform's own token or `RENOVATE_TOKEN`; the host binding itself lives in `src/lib/hostTokens.ts`, shared with the preset fetcher.

`repoContext` is omitted entirely when `repoPath` is unset, so the startup-time invocation in `src/index.ts` keeps its existing output shape. The new diagnosis never flips `ok` to `false` — that flag remains tied to binary availability.

See also: [Operational notes — `check_setup` bundled-binary fast path](operations.md#check_setup-bundled-binary-fast-path) and [Platform setup](platform-setup.md).

## `get_version`

Report the renovate-mcp server version and whether it's a released build (running from `node_modules`) or a local/dev build (typically launched via `command: node` against a checkout).

**Inputs:** none.

## `read_config`

Locate and parse a repo's Renovate config (`renovate.json`, `renovate.jsonc`, `renovate.json5`, the same under `.github/` and `.gitlab/`, `.renovaterc*`, `package.json#renovate`) in priority order, mirroring Renovate's own discovery order when no platform is set (Renovate's per-platform directories such as `.forgejo/` are not searched). A `.jsonc` file reports `format: "json"`. JSON, JSONC (comments, trailing commas) and JSON5 are accepted for every candidate filename, matching Renovate's own parser. A 0-byte config file reads as `{}`; a string `package.json#renovate` reads as `{ "extends": [<string>] }`, as in Renovate; a `package.json` that isn't valid JSON is treated as holding no config, as are other non-object `renovate` values.

**Inputs:**

- `repoPath` (required, string, max 4096 bytes) — absolute path to the repository root; see [Common input rules](#common-input-rules).

## `suggest_presets`

Search Renovate presets by natural-language intent. Offline, native — no `renovate` invocation, no CLI, no network. Bridges the gap between browsing the `renovate://presets` resource family (which addresses presets by a known name/namespace) and authoring a config: here you describe *what you want* and get ranked candidates plus, when useful, a draft.

**Inputs:**

- `query` (required) — the intent, in natural language (e.g. `"automerge patch and minor updates and group my dev dependencies"`).
- `presetsPath` (optional) — absolute path to a local presets repo to index alongside the built-in catalogue. Flat `*.json` / `*.json5` files, one preset per file; name = filename without extension, namespace = `"local"`, description = top-level `description` → first `packageRules[].description` → `null`. Subdirectories are not recursed. Parsed with JSON5 (so `{{argN}}`-parameterized presets index fine); a malformed file becomes a warning, never a crash.
- `namespace` (optional) — restrict matches to one namespace (`config`, `group`, `schedule`, … or `local`).
- `limit` (optional, default 10) — max matches returned per corpus.
- `minScore` (optional, default 0.12) — drop matches scoring below this 0..1 threshold.
- `includeBody` (optional, default false) — inline each matched preset's full body. When false, fetch [`renovate://preset/{name}`](#renovatepresetname) for a body.
- `includeDraft` (optional, default true) — emit the draft skeleton (see below). Set false for discovery-only results.
- `maxFilesIndexed` / `maxPresetsIndexed` (optional, defaults 2000 / 500) — safety caps on the local-repo scan.

**Scoring model.** Lexical, deterministic, dependency-free. Each preset's name, namespace, description, and serialized body are matched as text against the query's tokens (camelCase-aware, so `automergeMinor` matches the token `automerge`). Field weighting favors name > namespace > description > body, and a load-time IDF-style rarity weight downweights ubiquitous tokens (e.g. `group` appears in hundreds of presets) so a preset sharing a rare, specific term outranks one that only shares a common one. A name-overlap confidence boost lifts presets whose name contains several query terms. Scores are normalized to `0..1`; ties break by name. This is a recall aid, not a stemmed IR engine.

**Result shape:**

- `builtIn` / `local` — ranked arrays of `{ name, namespace, description, score, matchedOn, file?, body? }`. `matchedOn` lists which fields a query token hit. `file` is present only for local presets.
- `bestScore` + `coverage` (`strong` | `partial` | `weak`) — how well the single best existing preset covers the intent.
- `draft` (present when `includeDraft` is true **and** coverage is not strong **or** ≥2 facets were recognized) — `{ config, unvalidated: true, hint, facets, notes }`. `config` is a **pasteable** Renovate config assembled from recognized intent; `facets` lists which curated intents fired; `notes` carries per-facet caveats (or, when nothing was recognized, an explanation). A single strongly-covered facet emits no draft — the top match already says it.
- `warnings` — local-indexing issues (parse failures, caps hit).

**The draft is never validated inside this tool** — that would require the Renovate CLI and break the tool's offline purity (the same honesty as `preview_custom_manager` telling you to run `dry_run` after). Pass `draft.config` (not the whole `draft` object — its `unvalidated`/`hint`/`facets`/`notes` keys are metadata, not valid Renovate config) to [`validate_config`](#validate_config), then [`lint_config`](#lint_config), before adopting it.

**Facet taxonomy.** The draft is assembled from a small, hand-maintained set of common-intent facets (automerge by update type, group dev dependencies, group non-major, group monorepo, schedule, pin digests, semantic commits, disable/separate major, lockfile maintenance, labels). This is a deliberately bounded maintenance surface — recognized intents map to current Renovate primitives that change rarely, and any stale recommendation is caught downstream by `validate_config` / `lint_config`. Unrecognized intents yield an empty `config` with an explanatory note.

See also: [Operational notes — `suggest_presets` caps](operations.md#suggest_presets-caps) and the [`renovate://presets`](#renovatepresets) resource family for browsing by name.

## `resolve_config`

Expand every `extends` preset offline. Opt in to fetching `github>` / `gitlab>` / `gitea>` / `forgejo>` presets over HTTPS with `externalPresets: true`; Bitbucket Cloud presets are reached through `local>` + `platform: "bitbucket"`.

**Inputs:**

- `repoPath` (optional, string, max 4096 bytes) — absolute path to the repository root; the tool locates the repo's config automatically. Use instead of `configContent`.
- `configContent` (optional, object, max ~1,000,000 bytes serialized) — inline config object to resolve. Use instead of `repoPath`. (One of `repoPath` / `configContent` is required, never both — see [Common input rules](#common-input-rules).)
- `externalPresets` (optional boolean, default `false`) — fetch `github>` / `gitlab>` / `gitea>` / `forgejo>` presets (and `local>` presets routed via `platform`) over HTTPS.
- `endpoint` (optional, string, max 2048 bytes) — API base URL that `local>` presets are fetched from, together with `platform` (GitHub Enterprise / self-hosted GitLab / self-hosted Gitea or Forgejo, e.g. `https://forgejo.example.com/api/v1`). Falls back to `RENOVATE_ENDPOINT` when `platform` is unset or equals `RENOVATE_PLATFORM`. Routing only: an env token reaches this host only when `RENOVATE_PLATFORM` / `RENOVATE_ENDPOINT` name it or a `RENOVATE_MCP_HOST_TOKENS` entry covers it. Without either, `local>` uses the platform's public API (`https://api.github.com`, `https://gitlab.com/api/v4`, `https://gitea.com/api/v1`, `https://code.forgejo.org/api/v1`, `https://api.bitbucket.org`). It never reroutes `github>` / `gitlab>` / `gitea>` / `forgejo>`.
- `platform` (optional, enum `"github"` | `"gitlab"` | `"gitea"` | `"forgejo"` | `"bitbucket"`) — the platform `local>` presets live on; `local>owner/repo` is fetched as `<platform>>owner/repo` against `endpoint` (including the bare `owner/repo` spelling). Falls back to `RENOVATE_PLATFORM`. It routes only: tokens bind to the server env's `RENOVATE_PLATFORM` / `RENOVATE_ENDPOINT` ([ADR-0008](adrs/0008-host-scoped-credentials.md)), never to a call input.

Built-in presets expand against a committed snapshot of Renovate's catalogue (`src/data/presets.generated.ts`). External `github>` / `gitlab>` / `gitea>` / `forgejo>` fetching is opt-in, uses each platform's raw-contents API with a 10 s timeout, and caches results per call. Renamed or removed built-in presets (Renovate's `removedPresets`, e.g. `config:base` → `config:recommended`) are resolved the way Renovate does, with a warning; removed ones contribute nothing. Fetched preset bodies are parsed as JSON, JSONC (comments, trailing commas) or JSON5, matching Renovate's own parser. Tokens are host-scoped: each per-platform token (`GITHUB_TOKEN`, `GITLAB_TOKEN`, `GITEA_TOKEN`, `FORGEJO_TOKEN`, `BITBUCKET_TOKEN`) goes only to its own platform's host, `GITHUB_COM_TOKEN` to github.com, `RENOVATE_MCP_HOST_TOKENS` entries to their `matchHost`, and `RENOVATE_TOKEN` only to the env home host, `RENOVATE_PLATFORM` at `RENOVATE_ENDPOINT`, where it wins over the platform's own token (see [Security & secrets — token resolution](security.md#token-resolution)). A `platform` / `endpoint` input never moves a token: a `local>` preset routed to a host only the call names is fetched without one unless a `RENOVATE_MCP_HOST_TOKENS` entry covers it. A malformed `RENOVATE_MCP_HOST_TOKENS` makes every call with `externalPresets: true` return `isError` before any fetch. Like Renovate, `github>` / `gitlab>` / `gitea>` / `forgejo>` always go to their public host; presets on GitHub Enterprise or a self-hosted GitLab / Gitea / Forgejo are `local>` presets, fetched through `platform` + `endpoint`, at any nesting depth. Renovate has no `bitbucket>` prefix — Bitbucket Cloud presets are `local>workspace/repo` resolved with `platform: "bitbucket"` (Bitbucket Server / Data Center is not supported), and a literal `bitbucket>` entry lands in `presetsUnresolved` with a pointer at that spelling. npm presets still land in `presetsUnresolved` with a reason. An `extends` entry with no `<source>>` prefix that contains `/`, doesn't start with `@`, `:`, `./`, `../`, `/` or `http(s)://`, and isn't in a built-in namespace like `group:` (e.g. `acme/renovate-config` or `acme/renovate-config:strict`) is treated as `local>acme/renovate-config`, matching Renovate's own parser, so it resolves through `platform` + `endpoint` with `externalPresets: true` or otherwise lands in `presetsUnresolved` with the platform-context reason. Scoped npm presets (`@scope/pkg[:name]`) stay npm presets, and relative (`./foo`, `../foo`, `/foo`) and `http(s)://` URL presets land in `presetsUnresolved` with a reason pointing at `dry_run`. Rate limiting: a GitHub `403` with `X-RateLimit-Remaining: 0` and a GitLab `429` surface as a dedicated reason naming the reset time and the token to set; Gitea / Forgejo / Bitbucket `429`s surface as the generic `HTTP 429 … when fetching <preset>` reason.

Merging uses Renovate's own `mergeChildConfig`, run in a worker thread so the main process never imports `renovate` — mergeable arrays (`packageRules`, `hostRules`, `addLabels`, …) concatenate, non-mergeable arrays (`assignees`, `labels`, `schedule`, …) overwrite, objects recurse, `constraints` object-merges, and `force` applies last. Responses carry `mergeQuality: "faithful"` plus a `disclaimer`. A config that pulls in ≥2 sources spawns the worker, so the first such call pays a one-time cold start (~1-3 s); configs that don't actually merge skip it. If the worker is unavailable the tool falls back to a simplified in-process merge (arrays concat, objects merge, scalars overwrite), appends a warning, and reports `mergeQuality: "preview"`. `resolve_config` still doesn't run datasource lookups — run `dry_run` for full config resolution.

An `extends` nested inside another object (`packageRules[]`, `lockFileMaintenance`, any object or object in an array except `content` / `onboardingConfig`) is expanded the way Renovate's `resolveConfigPresets` does it: the object's presets left to right, then its own keys, folded with the same worker-isolated `mergeChildConfig`, with the same `ignorePresets`, cycle and argument handling. `config:recommended`'s monorepo groups, for example, come back as `{ "matchSourceUrls": [...], "groupName": "…" }` instead of `{ "extends": ["packages:…"], … }`. `presetsResolved` lists only presets reached through the root `extends` chain; presets expanded inside nested objects are folded in without being listed (`config:recommended` alone pulls in over a thousand). A nested preset that cannot be resolved (an external preset without `externalPresets: true`, an unknown name) lands in `presetsUnresolved` and stays in that object's `extends`, so the object is visibly incomplete, and the call carries one aggregated warning with `preset: "<nested-extends>"` naming the count and the first three `<source>: <path>` locations. The same expansion and warning apply in every tool built on the shared preset expansion: `resolve_config`, `explain_config`, `resolve_config_diff`, `test_package_rules`, `annotate_dry_run`, `explain_dependency` and `explain_paths`.

`ignorePresets` is honoured like Renovate does it: the root's list (when non-empty) skips matching `extends` entries at every depth, otherwise a preset's own list applies to its subtree; entries match the raw `extends` string, and the list is dropped from the output at every level, the root included.

Template substitution implements only positional `{{argN}}` placeholders. Under-argument cases (`{{arg2}}` referenced when only one arg was passed) substitute an empty string; non-positional tokens (`{{packageRules}}`, Handlebars helpers like `{{#if …}}`) pass through verbatim and are flagged in `warnings`.

See also: [Security & secrets — Endpoint validation](security.md#endpoint-validation) and [Architecture — preset catalogue](architecture.md#preset-catalogue).

## `explain_config`

Inverse of `resolve_config`: walk the same preset tree but annotate every leaf field with the chain of presets that touched it. Each leaf is `{ value, setBy }` where `setBy` lists every contribution in merge order — last entry wins for scalars and overwritten (non-mergeable) arrays; for mergeable arrays each entry adds its own slice.

**Inputs:** same shape as [`resolve_config`](#resolve_config) — `repoPath` (optional, string, max 4096 bytes; use instead of `configContent`), `configContent` (optional, object, max ~1,000,000 bytes serialized; use instead of `repoPath`; one of the two is required, never both — see [Common input rules](#common-input-rules)), `externalPresets` (optional boolean, default `false`), `endpoint` (optional, string, max 2048 bytes), `platform` (optional, enum `"github"` | `"gitlab"` | `"gitea"` | `"forgejo"` | `"bitbucket"`).

Same offline-by-default behaviour and same `externalPresets` / `endpoint` / `platform` opt-ins (and the same token scoping) as `resolve_config`. Both tools share one expansion-and-merge core (`collectMergeSteps` plus the same worker-isolated faithful merge), so their resolved values are identical by construction. `explain_config` reconstructs provenance by diffing the merge's per-step snapshots: each contribution is pinned with a source name (literal `extends` entry, or `<own>` for the user's input config) and a `via` chain naming every parent preset traversed to reach it.

Nested `extends` are expanded here too (see [`resolve_config`](#resolve_config)); the expanded object is attributed to the source that wrote it. `mergeQuality` is `"faithful"`, matching `resolve_config` (same worker-isolated merge, same `"preview"` fallback). One attribution nuance: a preset that re-asserts an already-set value is **not** listed as a separate contributor — attribution credits whoever *changed* the value.

## `preview_custom_manager`

Preview a `customManagers` entry against a local repo. For `customType: "regex"`, shows file/line hits and extracted dep info. For `customType: "jsonata"` (`fileFormat: "json" | "yaml" | "toml"`), parses the file structure and extracts deps from each `matchStrings` JSONata projection. Offline.

`repoPath` follows the [Common input rules](#common-input-rules) — a missing repo is an `isError`, never a silent `filesWalked: 0`.

**Inputs:**

- `repoPath` (required, string, max 4096 bytes) — absolute path to the repository root.
- `manager` (required, object) — a single `customManagers` entry: `customType` (string) and `matchStrings` (non-empty string array) are required; `managerFilePatterns` (non-empty string array), the deprecated `fileMatch` (non-empty string array), `matchStringsStrategy` (string), `fileFormat` (`"json"`, `"yaml"` or `"toml"`, for `customType: "jsonata"`) and the `*Template` fields (`depName`, `packageName`, `currentValue`, `currentDigest`, `datasource`, `versioning`, `registryUrl`, `depType`, `extractVersion`, `autoReplaceString`; all optional strings) are optional.
- `maxFilesWalked` (optional, positive integer, max 100000, default 2000), `maxFilesMatched` (optional, positive integer, max 100000, default 500), `maxHitsPerFile` (optional, positive integer, max 10000, default 100), `matchTimeoutMs` (optional, positive integer, max 60000, default 2000) and `maxFileBytes` (optional, positive integer, max 1 GiB, default 5 MiB) — the five safety caps. What each bounds is described in [operations.md](operations.md#preview_custom_manager-caps--timeouts).

**File selection (`managerFilePatterns`):** entries are matched against POSIX-style paths relative to `repoPath` exactly like Renovate's extract phase (`getMatchingFiles` in `workers/repository/extract/file-match.js`): every entry is evaluated on its own and the results are unioned, so a file is selected when *any* entry matches it. Per entry: `*` matches everything; `/…/` (or `/…/i` for case-insensitive) is a regex, and `!/…/` matches the files the regex does *not* match; anything else is a glob evaluated with `minimatch` using `{ dot: true, nocase: true }` (so `**/*.yml` also matches `.github/workflows/ci.yml`, and `dockerfile` matches `Dockerfile`), with minimatch's own leading-`!` negation. Because entries are unioned, a `!` pattern adds files rather than excluding them — `["**/*.yaml", "!**/vendor/**"]` selects every YAML file *plus* every file outside `vendor/` — so exclude with Renovate's top-level `ignorePaths` instead (which this preview does not apply; confirm with `dry_run`). Regex entries still run in the worker under `matchTimeoutMs`; globs are evaluated in-process. An invalid `/…/` regex is reported as an error (`Invalid regex in managerFilePatterns[i] …`) that also says what Renovate would do: silently treat the entry as a glob, which almost certainly matches nothing.

**Deprecated `fileMatch`:** the pre-Renovate-44 `fileMatch` (bare regex strings) is still accepted. Each entry is converted to `/…/` exactly like Renovate's own `FileMatchMigration` — when both are given, the converted `fileMatch` entries are appended to `managerFilePatterns` — and the result carries the warning `fileMatch is deprecated in Renovate 44; use managerFilePatterns (each entry became /…/). Run migrate_config to convert the config.` The input schema requires at least one of the two.

**Supported `customType` matrix:**

- `regex` — `matchStringsStrategy` of `any`, `combination`, or `recursive`. `combination` merges the groups of every match into one dep and needs only one matchString to hit (an unmatched one just contributes nothing, as in Renovate); the dep validity check below then decides whether it is kept. Others warn and fall back to `any`. As in Renovate, each `matchStrings` entry runs with the global flag only, so `^` / `$` anchor to the start / end of the file, not of each line. A leading inline flag group works in both spellings, `(?m)^…$` (RE2 style, rewritten to `(?m:^…$)` internally) and `(?m:…)`, to anchor per line; warnings show the rewritten form.
- `jsonata` — `fileFormat` is required and must be one of `json`, `yaml`, or `toml`. The file is parsed structurally up front (via `JSON.parse`, the `yaml` package, or `smol-toml`), then each `matchStrings` entry is evaluated as a JSONata expression against the parsed value. For `yaml` that value is the array of **all** documents in the file, even when there is only one — the same input Renovate's own YAML parser hands to JSONata, so multi-document files (e.g. Kubernetes manifests) work.

**JSONata return shape:** each expression must return either an array of objects whose keys map to dep fields (`depName`, `currentValue`, `datasource`, `versioning`, …) OR a single bare object that is auto-wrapped to a one-element array — mirroring Renovate's own `QueryResultZod` schema. As in that schema, the dep fields (`depName`, `packageName`, `currentValue`, `currentDigest`, `datasource`, `versioning`, `depType`, `registryUrl`, `extractVersion`, `indentation`) must be strings when present. A number, boolean, `null`, object or array in any of them fails the whole expression: its results are skipped with the warning `<file>: matchStrings[<i>] JSONata result failed Renovate's schema check: "<field>" must be a string (got <type>). …`. Project such values with `$string(…)`. Other keys are stripped before templating, so a template like `{{name}}` only sees dep fields; reference a non-dep key and it renders empty.

**Dep validity:** like Renovate's own `isValidDependency`, a dep is kept only when, after template substitution, it has a non-blank `depName` or `packageName`, a non-blank `currentValue` or `currentDigest`, and a non-blank `datasource` (so `datasourceTemplate` counts). Invalid deps are dropped from `extractedDeps` (the `hits` stay visible) and each file gets one warning: `<file>: <n> extracted dep(s) discarded — Renovate drops a dep without depName/packageName, currentValue/currentDigest, or datasource (missing: <fields>).` This applies to the regex (`any`, `combination`, `recursive`) and JSONata paths.

**Regex templates** can also reference `{{packageFile}}` (the file's basename) and `{{packageFileDir}}` (its directory, `.` at the repo root), as in Renovate; they win over same-named capture groups. JSONata templates get neither.

**Template substitution is `{{groupName}}` only** — full Handlebars helpers/conditionals are not implemented for either path. This is the deliberate gap that distinguishes the preview from a real `dry_run`.

Other custom types (e.g. `html`) are out of scope. Use this tool for fast iteration; confirm with `dry_run`.

See also: [Operational notes — `preview_custom_manager` caps & timeouts](operations.md#preview_custom_manager-caps--timeouts) and [Architecture — JSONata worker isolation](architecture.md#jsonata-worker-isolation).

## `validate_config`

Run `renovate-config-validator` against a file or inline object. Pair with [`lint_config`](#lint_config) for footguns the schema validator declares valid.

**Inputs.** `configPath` (absolute path) **or** `configContent` (inline object, written to a mode-0600 temp file that is removed afterwards) — never both, see [Common input rules](#common-input-rules). `configPath` must be a data format: `.json`, `.json5`, `.jsonc`, `.yaml`, `.yml`, or a file named `.renovaterc`; any other extension (including script configs such as `config.js`) is an `isError` naming it, and nothing is spawned. `strict: true` passes `--strict` so warnings and pending migrations fail validation too.

`configType` (`"repo"` by default, or `"global"`) picks the config type. The default validates as a repo config: the tool passes `--no-global`, so global-only options such as `token`, `platform` or `autodiscover` are rejected the same way Renovate would reject them in a repository's `renovate.json`. `configType: "global"` validates a self-hosted global config (Renovate's own `global` type) and drops that flag, so those options are accepted there. `write_config` always validates as repo config.

**Global configs as JavaScript.** `configPath` does not accept `config.js` (see above). A global config written as JavaScript has to be exported to JSON first: pass the object as `configContent` with `configType: "global"`.

**Working directory.** The validator runs in a fresh, empty temp directory, so a `config.js` in the server's working directory is never picked up as global config (`write_config` validates the same way). See [Security — working-directory config](security.md#working-directory-config).

**Timeout.** The validator has a 30 s budget (see [Operations](operations.md) for the test-only override). Overrunning it returns an `isError` that says `timed out after` — distinct from the missing-binary error, which points at `check_setup`.

## `lint_config`

Semantic lint pass that sits alongside `validate_config` rather than replacing it. Offline and never shells out; schedules and `/…/` patterns are checked with Renovate's own parser and regex engine in a worker thread (ADR-0011). A `configPath` file is parsed as JSON, JSONC or JSON5 regardless of extension, matching Renovate's own parser. `configPath` and `configContent` are exclusive — see [Common input rules](#common-input-rules).

Schema validation catches structural bugs; the linter catches Renovate-specific footguns that schema validation declares valid — most commonly a pattern like `"matchPackageNames": ["/devops\\/pipelines\\/.+"]` where a trailing `/` is missing and Renovate silently degrades the value to an exact-string match that never hits, or a typo like `"matchManagers": ["npmm"]` that silently applies the rule to zero packages.

**Output** (JSON, also returned as `structuredContent` — see [Common input rules](#common-input-rules)): `{ clean, findings, warnings? }`. `clean` is `true` when `findings` is empty. Each finding is `{ ruleId, severity, path, value, message, suggestion? }`: `severity` is `"error"` or `"warn"`, `path` points into the config (e.g. `packageRules[0].matchPackageNames[0]`), `value` is the offending value as a string, and `suggestion` is present when the rule has a concrete fix. `warnings` is present only when the worker could not run: schedules were then checked with an offline heuristic that misses many invalid strings, and `/…/` pattern bodies were not compiled.

**Rule IDs (stable, suppressible by callers):**

- `dead-regex-missing-slash`
- `invalid-regex`
- `unwrapped-regex`
- `matchManagers-unknown-name`
- `matchDatasources-unknown-name`
- `deprecated-key`
- `automerge-without-automerge-type`
- `empty-extends`
- `contradictory-disabled-with-package-rules`
- `package-rule-without-action`
- `invalid-schedule`
- `automerge-includes-major`
- `duplicate-package-rule-matchers`
- `host-rule-inline-secret`
- `schedule-without-timezone`
- `package-rule-labels-overrides`
- `release-age-without-timestamp`
- `global-only-option`

The ruleset is intentionally small, scoped to the regex-aware and manager-aware fields plus a handful of `packageRules`-level footguns, and tuned to avoid false positives on benign exact strings containing a `.`:

- **`dead-regex-missing-slash`** (error) — a value starts with `/` but doesn't end with it (or vice versa), so Renovate treats it as an exact-match string rather than the intended regex. Add the missing slash, or remove the stray one if a literal match was intended.
- **`invalid-regex`** (error) — a value in a regex-aware field (`matchPackageNames`, `matchDepNames`, `matchSourceUrls`, `matchCurrentVersion`) is wrapped in `/…/`, `/…/i` or `!/…/` but its body does not compile. It is compiled the way Renovate's matchers compile it (`getRegexPredicate`), with RE2 when Renovate can load it, so lookaround (`(?<=a)b`) and backreferences are rejected even though JavaScript accepts them. Renovate's config validation rejects these patterns. Needs the worker; skipped (with a `warnings` entry) when it is unavailable.
- **`unwrapped-regex`** (warn) — a value contains regex metacharacters (`\d`, `.*`, `(?:…)`, …) but isn't wrapped in `/…/`, so Renovate matches it as a glob, version range or exact string, not a regex. Wrap it (`/…/`, or `!/…/` to negate) if a regex match was intended. Bracket expressions such as `[ab]` or a version range `[1.0,2.0]` are valid glob / range syntax and are not flagged.
- **`matchManagers-unknown-name`** (error) — a `matchManagers` / `excludeManagers` entry isn't a name Renovate recognizes. `/…/` regexes and globs are accepted (`!` negation is stripped before checking), since Renovate matches those as patterns. The valid-manager list is snapshotted from the installed `renovate` runtime dependency; unknown names get a Damerau-Levenshtein "did you mean?" suggestion when something close enough exists.
- **`matchDatasources-unknown-name`** (error) — a `matchDatasources` entry, or a literal (non-`{{ }}`) `customManagers[].datasourceTemplate`, isn't a datasource id Renovate recognizes. Renovate's own validator doesn't check these, so a typo silently matches nothing. `custom.<name>` entries, `/…/` regexes and globs are accepted (`!` negation is stripped before checking), except in `datasourceTemplate`, which is always a literal id and gets no pattern leniency; the id list is snapshotted like the manager list (see [`renovate://datasources`](#renovatedatasources)) and gets the same "did you mean?" suggestion.
- **`deprecated-key`** (warn) — the top level, or a `packageRules` / `hostRules` / `customManagers` entry, uses a key Renovate has renamed (e.g. `masterIssue` → `dependencyDashboard`) — the rename is embedded in the finding message and `suggestion` — or a key handled by Renovate's deprecated custom migrations (value coercions such as `stabilityDays`, structural rewrites such as `fileMatch` → `managerFilePatterns`), where the finding says Renovate migrates the key automatically. The flat Dependency Dashboard options (`dependencyDashboardTitle`, `dependencyDashboardLabels`, `customizeDashboard`, …) are flagged with their target field (e.g. `dependencyDashboard.title`); rename chains resolve to the final key (`masterIssueTitle` → `dependencyDashboard.title`). A top-level boolean `dependencyDashboard` is flagged too, since Renovate now migrates it to `{ "enabled": … }`. Inside `packageRules` entries the matcher keys Renovate's `PackageRulesMigration` rewrites are flagged too: renames such as `paths` / `matchPaths` → `matchFileNames` or `managers` → `matchManagers` (with the replacement in `suggestion`), and folds such as `matchPackagePatterns`, `matchPackagePrefixes` and `excludePackageNames`, whose values Renovate rewrites into `matchPackageNames` as `/re/`, `prefix{/,}**` or `!name` patterns. That list is generated by probing Renovate's migration (see [Snapshot files](development.md#snapshot-files)). Keys Renovate rewrites inside an object-valued option are flagged at the top level and in `packageRules` / `hostRules` / `customManagers` entries, also found by probing Renovate's migrations: today `toolSettings.pnpmMinimumReleaseAgeExcludeSecurityUpdates` → `minimumReleaseAgeExcludeSecurityUpdates` (the `suggestion` is the new key inside the same object). A rename never suggests a key that is itself deprecated: top-level `excludedPackageNames` only says Renovate migrates it. All of these point at [`migrate_config`](#migrate_config) to see and apply the replacement.
- **`automerge-without-automerge-type`** (warn) — `automerge: true` is set (at the top level or in a `packageRules` entry) without `automergeType`. Renovate defaults to `"pr"` here; set it explicitly to avoid surprises if the default ever changes.
- **`empty-extends`** (warn) — `extends: []` is present but empty, almost always a paste error since it inherits no presets.
- **`contradictory-disabled-with-package-rules`** (error) — the root config has `enabled: false` but a `packageRules` entry has `enabled: true`, trying to re-enable a subset. Renovate does **not** re-enable specific deps from `packageRules` when the root is disabled — the whole repo stays off.
- **`package-rule-without-action`** (warn) — a `packageRules` entry has selector key(s) (`match*` / `exclude*` / `paths` / `excludePaths`) but no action keys, so Renovate matches deps and does nothing with them. Any other key counts as an action (the same rule Renovate's own validator uses); only `description` is metadata and does not.
- **`invalid-schedule`** (error) — a `schedule` or `automergeSchedule` entry (anywhere in the config) isn't a valid Renovate schedule (later-text like `"before 5am every weekday"`, or cron with a `*` minutes field). Each entry is validated with Renovate's own `hasValidSchedule` in the worker and the finding quotes its message (e.g. `Invalid schedule: Failed to parse "every blue moon"`). Renovate falls back to "at any time" when a schedule doesn't parse, so this footgun goes unnoticed at run time otherwise. When the worker is unavailable an offline heuristic runs instead; it only flags strings that contain no schedule word at all, and the output says so in `warnings`.
- **`automerge-includes-major`** (warn) — a `packageRules` entry has `automerge: true` with `matchUpdateTypes` absent or including `"major"`, so major bumps merge automatically without review. Suppressed per entry when a *later* entry pairs `matchUpdateTypes` including `"major"` with `automerge: false` as an explicit guard. An earlier guard doesn't count, since Renovate applies `packageRules` in order and the automerging entry overrides it. The check is a heuristic: it doesn't verify the guard's selectors cover the same deps.
- **`duplicate-package-rule-matchers`** (warn) — a `packageRules` entry's selector keys and values exactly match an earlier entry's (array order ignored); the later entry's action keys silently win over the earlier one's wherever they overlap.
- **`host-rule-inline-secret`** (warn) — a `hostRules` entry has a plain-string `token` or `password` (anything not wrapped as a `{{ }}` template). Since repo config is committed and readable by everyone with repo access, the secret belongs in the `encrypted` sub-object, a `{{ secrets.NAME }}` template, or the self-hosted/global config instead.
- **`schedule-without-timezone`** (warn) — a `schedule` or `automergeSchedule` (top level, in a `packageRules` entry, in `lockFileMaintenance`, or anywhere else `invalid-schedule` looks) restricts timing, but the root config has no `timezone`, so Renovate evaluates it in UTC. Reported once per config, at the first offending path; set a top-level `timezone` to an IANA name such as `Europe/Berlin`. `"at any time"` / empty schedules don't count. The linter doesn't expand `extends`, so ignore the finding if a preset sets the timezone.
- **`package-rule-labels-overrides`** (warn) — a `packageRules` entry sets `labels` while the root config has a non-empty `labels` array. Inside a rule `labels` replaces the inherited labels; `addLabels` appends to them. Doesn't fire when the root has no labels, and root labels that come from an extended preset aren't seen, since the linter doesn't expand `extends`.
- **`release-age-without-timestamp`** (warn) — a `packageRules` entry sets `minimumReleaseAge` and names, through literal `matchDatasources` ids, a datasource that never reports a release timestamp (e.g. `git-tags`, `deb`, `java-version`). Since Renovate 42 `minimumReleaseAgeBehaviour` defaults to `"timestamp-required"`, so those updates have no `releaseTimestamp` to compare, stay pending, and never pass the age check. Fix: set `minimumReleaseAgeBehaviour: "timestamp-optional"` on that rule, or drop `minimumReleaseAge` for those datasources (see [Renovate's docs](https://docs.renovatebot.com/key-concepts/minimum-release-age/)). One finding per rule, naming every offending id. Silenced by `timestamp-optional` on the entry or the root (an entry's own value wins). Negations, regexes and globs are skipped, as are datasources with partial or registry-dependent support (`docker`, `terraform-*`) and ones that emit timestamps despite their flag (`python-version`, `nextcloud`, …). Like the other rules it does not expand presets, so a root value set by a preset is invisible to it.
- **`global-only-option`** (warn) — the top level, or a `packageRules` / `hostRules` / `customManagers` entry, sets an option Renovate reserves for the self-hosted (global) configuration, such as `allowedUnsafeExecutions`, `urlReplacements`, `onboarding` or `secrets`. Renovate's validator rejects it in a repository config ("a global option reserved only for Renovate's global configuration"); move it to the self-hosted config or remove it. Like Renovate, the rule skips `token` / `username` / `password` inside `hostRules`. Options Renovate also accepts in an organization's inherited config (`inheritConfigSupport`, e.g. `onboardingConfig`, `requireConfig`, `hostRules[].allowInternal`) are still flagged, with a note in the message, since the linter can't tell an inherited config from a repo config. The global-only list comes from the options snapshot (see [`renovate://options`](#renovateoptions)).

## `dry_run`

Run Renovate with `--dry-run` and return the structured JSON report. No PRs, no pushes.

**Inputs.** `repoPath` follows the [Common input rules](#common-input-rules) and is checked before anything is spawned (a missing `cwd` would otherwise surface as a spawn `ENOENT`, indistinguishable from a missing binary). `dryRunMode` is `extract` (detect manifests only), `lookup` (also resolve latest versions) or `full` (default; also simulates branches/PRs, but only against a remote `platform`: Renovate's `local` platform stops every run but `extract` at lookup, so with `platform=local`, and always in service mode, `full` behaves as `lookup`). `logLevel` is `info` (default) or `debug`. `timeoutMs` defaults to 5 minutes and is capped at 15; on overrun the run is killed (including its child processes) and the tool returns an `isError` that says `timed out after`. `repository` must not start with `-` (Renovate would parse it as a flag). `reportOutputPath` must be an absolute path inside an existing directory, and must not exist yet itself — both are checked before Renovate is spawned (a missing parent directory returns an `isError` naming it); the file is created with `O_EXCL` and mode 0600, and a pre-existing file or symlink at that path yields an `isError` saying `already exists` instead of an overwrite. `configContent` (optional, object, max ~1,000,000 bytes serialized) is a draft config to run instead of the repo's own, without writing it; see **Draft configs** below. `reportScope` and `packageFiles` narrow the returned report; see **Narrowing the report** below.

**Platform selection.** Defaults to `--platform=local` against `repoPath`. Pass `platform` + `endpoint` + `repository` (and `token` when no env token applies) to run as a real GitHub/GitLab client against the remote repository. A local run whose config extends `local>` presets (or the bare `owner/repo` spelling of one) flattens them first (see **Local presets in local mode** below). When `platform` is not passed, the tool reads `RENOVATE_PLATFORM` from the MCP server's env before defaulting to `local`. The response echoes `platformSource` (`input` / `env` / `default`, or `service` in [service mode](#service-mode)), `effectivePlatform` and `configSource` (`input` for a draft passed as `configContent`, else `repo`), and an advisory warning fires when env-derived platform is non-local so a surprising `gitlab`/`github` is never mysterious. Preflight error messages also tag the platform origin.

**Token resolution.** Tokens are host-scoped, as in the preset fetcher ([Security & secrets — token resolution](security.md#token-resolution)). On a remote run (`github` / `gitlab`) the platform token is the `token` input, else the env token bound to the API host — `RENOVATE_TOKEN` then `GITHUB_TOKEN` / `GITLAB_TOKEN` on the `RENOVATE_PLATFORM` / `RENOVATE_ENDPOINT` host, `GITHUB_TOKEN` / `GITLAB_TOKEN` on the public host, or a `RENOVATE_MCP_HOST_TOKENS` entry for that host — exported as `RENOVATE_TOKEN` for the spawned Renovate CLI. An `endpoint` input never binds an env token to its host. The API host is `endpoint`, else `RENOVATE_ENDPOINT` (only when `platform` is unset or equals `RENOVATE_PLATFORM`; otherwise it is removed from the child's environment), else api.github.com / gitlab.com. The effective endpoint is passed as `--endpoint`. Without such a token the call fails before spawning, naming the host and the variables it tried. Under `platform=local` there is no platform host, so no `RENOVATE_TOKEN` reaches Renovate as its platform token (an inherited one is removed from the child env) and a `token` input is ignored with a warning. Every other env token reaches Renovate as a host rule on its own host (see **Per-call `hostRules`** below); a malformed `RENOVATE_MCP_HOST_TOKENS` is an `isError` before spawning, and an entry whose variable is unset is skipped with a warning. A remote run also refuses a non-`https:` env `RENOVATE_ENDPOINT` before spawning, since the token would travel in cleartext (see [Security & secrets](security.md)).

**Repository shape.** `repository` accepts GitHub-style `owner/repo` and GitLab nested-group paths like `group/subgroup/project`.

**Local presets in local mode.** Renovate's `local` platform cannot resolve `local>owner/repo` presets, nor an unprefixed `owner/repo`, which Renovate reads as `local>` too. `dry_run` resolves them before the run, in every `dryRunMode` (Renovate resolves presets during repository init, `extract` included) ([ADR-0009](adrs/0009-dry-run-local-preset-flattening.md)):

1. It triggers when the repo config names a local preset at the top level or in a nested `extends` (such as `packageRules[].extends`; a string `extends` counts like a one-entry list), or when `presetPlatform` is passed.
2. The route: `presetPlatform`, else the platform of the origin remote (github.com, gitlab.com, gitea.com, codeberg.org with `https://codeberg.org/api/v1`, code.forgejo.org, or the flavour of a self-hosted host; a host whose name shows no flavour, such as `git.example.com`, is taken as `RENOVATE_PLATFORM` when `RENOVATE_ENDPOINT` is on it). The endpoint is `endpoint`, else `RENOVATE_ENDPOINT` when `RENOVATE_PLATFORM` names the same platform; for a platform derived from the origin, `RENOVATE_ENDPOINT` counts only when it is on the origin's host (so a gitlab.com checkout is not routed to a self-hosted `RENOVATE_ENDPOINT`). The route never binds a token: the fetches carry the env-token host rules as they are, so the route's host gets `RENOVATE_TOKEN` only when it is the env home, and a host only `presetPlatform` / `endpoint` / the origin names gets a token only from a `RENOVATE_MCP_HOST_TOKENS` entry or per-call `hostRules`.
3. The repository is copied into a fresh temporary directory: the tracked files in a git repository (what Renovate's `git ls-files` lists), every file otherwise. The config is located again in the copy. A config file with local presets that git does not track is refused: Renovate would skip it, or, for `package.json`, read it from disk and fail on the presets. Stage it with `git add` (no commit needed).
4. Renovate's own preset resolver runs in a worker thread with that route and the run's host rules (env-token rules, per-call `hostRules`, `GITHUB_COM_TOKEN`). The leading built-in presets stay in `extends`; every preset from the first other entry on, nested ones included, is merged into the config, in Renovate's order. The result is checked with Renovate's repo-config validation.
5. The flattened config replaces the config file in the copy (fresh JSON; `package.json` keeps its other keys), and Renovate runs with the copy as its working directory. The copy's path is replaced with `repoPath` in every output, and the copy is removed afterwards. The result gains `flattenedPresets` (every preset merged) and `keptExtends`.

Refused before anything is spawned, as an `isError`: no origin remote or one that cannot be classified (pass `presetPlatform`, or set `RENOVATE_PLATFORM` / `RENOVATE_ENDPOINT` for that host), a self-hosted origin without an endpoint, `presetPlatform: "bitbucket"` (Renovate reads Bitbucket local presets through its platform client), an endpoint the [validator](security.md#endpoint-validation) blocks, a preset that cannot be fetched (Renovate's own message, e.g. `Cannot find preset's package (local>acme/widgets)`), a flattened config that fails Renovate's repo-config validation (the options are named), a worker failure or timeout (no preview fallback), an untracked config file with local presets, and a repository over the copy caps ([Operational notes](operations.md#dry_run--local-presets-in-local-mode)). The route is checked before the copy is made. An `extract` run without a derivable route is not refused: it runs unflattened with a warning, and Renovate reports the preset itself. Remote runs are unchanged.

Limits:
- A local preset that only appears inside another preset (a `github>` preset that extends `local>…`) is flattened only when `presetPlatform` is passed. Without it the run fails as Renovate would, and `warnings` names the preset and `presetPlatform`.
- The run sees a copy without `.git`: git submodules and anything else that needs git metadata are not available to it. A non-git directory is copied whole, `node_modules` included.
- The copy of a git repository holds tracked files only. Renovate reads some files from disk without listing them, so an untracked or gitignored file a normal local run would pick up (a local `.npmrc` with a private registry and its token, for one) is missing, and lookups that depend on it fail or report no updates. `warnings` says so for an untracked `.npmrc` in the repository root; pass such credentials as `hostRules` or set them on the MCP server.
- The flattened config is validated strictly as a repo config. Preset content that a platform run accepts (it logs validation errors in resolved presets at debug level) refuses here, because the spawned Renovate reads it as the repo's own config; the refusal says so.
- When the repo config's own nested objects carry an `extends` (`lockFileMaintenance.extends`, say), every preset is flattened and `keptExtends` is empty: only then do kept built-ins and nested presets merge in Renovate's order. A nested object `extends` that arrives inside a fetched preset is not detected; a kept built-in that sets the same key of that object then loses to the nested preset.
- The operator's global config (`RENOVATE_CONFIG_FILE`, env) is not applied to the flattening: a global `ignorePresets`, `migratePresets` or admin `extends` does not shape it.
- Host rules from the operator's `RENOVATE_HOST_RULES` or `RENOVATE_CONFIG_FILE` do not authenticate the preset fetches; they still reach the spawned Renovate.
- The resolver is the bundled Renovate's, also when `RENOVATE_BIN` points at another Renovate install.
- Flattening runs before Renovate starts and has its own `timeoutMs` budget.

**Draft configs (`configContent`).** Pass a draft as `configContent` to dry-run it before `write_config` saves it. `repoPath` stays byte-identical: the draft goes into the same temporary copy local-preset flattening uses ([ADR-0009](adrs/0009-dry-run-local-preset-flattening.md), addendum), never into the repository.

1. Local runs only. With `platform: github` / `gitlab` (passed, or from `RENOVATE_PLATFORM`) the call is an `isError` before anything is spawned: a remote run reads its config from the platform, so the draft would not be what ran.
2. The repository is copied as in step 3 above (tracked files of a git repository, every file of a non-git directory) and under the same caps; a repository over them is refused before the run.
3. The draft replaces the config file Renovate would read in the copy. When the copy has none (the onboarding case, or a config git does not track), it becomes a new `renovate.json`, first in Renovate's order. A `package.json#renovate` config is replaced under the `renovate` key with the other keys kept.
4. Local presets in the draft are flattened first, exactly as above, with the same route, refusals and `flattenedPresets` / `keptExtends`. An `extract` run without a route writes the draft unflattened, with the same warning.
5. Validation is Renovate's own: the tool spawns no validator, and a config error surfaces in `reportErrors` (with `ok: false`). Run `validate_config` / `lint_config` first for faster feedback.

The result carries `configSource: "input"`. The limits of the copy listed above apply: no `.git`, and untracked files such as a local `.npmrc` are missing.

**`endpoint` in local mode.** On remote runs `endpoint` is forwarded as `--endpoint`. Under `platform=local` it only routes the local presets that are flattened; on a run that flattens nothing it is ignored with a warning. `presetPlatform` is ignored with a warning in the same cases and on remote runs. `gitlab>…` / `github>…` presets always go to gitlab.com / github.com.

**Custom base branches.** By default Renovate evaluates the repository's default branch. Pass `baseBranches` to evaluate other branches instead — the way to dry-run a Renovate config change living on a feature branch before merging. Each entry is an **exact branch name** unless wrapped in slashes: only `/…/`-delimited entries are regex (negate with `!/…/`) — a bare `^release/.*` is matched literally and will never match a real branch. The magic value `$default` expands to the default branch. `baseBranchPatterns` is `cli:false` in Renovate, so the tool passes it via the `RENOVATE_BASE_BRANCH_PATTERNS` env var (JSON-encoded). `readConfigFromBaseBranch` (default `true`) additionally sets `useBaseBranchConfig=merge` so Renovate reads its config from those branches — set it `false` to scan the branches' manifests with the default branch's config. Only effective for remote-platform runs; ignored with a warning under `platform=local`. An empty `baseBranches` array or a `readConfigFromBaseBranch` passed without `baseBranches` is ignored with a warning.

**Large-report escape hatch.** `reportOutputPath` handles reports that would exceed MCP response-content caps: it redirects the structured report to a fresh file (mode 0600, see **Inputs** above) and collapses `summary.report` to `{ reportPath, repoCount, updateCount }`, so nothing per-repo stays inline. See [Operational notes](operations.md#large-report-escape-hatch).

**Narrowing the report.** Two inputs, in both modes, shrink the report that comes back; Renovate still runs on the whole repository, and `ok`, `reportErrors` and `environmentWarnings` are judged on the whole report.

- `reportScope` is `all` (default) or `updates`. `updates` keeps only the dependencies with at least one entry in `updates` or in `warnings` (a lookup warning is often an auth failure), and drops package files left without dependencies. Branches, on a remote run, are kept: they are updates by nature.
- `packageFiles` (up to 100 entries) keeps only those package files: an entry matches a `packageFile` exactly, or as a directory prefix when it ends in `/` (`apps/web/`). On a remote run it also filters `branches[].upgrades` by `packageFile` and drops a branch left without upgrades.

Repository-level `problems` and every other key stay as they are. When either input changes the report, the result echoes `reportScope` (and `packageFiles`). With `reportOutputPath` the saved file is the narrowed report. A narrowed report is still a report: `dry_run_diff`, `annotate_dry_run` and `explain_dependency` read it as usual, and `explain_dependency` finds only the dependencies it kept, so for a dependency without updates use `reportScope: "all"` with that dependency's package file.

**Progress notifications.** Emitted during the run when the caller supplies a `progressToken`. See [Operational notes](operations.md#progress-notifications).

**Inline secrets.** When `token` or any `hostRules[].token` is passed inline, the result `warnings` array carries an advisory steering callers toward env-var auth. See [Security & secrets](security.md#inline-secrets-in-the-transcript).

**Per-call `hostRules` and env-token host rules.** The tool writes one temp Renovate config holding the host rules for the env tokens first — each per-platform token on its bare host, then the `RENOVATE_MCP_HOST_TOKENS` entries; `GITHUB_COM_TOKEN` is left to Renovate, which reads it from env — and the per-call `hostRules` after them, so per-call rules win a tie. An env-token rule is left out when a later rule must win over it: the platform rule of a remote run, and a per-call rule with a credential for the same host, with or without a `hostType` (Renovate ranks a rule with `hostType` and `matchHost` over one with `matchHost` alone, so the env rule would otherwise outrank it). The file (mode 0600, alone in a fresh mode-0700 directory) is handed to Renovate via `RENOVATE_CONFIG_FILE` and removed with its directory after the run. Unless the operator set `RENOVATE_CONFIG_FILE`, it is written on every run, holding no rules when there are none, so Renovate never falls back to a `config.js` in its working directory (the repository under `platform=local`; see [Security — working-directory config](security.md#working-directory-config)); Renovate appends the repo config's own `hostRules`. When the operator already set `RENOVATE_CONFIG_FILE`, the file goes through `RENOVATE_ADDITIONAL_CONFIG_FILE` instead, which Renovate merges after the operator's file. Only when both are set does the tool skip the env-token rules with a warning and refuse per-call `hostRules` with an `isError` naming both files. All token / password values (and the platform `token`) are scrubbed from `logTail`, `problems`, and progress messages — values shorter than 4 characters are left alone, since redacting a one-character "token" would blank every occurrence of that character.

**`ok` semantics and benign-noise filtering.** RE2 native-fallback noise and `Unsupported node environment` notices are filtered out of `reportErrors` — the former still surfaces under `warnings`, the latter under a separate `environmentWarnings` array — so `ok` reflects whether the run actually failed, not benign degradation. See [Operational notes](operations.md#dry_run--ok-semantics-and-benign-noise-filtering).

**Diagnostics on failure.** Whenever Renovate exits non-zero (or produced no report at all) the result carries `logTail` — the last 40 non-empty log lines, secrets scrubbed. Captured output is capped at 4 MiB per stream (tail kept); when that cap was hit the result carries `outputTruncated: true`, meaning `logTail` and `problems` were derived from a truncated log. See [Operational notes](operations.md#dry_run--timeouts-and-output-capture).

## `dry_run_diff`

Semantic diff between two `dry_run` reports — `added` / `removed` / `changed` proposed updates plus a compact text rendering. Stateless; takes both reports as inputs.

Each side accepts either the inline report (raw `{ repositories }` or a full `dry_run` summary with a `report` key) or `{ reportPath: "<absolute path>" }` pointing at a file written by `dry_run`'s `reportOutputPath`. The collapsed `{ reportPath, repoCount, updateCount }` that `dry_run` returns under `report` in that mode is accepted as-is — directly, or still nested inside the full summary — and followed to the file. Inline and path forms can be mixed — pair the two when reports would otherwise hit the inline truncation cap. An unreadable or non-JSON file returns an `isError` naming the side (`before` / `after`) and the path.

**Debug logs as reports (`{ logPath }`).** A side can also be `{ logPath: "<absolute path>" }` pointing at a Renovate JSON-lines debug log (`LOG_LEVEL=debug LOG_FORMAT=json`) — typically the job log of the production bot, whose state (open PRs, rate limits, approvals) a local `dry_run` cannot see. The same `logPath` input exists on [`annotate_dry_run`](#annotate_dry_run) and [`explain_dependency`](#explain_dependency). The tool streams the file line by line (logs reach hundreds of MB; memory stays flat) and reads only two message types, rebuilding `{ repositories: { <repo>: { packageFiles, branches, problems: [] } } }`:

- `packageFiles with updates` (`config` = the extracted packageFiles, `repository` on the line) → `packageFiles`. One line per base branch; the last one wins, as in Renovate's own report.
- `branches info extended` (`branchesInformation`) → `branches`, including each branch's `result` and `prBlockedBy`. Renovate only emits this line when it processed branches, i.e. on a real run: a `--platform=local` run forces `dryRun` to `lookup`, records no branches and never logs it.

Renovate's `branches info extended` upgrades carry no `manager`, which `dry_run_diff` and `annotate_dry_run` key on, so the tool fills it in from the extracted dep with the same `packageFile` and `depName`. The logger redacts secrets itself and does not truncate these payloads. A log with neither line is an `isError` that names `LOG_LEVEL=debug` and `LOG_FORMAT=json`. Fetching logs (Mend Developer Portal, a CI system) is out of scope: download the log and pass its path.

Updates pair on `(manager, packageFile, depName)` so a version bump on the same dep shows up once under `changed` rather than twice as `removed + added`; when a report holds several distinct `updateType`s for one dep (e.g. a minor and a major under `separateMajorMinor`), those pair on `updateType` too, so each is added, removed or changed on its own. The same dep repeated with one `updateType` (e.g. listed under two base branches) still pairs as one. Compared per identity: `newValue`, `newVersion`, `updateType`, `branchName`, `groupName`, `schedule`.

A repository with no `branches` (e.g. a `--platform=local` run) is read from `packageFiles[*].deps[].updates[]` instead, so branch-only fields (`groupName`, `branchResult`) are absent there; a repository with branches is read from branches only. Deps with a `skipReason` and no `updates` produce no entries.

Useful when iterating on a config to see exactly what each tweak did.

## `resolve_config_diff`

Offline structural diff between two **fully-resolved** configs — the `before` and `after` of a config refactor. The resolve-level counterpart to [`dry_run_diff`](#dry_run_diff): where `dry_run_diff` shows how the *proposed PRs* change, this shows how the *effective settings* change. It answers "does the new config produce the same Renovate behaviour as the old one, modulo the intended changes?" without running Renovate — so it stays useful even when datasource lookups would fail (in a sandboxed/offline environment `dry_run` reports zero updates and `dry_run_diff` collapses to a vacuous 0-vs-0).

Each side accepts `repoPath` (locates the repo's config via the same discovery order as [`read_config`](#read_config)) **or** `configContent` (an inline config object). Passing both for a side is an error, and a side's input error is prefixed with its name (`before: …` / `after: …`) — see [Common input rules](#common-input-rules). Both sides are expanded with [`resolve_config`](#resolve_config)'s preset expansion + faithful worker-thread merge before being compared.

The shared `externalPresets` / `endpoint` / `platform` knobs mirror [`resolve_config`](#resolve_config) and apply to **both** sides — a refactor is diffed under one resolution context. Default is fully offline (no network I/O).

**Inputs:**

- `before` (required, object `{ repoPath?, configContent? }`) — one side of the diff.
- `after` (required, object `{ repoPath?, configContent? }`) — the other side.
- `externalPresets` (optional boolean, default `false`) — applies to both sides.
- `endpoint` (optional, string, max 2048 bytes) — applies to both sides.
- `platform` (optional, enum `"github"` | `"gitlab"` | `"gitea"` | `"forgejo"` | `"bitbucket"`) — applies to both sides.

**Diff semantics (top-level keys only):**

- **Non-array keys** → deep-compared; a difference is reported in `fieldChanges` as `{ key, before, after }` carrying the full values. A nested array inside an object is part of that object's value and surfaces as a whole-field change.
- **Array-valued keys** (`packageRules`, `customManagers`, `matchManagers`, `addLabels`, …) → order-insensitive **set diff**. Members are JSON-normalized (recursive key-sort), so a reordered array reads as no change and reordered keys within a member compare equal. Members only in `before` are `removed`, only in `after` are `added`; there is **no pairing**, so a slightly-tweaked rule shows as one `removed` + one `added`. Because it is a *set* diff, duplicate members (entries with the same normalized form) collapse to one — if an array carries intentional duplicate entries, the diff may undercount changes to them.

Returns `summary` (`fieldsChanged`, `arraysChanged`, `arrayItemsAdded`, `arrayItemsRemoved`), `fieldChanges`, `arrayChanges` (keyed by config key), a human-readable `text` rendering, and a `resolution` block carrying each side's `mergeQuality`, `presetsUnresolved`, and `warnings`. When either side fell back to the approximate `"preview"` merge or has unresolved presets, the `text` is prefixed with a one-line advisory so the diff is never read as authoritative when it isn't.

## `test_package_rules`

Offline "what-if" for `packageRules`: given a hypothetical dependency context and a config, report which rules match, **which matcher decided each**, and what each matched rule contributes. Answers "why didn't my rule match?" without running Renovate.

Pass `repoPath` (locates + expands the repo's config via the same discovery order as [`read_config`](#read_config)) **or** `configContent` (an inline config). The config's `extends` are expanded first (via [`resolve_config`](#resolve_config)'s offline expansion + the same `externalPresets` / `endpoint` / `platform` opt-ins), so preset-provided `packageRules` are included. The dependency is described with optional synthetic fields — `depName`, `packageName`, `datasource`, `manager`, `depType`, `currentValue`, `currentVersion`, `packageFile`, `categories`, … — supply whatever you want to test against.

**Inputs:**

- `repoPath` (optional, string, max 4096 bytes) — absolute path to the repository root; the tool locates and expands its config. Use instead of `configContent`.
- `configContent` (optional, object, max ~1,000,000 bytes serialized) — inline config whose `packageRules` to test. Use instead of `repoPath`. (One of `repoPath` / `configContent` is required, never both — see [Common input rules](#common-input-rules).)
- `externalPresets` (optional boolean, default `false`), `endpoint` (optional, string, max 2048 bytes), `platform` (optional, enum `"github"` | `"gitlab"` | `"gitea"` | `"forgejo"` | `"bitbucket"`) — same semantics as [`resolve_config`](#resolve_config).
- `verbose` (optional boolean, default `false`) — return `unmatchedRules` and `unevaluatable` per rule (with the unmatched rules' bodies) instead of grouped (see the output shapes below).
- Synthetic dependency-context fields — all optional, all strings unless noted, supply whichever you're testing: `depName`, `packageName`, `datasource`, `manager`, `depType` (max 2048 bytes each), `depTypes` (string array, max 256 items), `currentValue`, `currentVersion`, `lockedVersion`, `versioning`, `packageFile`, `lockFiles` (array), `categories` (array), `repository`, `baseBranch`, `registryUrls` (array), `sourceUrl`, `newValue`, `newVersion`, `updateType`, `isBump` (boolean), `isBreaking` (boolean), `currentVersionTimestamp`, `mergeConfidenceLevel` (see each field's tool description for which matcher it feeds). `newVersion` feeds no matcher — it exists for the rendered names below (it is what Renovate derives `newMajor` / `newMinor` / `newPatch` from) and defaults to `newValue` when that is a single version rather than a range.

**Faithful by construction.** Rules are evaluated with Renovate's **real matchers** in a worker thread (see [Architecture — worker isolation for packageRules](architecture.md#worker-isolation-for-packagerules)), so match decisions are bit-faithful for the fields you supply. The crucial subtlety: a matcher returns `false` identically for "supplied-but-no-match" and "field-absent", so results are classified against what you actually passed:

- **`matchedRules`** — `{ index, rule, matchedBy, contributedConfig }`; `matchedBy` names the matchers that fired and `contributedConfig` is what the rule adds (match/exclude keys stripped).
- **`unmatchedRules`** — grouped by verdict: `{ decidedBy, ruleIndexes }`, one entry per distinct `decidedBy` list. `decidedBy` names the matcher(s) that returned a **trustworthy** false (their fields were supplied); an empty list groups rules that failed only on matchers listed under `unevaluatable`. With `verbose: true` it is one `{ index, rule, decidedBy }` per rule instead. Rule bodies are left out by default because a config extending `config:recommended` has several hundred rules; look a rule up by index in [`resolve_config`](#resolve_config)'s `packageRules`, or pass `verbose: true`.
- **`unevaluatable`** — grouped per matcher and reason: `{ matcher, reason, requiredFields, ruleIndexes, error? }` (`error` is the first rule's). With `verbose: true` it is one `{ ruleIndex, matcher, requiredFields, reason, error? }` per rule and matcher instead. Reasons: `missing-input-field` (you didn't supply a field the matcher reads), `needs-merge-confidence-api` (`matchConfidence` needs the merge-confidence API — impossible offline), `jsonata-may-reference-computed-fields` (advisory — a `matchJsonata` verdict may depend on post-lookup fields), `matcher-error`, or `unexpanded-nested-extends` (matcher `extends`: the rule still carries a nested preset that could not be resolved, so its matchers are incomplete; it is never reported as matched, contributes nothing to `effectiveConfig` or `rendered`, and turns `matchQuality` to `"preview"`).

The result is compact JSON. Template warnings from presets such as `replacements:*` (`{{…}}` tokens other than `{{argN}}`) are collapsed into one line, since they don't change which rules match.

Matchers that need post-lookup data you didn't supply (`matchUpdateTypes`, `matchIsBreaking`, `matchCurrentVersion`, `matchNewValue`, `matchCurrentAge`) surface as `unevaluatable`, never as silent non-matches. Also returned: `effectiveConfig` (the faithful merged config for the dependency, minus the echoed `packageRules`), `ruleCount`, `matchedRuleCount`, `matchQuality` (`"faithful"`; `"preview"` when a rule carries an unresolved nested `extends`, or when the worker was unavailable — then only `matchPackageNames` / `matchDepNames` / `matchManagers` / `matchDatasources` / `matchFileNames` / `matchCategories` are evaluated, glob-only), a `disclaimer`, and `warnings`.

Deprecated matcher keys (every key Renovate's `PackageRulesMigration` rewrites: `matchPackagePatterns`, `matchPackagePrefixes`, `excludePackageNames`, `paths`, …; the same generated list `lint_config` uses) are detected and warned about — Renovate migrates them before applying rules, but this tool evaluates the post-migration matchers, so run [`migrate_config`](#migrate_config) first. Run [`dry_run`](#dry_run) for full-fidelity confirmation.

**Rendered names (`rendered`).** The same call also shows what Renovate would *name* things for this dependency, so tuning `branchPrefix`, `additionalBranchPrefix`, `branchTopic`, `commitMessagePrefix`, `semanticCommit*`, `prTitle` or `groupName` doesn't need a `dry_run` round-trip:

- `branchName`, `commitMessage`, `prTitle`, and `groupName` (only when the merged config sets one) — rendered with Renovate's own template engine and branch-name generator (`generateBranchName`, including `branchNameStrict` and `hashedBranchLength`) against Renovate's option defaults ← the repo's resolved top-level config ← the synthetic dependency ← the matched rules' contributions. A `groupName` is rendered as a multi-update group (group `branchTopic` / `commitMessageTopic`, no `commitMessageExtra`), which is what Renovate does whenever two or more updates share the group.
- `renderQuality` — always `"preview"`, and `disclaimer` says why: the templates reference post-lookup fields (`newMajor`, `prettyNewVersion`, `newDigestShort`, …) that only a real lookup fills. The tool derives what it can — `is<UpdateType>` from `updateType`, `depNameSanitized` from `depName`, `parentDir` / `packageFileDir` from `packageFile`, `sourceRepo*` from `sourceUrl`, `newMajor` / `newMinor` / `newPatch` and `isSingleVersion` from `newVersion` / `newValue` via the `versioning` you supplied (default: semver) — and renders the rest empty, exactly as Renovate would with those fields absent.
- `missingTemplateVariables` — the post-lookup variables that actually reached the output with no value (found by rendering a second time with a sentinel in every unset post-lookup field, so variables in untaken `{{#if}}` branches are not reported). An empty list means every placeholder was filled; `["newMajor"]` means "supply `newVersion`".

Three situations are surfaced as `warnings`: when `semanticCommits` is `"auto"` (the default) and no `commitMessagePrefix` is set, the names carry no semantic prefix, because Renovate decides that from the repo's git history at run time (set it to `"enabled"` to preview the prefix); when a template in the config does not compile (a Handlebars syntax error), the `rendered` block is omitted and the warning carries the parse error — the match results above it stay faithful; and when the packageRules worker is unavailable (`matchQuality: "preview"`) the `rendered` block is omitted altogether, since the renderer lives in the same worker.

## `annotate_dry_run`

Attribute each proposed update in a `dry_run` report to the `packageRules` that caused it — "which of my rules produced these updates?". Stateless and offline: run [`dry_run`](#dry_run) first, then pass its report here.

Takes a report (inline `report` — raw `{ repositories }` or a full `dry_run` summary with a `report` key — `reportPath` **or** `logPath`, a Renovate debug log from a real bot run; the same shapes as [`dry_run_diff`](#dry_run_diff)) **plus** a config source (`repoPath` or `configContent`, with the same `externalPresets` / `endpoint` / `platform` opt-ins as [`resolve_config`](#resolve_config)). Updates are deduplicated by `(manager, packageFile, depName, updateType, newVersion)` (a dep's minor and major updates are kept apart) and each is matched — using the **real facts already in the report** — against the config's effective `packageRules` in a single worker round-trip.

**Inputs:**

- `report` (optional, object, max ~10,000,000 bytes serialized) — inline report (raw `{ repositories }` or a full `dry_run` summary with a `report` key). Use instead of `reportPath`.
- `reportPath` (optional, string, max 4096 bytes) — absolute path to a JSON report file (pair with `dry_run`'s `reportOutputPath`). Use instead of `report`.
- `logPath` (optional, string, max 4096 bytes) — absolute path to a Renovate JSON-lines debug log from a real run, read as a report (see [`dry_run_diff`](#dry_run_diff)). Use instead of `report` / `reportPath`. (One of `report` / `reportPath` / `logPath` is required, never two — see [Common input rules](#common-input-rules).)
- `repoPath` (optional, string, max 4096 bytes) — locates and expands the repo's config for its `packageRules`. Use instead of `configContent`.
- `configContent` (optional, object, max ~1,000,000 bytes serialized) — inline config whose `packageRules` to attribute against. Use instead of `repoPath`. (One of `repoPath` / `configContent` is required, never both — see [Common input rules](#common-input-rules).)
- `externalPresets` (optional boolean, default `false`), `endpoint` (optional, string, max 2048 bytes), `platform` (optional, enum `"github"` | `"gitlab"` | `"gitea"` | `"forgejo"` | `"bitbucket"`) — same semantics as [`resolve_config`](#resolve_config).

As in [`dry_run_diff`](#dry_run_diff), a report without `branches` (a `--platform=local` run) is read from `packageFiles[*].deps[].updates[]`, so `branchResult` / `prBlockedBy` are absent there.

Returns one `annotation` per update (`manager`, `packageFile`, `depName`, `currentVersion`, `newVersion`, `updateType`, `branchResult` / `prBlockedBy` when the report records them for the update's branch (real bot runs, e.g. via `logPath`), plus `matchedRules` and `unevaluatable` with the same shapes as [`test_package_rules`](#test_package_rules)), and two aggregate signals:

- **`rulesNeverMatched`** — indices of `packageRules` that matched no update in the report (a likely-dead-rule signal).
- **`fieldGaps`** — context fields the config's matchers needed but **no** update in the report carried (e.g. `datasource` is often absent from the report shape, so `matchDatasources` rules can't be evaluated). These updates' matchers appear under `unevaluatable` rather than as non-matches.

Also returns `matchQuality` (`"faithful"` / `"preview"`), `reportSource` (`"inline"` / `"reportPath"` / `"logPath"`), `ruleCount`, `updateCount`, a `disclaimer`, and `warnings` (including the deprecated-matcher-key warning that points at [`migrate_config`](#migrate_config)). Run [`dry_run`](#dry_run) for full-fidelity confirmation.

## `explain_dependency`

Answer the most common Renovate support question — "why was/wasn't dependency X updated?" — from an existing `dry_run` report. Stateless and offline (no CLI, no network): run [`dry_run`](#dry_run) first, then pass its report here.

The report already carries the answer: every extracted dependency under `repositories[*].packageFiles[manager][*].deps[]` has a `skipReason` / `skipStage`, an `updates` array, and `warnings`. `dry_run` either inlines the whole report (large, often truncated by clients) or collapses it to a path plus counts with `reportOutputPath`, so this tool walks it for you.

**Inputs.** A report — inline `report` (raw `{ repositories }` or a full `dry_run` summary with a `report` key), `reportPath` (absolute path; pair with `dry_run`'s `reportOutputPath`) **or** `logPath` (a Renovate JSON-lines debug log from a real bot run, see [`dry_run_diff`](#dry_run_diff)), the same shapes as [`annotate_dry_run`](#annotate_dry_run), never two together (see [Common input rules](#common-input-rules)) — plus `depName` (required). Matching is case-insensitive against both `depName` and `packageName`; exact by default, `partial: true` for substring matching. Optional `manager` restricts hits to one manager. Optionally add a config source — `repoPath` (same discovery as [`read_config`](#read_config)) or `configContent`, never both (see [Common input rules](#common-input-rules)) — to attach `matchedRules` per hit.

**Output.**

- **`verdict`** — one line: `not found in report`, `skipped: <skipReason>` (one entry per distinct reason when hits differ), `extracted; no lookup ran` (every non-skipped hit has no `updates` array, i.e. a `dryRunMode: "extract"` report, so nothing was looked up and the dependency is not known to be current), `up to date`, or `N update(s) available`, followed by `held: <result>` (one entry per distinct result) when Renovate recorded that the branch carrying an update was held back — see **Branch verdicts** below.
- **`hits`** — one per extracted occurrence: `repository`, `manager`, `packageFile`, `depName`, `packageName`, `currentValue`, `currentVersion`, `datasource`, `depType`, `skipReason`, `skipStage`, `updates` (`newVersion`, `newValue`, `updateType`, `branchName`, and `branchResult` / `prBlockedBy` when the report has branch data; absent when the report came from `dryRunMode: "extract"`, where no lookup runs), `warnings` (`topic`, `message`), and — when a config source was given — `matchedRules` (`index`, `rule`, `matchedBy`, `contributedConfig`; the same entry shape as [`test_package_rules`](#test_package_rules)) and `unevaluatable` (`ruleIndex`, `matcher`, `requiredFields`, `reason`; the same shape as [`annotate_dry_run`](#annotate_dry_run) — rules the report cannot decide, e.g. `matchUpdateTypes` on a hit with no `updateType`, listed rather than silently treated as non-matches), both evaluated with Renovate's real matchers in the same worker as [`test_package_rules`](#test_package_rules).
- **`hints`** — remedies. `not found` points at `enabledManagers`, `fileMatch` / `managerFilePatterns`, `ignorePaths`, and a `dryRunMode: "extract"` re-run; a small hand-maintained map turns the common skip reasons (`ignored`, `disabled`, `invalid-value`, `unsupported-datasource`, `github-token-required`, `internal-package`, …) into a one-line fix, and unknown reasons get a generic hint.
- **Branch verdicts.** "The update exists, so why is there no PR?" is answered by Renovate's own record: each `repositories[*].branches[]` entry carries `result` (a `BranchResult`) and `prBlockedBy`, and each update is joined to its branch on `branchName` within the same repository (`branchResult`, `prBlockedBy`). These results are held states and get a remedy hint each: `pending` (`minimumReleaseAge`, `minimumReleaseAgeBehaviour`, `internalChecksFilter`, `prCreation`), `needs-approval` / `needs-pr-approval` (`dependencyDashboardApproval`, `prCreation: "approval"`), `not-scheduled` / `update-not-scheduled` (`schedule`; points at [`explain_schedule`](#explain_schedule)), `pr-limit-reached` / `branch-limit-reached` / `commit-hourly-limit-reached` (`prHourlyLimit`, `prConcurrentLimit`, `branchConcurrentLimit`, `commitHourlyLimit`; points at [`explain_config`](#explain_config)), `commit-per-run-limit-reached` (the operator's global `prCommitsPerRunLimit`) and `minimum-group-size-not-met` (`minimumGroupSize`). Other results (`pr-created`, `done`, `automerged`, …) are carried on the update but are not reported as held. **Only real bot runs record branch results**: a `--platform=local` run (what [`dry_run`](#dry_run) does by default) forces Renovate's `dryRun` to `lookup`, so its report has `branches: []` and no `held:` text is emitted — the hints say so and point at `logPath` (a debug log from the production bot).
- **`relatedProblems`** — report-level and per-repository `problems` entries whose message (or structured `depName` / `packageName`) mentions the dependency; repo-level entries carry a `repository` key.
- **`reportSource`** (`"inline"` / `"reportPath"` / `"logPath"`), `configPath` and `matchQuality` (`"faithful"` / `"preview"`, only when a config source was given), and `warnings`. If the matcher worker is unavailable the tool degrades to the same approximate glob-only preview as `annotate_dry_run` and says so in `warnings`.

## `explain_schedule`

Answer "when will this schedule actually run?". [`lint_config`](#lint_config)'s `invalid-schedule` rule only says whether a schedule parses; this tool reports whether it is active right now and the next run windows, in both UTC and the config's timezone — the usual way to catch a `before 4am on Monday` that was meant in Berlin time but runs in UTC, a cron with the wrong field order, or an entry that never fires.

**Inputs:**

- `schedule` (required, string or string array, max 32 entries × 256 bytes) — the schedule exactly as written in the config: later-text (`before 4am on Monday`, `every weekend`, `after 10pm`) and/or cron with `*` as minutes (`* 0-3 * * 1`). Same shape as the `schedule` / `automergeSchedule` options and a `packageRules` entry's `schedule`.
- `timezone` (optional, string, max 128 bytes) — IANA zone, e.g. `Europe/Berlin`: the config's `timezone`. When omitted the schedule is evaluated in **UTC** — which is what Renovate does when the config sets no `timezone` and its runner's clock is UTC (the hosted app and most containers) — and the result says so (`timezoneAssumed: true` plus a `warnings` entry).
- `from` (optional, string, max 64 bytes) — ISO 8601 instant to evaluate from, e.g. `2026-10-29T12:00:00Z`. Defaults to now. An unparseable value is `isError` (`from must be an ISO 8601 timestamp`).
- `count` (optional, integer 1–50, default 5) — how many upcoming windows to return.

**Output** (JSON, also returned as `structuredContent` — see [Common input rules](#common-input-rules)):

- `schedule` (normalised to an array), `timezone` (the effective zone), `timezoneAssumed`, `from` (`{ utc, local }`).
- `valid` — Renovate's own verdict. When `false`, `error` carries Renovate's message verbatim (`Invalid schedule: "0 3 * * *" has cron syntax, but doesn't have * as minutes`, `Invalid schedule: Unsupported timezone …`, …) and `renovateBehavior` spells out the consequence: Renovate logs a warning and **ignores the schedule**, updating on every run. This is a result, not `isError`.
- `alwaysActive` — `true` for `at any time` / an empty schedule (Renovate never consults the clock; `windows` is empty).
- `activeNow` — whether the schedule matches at `from`; when it does, `activeUntil` (`{ utc, local }`) is the end of the current window (absent if it is still active at the end of the horizon).
- `windows` — the next `count` windows that **start after** `from`, in order: `{ start: { utc, local }, end: { utc, local }, hours }` with an exclusive `end`.
- `horizonDays` (366), `truncated` (`true` when fewer than `count` windows start inside the horizon), `warnings`, `disclaimer`.

**Faithful by construction.** The windows are computed with Renovate's **own** validator and matcher — `hasValidSchedule`, `hasValidTimezone`, `cronMatches` and the `@breejs/later` text matcher Renovate ships — in a worker thread (see [Architecture — worker isolation for schedules](architecture.md#worker-isolation-for-schedules)). Renovate's `isScheduledNow` reads the wall clock, so the worker replicates its per-entry check with an injectable instant and probes every local hour over a 366-day horizon; Renovate forbids minutes in both schedule forms, so hourly probes are exact and every window edge lies on a local hour. A parity test pins the replication against `isScheduledNow` itself. Quirks are reproduced on purpose: the `at any time` short-circuit looks at the **first** entry only, `every month` / `monthly` expand to `before 5am on the first day of the month`, and a single entry combining `after …` and `before …` (`after 10pm and before 5am`) is ANDed by the parser and never fires — the tool reports zero windows and a warning telling you to split it.

Keep in mind that Renovate only *starts* work on a run that falls inside a window: the real PR time also depends on how often your Renovate runs. There is no approximate fallback — if the worker cannot load, the call is `isError` with `explain_schedule failed: …`. First call carries a one-time cold-load cost of a few seconds.

## `explain_paths`

Answer "which files will Renovate actually scan, and why is my `test/` manifest missing?". `ignorePaths`, `includePaths` and `packageRules[].matchFileNames` fail silently, and presets add patterns you never wrote — `config:recommended` extends `:ignoreModulesAndTests`, which ignores `**/test/**`, `**/tests/**`, `**/examples/**`, `**/__tests__/**`, `**/__fixtures__/**`, `**/vendor/**`, `**/node_modules/**` and `**/bower_components/**`.

**Inputs:**

- `repoPath` (required, string, max 4096 bytes) — repository root whose files are evaluated. Follows the [Common input rules](#common-input-rules).
- `configContent` (optional, object) — evaluate this config instead of the repo's own config file (e.g. a draft before `write_config`). Unlike the config-source tools, it is combined **with** `repoPath`, which still supplies the file list. Without it, a repo with no Renovate config is `isError` (`No Renovate configuration found in <repoPath>.`).
- `externalPresets`, `endpoint`, `platform` — same semantics as [`resolve_config`](#resolve_config).
- `maxFiles` (optional, integer 1–1,000,000, default 50,000) — cap on listed files evaluated; truncation is reported in `summary.truncated` and `warnings`.

**How it works.** The config is resolved with the same preset expansion and worker-isolated `mergeChildConfig` as `resolve_config`, and every pattern is attributed with [`explain_config`](#explain_config)'s provenance (`<own>`, a preset reference, or `<renovate default>` when `ignorePaths` is unset and Renovate's default `**/node_modules/**` / `**/bower_components/**` applies — the option is non-mergeable, so setting it replaces the default). Files are listed like Renovate's local platform: `git ls-files`, falling back to a full directory walk (nothing pruned, `.git/` excepted) with a warning when `repoPath` is not a git work tree. The filter mirrors Renovate's `getIncludedFiles` / `filterIgnoredFiles` exactly — `includePaths` is exact-path-or-glob and applied first; `ignorePaths` is **substring-or-glob**; both use case-sensitive `minimatch` with `{ dot: true }`. A unit test runs Renovate's own `file-match.js` as an oracle. `matchFileNames` entries are evaluated against the kept files with Renovate's `matchRegexOrGlob` semantics (case-insensitive globs, `/…/` regexes in the timeout-guarded worker).

**Output** (JSON):

- `path` (the located config file, when not using `configContent`).
- `patterns` — one entry per `includePaths` / `ignorePaths` entry: `{ field, index, pattern, source, via, matchKind, matchedCount, sampleFiles }`. `matchKind` is `exact` / `glob` for include entries, `glob` / `substring` for ignore entries (`substring` = every hit came only from the substring branch), `none` when nothing matched. `ignorePaths` counts are taken against the include-filtered list, in Renovate's order.
- `deadPatterns` — `{ field, index, pattern, source }` for patterns that match no file, including `packageRules[i].matchFileNames` entries. Only patterns from your own config (`<own>`) or an external preset are listed: an unmatched built-in default like `**/bower_components/**` is not something to fix.
- `substringOnlyHits` — `{ file, pattern, suggestedGlob, suggestedGlobMatches }` for files dropped **only** because an `ignorePaths` entry is a substring of the path (no ignore glob matched). `ignorePaths: ["test"]` drops `src/latest/package.json` this way; `suggestedGlob` is the glob that was probably meant (`**/test/**`), and `suggestedGlobMatches: false` marks hits the suggestion would not drop — the likely surprises, listed first. Capped at 50 entries (`summary.substringOnlyHitCount` has the total).
- `matchFileNames` — `{ rule, description?, source, index, pattern, matchedCount, sampleFiles }` per `packageRules[rule].matchFileNames[index]`, counted against the kept files: the repo-wide complement to `test_package_rules`' single-`packageFile` check.
- `summary` — `{ fileListSource: "git" | "walk", totalFiles, evaluatedFiles, truncated, keptCount, excludedByIncludePaths, excludedByIgnorePaths, substringOnlyHitCount }`.
- `mergeQuality`, `presetsUnresolved`, `warnings`, `disclaimer`.

**Limits.** Manager-level overrides such as `nuget.ignorePaths` (set by `:ignoreModulesAndTests`) replace the top-level list for that manager only; they are named in `warnings` but not evaluated. Built-in managers' own `managerFilePatterns` are not applied — `keptCount` is the input to every manager, not what each one extracts; run [`dry_run`](#dry_run) with `dryRunMode: "extract"` for that. Remote platforms list the base branch's committed tree, so uncommitted files can differ from a hosted run.

## `migrate_config`

Apply Renovate's built-in config migrations (deprecated key renames like `masterIssue` → `dependencyDashboard`, template-variable rewrites, `packageRules` matcher consolidation, `host-rules` unification, …) and return the migrated config plus a unified diff.

Does **not** write — chain with [`write_config`](#write_config) to persist.

**Inputs:**

- `configPath` (optional, string, max 4096 bytes) — absolute path to a JSON or JSON5 config file to migrate. Use instead of `configContent`.
- `configContent` (optional, object, max ~1,000,000 bytes serialized) — inline config object to migrate. Use instead of `configPath`. (One of the two is required, never both — see [Common input rules](#common-input-rules).)

Runs in an isolated worker thread so the main MCP server process never imports the `renovate` package; first call carries a one-time cold-load cost of a few seconds. See [Architecture — worker isolation for migration](architecture.md#worker-isolation-for-migration).

## `write_config`

Validate, then atomically write a config to disk. A failed validation must never leave a broken config on disk. In service mode the tool exists only when the operator enabled it, and it opens a pull request instead: see [Service mode: a pull request](#service-mode-a-pull-request). Everything up to that heading describes stdio.

**Inputs:**

- `repoPath` (required, string, max 4096 bytes) — absolute path to the repository root.
- `config` (required, object, at most 1,000,000 bytes serialized) — the Renovate config to write.
- `filename` (optional, string, max 512 bytes, default `renovate.json`) — target path relative to `repoPath`; one that escapes `repoPath` is refused.
- `force` (optional, boolean, default false) — write even if validation fails. Requires `confirmForce`.
- `confirmForce` (optional) — must be the literal `"YES_OVERRIDE_VALIDATION"` when `force` is true; without it the call returns `isError` with `reason: "force-confirmation-missing"`.

`repoPath` follows the [Common input rules](#common-input-rules): the repository directory must already exist (the tool creates subdirectories named by `filename`, never the repo itself; a refused or failed write removes the directories it created for that write, and directories that already existed are kept), and a symlinked target file is written through rather than replaced (a dangling link is replaced by a regular file; `package.json` / `.json5` handling follows the requested `filename`). An existing target keeps its permission bits on overwrite, and a new file gets the default mode for the process umask.

**Round-trip preservation.** When the target file already exists and parses as JSON-with-comments, edits go through a round-trip serializer that preserves comments, key order, trailing commas, blank-line groupings, and any unrelated trivia — only the keys the caller actually changed are rewritten. Brand-new file writes (no prior file at the target path) fall back to plain `JSON.stringify(config, null, 2) + "\n"` — byte-identical to pre-round-trip behavior. The result reports which branch ran as `mode: "round-trip"` or `mode: "fresh-write"` (alongside `wrote`, `path`, `bytes`, `valid`, and `validationOutput` / `warnings` when present). See [Architecture — round-trip writer](architecture.md#round-trip-writer).

**`package.json` targets.** With `filename: "package.json"` the Renovate config lives under the top-level `renovate` key, so the round-trip edit is scoped to that key: `name`, `version`, `dependencies`, every other key, comments, and ordering are left untouched, and the `renovate` key is added if absent. Validation runs on the Renovate slice alone (written to its own temp file, never named `package.json`, removed afterwards) — the validator would otherwise reject `name` / `version` / `dependencies` as unknown options. The tool will not create a `package.json` just to hold Renovate config.

**Refusal reasons (part of the documented contract):**

- `reason: "json5-not-jsonc-compatible"` — `.json5` files that lean on JSON5-only syntax (unquoted keys, single-quoted strings, hex literals, etc.) cannot round-trip safely.
- `reason: "existing-file-unparseable"` — the file on disk doesn't parse as JSON / JSONC.
- `reason: "package-json-missing"` — `filename` is `package.json` but no such file exists; write `renovate.json` instead.
- `reason: "validator-timeout"` — the validator ran but overran its 30 s budget, so the config was **not** validated. `validationOutput` says `timed out after`; the hint is to retry or check machine load, not to reach for `force: true`.

The first two hint at `force: true` as the escape hatch (except for an unparseable `package.json`, which `force` never rewrites — fix it by hand). `package-json-missing` and `validator-timeout` suggest no `force` escape hatch.

`force: true` without the `confirmForce` sentinel is refused with `reason: "force-confirmation-missing"` before anything is read or written. A validator that cannot be spawned yields `reason: "validator-unavailable"` (fix `RENOVATE_CONFIG_VALIDATOR_BIN` or reinstall); a timeout is never reported as unavailable, and `validation-failed` is reserved for a config the validator actually rejected.

**`force: true` is destructive.** Pair it with `confirmForce: "YES_OVERRIDE_VALIDATION"` (the literal sentinel makes accidental overrides under prompt-injected tool calls harder). `force: true` skips both validation AND the round-trip path and rewrites the file with a clean `JSON.stringify` rendering — the user has accepted a clean rewrite. **Exception: `package.json`.** There `force: true` skips validation only; the nested round-trip at the `renovate` key still runs, because a whole-file rewrite would destroy the rest of the manifest.

### Service mode: a pull request

Offered only when the service runs with `RENOVATE_MCP_WRITE_TOKEN` ([ADR-0012](adrs/0012-service-mode-pull-requests.md)). Without it the tool is not listed. With it, `write_config` fetches `repo`, runs the same edit and validation on the fetched copy, and only when the config validates pushes one commit with that one file to the service's own branch for the base branch and opens a pull request (a merge request on GitLab) against it. It writes to no other branch and never merges anything.

**One request per base branch.** The branch is `renovate-mcp/config-<base>` (a base name with other characters than letters, digits, `.`, `_` and `-` is rewritten and gets a short hash). A later call for the same repository and base does not open a second request: it replaces the service's commit on that branch, now on top of the current base, and updates the open request's title and description. When the earlier request was merged or closed, a new one is opened. The service replaces the branch only while its tip is the service's own commit; after someone else committed to it the call is refused (`branch-modified`).

**Inputs:**

- `repo` (required, string) — `owner/repo` on the service's platform, on the allowlist.
- `ref` (optional, string) — base branch of the pull request. Default: the repository's default branch. A tag is refused (`ref-not-a-branch`).
- `config` (required, object, at most 1,000,000 bytes serialized) — the Renovate config.
- `filename` (optional, default `renovate.json`) — one of the locations Renovate reads: `renovate.json`, `renovate.jsonc`, `renovate.json5`, the same three under `.github/` and `.gitlab/`, `.renovaterc`, `.renovaterc.json`, `.renovaterc.jsonc`, `.renovaterc.json5`, `package.json`. Anything else is rejected by the schema.
- `title` (optional, one line of visible text, at most 200 characters; control and formatting characters are rejected) — pull request title and commit subject. Default `Configure Renovate`, or `Update Renovate config` when the file exists.
- `body` (optional, at most 20,000 characters) — pull request description. A line saying that the request was opened through renovate-mcp and that the config passed the validator is always appended.

There is no `force` and no `confirmForce`: a config that fails validation is never pushed. Round-trip preservation and the `package.json` handling are as above.

**Result.** `wrote`, `path`, `mode`, `bytes`, `valid`, then `baseBranch`, `branch` (`renovate-mcp/config-<base>`, chosen by the server), `commit` and `pullRequest`: `number`, `action` (`opened`, or `updated` when an open request from the branch was reused), and `url` when the platform's link points at the clone host. `warnings` appears when the branch was updated but the request's title and description could not be. The commit is authored as the service's `RENOVATE_MCP_GIT_AUTHOR`. With `title` or `body` omitted, an updated request gets the defaults again.

**Refusals** (`wrote: false`, `reason`, `hint`; `isError` except for `no-changes`):

- `no-changes` — the file on the base branch already has exactly this content. Nothing is pushed. Not an error.
- `ref-not-a-branch` — `ref` named a tag.
- `branch-modified` — the service's branch for this base has a commit the service did not make, or its open request targets another base branch. Nothing is pushed. Merge or close that request and delete the branch, then call again.
- `commit-failed`, `push-failed`, `pull-request-failed` — the stage that failed. `pull-request-failed` with `branch` and `branchRemoved: false` means the branch is on the host without a request; the next call opens one from it.
- `target-not-a-regular-file` — `filename`, or a directory on the way to it, is a symlink or not a regular file in the repository.
- `json5-not-jsonc-compatible`, `existing-file-unparseable`, `package-json-missing`, `validation-failed`, `validator-unavailable`, `validator-timeout` — as in stdio, with hints that name what to change in the repository or the config, never `force`. `validationOutput` names `filename`, not a temporary file.
- `commit-failed` — git could not commit the file in the fetched copy, or the repository's `.gitattributes` (an encoding or a filter) would make the committed file differ from the validated one.
- `push-failed` — the write token cannot push to the repository, the host refused the push, or it timed out. git's output is logged on the service, not returned.
- `pull-request-failed` — the branch was pushed but the platform refused the request, did not answer in 30 s, or answered without a request number. The hint carries the HTTP status and the platform's message. The branch is deleted again; `branchRemoved: false` with a `branch` means it is still there.

A repository that is not allowlisted or cannot be fetched fails like any other service-mode call, before anything is written.

## `renovate://presets`

Markdown index of all built-in presets grouped by namespace.

## `renovate://presets/{namespace}`

Markdown listing for a single namespace (e.g. `renovate://presets/config`) — cheaper than the full index when you only want to browse one namespace.

## `renovate://preset/{name}`

Expanded JSON body for one preset (e.g. `renovate://preset/config:recommended`).

## `renovate://options`

Markdown index of all Renovate config options, split into "Repository config options" and "Global / self-hosted-only options" sections. Each line names the option's type and a truncated description, tagged `[deprecated]` / `[experimental]` where applicable. Fetch `renovate://option/{name}` for one option's full definition.

## `renovate://option/{name}`

Full definition of a single Renovate config option as JSON (e.g. `renovate://option/rangeStrategy`) — description, type, default, `allowedValues`, `globalOnly`, `deprecationMsg`, and the rest of the snapshot fields listed in [Architecture](architecture.md).

## `renovate://managers`

Markdown list of all manager names accepted by `matchManagers` / `excludeManagers`, plus a "Custom managers" section noting the `custom.`-prefixed form (e.g. `custom.regex`).

## `renovate://datasources`

Markdown list of all built-in datasource ids accepted by `matchDatasources` and `customManagers[].datasourceTemplate`. Custom datasources defined under `customDatasources` are referenced as `custom.<name>` and are not listed.

## Prompts

MCP prompts package the documented multi-tool workflows into ready-to-run starting points. Claude Code surfaces each one as a slash command, e.g. `/mcp__renovate__design-renovate-config`. Every prompt calls `check_setup` first with the same `repoPath`, and calls `write_config` only after the user explicitly confirms.

### `design-renovate-config`

**Arguments:** `repoPath` (required) — absolute path to the repository root. `intent` (optional) — free-text description of what Renovate should do.

Drives `check_setup` → `read_config` → `suggest_presets` (with `intent`) → `resolve_config` + `explain_config` on the resulting draft → `validate_config` + `lint_config` + `explain_paths` → `dry_run` with the draft as `configContent` (it runs in a temporary copy, nothing is written) → `write_config` on confirmation.

### `debug-package-rule`

**Arguments:** `repoPath` (required) — absolute path to the repository root. `depName` (optional) — the dependency to investigate.

Drives `check_setup` → `read_config` → `test_package_rules` for the (hypothetical) dependency (which rules match, and the `rendered` branch / commit / PR names with their `missingTemplateVariables`) → `dry_run` with `reportOutputPath` → `annotate_dry_run` on that report → `explain_dependency` for the dependency's `skipReason`, updates and matched rules → a verdict naming the packageRules index/indices and matcher(s) that decided the outcome, and the names the matched rules produce.

### `author-custom-manager`

**Arguments:** `repoPath` (required) — absolute path to the repository root. `description` (required) — what to extract, and from which files.

Drives drafting a `customManagers` entry (regex or jsonata) → `preview_custom_manager` iteratively until the hits look right → `validate_config` + `lint_config` → `dry_run` with the full draft config (existing config plus the new entry) as `configContent` (it runs in a temporary copy, nothing is written) → `write_config` on confirmation.

### `onboard-repo`

**Arguments:** `repoPath` (required) — absolute path to the repository root. `intent` (optional) — free-text description of what Renovate should do.

For a repo with no Renovate config yet (if `read_config` finds one, it redirects to `design-renovate-config`). Drives `check_setup` → `read_config` (expecting no config) → `dry_run` with `dryRunMode: "extract"` to detect managers and package files → `suggest_presets` with a query built from the detected ecosystems plus `intent` → `lint_config` + `validate_config` + `explain_paths` on the draft → a full `dry_run` with the draft as `configContent` (it runs in a temporary copy, nothing is written) → `write_config` on confirmation.

### `check-config-after-upgrade`

**Arguments:** `repoPath` (required) — absolute path to the repository root. `fromVersion` (optional) — the Renovate version the bot ran before the upgrade. `toVersion` (optional) — the version it runs now. Both versions must be a single token (letters, digits, `.`, `_`, `+`, `-`); anything else is rejected.

For "I upgraded my Renovate bot — does my config need changes, and what's new for this repo?". Drives `check_setup` (compares the Renovate version this server runs with `toVersion`, or asks for it) → `read_config` → `migrate_config` + `lint_config` + `validate_config` for required changes → `dry_run` with `dryRunMode: "extract"` to detect managers → feature discovery → a two-part summary (required changes, optional features tied to the repo) → `write_config` on confirmation.

Every check runs against the Renovate version bundled with (or configured for) this server, not the user's bot; the prompt has the model call out a mismatch first. The server has no version-to-version diff data and does not fetch release notes itself: feature discovery uses Renovate's release notes when the client can read them, and otherwise falls back to `renovate://options` / `renovate://managers`, which show what exists in the bundled version, not what is new. The model is told to state which source it used.
