# 0012. Pull requests from service mode, behind a separate write token

**Date:** 2026-12-16

**Status:** Accepted. Amends [ADR-0010](0010-service-mode-and-its-trust-model.md): "the service is read-only" and "`write_config` is not registered" now hold only for a deployment without `RENOVATE_MCP_WRITE_TOKEN`.

## Context

Service mode could not act on a finding. A config agreed in chat had to be copied into the repository by hand, because [ADR-0010](0010-service-mode-and-its-trust-model.md) registers no `write_config` there. The reason was the credential model: the service holds one shared token that every read path uses (the clone, preset fetches, the host rules handed to the Renovate child, which runs on configs the repository controls). A token on those paths must not be able to push, so a deployment that only reads must hold nothing that can ([#547](https://github.com/tibuntu/renovate-mcp/issues/547)).

Opening a branch and a pull or merge request needs write scope. The question is where that scope lives and how little the service does with it.

## Considered Options

### Option 1: Let the read token write

One variable, no new configuration.

**Cons:** every read path then carries a credential that can push. A hostile repository config or preset can make Renovate send it to a registry it names. Rejected: this is the case ADR-0010 exists to prevent.

### Option 2: Commit and open the request through the platform API only

No git push; the file is created through each platform's contents or commits API.

**Cons:** five platforms with different file APIs (GitHub needs a ref and a blob SHA, GitLab a commit action, Bitbucket a multipart form), each a new request shape to keep correct. The validated bytes would also be produced twice: once on disk for the validator, once in an API payload.

### Option 3: Push from the fetched clone, then the pull-request API (chosen)

The service already has a hardened clone. The existing validate-then-rename write runs on it unchanged, git commits and pushes the one file, and the platform's pull-request API opens the pull or merge request.

Within this option, a second question: what happens on the second call for the same repository.

- **A new branch and a new request per call.** The push is create-only, so no existing ref is ever written. But a config that takes three rounds leaves three open requests, two of them stale, for someone to close by hand. Rejected.
- **One branch per base branch, updated in place (chosen).** The server derives the branch name from the base branch. A later call replaces the service's own commit there and updates the open request. This writes to an existing ref, so it needs a rule for when that is allowed (below).

## Decision

**We will use Option 3, behind a second, optional token.**

- **`RENOVATE_MCP_WRITE_TOKEN`.** When it is set, service mode registers `write_config`. When it is unset, nothing changes: the tool is absent and the deployment holds no write-capable credential. The service refuses to start when the write token's value is also set in any other environment variable (a read token, the bearer token, or anything else a child process would inherit), or when a host-token entry names the variable.
- **The write token is used for the push and the pull-request API, and nothing else:** the `git push` of the service's branch, and the API calls that look for an open request from that branch, open one, or update its title and description. All go to the home platform from the server env (`RENOVATE_PLATFORM`, `RENOVATE_ENDPOINT`). No call input and no repository content reaches that routing. It never fetches, clones or resolves a preset; repository content is still read with the read token, the look at the service's existing branch included. `src/lib/repoPublish.ts` is its only reader. After startup the variable is removed from the process environment, and `run()` strips it from every child.
- **One shape of change.** One commit, touching one file, on top of the fetched base branch (`ref`, or the default branch), on the service's own branch for that base: `renovate-mcp/config-<base>`. The server derives the name; a base name with characters outside `[A-Za-z0-9._-]` is rewritten and gets a short hash, so two bases never share a branch. Then one pull or merge request from that branch against the base.
- **One request per base branch, updated in place.** Before pushing, the service looks at its branch on the host and asks the platform for an open request from it. An open request is reused: the branch is replaced with the new commit and the request's title and description are updated. Without one (never opened, merged, or closed) a request is opened. The result says which (`pullRequest.action`: `opened` or `updated`).
- **The branch is replaced only while it is the service's own.** Its tip must be a single-parent commit whose committer email is the service's `RENOVATE_MCP_GIT_AUTHOR`, and the push carries a lease on exactly the commit that was inspected (`--force-with-lease=<ref>:<sha>`, empty for a branch that does not exist yet). A branch someone else committed to, or an open request that was pointed at another base, ends the call with `branch-modified` and nothing pushed. No other ref is ever named in a push.
- **Only Renovate config files.** `filename` is an enum of the locations Renovate reads (`CONFIG_FILE_NAMES`), not a free path. A target that is a symlink in the repository is refused.
- **No `force`.** The service-mode schema has no `force` and no `confirmForce`. A config that does not pass `renovate-config-validator` never leaves the service.
- **What is committed is what was validated.** `git add` applies the repository's `.gitattributes`. The staged file is compared with the validated one and only line endings may differ; otherwise nothing is committed.
- **Failure handling.** A config identical to the base branch opens nothing (`no-changes`). A branch that already holds exactly the new commit's content is not pushed again. When the lookup for an open request fails, nothing is pushed. When the platform refuses to open the request after the push, a branch this call created is deleted again, only if it still points at the pushed commit; a branch that existed before stays. When only the update of title and description fails, the call succeeds with a warning: the request already shows the new config. git output is logged, never returned.
- **Commits are authored as** `RENOVATE_MCP_GIT_AUTHOR` (`Name <email>`), default `renovate-mcp <renovate-mcp@noreply.invalid>`.

## Consequences

**Easier:**
- A session can end in a reviewable pull request instead of a block of JSON to paste.
- Read-only deployments are untouched: same tools, same schemas, same credentials.

**Harder:**
- A write-enabled deployment has a second trust statement: **whoever can reach the service can open a pull request on every allowlisted repository the write token can push to.** There is still no per-user identity ([#550](https://github.com/tibuntu/renovate-mcp/issues/550)). The request is the control: nothing is merged, and a person reviews it. The content is caller-supplied (config, title, description), so a repository that auto-merges requests from the token's identity must not be within its reach.
- A prompt injection in fetched content can ask the assistant to call `write_config`. The server instructions and prompts require the user's explicit confirmation first, and the outcome is again a request for review: the only branch that changes is the service's own.
- Two input contracts for one tool. `write_config` has one registration per mode in `src/tools/writeConfig.ts`; both share the write core.

**Tradeoffs accepted:**
- The service force-pushes, to one ref it names itself. The committer check is not a security boundary (anyone who can push there can set any committer email); it keeps the service from discarding a reviewer's commit by accident. Whoever can reach the service can replace the proposal in an open request the service made, which is the same reach as opening one.
- An open request whose content is replaced shows the latest call's config. Review comments on the earlier content stay on the request, outdated.
- Changing `RENOVATE_MCP_GIT_AUTHOR` makes the service treat its earlier branches as someone else's: they answer `branch-modified` until they are merged or deleted.
- Gitea and Forgejo have no head-branch filter that works on every version, so the lookup pages through the open requests (up to 1,000). Beyond that an existing request is not found, and the platform refuses the duplicate.
- Commits are unsigned and carry a configured identity, not the caller's.
- Pushes are not rate-limited beyond what the fetch already is. Access control in front of the service bounds who can open requests.
- A push from a shallow clone. The forges accept it because the parent commit is the tip that was just fetched.

**Follow-ups (completed with this decision):**
- `src/lib/repoPublish.ts`; `WriteAccess` and `apiBaseUrl` in `src/lib/serviceConfig.ts`; the service registration in `src/tools/writeConfig.ts`.
- Server instructions, the five prompts and `check_setup` (`pullRequests`) say whether the service can open requests.
- Guard tests cover a write-enabled service; `test/unit/repoPublish.test.ts` runs the push, the replacement and the refusals against real git.
- `CLAUDE.md`, `docs/tools.md`, `docs/security.md`, `docs/deployment.md`, `docs/operations.md`, `docs/architecture.md`, `docs/development.md`, `docs/roadmap.md` updated.
