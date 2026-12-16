# Roadmap

`renovate-mcp`'s original v1 roadmap (the early tracked GitHub issues: `resolve_config`, tests/CI, setup diagnostics, a custom-manager authoring helper, the full preset catalogue, npm publishing) is complete — every one of those tools ships today. Every item below that has been triaged links to its [GitHub issue](https://github.com/tibuntu/renovate-mcp/issues); the one other open issue is Renovate's own auto-generated Dependency Dashboard notice on this repo, which isn't a `renovate-mcp` feature request.

This page is the durable public summary of what's next. The maintainer keeps a more detailed working roadmap locally that isn't part of this repository; treat silence on an idea as "not yet triaged", not "rejected" — pick an item below, or open a new [GitHub issue](https://github.com/tibuntu/renovate-mcp/issues), if you're looking for something to work on. See [`CONTRIBUTING.md`](../CONTRIBUTING.md) before starting.

## Carry-over candidates

Smaller items surfaced during recent work that haven't been scheduled yet:

- **Multi-version drift matrix.** The weekly drift workflow already re-runs the full test suite against `renovate@latest` every Saturday; testing against more than one Renovate version per run remains unpursued.

## Service mode follow-ups

Deferred from the 3.0.0 service-mode release:

- **Open a PR/MR from `write_config`.** A separate, optional write-scoped token would register `write_config` in service mode; read-only deployments would still hold nothing that can push. See [#547](https://github.com/tibuntu/renovate-mcp/issues/547).
- **Large dry-run reports.** Reports are inline only, so one beyond a client's response limit cannot be returned. Options are server-side report handles with expiry, or pagination. See [#548](https://github.com/tibuntu/renovate-mcp/issues/548).
- **Remote-platform dry runs.** `dry_run` runs `platform=local` on the fetched copy, so branch verdicts such as `pending` or `needs-approval` are unavailable. This needs the allowlist applied to Renovate's own repository argument. See [#549](https://github.com/tibuntu/renovate-mcp/issues/549).
- **Per-user authorization.** Everyone who can reach the service sees what the shared token sees. Per-user login against the platform would be needed once the token must see more than its callers. See [#550](https://github.com/tibuntu/renovate-mcp/issues/550).
- **Hosted chat connectors (OAuth, CORS).** Version 3 targets clients that can send an `Authorization` header. Hosted connectors need an OAuth flow and CORS handling. See [#551](https://github.com/tibuntu/renovate-mcp/issues/551).

## Parked (deliberately not planned)

- **Per-rule lint suppression** for `lint_config` findings.
- **npm-hosted presets in `resolve_config`.** They would need a registry fetch plus tarball extraction, and `dry_run` already resolves them through the Renovate CLI. Every git-hosted source is covered: `github>` / `gitlab>` / `gitea>` / `forgejo>` directly, Bitbucket Cloud through `local>` + `platform: "bitbucket"` — see [#419](https://github.com/tibuntu/renovate-mcp/issues/419).
- **Full Handlebars templating** (helpers, conditionals) in `preview_custom_manager` — it implements `{{groupName}}` substitution only, by design; see [`docs/tools.md`](tools.md#preview_custom_manager).
- **A `preset-order-shadowing` lint rule.** Flagging a later `extends` entry that silently overrides an earlier one's fields is a real footgun, but detecting it needs preset expansion inside the linter, which would break `lint_config`'s pure/offline design. `explain_config` already exposes this provenance today.
