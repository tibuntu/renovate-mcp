# Changelog

## [3.2.3](https://github.com/tibuntu/renovate-mcp/compare/v3.2.2...v3.2.3) (2027-01-02)


### Bug Fixes

* **deps:** update dependency minimatch to v11.0.31 ([589ebdd](https://github.com/tibuntu/renovate-mcp/commit/589ebdda6316993456b29d0d7a9d38304a2ed36f))
* **deps:** update dependency modelcontextprotocol/registry to v1.8.69 ([5566e1f](https://github.com/tibuntu/renovate-mcp/commit/5566e1f69a8c9a4bc6c6159cfb1fb2cb7f2e8bef))

## [3.2.2](https://github.com/tibuntu/renovate-mcp/compare/v3.2.1...v3.2.2) (2026-12-31)


### Bug Fixes

* **deps:** update dependency minimatch to v11.0.25 [security] ([acf10a3](https://github.com/tibuntu/renovate-mcp/commit/acf10a38c96551f4bf6dc8afbedbf44570033e64))
* **deps:** update dependency modelcontextprotocol/registry to v1.8.48 ([463ce59](https://github.com/tibuntu/renovate-mcp/commit/463ce595def1fd997e61cd122faaece413e7eb3c))
* **deps:** update dependency modelcontextprotocol/registry to v1.8.53 ([371cde4](https://github.com/tibuntu/renovate-mcp/commit/371cde43fccf5d910ff287edea81845a53d233f6))
* **deps:** update dependency modelcontextprotocol/registry to v1.8.59 ([60f605d](https://github.com/tibuntu/renovate-mcp/commit/60f605dd11053d6caae82a9f75b38c37b1bbd46e))

## [3.2.1](https://github.com/tibuntu/renovate-mcp/compare/v3.2.0...v3.2.1) (2026-12-27)


### Bug Fixes

* **deps:** update dependency minimatch to v11.0.20 ([8f5bc77](https://github.com/tibuntu/renovate-mcp/commit/8f5bc7791a35ee17e869acc65fdc9884ec254ca0))
* **deps:** update dependency minimatch to v11.0.22 ([3643773](https://github.com/tibuntu/renovate-mcp/commit/3643773a072ebe6d5d9aeb090c7bc44edeb14d52))
* **deps:** update dependency modelcontextprotocol/registry to v1.8.42 ([5c04d2f](https://github.com/tibuntu/renovate-mcp/commit/5c04d2f3bf194cd091bf656653adfe5d34f2590f))
* **deps:** update dependency modelcontextprotocol/registry to v1.8.44 ([2747e79](https://github.com/tibuntu/renovate-mcp/commit/2747e799c69550314b91fe73f0dc66b58d5acb5d))
* **deps:** update dependency modelcontextprotocol/registry to v1.8.45 ([083fd21](https://github.com/tibuntu/renovate-mcp/commit/083fd21f6246ba0cdf0e0dc23828a5ef96936eb6))
* **deps:** update dependency renovate to v45.50.2 ([c232188](https://github.com/tibuntu/renovate-mcp/commit/c232188f732ccc668a758a6f787299ca9b81c46e))

## [3.2.0](https://github.com/tibuntu/renovate-mcp/compare/v3.1.0...v3.2.0) (2026-12-20)


### Features

* **lint_config:** flag nested deprecated keys and global-only options ([31bf89b](https://github.com/tibuntu/renovate-mcp/commit/31bf89be143305044958c8fd777642c967783949))


### Bug Fixes

* **deps:** update dependency modelcontextprotocol/registry to v1.8.38 ([ce2bab1](https://github.com/tibuntu/renovate-mcp/commit/ce2bab194c5ab87530ec6ee08d01b00df4c468c6))
* **deps:** update dependency modelcontextprotocol/registry to v1.8.41 ([eca6189](https://github.com/tibuntu/renovate-mcp/commit/eca6189135fd6ea1342bb169e6e417f425f3da2b))
* **deps:** update node.js to 57701ab ([645bd30](https://github.com/tibuntu/renovate-mcp/commit/645bd308f4cc66ebb95c6894671306363c643422))
* **deps:** update node.js to b8ef318 ([60eb0a5](https://github.com/tibuntu/renovate-mcp/commit/60eb0a5daf80aafb207968d294afaeb3ee065b73))
* **deps:** update renovate to v45.44.5 and follow its jsonata export change ([b36da49](https://github.com/tibuntu/renovate-mcp/commit/b36da496672f551e5be0ee373fc8e9fee33556ef))

## [3.1.0](https://github.com/tibuntu/renovate-mcp/compare/v3.0.2...v3.1.0) (2026-12-18)

This release builds out **the shared service**. With a second token it **opens a pull request from `write_config`**, so a session can end in a change you review instead of a config you copy by hand. **Hosted chat connectors can sign in through OAuth**, **large `dry_run` reports are narrowed instead of lost**, and `check_setup` can **check whether the service's token can read a repository**. The new service features are opt-in, except that an oversized report is now narrowed; see the upgrade note. Over stdio, `dry_run` gains two inputs to narrow its report, and nothing else changes.

### New features

**`write_config` opens a pull request in service mode.** Set `RENOVATE_MCP_WRITE_TOKEN` and the service offers `write_config`. It fetches `repo`, runs the same edit and validation as over stdio, and only when the config validates pushes one commit with that one file to its own branch, `renovate-mcp/config-<base>`. Then it opens a pull request against the default branch or `ref` (a merge request on GitLab). A later call for the same base branch replaces that commit and updates the open request instead of opening a second one. The service writes to no other branch, never merges, has no `force`, and pushes nothing when validation fails. When someone else has committed to its branch, the call is refused with `branch-modified`. The write token is kept apart from the read token: the service refuses to start when its value also appears in another variable, and only the push and the pull-request API calls use it. `RENOVATE_MCP_GIT_AUTHOR` sets the commit author. Without the variable the deployment stays read-only and holds nothing that can push. The token scopes for each platform are in the [deployment guide](https://github.com/tibuntu/renovate-mcp/blob/main/docs/deployment.md#pull-requests-optional).

**Hosted chat connectors sign in with OAuth.** Connectors that take only a URL, such as a custom connector in Claude.ai, cannot send a bearer token. Set `RENOVATE_MCP_OAUTH_PROVIDER` to `oidc` or `github` and the service runs the OAuth flow those clients expect: metadata discovery, dynamic client registration, the authorization-code flow with PKCE, and refresh. Signing in is delegated to your OpenID Connect provider (Keycloak, Entra ID, Okta, Dex, GitLab, …) or to a GitHub OAuth app. Only identities on `RENOVATE_MCP_OAUTH_ALLOWED_USERS` get in, and a connector can register only redirect URIs on `RENOVATE_MCP_OAUTH_REDIRECT_URIS`. The service keeps no session store: client ids, codes and tokens are sealed with `RENOVATE_MCP_OAUTH_SIGNING_KEY`, so replicas only need to share that key. Access tokens last one hour and sessions seven days. Origins on `RENOVATE_MCP_ALLOWED_ORIGINS` now get CORS headers for browser-based clients. The static bearer token keeps working next to OAuth for Claude Code and other header-based clients. OAuth decides who gets in, not what they see: everyone it admits sees what the shared token sees. The setup is in the [deployment guide](https://github.com/tibuntu/renovate-mcp/blob/main/docs/deployment.md#hosted-connectors-oauth).

**Large `dry_run` reports are narrowed instead of lost.** In service mode the report is always returned inline, so a large repository's report could exceed the client's response limit and the user got nothing. A result over `RENOVATE_MCP_MAX_REPORT_BYTES` (default 64,000 bytes) is now cut to the dependencies that have an update or a lookup warning. If that is still too large, the report is replaced by an index of package files, most updates first, to narrow the next run with. A warning says which step was taken. The service still stores no report. In both modes `dry_run` gains two inputs to narrow the report yourself: `reportScope: "updates"` and `packageFiles`, which takes up to 100 files or directory prefixes. `dry_run_diff`, `annotate_dry_run` and `explain_dependency` refuse an index with a clear error instead of reading it as an empty report.

**`check_setup` can test whether the service can read a repository.** `allowed: true` only means that the allowlist admits a repository, and the result now says so in a hint. Pass `probe: true` as well and the service asks the clone host with one `git ls-remote`, through the same checks, token and git hardening as a fetch, without cloning anything. The answer is `repo.readable`. A repository without commits is `readable: true, empty: true`, because tools that fetch it still fail. The probe is a network call, so it stays opt-in: the workflow prompts don't use it, and the server instructions suggest it only when a fetch fails. `check_setup` also reports `oauth` and `pullRequests` now.

### Fixes & improvements

* The bearer token is compared in constant time without being hashed first.
* Remote-platform dry runs stay out of service mode. A `full` run would execute repository content next to the service's credentials. [ADR-0013](https://github.com/tibuntu/renovate-mcp/blob/main/docs/adrs/0013-no-remote-dry-runs-in-service-mode.md) records why. For branch verdicts such as `pending` or `needs-approval`, pass a report from a real run inline.
* The Helm chart 1.1.0 adds `config.maxReportBytes`. The write token and the OAuth secrets go into the Secret named by `existingSecret`, and the other OAuth settings into `extraEnv`.
* Dependency updates: MCP TypeScript SDK (`@modelcontextprotocol/server` 2.6), minimatch 11.0.18, ignore 7.0.18.

> **Upgrading:**
>
> * Service operators: a `dry_run` result over 64,000 bytes is now narrowed instead of returned whole. If your clients accept larger responses, raise `RENOVATE_MCP_MAX_REPORT_BYTES` (chart: `config.maxReportBytes`, from chart 1.1.0).
> * The chart's default image is still 3.0.2 until the next chart release. Set `image.tag: 3.1.0` to run this release.

## [3.0.2](https://github.com/tibuntu/renovate-mcp/compare/v3.0.1...v3.0.2) (2026-12-16)


### Bug Fixes

* **publish:** approve re2's install script for npm 12 ([6da4fae](https://github.com/tibuntu/renovate-mcp/commit/6da4fae6c60f1ba81748e27fd0c4f0ccd0b25ed8))

## [3.0.1](https://github.com/tibuntu/renovate-mcp/compare/v3.0.0...v3.0.1) (2026-12-16)


### Bug Fixes

* expand nested extends like Renovate does ([0514f56](https://github.com/tibuntu/renovate-mcp/commit/0514f561b06726deeee704dbe94f5a91b58485fb))
* **lint_config:** flag deprecated matcher keys inside packageRules ([9c3660f](https://github.com/tibuntu/renovate-mcp/commit/9c3660fd7b87c2db8ebe029126975452dfc8eb16))
* **lint_config:** report /…/ patterns that don't compile ([18a7eb4](https://github.com/tibuntu/renovate-mcp/commit/18a7eb4e46f244e9e9b577674e3cab479601904a))
* **lint_config:** validate schedules with Renovate's parser ([0bf665d](https://github.com/tibuntu/renovate-mcp/commit/0bf665d86cfcf118e2e068971f7aa4ac50957250))
* **test_package_rules:** keep the result small enough for MCP clients ([3ef6776](https://github.com/tibuntu/renovate-mcp/commit/3ef6776993187809a4e7159fedac0ab7de3f2eee))

## [3.0.0](https://github.com/tibuntu/renovate-mcp/compare/v2.3.1...v3.0.0) (2026-12-16)

This major release adds **a shared service mode**. `renovate-mcp serve` runs the server over HTTP, so a platform team deploys it once with a shared read-only token and everyone else connects their assistant to it without installing anything or holding a token. It ships as **a container image and a Helm chart**. The stdio server works as before, with one change in how it treats arguments; see the upgrade note.

### New features

**`renovate-mcp serve` runs the server as an HTTP service.** It speaks MCP over streamable HTTP on `POST /mcp`, keeps nothing between calls, and answers `GET /healthz` and `GET /readyz` for probes. `RENOVATE_PLATFORM` names the platform the repositories live on, with `RENOVATE_ENDPOINT` for a self-hosted one. The service refuses to start unless `RENOVATE_MCP_AUTH_TOKEN` is set, or `RENOVATE_MCP_ALLOW_UNAUTHENTICATED=true` says that an authenticating proxy sits in front of it. Any client that can send an `Authorization` header can connect:

```bash
claude mcp add --transport http renovate https://renovate-mcp.example.com/mcp --header "Authorization: Bearer <token>"
```

Hosted chat connectors that need OAuth are not supported yet.

**Tools take a repository name instead of a path.** In service mode `repoPath` becomes `repo` (`owner/repo`, nested groups allowed) plus an optional `ref` for a branch or tag. The service fetches a shallow clone, runs the tool on it and deletes it. Only repositories that match `RENOVATE_MCP_ALLOWED_REPOS` can be fetched, and an unset or empty list allows none. Configs travel as `configContent` and reports as an inline `report`, because the service has no files to read or write. No input names a server path, carries a credential or chooses a host, and no result contains a server path. `write_config` is not offered: the assistant gives you the finished config and you commit it. The other 18 tools are available.

**`dry_run` in the service is a local lookup run.** Renovate always runs with `--platform=local` on the fetched copy, where it stops at lookup. `dryRunMode: "full"` therefore behaves as `lookup`, and no artifact updates or `postUpgradeTasks` run on the fetched content. `ref` tries a config that lives on a feature branch, and `configContent` tries a draft. `RENOVATE_MCP_MAX_CONCURRENT_RUNS` (default 2) and `RENOVATE_MCP_MAX_CONCURRENT_FETCHES` (default 4) cap the work in flight. Calls over the cap are refused at once with a "busy, retry shortly" message and are not queued.

**Repository fetches are locked down.** The clone goes over HTTPS only. Hooks, submodules, LFS downloads and redirects are switched off, and symlinks are checked out as plain files. The token reaches git through the environment and never appears in the URL, on the command line or in the clone's `.git/config`. A clone is limited to 120 seconds, 50,000 files and 512 MiB. A failed clone returns one message whether the repository is missing or the token cannot read it, so callers cannot probe for private repositories. For a forge behind a private CA, set `GIT_SSL_CAINFO` or `GIT_SSL_CAPATH`; `GIT_SSL_NO_VERIFY` is ignored. The service needs git 2.32 or newer and refuses to start on anything older, because older git silently ignores these settings.

**`check_setup`, the server instructions and the prompts follow the mode.** In service mode `check_setup` describes the service: the platform, the clone host, whether an allowlist and a bearer token are set, and which token variables are present, by name only. Pass `repo` to learn whether the allowlist admits it. The five workflow prompts take `repo` in place of `repoPath` and end by handing you the config to commit.

**A container image.** `ghcr.io/tibuntu/renovate-mcp` is published for `linux/amd64` and `linux/arm64` with the tags `3.0.0`, `3.0`, `3` and `latest`. It contains git and the bundled Renovate, runs as the non-root user `1000:1000`, and works with a read-only root filesystem as long as `/tmp` is writable:

```bash
docker run --rm --read-only --tmpfs /tmp -p 8080:8080 \
  -e RENOVATE_PLATFORM=github \
  -e RENOVATE_MCP_AUTH_TOKEN="$RENOVATE_MCP_AUTH_TOKEN" \
  -e RENOVATE_MCP_ALLOWED_REPOS='["acme/*"]' \
  -e GITHUB_TOKEN="$GITHUB_TOKEN" \
  ghcr.io/tibuntu/renovate-mcp:3
```

Each image carries a build provenance attestation, which `gh attestation verify oci://ghcr.io/tibuntu/renovate-mcp:3.0.0 --owner tibuntu` checks.

**A Helm chart and plain manifests.** The chart is at `oci://ghcr.io/tibuntu/charts/renovate-mcp`. It starts at version 1.0.0 and is versioned separately from the server. It takes no token as a value; tokens come from a Secret you name in `existingSecret`. An Ingress and an egress NetworkPolicy are optional. The policy blocks private, link-local and CGNAT ranges, so a repository's config cannot make Renovate reach into the cluster network. `extraEnv`, `extraVolumes` and `extraVolumeMounts` cover proxies and a private CA. For `kubectl` users, `manifests/` holds the rendered chart.

**Whoever can reach the service sees what its shared token sees.** This release has no per-user identity. Give the service a read-only token scoped to what every caller may see, and control access in front of it. The repository allowlist is a second line of defence: it does not limit preset fetches or what Renovate reaches through a repository's own config. The [deployment guide](https://github.com/tibuntu/renovate-mcp/blob/main/docs/deployment.md) has the full trust model, the environment variables and the chart values.

### Fixes & improvements

* The description of `dry_run`'s `dryRunMode` now says that `full` simulates branches and PRs on a remote platform only. With `platform=local`, Renovate stops at lookup.
* Planned for later releases of the service: opening a PR or MR from `write_config` (#547), large dry-run reports (#548), remote-platform dry runs (#549), per-user authorization (#550) and hosted chat connectors (#551).
* Dependency updates: none.

> **Upgrading:**
>
> * `renovate-mcp` now exits 1 and prints `Usage: renovate-mcp [serve]` when it is started with an argument other than `serve`. Earlier versions ignored arguments. If your MCP client configuration passes one, remove it. Nothing else changes for stdio users.

## [2.3.1](https://github.com/tibuntu/renovate-mcp/compare/v2.3.0...v2.3.1) (2026-12-13)


### Bug Fixes

* **deps:** update dependency minimatch to v11.0.13 ([1638cba](https://github.com/tibuntu/renovate-mcp/commit/1638cba967b553756f7f3665ff8b2447e6f56e14))
* **deps:** update dependency renovate to v45.25.3 ([0b0f00a](https://github.com/tibuntu/renovate-mcp/commit/0b0f00ad0090e932845fc503db73b66859475c08))

## [2.3.0](https://github.com/tibuntu/renovate-mcp/compare/v2.2.6...v2.3.0) (2026-12-12)


### Features

* structured output for lint_config and explain_schedule ([60b96aa](https://github.com/tibuntu/renovate-mcp/commit/60b96aa29d0baf55f322005b57d5adcc9d9ea228))


### Bug Fixes

* **deps:** update dependency @modelcontextprotocol/server to v2.5.0 ([ea26b8e](https://github.com/tibuntu/renovate-mcp/commit/ea26b8e89ec779c82994f5d64006c3d041d4546c))
* **deps:** update dependency minimatch to v11.0.11 ([8be9590](https://github.com/tibuntu/renovate-mcp/commit/8be95904cce3bada83bda72879b794ea8b32aa5d))
* **deps:** update dependency minimatch to v11.0.12 ([5911d25](https://github.com/tibuntu/renovate-mcp/commit/5911d25e2e972bc290f5ab83e1d45bf906064a45))

## [2.2.6](https://github.com/tibuntu/renovate-mcp/compare/v2.2.5...v2.2.6) (2026-12-06)


### Bug Fixes

* **deps:** update dependency minimatch to v11.0.10 ([5cce1b9](https://github.com/tibuntu/renovate-mcp/commit/5cce1b98de752a72ba959771eefd82d192f7d91b))
* **deps:** update dependency renovate to v45.12.1 ([7aa163c](https://github.com/tibuntu/renovate-mcp/commit/7aa163c29dcbfd4af36e11d50df91876a06995bd))

## [2.2.5](https://github.com/tibuntu/renovate-mcp/compare/v2.2.4...v2.2.5) (2026-11-30)


### Performance

* **tools:** cap the tools/list size and shorten dry_run's description ([d2b8fef](https://github.com/tibuntu/renovate-mcp/commit/d2b8fefb55c390be4b96ff60615a5ea078103c32))

## [2.2.4](https://github.com/tibuntu/renovate-mcp/compare/v2.2.3...v2.2.4) (2026-11-28)


### Bug Fixes

* **check_setup:** hint when repoPath is relative or missing ([f1bcd50](https://github.com/tibuntu/renovate-mcp/commit/f1bcd501d74885127193370445bc6e0d75deb3a7))
* **check_setup:** honour every hosted RENOVATE_PLATFORM value ([061cefb](https://github.com/tibuntu/renovate-mcp/commit/061cefb185dbebc7dda411dde3703ab03c122b35))
* **check_setup:** stop suggesting dry_run platforms it rejects ([c97201e](https://github.com/tibuntu/renovate-mcp/commit/c97201eb252401d86b66a92a1cb5bff95eac4275))
* **deps:** match Renovate's engines.node range ([99d53ea](https://github.com/tibuntu/renovate-mcp/commit/99d53ea477fad2c004b5bcdb5391e3c30e647b64))
* **deps:** raise Node floor to 24.22.3 and bump minimatch to v11 for renovate 45 ([b87bf76](https://github.com/tibuntu/renovate-mcp/commit/b87bf76395adfda08de57dad8852c0db3e4d89e2))
* **deps:** update dependency renovate to v45 ([eff75cc](https://github.com/tibuntu/renovate-mcp/commit/eff75cce676762f5f275ac236968d44221568709))
* **dry_run_diff:** keep a dependency's major and minor updates apart ([e1c140a](https://github.com/tibuntu/renovate-mcp/commit/e1c140a852ebfce74b92a79cf01a978f729a693c))
* **dry_run_diff:** pair a dependency repeated across base branches as one ([977ac77](https://github.com/tibuntu/renovate-mcp/commit/977ac77e7647706c90072a3080bfd4de41a69c75))
* **dry_run_diff:** read updates from packageFiles when a local report has no branches ([5420b68](https://github.com/tibuntu/renovate-mcp/commit/5420b68139e4cea94eca2511cdde8dcea37b3b36))
* **dry_run:** count local-report updates in the collapsed summary ([dc1ae16](https://github.com/tibuntu/renovate-mcp/commit/dc1ae16494d3931107e7c1d5cf9ab4d599863dd2))
* **dry_run:** keep warn-level node-environment notices in environmentWarnings ([a313088](https://github.com/tibuntu/renovate-mcp/commit/a3130880d032e4707100faf21328fb1050fbe6dc))
* **dry_run:** refuse a non-https RENOVATE_ENDPOINT on remote runs ([03ea036](https://github.com/tibuntu/renovate-mcp/commit/03ea036a11d44bf9ca4577165c41c6ecae817bfb))
* **dry_run:** report non-spawn failures as such, not as a missing binary ([65860d3](https://github.com/tibuntu/renovate-mcp/commit/65860d35e832a1e2960fdf6632902ed912270da9))
* **dry_run:** skip a symlink that vanishes during the repo copy ([2d71196](https://github.com/tibuntu/renovate-mcp/commit/2d7119655f3db3d265eaabe4c38c6839983b2618))
* **dry_run:** treat only error-level report problems as fatal ([0fea9e9](https://github.com/tibuntu/renovate-mcp/commit/0fea9e9245132fb303c7dc6a4b5bd2f7d5259526))
* **explain_dependency:** report unevaluatable rules and extract-only verdicts ([6696c6e](https://github.com/tibuntu/renovate-mcp/commit/6696c6ec3c5b9e9cbc7c22f89f9b26ac6a09f132))
* **install:** exit non-zero on an unsupported OS ([1eda2ac](https://github.com/tibuntu/renovate-mcp/commit/1eda2ac419cd3a8d4bc57ffc6056dffe26c7082e))
* **install:** prompt via /dev/tty under curl | bash and default to a global install ([8f003a4](https://github.com/tibuntu/renovate-mcp/commit/8f003a4ab856f247d1238dd5ce195005155cc637))
* **lint_config:** flag bracket-plus-quantifier regexes as unwrapped ([1b4d178](https://github.com/tibuntu/renovate-mcp/commit/1b4d178c907e3d3d6c5e3c330ef6c9d91477dd66))
* **lint:** count any non-selector key as a packageRules action and stop flagging glob classes ([cd77d20](https://github.com/tibuntu/renovate-mcp/commit/cd77d20df96a912115020255e2acd983edf18f19))
* **preview_custom_manager:** accept RE2's leading inline flags ([04d9268](https://github.com/tibuntu/renovate-mcp/commit/04d9268d7a9110b80114ca1ea65e6f54ef0f980f))
* **preview_custom_manager:** check JSONata results against Renovate's schema ([2a32ed9](https://github.com/tibuntu/renovate-mcp/commit/2a32ed9f239add0e79e19ee59a9f8851ae9e3071))
* **preview_custom_manager:** drop deps Renovate's validity check discards ([77b4f3f](https://github.com/tibuntu/renovate-mcp/commit/77b4f3fbe6a71d45e73a27b935c1d57ee5276eb3))
* **preview_custom_manager:** let a nested .gitignore negation re-include a file ([3b64f6b](https://github.com/tibuntu/renovate-mcp/commit/3b64f6ba86b9065e877942e3d1450a23bca2d3b0))
* **preview_custom_manager:** match Renovate's combination strategy ([c0625dc](https://github.com/tibuntu/renovate-mcp/commit/c0625dc3bd3612eb33da9ef01b05abb615194333))
* **renovate-cli:** remove temp files and token configs on SIGINT/SIGTERM ([daa9f03](https://github.com/tibuntu/renovate-mcp/commit/daa9f0399d7cb15970f94870c1e264fb06b752a8))
* **resolve_config:** leave onboardingConfig and content out of the nested-extends check ([2ff1ee0](https://github.com/tibuntu/renovate-mcp/commit/2ff1ee0ef312bab287c5d44a87954bb869409ce4))
* **resolve_config:** warn when nested extends stay unexpanded ([a89feb5](https://github.com/tibuntu/renovate-mcp/commit/a89feb53f7836f2757a34e5db344aad1cbfc7f8a))
* **scripts:** catch a stale node_modules before blaming the snapshots ([e33de79](https://github.com/tibuntu/renovate-mcp/commit/e33de79eb9b883d6802f2aeb44fffdf0597017fe))
* **tools:** share one configPath/configContent loader across lint, migrate and validate ([fe26708](https://github.com/tibuntu/renovate-mcp/commit/fe26708538f3d3c9150fa71b31f9106f0ac098b9))
* **write_config:** ignore inherited keys when planning round-trip edits ([2e7d482](https://github.com/tibuntu/renovate-mcp/commit/2e7d48282524d113fa2fd881312d0e823210d978))
* **write_config:** remove directories created for a refused write ([6872e44](https://github.com/tibuntu/renovate-mcp/commit/6872e44a1223337f5210f6002b5810627bca0401))
* **write_config:** round-trip edits inside nested objects ([d0b2cdb](https://github.com/tibuntu/renovate-mcp/commit/d0b2cdb2f22c5e05ee2acea43ad953c94c7fa67c))

## [2.2.3](https://github.com/tibuntu/renovate-mcp/compare/v2.2.2...v2.2.3) (2026-11-27)


### Bug Fixes

* **check_setup:** honor `||` in the engines.node range ([45af0e7](https://github.com/tibuntu/renovate-mcp/commit/45af0e7d94e61764507e46e6e192ecda84a896c3))
* **check_setup:** redact URL credentials and stop following probe redirects ([5f154d2](https://github.com/tibuntu/renovate-mcp/commit/5f154d21de31e390f46fcc5664f0c7f647513421))
* **deps:** update dependency ignore to v7.0.17 ([42c86a8](https://github.com/tibuntu/renovate-mcp/commit/42c86a8caa57827285a24d3231692a63d77a7dc7))
* **dry_run:** fall back to the env token when `token` is empty ([969101b](https://github.com/tibuntu/renovate-mcp/commit/969101b83b3a113e0980ddc39947cdcba6d7743e))
* **dry_run:** recognize and scrub RENOVATE_GITHUB_COM_TOKEN ([d65b8a2](https://github.com/tibuntu/renovate-mcp/commit/d65b8a2f18c44039e74689f87d8a1cf8e4ec3fe2))
* **install:** make --help work under a pipe, pin the registered version, check the Node minor ([da35a51](https://github.com/tibuntu/renovate-mcp/commit/da35a5164106af758c567bebcf3ee97a99f20428))
* **lint:** accept a case-insensitive `/…/i` regex ([6f07f71](https://github.com/tibuntu/renovate-mcp/commit/6f07f71f3e52f4fb06e0933c11a8b98aced14353))
* **preview_custom_manager:** match Renovate on regex flags and YAML documents ([da64d26](https://github.com/tibuntu/renovate-mcp/commit/da64d269b2f074128a1f26f6b2f4208b4f3f3d49))
* **preview_custom_manager:** warn when the hit cap skips later matchStrings ([4d58e56](https://github.com/tibuntu/renovate-mcp/commit/4d58e56ca8eb163b23e3cc4651463397a94e84fc))
* **renovate-cli:** decode child output per stream, not per chunk ([d3a0035](https://github.com/tibuntu/renovate-mcp/commit/d3a0035cf9ae7292a10911b35720c3c6148bc1a9))
* **renovate-cli:** read the RE2 warning from stdout ([802302e](https://github.com/tibuntu/renovate-mcp/commit/802302e693f9c6c8b2da0f3775b4b57d8cdd1f13))
* **report:** follow a saved-report pointer in annotate_dry_run and explain_dependency ([3de3806](https://github.com/tibuntu/renovate-mcp/commit/3de38060cfd5a9976af1001cce250c0f4ea10c8c))
* **resolve_config:** expand a string `extends` ([dfcd96b](https://github.com/tibuntu/renovate-mcp/commit/dfcd96baeda66e7f726a200789425286f676b37d))
* **resources:** ignore Object.prototype keys in preset and option lookups ([ebbb50c](https://github.com/tibuntu/renovate-mcp/commit/ebbb50cd50939b54c5731fd5741d29a1b89a996e))
* **suggest_presets:** choose the automerge preset by whole words ([4adca3c](https://github.com/tibuntu/renovate-mcp/commit/4adca3ce663c47d7c560c15a34175402b8bd124f))
* **worker:** remove the abort listener when a worker finishes ([f895f4b](https://github.com/tibuntu/renovate-mcp/commit/f895f4ba17cb47aca08eff0b48577f3994c98b86))
* **write_config:** accept `..`-prefixed directory names and report real byte counts ([6d230a9](https://github.com/tibuntu/renovate-mcp/commit/6d230a9fce750618601b0309076f972d7884551e))

## [2.2.2](https://github.com/tibuntu/renovate-mcp/compare/v2.2.1...v2.2.2) (2026-11-25)


### Bug Fixes

* **deps:** update dependency renovate to v44.252.8 ([ecfa384](https://github.com/tibuntu/renovate-mcp/commit/ecfa384be2635eaf2db59732ebe9a4387a9e1ba0))

## [2.2.1](https://github.com/tibuntu/renovate-mcp/compare/v2.2.0...v2.2.1) (2026-11-22)


### Bug Fixes

* **deps:** update dependency renovate to v44.252.7 ([1d49225](https://github.com/tibuntu/renovate-mcp/commit/1d492257e134c8fd39b3db6e059164cce78a10f6))

## [2.2.0](https://github.com/tibuntu/renovate-mcp/compare/v2.1.2...v2.2.0) (2026-11-21)

This release lets **`dry_run` test a draft config before it is written**, teaches **`explain_dependency` to say why an available update has no PR** using a real bot's debug log, and **stops spawned Renovate processes from running a stray `config.js`**. That fix changes what `validate_config` accepts as `configPath`; see the upgrade note.

### New features

**`dry_run` runs a draft config.** Pass the draft as `configContent` and `dry_run` writes it into a temporary copy of the repository, runs Renovate there and removes the copy, so `repoPath` stays untouched. With no config in the repo the draft becomes a new `renovate.json`; under `package.json#renovate` the other keys stay. Local presets in the draft are resolved as usual, and the result's `configSource` says which config ran. Remote runs read their config from the platform, so `configContent` is refused there. The `design-renovate-config`, `onboard-repo` and `author-custom-manager` prompts now dry-run the draft before `write_config` instead of after it.

**A Renovate debug log works as a report.** `explain_dependency`, `annotate_dry_run` and `dry_run_diff` take `logPath`, a JSON-lines debug log (`LOG_LEVEL=debug`, `LOG_FORMAT=json`) from a real bot run. The tools read only the two log messages that carry the extracted dependencies and the branch summary, and they stream the file, so logs of hundreds of MB are fine.

**`explain_dependency` reports held updates.** When a bot run recorded a branch as held, the verdict says so (`held: pending`, `held: needs-approval`, `held: not-scheduled`, …) and a hint names the setting behind it, such as `minimumReleaseAge`, `dependencyDashboardApproval`, `schedule` or a PR limit. A local `dry_run` never records branch results, so this needs a report or `logPath` from a real bot run; without one the tool says so. `annotate_dry_run` carries the same `branchResult` and `prBlockedBy` fields.

**`validate_config` checks self-hosted global config.** Set `configType: "global"` to validate a global config with options like `platform`, `autodiscover` or `token`, which repo validation rejects. The default stays `repo`, and `write_config` still validates as repo config.

**Cancelling a `dry_run` stops Renovate.** When the client cancels the call, Renovate's process group and any preset-resolving worker are killed right away instead of running until the timeout, and the temporary files are removed.

**renovate-mcp is listed in the MCP Registry** as `io.github.tibuntu/renovate-mcp`. Every release now updates the listing.

### Fixes & improvements

* Spawned Renovate processes load only the config they were given. Renovate reads a `config.js` in its working directory as global config and executes it. The validator used to run in the server's working directory, and `dry_run` ran in the repository without a config file of its own, so a `config.js` in either place could run code or silently change results. Validator calls now run in an empty temporary directory, and `dry_run` always points `RENOVATE_CONFIG_FILE` at its own file.
* `lint_config` gains a `release-age-without-timestamp` rule. It warns when a `packageRules` entry sets `minimumReleaseAge` for a datasource that never reports release timestamps. Since Renovate 42 those updates stay pending for good unless `minimumReleaseAgeBehaviour` is `timestamp-optional`.
* Dependency updates: MCP TypeScript SDK v2 (`@modelcontextprotocol/server` 2.4).

> **Upgrading:**
>
> * `validate_config` refuses a `configPath` that Renovate would execute (`.js`, `.cjs`, `.mjs`, `.ts`, …). Data formats (`.json`, `.json5`, `.jsonc`, `.yaml`, `.yml`, `.renovaterc`) work as before. For a JavaScript config, export the object to JSON and pass it as `configContent`.
> * `dry_run` no longer loads a `config.js` from the repository. If you relied on that, set `RENOVATE_CONFIG_FILE` on the server.
> * `validate_config` and `write_config` now run the validator in an empty directory, so a relative `RENOVATE_CONFIG_FILE` on the server no longer resolves for them. Use an absolute path.

## [2.1.2](https://github.com/tibuntu/renovate-mcp/compare/v2.1.1...v2.1.2) (2026-11-18)


### Bug Fixes

* **deps:** update dependency ignore to v7.0.16 ([9e2e5aa](https://github.com/tibuntu/renovate-mcp/commit/9e2e5aa0b7dba1e2daac01dca72739dc6fb26c8b))
* **deps:** update dependency npm to v12.2.3 ([e1003cc](https://github.com/tibuntu/renovate-mcp/commit/e1003cc2bea213192833cee8fb1b7d2db63d062a))

## [2.1.1](https://github.com/tibuntu/renovate-mcp/compare/v2.1.0...v2.1.1) (2026-11-15)


### Bug Fixes

* **deps:** update dependency renovate to v44.239.1 ([35f5e42](https://github.com/tibuntu/renovate-mcp/commit/35f5e42c94f2056b2a2d4c4a5677a52d6d945faf))

## [2.1.0](https://github.com/tibuntu/renovate-mcp/compare/v2.0.0...v2.1.0) (2026-11-13)

This release adds **a workflow prompt for checking a config after a Renovate upgrade** and moves the bundled Renovate to 44.238.2, which **reshapes the Dependency Dashboard options**. `lint_config` now flags the old shape, and `migrate_config` rewrites it; see the upgrade note.

### New features

**`check-config-after-upgrade` walks through a Renovate upgrade.** Give it `repoPath` and, if you know them, the `fromVersion` and `toVersion` of your bot. The prompt has the model compare the Renovate version this server runs with your bot's and call out a mismatch, run `migrate_config`, `lint_config` and `validate_config` on the existing config, detect the repo's managers with an extract `dry_run`, and then look for new features that fit those managers. The result comes in two parts, required changes and optional features, and `write_config` only runs once you confirm. Feature discovery reads Renovate's release notes when your client can fetch them and otherwise falls back to `renovate://options`, which shows what exists in the bundled version rather than what is new. The model says which source it used.

### Fixes & improvements

* `lint_config`'s `deprecated-key` rule flags the flat Dependency Dashboard options (`dependencyDashboardTitle`, `dependencyDashboardLabels`, `customizeDashboard`, …) with the field they move to, such as `dependencyDashboard.title`. Rename chains resolve to the final key, so `masterIssueTitle` points at `dependencyDashboard.title`. A boolean `dependencyDashboard` is flagged as well.
* The manager and datasource lists behind `lint_config` and the `renovate://` resources pick up the `gemspec` manager and the `swift-package-registry` datasource.
* Dependency updates: renovate 44.238.2.

> **Upgrading:**
>
> * `migrate_config` now returns `dependencyDashboard` as an object: `true` becomes `{ "enabled": true }`, and `dependencyDashboardTitle` and its siblings move under it. This follows Renovate 44.232 and later. Configs in the old shape keep working, since Renovate migrates them when it loads them.

## [2.0.0](https://github.com/tibuntu/renovate-mcp/compare/v1.8.2...v2.0.0) (2026-11-11)

This major release changes how tokens reach hosts: **every env token is now bound to the host it belongs to**, so a tool call or a repository's git config can no longer steer a token to a host of its choosing. It also makes **a local `dry_run` resolve `local>` presets** instead of failing on them. The token change breaks setups that relied on the old behaviour, so read the upgrade note before you update.

### New features

**Env tokens are bound to hosts.** `GITHUB_TOKEN`, `GITLAB_TOKEN`, `GITEA_TOKEN`, `FORGEJO_TOKEN` and `BITBUCKET_TOKEN` go to their platform's public host. `RENOVATE_PLATFORM` and `RENOVATE_ENDPOINT` name your home host, and `RENOVATE_TOKEN` is used there, with the platform's own token as the fallback. The `platform`, `endpoint` and `presetPlatform` inputs and the repository's origin remote decide where a request goes, never which token goes along. When several bindings match a request, the pick follows Renovate's own host-rule ranking.

**`RENOVATE_MCP_HOST_TOKENS` binds tokens to further hosts.** It is a JSON array of `{matchHost, hostType, tokenEnv}` entries on the server's environment. `tokenEnv` names another environment variable, so the token value never appears in it:

```json
[{ "matchHost": "gitlab.example.com", "hostType": "gitlab", "tokenEnv": "ACME_GITLAB_TOKEN" }]
```

A malformed value is an error before any request is made, in every `dry_run` call and in every call with `externalPresets: true`.

**A local `dry_run` resolves `local>` presets.** Renovate cannot resolve `local>owner/repo` presets (or an unprefixed `owner/repo`) under `platform=local`, so until now such a config needed a remote run. `dry_run` now copies the repository's tracked files into a temporary directory, resolves the presets with Renovate's own resolver in a worker thread, validates the result, writes it into the copy and runs Renovate there. This happens in every `dryRunMode`. Where the presets live comes from the origin remote or from the new `presetPlatform` input; a self-hosted host also needs `endpoint` or `RENOVATE_ENDPOINT`. The result lists what was merged in `flattenedPresets` and `keptExtends`, paths in the report point at your `repoPath`, and the copy is removed afterwards.

Some limits apply. The config file has to be tracked by git (`git add` is enough), the copy is capped at 50,000 files and 512 MiB, and Bitbucket local presets are not supported. Untracked files that Renovate would read from disk are not in the copy; for an untracked `.npmrc` in the repository root the result carries a warning.

**`dry_run` hands env tokens to Renovate as host rules.** Each env token is written into the temporary Renovate config as a host rule on its own host, so a `GITLAB_TOKEN` now authenticates gitlab.com lookups in a local run. Per-call `hostRules` with a credential win over these rules. When you already use `RENOVATE_CONFIG_FILE`, the rules travel in `RENOVATE_ADDITIONAL_CONFIG_FILE` and your file is left alone.

**`check_setup` shows which token goes where.** It lists the host-token entries and the token bindings by variable name, never by value, and names the token `dry_run` would export. Its missing-token hint now asks which token is bound to the origin's host, so a `RENOVATE_TOKEN` for another platform no longer hides a missing one. The origin is also found in a git worktree or submodule.

### Fixes & improvements

* `resolve_config` and the other preset-resolving tools honour `ignorePresets` at every depth, and `ignorePresets` no longer appears in the resolved output.
* `GITHUB_COM_TOKEN` is scrubbed from `dry_run` output like the other tokens, and every string in the structured report is scrubbed.
* A `RENOVATE_ENDPOINT` that is not a URL is reported by name instead of as a bare `Invalid URL`.
* Integration tests no longer inherit the developer's token variables or reach the network: an HTTPS stub answers the requests of the server, its workers and child processes.
* Dependency updates: none.

> **Upgrading:**
>
> * `RENOVATE_TOKEN` is used only when `RENOVATE_PLATFORM` names a hosted platform (`github`, `gitlab`, `gitea`, `forgejo`, `bitbucket`), and only on that platform's host: `RENOVATE_ENDPOINT`, else the public host. If you set `RENOVATE_TOKEN` on its own, add `RENOVATE_PLATFORM` (and `RENOVATE_ENDPOINT` for a self-hosted host), or switch to the platform's own token.
> * An endpoint that only a tool call names, or that `dry_run` derives from the origin remote, gets no env token. Set `RENOVATE_PLATFORM` / `RENOVATE_ENDPOINT` on the server or add a `RENOVATE_MCP_HOST_TOKENS` entry for that host.
> * The `endpoint` input of `resolve_config` and the other preset-resolving tools routes only `local>` presets. `github>`, `gitlab>`, `gitea>` and `forgejo>` presets always go to their public API, as in Renovate. A preset you fetched from GitHub Enterprise as `github>` plus `endpoint` has to be referenced as `local>`. Without a `platform` input, `local>` follows `RENOVATE_PLATFORM` / `RENOVATE_ENDPOINT`.
> * A remote `dry_run` exports the token chosen for its API host. It no longer passes an inherited `RENOVATE_ENDPOINT` to Renovate when the `platform` input differs from `RENOVATE_PLATFORM`.
> * Under `platform=local`, `dry_run` ignores the `token` input with a warning and does not export `RENOVATE_TOKEN`; env tokens reach Renovate as host rules. The `endpoint` input only routes the local presets being resolved and is ignored with a warning otherwise.

## [1.8.2](https://github.com/tibuntu/renovate-mcp/compare/v1.8.1...v1.8.2) (2026-11-11)


### Bug Fixes

* **presets:** classify prefix-less owner/repo extends entries as local&gt; like Renovate ([6d78b8a](https://github.com/tibuntu/renovate-mcp/commit/6d78b8a699db6ad336e62bf0e06beed4fdde8a68))
* **presets:** use Renovate's internal namespace list and parse scoped npm consistently ([97c8a00](https://github.com/tibuntu/renovate-mcp/commit/97c8a003a18afe2dad6590891dcf5e5dc5a46377))
* **resolve_config:** reject dot-segment traversal in external preset URLs ([9fb16d9](https://github.com/tibuntu/renovate-mcp/commit/9fb16d9e6e5f5f537cab534341b15882acfd9870))
* **resolve_config:** resolve renamed and removed built-in presets like Renovate ([7bfb769](https://github.com/tibuntu/renovate-mcp/commit/7bfb769eb8c2fcd9040660fee094bf399308ceab))
* **write_config:** keep the target's permission bits instead of forcing 0600 ([6e3a778](https://github.com/tibuntu/renovate-mcp/commit/6e3a77898321cc3bfaeac35d2f69d2cb8c629d62))

## [1.8.1](https://github.com/tibuntu/renovate-mcp/compare/v1.8.0...v1.8.1) (2026-11-08)


### Bug Fixes

* **deps:** regenerate lockfile and snapshots for renovate v44.222.4 ([2240f3f](https://github.com/tibuntu/renovate-mcp/commit/2240f3fffe2b6c54d06bdc16e74d9385be8814dd))
* **deps:** update dependency renovate to v44.222.4 ([8359436](https://github.com/tibuntu/renovate-mcp/commit/83594360cdfce1b2d704d54d5c80cde3486561b4))

## [1.8.0](https://github.com/tibuntu/renovate-mcp/compare/v1.7.2...v1.8.0) (2026-11-05)


### Features

* **explain_paths:** show which files Renovate scans and flag dead or substring-only path patterns ([3b9fe47](https://github.com/tibuntu/renovate-mcp/commit/3b9fe4739251c3e9aa0f484cb9d237100b9b8a34)), closes [#449](https://github.com/tibuntu/renovate-mcp/issues/449)


### Bug Fixes

* **deps:** update dependency npm to v12.2.2 ([50857e5](https://github.com/tibuntu/renovate-mcp/commit/50857e516544df99d51d18e566b005adb706bd43))
* **lint_config:** only let a later major guard suppress automerge-includes-major ([8a9d5df](https://github.com/tibuntu/renovate-mcp/commit/8a9d5df75e2ddc01e598e2484ab1f4a33b663d49))
* **resolve_config:** parse fetched presets as JSONC/JSON5 like Renovate ([8471b6f](https://github.com/tibuntu/renovate-mcp/commit/8471b6f948a35593e5be5540f531788ce6688adb))

## [1.7.2](https://github.com/tibuntu/renovate-mcp/compare/v1.7.1...v1.7.2) (2026-11-02)


### Bug Fixes

* **deps:** update dependency renovate to v44.198.3 ([dcb4019](https://github.com/tibuntu/renovate-mcp/commit/dcb4019e3b86ae8512587feae66ad44e1d074d09))
* **read_config:** read empty config files and string package.json#renovate like Renovate ([53e6422](https://github.com/tibuntu/renovate-mcp/commit/53e6422a9df152cdf7d2028b898ef032d375791b))

## [1.7.1](https://github.com/tibuntu/renovate-mcp/compare/v1.7.0...v1.7.1) (2026-10-30)


### Bug Fixes

* **deps:** update dependency minimatch to v11 ([e2ff671](https://github.com/tibuntu/renovate-mcp/commit/e2ff671a356de22d1e516407e2c3c38473a53688))
* **read_config:** discover renovate.jsonc and the other .jsonc config filenames ([73f8b12](https://github.com/tibuntu/renovate-mcp/commit/73f8b121c6ae81abe21563b98e7c3e4648d54804))

## [1.7.0](https://github.com/tibuntu/renovate-mcp/compare/v1.6.8...v1.7.0) (2026-10-27)

This release adds an **eighteenth tool, `explain_schedule`**, which tells you when a schedule will actually run. `test_package_rules` now **renders the branch name, commit message and PR title** a rule produces, `resolve_config` **fetches presets from Gitea, Forgejo and Bitbucket Cloud**, and `lint_config` gains **three new rules**. There is also an `onboard-repo` prompt for repositories that have no Renovate config yet. A few lint findings are new or stricter, so check the upgrade note before you rely on a clean lint result from 1.6.

### New features

**`explain_schedule` shows the next run windows of a schedule.** `lint_config` only tells you whether a schedule parses. This tool tells you whether it is active right now and lists the next windows, in UTC and in the config's timezone. That catches the usual mistakes: a `before 4am on Monday` you meant in Berlin time that runs in UTC, a cron with the fields in the wrong order, or an entry that never fires at all. It uses Renovate's own validator and matcher in a worker thread, so it reproduces Renovate's quirks too. One example: `after 10pm and before 5am` in a single entry never matches, and the tool returns zero windows plus a warning telling you to split it into two entries. When no `timezone` is given it assumes UTC and says so.

**`test_package_rules` renders the names a rule produces.** The result has a new `rendered` block with the `branchName`, `commitMessage`, `prTitle` and `groupName` you get for the synthetic dependency. You can tune `branchPrefix`, `commitMessagePrefix`, `semanticCommit*`, `prTitle` or `groupName` without a `dry_run` round trip. The new optional `newVersion` input fills `newMajor` / `newMinor` / `newPatch`. Rendering is always a preview: template variables that only a real lookup would fill are listed in `missingTemplateVariables`, and a template that doesn't compile is reported as an error for that field instead of failing the whole match.

**`resolve_config` fetches presets from Gitea, Forgejo and Bitbucket Cloud.** With `externalPresets: true`, `gitea>` and `forgejo>` presets are fetched like `github>` and `gitlab>` ones, authenticated with `GITEA_TOKEN` / `FORGEJO_TOKEN`. Renovate has no `bitbucket>` prefix, so Bitbucket Cloud presets go through `local>` with `platform: "bitbucket"` and `BITBUCKET_TOKEN`. Writing `bitbucket>` is refused with a pointer at `local>`. `check_setup` now recognises Bitbucket, Gitea, Codeberg and Forgejo origins and tells you which token is missing.

**Three new `lint_config` rules.** `matchDatasources-unknown-name` (error) catches a typo in `matchDatasources` or in a literal `datasourceTemplate`; Renovate's own validator doesn't check these, so a typo silently matches nothing. It suggests the closest real id, like the existing manager rule. `schedule-without-timezone` (warn) fires when a schedule restricts timing but the config has no `timezone`, so Renovate evaluates it in UTC. `package-rule-labels-overrides` (warn) fires when a package rule sets `labels` while the root config has labels too: inside a rule, `labels` replaces the inherited list, and `addLabels` is what appends.

**An `onboard-repo` prompt for repositories without a config.** It walks from `check_setup` through an extract-only `dry_run`, `suggest_presets`, lint and validation to `write_config` once you confirm, then a full `dry_run`.

**`renovate://datasources` lists every built-in datasource id**, generated from the installed Renovate like the manager list.

**Every tool now carries MCP annotations** (`readOnlyHint`, `destructiveHint`, `idempotentHint`, `openWorldHint`), so clients can decide which calls need a permission prompt. `write_config` is the only tool that writes; the tools that can reach the network are marked open-world.

### Fixes & improvements

* `matchManagers-unknown-name` no longer flags regex, glob or `!`-negated entries, which Renovate matches as patterns.
* The lint allow-lists that mirror Renovate by hand are now checked against the installed Renovate in a test, and that check found drift. `vulnerabilityAlerts` and `dependencyDashboardLabels` no longer count as actions in `package-rule-without-action`, because Renovate only honours them at the top level. `invalid-schedule` no longer accepts `noon`, `midnight`, `morning`, `evening`, `night`, `weekdays`, `weekends`, `jun`, `jul` or `sep`, which Renovate's schedule parser doesn't understand.
* The `design-renovate-config` prompt passed the wrong input name to `suggest_presets`.
* The install guide starts with three commands (`npm install -g`, `claude mcp add`, `claude mcp list`) instead of `curl | bash`, and shows how to pass tokens without committing them.
* `write_config`'s temp file, validate and rename path is now tested against the real Renovate validator, and integration tests no longer time out while a worker starts cold.
* Dependency updates: lockfile maintenance only.

> **Upgrading:**
>
> * `lint_config` can report findings a 1.6 config didn't get: the three new rules, a `package-rule-without-action` for rules whose only action was `vulnerabilityAlerts` or `dependencyDashboardLabels` (Renovate ignored those anyway), and an `invalid-schedule` for schedules built only from the words listed above (Renovate couldn't parse those either).
> * `resolve_config` and the other preset-resolving tools refuse `bitbucket>`; use `local>` with `platform: "bitbucket"`.

## [1.6.8](https://github.com/tibuntu/renovate-mcp/compare/v1.6.7...v1.6.8) (2026-10-25)


### Bug Fixes

* **deps:** update dependency @modelcontextprotocol/sdk to v1.32.2 ([b9cace9](https://github.com/tibuntu/renovate-mcp/commit/b9cace9d5640665fdcd8c5a5f0c49e86e2464425))
* **deps:** update dependency ignore to v7.0.14 ([f8e2e71](https://github.com/tibuntu/renovate-mcp/commit/f8e2e71c95138b43c3d57c7f123dda9143ca494f))
* **deps:** update dependency renovate to v44.181.5 ([768357e](https://github.com/tibuntu/renovate-mcp/commit/768357edf53a22faa06d968c8462f1f5c34dae5a))

## [1.6.7](https://github.com/tibuntu/renovate-mcp/compare/v1.6.6...v1.6.7) (2026-10-22)


### Bug Fixes

* **deps:** update dependency fast-uri to ^4.2.3 ([d008e72](https://github.com/tibuntu/renovate-mcp/commit/d008e72823f77a9df526660b9a1eb6126bb77e9c))
* **deps:** update dependency ignore to v7.0.13 ([171f0f4](https://github.com/tibuntu/renovate-mcp/commit/171f0f4693a1ecfcf05bd5d42aae6427e2233758))
* **deps:** update dependency npm to v12.2.1 ([42d126b](https://github.com/tibuntu/renovate-mcp/commit/42d126b241b01004e9b527ba61c40919b8e3565f))

## [1.6.6](https://github.com/tibuntu/renovate-mcp/compare/v1.6.5...v1.6.6) (2026-10-18)


### Bug Fixes

* **deps:** update dependency renovate to v44.166.0 ([98b604e](https://github.com/tibuntu/renovate-mcp/commit/98b604e7a6976416d941356699c9b3033fd0b9da))

## [1.6.5](https://github.com/tibuntu/renovate-mcp/compare/v1.6.4...v1.6.5) (2026-10-13)


### Bug Fixes

* **deps:** pin renovate to 44.155.3 ([5da73f2](https://github.com/tibuntu/renovate-mcp/commit/5da73f2c0792bdd53fda206e4ee21feae9194adc))
* **deps:** update dependency renovate to v44.155.2 ([6fe2878](https://github.com/tibuntu/renovate-mcp/commit/6fe2878eebdc5a6a68439ead07cea791b18d1e1a))
* **deps:** update dependency zod to v4.6.7 ([c18f281](https://github.com/tibuntu/renovate-mcp/commit/c18f28150e23dcef044f4ea8e3413646af963bd1))

## [1.6.4](https://github.com/tibuntu/renovate-mcp/compare/v1.6.3...v1.6.4) (2026-10-11)


### Bug Fixes

* **deps:** update dependency fast-uri to ^4.2.2 ([7bc9636](https://github.com/tibuntu/renovate-mcp/commit/7bc9636ac920419b01e0eebf09096db683545637))
* **deps:** update dependency renovate to v44.149.3 ([e7157ab](https://github.com/tibuntu/renovate-mcp/commit/e7157ab5d0ecda5bce01570c2ee7427863b50cca))
* **deps:** update dependency smol-toml to v1.9.1 ([89f10e1](https://github.com/tibuntu/renovate-mcp/commit/89f10e159d05471a2b946e3d5c1f21573eea31fc))

## [1.6.3](https://github.com/tibuntu/renovate-mcp/compare/v1.6.2...v1.6.3) (2026-10-07)


### Bug Fixes

* **deps:** update dependency @modelcontextprotocol/sdk to v1.32.1 ([a25a06e](https://github.com/tibuntu/renovate-mcp/commit/a25a06e54675b4b1d1693f38d3b5964b535aea31))
* require Node &gt;= 24.11.0 to match Renovate's engines floor ([cb872bf](https://github.com/tibuntu/renovate-mcp/commit/cb872bfff73cf7422f24651777f12046838ba452))

## [1.6.2](https://github.com/tibuntu/renovate-mcp/compare/v1.6.1...v1.6.2) (2026-10-04)


### Bug Fixes

* **deps:** update dependency renovate to v44.132.5 ([a24a42e](https://github.com/tibuntu/renovate-mcp/commit/a24a42ea22e80d0b47a25160172de83535f0b1ed))

## [1.6.1](https://github.com/tibuntu/renovate-mcp/compare/v1.6.0...v1.6.1) (2026-10-02)


### Bug Fixes

* **deps:** update dependency @modelcontextprotocol/sdk to v1.31.0 ([a7766e7](https://github.com/tibuntu/renovate-mcp/commit/a7766e7eaa3fc96f7c428b9d3fb5b5b6e0e57d04))
* **deps:** update dependency @modelcontextprotocol/sdk to v1.32.0 ([0a2cbb7](https://github.com/tibuntu/renovate-mcp/commit/0a2cbb7abb0ffc7d016124cfb6205a2765f9b329))
* **deps:** update dependency ignore to v7.0.11 ([a83aa1d](https://github.com/tibuntu/renovate-mcp/commit/a83aa1d776296b1ac20b382fb6450b029a2a79cf))

## [1.6.0](https://github.com/tibuntu/renovate-mcp/compare/v1.5.6...v1.6.0) (2026-09-26)

A hardening release from a repository-wide audit. It fixes **three bugs that made tools quietly lie**: JSONata previews found no dependencies unless the server happened to run from its own checkout, `validate_config` accepted self-hosted-only options in a repository config, and the config readers choked on the comments `write_config` itself preserves. It brings `preview_custom_manager` up to **Renovate 44's `managerFilePatterns`**, hardens `dry_run` and the child-process runner, corrects the documentation to match the code, and removes duplicated code without changing any tool's surface beyond what is listed under *Upgrading*.

### New features

**`preview_custom_manager` understands `managerFilePatterns`.** Renovate 44 replaced `fileMatch` with `managerFilePatterns`, where an entry is either a glob or a `/regex/` (optionally `/regex/i`, or negated with `!`). The preview now accepts that input and matches files exactly as Renovate's extract phase does: globs run through `minimatch` with `dot` and `nocase` on, regexes still run in the timeout-guarded worker, `*` matches everything, and every entry is unioned, so a `!` entry adds the files it matches rather than excluding them. `fileMatch` still works; each entry is converted to `/…/` the way Renovate's own migration does, and the result carries a warning pointing at `migrate_config`. An entry that looks like a regex but does not compile is reported as an error, with a note that Renovate itself would silently treat it as a glob that matches nothing.

**`lint_config` flags keys Renovate's custom migrations deprecate.** The `deprecated-key` rule used to know only the simple renames (24 keys). It now also covers the keys Renovate handles through custom migrations, `fileMatch` and `stabilityDays` among them (53 keys in total, regenerated on every Renovate bump). For those the finding says Renovate migrates the key automatically and points at `migrate_config` to see the replacement.

**`write_config` says how it wrote.** The result gains `mode`, so a caller can tell a comment-preserving round-trip from a fresh write. A validator that overruns its budget is reported with its own refusal reason, `validator-timeout`, whose hint says the config was not validated and warns against `force: true`; before, it looked like a validation failure.

### Fixes & improvements

* **JSONata previews work from any working directory.** The worker resolved `jsonata` from the process cwd, so under a global install launched by an MCP client every JSONata expression returned "Cannot find module" as a warning and zero dependencies. The main process now resolves the package path once and hands it to the worker; it still never loads `jsonata` itself.
* **Repository configs are validated as repository configs.** `renovate-config-validator` treats a file given on the command line as self-hosted global config unless told otherwise, so `validate_config` and `write_config` accepted `token`, `platform`, `onboarding` and every other global-only option. Both tools now pass `--no-global`, and a test runs the real bundled validator in CI to keep it that way.
* **Every config reader accepts JSONC and JSON5**, like Renovate does. `read_config`, `lint_config` and the six tools that load a repo's config parsed non-`.json5` files with strict `JSON.parse`, so a `renovate.json` with a comment (which `write_config` preserves on purpose) broke them.
* **`dry_run` hardening.** `repoPath` is checked before anything is spawned. `reportOutputPath` must be absolute, its parent must exist, and it is never overwritten; an existing file or symlink is refused. Passing `hostRules` while the operator has `RENOVATE_CONFIG_FILE` set is refused instead of silently replacing their global config. `logTail` is included on every non-zero exit, no longer just when the report is missing. A dotted version such as `1.403.0` no longer counts as a 401/403 auth failure, and tokens shorter than four characters are no longer scrubbed (a one-character token redacted every occurrence of that character). The documented `summaryOnly` input never did anything and is gone.
* **The child-process runner cleans up after Renovate.** Timeouts are reported as timeouts instead of "binary missing". Renovate runs in its own process group, which is killed as a whole on timeout and when the server exits or receives SIGINT/SIGTERM, so `git` and package-manager children no longer outlive a dead server. Captured output is bounded to a 4 MiB tail per stream without copying the buffer per chunk, and `dry_run` reports `outputTruncated` when data was dropped.
* **`dry_run_diff` follows `reportPath` inputs**, including the collapsed summary `dry_run` returns with `reportOutputPath`, instead of diffing the summary object.
* **Uniform input handling across tools.** Every repo-taking tool now requires `repoPath` to be an absolute path to an existing directory (`write_config` used to create a typo'd directory, `preview_custom_manager` reported zero files). Passing both a path input and an inline input is an error instead of one silently winning. "No Renovate configuration found" is an error result in every tool that loads a config. `check_setup` no longer marks its result as an error when setup is incomplete; the `ok` flag and hints carry that. `write_config` writes through a symlinked config file so the link survives, while the `package.json` and `.json5` handling still follows the requested filename.
* **Credentials never appear in endpoint refusals**, including the protocol-mismatch and unparseable-URL paths that previously echoed `user:password@`. Malformed percent-encoding in a `renovate://` resource URI yields the normal "unknown" error instead of a raw `URIError`. An empty existing config file is treated as a fresh write. The startup banner lists all fourteen offline tools instead of three.
* **`test_package_rules` supports the `matchIsBreaking` matcher** added in Renovate 44.115.
* **Documentation matches the code again.** The release flow is documented, every environment variable the server reads is listed in `docs/security.md`, every tool section has an Inputs block, the lint rules are listed one per bullet, the post-v1 roadmap lives in `docs/roadmap.md` instead of a gitignored file, and stale claims (a pre-1.0 security policy at 1.5.x, "no coverage threshold", a wrong jsonata pin) are gone.

### Under the hood

Two refactor passes removed about 540 lines of duplication: one shared `repoPath` guard, config-source loader and package-rule projection for the tools; one worker driver for the three Renovate carve-outs; one helper for the four snapshot generators; one file pipeline for the regex and JSONata preview paths; `RegExp.escape`, `util.isDeepStrictEqual`, `Map.groupBy` and `net.BlockList` in place of hand-rolled equivalents; dead branches and duplicate types deleted. Coverage thresholds now measure what the instrumentation can see (out-of-process tool handlers are excluded) and rose from 68/64/73/68 to 87/82/89/89. The published tarball no longer ships type declarations or a `main` entry. Two dead `overrides` are gone, `lockFileMaintenance` is enabled so transitive fixes land through Renovate, and `npm audit` went from 7 advisories to 0. Tests: 850 → 981.

Dependency updates: `minimatch` added as a runtime dependency (the glob half of `managerFilePatterns`), `@types/node` 24.19.0, vitest and coverage tooling 5.0.2, plus the lockfile maintenance and audit fixes above.

> **Upgrading:**
>
> * `preview_custom_manager`: pass `managerFilePatterns`; `fileMatch` still works but adds a deprecation warning. Negative (`!`) entries add files rather than excluding them, matching Renovate; the preview does not apply `ignorePaths`, so confirm exclusions with `dry_run`.
> * `validate_config` and `write_config` now reject global-only options (`token`, `platform`, `onboarding`, …) in a repository config. A config that passed before and fails now was never valid for Renovate; move those options to the self-hosted config.
> * `dry_run`: `summaryOnly` is removed; `reportOutputPath` must be absolute, must not exist, and its parent directory must; `hostRules` is refused while `RENOVATE_CONFIG_FILE` is set; `repository` may not start with `-`.
> * Every repo-taking tool requires an absolute, existing `repoPath`; "no configuration found" and "both path and inline input given" are error results; `check_setup` no longer sets `isError`.
> * `write_config` adds the `mode` field and the `validator-timeout` refusal reason, and writes through symlinked targets.
> * Worker diagnostics inside the "faithful … worker unavailable" warnings are worded slightly differently.

## [1.5.6](https://github.com/tibuntu/renovate-mcp/compare/v1.5.5...v1.5.6) (2026-09-23)


### Bug Fixes

* **deps:** update dependency @modelcontextprotocol/sdk to v1.30.1 ([f51c7bb](https://github.com/tibuntu/renovate-mcp/commit/f51c7bb4dcc6d985c8bda4ffff88ec65f33b2997))
* **deps:** update dependency ignore to v7.0.10 ([4fd2f7d](https://github.com/tibuntu/renovate-mcp/commit/4fd2f7d7c71077afb23a61170c400910bb92bea8))
* **deps:** update dependency smol-toml to v1.9.0 ([c4e733c](https://github.com/tibuntu/renovate-mcp/commit/c4e733c35a598342b608f35a6177b0762c31491d))

## [1.5.5](https://github.com/tibuntu/renovate-mcp/compare/v1.5.4...v1.5.5) (2026-09-20)


### Bug Fixes

* **deps:** update dependency fast-uri to ^4.1.5 ([36fbeef](https://github.com/tibuntu/renovate-mcp/commit/36fbeef423ea61eb2fada00a57d926d4063b60f5))
* **deps:** update dependency fast-uri to ^4.2.1 ([8b3e057](https://github.com/tibuntu/renovate-mcp/commit/8b3e0571d5a6127ea5ea967b673a98189b29d7d7))
* **deps:** update dependency renovate to v44.103.6 ([ea18e85](https://github.com/tibuntu/renovate-mcp/commit/ea18e85d65be777f9ee5e409f9f5eb18af747e77))
* **deps:** update dependency zod to v4.6.5 ([01a2898](https://github.com/tibuntu/renovate-mcp/commit/01a2898bbec5f2eaee3e32a10b5ff09677e6dfce))

## [1.5.4](https://github.com/tibuntu/renovate-mcp/compare/v1.5.3...v1.5.4) (2026-09-13)


### Bug Fixes

* **deps:** update dependency renovate to v44.82.5 ([c3af9a6](https://github.com/tibuntu/renovate-mcp/commit/c3af9a6ac6b3b2a570df349134640e8ed7969721))
* **deps:** update dependency zod to v4.6.4 ([45ee6c0](https://github.com/tibuntu/renovate-mcp/commit/45ee6c059c4455ccf8d4d83bd1a39ab5fc42eca4))

## [1.5.3](https://github.com/tibuntu/renovate-mcp/compare/v1.5.2...v1.5.3) (2026-09-12)


### Bug Fixes

* **deps:** update dependency yaml to v2.9.1 ([9f60850](https://github.com/tibuntu/renovate-mcp/commit/9f60850a712ddab0ff3c72a23443bc87e3e24b81))

## [1.5.2](https://github.com/tibuntu/renovate-mcp/compare/v1.5.1...v1.5.2) (2026-09-11)


### Bug Fixes

* **deps:** update dependency zod to v4.6.2 ([6a23f91](https://github.com/tibuntu/renovate-mcp/commit/6a23f914e8512d8fa42d48eeba7faabaa38872c6))

## [1.5.1](https://github.com/tibuntu/renovate-mcp/compare/v1.5.0...v1.5.1) (2026-09-10)


### Bug Fixes

* **deps:** update dependency zod to v4.6.1 ([7fc0678](https://github.com/tibuntu/renovate-mcp/commit/7fc06784ac8a8da8259c6e2fc6b9debc9bc64ff1))

## [1.5.0](https://github.com/tibuntu/renovate-mcp/compare/v1.4.11...v1.5.0) (2026-09-08)

This release adds a tool that answers **why Renovate did or didn't update a dependency**, gives the assistant an **authoritative reference for every config option** of the bundled Renovate version, and fixes a bug that made **every validated `write_config` fail** against Renovate 44. `write_config` also stops destroying `package.json`; that is a behaviour change, so please read the upgrade note below.

### New features

**Ask why a dependency was or wasn't updated.** The new `explain_dependency` tool takes a `dry_run` report (inline or via `reportPath`) and a dependency name, and returns every place Renovate found it: manager, file, current value, datasource, the `skipReason` with a hint on how to fix it, proposed updates and warnings. Pass a config as well and it lists the `packageRules` that matched, using the same faithful matcher worker as `annotate_dry_run`. Renovate already recorded all of this in the report, but the report was either too large to read inline or stripped by `summaryOnly`; now it is one call, and it needs no Renovate run beyond the dry run you already have.

**A reference for every config option.** Three new resources: `renovate://options` lists all config options, split into repository options and self-hosted-only options; `renovate://option/{name}` returns one option's full definition (type, default, allowed values, deprecation notice, supported managers); `renovate://managers` lists every manager name `matchManagers` accepts. Like the preset catalogue, the data is a snapshot of the bundled Renovate version (487 options from 44.65.5) and is regenerated on every Renovate bump, so the assistant stops guessing option names and defaults.

**Workflow prompts.** `design-renovate-config`, `debug-package-rule` and `author-custom-manager` package the documented tool sequences into MCP prompts. Claude Code shows them as slash commands, for example `/mcp__renovate__design-renovate-config`. Each one starts with `check_setup` and only calls `write_config` after you have confirmed.

**Three new lint rules.** `automerge-includes-major` flags a `packageRules` entry that automerges without restricting update types, or restricts them but includes `major`. `duplicate-package-rule-matchers` flags two rules with identical selectors, where the later one silently overrides the earlier one. `host-rule-inline-secret` flags a plaintext `token` or `password` in the `hostRules` of a committed config; the finding names the field, never the value. Checks that Renovate's own validator already performs were deliberately left out.

**`write_config` can now edit `package.json` safely.** Until now, writing to `package.json` replaced the whole file with the Renovate config: `name`, `version` and `dependencies` were gone, and validation passed because the result was a valid Renovate config. The write is now scoped to the `renovate` key, every other key stays untouched, and validation runs on the Renovate slice only. `force: true` skips validation but keeps the nested write. If `package.json` does not exist, the tool refuses with `package-json-missing` instead of creating one; use `renovate.json` for that.

### Fixes & improvements

* The temp file `write_config` hands to `renovate-config-validator` had no `.json` suffix. The validator dispatches on the extension, so with Renovate 44 every validated write failed with "File could not be parsed", and older versions quietly validated nothing. The fake-validator tests never noticed; a test now pins the suffix.
* Dependency updates: `ignore` 7.0.9.

> **Upgrading:** `write_config` with `filename: "package.json"` now edits only the `renovate` key and refuses when the file is missing; `force: true` on that target no longer rewrites the whole file. `lint_config` can report three new rule IDs, so callers that filter findings by ID should add them to their lists. Everything else is additive.

## [1.4.11](https://github.com/tibuntu/renovate-mcp/compare/v1.4.10...v1.4.11) (2026-09-06)


### Bug Fixes

* **deps:** bump fast-uri override to ^4.1.4 and let Renovate bump npm overrides ([5153a79](https://github.com/tibuntu/renovate-mcp/commit/5153a79436b9650e4ae482e85e34ccee9fa0618a))
* **deps:** update dependency fast-xml-builder to ^1.3.1 ([a94ae10](https://github.com/tibuntu/renovate-mcp/commit/a94ae10764ad333b77b313ec1fdf53b823446868))

## [1.4.10](https://github.com/tibuntu/renovate-mcp/compare/v1.4.9...v1.4.10) (2026-09-06)


### Bug Fixes

* **deps:** update dependency renovate to v44.65.5 ([522b72b](https://github.com/tibuntu/renovate-mcp/commit/522b72bcf5982715817bffb6db12cfa40b510a10))

## [1.4.9](https://github.com/tibuntu/renovate-mcp/compare/v1.4.8...v1.4.9) (2026-09-01)


### Bug Fixes

* **deps:** update dependency ignore to v7.0.8 ([60e0d6f](https://github.com/tibuntu/renovate-mcp/commit/60e0d6f28dfc102fdff725c1c9e901dad9393fab))
* **deps:** update dependency zod to v4.5.4 ([72075f5](https://github.com/tibuntu/renovate-mcp/commit/72075f5ff90defb717607b72c020e2d54b288258))

## [1.4.8](https://github.com/tibuntu/renovate-mcp/compare/v1.4.7...v1.4.8) (2026-08-16)


### Bug Fixes

* **deps:** update dependency renovate to v44.30.4 ([b8af11b](https://github.com/tibuntu/renovate-mcp/commit/b8af11b9d86810ef5c1bfa318aed772ab60fe532))

## [1.4.7](https://github.com/tibuntu/renovate-mcp/compare/v1.4.6...v1.4.7) (2026-08-15)


### Bug Fixes

* **deps:** update dependency renovate to v44.30.3 ([6bd10ce](https://github.com/tibuntu/renovate-mcp/commit/6bd10ce595197621fdddb1cc2dc2f7034c0f7c2a))

## [1.4.6](https://github.com/tibuntu/renovate-mcp/compare/v1.4.5...v1.4.6) (2026-08-12)


### Bug Fixes

* **deps:** update dependency smol-toml to v1.7.2 ([87b8288](https://github.com/tibuntu/renovate-mcp/commit/87b828854d737806d122f16b41330edc170f9fc1))
* **deps:** update dependency smol-toml to v1.8.0 ([ea8c0dd](https://github.com/tibuntu/renovate-mcp/commit/ea8c0dd854ba001d98c1adcc642648f79ced4899))

## [1.4.5](https://github.com/tibuntu/renovate-mcp/compare/v1.4.4...v1.4.5) (2026-08-09)


### Bug Fixes

* **deps:** update dependency renovate to v44.14.12 ([2779571](https://github.com/tibuntu/renovate-mcp/commit/2779571d050881b85b8fdc53404df463d6b840f1))

## [1.4.4](https://github.com/tibuntu/renovate-mcp/compare/v1.4.3...v1.4.4) (2026-08-02)


### Bug Fixes

* **deps:** update dependency renovate to v43.288.0 ([4cab08e](https://github.com/tibuntu/renovate-mcp/commit/4cab08e523a95adcb50e2779a7c0f5d887624b9a))
* **deps:** update dependency renovate to v44 ([455f313](https://github.com/tibuntu/renovate-mcp/commit/455f3134480e0f0da8aea1e09b323e210aac547d))

## [1.4.3](https://github.com/tibuntu/renovate-mcp/compare/v1.4.2...v1.4.3) (2026-07-27)


### Bug Fixes

* **deps:** update dependency @modelcontextprotocol/sdk to v1.30.0 ([cca35b1](https://github.com/tibuntu/renovate-mcp/commit/cca35b173c1d62be6319e964c9da835b8911fe2f))

## [1.4.2](https://github.com/tibuntu/renovate-mcp/compare/v1.4.1...v1.4.2) (2026-07-26)


### Bug Fixes

* **deps:** update dependency renovate to v43.280.5 ([d7bb2f0](https://github.com/tibuntu/renovate-mcp/commit/d7bb2f051a9ee420f20f7c1605ead2716a519dba))
* **deps:** update dependency smol-toml to v1.7.1 ([783a50a](https://github.com/tibuntu/renovate-mcp/commit/783a50a0a73fc1bc93a068d4d8359e680dd153f6))

## [1.4.1](https://github.com/tibuntu/renovate-mcp/compare/v1.4.0...v1.4.1) (2026-07-19)


### Bug Fixes

* **deps:** update dependency renovate to v43.270.1 ([3a45764](https://github.com/tibuntu/renovate-mcp/commit/3a45764c05fc850b7b4ffca58fda9a54184d46be))

## [1.4.0](https://github.com/tibuntu/renovate-mcp/compare/v1.3.4...v1.4.0) (2026-07-16)


### Features

* **dry_run:** add baseBranches input ([b63cd29](https://github.com/tibuntu/renovate-mcp/commit/b63cd296929772b578c12374b62aaaf4efcbcf78))

## [1.3.4](https://github.com/tibuntu/renovate-mcp/compare/v1.3.3...v1.3.4) (2026-07-12)


### Bug Fixes

* **deps:** update dependency renovate to v43.259.2 ([0eab0be](https://github.com/tibuntu/renovate-mcp/commit/0eab0becb23d6888b65b5286ff15bd1b5b591bb6))

## [1.3.3](https://github.com/tibuntu/renovate-mcp/compare/v1.3.2...v1.3.3) (2026-07-10)


### Bug Fixes

* **deps:** update dependency ignore to v7.0.6 ([e5dec14](https://github.com/tibuntu/renovate-mcp/commit/e5dec14ede6cbb2ea86da01430ffb9cf2ed202ef))

## [1.3.2](https://github.com/tibuntu/renovate-mcp/compare/v1.3.1...v1.3.2) (2026-07-08)


### Bug Fixes

* **deps:** update dev dependencies to v24.13.3 ([c11a906](https://github.com/tibuntu/renovate-mcp/commit/c11a906159bc2fdda9d5114b49834ee947656d43))
* **deps:** update dev dependencies to v4.1.10 ([80c55fe](https://github.com/tibuntu/renovate-mcp/commit/80c55fed168710c4b1da7fc4dbd99c0d2ac71457))

## [1.3.1](https://github.com/tibuntu/renovate-mcp/compare/v1.3.0...v1.3.1) (2026-07-05)


### Bug Fixes

* **deps:** update dependency renovate to v43.251.3 ([ea020fc](https://github.com/tibuntu/renovate-mcp/commit/ea020fc4ed5789b42adf106b659f065e58a4aeb0))
* **deps:** update dependency renovate to v43.252.0 ([b5a792f](https://github.com/tibuntu/renovate-mcp/commit/b5a792ff3c24bdf69dd80c9bab2a859189b7bf41))

## [1.3.0](https://github.com/tibuntu/renovate-mcp/compare/v1.2.0...v1.3.0) (2026-06-28)


### Features

* **tools:** add test_package_rules and annotate_dry_run for packageRules debugging ([7b1611f](https://github.com/tibuntu/renovate-mcp/commit/7b1611fdb11a45aca4940e75995a6d7b4095396b))


### Bug Fixes

* **ci:** ensure ci jobs always execute to avoid blocking merge checks ([70684b0](https://github.com/tibuntu/renovate-mcp/commit/70684b01334c9db61aee5bccdb916bcfbee97bc7))
* **deps:** update dependency renovate to v43.245.0 ([979d79d](https://github.com/tibuntu/renovate-mcp/commit/979d79d7d2181f50a793bcdcf36a70f2ca55b469))

## [1.2.0](https://github.com/tibuntu/renovate-mcp/compare/v1.1.1...v1.2.0) (2026-06-26)


### Features

* **suggest:** add suggest_presets intent-to-preset discovery tool ([6e29768](https://github.com/tibuntu/renovate-mcp/commit/6e297686e80de6a0c586648b7c5126b1bfe5212f))


### Bug Fixes

* **deps:** update anthropics/claude-code-action action to v1.0.153 ([bf5ecef](https://github.com/tibuntu/renovate-mcp/commit/bf5ecef3c7b57b592918f711fcf5c7cafd2d23d5))
* **deps:** update dependency smol-toml to v1.7.0 ([96f9d9f](https://github.com/tibuntu/renovate-mcp/commit/96f9d9f87cc586be38eb58d190341502316e57f7))

## [1.1.1](https://github.com/tibuntu/renovate-mcp/compare/v1.1.0...v1.1.1) (2026-06-21)


### Bug Fixes

* **deps:** update dependency renovate to v43.233.4 ([d8c19e3](https://github.com/tibuntu/renovate-mcp/commit/d8c19e3a9d9e92e41074d734e93eafdc0b817b76))

## [1.1.0](https://github.com/tibuntu/renovate-mcp/compare/v1.0.4...v1.1.0) (2026-06-20)


### Features

* **check_setup:** warn about github.com datasource token gap on local dry-runs ([2e02aa4](https://github.com/tibuntu/renovate-mcp/commit/2e02aa4b89764859a2dff028586884797b89bd04))
* **resolve_config_diff:** add offline structural diff of two resolved configs ([22b6664](https://github.com/tibuntu/renovate-mcp/commit/22b6664550e21c9b22a7b2423332ece0516c5b88))


### Bug Fixes

* **deps:** update dependency renovate to v43.233.3 ([ff7f84a](https://github.com/tibuntu/renovate-mcp/commit/ff7f84a765be5fbcbb9a665c6804c150b36eb4e9))

## [1.0.4](https://github.com/tibuntu/renovate-mcp/compare/v1.0.3...v1.0.4) (2026-06-14)


### Bug Fixes

* **deps:** update dependency renovate to v43.220.0 ([5e0010f](https://github.com/tibuntu/renovate-mcp/commit/5e0010f6769681d0a7fe0fc5d0bd2fff51d5d37a))

## [1.0.3](https://github.com/tibuntu/renovate-mcp/compare/v1.0.2...v1.0.3) (2026-06-11)


### Bug Fixes

* **preview:** start match timeout clock on worker online, not construction ([85b73c5](https://github.com/tibuntu/renovate-mcp/commit/85b73c59193c01f69d970cca0163169e2c94e537))

## [1.0.2](https://github.com/tibuntu/renovate-mcp/compare/v1.0.1...v1.0.2) (2026-06-07)


### Bug Fixes

* **deps:** update dependency renovate to v43.214.3 ([25fec8c](https://github.com/tibuntu/renovate-mcp/commit/25fec8c574c22f2f9011c00e7a2a76614b10775b))

## [1.0.1](https://github.com/tibuntu/renovate-mcp/compare/v1.0.0...v1.0.1) (2026-05-31)


### Bug Fixes

* **deps:** update dependency renovate to v43.205.1 ([16851a9](https://github.com/tibuntu/renovate-mcp/commit/16851a96bd3a4dcf4af19944f0865abb364bbe02))
* **deps:** update dependency renovate to v43.205.2 ([c3504ce](https://github.com/tibuntu/renovate-mcp/commit/c3504cef136742d1e084075ab49baba8ece2c8a8))

## [1.0.0](https://github.com/tibuntu/renovate-mcp/compare/v0.13.0...v1.0.0) (2026-05-30)


### ⚠ BREAKING CHANGES

* **resolve:** resolve_config and explain_config output is now Renovate-faithful: non-mergeable arrays (assignees, labels, schedule) overwrite instead of concatenating, and mergeQuality is faithful rather than preview. explain_config no longer lists a preset that merely re-asserts an already-set value as a separate contributor.

### Features

* **resolve:** faithful worker-isolated config merge for resolve_config and explain_config ([551a57a](https://github.com/tibuntu/renovate-mcp/commit/551a57a68bdb474b21587275ec1521ac6e082905))


### Bug Fixes

* **migrate:** isolate worker stdio and reject on unexpected exit (parity with merge worker) ([9c2d189](https://github.com/tibuntu/renovate-mcp/commit/9c2d1898e4aba33d0072030705427c7409b183f6))

## [0.13.0](https://github.com/tibuntu/renovate-mcp/compare/v0.12.1...v0.13.0) (2026-05-25)


### Features

* **check_setup:** repo-aware diagnosis via optional repoPath ([946f13b](https://github.com/tibuntu/renovate-mcp/commit/946f13b19474d619f65a980930534af369dcb319))

## [0.12.1](https://github.com/tibuntu/renovate-mcp/compare/v0.12.0...v0.12.1) (2026-05-25)


### Bug Fixes

* **lint:** recognize postUpgradeTasks and 16 other packageRules action keys ([4687fc0](https://github.com/tibuntu/renovate-mcp/commit/4687fc0a16859e435e2682404fdff75cdafa30ef))

## [0.12.0](https://github.com/tibuntu/renovate-mcp/compare/v0.11.0...v0.12.0) (2026-05-25)


### Features

* **dry-run:** noise filtering, platform origin, and large-report escape hatch ([198edbd](https://github.com/tibuntu/renovate-mcp/commit/198edbdee92f72de4c02fcea5fb858ee5d444eb7))
* **dry-run:** warn when inline secrets are supplied ([796360b](https://github.com/tibuntu/renovate-mcp/commit/796360b0df0d82a472b7c3db60b3733c81d102d1))
* **install:** add curl-pipe install.sh with MCP handshake verification ([1af9c47](https://github.com/tibuntu/renovate-mcp/commit/1af9c47e743ef4f0b7f4e0d06187e7dd03e3e0e5))
* **lint:** add automerge-without-automerge-type rule ([795b6df](https://github.com/tibuntu/renovate-mcp/commit/795b6dffa084a9139507286e8f4ca084ee5ee02b))
* **lint:** add contradictory-disabled-with-package-rules rule ([7c2febf](https://github.com/tibuntu/renovate-mcp/commit/7c2febfcd75aff20e330a6bdc95b1f52ed9e4f42))
* **lint:** add deprecated-key rule ([c41acce](https://github.com/tibuntu/renovate-mcp/commit/c41acce5e239b16a5586b3d5283e006bd377d57e))
* **lint:** add empty-extends rule ([d347d6d](https://github.com/tibuntu/renovate-mcp/commit/d347d6d7bf99ad210494785e913c7c311cd1c5c5))
* **lint:** add invalid-schedule rule ([778ef47](https://github.com/tibuntu/renovate-mcp/commit/778ef474d91406733701a47374ee275dff13091f))
* **lint:** add package-rule-without-action rule ([96517c3](https://github.com/tibuntu/renovate-mcp/commit/96517c3adcc47825bdd0f275dcf3d5a726e07cf2))
* **lint:** extend LintFinding with severity and suggestion ([50a0b94](https://github.com/tibuntu/renovate-mcp/commit/50a0b9471217bd4635952bf64d9ede2c2d5395ae))
* **lint:** snapshot Renovate's renamed-property map ([8cff87c](https://github.com/tibuntu/renovate-mcp/commit/8cff87c76ad3ed9d9b5b9d922aa5fb6ccfc48c28))
* **migrate-config:** add tool that applies Renovate's built-in config migrations ([06f3cad](https://github.com/tibuntu/renovate-mcp/commit/06f3cadb39ff409e3b4eea5189934ea40bb67345))
* **preview:** scaffold jsonata customType (worker variant + parser dispatcher) ([ca46b3a](https://github.com/tibuntu/renovate-mcp/commit/ca46b3afd7beb190f16a96ae7b0a8ae7a33a21da))
* **preview:** wire jsonata customType end-to-end ([b0fd9e9](https://github.com/tibuntu/renovate-mcp/commit/b0fd9e9fadb2f3bd7a2c84e91e38adcbb5b02c6f))
* **scripts:** add snapshot-versions drift detector ([6086ce5](https://github.com/tibuntu/renovate-mcp/commit/6086ce5c46611c7075f2a84faf53dcfdc9638047))
* **write-config:** dispatch refusal reason on .json5 extension; preserve trailing commas ([9194cbe](https://github.com/tibuntu/renovate-mcp/commit/9194cbe6a73bca50de84102a51a6040c6a7199ba))
* **write-config:** introduce configWriter module with fresh-write path ([6b9e525](https://github.com/tibuntu/renovate-mcp/commit/6b9e525874814817371395782b2a7cef12d588c7))
* **write-config:** preserve comments and key order on existing-file writes ([e8cd014](https://github.com/tibuntu/renovate-mcp/commit/e8cd014026dac82b3d68dbaddc4ca6a6932d8621))

## [0.11.0](https://github.com/tibuntu/renovate-mcp/compare/v0.10.0...v0.11.0) (2026-05-10)


### Features

* bundle Renovate as a runtime dependency ([9029e5d](https://github.com/tibuntu/renovate-mcp/commit/9029e5d1aca1aa7f3107f48a0988e1a4536b62a9))

## [0.10.0](https://github.com/tibuntu/renovate-mcp/compare/v0.9.4...v0.10.0) (2026-05-05)


### Features

* warn when Renovate's RE2 native module is unusable ([343e976](https://github.com/tibuntu/renovate-mcp/commit/343e9762e961b6a5e373ef1c1f0714938d539641))


### Bug Fixes

* **ci:** use RELEASE_PLEASE_TOKEN so release PRs trigger required CI ([4e595d3](https://github.com/tibuntu/renovate-mcp/commit/4e595d3baed4b92baf4627b59509a5d76d087343))

## [0.9.4](https://github.com/tibuntu/renovate-mcp/compare/v0.9.3...v0.9.4) (2026-05-01)


### Bug Fixes

* **Renovate:** ensure dependency updates trigger releases ([8d567d1](https://github.com/tibuntu/renovate-mcp/commit/8d567d115129c0a446e3a449e4f4928f8515b5b7))

## [0.9.3](https://github.com/tibuntu/renovate-mcp/compare/v0.9.2...v0.9.3) (2026-04-27)


### Bug Fixes

* **test:** swallow EPIPE on child stdin to avoid macOS-only flake ([0f62043](https://github.com/tibuntu/renovate-mcp/commit/0f62043b5379d41a454c000cc1ab438cd44086e1))

## [0.9.2](https://github.com/tibuntu/renovate-mcp/compare/v0.9.1...v0.9.2) (2026-04-26)


### Bug Fixes

* **ci:** use workflow_dispatch to preserver OIDC token identity ([31dd723](https://github.com/tibuntu/renovate-mcp/commit/31dd723cc70942ffed1c3ae052d7aa01c64cd3c5))

## [0.9.1](https://github.com/tibuntu/renovate-mcp/compare/v0.9.0...v0.9.1) (2026-04-26)


### Bug Fixes

* **security:** add least-privilege permissions to CI workflow ([c20d470](https://github.com/tibuntu/renovate-mcp/commit/c20d470ce34fec5b267238175158fba7bad86afb))

## [0.9.0](https://github.com/tibuntu/renovate-mcp/compare/v0.8.0...v0.9.0) (2026-04-25)


### Features

* declare Windows unsupported via package.json os field ([56b4f7e](https://github.com/tibuntu/renovate-mcp/commit/56b4f7e3a7b7a3509820381a3d62042f39683a99)), closes [#121](https://github.com/tibuntu/renovate-mcp/issues/121)
* register stderr-only handlers for unhandled rejections and exceptions ([3a9ebd6](https://github.com/tibuntu/renovate-mcp/commit/3a9ebd6932540b51693b397b4d6aaf7749b6ccd8)), closes [#126](https://github.com/tibuntu/renovate-mcp/issues/126)


### Bug Fixes

* **security:** bundle low-severity findings from 2026-04-25 audit ([#136](https://github.com/tibuntu/renovate-mcp/issues/136)) ([2a3eb2f](https://github.com/tibuntu/renovate-mcp/commit/2a3eb2fc67014d5e5c3822526774ebcd35844ff3))
* **security:** cap external preset response body at 1 MB ([b94708c](https://github.com/tibuntu/renovate-mcp/commit/b94708cb5ab7be268a38a4d517a33ba054322d65)), closes [#132](https://github.com/tibuntu/renovate-mcp/issues/132)
* **security:** cap tool input sizes to prevent DoS via oversized inputs ([df7d777](https://github.com/tibuntu/renovate-mcp/commit/df7d7777a10ef34412a550b49e77b6057fbc608c)), closes [#133](https://github.com/tibuntu/renovate-mcp/issues/133)
* **security:** pre-create dry_run report file with mode 0600 ([ca97fda](https://github.com/tibuntu/renovate-mcp/commit/ca97fda5b9c076adccbee2f5348ac216752eacc0))
* **security:** refuse redirects and suppress auth on non-https preset fetches ([e85c177](https://github.com/tibuntu/renovate-mcp/commit/e85c17737f1a8c59ee6b5141975908353c7a38c7))
* **security:** refuse to follow pre-existing symlinks in write_config temp path ([245a0cc](https://github.com/tibuntu/renovate-mcp/commit/245a0ccd5d9886d55cbfb138d664d21985a5995f)), closes [#129](https://github.com/tibuntu/renovate-mcp/issues/129)
* **security:** require confirmForce literal alongside force=true in write_config ([2f33d23](https://github.com/tibuntu/renovate-mcp/commit/2f33d2305f624e5456cade0e4204e92c35099532)), closes [#135](https://github.com/tibuntu/renovate-mcp/issues/135)
* **security:** validate endpoint input to refuse non-https and private-host targets ([95baf88](https://github.com/tibuntu/renovate-mcp/commit/95baf8840ec5fd161c0a5cefdf080640e9f81bd1))

## [0.8.0](https://github.com/tibuntu/renovate-mcp/compare/v0.7.0...v0.8.0) (2026-04-25)


### Features

* **explain_config:** trace which preset set each field ([4f35031](https://github.com/tibuntu/renovate-mcp/commit/4f35031fe6a7cbeebae06a872819dd16fefc09a7)), closes [#78](https://github.com/tibuntu/renovate-mcp/issues/78)
* **preview_custom_manager:** support recursive and combination strategies ([972a7e9](https://github.com/tibuntu/renovate-mcp/commit/972a7e998b91ce1f1dfbcb4965dd09a1acad3050))


### Bug Fixes

* **prepack:** guard against missing shebang before chmod ([dac8dcf](https://github.com/tibuntu/renovate-mcp/commit/dac8dcffc4416bf6cf8cfed943ce79c6806c5555)), closes [#76](https://github.com/tibuntu/renovate-mcp/issues/76)

## [0.7.0](https://github.com/tibuntu/renovate-mcp/compare/v0.6.0...v0.7.0) (2026-04-25)


### Features

* add get_version tool exposing server version and build mode ([d39d3f3](https://github.com/tibuntu/renovate-mcp/commit/d39d3f33ecdfaca8563a6e3adc716f2d9b50617d))
* **check_setup:** note GITLAB_TOKEN/GITHUB_TOKEN auto-translation for dry_run ([c69dbc2](https://github.com/tibuntu/renovate-mcp/commit/c69dbc208cc913631aa7583f36c51633aa2eb374))
* **check_setup:** surface platform context for dry_run preview ([93bc042](https://github.com/tibuntu/renovate-mcp/commit/93bc042432b72a9c2625d9e87be22970e2df934f))
* **dry_run_diff:** add semantic diff helper for two dry_run reports ([f934a1b](https://github.com/tibuntu/renovate-mcp/commit/f934a1b235996535bcfff71103e1abfdf190c98a))
* **dry_run:** auto-translate platform tokens to RENOVATE_TOKEN ([2f9c0fe](https://github.com/tibuntu/renovate-mcp/commit/2f9c0fe67b9276c3638421d44af189680a291dc4))
* **lint_config:** catch typos in matchManagers / excludeManagers ([0bd6418](https://github.com/tibuntu/renovate-mcp/commit/0bd6418a0f810b30e403122f58e25a5afe2c9dfb))
* **resolve_config:** point local&gt; error at the platform/endpoint workaround ([bcc6975](https://github.com/tibuntu/renovate-mcp/commit/bcc6975ff120ded6abc7409bd3a923a47f994f88))


### Bug Fixes

* **dry_run:** repair self-hosted-host invocation paths ([39ea59f](https://github.com/tibuntu/renovate-mcp/commit/39ea59f85d73877e5bf0052085be4b29f6820332))

## [0.6.0](https://github.com/tibuntu/renovate-mcp/compare/v0.5.0...v0.6.0) (2026-04-24)


### Features

* **dry_run:** accept platform/endpoint/token/repository inputs ([c1a76c8](https://github.com/tibuntu/renovate-mcp/commit/c1a76c86519fcee6acd0a27adf7a14bb4b3a6c1d))
* **dry_run:** preflight local&gt; presets under --platform=local ([b2ae7e4](https://github.com/tibuntu/renovate-mcp/commit/b2ae7e4b65d0ec17cc7126d974e07a54f8789c19))
* **dry_run:** surface validation errors as tool errors ([7cbba12](https://github.com/tibuntu/renovate-mcp/commit/7cbba12972fc9c5b97c9b9a892b31b0ad2d0b9f8))


### Bug Fixes

* **dry_run:** pass hostRules via RENOVATE_CONFIG_FILE env, not --config-file ([efc0ab2](https://github.com/tibuntu/renovate-mcp/commit/efc0ab2c1ba9cbda782b581b384da1d8bb7f29f6))

## [0.5.0](https://github.com/tibuntu/renovate-mcp/compare/v0.4.0...v0.5.0) (2026-04-24)


### Features

* **dry_run:** emit MCP progress notifications during long runs ([328ee52](https://github.com/tibuntu/renovate-mcp/commit/328ee528c75bc9c4cf523a346e9fe9cf76a88397)), closes [#81](https://github.com/tibuntu/renovate-mcp/issues/81)


### Bug Fixes

* **preview_custom_manager:** cap per-file read size to prevent OOM ([1d5a844](https://github.com/tibuntu/renovate-mcp/commit/1d5a84425fd7d670f2f3337987b01f17f97481e4)), closes [#62](https://github.com/tibuntu/renovate-mcp/issues/62)
* **preview_custom_manager:** cap user regex with worker + wall-clock timeout ([2283a6a](https://github.com/tibuntu/renovate-mcp/commit/2283a6a9a5add1a523a63e90304cab867e74d5a9)), closes [#56](https://github.com/tibuntu/renovate-mcp/issues/56)
* **preview_custom_manager:** split maxFilesScanned into walked + matched caps ([c0b07ca](https://github.com/tibuntu/renovate-mcp/commit/c0b07caf353af6f3f46b779340e21e386c72c5f3)), closes [#58](https://github.com/tibuntu/renovate-mcp/issues/58)
* **resolve_config:** reject unknown preset source prefixes at parse time ([0fa864c](https://github.com/tibuntu/renovate-mcp/commit/0fa864c96556082f9efb18bf0c43f65d0b25ea36)), closes [#54](https://github.com/tibuntu/renovate-mcp/issues/54)
* **test-helpers:** reject pending requests on server crash or timeout ([eee76a9](https://github.com/tibuntu/renovate-mcp/commit/eee76a9bf8afbaa69c006441d8b593b4bc0d5b66)), closes [#55](https://github.com/tibuntu/renovate-mcp/issues/55)
* **write_config:** clean up tmp file when final rename fails ([2127780](https://github.com/tibuntu/renovate-mcp/commit/21277809ceaabed4d0e6b1bf655375084ab10890)), closes [#57](https://github.com/tibuntu/renovate-mcp/issues/57)

## [0.4.0](https://github.com/tibuntu/renovate-mcp/compare/v0.3.0...v0.4.0) (2026-04-24)


### Features

* **dry_run:** accept per-invocation hostRules for private registry auth ([1a0dd48](https://github.com/tibuntu/renovate-mcp/commit/1a0dd484e8d63eda1469b2cab695446cc3d8d3a6)), closes [#42](https://github.com/tibuntu/renovate-mcp/issues/42)
* **dry_run:** surface registry-auth failures via problems[] ([fa272f3](https://github.com/tibuntu/renovate-mcp/commit/fa272f3447a873a00f778b1d4f566f9a003115ca))
* **lint_config:** add semantic lint tool for Renovate footguns ([68e2bf9](https://github.com/tibuntu/renovate-mcp/commit/68e2bf9c1b1d4bfa9440719629ddbb4dbdbd7c0b)), closes [#28](https://github.com/tibuntu/renovate-mcp/issues/28)
* **resolve_config:** distinguish rate-limit from auth failures on preset fetches ([17325f8](https://github.com/tibuntu/renovate-mcp/commit/17325f83d91c6fba13f3d6d0498c664fe83ad036))
* **resolve_config:** enrich 401/403 preset-fetch errors with credential source and URL ([b69b875](https://github.com/tibuntu/renovate-mcp/commit/b69b87563e3ad009177676789752841b15cdbc09))
* **resolve_config:** flag responses as preview-quality ([e704e3b](https://github.com/tibuntu/renovate-mcp/commit/e704e3b9c49a1a06ab9e82336bb1ba25288577d5)), closes [#23](https://github.com/tibuntu/renovate-mcp/issues/23)
* **resolve_config:** prefer RENOVATE_TOKEN over platform tokens for external preset fetches ([be60624](https://github.com/tibuntu/renovate-mcp/commit/be60624728e9f9fa1ee8cbc5a9977995b37d1c95)), closes [#22](https://github.com/tibuntu/renovate-mcp/issues/22)
* **resolve_config:** surface preset template warnings ([5d19941](https://github.com/tibuntu/renovate-mcp/commit/5d19941a391ec9d655c8a2b5f3e24c7787af407f)), closes [#24](https://github.com/tibuntu/renovate-mcp/issues/24)
* **setup:** reword startup banner for partial CLI availability ([1b1c9a3](https://github.com/tibuntu/renovate-mcp/commit/1b1c9a31f113af19a2a0e34c3a08ae823e4a3564)), closes [#25](https://github.com/tibuntu/renovate-mcp/issues/25)

## [0.3.0](https://github.com/tibuntu/renovate-mcp/compare/v0.2.0...v0.3.0) (2026-04-23)


### Features

* **presets:** add renovate://presets/{namespace} sub-resources ([3e5d59f](https://github.com/tibuntu/renovate-mcp/commit/3e5d59ff16b370aa2d6beed5a11f9031be1318ec)), closes [#26](https://github.com/tibuntu/renovate-mcp/issues/26)
* **preview_custom_manager:** honor .gitignore when walking the repo ([00eed89](https://github.com/tibuntu/renovate-mcp/commit/00eed8962175ee0e81f77cc7f0161d35b4d7b261)), closes [#21](https://github.com/tibuntu/renovate-mcp/issues/21)
* **resolve_config:** accept endpoint/platform for self-hosted GitLab/GHE ([08861eb](https://github.com/tibuntu/renovate-mcp/commit/08861ebebf2b3c4897771dba79b2232bbaac3233)), closes [#30](https://github.com/tibuntu/renovate-mcp/issues/30)


### Bug Fixes

* **resolve_config:** unify unresolved reason for unsupported external presets across externalPresets flag ([b6696fc](https://github.com/tibuntu/renovate-mcp/commit/b6696fcbf57bd6380df3c7625f9e135230a74506)), closes [#29](https://github.com/tibuntu/renovate-mcp/issues/29)
* **write_config:** realpath repoPath before escape check ([e788e23](https://github.com/tibuntu/renovate-mcp/commit/e788e230ae8778b918133890b8dee79e7a851f5c))

## [0.2.0](https://github.com/tibuntu/renovate-mcp/compare/v0.1.0...v0.2.0) (2026-04-23)


### Features

* initial release ([4612741](https://github.com/tibuntu/renovate-mcp/commit/4612741fd895b1db8c64ea6de1ace1c69c675b77))
