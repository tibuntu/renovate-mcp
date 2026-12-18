# 0010. Service mode and its trust model

**Date:** 2026-12-15

**Status:** Accepted. Amended by [ADR-0012](0012-service-mode-pull-requests.md): with a separate write token, `write_config` is registered in service mode and opens pull requests. [ADR-0013](0013-no-remote-dry-runs-in-service-mode.md) settles the deferred remote-platform dry runs: they stay out of service mode. [ADR-0014](0014-service-mode-large-dry-run-reports.md) settles large dry-run reports: narrowed, never stored. Amended by [ADR-0014](0014-service-mode-oauth-for-hosted-connectors.md): with `RENOVATE_MCP_OAUTH_PROVIDER` set, the service runs an OAuth flow and answers CORS for hosted connectors.

## Context

The server has been a stdio process that each user installs and starts with their own Node, their own Renovate install and their own tokens. A platform team asked for a second way to run it: deploy it once, let people connect an assistant and name a repository, with no local setup and no tokens of their own. The service holds shared credentials for lookups and callers must not be able to read them.

That changes who is trusted. In stdio the caller is the machine's owner, so inputs such as `repoPath`, `configPath`, `token`, `platform` and `endpoint` are the user's own business. On a shared service the same inputs let a caller read a server file, steer a shared token to a host of their choosing, or point the fetcher at an internal address ([ADR-0008](0008-host-scoped-credentials.md) item 4 and its endpoint validator, which is string-level and cannot tell `https://thing.namespace.svc` from a public host).

## Decision

**We will build service mode into the existing binary, with mode-aware tool inputs.**

- `renovate-mcp serve` starts the HTTP service; no argument stays stdio. An argument, not a variable, so a stray variable cannot flip the posture. Server construction moves into `buildServer(mode, setup)` in `src/server.ts`, and each `register<Name>` receives the mode.
- Service mode registers the same tools with a different input contract: `repo` (+ optional `ref`) in place of `repoPath`, and no input that names a server path, carries a credential or chooses a host. `write_config` is not registered. A guard test enforces the rule, not a list.
- Repositories are fetched on demand, per call, through `src/lib/repoFetch.ts` only: allowlist check first, then a shallow `git clone --depth 1 --single-branch --no-tags` with symlinks off, hooks off, no system or global git config, `https` only, redirects not followed and the token in the environment. A failed fetch returns one message that does not say whether the repository exists. The copy is removed afterwards.
- Fail closed: no start without a bearer token or an explicit `RENOVATE_MCP_ALLOW_UNAUTHENTICATED=true`; an empty allowlist allows nothing.
- `dry_run` is local-only (`--platform=local` on the fetched copy), whatever `RENOVATE_PLATFORM` says.
- The service is read-only and uses one shared token.
- **Clients.** Header-capable clients only (Claude Code, IDE clients, agents). No OAuth and no CORS work in v3; a hosted chat connector works only where the operator makes the service reachable without a header.
- **Allowlist reach.** `RENOVATE_MCP_ALLOWED_REPOS` governs only what can be named as `repo`. It is not applied to preset fetches, nor to what Renovate reaches through a repository's own config. The scope of the shared token is the boundary, and the documentation says so.

## Consequences

- Two input contracts to document and keep in step ([Tools — Service mode](../tools.md#service-mode)). Every tool registration goes through a shared helper that takes the mode.
- With no input that routes, [ADR-0008](0008-host-scoped-credentials.md)'s routing rule is trivially met in service mode: no call input reaches routing at all.
- The token's scope is the real boundary. An operator who gives the service a write-capable or over-broad token has handed it to every caller. The allowlist is a second line only.
- `dry_run` runs under `--platform=local`, where Renovate caps any dry run at `lookup`: no branch processing, artifact updates or `postUpgradeTasks`, so no package-manager tooling runs on fetched content. Extraction and lookups remain, and the lookups reach registries named by the repository's config with the shared tokens bound to those hosts. That is a further reason for a read-only, minimally scoped token, and for restricting egress.
- Large dry-run reports can exceed a client's response cap; there are no server files to write them to. Remote-platform dry runs, PR creation and per-user identity are deferred and tracked as follow-ups.
- The tool surface does not grow. No new tool is added.

## Alternatives

### Runtime refusals: same inputs, tools refuse the dangerous ones

Smaller diff. But the assistant keeps trying inputs that always fail, and the boundary depends on every tool remembering to refuse. Rejected: a forbidden input should not exist in the schema.

### HTTP gateway in front of the unchanged stdio server

Leaves tools untouched. But the gateway must know and rewrite every schema anyway, a Renovate install runs per session, and closing path inputs from outside is brittle. Rejected.
