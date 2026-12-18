# 0014. Large dry-run reports in service mode: narrow, don't store

**Date:** 2026-12-18

**Status:** Accepted. Settles a follow-up of [ADR-0010](0010-service-mode-and-its-trust-model.md) ("large dry-run reports can exceed a client's response cap"), in the setting [ADR-0013](0013-no-remote-dry-runs-in-service-mode.md) fixed.

## Context

Service-mode `dry_run` returns its report inline, because the service has no files a caller could name ([ADR-0010](0010-service-mode-and-its-trust-model.md)). A large repository produces a report bigger than an MCP client's response limit (≈75 KB on Claude Desktop), and then the user gets nothing: the client drops or truncates the result, and a truncated JSON report cannot be passed on to `dry_run_diff`, `annotate_dry_run` or `explain_dependency` ([#548](https://github.com/tibuntu/renovate-mcp/issues/548)). Stdio has `reportOutputPath` for this; service mode removed it.

The issue sketched two delivery paths: server-side report handles with expiry, or pagination. Three facts shape the choice:

- **The service is stateless by design.** `docs/deployment.md` promises "no sessions, no caching of repositories, no stored reports", the transport runs without a session id, and the chart scales with `replicaCount` and no sticky routing. A handle issued by one replica cannot be read on another.
- **Service reports have no branches** ([ADR-0013](0013-no-remote-dry-runs-in-service-mode.md)). The run is always `--platform=local`, which Renovate stops at lookup, so the report is `repositories.*.packageFiles` (every extracted dependency with its lookup result) plus `problems`. Its size grows with the number of dependencies, and in a large repository most of them have no update.
- **The report also travels back in.** The follow-up tools take the report inline, so a report the client could not receive, it also could not send. And the reports with branch verdicts come from elsewhere (the bot's own run, a stdio remote dry run, per ADR-0013): no service-side delivery path reaches those.

## Considered Options

### Option 1: Report handles

`dry_run` stores the report, returns a short handle plus a summary, and a read tool (or a `handle` input on the report tools) fetches it until it expires.

**Cons:** state in a stateless service: in-memory storage breaks with more than one replica unless routing becomes sticky, and shared storage is new infrastructure to deploy, secure and size. Every caller shares one bearer token, so a handle is a capability any caller who learns it can use. It grows the tool surface or every report tool's input. It does nothing for reports made elsewhere, which ADR-0013 makes the only source of branch verdicts. Rejected.

### Option 2: Pagination

`dry_run` returns the report in pages with a cursor.

**Cons:** without storage, each page reruns Renovate (up to 15 minutes, with lookups that can change between pages, so pages need not fit together); with storage it inherits Option 1's problems. The client still has to reassemble the pages and send the whole report back to the follow-up tools, which hits the same size limit on the way in. Rejected.

### Option 3: Narrow the report (chosen)

Return less, not the same thing in pieces. The caller picks what it needs, and the service enforces a size budget by narrowing instead of failing.

**Cons:** no guarantee that the whole report reaches the client; a repository with very many updates needs more than one run to see them all. `explain_dependency` sees only the dependencies the report kept.

## Decision

**Service-mode `dry_run` stays stateless and stores no report. It returns a narrowed report when the full one does not fit.**

- **Two `dry_run` inputs, in both modes.** `reportScope` is `all` (default) or `updates`: `updates` keeps the dependencies with an update or a lookup warning and drops package files left empty. `packageFiles` keeps the named package files (exact paths, or directory prefixes ending in `/`). Renovate still runs on the whole repository, and `ok` is judged on the whole report. Both only filter data the run produced; neither reaches Renovate.
- **A byte budget in service mode.** `RENOVATE_MCP_MAX_REPORT_BYTES` (default 64,000, between 4,096 and the 10 MB inline-report input cap) bounds the result text. Over it, a `reportScope: "all"` report is first cut to `updates`; if it is still over, `report` becomes an index `{ omitted: true, …, packageFiles: [{ manager, packageFile, deps, updates }] }` of up to 100 files, most updates first, from which the caller picks `packageFiles` for the next run. Either step adds a warning; neither changes `ok` or `isError`, because the run itself succeeded.
- **An index is not a report.** `dry_run_diff`, `annotate_dry_run` and `explain_dependency` refuse it with an `isError` instead of reading it as a report with no updates.
- **Reports made elsewhere stay inline or go to stdio.** A real run's report that is too large to pass inline is read through stdio's `reportPath` / `logPath`. The service gains no upload path.
- **Revisit** if the service ever gains per-user state for another reason (per-user authorization, [#550](https://github.com/tibuntu/renovate-mcp/issues/550)), or if MCP clients converge on a way to fetch large tool results (resource links read on demand) that works without server-side storage across replicas.

## Consequences

**Easier:**
- The trust model and the deployment model are unchanged: nothing stored, nothing to expire, replicas still need no sticky routing, and no new capability travels between callers.
- No new tool. The new inputs are data filters with no path, credential or host, so the service-mode input rule holds.
- Stdio users get the same narrowing without having to write a file.

**Harder:**
- A user of a large repository may need a second, narrowed run, which repeats the clone and the lookups.
- An operator whose clients accept larger results raises `RENOVATE_MCP_MAX_REPORT_BYTES` by hand; the service cannot see a client's limit.

**Tradeoffs accepted:**
- The budget measures the result text, not tokens. It is a proxy for client limits that are themselves expressed in different units.
- `warnings`, `problems` and `reportErrors` are never cut. A run with an enormous `problems` list can still exceed the budget; that is a broken run, and the list is what the user needs.

**Follow-ups (completed with this decision):**
- `docs/tools.md`, `docs/operations.md`, `docs/deployment.md`, `docs/security.md`, the chart and `docs/roadmap.md` updated; ADR-0010's status line points here.
