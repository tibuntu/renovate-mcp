import { createHash } from "node:crypto";
import { promises as fs } from "node:fs";
import path from "node:path";
import { bitbucketBasicAuth, discardBody, isRedirectResponse, readBody } from "./externalPresetFetcher.js";
import type { HostedPlatform } from "./gitRemote.js";
import { createScrubber } from "./hostRulesConfig.js";
import { logError, logPullRequest } from "./log.js";
import { CommandAbortedError, CommandTimeoutError, formatMissingBinaryError, gitBin, run, type RunResult } from "./renovateCli.js";
import { cloneToken, gitEnv, PROBE_TIMEOUT_MS } from "./repoFetch.js";
import type { ServiceRuntime } from "./serverMode.js";
import { isRecord } from "./util.js";

/**
 * Service mode's only way out of a repository (ADR-0012): one commit with one
 * file on the service's own branch for that base branch, and one pull or merge
 * request from it, opened once and updated afterwards. The branch is named by
 * the server and replaced only while its tip is still the service's own
 * commit. This file is the only reader of the write token, which goes to the
 * push and to the pull-request API calls and nowhere else: as an env-only
 * header for git and a request header for the API, never an argument, never in
 * a URL, never in `.git/config`. Repository content is still fetched with the
 * read token.
 */

export const LOCAL_GIT_TIMEOUT_MS = 30_000;
export const PUSH_TIMEOUT_MS = 60_000;
export const PULL_REQUEST_TIMEOUT_MS = 30_000;
export const BRANCH_PREFIX = "renovate-mcp/config-";

const RESPONSE_MAX_BYTES = 4 * 1_048_576;
const MESSAGE_MAX_CHARS = 500;

/**
 * The service's branch for pull requests against `base`: one per base branch,
 * so a second call finds the first one's branch and request. A base whose name
 * needs rewriting (`release/1.x`) gets a short hash, so two bases never share
 * a branch.
 */
export function branchFor(base: string): string {
  const slug = base.replace(/[^A-Za-z0-9._-]+/g, "-");
  if (slug === base) return `${BRANCH_PREFIX}${slug}`;
  return `${BRANCH_PREFIX}${slug}-${createHash("sha256").update(base).digest("hex").slice(0, 6)}`;
}

type GitOptions = { token?: string; env?: NodeJS.ProcessEnv; timeoutMs?: number; signal?: AbortSignal };

/** git in the clone, under the same hardened environment as the fetch. Local calls pass no token. */
function git(service: ServiceRuntime, dir: string, args: string[], opts: GitOptions = {}): Promise<RunResult> {
  const { config } = service;
  return run(gitBin(), args, {
    cwd: dir,
    env: { ...gitEnv(config.cloneBaseUrl, config.platform, opts.token), ...opts.env },
    timeoutMs: opts.timeoutMs ?? LOCAL_GIT_TIMEOUT_MS,
    signal: opts.signal,
  });
}

/** The branch the clone has checked out, or null when HEAD is detached: the `ref` was a tag, which cannot be a base branch. */
export async function checkedOutBranch(service: ServiceRuntime, dir: string, signal?: AbortSignal): Promise<string | null> {
  const r = await git(service, dir, ["symbolic-ref", "--quiet", "--short", "HEAD"], { signal });
  const branch = r.stdout.trim();
  return r.exitCode === 0 && branch ? branch : null;
}

/**
 * True when the index holds `file` as a symlink. The clone checks links out as
 * plain files (`core.symlinks=false`) and `git add` keeps the link mode, so a
 * write to one would commit a link whose target is the config text.
 */
export async function isSymlinkEntry(service: ServiceRuntime, dir: string, file: string, signal?: AbortSignal): Promise<boolean> {
  const r = await git(service, dir, ["ls-files", "--stage", "--", file], { signal });
  return r.stdout.split("\n").some((line) => line.startsWith("120000 "));
}

/** The header of a raw commit object. A shallow clone still names the parents there. */
function parseCommit(raw: string): { tree?: string; parents: string[]; committer?: string } {
  const header = raw.split("\n\n", 1)[0] ?? "";
  return {
    tree: /^tree ([0-9a-f]+)$/m.exec(header)?.[1],
    parents: [...header.matchAll(/^parent ([0-9a-f]+)$/gm)].map((m) => m[1]!),
    committer: /^committer .*<([^<>]*)> \d+ [+-]\d{4}$/m.exec(header)?.[1],
  };
}

export interface PublishInput {
  repo: string; // validated by the fetch
  dir: string; // the fetched clone
  file: string; // repo-relative path of the one file to commit
  base: string; // from `checkedOutBranch`
  title: string; // commit subject and pull request title, one line
  body: string;
}

export type PublishResult =
  | { ok: true; changed: false }
  | {
      ok: true;
      changed: true;
      branch: string;
      commit: string;
      /** `updated`: an open request from the branch already existed and now shows this config. */
      pullRequest: { number: number; url?: string; action: "opened" | "updated" };
      /** The request shows the new config, but something after the push failed (its title and description). */
      warnings?: string[];
    }
  | {
      ok: false;
      reason: "commit-failed" | "branch-modified" | "push-failed" | "pull-request-failed";
      error: string;
      /** Set when this call may have left the branch on the host without a request; `branchRemoved` says whether the clean-up deleted it again. */
      branch?: string;
      branchRemoved?: boolean;
    };

export async function publishChange(
  service: ServiceRuntime,
  input: PublishInput,
  options: { signal?: AbortSignal; fetchImpl?: typeof fetch } = {},
): Promise<PublishResult> {
  const { config } = service;
  const { repo, dir, file, base } = input;
  const write = config.write;
  // Unreachable through the tool: it is not registered without a write token.
  if (!write) return { ok: false, reason: "push-failed", error: "This service has no write token." };
  const readToken = cloneToken(config);
  const scrub = createScrubber(readToken ? [write.token, readToken] : [write.token]);
  const { signal } = options;
  const what = requestName(config.platform);
  const commitFailed = (step: string, r: RunResult): PublishResult => {
    logError(`git ${step} in ${repo} failed (exit ${r.exitCode})`, scrub(r.stderr));
    return { ok: false, reason: "commit-failed", error: `Could not commit \`${file}\` in the fetched copy of \`${repo}\`.` };
  };

  const branch = branchFor(base);
  const ref = `refs/heads/${branch}`;
  const remoteUrl = `${config.cloneBaseUrl}/${repo}.git`;
  const target: ApiTarget = {
    platform: config.platform,
    apiBaseUrl: config.apiBaseUrl,
    token: write.token,
    webHost: new URL(config.cloneBaseUrl).hostname,
  };
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;

  /** Set once this call pushed a branch that did not exist before: only such a branch is ever deleted again. */
  let created: string | undefined;
  let pushing = false;
  /** Best effort, never cancelled by the caller: delete the branch only while it still points at our commit. */
  const removeBranch = async (): Promise<boolean> => {
    if (!created) return false;
    try {
      const r = await git(service, dir, ["push", "--quiet", `--force-with-lease=${ref}:${created}`, "--", remoteUrl, `:${ref}`], {
        token: write.token,
        timeoutMs: PUSH_TIMEOUT_MS,
      });
      if (r.exitCode !== 0) logError(`removing ${branch} from ${repo} failed (exit ${r.exitCode})`, scrub(r.stderr));
      return r.exitCode === 0;
    } catch (err) {
      logError(`removing ${branch} from ${repo} failed`, err);
      return false;
    }
  };

  try {
    // --force: a repository may ignore its own config file name; the file is still the one asked for.
    let r = await git(service, dir, ["add", "--force", "--", file], { signal });
    if (r.exitCode !== 0) return commitFailed("add", r);
    // `git add` runs the repository's own .gitattributes (working-tree-encoding, ident): what is staged
    // must still be the validated text. Line endings may differ (eol=crlf), nothing else.
    r = await git(service, dir, ["cat-file", "blob", `:${file}`], { signal });
    const lf = (text: string) => text.replace(/\r\n/g, "\n");
    if (r.exitCode !== 0 || lf(r.stdout) !== lf(await fs.readFile(path.join(dir, file), "utf8"))) {
      logError(`staged ${file} in ${repo} is not the validated file (exit ${r.exitCode})`, scrub(r.stderr));
      return {
        ok: false,
        reason: "commit-failed",
        error: `\`${repo}\` rewrites \`${file}\` on commit (its .gitattributes set an encoding or a filter), so the committed file would not be the validated one. Nothing was pushed.`,
      };
    }
    r = await git(service, dir, ["diff", "--cached", "--quiet"], { signal });
    if (r.exitCode === 0) return { ok: true, changed: false };
    if (r.exitCode !== 1) return commitFailed("diff", r);
    const { name, email } = write.author;
    r = await git(service, dir, ["commit", "--quiet", "--no-verify", `--message=${input.title}`], {
      signal,
      env: { GIT_AUTHOR_NAME: name, GIT_AUTHOR_EMAIL: email, GIT_COMMITTER_NAME: name, GIT_COMMITTER_EMAIL: email },
    });
    if (r.exitCode !== 0) return commitFailed("commit", r);
    r = await git(service, dir, ["rev-parse", "--verify", "HEAD"], { signal });
    const commit = r.stdout.trim();
    if (r.exitCode !== 0 || !/^[0-9a-f]{40,64}$/.test(commit)) return commitFailed("rev-parse", r);
    r = await git(service, dir, ["cat-file", "commit", commit], { signal });
    const ours = parseCommit(r.stdout);
    if (r.exitCode !== 0 || !ours.tree || ours.parents.length !== 1) return commitFailed("cat-file", r);

    // Does the service's branch for this base exist already? A read, so the read token.
    const notChecked = (step: string, res: RunResult): PublishResult => {
      logError(`git ${step} of ${branch} in ${repo} failed (exit ${res.exitCode})`, scrub(res.stderr));
      return { ok: false, reason: "push-failed", error: `Could not check \`${repo}\` for an existing \`${branch}\` branch. Nothing was pushed.` };
    };
    r = await git(service, dir, ["ls-remote", "--exit-code", "--", remoteUrl, ref], { token: readToken, timeoutMs: PROBE_TIMEOUT_MS, signal });
    let existing: { sha: string; same: boolean } | undefined;
    if (r.exitCode === 0) {
      r = await git(service, dir, ["fetch", "--quiet", "--depth=1", "--no-tags", "--", remoteUrl, ref], {
        token: readToken,
        timeoutMs: PUSH_TIMEOUT_MS,
        signal,
      });
      if (r.exitCode !== 0) return notChecked("fetch", r);
      r = await git(service, dir, ["rev-parse", "--verify", "FETCH_HEAD"], { signal });
      const sha = r.stdout.trim();
      if (r.exitCode !== 0 || !/^[0-9a-f]{40,64}$/.test(sha)) return notChecked("rev-parse", r);
      r = await git(service, dir, ["cat-file", "commit", sha], { signal });
      if (r.exitCode !== 0) return notChecked("cat-file", r);
      const theirs = parseCommit(r.stdout);
      // The branch is replaced, so it must still be exactly what this service left there: one commit of
      // its own. A fix-up, a suggestion applied in review or a merge from the base branch is someone's work.
      if (theirs.committer !== email || theirs.parents.length !== 1) {
        return {
          ok: false,
          reason: "branch-modified",
          error: `The branch \`${branch}\` in \`${repo}\` has a commit this service did not make, so it is not replaced. Merge or close its ${what} and delete the branch, then call again.`,
        };
      }
      existing = { sha, same: theirs.tree === ours.tree && theirs.parents[0] === ours.parents[0] };
    } else if (r.exitCode !== 2) {
      return notChecked("ls-remote", r);
    }

    // Before anything is pushed: is there an open request from the branch, and can the write token see requests at all?
    const found = await findPullRequest(target, { repo, head: branch }, fetchImpl);
    if (!found.ok) {
      const error = scrub(found.error);
      logError(`looking for a pull request from ${branch} in ${repo} failed`, error);
      return { ok: false, reason: "pull-request-failed", error: `${error} Nothing was pushed.` };
    }
    const open = found.value;
    if (open && open.base !== undefined && open.base !== base) {
      return {
        ok: false,
        reason: "branch-modified",
        error: `The open ${what} from \`${branch}\` in \`${repo}\` targets \`${open.base}\`, not \`${base}\`, so it is not updated. Close it or point it back at \`${base}\`, then call again.`,
      };
    }

    if (!existing?.same) {
      pushing = true;
      // The lease is the whole write permission: an absent branch may be created, and an existing one may be
      // replaced only while it is still the commit inspected above. No other ref is named.
      r = await git(service, dir, ["push", "--quiet", `--force-with-lease=${ref}:${existing?.sha ?? ""}`, "--", remoteUrl, `HEAD:${ref}`], {
        token: write.token,
        timeoutMs: PUSH_TIMEOUT_MS,
        signal,
      });
      if (r.exitCode !== 0) {
        pushing = false;
        // git's stderr can name hosts and paths: log it, never return it.
        logError(`git push of ${branch} to ${repo} failed (exit ${r.exitCode})`, scrub(r.stderr));
        return {
          ok: false,
          reason: "push-failed",
          error: `Could not push \`${branch}\` to \`${repo}\`: this service's write token cannot push there, the host refused the push, or the branch changed in the meantime.`,
        };
      }
      if (!existing) created = commit;
    }
    const pushed = existing?.same ? existing.sha : commit;

    // From here the branch holds the config. The requests are not tied to the caller's connection: finish or clean up.
    if (open) {
      const updated = await updatePullRequest(target, { repo, number: open.number, title: input.title, body: input.body }, fetchImpl);
      logPullRequest("updated", repo, branch, pushed, open.url);
      const pullRequest = { number: open.number, ...(open.url ? { url: open.url } : {}), action: "updated" as const };
      if (updated.ok) return { ok: true, changed: true, branch, commit: pushed, pullRequest };
      const warning = scrub(updated.error);
      logError(`updating pull request ${open.number} in ${repo} failed`, warning);
      return {
        ok: true,
        changed: true,
        branch,
        commit: pushed,
        pullRequest,
        warnings: [`The ${what} shows the new config, but its title and description were not updated: ${warning}`],
      };
    }
    const opened = await createPullRequest(target, { repo, head: branch, base, title: input.title, body: input.body }, fetchImpl);
    if (!opened.ok) {
      const error = scrub(opened.error);
      logError(`opening a pull request for ${branch} in ${repo} failed`, error);
      // A branch that was there before stays; one this call created goes again.
      return { ok: false, reason: "pull-request-failed", error, branch, branchRemoved: await removeBranch() };
    }
    logPullRequest("opened", repo, branch, pushed, opened.value.url);
    return { ok: true, changed: true, branch, commit: pushed, pullRequest: { ...opened.value, action: "opened" } };
  } catch (err) {
    const failure = (error: string): PublishResult =>
      pushing ? { ok: false, reason: "push-failed", error, branch, branchRemoved: false } : { ok: false, reason: "commit-failed", error };
    // A push killed mid-flight may have landed. `created` is unset then, so nothing is deleted on a
    // guess: the branch, if it is there, is this service's own and the next call replaces it.
    if (pushing && err instanceof CommandTimeoutError) return failure(`Pushing to \`${repo}\` timed out after ${PUSH_TIMEOUT_MS / 1000} s.`);
    if (pushing && err instanceof CommandAbortedError) return failure(`Pushing to \`${repo}\` was cancelled.`);
    if (err instanceof CommandTimeoutError) return failure(`git timed out in the fetched copy of \`${repo}\`. Nothing was pushed.`);
    if (err instanceof CommandAbortedError) return failure(`Writing to \`${repo}\` was cancelled. Nothing was pushed.`);
    return failure(formatMissingBinaryError("git", err as Error));
  }
}

// --- The platform API: find the open request from a branch, open one, update one. ---

export interface ApiTarget {
  platform: HostedPlatform;
  apiBaseUrl: string;
  token: string;
  /** The only host a returned link may point at (the clone host); a link elsewhere is dropped. */
  webHost?: string;
}

/** A request as the platform reports it. `url` only when it is a clean link on `webHost`. */
export interface FoundRequest {
  number: number;
  url?: string;
  base?: string;
}

type ApiResult<T> = { ok: true; value: T } | { ok: false; error: string };
type Json = Record<string, unknown>;
type Call = { method: "POST" | "PATCH" | "PUT"; url: string; payload: Json };

const requestName = (platform: HostedPlatform) => (platform === "gitlab" ? "merge request" : "pull request");
const encodeSegments = (p: string) => p.split("/").map(encodeURIComponent).join("/");
const at = (value: unknown, ...keys: string[]): unknown => keys.reduce<unknown>((v, k) => (isRecord(v) ? v[k] : undefined), value);
const sameName = (a: unknown, b: string) => typeof a === "string" && a.toLowerCase() === b.toLowerCase();

const LIST_PAGE_SIZE = 50;
const LIST_MAX_PAGES = 20;

/** Everything that differs per platform: auth header, the three request shapes, and where an answer carries its fields. */
function platformApi(target: ApiTarget, repo: string) {
  const { platform, apiBaseUrl: api, token } = target;
  const bearer = { Authorization: `Bearer ${token}` };
  switch (platform) {
    case "github":
    case "gitea":
    case "forgejo": {
      const pulls = `${api}/repos/${encodeSegments(repo)}/pulls`;
      const github = platform === "github";
      return {
        headers: github ? { ...bearer, Accept: "application/vnd.github+json" } : bearer,
        // GitHub filters by head (`owner:branch`). Gitea and Forgejo have no such filter on every version: page through the open ones.
        paged: !github,
        list: (head: string, page: number) =>
          github
            ? `${pulls}?state=open&per_page=${LIST_PAGE_SIZE}&head=${encodeURIComponent(`${repo.split("/")[0]}:${head}`)}`
            : `${pulls}?state=open&limit=${LIST_PAGE_SIZE}&page=${page}`,
        items: (body: unknown) => (Array.isArray(body) ? body : []),
        read: (b: Json) => ({
          number: b.number,
          url: b.html_url,
          head: at(b, "head", "ref"),
          base: at(b, "base", "ref"),
          // A request from a fork can carry the same branch name; one whose source repository is gone is not ours either.
          own: sameName(at(b, "head", "repo", "full_name"), repo),
        }),
        create: (pr: NewRequest): Call => ({ method: "POST", url: pulls, payload: { title: pr.title, head: pr.head, base: pr.base, body: pr.body } }),
        update: (pr: RequestUpdate): Call => ({ method: "PATCH", url: `${pulls}/${pr.number}`, payload: { title: pr.title, body: pr.body } }),
      };
    }
    case "gitlab": {
      const mrs = `${api}/projects/${encodeURIComponent(repo)}/merge_requests`;
      return {
        // Bearer, not PRIVATE-TOKEN: it also takes the OAuth tokens that `oauth2:<token>` pushes with.
        headers: bearer,
        paged: false,
        list: (head: string) => `${mrs}?state=opened&per_page=${LIST_PAGE_SIZE}&source_branch=${encodeURIComponent(head)}`,
        items: (body: unknown) => (Array.isArray(body) ? body : []),
        read: (b: Json) => ({
          number: b.iid,
          url: b.web_url,
          head: b.source_branch,
          base: b.target_branch,
          own: typeof b.source_project_id === "number" && b.source_project_id === b.target_project_id,
        }),
        create: (pr: NewRequest): Call => ({
          method: "POST",
          url: mrs,
          payload: { title: pr.title, source_branch: pr.head, target_branch: pr.base, description: pr.body, remove_source_branch: true },
        }),
        update: (pr: RequestUpdate): Call => ({ method: "PUT", url: `${mrs}/${pr.number}`, payload: { title: pr.title, description: pr.body } }),
      };
    }
    case "bitbucket": {
      const prs = `${api}/2.0/repositories/${encodeSegments(repo)}/pullrequests`;
      return {
        headers: { Authorization: bitbucketBasicAuth(token) },
        paged: false,
        // The branch name is server-made from [A-Za-z0-9._/-], so it needs no escaping inside the quotes.
        list: (head: string) => `${prs}?state=OPEN&pagelen=${LIST_PAGE_SIZE}&q=${encodeURIComponent(`source.branch.name="${head}"`)}`,
        items: (body: unknown) => (isRecord(body) && Array.isArray(body.values) ? body.values : []),
        read: (b: Json) => ({
          number: b.id,
          url: at(b, "links", "html", "href"),
          head: at(b, "source", "branch", "name"),
          base: at(b, "destination", "branch", "name"),
          own: sameName(at(b, "source", "repository", "full_name"), repo),
        }),
        create: (pr: NewRequest): Call => ({
          method: "POST",
          url: prs,
          payload: {
            title: pr.title,
            description: pr.body,
            source: { branch: { name: pr.head } },
            destination: { branch: { name: pr.base } },
            close_source_branch: true,
          },
        }),
        update: (pr: RequestUpdate): Call => ({ method: "PUT", url: `${prs}/${pr.number}`, payload: { title: pr.title, description: pr.body } }),
      };
    }
  }
}

/** What a platform's error body says, flattened to one capped line. */
function errorMessage(text: string): string {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return "";
  }
  if (!isRecord(parsed)) return "";
  const parts: string[] = [];
  const add = (v: unknown) => {
    if (typeof v === "string") parts.push(v);
    else if (Array.isArray(v)) v.forEach(add);
    else if (isRecord(v)) add("message" in v ? v.message : JSON.stringify(v));
  };
  add(parsed.message);
  add(parsed.error);
  add(parsed.errors);
  const line = [...new Set(parts)].join("; ").replace(/\s+/g, " ").trim();
  return line.length > MESSAGE_MAX_CHARS ? `${line.slice(0, MESSAGE_MAX_CHARS)}… [truncated]` : line;
}

/** One API request with the write token: https only, no redirect followed, capped answer. `doing` completes "when … the pull request". */
async function send(
  target: ApiTarget,
  repo: string,
  doing: string,
  request: { method: string; url: string; headers: Record<string, string>; payload?: Json },
  fetchImpl: typeof fetch,
): Promise<ApiResult<unknown>> {
  const what = requestName(target.platform);
  // The write token never travels in cleartext, and never follows a redirect to another host.
  if (!/^https:\/\//i.test(request.url)) return { ok: false, error: `The platform API endpoint is not https; the ${what} was not requested.` };
  try {
    const res = await fetchImpl(request.url, {
      method: request.method,
      headers: {
        "User-Agent": "renovate-mcp",
        Accept: "application/json",
        ...(request.payload ? { "Content-Type": "application/json" } : {}),
        ...request.headers,
      },
      ...(request.payload ? { body: JSON.stringify(request.payload) } : {}),
      signal: AbortSignal.timeout(PULL_REQUEST_TIMEOUT_MS),
      redirect: "manual",
    });
    if (isRedirectResponse(res)) {
      await discardBody(res);
      return { ok: false, error: `The ${target.platform} API answered with a redirect when ${doing} the ${what}; it is not followed.` };
    }
    const { text, overflow } = await readBody(res, RESPONSE_MAX_BYTES);
    if (!res.ok) {
      const message = errorMessage(text);
      const scope =
        res.status === 401 || res.status === 403 || res.status === 404
          ? ` If this is a permission error: the write token must be allowed to read and open ${what}s on \`${repo}\`.`
          : "";
      return { ok: false, error: `HTTP ${res.status} from the ${target.platform} API when ${doing} the ${what}${message ? `: ${message}` : "."}${scope}` };
    }
    try {
      if (overflow) throw new Error("too large");
      return { ok: true, value: JSON.parse(text) };
    } catch {
      // A 2xx that is not the platform's JSON (a proxy's page) did nothing we can rely on.
      return { ok: false, error: `The ${target.platform} API answered HTTP ${res.status} with something other than its JSON when ${doing} the ${what}.` };
    }
  } catch (e) {
    const err = e as Error;
    if (err.name === "AbortError" || err.name === "TimeoutError") {
      return { ok: false, error: `The ${target.platform} API did not answer within ${PULL_REQUEST_TIMEOUT_MS / 1000} s when ${doing} the ${what}.` };
    }
    return { ok: false, error: `Network error when ${doing} the ${what}: ${err.message}` };
  }
}

/** The fields of a platform answer, as far as they can be trusted: a positive number, and a link only when it is printable ASCII on the clone host. */
function toRequest(target: ApiTarget, raw: { number: unknown; url: unknown; base?: unknown }): FoundRequest | undefined {
  const { number, url, base } = raw;
  if (typeof number !== "number" || !Number.isSafeInteger(number) || number <= 0) return undefined;
  const request: FoundRequest = { number };
  if (typeof url === "string" && /^https:\/\/[\x21-\x7e]+$/.test(url) && URL.parse(url)?.hostname === target.webHost) request.url = url;
  if (typeof base === "string") request.base = base;
  return request;
}

interface NewRequest {
  repo: string;
  head: string;
  base: string;
  title: string;
  body: string;
}
interface RequestUpdate {
  repo: string;
  number: number;
  title: string;
  body: string;
}

/** The open request whose source is `head` in `repo` itself, or null. A request from a fork with the same branch name does not count. */
export async function findPullRequest(
  target: ApiTarget,
  query: { repo: string; head: string },
  fetchImpl: typeof fetch = globalThis.fetch,
): Promise<ApiResult<FoundRequest | null>> {
  const api = platformApi(target, query.repo);
  for (let page = 1; page <= LIST_MAX_PAGES; page++) {
    const res = await send(target, query.repo, "looking for", { method: "GET", url: api.list(query.head, page), headers: api.headers }, fetchImpl);
    if (!res.ok) return res;
    const items = api.items(res.value);
    for (const item of items) {
      if (!isRecord(item)) continue;
      const fields = api.read(item);
      if (fields.head !== query.head || !fields.own) continue;
      const request = toRequest(target, fields);
      if (request) return { ok: true, value: request };
    }
    if (!api.paged || items.length < LIST_PAGE_SIZE) break;
  }
  return { ok: true, value: null };
}

export async function createPullRequest(
  target: ApiTarget,
  pr: NewRequest,
  fetchImpl: typeof fetch = globalThis.fetch,
): Promise<ApiResult<{ number: number; url?: string }>> {
  const api = platformApi(target, pr.repo);
  const res = await send(target, pr.repo, "opening", { ...api.create(pr), headers: api.headers }, fetchImpl);
  if (!res.ok) return res;
  const request = isRecord(res.value) ? toRequest(target, api.read(res.value)) : undefined;
  // A 2xx that names no request did not open one.
  if (!request) {
    return { ok: false, error: `The ${target.platform} API answered without a ${requestName(target.platform)} number; none was opened.` };
  }
  return { ok: true, value: { number: request.number, ...(request.url ? { url: request.url } : {}) } };
}

/** Title and description only: the content changed with the push. */
export async function updatePullRequest(
  target: ApiTarget,
  pr: RequestUpdate,
  fetchImpl: typeof fetch = globalThis.fetch,
): Promise<ApiResult<null>> {
  const api = platformApi(target, pr.repo);
  const res = await send(target, pr.repo, "updating", { ...api.update(pr), headers: api.headers }, fetchImpl);
  return res.ok ? { ok: true, value: null } : res;
}
