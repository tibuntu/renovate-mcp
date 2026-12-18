# Deployment (service mode)

`renovate-mcp serve` runs the server as a shared HTTP service instead of a per-user stdio process. This page is for the operator who deploys it. The decision and its trade-offs are in [ADR-0010](adrs/0010-service-mode-and-its-trust-model.md); the tool inputs are in [Tools — Service mode](tools.md#service-mode); the variables and fetch hardening are in [Security & secrets](security.md#service-mode).

## What service mode is

A platform team deploys the service once. People who want to design a Renovate config connect their assistant to it and name a repository (`owner/repo`); the service fetches it, runs the tools on a throwaway copy and removes the copy. Users need no local install and hold no tokens. The service holds the shared credentials and no caller can read them.

- Same binary, same tools. `renovate-mcp` with no argument is stdio, unchanged. `renovate-mcp serve` is service mode. It is an argument and not a variable so that a stray variable in an existing stdio client config cannot change the security posture.
- Read-only by default. `write_config` is not offered; the assistant hands the validated config to the user, who commits it. With a second, write-scoped token the service can instead open a pull request with the config: see [Pull requests](#pull-requests-optional).
- Local-only `dry_run`: Renovate always runs with `--platform=local` on the fetched copy of `repo`. Remote-platform dry runs are not offered ([ADR-0013](adrs/0013-no-remote-dry-runs-in-service-mode.md)).
- One home platform. `repo` always names a repository on the platform set by `RENOVATE_PLATFORM` (at `RENOVATE_ENDPOINT` for a self-hosted one).
- Stateless. No sessions, no caching of repositories, no stored reports: a `dry_run` result over `RENOVATE_MCP_MAX_REPORT_BYTES` is narrowed, not stored ([ADR-0014](adrs/0014-service-mode-large-dry-run-reports.md)). Replicas need no sticky routing.

## Trust model

Read this before pointing the service at anything.

- **Whoever can reach the service may see what the shared token sees.** There is no per-user authorization. Access is controlled in front of the service (network policy, ingress, an SSO proxy), by the optional built-in bearer token and, for hosted connectors, by the optional OAuth sign-in ([Hosted connectors](#hosted-connectors-oauth)). OAuth decides who gets in, not what they see: everyone it admits sees what the shared token sees.
- **The shared token must be read-only and see only what every caller may see.** The token's scope is the real security boundary. Use a token that can read repository contents and nothing else, on the narrowest set of repositories. Do not give the service a read token that can write, or that can see repositories some callers must not. Write scope belongs in the separate `RENOVATE_MCP_WRITE_TOKEN` only.
- **With a write token, whoever can reach the service can open pull requests.** On every allowlisted repository that token can push to, with a config, title and description the caller chooses. A later call replaces the proposal in the request the service already has open for that base branch. There is no per-user identity, so the request shows the token's identity, not the caller's. Nothing is merged and no branch but the service's own is written: review is the control. Keep repositories that auto-merge requests from that identity out of the token's reach.
- **The allowlist does not bound preset fetches or Renovate's own reach.** `RENOVATE_MCP_ALLOWED_REPOS` bounds which repositories can be named as `repo`, that is, what the service fetches and analyses directly. It is checked before anything touches the network. It does not bound:
  - preset fetches: a caller can send a config as text with `externalPresets: true` and `extends: ["local>other/repo//file.json"]`, and the server's own fetcher reads that file with the shared token, allowlist or not;
  - what Renovate reaches through a repository's own config: a config can extend a preset in another repository or look up releases of another repository, and Renovate attaches the host's token to those requests. That is how Renovate behaves on any shared bot.

  So treat the allowlist as a second line, not the first.
- **`dry_run` stops at lookup.** The run is always `--platform=local`, where Renovate caps any dry run at `lookup`: no branch processing, artifact updates or `postUpgradeTasks` run, so no package-manager tooling runs on the fetched content. What remains is extraction plus lookups, and those lookups reach the registries the repository's config names, with the shared tokens Renovate binds to those hosts. Another reason the token has to be read-only and minimally scoped, and egress restricted. A run against the home platform would lift that cap and execute repository content next to the service's credentials, so there is none ([ADR-0013](adrs/0013-no-remote-dry-runs-in-service-mode.md)). Branch verdicts (`pending`, `needs-approval`, …) come from a report made elsewhere, passed inline: see [Tools — Service mode](tools.md#service-mode).
- **A config can make Renovate fetch arbitrary registry URLs** from inside the service. Restrict egress with a NetworkPolicy or a proxy.
- **Fail closed.** The service refuses to start without `RENOVATE_MCP_AUTH_TOKEN`, `RENOVATE_MCP_OAUTH_PROVIDER` or an explicit `RENOVATE_MCP_ALLOW_UNAUTHENTICATED=true`, and an unset or empty `RENOVATE_MCP_ALLOWED_REPOS` allows no repository at all.
- **No input names a server path, carries a credential or chooses a host.** The service-mode tool schemas have no `repoPath`, `token`, `hostRules`, `platform`, `endpoint` or file-path inputs, and a guard test enforces it. Tool results contain no server path.

## Environment contract

| Variable | Default | Meaning |
|---|---|---|
| `RENOVATE_MCP_PORT` | `8080` | Listen port. Binds all interfaces. |
| `RENOVATE_MCP_AUTH_TOKEN` | unset | When set, every MCP request needs `Authorization: Bearer <value>`. Compared in constant time. |
| `RENOVATE_MCP_ALLOW_UNAUTHENTICATED` | unset | `true` starts the service without a bearer token, for deployments behind an authenticating proxy. |
| `RENOVATE_MCP_ALLOWED_REPOS` | unset | JSON array of glob patterns matched against the `repo` input (`["acme/*", "platform/**"]`). Unset or `[]` means **no** repository may be fetched; `["**"]` allows all. |
| `RENOVATE_MCP_ALLOWED_HOSTS` | unset | JSON array of accepted `Host` header names. Enforced when set. |
| `RENOVATE_MCP_ALLOWED_ORIGINS` | unset | JSON array of accepted `Origin` values. When set, a request carrying another `Origin` is refused, and the listed origins get CORS headers (browser-based clients). |
| `RENOVATE_MCP_MAX_CONCURRENT_RUNS` | `2` | Dry runs in flight. One more is refused at once with a "busy, retry" `isError`, not queued. |
| `RENOVATE_MCP_MAX_CONCURRENT_FETCHES` | `4` | Repository fetches in flight. Same refusal behaviour. |
| `RENOVATE_MCP_MAX_REPORT_BYTES` | `64000` | Size limit of a `dry_run` result, in bytes (4,096 to 10,000,000). A larger result is narrowed to the dependencies with updates, then to an index of package files ([ADR-0014](adrs/0014-service-mode-large-dry-run-reports.md)). |
| `RENOVATE_PLATFORM` | required | The home platform: github, gitlab, gitea, forgejo or bitbucket. |
| `RENOVATE_ENDPOINT` | platform's public API | Home API endpoint for a self-hosted platform. Must be `https://`. |
| existing token variables | | `RENOVATE_TOKEN`, `<PLATFORM>_TOKEN`, `GITHUB_COM_TOKEN`, `RENOVATE_MCP_HOST_TOKENS`, bound to hosts as in [ADR-0008](adrs/0008-host-scoped-credentials.md). The clone uses the platform token for the home host; `GITHUB_COM_TOKEN` never clones. With no token the clone is anonymous, which works for public repositories. |
| `RENOVATE_MCP_WRITE_TOKEN` | unset | Write-scoped token for the home platform. Setting it enables `write_config` ([Pull requests](#pull-requests-optional)). Its value must not appear in any other variable. |
| `RENOVATE_MCP_GIT_AUTHOR` | `renovate-mcp <renovate-mcp@noreply.invalid>` | `Name <email>` of the commits `write_config` pushes. |
| `RENOVATE_MCP_OAUTH_PROVIDER` and the other `RENOVATE_MCP_OAUTH_*` variables, `RENOVATE_MCP_PUBLIC_URL` | unset | OAuth sign-in for hosted connectors; see [Hosted connectors](#hosted-connectors-oauth). |

The service exits 1 with one line on stderr, and never listens, when `RENOVATE_PLATFORM` is not a hosted platform, when none of `RENOVATE_MCP_AUTH_TOKEN` (a whitespace-only value counts as unset), `RENOVATE_MCP_OAUTH_PROVIDER` and `RENOVATE_MCP_ALLOW_UNAUTHENTICATED=true` is set, when the OAuth settings are incomplete or malformed ([Hosted connectors](#hosted-connectors-oauth)), when `RENOVATE_MCP_ALLOWED_REPOS`, `RENOVATE_MCP_ALLOWED_HOSTS`, `RENOVATE_MCP_ALLOWED_ORIGINS` or `RENOVATE_MCP_HOST_TOKENS` is malformed, when `RENOVATE_ENDPOINT` is not `https://`, when the value of `RENOVATE_MCP_WRITE_TOKEN` is also set in another variable or the variable is named by a `RENOVATE_MCP_HOST_TOKENS` entry, when `RENOVATE_MCP_GIT_AUTHOR` is malformed, when `git` or the Renovate binaries cannot be run, or when `git` is older than 2.32.

**git 2.32 or newer is required.** Every clone hardening setting (`core.symlinks=false`, `core.hooksPath`, an empty `credential.helper`, `http.followRedirects=false`, the token header) reaches git through `GIT_CONFIG_COUNT`/`GIT_CONFIG_KEY_n`/`GIT_CONFIG_VALUE_n` (git 2.31) and `GIT_CONFIG_GLOBAL` (git 2.32). Older git ignores them without a word, so the service refuses to start on it.

## Pull requests (optional)

Out of the box the service cannot change anything. To let a session end in a pull request, give the service a second token ([ADR-0012](adrs/0012-service-mode-pull-requests.md), [Security — the write token](security.md#service-mode-the-write-token)):

```bash
kubectl create secret generic renovate-mcp \
  --from-literal=RENOVATE_MCP_AUTH_TOKEN="$RENOVATE_MCP_AUTH_TOKEN" \
  --from-literal=GITHUB_TOKEN="$READ_ONLY_TOKEN" \
  --from-literal=RENOVATE_MCP_WRITE_TOKEN="$WRITE_TOKEN"
```

- `RENOVATE_MCP_WRITE_TOKEN` goes into the same Secret (`existingSecret`), or `-e RENOVATE_MCP_WRITE_TOKEN=...` with Docker. It needs to push a branch and to list, open and edit pull requests on the repositories it should reach, and nothing more: on GitHub a fine-grained token with `Contents: write` and `Pull requests: write`; on GitLab a project or group access token with the `api` and `write_repository` scopes and the Developer role; on Gitea and Forgejo a token with repository write; on Bitbucket a repository or workspace access token with `repository:write` and `pullrequest:write`.
- Keep the read token read-only. The service refuses to start when the write token's value is also set in any other variable.
- `RENOVATE_MCP_GIT_AUTHOR` (`Name <email>`) sets the commit author; set it through `extraEnv` when the forge only accepts commits from a known address.
- The pull request is opened and updated by the server's own HTTP client, so behind a proxy it needs `NODE_USE_ENV_PROXY=1` like the preset fetches ([Proxies and private CAs](#proxies-and-private-cas)). The push is git and honours `HTTPS_PROXY` directly.

With the token set, `write_config` appears in the tool list and `check_setup` reports `pullRequests: true`. Each call validates the config, pushes one commit with one Renovate config file to the service's own `renovate-mcp/config-<base>` branch, and opens a pull request (a merge request on GitLab) against the default branch or the given `ref`. A second call for the same base branch updates that open request instead of opening another one. The service replaces its branch only while it holds nothing but the service's own commit, writes to no other branch, never merges, and pushes nothing when validation fails. Keep `RENOVATE_MCP_GIT_AUTHOR` stable: its email is how the service recognises its own commit. Remove the variable and restart to go back to read-only.

## Hosted connectors (OAuth)

Hosted chat connectors (a custom connector in Claude.ai, or any remote-MCP client that takes only a URL) cannot send a static `Authorization` header. With OAuth on, the service runs the flow those clients expect: it publishes OAuth metadata, lets the connector register itself, sends the person to sign in upstream and issues short-lived tokens ([ADR-0014](adrs/0014-service-mode-oauth-for-hosted-connectors.md), [Security — OAuth](security.md#service-mode-oauth-for-hosted-connectors)). Signing in is delegated to your OpenID Connect provider (Keycloak, Entra ID, Okta, Dex, Google, and GitLab, Gitea or Forgejo, which are OIDC providers too) or to a GitHub OAuth app. Header-based clients keep working unchanged with `RENOVATE_MCP_AUTH_TOKEN`.

**What it changes, and what not.** OAuth decides who gets in. Everyone it admits sees what the shared token sees and, with a write token, can open pull requests, exactly like a holder of the bearer token. Per-user repository access is not part of it ([#550](https://github.com/tibuntu/renovate-mcp/issues/550)).

1. Register the service as a client at the upstream, with the callback URL `<RENOVATE_MCP_PUBLIC_URL>/oauth/callback`:
   - OIDC: a confidential client (authorization-code flow, `client_secret_basic` or `client_secret_post`) that may request `openid email profile`. Restrict who can use it at the IdP (app assignment, group) as well.
   - GitHub (`RENOVATE_PLATFORM=github` only, github.com or GitHub Enterprise Server via `RENOVATE_ENDPOINT`): an OAuth app or a GitHub App with that callback. The service requests no scopes. It only reads the login, then drops GitHub's token.
2. Set the variables:

| Variable | Meaning |
|---|---|
| `RENOVATE_MCP_OAUTH_PROVIDER` | `oidc` or `github`. Unset: OAuth is off and nothing below is read. |
| `RENOVATE_MCP_PUBLIC_URL` | The service's public https origin, no path (`https://renovate-mcp.example.com`). It is the OAuth issuer, and the MCP resource is `<it>/mcp`. |
| `RENOVATE_MCP_OAUTH_ISSUER` | `oidc` only: the issuer, exactly as the provider's discovery document spells it (`https://idp.example.com/realms/eng`). |
| `RENOVATE_MCP_OAUTH_CLIENT_ID` | The client id at the upstream. |
| `RENOVATE_MCP_OAUTH_CLIENT_SECRET` | The client secret at the upstream. Secret. |
| `RENOVATE_MCP_OAUTH_SIGNING_KEY` | At least 32 random characters (`openssl rand -base64 48`), the same on every replica. It seals client ids, codes and tokens. Rotating it signs everyone out. Secret. |
| `RENOVATE_MCP_OAUTH_ALLOWED_USERS` | JSON array of glob patterns for who may sign in, with the repository allowlist's rules: GitHub logins (`["octocat", "acme-*"]`), or for OIDC the subject or a verified email (`["*@acme.example"]`). `["**"]` admits everyone the upstream signs in. Required. |
| `RENOVATE_MCP_OAUTH_REDIRECT_URIS` | JSON array of connector callback URLs that may register, such as `["https://claude.ai/api/mcp/auth_callback"]`. A loopback `http://127.0.0.1/…` or `http://localhost/…` entry matches any port. Required. |

3. Put the two secrets next to the other tokens in the Secret (`existingSecret`), and the rest in `extraEnv`:

```bash
kubectl create secret generic renovate-mcp \
  --from-literal=RENOVATE_MCP_AUTH_TOKEN="$RENOVATE_MCP_AUTH_TOKEN" \
  --from-literal=GITHUB_TOKEN="$READ_ONLY_TOKEN" \
  --from-literal=RENOVATE_MCP_OAUTH_CLIENT_SECRET="$OAUTH_CLIENT_SECRET" \
  --from-literal=RENOVATE_MCP_OAUTH_SIGNING_KEY="$(openssl rand -base64 48)"
```

```yaml
extraEnv:
  - name: RENOVATE_MCP_OAUTH_PROVIDER
    value: oidc
  - name: RENOVATE_MCP_PUBLIC_URL
    value: https://renovate-mcp.example.com
  - name: RENOVATE_MCP_OAUTH_ISSUER
    value: https://idp.example.com/realms/eng
  - name: RENOVATE_MCP_OAUTH_CLIENT_ID
    value: renovate-mcp
  - name: RENOVATE_MCP_OAUTH_ALLOWED_USERS
    value: '["*@acme.example"]'
  - name: RENOVATE_MCP_OAUTH_REDIRECT_URIS
    value: '["https://claude.ai/api/mcp/auth_callback"]'
```

`RENOVATE_MCP_AUTH_TOKEN` is optional with OAuth on. Keep it for Claude Code and other header-based clients. `RENOVATE_MCP_ALLOW_UNAUTHENTICATED=true` together with OAuth is refused at startup. The service refuses to start when a required variable above is missing or malformed: the public URL or issuer is not https, the signing key is short or equals another secret, a list is empty, or a redirect URI is not https or loopback http. `github` additionally needs `RENOVATE_PLATFORM=github`.

**Sessions.** An access token lives one hour. The connector refreshes it without asking the person again for up to seven days after sign-in, then the person signs in again. Removing someone from `RENOVATE_MCP_OAUTH_ALLOWED_USERS` takes effect on their next request. Rotating `RENOVATE_MCP_OAUTH_SIGNING_KEY` ends every session and every connector registration. The service keeps no session store, so replicas need no sticky routing. They only need the same key.

**Browser-based clients** also need their origin on `RENOVATE_MCP_ALLOWED_ORIGINS` (chart: `config.allowedOrigins`). That origin then gets CORS headers on `/mcp` and on the OAuth endpoints, and every other origin is refused. A connector that calls from the vendor's servers needs no CORS.

**Ingress.** The OAuth endpoints live next to `/mcp` (`/.well-known/oauth-protected-resource`, `/.well-known/oauth-authorization-server`, `/oauth/*`), so route the whole host to the service, not only `/mcp`. The upstream is called from inside the pod: with the network policy on, allow egress to the IdP (or GitHub) like any other host. Behind a proxy, set `NODE_USE_ENV_PROXY=1` ([Proxies and private CAs](#proxies-and-private-cas)).

## HTTP surface

- `POST /mcp`: MCP over streamable HTTP, stateless (no session id). `dry_run` progress notifications stream on the response. Checks run in order: `Host` (403), `Origin` (403), bearer token (401 with `WWW-Authenticate: Bearer`; with OAuth on, `Bearer resource_metadata="…"`). The bearer token is the static one or, with OAuth on, an access token the service issued. An `OPTIONS` preflight from a listed origin gets `204` with CORS headers and needs no token.
- With OAuth on: `GET /.well-known/oauth-protected-resource` (also under `/mcp`), `GET /.well-known/oauth-authorization-server`, `POST /oauth/register`, `GET /oauth/authorize`, `GET /oauth/callback` and `POST /oauth/token` ([Hosted connectors](#hosted-connectors-oauth)). They check `Host` and `Origin` like `/mcp` and need no bearer token. Without OAuth they are 404. A body over twice the inline-report cap plus 1 MiB gets 413.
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

Hosted chat connectors take only the URL (`https://renovate-mcp.example.com/mcp`) and sign in through OAuth once it is set up ([Hosted connectors](#hosted-connectors-oauth)). Without OAuth they work only where the operator makes the deployment reachable without a header, behind their own network controls.

## Container image

- Image: `ghcr.io/tibuntu/renovate-mcp`. Tags per release: `X.Y.Z`, `X.Y`, `X` and `latest`. A floating tag never moves backwards (publishing `2.9.1` after `3.0.0` does not move `latest`). Pin `X.Y.Z` in production.
- Architectures: `linux/amd64` and `linux/arm64`.
- Runs as the non-root user `1000:1000`. The root filesystem can be read-only; give it a writable `/tmp` (`HOME` is `/tmp`, and the fetched copies and Renovate's cache live there). Any other UID works too.
- The entrypoint is `tini -- renovate-mcp serve`, listening on `RENOVATE_MCP_PORT` (default `8080`). The image contains `git` and the bundled Renovate.
- Verify provenance: `gh attestation verify oci://ghcr.io/tibuntu/renovate-mcp:<tag> --owner tibuntu`.

## Docker and Compose

```bash
docker run --rm --read-only --tmpfs /tmp -p 8080:8080 \
  -e RENOVATE_PLATFORM=github \
  -e RENOVATE_MCP_AUTH_TOKEN="$RENOVATE_MCP_AUTH_TOKEN" \
  -e RENOVATE_MCP_ALLOWED_REPOS='["acme/*"]' \
  -e GITHUB_TOKEN="$GITHUB_TOKEN" \
  ghcr.io/tibuntu/renovate-mcp:3
```

The two token variables come from your shell here. `GITHUB_TOKEN` is the platform token for `RENOVATE_PLATFORM=github`; use `GITLAB_TOKEN` and so on for the others (see the token variables in the [environment contract](#environment-contract)). Without `RENOVATE_MCP_ALLOWED_REPOS` the service starts but refuses every repository.

The same as a Compose service. `renovate-mcp.env` is a file you create next to it that holds `RENOVATE_MCP_AUTH_TOKEN=...` and `GITHUB_TOKEN=...`; keep it out of version control.

```yaml
services:
  renovate-mcp:
    image: ghcr.io/tibuntu/renovate-mcp:3
    read_only: true
    tmpfs:
      - /tmp
    ports:
      - "8080:8080"
    environment:
      RENOVATE_PLATFORM: github
      RENOVATE_MCP_ALLOWED_REPOS: '["acme/*"]'
    env_file:
      - renovate-mcp.env
```

## Helm chart

The chart takes no token as a value. Put the tokens in a Secret and name it:

```bash
kubectl create secret generic renovate-mcp \
  --from-literal=RENOVATE_MCP_AUTH_TOKEN="$RENOVATE_MCP_AUTH_TOKEN" \
  --from-literal=GITHUB_TOKEN="$GITHUB_TOKEN"

helm install renovate-mcp oci://ghcr.io/tibuntu/charts/renovate-mcp --version <chart version> \
  --set config.platform=github \
  --set existingSecret=renovate-mcp \
  --set-json 'config.allowedRepos=["acme/*"]'
```

The chart version is independent of the app version. `appVersion` in the chart is the default image tag; `image.tag` overrides it. The chart versions and what changed are in [`chart/CHANGELOG.md`](../chart/CHANGELOG.md).

The chart fails to render without `config.platform`, and the pod refuses to start with neither a bearer token in the Secret nor `config.allowUnauthenticated=true`.

| Value | Default | Meaning |
|---|---|---|
| `image.repository` / `image.tag` / `image.pullPolicy` | `ghcr.io/tibuntu/renovate-mcp` / chart `appVersion` / `IfNotPresent` | Image to run. |
| `imagePullSecrets` | `[]` | Pull secrets for a private registry. |
| `replicaCount` | `1` | Replicas. The service is stateless, so replicas scale; the run and fetch caps apply per replica. |
| `config.platform` | required | `RENOVATE_PLATFORM`: github, gitlab, gitea, forgejo or bitbucket. |
| `config.endpoint` | `""` | `RENOVATE_ENDPOINT` for a self-hosted platform (`https://`). |
| `config.allowedRepos` | `[]` | `RENOVATE_MCP_ALLOWED_REPOS` patterns. Empty means nothing can be fetched. |
| `config.allowedHosts` | `[]` | `RENOVATE_MCP_ALLOWED_HOSTS`. Set it when the service is exposed. |
| `config.allowedOrigins` | `[]` | `RENOVATE_MCP_ALLOWED_ORIGINS`. |
| `config.allowUnauthenticated` | `false` | `RENOVATE_MCP_ALLOW_UNAUTHENTICATED`. Only behind other access control. |
| `config.maxConcurrentRuns` | `2` | `RENOVATE_MCP_MAX_CONCURRENT_RUNS`. |
| `config.maxConcurrentFetches` | `4` | `RENOVATE_MCP_MAX_CONCURRENT_FETCHES`. |
| `config.maxReportBytes` | `64000` | `RENOVATE_MCP_MAX_REPORT_BYTES`. |
| `existingSecret` | `""` | Secret loaded with `envFrom`: the bearer token, the platform token and, to enable pull requests, `RENOVATE_MCP_WRITE_TOKEN`. |
| `extraEnv` | `[]` | Extra container env entries, rendered last (see [Proxies and private CAs](#proxies-and-private-cas)). |
| `extraVolumes` | `[]` | Extra pod volumes, rendered verbatim (for example a CA ConfigMap). |
| `extraVolumeMounts` | `[]` | Extra container volume mounts, rendered verbatim. |
| `resources` | `{}` | Requests and limits. |
| `tmp.sizeLimit` | `2Gi` | Size of the `/tmp` volume. |
| `service.type` / `service.port` | `ClusterIP` / `8080` | Service. |
| `ingress.enabled` / `className` / `annotations` / `hosts` / `tls` | off | See [Ingress and timeouts](#ingress-and-timeouts). |
| `networkPolicy.enabled` / `extraEgress` | off / `[]` | See [Network policy](#network-policy). |
| `podAnnotations`, `podLabels`, `nodeSelector`, `tolerations`, `affinity` | empty | Pod placement and metadata. |

## Plain manifests

`manifests/` holds the chart rendered with `config.platform=github` and `existingSecret=renovate-mcp` (the chart does not render without a platform; `scripts/render-manifests.sh` passes both), giving a Deployment, a Service and a ServiceAccount. Do not apply it unchanged: it names placeholders and a Secret that does not exist. Edit `manifests/deployment.yaml` first:

1. `RENOVATE_PLATFORM`: set your platform (the file says `github`).
2. `RENOVATE_MCP_ALLOWED_REPOS`: the file has `'[]'`, which allows no repository. Set a JSON array such as `'["acme/*"]'`.
3. The Secret name under `envFrom` (`renovate-mcp`): keep it or change it to yours.
4. For a self-hosted forge, add `RENOVATE_ENDPOINT` (the API URL of your forge) to the container `env`; without it Renovate and the clone use the platform's public host.

Create that Secret in the target namespace before you apply, with the bearer token and the platform token (the `kubectl create secret generic renovate-mcp ...` command from the previous section). Without it the pod cannot start. Without `RENOVATE_MCP_AUTH_TOKEN` in it the service exits 1 with the startup refusal, since the manifest does not set `RENOVATE_MCP_ALLOW_UNAUTHENTICATED`.

```bash
kubectl apply -f manifests/
```

The manifests have no Ingress or NetworkPolicy; use the chart for those, or write your own from the sections below. (In this repository, `manifests/` is generated from the chart by `scripts/render-manifests.sh`: contributors change the chart and re-render rather than editing `manifests/` by hand.)

## Ingress and timeouts

- A `dry_run` can take up to 15 minutes (`timeoutMs` is capped at 15 minutes) plus the clone (up to 2 minutes), and without a `progressToken` nothing is written until the result. Set the proxy read timeout to at least 1080 s. Most ingress controllers cut an idle response after 60 s by default, which kills a long `dry_run` mid-run. For ingress-nginx:

  ```yaml
  ingress:
    enabled: true
    className: nginx
    annotations:
      nginx.ingress.kubernetes.io/proxy-read-timeout: "1080"
      nginx.ingress.kubernetes.io/proxy-buffering: "off"
    hosts:
      - host: mcp.example.com
        paths:
          - path: /
            pathType: Prefix
    tls:
      - secretName: mcp-example-com-tls
        hosts: [mcp.example.com]
  config:
    allowedHosts: ["mcp.example.com"]
  ```

- Responses can stream (SSE: `dry_run` progress notifications), so response buffering must be off on every hop.
- TLS terminates at the ingress. The service speaks plain HTTP. Set `config.allowedHosts` to the public host name.
- Probes use `/healthz` and `/readyz`, which need no bearer token.

## Network policy

`networkPolicy.enabled=true` renders an egress-only policy for the pods. It allows DNS and the public internet, and denies private ranges, link-local addresses (cloud metadata endpoints) and CGNAT ranges. It sets no ingress rules. The policy has only an IPv4 `ipBlock`, so public IPv6 egress is denied on a dual-stack cluster.

Enable it. A repository's config can make Renovate fetch arbitrary registry URLs from inside the service, and the cluster network is the thing you do not want it to reach. A platform on a private address (a self-hosted GitLab on `10.20.0.5`, say) is also blocked, so allow it with `extraEgress`, verbatim NetworkPolicy egress rules:

```yaml
networkPolicy:
  enabled: true
  extraEgress:
    - to:
        - ipBlock:
            cidr: 10.20.0.5/32
      ports:
        - port: 443
```

A NetworkPolicy needs a CNI that enforces it. The same applies to an internal package registry or a proxy on a private address.

## Proxies and private CAs

Proxies: set `HTTPS_PROXY` and `NO_PROXY` through `extraEnv`. Git's HTTP transport and the Renovate child honour them directly. The server's own requests (preset fetches for `resolve_config` with `externalPresets`, the `check_setup` endpoint probe, and the request that opens a pull request) use Node's built-in `fetch`, which ignores them unless `NODE_USE_ENV_PROXY=1` is set too. List hostnames or domain suffixes (`.corp.example`) in `NO_PROXY`: only git honours CIDR ranges such as `10.0.0.0/8`; Node and Renovate match `NO_PROXY` entries against the hostname only, so a CIDR entry still sends those requests through the proxy.

Private CA: mount the CA file with `extraVolumes` and `extraVolumeMounts`, then point the clone and Node at it through `extraEnv`:

```yaml
extraVolumes:
  - name: forge-ca
    configMap:
      name: forge-ca
extraVolumeMounts:
  - name: forge-ca
    mountPath: /etc/forge-ca
    readOnly: true
extraEnv:
  - name: HTTPS_PROXY
    value: http://proxy.corp.example:3128
  - name: NO_PROXY
    value: .cluster.local,.svc,.corp.example
  - name: NODE_USE_ENV_PROXY
    value: "1"
  - name: GIT_SSL_CAINFO
    value: /etc/forge-ca/ca.pem
  - name: NODE_EXTRA_CA_CERTS
    value: /etc/forge-ca/ca.pem
```

- `GIT_SSL_CAINFO` is used by the repository clone and by the push of a pull request branch. It replaces git's CA bundle for the clone, so the file must hold the CA certificate(s) that issued the forge's certificate: the root plus any intermediates the server does not send. (`GIT_SSL_CAPATH` is honoured too.)
- `NODE_EXTRA_CA_CERTS` covers preset fetches, Renovate lookups and the request that opens a pull request.
- Every other inherited `GIT_*` variable is dropped before the clone. `GIT_SSL_NO_VERIFY` is ignored; verification cannot be switched off.

## Upgrading

- **Stdio users, 3.0.0.** One thing changes: `renovate-mcp` now exits 1 with a usage line (`Usage: renovate-mcp [serve]`) when started with an argument other than `serve`. Earlier versions ignored arguments. Everything else about stdio is unchanged.
- **Image.** Move the tag. With the chart, upgrade the chart (its `appVersion` follows the image) or set `image.tag`. With plain manifests, change the image line. The service is stateless, so a rolling restart loses nothing but in-flight calls.
- **Chart.** Chart upgrades follow [`chart/CHANGELOG.md`](../chart/CHANGELOG.md); read the entries between your version and the new one before you upgrade.
