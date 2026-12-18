# Security & secrets

How `renovate-mcp` handles tokens, where to put them, and the validation it applies to outbound URLs.

## Where env vars must live

**MCP servers do NOT inherit your shell env.** Tokens (and every other env var — `COMPOSER_AUTH`, `RENOVATE_HOST_RULES`, `RENOVATE_PLATFORM`, …) must be set via the `env` key in `claude_desktop_config.json` / `.mcp.json`, not your shell. The MCP server runs as a child of the client; exporting `GITLAB_TOKEN` in your terminal does not reach it.

This is the single most common setup mistake. If `dry_run` returns 0 updates silently or `resolve_config` refuses to fetch a private preset, check this first.

## Token resolution

**Env-var auth is the preferred path, and every token is bound to a host** (ADR-0008, `src/lib/hostTokens.ts`). A request never carries a token that belongs to another platform.

**Preset fetching** (`resolve_config`, `explain_config`, `resolve_config_diff`, `test_package_rules`, `annotate_dry_run`, `explain_paths` with `externalPresets: true`) builds the same host rule list `dry_run` hands to Renovate, then picks the token for a request to host H of platform P the way Renovate's own host-rule lookup does:

1. One rule per platform: `<P>_TOKEN` (`GITHUB_TOKEN`, `GITLAB_TOKEN`, `GITEA_TOKEN`, `FORGEJO_TOKEN`, `BITBUCKET_TOKEN`) on P's bound host — the `RENOVATE_ENDPOINT` host when `RENOVATE_PLATFORM` is P, otherwise P's public host (github.com, gitlab.com, gitea.com, code.forgejo.org, bitbucket.org; subdomains such as api.github.com included, look-alikes such as `evilgitlab.com`, `gitlab.com.evil.example` or `gitlab.com.` not). On the home platform's rule `RENOVATE_TOKEN` comes first, as in Renovate, which uses `RENOVATE_TOKEN` for its platform rule and deletes `GITLAB_TOKEN` and friends from its env; `<P>_TOKEN` is the fallback there.
2. Then one rule per `RENOVATE_MCP_HOST_TOKENS` entry.
3. Last, `GITHUB_COM_TOKEN` on github.com, where Renovate itself appends it.

Of the rules with hostType P whose host matches H and whose variable is set, the one with the longest `matchHost` wins, and the later one on a tie. So a host-token entry beats the platform token for the same host, `GITHUB_COM_TOKEN` beats `GITHUB_TOKEN` on github.com, and an entry for `api.github.com` beats `GITHUB_COM_TOKEN` there.

The **home** comes from the server env only: `RENOVATE_PLATFORM` (a hosted platform) and `RENOVATE_ENDPOINT`. Without a hosted `RENOVATE_PLATFORM` there is no home: nothing defaults to github, and `RENOVATE_TOKEN` is not sent anywhere. A `RENOVATE_PLATFORM` that is not a hosted platform (`local`, `azure`, …) leaves no home either.

**Call inputs and repository content never bind a token.** A tool's `platform` / `endpoint` input, `dry_run`'s `presetPlatform`, and the platform `dry_run` derives from the repo's origin remote decide where requests go (`local>` routing), never which env token they carry. The threat is a call steered by a prompt injection, or an untrusted repository whose `.git/config` names some host: if routing could move a token, either could send `RENOVATE_TOKEN` or `GITLAB_TOKEN` to a host of its choosing. So a `local>` preset routed to a host that only the call or the origin names is fetched without an env token, unless a `RENOVATE_MCP_HOST_TOKENS` entry covers that host. A self-hosted endpoint used per call needs `RENOVATE_PLATFORM` + `RENOVATE_ENDPOINT` on the server, or a host-token entry.

This reverses two earlier rules. `RENOVATE_TOKEN` no longer wins for every platform: a GitHub token set as `RENOVATE_TOKEN` is not sent to gitlab.com. And a `platform` / `endpoint` on the call no longer makes its host the token home. An auth failure names the variables it tried, or says that no token is bound to the host.

**`RENOVATE_MCP_HOST_TOKENS`** covers the hosts the rules above don't: a JSON array of `{"matchHost", "hostType", "tokenEnv"}` objects. `tokenEnv` names *another* env var that holds the token, so no secret is written into this variable:

```json
[{ "matchHost": "gitlab.example.com", "hostType": "gitlab", "tokenEnv": "ACME_GITLAB_TOKEN" }]
```

`matchHost` is a bare lowercase host (subdomains match too, as in Renovate) or an `https://` URL prefix without credentials. `hostType` is a lowercase Renovate host type. `tokenEnv` is a variable name. At most 256 entries; every entry must have exactly these three keys. One malformed entry rejects the whole variable, and every fetch-enabled call then returns `isError` instead of fetching. The error names the entry index and field, never the value. An entry whose `tokenEnv` is unset is skipped.

**`dry_run`** applies the same binding to the Renovate it spawns. Renovate reads only `RENOVATE_TOKEN` as its platform token and deletes `GITHUB_TOKEN` / `GITLAB_TOKEN` / `BITBUCKET_TOKEN` from its env, so:

- On a remote run (`platform: github` / `gitlab`) the API host is `endpoint`, else `RENOVATE_ENDPOINT` when it belongs to that platform, else the public API. The `token` input, else the token the list above picks for the API host (`GITHUB_COM_TOKEN` left out), is exported as `RENOVATE_TOKEN`. No such token → `isError` before spawning; an `endpoint` that only the call names therefore needs a host-token entry or the `token` input.
- Under `platform=local` the child gets no `RENOVATE_TOKEN`: an inherited one is removed from the child env, because Renovate's platform rule there has hostType `local` and no host. `RENOVATE_TOKEN` still reaches Renovate as the host rule on the env home host, never on the route of flattened local presets unless that route is the env home.
- The rule list above (without `GITHUB_COM_TOKEN`, which Renovate turns into its own rule from env) is written into a temp config as `hostRules`, ahead of any per-call `hostRules`. With an operator `RENOVATE_CONFIG_FILE`, it travels in `RENOVATE_ADDITIONAL_CONFIG_FILE` instead; with both set it is skipped with a warning.

Renovate's own `<HOSTTYPE>_<HOST>_TOKEN` style variables (for example `NPM_REGISTRY_EXAMPLE_COM_TOKEN`) still reach the child, but Renovate only reads them when `RENOVATE_DETECT_HOST_RULES_FROM_ENV=true` is also set on the MCP server.

Gitea / Forgejo tokens go out as `Authorization: Bearer …`; Bitbucket tokens as HTTP Basic auth under the `x-token-auth` pseudo-user (Atlassian API tokens starting with `ATAT` under `x-bitbucket-api-token-auth`), mirroring the Bitbucket platform in Renovate itself.

## Other env vars the server reads

- `RENOVATE_BIN` / `RENOVATE_CONFIG_VALIDATOR_BIN` — override which `renovate` / `renovate-config-validator` binary `validate_config`, `dry_run`, and `write_config` spawn. When set, the override always wins over the bundled binary (see [Architecture — Shell out, don't import](architecture.md#shell-out-dont-import)).
- `RENOVATE_MCP_REQUIRE_CLI=false` — suppresses the startup "partial availability" banner for users who only intend to use the offline tools.
- `RENOVATE_ENDPOINT` — with `RENOVATE_PLATFORM`, the home host that `RENOVATE_TOKEN` (and the home platform's own token) is bound to. Also read by `check_setup` (when called with a `repoPath`) as one step in its endpoint-probe precedence, and by `dry_run` and the `resolve_config` family as the routing fallback when the `endpoint` input is unset — but only when the call's `platform` input is unset or equals `RENOVATE_PLATFORM`; otherwise it is ignored for routing and `dry_run` removes it from the child's environment. See [Platform setup](platform-setup.md).
- `RENOVATE_PLATFORM` — the home platform for token binding, whatever a call passes, and `dry_run`'s platform fallback.
- `RENOVATE_MCP_HOST_TOKENS` — extra host-scoped tokens by reference, see [Token resolution](#token-resolution).
- `RENOVATE_CONFIG_FILE` / `RENOVATE_ADDITIONAL_CONFIG_FILE` — when the operator sets them, `dry_run` passes them through untouched and puts its host-rules file in whichever is free; with both set it skips the env-token rules (warning) and refuses per-call `hostRules`.
- `RENOVATE_BASE_BRANCH_PATTERNS` — set (JSON-encoded) on the Renovate child spawned by `dry_run` when `baseBranches` is passed, since `baseBranchPatterns` is `cli:false` in Renovate and has no CLI flag.

### Service mode

`renovate-mcp serve` runs the server over HTTP instead of stdio: `POST /mcp` serves MCP statelessly (no session id), `GET /healthz` and `GET /readyz` answer `200 ok` without a token and reveal no configuration. On `/mcp` the checks run in this order: `Host` (403), `Origin` (403), bearer token (401, `WWW-Authenticate: Bearer`, with OAuth on `Bearer resource_metadata="…"`); a refused request never reaches the MCP handler. The bearer token is `RENOVATE_MCP_AUTH_TOKEN` or, with OAuth on, an access token the service issued ([below](#service-mode-oauth-for-hosted-connectors)). The OAuth endpoints get the same `Host` and `Origin` checks. A body over twice the inline-report cap plus 1 MiB gets 413. `SIGTERM` kills running children, sweeps the temp directories and exits.

The service refuses to start (exit 1, one line on stderr, never listens) when `RENOVATE_PLATFORM` is not a hosted platform, when none of `RENOVATE_MCP_AUTH_TOKEN` (a whitespace-only value counts as unset), `RENOVATE_MCP_OAUTH_PROVIDER` and `RENOVATE_MCP_ALLOW_UNAUTHENTICATED=true` is set, when `RENOVATE_MCP_OAUTH_PROVIDER` is set together with `RENOVATE_MCP_ALLOW_UNAUTHENTICATED=true` or its settings are incomplete or malformed ([below](#service-mode-oauth-for-hosted-connectors)), when `RENOVATE_MCP_ALLOWED_REPOS`, `RENOVATE_MCP_ALLOWED_HOSTS`, `RENOVATE_MCP_ALLOWED_ORIGINS` or `RENOVATE_MCP_HOST_TOKENS` is malformed, when `RENOVATE_ENDPOINT` is not `https://`, when `git` or the Renovate binaries cannot be run, when the value of `RENOVATE_MCP_WRITE_TOKEN` is also set in another variable, when a `RENOVATE_MCP_HOST_TOKENS` entry names it, when `RENOVATE_MCP_GIT_AUTHOR` (with a write token set) is not `Name <email>`, or when `git` is older than 2.32 (the clone hardening below travels in `GIT_CONFIG_COUNT`/`KEY_n`/`VALUE_n` and `GIT_CONFIG_GLOBAL`, which older git silently ignores). `RENOVATE_MCP_AUTH_TOKEN`, `RENOVATE_MCP_WRITE_TOKEN`, `RENOVATE_MCP_OAUTH_CLIENT_SECRET` and `RENOVATE_MCP_OAUTH_SIGNING_KEY` are never passed on to a child process.

| Variable | Default | Meaning |
|---|---|---|
| `RENOVATE_MCP_PORT` | `8080` | Listen port. Binds all interfaces. |
| `RENOVATE_MCP_AUTH_TOKEN` | unset | When set, every MCP request needs `Authorization: Bearer <value>`. Compared in constant time. |
| `RENOVATE_MCP_ALLOW_UNAUTHENTICATED` | unset | `true` starts the service without a bearer token, for deployments behind an authenticating proxy. |
| `RENOVATE_MCP_ALLOWED_REPOS` | unset | JSON array of glob patterns matched against the `repo` input (`["acme/*", "platform/**"]`). Unset or `[]` means **no** repository may be fetched; `["**"]` allows all. |
| `RENOVATE_MCP_ALLOWED_HOSTS` | unset | JSON array of accepted `Host` header names. Enforced when set. |
| `RENOVATE_MCP_ALLOWED_ORIGINS` | unset | JSON array of accepted `Origin` values. When set, a request carrying another `Origin` is refused, and the listed origins get CORS headers (never with credentials). |
| `RENOVATE_MCP_MAX_CONCURRENT_RUNS` | `2` | Dry runs in flight. One more is refused at once with a "busy, retry" `isError`, not queued. |
| `RENOVATE_MCP_MAX_CONCURRENT_FETCHES` | `4` | Repository fetches in flight. Same refusal behaviour. |
| `RENOVATE_MCP_MAX_REPORT_BYTES` | `64000` | Size limit of a `dry_run` result, in bytes. A larger result is narrowed, never stored. |
| `RENOVATE_PLATFORM` | required | The home platform. `repo` names a repository there. |
| `RENOVATE_ENDPOINT` | platform's public API | Home API endpoint for a self-hosted platform. |
| existing token variables | | Unchanged: `RENOVATE_TOKEN`, `<PLATFORM>_TOKEN`, `GITHUB_COM_TOKEN`, `RENOVATE_MCP_HOST_TOKENS`. |
| `RENOVATE_MCP_WRITE_TOKEN` | unset | A second, write-scoped token for the home platform. Setting it registers `write_config`, which opens pull requests ([below](#service-mode-the-write-token)). Unset: the tool is absent and the service holds nothing that can push. Stdio ignores it. |
| `RENOVATE_MCP_GIT_AUTHOR` | `renovate-mcp <renovate-mcp@noreply.invalid>` | `Name <email>` for the commits `write_config` pushes. Read only with a write token. |
| `RENOVATE_MCP_OAUTH_PROVIDER` | unset | `oidc` or `github`: turns on OAuth for hosted connectors ([below](#service-mode-oauth-for-hosted-connectors)). The variables below are read only with it. |
| `RENOVATE_MCP_PUBLIC_URL` | unset | The service's public https origin: the OAuth issuer and the base of the resource URL. |
| `RENOVATE_MCP_OAUTH_ISSUER` | unset | `oidc`: the provider's issuer, https. |
| `RENOVATE_MCP_OAUTH_CLIENT_ID` / `RENOVATE_MCP_OAUTH_CLIENT_SECRET` | unset | The service's client at the upstream. The secret is removed from the environment after startup. |
| `RENOVATE_MCP_OAUTH_SIGNING_KEY` | unset | At least 32 characters, shared by all replicas; seals every OAuth artefact. Removed from the environment after startup. |
| `RENOVATE_MCP_OAUTH_ALLOWED_USERS` | unset | JSON array of glob patterns for who may sign in. Required with OAuth. |
| `RENOVATE_MCP_OAUTH_REDIRECT_URIS` | unset | JSON array of connector callbacks that may register. Required with OAuth. |

#### Service mode: trust model, fetch hardening and the pointer rule

The shared token's scope is the security boundary; the allowlist is a second line (full model in [Deployment — Trust model](deployment.md#trust-model), decision in [ADR-0010](adrs/0010-service-mode-and-its-trust-model.md)). Give the service a read-only, minimally scoped token. `RENOVATE_MCP_ALLOWED_REPOS` is checked before any repository fetch, but it does not bound preset fetches (`externalPresets: true` with a `local>` preset reads with the shared token whatever the list says) nor what Renovate reaches through a repository's own config. `dry_run` always runs under `--platform=local`, where Renovate caps any dry run at `lookup`, so no branch processing, artifact updates or `postUpgradeTasks` run on the fetched content; `test/unit/localPlatformDryRunDrift.test.ts` pins that cap and fails in the weekly drift run if a Renovate version lifts it. A run against the home platform is not offered, by decision ([ADR-0013](adrs/0013-no-remote-dry-runs-in-service-mode.md)): the branch verdicts it would add need a `full` run, and a `full` dry run still starts package managers and repository scripts such as `./mvnw`, which no Renovate option switches off from outside the repository. What remains is extraction plus lookups, which reach the registries the repository's config names, carrying whatever shared token Renovate binds to those hosts: one more reason for the read-only token and for restricting egress.

No service-mode input names a server path, carries a credential or chooses a host (a guard test enforces the rule). The [ADR-0008](adrs/0008-host-scoped-credentials.md) consequence follows: in service mode no call input reaches routing at all. The `local>` route and every token binding come from the server env, `RENOVATE_PLATFORM` and `RENOVATE_ENDPOINT`.

Repository fetch (`src/lib/repoFetch.ts`, the only way a repository reaches service mode):

- `repo` and `ref` are validated first (path segments of `[A-Za-z0-9._-]`, no empty, `.` or `..` segment, no leading `-`, byte limits), then the allowlist, then the network.
- `git clone --depth 1 --single-branch --no-tags --no-recurse-submodules --template=` over `https` only (`GIT_ALLOW_PROTOCOL=https`), `core.symlinks=false` (a repository cannot carry `x -> /proc/self/environ` and have a tool return it; symlinks are never materialised), hooks off (`core.hooksPath=/dev/null`), no system or global git config, no credential helper, no prompts, no LFS download, redirects not followed. Every inherited `GIT_*` variable is dropped except `GIT_SSL_CAINFO` and `GIT_SSL_CAPATH`, which carry the operator's CA for a forge behind a private CA; `GIT_SSL_NO_VERIFY` is dropped like the rest, so verification cannot be switched off from the environment. `GIT_SSL_CAINFO` replaces git's CA bundle for the clone, so the file must hold the chain of the forge host.
- The token reaches git through the environment as a Basic-auth `extraHeader` scoped to the clone base URL. It is never in the URL, on the command line or in the clone's `.git/config`. The clone uses the platform token for the home host (`RENOVATE_TOKEN`, then the platform's own variable, or a `RENOVATE_MCP_HOST_TOKENS` entry); `GITHUB_COM_TOKEN` never clones.
- The clone runs in a fresh mode-0700 temporary directory registered with the temp sweep, with a 120 s timeout, and the existing copy caps (50,000 files, 512 MiB) apply to the result.
- Every failed clone returns one message, so a caller cannot tell a missing repository from one the token cannot read. git's own stderr is scrubbed of token values and logged, never returned.
- `check_setup` with `probe: true` is the one other call that reaches the clone host: `git ls-remote --exit-code <clone URL> HEAD` for an allowlisted `repo`, in an empty temporary working directory, with the same checks, environment, token and fetch slot as the clone and a 30 s timeout. It writes nothing and answers `readable: true`, or `readable: false` with the same single message as a failed clone. Unlike a clone it tells an empty repository apart (`readable: true, empty: true`), which only a token that can read the repository gets to see.
- Server paths are replaced in every output by the repo name or placeholders such as `<tmp>`, `<home>` and `<renovate-cache>`.

#### Service mode: the write token

A read-only deployment holds nothing that can push. Pull requests need write scope, so that scope lives in its own optional variable, `RENOVATE_MCP_WRITE_TOKEN` ([ADR-0012](adrs/0012-service-mode-pull-requests.md)). The token that reads is never used to write, and the write token is never used to read:

- **Separate by construction.** The service refuses to start when the write token's value is also the value of any other environment variable (`RENOVATE_TOKEN`, a `<PLATFORM>_TOKEN`, `GITHUB_COM_TOKEN`, the variable of a `RENOVATE_MCP_HOST_TOKENS` entry, `RENOVATE_MCP_AUTH_TOKEN`, but also `GH_TOKEN` or anything else a child would inherit) or, for a token of 16 characters or more, is contained in one (`RENOVATE_HOST_RULES`), and when a host-token entry names `RENOVATE_MCP_WRITE_TOKEN`. The error names the variables, never the value. Give the read token no write scope: the check compares values, it cannot see scopes.
- **Two uses, one file.** `src/lib/repoPublish.ts` is the only reader. It sends the token with the `git push` of the service's branch (the same env-only Basic-auth `extraHeader` as the clone, scoped to the clone base URL) and with the pull-request API requests: the lookup for an open request from that branch, then the one that opens a request or updates its title and description (`Authorization: Bearer`, Basic on Bitbucket; `https` only, redirects refused, 30 s timeout each; the URLs are rebuilt from the parsed `RENOVATE_ENDPOINT`, so credentials written into that variable are not sent or echoed). The clone, the look at the service's existing branch (`ls-remote`, `fetch`), every preset fetch and every Renovate lookup keep using the read tokens. It is never in a URL, on a command line or in `.git/config`.
- **Out of the environment.** After startup the variable is deleted from the server's environment, so no worker thread sees it, and it is stripped from the environment of every child (git, Renovate, the validator), like the bearer token.
- **Routing from the server env only.** The push and the API requests go to the home platform (`RENOVATE_PLATFORM`, `RENOVATE_ENDPOINT`). No call input and no repository content chooses the host, as for every other token (ADR-0008).
- **What a call can change.** One file from the list of Renovate config locations (`filename` is an enum; a target that is a symlink in the repository is refused), in one commit on top of the fetched base branch, on the one branch the server names for that base (`renovate-mcp/config-<base>`; no input names a branch to push to). That branch is created, or replaced when it is still the service's own: its tip must be a single-parent commit whose committer email is `RENOVATE_MCP_GIT_AUTHOR`, and the push carries a lease on exactly that commit (`--force-with-lease=<ref>:<sha>`, with an empty expectation for a branch that must not exist yet). A branch with someone else's commit is left alone (`branch-modified`). The committer check prevents discarding a reviewer's work by accident; it is not a boundary, since anyone who can push there can set any committer. The staged file is compared with the validated one first, because the repository's own `.gitattributes` run on `git add`: only line endings may differ, and an encoding or filter that changes anything else ends the call with `commit-failed`. Then one pull request against the fetched branch: the open one from the service's branch is reused and gets the new title and description, otherwise one is opened. A request from a fork with the same branch name is ignored, and an open request that was pointed at another base is not touched. Nothing is merged and no other branch is written. There is no `force`: a config that fails `renovate-config-validator` is not pushed.
- **Output.** git's output is scrubbed of the token and logged, never returned. A platform error message is returned with the token scrubbed. The pull request link comes from the platform's answer and is passed on only when it is printable ASCII on the clone host; an answer without a request number counts as a failure. One `pull_request` line per opened or updated request goes to stderr ([Operations](operations.md#service-mode)).

Scope the write token to what it needs: push a branch, and list, open and edit pull requests, on the repositories that should be reachable (GitHub fine-grained: `Contents: write` and `Pull requests: write`; GitLab: a project or group access token with `api` and `write_repository`, Developer role). The trust statement changes with it: whoever can reach the service can open a pull request, or replace the proposal in the one the service has open, with content they choose, on every allowlisted repository that token can push to ([Deployment — Trust model](deployment.md#trust-model)). Branch protection still applies; do not let requests from that identity auto-merge.

#### Service mode: OAuth for hosted connectors

Opt-in with `RENOVATE_MCP_OAUTH_PROVIDER` ([ADR-0014](adrs/0014-service-mode-oauth-for-hosted-connectors.md), set-up in [Deployment — Hosted connectors](deployment.md#hosted-connectors-oauth)). The service is the connectors' OAuth 2.1 authorization server and delegates the sign-in to an upstream: an OpenID Connect provider or the home platform's GitHub OAuth app. It changes who gets in, not what they see. Everyone admitted sees what the shared token sees, as with the static bearer token.

- **Only the operator's connectors.** Dynamic client registration is open, but a client may register only redirect URIs on `RENOVATE_MCP_OAUTH_REDIRECT_URIS` (exact match after URL normalisation; a loopback `http` entry matches any port). `/oauth/authorize` and `/oauth/callback` check the list again before redirecting anywhere. A request naming an unregistered or unlisted callback gets an error page, never a redirect. This is what stops an attacker from registering their own callback and collecting codes from people already signed in upstream (the "confused deputy" of a proxy with one static upstream client). Clients are public: PKCE with `S256` is required, no client secret is issued, and one a client sends is ignored.
- **Who.** After the upstream sign-in, one of the person's names must match `RENOVATE_MCP_OAUTH_ALLOWED_USERS` (glob, case-insensitive): the OIDC `sub`, the `email` only when the provider marks it verified (`email_verified`), or the GitHub login. The match is repeated at every token request and on every `/mcp` call, so removing someone takes effect on their next request.
- **Binding.** The upstream leg uses its own PKCE verifier and, for OIDC, a nonce. Both travel only inside the encrypted state. The sign-in is bound to the browser that started it by a `__Host-` cookie (`Secure`, `HttpOnly`, `SameSite=Lax`, 10 min) whose hash is in the state. A callback without it is refused. The ID token is taken from the token endpoint over TLS and checked for issuer, audience, authorized party, expiry and nonce; its signature is not checked (OpenID Connect Core 3.1.3.7). Responses back to the connector carry `iss` (RFC 9207), and a `resource` other than this service's is refused (RFC 8707).
- **No state, one key.** Client ids, the sign-in state, codes, access tokens and refresh tokens are AES-256-GCM blobs under a key derived from `RENOVATE_MCP_OAUTH_SIGNING_KEY`, with their purpose as additional data, so one kind never passes as another. Lifetimes: code 60 s, sign-in 10 min, access token 1 h, refresh until 7 days after sign-in. The access token's audience is `<RENOVATE_MCP_PUBLIC_URL>/mcp`. A code is single-use per replica. Across replicas, a replay within its 60 s would also need the client's PKCE verifier. Tokens cannot be revoked one by one: shrink the user list, or rotate the key to end every session and registration. The key must differ from the client secret and the bearer token; the service refuses to start otherwise.
- **Upstream calls.** Discovery (`<issuer>/.well-known/openid-configuration`, issuer must match exactly, endpoints https), the code exchange and, for GitHub, `GET <api>/user`. https only, redirects refused, 15 s timeout, answers capped at 256 KiB. The hosts come from `RENOVATE_MCP_OAUTH_ISSUER` and the discovery document, or from `RENOVATE_PLATFORM` and `RENOVATE_ENDPOINT`. No request input chooses one. The client secret goes only to the token endpoint (HTTP Basic, or the form when the provider supports only `client_secret_post`). The upstream's tokens are dropped once the identity is read, and are never logged, stored or passed on.
- **Secrets out of the environment.** `RENOVATE_MCP_OAUTH_CLIENT_SECRET` and `RENOVATE_MCP_OAUTH_SIGNING_KEY` are deleted from the server's environment after startup, so no worker sees them, and stripped from every child's environment. The write-token check covers them: the write token's value may not appear in either.
- **CORS.** Only for an `Origin` on `RENOVATE_MCP_ALLOWED_ORIGINS`, on `/mcp`, the metadata, register and token endpoints: `Access-Control-Allow-Origin` echoes that origin, `Vary: Origin`, `WWW-Authenticate` and `Mcp-Session-Id` are exposed, and `Access-Control-Allow-Credentials` is never sent. A preflight needs no token because it carries none. Any other origin is refused with 403 as before. Without the list, no CORS headers are sent.
- **Log.** One stderr line per sign-in outcome with the verified email, subject or login ([Operations](operations.md#service-mode)). Tools see no identity.

The pointer rule: an inline `report` is never followed as a pointer. A `reportPath` key inside an inline report is read as a file in stdio (`resolveReportInput`, and `dry_run_diff`'s own resolver); in service mode both treat it as ignored data, so a report cannot be made to read a server file.

### Test/debug hooks — never set these in production

`RENOVATE_MCP_MIGRATION_WORKER_ENTRY`, `RENOVATE_MCP_MERGE_WORKER_ENTRY`, `RENOVATE_MCP_PACKAGE_RULES_WORKER_ENTRY`, `RENOVATE_MCP_SCHEDULE_WORKER_ENTRY`, and `RENOVATE_MCP_PRESET_FLATTEN_WORKER_ENTRY` redirect which compiled worker file `migrate_config`, `resolve_config`/`explain_config`, `test_package_rules`/`annotate_dry_run`/`explain_dependency`, `explain_schedule`, and `dry_run`'s local-preset flattening spawn, respectively. The flattening worker receives the env tokens as host rules, so redirecting it hands them to whatever file it names. The test suite points them at the compiled `dist/lib/*WorkerImpl.js` files so vitest's TS-source worker entry (which has no sibling `.js` until after a build) still resolves. Because they redirect which code actually executes, treat them like any other code-injection vector — never set them outside the test suite.

`RENOVATE_MCP_VALIDATOR_TIMEOUT_MS` overrides the 30 s `renovate-config-validator` budget of `validate_config` / `write_config` (a positive integer; anything else is ignored). It is a test seam as well, not a tuning knob.

`RENOVATE_MCP_GIT_BIN` replaces the `git` binary service mode runs for its startup check and for fetching repositories. The test suite points it at a fake `git`. Like the worker-entry hooks it chooses which code runs, and that code sees the clone credentials, so never set it outside the test suite.

### `GITHUB_COM_TOKEN` — a separate role

`GITHUB_COM_TOKEN` authenticates Renovate's **github.com datasource** lookups (release notes, `github-tags` / `github-releases` / `github-actions`) — distinct from the **platform** token above, which authenticates "where Renovate runs" (reading the repo, opening PRs). It is **never auto-derived** from `GITHUB_TOKEN` / `RENOVATE_TOKEN`: the platform token may be a GitHub Enterprise, GitLab, or otherwise-scoped credential, and silently forwarding it to an external host (github.com) is a credential-leak path we refuse to take. Renovate also accepts the spelling `RENOVATE_GITHUB_COM_TOKEN` (used only when `GITHUB_COM_TOKEN` is unset); the server treats it identically — bound to github.com only, passed to the flattening worker, counted by `check_setup`, and scrubbed from every output.

This matters most under the **default `dry_run` `platform: local`** (and on GHE/GitLab platforms): the platform token is *not* applied to github.com datasource requests, so those lookups run anonymously (low rate limit, possible `skipReason`) unless you set `GITHUB_COM_TOKEN`. When `platform: "github"` is used against github.com, Renovate registers the platform token as the github.com host rule automatically, so `GITHUB_COM_TOKEN` is redundant there. `check_setup` surfaces this gap as a hint when a github.com-origin repo would be dry-run as `local` without `GITHUB_COM_TOKEN`. `GITHUB_COM_TOKEN` (and any other env var) is forwarded verbatim to the spawned Renovate CLI — set it in the MCP server's `env`. A read-only PAT is sufficient.

See [Platform setup](platform-setup.md) for the full env-var matrix per platform.

## Inline secrets in the transcript

Anything passed as a tool input — `token`, `hostRules[].token`, `hostRules[].password` — is stored in the MCP transcript that the client may share, replay, or feed back into the LLM. Prefer env vars.

`dry_run` detects inline `token` / `hostRules[].token` on its input and appends a single advisory entry to the result `warnings` array steering callers toward env-var auth. The warning is advisory only — it does not change `isError`, does not block the spawn, and does not alter the report shape. (`password`-only host rules are not yet covered by the warning; the locked trigger is `token`-only.)

This warning is `dry_run`-only: it is the only tool that accepts inline tokens. The preset-fetching tools read tokens from env vars only.

## Endpoint validation

The `endpoint` input on `resolve_config` / `explain_config` / `dry_run` is validated before any token-bearing request is built or forwarded to the Renovate child as `--endpoint=`. The check is string-level (no DNS) — the goal is to make a prompt-injected `endpoint` value unable to coerce a token-bearing request to an attacker-controlled or internal-only address.

Anything that isn't an `https://` URL with a non-empty public host is refused:

- Non-https schemes (`http:`, `file:`, `data:`, …)
- Userinfo (`user:pass@host`)
- Any RFC 1918 / loopback / link-local literal: `localhost`, `127.0.0.0/8`, `10.0.0.0/8`, `172.16.0.0/12`, `192.168.0.0/16`, `169.254.0.0/16` (incl. cloud-metadata), `0.0.0.0/8`, `::1`, `::`, `::ffff:*`, `fc00::/7`, `fe80::/10`

Self-hosted GitHub Enterprise / GitLab / Gitea / Forgejo on public-DNS https URLs is unaffected.

The env endpoint `RENOVATE_ENDPOINT` is held only to `https:` on a remote `dry_run`: a plain-`http:` value is refused before Renovate is spawned, since the token would travel in cleartext. The private-range check above is not applied to it, so a self-hosted endpoint on a private IP over https still works. The `endpoint` input keeps the full check. A remote run always carries a token (a missing one is itself an `isError`, see above), so there is no tokenless plain-http case to allow.

## Redirects and auth headers

External preset fetches refuse to follow HTTP redirects (`redirect: "manual"`) and never attach `Authorization: Bearer …` / `Authorization: Basic …` / `PRIVATE-TOKEN: …` headers to non-`https://` URLs.

Following redirects with custom auth headers can leak `RENOVATE_TOKEN` / `GITHUB_TOKEN` / `GITLAB_TOKEN` / `GITEA_TOKEN` / `FORGEJO_TOKEN` / `BITBUCKET_TOKEN` cross-host (undici only strips the standard `Authorization` header on cross-*origin* redirects, not `PRIVATE-TOKEN`); rejecting them outright avoids the leak path and matches the fact that the GitHub / GitLab / Gitea / Bitbucket content APIs do not normally redirect for valid presets.

## Preset path validation

External preset fetches validate the parts of a preset string that become URL path segments before any request (and so before any credential is attached): the repository/project path, the preset file path (`:presetName` / `//subpath`) and, for Bitbucket where it is a path segment, the `#ref`. Empty, `.` and `..` segments are rejected, and repository paths must be exactly `owner/repo` on GitHub, Gitea, Forgejo and Bitbucket (GitLab allows nested groups but still needs a namespace). The values are then percent-encoded: per segment on GitHub, Gitea, Forgejo and Bitbucket, and as a single escaped component on GitLab.

Without this, URL normalisation would collapse dot segments, so a hostile config in the inspected repository could reference e.g. `github>a/../../user?` and make the server issue an authenticated `GET https://api.github.com/user` and surface the response as a preset body.

This does not stop a config from naming any JSON file in any repository the token can read (e.g. `github>some-org/private-repo//any/file.json`) — that is Renovate's own preset semantics — so only enable `externalPresets` for configs you trust, with a token scoped to what those presets need.

## Response body caps

External preset fetches cap the response body at 1 MB. A `Content-Length` over the cap is rejected up front; chunked responses without a declared length are streamed into a bounded buffer that aborts the read once the running total passes the cap. Auth-failure bodies (401/403) are read with an 8 KB cap so a misconfigured endpoint returning a giant HTML error page can't OOM the long-lived MCP process. Preset bodies are tiny in practice, so the cap is well above any legitimate value.

## Working-directory config

Renovate and `renovate-config-validator` read global self-hosted config from the file `RENOVATE_CONFIG_FILE` names, or from `config.js` in their working directory when it is unset, and load script formats (`.js`, `.cjs`, `.mjs`, `.ts`, `.cts`, `.mts`) by running them. A spawned process only loads config the operator or the caller named, and only as data:

- **Validator spawns** (`validate_config`, `write_config`, and `check_setup`'s `--version` probe when a binary override makes it spawn) run in a fresh, private, empty temp directory that is removed afterwards — never the server's own working directory, which is often a project root. Every path they get is absolute.
- **`dry_run`** needs the repository as Renovate's working directory under `platform=local`, so it always fills `RENOVATE_CONFIG_FILE` with its temp host-rules file (see below), with no rules when there are none. An operator-set `RENOVATE_CONFIG_FILE` is trusted and used as before.
- **`validate_config`'s `configPath`** must be a data format Renovate parses without running it: `.json`, `.json5`, `.jsonc`, `.yaml`, `.yml`, or a file named `.renovaterc`. Anything else is refused with an `isError` naming the extension. `lint_config` and `migrate_config` parse `configPath` in-process with JSON5 and never run it.

The worker threads (merge, packageRules, schedule, migration, preset flattening) import only Renovate modules that never reach the global config loader.

## Reading Renovate debug logs (`logPath`)

`explain_dependency`, `annotate_dry_run` and `dry_run_diff` accept a `logPath`. The server reads that file, streaming, and parses only lines carrying the `packageFiles with updates` or `branches info extended` message; every other line is skipped unparsed and nothing else is retained. Renovate has already sanitized those records (secrets are redacted by its logger) and the tool adds no new redaction, so treat the output as exactly as sensitive as the log. Like `reportPath`, the path is read as given with the server's own file permissions; it is never written to.

## On-disk artifacts during `dry_run`

`dry_run` uses `--report-type=file` so we get a structured JSON report instead of scraping stdout. The report path is pre-created with mode 0600 before Renovate is spawned (Renovate overwrites in place with `O_TRUNC`, preserving the mode), so the on-disk JSON is never world-readable while the run is in flight — Renovate's `problems` array can carry host-rule values that we don't want exposed under the default `umask`. The file is unlinked in a `finally` block.

Host rules — the env-token rules on most runs, plus any `hostRules` input; an empty list when there are none and the operator has not set `RENOVATE_CONFIG_FILE` — are written to a temp file created with `O_EXCL` and mode 0600 inside a fresh mode-0700 `mkdtemp` directory under `os.tmpdir()`, so no other local user can read it or plant a file at its path. It is handed to Renovate via the `RENOVATE_CONFIG_FILE` env var (or `RENOVATE_ADDITIONAL_CONFIG_FILE` when the operator already uses the first; the CLI has no `--config-file` flag), and the directory is removed in a `finally` block, and also when the server receives SIGINT or SIGTERM (the same sweep covers the dry_run report file, the repo copy, `write_config`'s temp files and the validator's scratch directory). A process killed hard (SIGKILL, power loss) can leave it behind, holding the tokens in clear.

When a local run flattens local presets or runs a draft passed as `configContent` ([ADR-0009](adrs/0009-dry-run-local-preset-flattening.md) and its addendum), the repository is copied into a fresh mode-0700 `mkdtemp` directory (`renovate-mcp-dryrun-*`) under `os.tmpdir()`, and the copy is removed in a `finally` block, on refusals and failures too. The original is only read. The copy skips files whose directory resolves outside the repository and relative symlinks that point outside it, each with a warning. An absolute symlink into the repository is rewritten as a relative link to the same place inside the copy, so the run never reads from or reaches back into `repoPath` through it. Absolute symlinks to places outside the repository are recreated as they are: Renovate under `platform=local` forces `dryRun=lookup` and writes no artifacts, so such a link can make it read a file outside the repository, as it would in `repoPath` itself. The flattened config or the draft is only written when its directory resolves inside the copy, and the existing file is unlinked first, so a symlinked config is replaced in the copy and its target is never written. The child gets `GIT_CEILING_DIRECTORIES` set to the copy's parent, so a temp directory inside a git checkout cannot hand Renovate the enclosing repository's file list. A process killed hard can leave the copy behind; it holds the repository's tracked files and the flattened config or draft, not tokens.

The preset fetches of the flattening run in a worker thread inside the server process, with the same host rules the spawned Renovate gets: the env-token rules, the per-call `hostRules`, and `GITHUB_COM_TOKEN` for github.com. Nothing of that is written to disk beyond the host-rules file described above.

Token/password values — including the platform `token` input, every env token written as a host rule, and `GITHUB_COM_TOKEN` — are scrubbed from the detected `problems` list, the `logTail` fallback, progress messages, and every string of the structured report (so the inline `report`, `reportErrors` and a file written to `reportOutputPath` too) before returning.
