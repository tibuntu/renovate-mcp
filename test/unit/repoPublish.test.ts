import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { execFile } from "node:child_process";
import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { fetchRepo, type FetchResult } from "../../src/lib/repoFetch.js";
import { BRANCH_PREFIX, branchFor, checkedOutBranch, createPullRequest, findPullRequest, isSymlinkEntry, publishChange, updatePullRequest } from "../../src/lib/repoPublish.js";
import type { ServiceRuntime } from "../../src/lib/serverMode.js";
import { makeFixtureHost, testRuntime } from "../helpers/gitFixture.js";

const exec = promisify(execFile);
const WRITE_TOKEN = "WRITE-SECRET-TOKEN";
const AUTHOR = { name: "Config Bot", email: "config-bot@example.invalid" };

type Call = { url: string; init: RequestInit };
/** A fetch that records each call and answers with `status` and `body`. */
function recordingFetch(status: number, body: unknown, calls: Call[] = []) {
  const impl = (async (url: string, init: RequestInit) => {
    calls.push({ url, init });
    return new Response(typeof body === "string" ? body : JSON.stringify(body), {
      status,
      headers: { "content-type": "application/json" },
    });
  }) as unknown as typeof fetch;
  return { impl, calls };
}

const BRANCH = `${BRANCH_PREFIX}main`;
/** The request `forge` lists as open, as GitHub reports one from the service's branch. */
const OPEN_PR = { number: 7, html_url: "https://github.com/acme/app/pull/7", head: { ref: BRANCH, repo: { full_name: "acme/app" } }, base: { ref: "main" } };

/** A recording fetch that answers like one forge: the list of open requests, the create call and the update call. */
function forge(answers: { open?: unknown[]; list?: [number, unknown]; create?: [number, unknown]; update?: [number, unknown] }, calls: Call[] = []) {
  const impl = (async (url: string, init: RequestInit) => {
    calls.push({ url, init });
    const [status, body] =
      init.method === "GET"
        ? (answers.list ?? [200, answers.open ?? []])
        : init.method === "POST"
          ? (answers.create ?? [201, { number: 1 }])
          : (answers.update ?? [200, {}]);
    return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  }) as unknown as typeof fetch;
  return { impl, calls };
}

describe("publishChange", () => {
  const originalEnv = { ...process.env };
  let host: Awaited<ReturnType<typeof makeFixtureHost>>;
  let rt: ServiceRuntime;
  let testTmp: string;
  let appMain: string;
  const fetched: Array<Extract<FetchResult, { ok: true }>> = [];

  const bare = (repo: string, ...args: string[]) =>
    exec("git", ["--git-dir", path.join(host.root, `${repo}.git`), ...args]).then((r) => r.stdout.trim());
  const branches = async (repo: string) =>
    (await bare(repo, "for-each-ref", "--format=%(refname:short)", "refs/heads")).split("\n").filter(Boolean).sort();
  const clone = async (repo: string, ref?: string) => {
    const r = await fetchRepo(rt, { repo, ref });
    if (!r.ok) throw new Error(r.error);
    fetched.push(r);
    return r.dir;
  };
  const input = (repo: string, dir: string, file = "renovate.json") => ({
    repo,
    dir,
    file,
    base: "main",
    title: "Configure Renovate",
    body: "What it does.",
  });
  /** Fetch `repo`, write `content` as renovate.json and publish it; throws unless a request came out of it. */
  const publish = async (repo: string, content: string, fetchImpl: typeof fetch, over: { title?: string; body?: string } = {}) => {
    const dir = await clone(repo);
    await writeFile(path.join(dir, "renovate.json"), content);
    const r = await publishChange(rt, { ...input(repo, dir), ...over }, { fetchImpl });
    if (!r.ok || !r.changed) throw new Error(JSON.stringify(r));
    return r;
  };
  /** An empty commit by `email` on top of `branch` in the bare repository; returns its id. */
  const commitOn = async (repo: string, branch: string, email: string) => {
    const env = { ...process.env, GIT_AUTHOR_NAME: "X", GIT_AUTHOR_EMAIL: email, GIT_COMMITTER_NAME: "X", GIT_COMMITTER_EMAIL: email };
    const gitDir = path.join(host.root, `${repo}.git`);
    const tree = await bare(repo, "rev-parse", `${branch}^{tree}`);
    const { stdout } = await exec("git", ["--git-dir", gitDir, "commit-tree", tree, "-p", branch, "-m", "theirs"], { env });
    await bare(repo, "update-ref", `refs/heads/${branch}`, stdout.trim());
    return stdout.trim();
  };

  beforeAll(async () => {
    host = await makeFixtureHost({
      "acme/app": { "renovate.json": "{}\n", ".gitignore": "ignored.json\n" },
      "acme/linky": { "renovate.json": { symlink: "other.json" }, "other.json": "{}" },
      "acme/locked": { "renovate.json": "{}\n" },
      "acme/encoded": { "README.md": "# encoded\n", ".gitattributes": "*.json working-tree-encoding=UTF-16LE\n" },
      "acme/crlf": { "renovate.json": "{}\n", ".gitattributes": "*.json text eol=crlf\n" },
    });
    await bare("acme/app", "tag", "v1", "main");
    appMain = await bare("acme/app", "rev-parse", "main");
    const hook = path.join(host.root, "acme/locked.git/hooks/pre-receive");
    await writeFile(hook, "#!/bin/sh\necho 'remote: denied by policy at /srv/secret' >&2\nexit 1\n");
    await chmod(hook, 0o755);
  });
  afterAll(async () => {
    await host.remove();
  });
  beforeEach(async () => {
    testTmp = await mkdtemp(path.join(tmpdir(), "renovate-mcp-publish-test-"));
    // Mutate, never replace, process.env: os.tmpdir() reads the real environment.
    process.env.TMPDIR = testTmp;
    delete process.env.RENOVATE_MCP_GIT_BIN;
    rt = testRuntime(host.baseUrl, ["acme/*"], { write: { token: WRITE_TOKEN, author: AUTHOR } });
  });
  afterEach(async () => {
    for (const f of fetched.splice(0)) await f.remove();
    for (const k of Object.keys(process.env)) if (!(k in originalEnv)) delete process.env[k];
    Object.assign(process.env, originalEnv);
    await rm(testTmp, { recursive: true, force: true });
    // Each test starts from the original main only.
    for (const repo of ["acme/app", "acme/crlf"]) {
      for (const b of await branches(repo)) if (b !== "main") await bare(repo, "branch", "-D", b);
    }
    await bare("acme/app", "update-ref", "refs/heads/main", appMain);
  });

  it("pushes one commit on the service's branch and opens the pull request with the write token", async () => {
    const dir = await clone("acme/app");
    await writeFile(path.join(dir, "renovate.json"), '{"extends":["config:recommended"]}\n');
    await writeFile(path.join(dir, "stray.txt"), "not part of the change");
    const { impl, calls } = forge({ create: [201, { html_url: "https://github.com/acme/app/pull/7", number: 7 }] });

    const r = await publishChange(rt, input("acme/app", dir), { fetchImpl: impl });

    if (!r.ok || !r.changed) throw new Error(JSON.stringify(r));
    expect(r.branch).toBe(BRANCH);
    // The fixture host is file://, so the forge's link is not on the clone host and is not passed on.
    expect(r.pullRequest).toEqual({ number: 7, action: "opened" });
    expect(r.warnings).toBeUndefined();
    expect(await branches("acme/app")).toEqual(["main", BRANCH]);
    expect(await bare("acme/app", "rev-parse", BRANCH)).toBe(r.commit);
    expect(await bare("acme/app", "rev-parse", `${BRANCH}^`)).toBe(await bare("acme/app", "rev-parse", "main"));
    expect(await bare("acme/app", "log", "-1", "--format=%an <%ae>|%cn <%ce>|%s", BRANCH)).toBe(
      "Config Bot <config-bot@example.invalid>|Config Bot <config-bot@example.invalid>|Configure Renovate",
    );
    expect(await bare("acme/app", "diff", "--name-only", "main", BRANCH)).toBe("renovate.json");
    expect(await bare("acme/app", "show", `${BRANCH}:renovate.json`)).toBe('{"extends":["config:recommended"]}');

    // Looked for an open request first, then opened one: both with the write token, neither following a redirect.
    expect(calls.map((c) => [c.init.method, c.url])).toEqual([
      ["GET", `https://api.github.com/repos/acme/app/pulls?state=open&per_page=50&head=${encodeURIComponent(`acme:${BRANCH}`)}`],
      ["POST", "https://api.github.com/repos/acme/app/pulls"],
    ]);
    for (const c of calls) {
      expect(c.init.redirect).toBe("manual");
      expect((c.init.headers as Record<string, string>).Authorization).toBe(`Bearer ${WRITE_TOKEN}`);
    }
    expect(calls[0]!.init.body).toBeUndefined();
    expect(JSON.parse(calls[1]!.init.body as string)).toEqual({ title: "Configure Renovate", head: BRANCH, base: "main", body: "What it does." });
  });

  it("replaces its own commit and updates the open pull request instead of opening a second one", async () => {
    const first = await publish("acme/app", '{"extends":["config:recommended"]}\n', forge({ create: [201, { number: 7 }] }).impl);
    // The base branch moves on in the meantime.
    const moved = await commitOn("acme/app", "main", "someone@example.com");

    const { impl, calls } = forge({ open: [OPEN_PR] });
    const second = await publish("acme/app", '{"enabled":false}\n', impl, { title: "Pause Renovate", body: "New reason." });

    expect(second.pullRequest).toEqual({ number: 7, action: "updated" });
    expect(second.commit).not.toBe(first.commit);
    expect(await branches("acme/app")).toEqual(["main", BRANCH]);
    expect(await bare("acme/app", "rev-parse", BRANCH)).toBe(second.commit);
    // Still one commit, now on top of the current base.
    expect(await bare("acme/app", "rev-parse", `${BRANCH}^`)).toBe(moved);
    expect(await bare("acme/app", "show", `${BRANCH}:renovate.json`)).toBe('{"enabled":false}');
    expect(calls.map((c) => [c.init.method, c.url])).toEqual([
      ["GET", expect.stringContaining("/repos/acme/app/pulls?state=open")],
      ["PATCH", "https://api.github.com/repos/acme/app/pulls/7"],
    ]);
    expect(JSON.parse(calls[1]!.init.body as string)).toEqual({ title: "Pause Renovate", body: "New reason." });
  });

  it("pushes nothing when the branch already holds this config, and still brings the request up to date", async () => {
    const first = await publish("acme/app", '{"enabled":false}\n', forge({ create: [201, { number: 7 }] }).impl);
    const { impl, calls } = forge({ open: [OPEN_PR] });
    const again = await publish("acme/app", '{"enabled":false}\n', impl);
    expect(again.commit).toBe(first.commit);
    expect(again.pullRequest).toEqual({ number: 7, action: "updated" });
    expect(await bare("acme/app", "rev-parse", BRANCH)).toBe(first.commit);
    expect(calls.map((c) => c.init.method)).toEqual(["GET", "PATCH"]);
  });

  it("opens a new request from its branch when the earlier one was closed, and keeps the branch if that fails", async () => {
    await publish("acme/app", '{"enabled":false}\n', forge({ create: [201, { number: 7 }] }).impl);
    const reopened = await publish("acme/app", '{"enabled":true}\n', forge({ create: [201, { number: 8 }] }).impl);
    expect(reopened.pullRequest).toEqual({ number: 8, action: "opened" });

    const dir = await clone("acme/app");
    await writeFile(path.join(dir, "renovate.json"), '{"a":1}\n');
    const r = await publishChange(rt, input("acme/app", dir), { fetchImpl: forge({ create: [422, { message: "no" }] }).impl });
    // The branch was there before this call: it is not deleted on a failure.
    expect(r).toMatchObject({ ok: false, reason: "pull-request-failed", branch: BRANCH, branchRemoved: false });
    expect(await branches("acme/app")).toEqual(["main", BRANCH]);
    expect(await bare("acme/app", "show", `${BRANCH}:renovate.json`)).toBe('{"a":1}');
  });

  it("does not replace a branch someone else committed to", async () => {
    await publish("acme/app", '{"enabled":false}\n', forge({ create: [201, { number: 7 }] }).impl);
    const theirs = await commitOn("acme/app", BRANCH, "reviewer@example.com");
    const dir = await clone("acme/app");
    await writeFile(path.join(dir, "renovate.json"), '{"enabled":true}\n');
    const { impl, calls } = forge({ open: [OPEN_PR] });
    const r = await publishChange(rt, input("acme/app", dir), { fetchImpl: impl });
    expect(r).toMatchObject({ ok: false, reason: "branch-modified", error: expect.stringContaining("has a commit this service did not make") });
    expect(r).not.toHaveProperty("branch");
    expect(await bare("acme/app", "rev-parse", BRANCH)).toBe(theirs);
    expect(calls).toEqual([]);
  });

  it("does not update a request that was pointed at another base branch", async () => {
    const first = await publish("acme/app", '{"enabled":false}\n', forge({ create: [201, { number: 7 }] }).impl);
    const dir = await clone("acme/app");
    await writeFile(path.join(dir, "renovate.json"), '{"enabled":true}\n');
    const { impl, calls } = forge({ open: [{ ...OPEN_PR, base: { ref: "develop" } }] });
    const r = await publishChange(rt, input("acme/app", dir), { fetchImpl: impl });
    expect(r).toMatchObject({ ok: false, reason: "branch-modified", error: expect.stringContaining("targets `develop`, not `main`") });
    expect(await bare("acme/app", "rev-parse", BRANCH)).toBe(first.commit);
    expect(calls.map((c) => c.init.method)).toEqual(["GET"]);
  });

  it("ignores a fork's request from a branch of the same name", async () => {
    const fork = { ...OPEN_PR, number: 3, head: { ref: BRANCH, repo: { full_name: "mallory/app" } } };
    const r = await publish("acme/app", '{"enabled":false}\n', forge({ open: [fork], create: [201, { number: 9 }] }).impl);
    expect(r.pullRequest).toEqual({ number: 9, action: "opened" });
  });

  it("pushes nothing when it cannot look for an open request", async () => {
    const dir = await clone("acme/app");
    await writeFile(path.join(dir, "renovate.json"), '{"enabled":false}\n');
    const { impl, calls } = forge({ list: [403, { message: `Forbidden for ${WRITE_TOKEN}` }] });
    const r = await publishChange(rt, input("acme/app", dir), { fetchImpl: impl });
    if (r.ok) throw new Error("expected a failure");
    expect(r.reason).toBe("pull-request-failed");
    expect(r.error).toContain("HTTP 403 from the github API when looking for the pull request: Forbidden for");
    expect(r.error).toContain("Nothing was pushed.");
    expect(r.error).not.toContain(WRITE_TOKEN);
    expect(r).not.toHaveProperty("branch");
    expect(await branches("acme/app")).toEqual(["main"]);
    expect(calls).toHaveLength(1);
  });

  it("reports the new config as published when only the title and description could not be updated", async () => {
    await publish("acme/app", '{"enabled":false}\n', forge({ create: [201, { number: 7 }] }).impl);
    const r = await publish("acme/app", '{"enabled":true}\n', forge({ open: [OPEN_PR], update: [500, { message: "boom" }] }).impl);
    expect(r.pullRequest).toEqual({ number: 7, action: "updated" });
    expect(r.warnings).toEqual([
      "The pull request shows the new config, but its title and description were not updated: HTTP 500 from the github API when updating the pull request: boom",
    ]);
    expect(await bare("acme/app", "show", `${BRANCH}:renovate.json`)).toBe('{"enabled":true}');
  });

  it("commits a file the repository ignores", async () => {
    const dir = await clone("acme/app");
    await writeFile(path.join(dir, "ignored.json"), "{}\n");
    const r = await publishChange(rt, input("acme/app", dir, "ignored.json"), { fetchImpl: forge({ create: [201, { number: 3 }] }).impl });
    if (!r.ok || !r.changed) throw new Error(JSON.stringify(r));
    expect(await bare("acme/app", "diff", "--name-only", "main", r.branch)).toBe("ignored.json");
  });

  it("refuses to commit when the repository's attributes would re-encode the validated file", async () => {
    const dir = await clone("acme/encoded");
    await writeFile(path.join(dir, "renovate.json"), '{"a":1}\n'); // even length: git re-reads it as UTF-16LE without complaint
    const { impl, calls } = forge({});
    const r = await publishChange(rt, input("acme/encoded", dir), { fetchImpl: impl });
    expect(r).toMatchObject({ ok: false, reason: "commit-failed", error: expect.stringContaining("would not be the validated one") });
    expect(await branches("acme/encoded")).toEqual(["main"]);
    expect(calls).toEqual([]);
  });

  it("lets the repository normalise line endings", async () => {
    const dir = await clone("acme/crlf");
    expect(await readFile(path.join(dir, "renovate.json"), "utf8")).toBe("{}\r\n");
    await writeFile(path.join(dir, "renovate.json"), '{"a":1}\r\n');
    const r = await publishChange(rt, input("acme/crlf", dir), { fetchImpl: forge({}).impl });
    if (!r.ok || !r.changed) throw new Error(JSON.stringify(r));
    expect(await bare("acme/crlf", "cat-file", "blob", `${r.branch}:renovate.json`)).toBe('{"a":1}');
  });

  it("reports no change, pushes nothing and calls no API when the file is as fetched", async () => {
    const dir = await clone("acme/app");
    await writeFile(path.join(dir, "renovate.json"), "{}\n");
    const { impl, calls } = forge({});
    expect(await publishChange(rt, input("acme/app", dir), { fetchImpl: impl })).toEqual({ ok: true, changed: false });
    expect(await branches("acme/app")).toEqual(["main"]);
    expect(calls).toEqual([]);
  });

  it("removes a branch it just created when the pull request is refused, and scrubs the token from the message", async () => {
    const dir = await clone("acme/app");
    await writeFile(path.join(dir, "renovate.json"), '{"enabled":false}\n');
    const { impl } = forge({ create: [422, { message: "Validation Failed", errors: [{ message: `bad credentials ${WRITE_TOKEN}` }] }] });
    const r = await publishChange(rt, input("acme/app", dir), { fetchImpl: impl });
    expect(r).toMatchObject({ ok: false, reason: "pull-request-failed", branchRemoved: true });
    if (r.ok) throw new Error("expected a failure");
    expect(r.error).toContain("HTTP 422 from the github API when opening the pull request: Validation Failed; bad credentials");
    expect(r.error).not.toContain(WRITE_TOKEN);
    expect(await branches("acme/app")).toEqual(["main"]);
  });

  it("reports a refused push with one message, no git output and nothing opened", async () => {
    const dir = await clone("acme/locked");
    await writeFile(path.join(dir, "renovate.json"), '{"enabled":false}\n');
    const { impl, calls } = forge({});
    const r = await publishChange(rt, input("acme/locked", dir), { fetchImpl: impl });
    expect(r).toEqual({
      ok: false,
      reason: "push-failed",
      error: `Could not push \`${BRANCH}\` to \`acme/locked\`: this service's write token cannot push there, the host refused the push, or the branch changed in the meantime.`,
    });
    expect(await branches("acme/locked")).toEqual(["main"]);
    expect(calls.map((c) => c.init.method)).toEqual(["GET"]);
  });

  it("names one branch per base branch", () => {
    expect(branchFor("main")).toBe(`${BRANCH_PREFIX}main`);
    expect(branchFor("v1.x")).toBe(`${BRANCH_PREFIX}v1.x`);
    expect(branchFor("release/1.x")).toMatch(/^renovate-mcp\/config-release-1\.x-[0-9a-f]{6}$/);
    // A rewritten name never collides with a base that is spelled that way.
    expect(branchFor("release/1.x")).not.toBe(branchFor("release-1.x"));
    expect(branchFor("a/b")).not.toBe(branchFor("a-b"));
    expect(branchFor("a//b")).not.toBe(branchFor("a/b"));
  });

  it("names the checked-out branch, and none for a tag", async () => {
    expect(await checkedOutBranch(rt, await clone("acme/app"))).toBe("main");
    expect(await checkedOutBranch(rt, await clone("acme/app", "v1"))).toBeNull();
  });

  it("sees a symlink the clone checked out as a plain file", async () => {
    const dir = await clone("acme/linky");
    expect(await isSymlinkEntry(rt, dir, "renovate.json")).toBe(true);
    expect(await isSymlinkEntry(rt, dir, "other.json")).toBe(false);
    expect(await isSymlinkEntry(rt, dir, "absent.json")).toBe(false);
  });
});

describe("createPullRequest", () => {
  const pr = { repo: "group/sub/app", head: "renovate-mcp/config-1", base: "main", title: "T", body: "B" };
  const call = async (platform: Parameters<typeof createPullRequest>[0]["platform"], apiBaseUrl: string, answer: unknown, token = "tok") => {
    const { impl, calls } = recordingFetch(201, answer);
    const result = await createPullRequest({ platform, apiBaseUrl, token, webHost: new URL(apiBaseUrl).hostname.replace(/^api\./, "") }, pr, impl);
    return { result, url: calls[0]?.url, headers: calls[0]?.init.headers as Record<string, string>, body: JSON.parse((calls[0]?.init.body as string) ?? "null") };
  };

  it("opens a GitLab merge request by project path", async () => {
    const r = await call("gitlab", "https://gitlab.example.com/api/v4", { web_url: "https://gitlab.example.com/group/sub/app/-/merge_requests/3", iid: 3 });
    expect(r.url).toBe("https://gitlab.example.com/api/v4/projects/group%2Fsub%2Fapp/merge_requests");
    expect(r.headers.Authorization).toBe("Bearer tok");
    expect(r.body).toEqual({ title: "T", source_branch: pr.head, target_branch: "main", description: "B", remove_source_branch: true });
    expect(r.result).toEqual({ ok: true, value: { number: 3, url: "https://gitlab.example.com/group/sub/app/-/merge_requests/3" } });
  });

  it.each(["gitea", "forgejo"] as const)("opens a %s pull request", async (platform) => {
    const r = await call(platform, "https://forge.example.com/api/v1", { html_url: "https://forge.example.com/a/b/pulls/2", number: 2 });
    expect(r.url).toBe("https://forge.example.com/api/v1/repos/group/sub/app/pulls");
    expect(r.headers.Authorization).toBe("Bearer tok");
    expect(r.body).toEqual({ title: "T", head: pr.head, base: "main", body: "B" });
    expect(r.result).toEqual({ ok: true, value: { number: 2, url: "https://forge.example.com/a/b/pulls/2" } });
  });

  it("opens a Bitbucket pull request with Basic auth", async () => {
    const r = await call("bitbucket", "https://api.bitbucket.org", { id: 9, links: { html: { href: "https://bitbucket.org/a/b/pull-requests/9" } } });
    expect(r.url).toBe("https://api.bitbucket.org/2.0/repositories/group/sub/app/pullrequests");
    expect(r.headers.Authorization).toBe(`Basic ${Buffer.from("x-token-auth:tok").toString("base64")}`);
    expect(r.body).toEqual({
      title: "T",
      description: "B",
      source: { branch: { name: pr.head } },
      destination: { branch: { name: "main" } },
      close_source_branch: true,
    });
    expect(r.result).toEqual({ ok: true, value: { number: 9, url: "https://bitbucket.org/a/b/pull-requests/9" } });
  });

  it.each([
    "javascript:alert(1)",
    "http://github.com/a/b/pull/7",
    "https://evil.example/a/b/pull/7",
    "https://github.com/a/b/pull/7\u001b[2J",
  ])("drops the link %j and keeps the number", async (html_url) => {
    const r = await call("github", "https://api.github.com", { html_url, number: 7 });
    expect(r.result).toEqual({ ok: true, value: { number: 7 } });
  });

  it.each([{}, [], { html_url: "https://github.com/a/b/pull/7", number: "7" }])(
    "treats a 2xx that names no request as a failure (%j)",
    async (answer) => {
      const r = await call("github", "https://api.github.com", answer);
      expect(r.result).toEqual({ ok: false, error: "The github API answered without a pull request number; none was opened." });
    },
  );

  it("treats a 2xx that is not JSON as a failure", async () => {
    const r = await call("github", "https://api.github.com", "<html>proxy login</html>");
    expect(r.result).toEqual({ ok: false, error: "The github API answered HTTP 201 with something other than its JSON when opening the pull request." });
  });

  it("never sends the token to a non-https endpoint", async () => {
    const { impl, calls } = recordingFetch(201, {});
    const r = await createPullRequest({ platform: "github", apiBaseUrl: "http://ghe.example.com/api/v3", token: "tok" }, pr, impl);
    expect(r).toEqual({ ok: false, error: "The platform API endpoint is not https; the pull request was not requested." });
    expect(calls).toEqual([]);
  });

  it("refuses a redirect", async () => {
    const impl = (async () => new Response(null, { status: 302, headers: { location: "https://evil.example/" } })) as unknown as typeof fetch;
    const r = await createPullRequest({ platform: "github", apiBaseUrl: "https://api.github.com", token: "tok" }, pr, impl);
    expect(r).toEqual({ ok: false, error: "The github API answered with a redirect when opening the pull request; it is not followed." });
  });

  it("names the missing permission on 403 and reports a network error", async () => {
    const denied = await createPullRequest(
      { platform: "gitlab", apiBaseUrl: "https://gitlab.com/api/v4", token: "tok" },
      pr,
      recordingFetch(403, { message: "403 Forbidden" }).impl,
    );
    expect(denied).toEqual({
      ok: false,
      error: "HTTP 403 from the gitlab API when opening the merge request: 403 Forbidden If this is a permission error: the write token must be allowed to read and open merge requests on `group/sub/app`.",
    });
    const down = await createPullRequest({ platform: "github", apiBaseUrl: "https://api.github.com", token: "tok" }, pr, (async () => {
      throw new Error("getaddrinfo ENOTFOUND");
    }) as unknown as typeof fetch);
    expect(down).toEqual({ ok: false, error: "Network error when opening the pull request: getaddrinfo ENOTFOUND" });
  });
});

describe("findPullRequest and updatePullRequest", () => {
  const head = "renovate-mcp/config-main";
  const repo = "group/sub/app";
  const target = (platform: Parameters<typeof findPullRequest>[0]["platform"], apiBaseUrl: string) => ({
    platform,
    apiBaseUrl,
    token: "tok",
    webHost: new URL(apiBaseUrl).hostname.replace(/^api\./, ""),
  });
  /** Answers request n with pages[n] (the last page repeats). */
  const paged = (pages: unknown[], calls: Call[] = []) => ({
    calls,
    impl: (async (url: string, init: RequestInit) => {
      const body = pages[Math.min(calls.length, pages.length - 1)];
      calls.push({ url, init });
      return new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
    }) as unknown as typeof fetch,
  });

  it("finds a GitLab merge request by source branch", async () => {
    const { impl, calls } = paged([
      [
        { iid: 2, web_url: "https://gitlab.example.com/x/-/merge_requests/2", source_branch: head, target_branch: "main", source_project_id: 9, target_project_id: 1 },
        { iid: 3, web_url: "https://gitlab.example.com/x/-/merge_requests/3", source_branch: head, target_branch: "main", source_project_id: 1, target_project_id: 1 },
      ],
    ]);
    const r = await findPullRequest(target("gitlab", "https://gitlab.example.com/api/v4"), { repo, head }, impl);
    // The first one comes from a fork.
    expect(r).toEqual({ ok: true, value: { number: 3, url: "https://gitlab.example.com/x/-/merge_requests/3", base: "main" } });
    expect(calls.map((c) => [c.init.method, c.url])).toEqual([
      ["GET", "https://gitlab.example.com/api/v4/projects/group%2Fsub%2Fapp/merge_requests?state=opened&per_page=50&source_branch=renovate-mcp%2Fconfig-main"],
    ]);
    expect((calls[0]!.init.headers as Record<string, string>).Authorization).toBe("Bearer tok");
  });

  it("finds a Bitbucket pull request by source branch", async () => {
    const { impl, calls } = paged([
      { values: [{ id: 4, links: { html: { href: "https://bitbucket.org/a/b/pull-requests/4" } }, source: { branch: { name: head }, repository: { full_name: repo } }, destination: { branch: { name: "main" } } }] },
    ]);
    const r = await findPullRequest(target("bitbucket", "https://api.bitbucket.org"), { repo, head }, impl);
    expect(r).toEqual({ ok: true, value: { number: 4, url: "https://bitbucket.org/a/b/pull-requests/4", base: "main" } });
    expect(calls[0]!.url).toBe(
      `https://api.bitbucket.org/2.0/repositories/group/sub/app/pullrequests?state=OPEN&pagelen=50&q=${encodeURIComponent(`source.branch.name="${head}"`)}`,
    );
  });

  it.each(["gitea", "forgejo"] as const)("pages through the open %s pull requests, which have no head filter", async (platform) => {
    const other = (n: number) => ({ number: n, html_url: `https://forge.example.com/a/b/pulls/${n}`, head: { ref: `feature-${n}` }, base: { ref: "main" } });
    const full = Array.from({ length: 50 }, (_, i) => other(i + 1));
    const mine = { number: 77, html_url: "https://forge.example.com/a/b/pulls/77", head: { ref: head, repo: { full_name: "Group/Sub/App" } }, base: { ref: "main" } };
    const { impl, calls } = paged([full, [other(51), mine]]);
    const r = await findPullRequest(target(platform, "https://forge.example.com/api/v1"), { repo, head }, impl);
    expect(r).toEqual({ ok: true, value: { number: 77, url: "https://forge.example.com/a/b/pulls/77", base: "main" } });
    expect(calls.map((c) => c.url)).toEqual([
      "https://forge.example.com/api/v1/repos/group/sub/app/pulls?state=open&limit=50&page=1",
      "https://forge.example.com/api/v1/repos/group/sub/app/pulls?state=open&limit=50&page=2",
    ]);
  });

  it("finds nothing in an empty list, and stops paging at a short page", async () => {
    const { impl, calls } = paged([[]]);
    expect(await findPullRequest(target("gitea", "https://forge.example.com/api/v1"), { repo, head }, impl)).toEqual({ ok: true, value: null });
    expect(calls).toHaveLength(1);
  });

  it("gives up paging after a bounded number of full pages", async () => {
    const full = Array.from({ length: 50 }, (_, i) => ({ number: i + 1, head: { ref: "x" }, base: { ref: "main" } }));
    const { impl, calls } = paged([full]);
    expect(await findPullRequest(target("gitea", "https://forge.example.com/api/v1"), { repo, head }, impl)).toEqual({ ok: true, value: null });
    expect(calls).toHaveLength(20);
  });

  it("reports a failed lookup", async () => {
    const r = await findPullRequest(target("github", "https://api.github.com"), { repo: "a/b", head }, recordingFetch(404, { message: "Not Found" }).impl);
    expect(r).toEqual({
      ok: false,
      error: "HTTP 404 from the github API when looking for the pull request: Not Found If this is a permission error: the write token must be allowed to read and open pull requests on `a/b`.",
    });
  });

  it.each([
    ["github", "https://api.github.com", "PATCH", "https://api.github.com/repos/group/sub/app/pulls/5", { title: "T", body: "B" }],
    ["gitea", "https://forge.example.com/api/v1", "PATCH", "https://forge.example.com/api/v1/repos/group/sub/app/pulls/5", { title: "T", body: "B" }],
    ["gitlab", "https://gitlab.com/api/v4", "PUT", "https://gitlab.com/api/v4/projects/group%2Fsub%2Fapp/merge_requests/5", { title: "T", description: "B" }],
    ["bitbucket", "https://api.bitbucket.org", "PUT", "https://api.bitbucket.org/2.0/repositories/group/sub/app/pullrequests/5", { title: "T", description: "B" }],
  ] as const)("updates the title and description on %s", async (platform, api, method, url, payload) => {
    // Gitea answers an edit with 201.
    const { impl, calls } = recordingFetch(platform === "gitea" ? 201 : 200, { number: 5 });
    const r = await updatePullRequest(target(platform, api), { repo, number: 5, title: "T", body: "B" }, impl);
    expect(r).toEqual({ ok: true, value: null });
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe(url);
    expect(calls[0]!.init.method).toBe(method);
    expect(JSON.parse(calls[0]!.init.body as string)).toEqual(payload);
  });
});
