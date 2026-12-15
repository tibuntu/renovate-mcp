# Deployment (service mode)

`renovate-mcp serve` runs the server as a shared HTTP service instead of a per-user stdio process. This page is for the operator who deploys it. The decision and its trade-offs are in [ADR-0010](adrs/0010-service-mode-and-its-trust-model.md); the tool inputs are in [Tools — Service mode](tools.md#service-mode); the variables and fetch hardening are in [Security & secrets](security.md#service-mode).

## What service mode is

A platform team deploys the service once. People who want to design a Renovate config connect their assistant to it and name a repository (`owner/repo`); the service fetches it, runs the tools on a throwaway copy and removes the copy. Users need no local install and hold no tokens. The service holds the shared credentials and no caller can read them.

- Same binary, same tools. `renovate-mcp` with no argument is stdio, unchanged. `renovate-mcp serve` is service mode. It is an argument and not a variable so that a stray variable in an existing stdio client config cannot change the security posture.
- Read-only. `write_config` is not offered; the assistant hands the validated config to the user, who commits it. The service never opens a PR.
- Local-only `dry_run`: Renovate always runs with `--platform=local` on the fetched copy of `repo`. Remote-platform dry runs are not available.
- One home platform. `repo` always names a repository on the platform set by `RENOVATE_PLATFORM` (at `RENOVATE_ENDPOINT` for a self-hosted one).
- Stateless. No sessions, no caching of repositories, no stored reports. Replicas need no sticky routing.

## Trust model

Read this before pointing the service at anything.

- **Whoever can reach the service may see what the shared token sees.** There is no per-user identity or authorization in v3. Access is controlled in front of the service (network policy, ingress, an SSO proxy) plus the optional built-in bearer token.
- **The shared token must be read-only and see only what every caller may see.** The token's scope is the real security boundary. Use a token that can read repository contents and nothing else, on the narrowest set of repositories. Do not give the service a token that can write, or that can see repositories some callers must not.
- **The allowlist does not bound preset fetches or Renovate's own reach.** `RENOVATE_MCP_ALLOWED_REPOS` bounds which repositories can be named as `repo`, that is, what the service fetches and analyses directly. It is checked before anything touches the network. It does not bound:
  - preset fetches: a caller can send a config as text with `externalPresets: true` and `extends: ["local>other/repo//file.json"]`, and the server's own fetcher reads that file with the shared token, allowlist or not;
  - what Renovate reaches through a repository's own config: a config can extend a preset in another repository or look up releases of another repository, and Renovate attaches the host's token to those requests. That is how Renovate behaves on any shared bot.

  So treat the allowlist as a second line, not the first.
- **`dry_run` stops at lookup.** The run is always `--platform=local`, where Renovate caps any dry run at `lookup`: no branch processing, artifact updates or `postUpgradeTasks` run, so no package-manager tooling runs on the fetched content. What remains is extraction plus lookups, and those lookups reach the registries the repository's config names, with the shared tokens Renovate binds to those hosts. Another reason the token has to be read-only and minimally scoped, and egress restricted.
- **A config can make Renovate fetch arbitrary registry URLs** from inside the service. Restrict egress with a NetworkPolicy or a proxy.
- **Fail closed.** The service refuses to start without either `RENOVATE_MCP_AUTH_TOKEN` or an explicit `RENOVATE_MCP_ALLOW_UNAUTHENTICATED=true`, and an unset or empty `RENOVATE_MCP_ALLOWED_REPOS` allows no repository at all.
- **No input names a server path, carries a credential or chooses a host.** The service-mode tool schemas have no `repoPath`, `token`, `hostRules`, `platform`, `endpoint` or file-path inputs, and a guard test enforces it. Tool results contain no server path.

## Environment contract

| Variable | Default | Meaning |
|---|---|---|
| `RENOVATE_MCP_PORT` | `8080` | Listen port. Binds all interfaces. |
| `RENOVATE_MCP_AUTH_TOKEN` | unset | When set, every MCP request needs `Authorization: Bearer <value>`. Compared in constant time. |
| `RENOVATE_MCP_ALLOW_UNAUTHENTICATED` | unset | `true` starts the service without a bearer token, for deployments behind an authenticating proxy. |
| `RENOVATE_MCP_ALLOWED_REPOS` | unset | JSON array of glob patterns matched against the `repo` input (`["acme/*", "platform/**"]`). Unset or `[]` means **no** repository may be fetched; `["**"]` allows all. |
| `RENOVATE_MCP_ALLOWED_HOSTS` | unset | JSON array of accepted `Host` header names. Enforced when set. |
| `RENOVATE_MCP_ALLOWED_ORIGINS` | unset | JSON array of accepted `Origin` values. When set, a request carrying another `Origin` is refused. |
| `RENOVATE_MCP_MAX_CONCURRENT_RUNS` | `2` | Dry runs in flight. One more is refused at once with a "busy, retry" `isError`, not queued. |
| `RENOVATE_MCP_MAX_CONCURRENT_FETCHES` | `4` | Repository fetches in flight. Same refusal behaviour. |
| `RENOVATE_PLATFORM` | required | The home platform: github, gitlab, gitea, forgejo or bitbucket. |
| `RENOVATE_ENDPOINT` | platform's public API | Home API endpoint for a self-hosted platform. Must be `https://`. |
| existing token variables | | `RENOVATE_TOKEN`, `<PLATFORM>_TOKEN`, `GITHUB_COM_TOKEN`, `RENOVATE_MCP_HOST_TOKENS`, bound to hosts as in [ADR-0008](adrs/0008-host-scoped-credentials.md). The clone uses the platform token for the home host; `GITHUB_COM_TOKEN` never clones. With no token the clone is anonymous, which works for public repositories. |

The service exits 1 with one line on stderr, and never listens, when `RENOVATE_PLATFORM` is not a hosted platform, when neither `RENOVATE_MCP_AUTH_TOKEN` (a whitespace-only value counts as unset) nor `RENOVATE_MCP_ALLOW_UNAUTHENTICATED=true` is set, when `RENOVATE_MCP_ALLOWED_REPOS`, `RENOVATE_MCP_ALLOWED_HOSTS`, `RENOVATE_MCP_ALLOWED_ORIGINS` or `RENOVATE_MCP_HOST_TOKENS` is malformed, when `RENOVATE_ENDPOINT` is not `https://`, when `git` or the Renovate binaries cannot be run, or when `git` is older than 2.32.

**git 2.32 or newer is required.** Every clone hardening setting (`core.symlinks=false`, `core.hooksPath`, an empty `credential.helper`, `http.followRedirects=false`, the token header) reaches git through `GIT_CONFIG_COUNT`/`GIT_CONFIG_KEY_n`/`GIT_CONFIG_VALUE_n` (git 2.31) and `GIT_CONFIG_GLOBAL` (git 2.32). Older git ignores them without a word, so the service refuses to start on it.

## HTTP surface

- `POST /mcp`: MCP over streamable HTTP, stateless (no session id). `dry_run` progress notifications stream on the response. Checks run in order: `Host` (403), `Origin` (403), bearer token (401 with `WWW-Authenticate: Bearer`). A body over twice the inline-report cap plus 1 MiB gets 413.
- `GET /healthz` and `GET /readyz`: `200 ok` once listening. Neither needs the bearer token; neither reveals configuration.
- Any other path: 404.
- A client that disconnects cancels its call: a running Renovate child is killed and the temporary copy removed. `SIGTERM` stops the service, kills children and sweeps temporary directories.
- No TLS in the process; terminate it at the ingress.
- Large reports: reports are inline only, since the service has no files to write. A report bigger than a client's response limit is a known limitation of v3.

## Connecting a client

Claude Code and other clients that can send an `Authorization` header:

```bash
claude mcp add --transport http renovate https://renovate-mcp.example.com/mcp --header "Authorization: Bearer <token>"
```

Hosted chat connectors (OAuth, browser CORS) are out of scope for v3. They work only where the operator makes the deployment reachable without a header, behind their own network controls.
