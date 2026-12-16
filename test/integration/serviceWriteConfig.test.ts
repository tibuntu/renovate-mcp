import { describe, it, expect, beforeAll, afterAll, beforeEach } from "vitest";
import { chmod, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fetchStubEnv, readFetchLog } from "../helpers/fetchStub.js";
import { makeFakeGit, runServe, SERVICE_TEST_ENV, startService, type ServiceSession } from "../helpers/serviceSession.js";
import { branchFor } from "../../src/lib/repoPublish.js";

// write_config in service mode (ADR-0012): registered only with a write token; one commit on the
// service's own branch for the base branch, then a pull request through the platform API, opened
// once and updated by later calls. git and the API are fakes here; test/unit/repoPublish.test.ts
// runs the same code against real git.

const READ_TOKEN = "ghp_read_token";
const WRITE_TOKEN = "ghp_write_token";
const basic = (token: string) => Buffer.from(`x-access-token:${token}`).toString("base64");
const BRANCH = "renovate-mcp/config-main";
const RELEASE_BRANCH = branchFor("release/1.x");
const pulls = (repo: string) => `https://api.github.com/repos/${repo}/pulls`;
/** The lookup for an open request from the service's branch. */
const lookup = (repo: string, branch = BRANCH) =>
  `${pulls(repo)}?state=open&per_page=50&head=${encodeURIComponent(`${repo.split("/")[0]}:${branch}`)}`;
const EXISTING = '{\n  // keep me\n  "extends": ["config:recommended"]\n}\n';

// Prints the file it was handed and fails when the config says so.
const FAKE_VALIDATOR = `
const fs = process.getBuiltinModule("node:fs");
const file = process.argv[2];
if (file === "--version") {
  process.stdout.write("43.0.0\\n");
  process.exit(0);
}
if (fs.readFileSync(file, "utf8").includes("INVALID")) {
  process.stderr.write("ERROR: invalid option in " + file + "\\n");
  process.exit(1);
}
process.stdout.write("INFO: Validating " + file + "\\n");
`;

type Result = { isError?: boolean; content: Array<{ type: string; text: string }> };
type Dump = { argv: string[]; env: Record<string, string>; leaked: string[] };
type Tool = { name: string; description: string; annotations: Record<string, boolean>; inputSchema: Record<string, unknown> };

let root: string;
let serviceTmp: string;
let dump: string;
let control: string;
let fetchLog: string;
let s: ServiceSession;

async function callRaw(name: string, args: Record<string, unknown>) {
  return s.request<Result>("tools/call", { name, arguments: args });
}
async function call(args: Record<string, unknown>): Promise<{ isError: boolean; payload: Record<string, unknown>; text: string }> {
  const r = await callRaw("write_config", args);
  if (r.error) throw new Error(JSON.stringify(r.error));
  const text = r.result!.content.map((c) => c.text).join("\n");
  expect(text).not.toContain(WRITE_TOKEN);
  expect(text).not.toContain(READ_TOKEN);
  expect(text).not.toContain(serviceTmp);
  let payload: Record<string, unknown> = {};
  try {
    payload = JSON.parse(text);
  } catch {
    // plain-text error
  }
  return { isError: r.result!.isError === true, payload, text };
}
async function dumps(): Promise<Dump[]> {
  const raw = await readFile(dump, "utf8").catch(() => "");
  return raw.split("\n").filter(Boolean).map((l) => JSON.parse(l));
}
const gitConfig = (d: Dump) =>
  Object.entries(d.env).filter(([k]) => k.startsWith("GIT_CONFIG_VALUE_")).map(([, v]) => v).join("\n");
const commands = async () => (await dumps()).map((d) => d.argv[0]);

beforeAll(async () => {
  root = await mkdtemp(path.join(tmpdir(), "svc-write-"));
  serviceTmp = path.join(root, "tmp");
  await mkdir(serviceTmp);
  const src = path.join(root, "src");
  for (const repo of ["acme/app", "acme/new", "acme/denied", "acme/blind"]) await mkdir(path.join(src, repo), { recursive: true });
  await writeFile(path.join(src, "acme/app/renovate.json"), EXISTING);
  await writeFile(path.join(src, "acme/new/README.md"), "# new\n");
  await writeFile(path.join(src, "acme/new/.github"), "a file where a directory is expected");
  await writeFile(path.join(src, "acme/denied/README.md"), "# denied\n");
  await writeFile(path.join(src, "acme/blind/README.md"), "# blind\n");
  const validator = path.join(root, "fake-validator.mjs");
  await writeFile(validator, `#!${process.execPath}\n${FAKE_VALIDATOR}`);
  await chmod(validator, 0o755);
  dump = path.join(root, "dump.jsonl");
  control = path.join(root, "control.json");
  fetchLog = path.join(root, "fetch.jsonl");
  s = await startService({
    TMPDIR: serviceTmp,
    RENOVATE_MCP_GIT_BIN: await makeFakeGit(root),
    RENOVATE_CONFIG_VALIDATOR_BIN: validator,
    FAKE_GIT_SOURCE: src,
    FAKE_GIT_DUMP: dump,
    FAKE_GIT_CONTROL: control,
    GITHUB_TOKEN: READ_TOKEN,
    RENOVATE_MCP_WRITE_TOKEN: WRITE_TOKEN,
    RENOVATE_MCP_GIT_AUTHOR: "Config Bot <config-bot@example.invalid>",
    ...fetchStubEnv(
      {
        // acme/new: no request yet. acme/app: one is open from the service's branch for main, none for release/1.x.
        [lookup("acme/new")]: { body: [] },
        [pulls("acme/new")]: { status: 201, body: { html_url: "https://github.com/acme/new/pull/1", number: 1 } },
        [lookup("acme/app")]: {
          body: [{ number: 12, html_url: "https://github.com/acme/app/pull/12", head: { ref: BRANCH, repo: { full_name: "acme/app" } }, base: { ref: "main" } }],
        },
        [`${pulls("acme/app")}/12`]: { body: { number: 12 } },
        [lookup("acme/app", RELEASE_BRANCH)]: { body: [] },
        [pulls("acme/app")]: { status: 201, body: { html_url: "https://github.com/acme/app/pull/13", number: 13 } },
        // acme/denied: the token can list but not open. acme/blind has no route: every request answers 404.
        [lookup("acme/denied")]: { body: [] },
        [pulls("acme/denied")]: { status: 403, body: { message: "Resource not accessible by personal access token" } },
      },
      fetchLog,
    ),
  });
});

afterAll(async () => {
  await s?.close();
  await rm(root, { recursive: true, force: true });
});

beforeEach(async () => {
  await rm(dump, { force: true });
  await rm(control, { force: true });
  await rm(fetchLog, { force: true });
});

describe("service write_config: surface", () => {
  it("is registered with a write token, with a pull-request contract and no stdio input", async () => {
    const tools = (await s.request<{ tools: Tool[] }>("tools/list")).result!.tools;
    expect(tools).toHaveLength(19);
    const t = tools.find((x) => x.name === "write_config")!;
    expect(t.annotations).toEqual({ readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: true });
    const props = t.inputSchema.properties as Record<string, { enum?: string[] }>;
    expect(Object.keys(props).sort()).toEqual(["body", "config", "filename", "ref", "repo", "title"]);
    expect(t.inputSchema.additionalProperties).toBe(false);
    expect(props.filename!.enum).toContain(".github/renovate.json5");
    expect(props.filename!.enum).toContain("package.json");
    expect(t.description).toContain("pull request");
    expect(t.description).toContain("is updated instead");
  });

  it("rejects stdio inputs, force and a filename outside Renovate's config locations before any fetch", async () => {
    for (const extra of [{ repoPath: "/etc" }, { force: true }, { confirmForce: "YES_OVERRIDE_VALIDATION" }, { filename: "../x.json" }, { filename: ".github/workflows/ci.json" }, { title: "a\nb" }, { title: "   " }, { title: "safe\u202Etxt.exe" }]) {
      const r = await callRaw("write_config", { repo: "acme/app", config: {}, ...extra });
      expect(r.error ?? r.result?.isError, JSON.stringify(extra)).toBeTruthy();
    }
    expect(await dumps()).toEqual([]);
    expect(await readFetchLog(fetchLog)).toEqual([]);
  });

  it("tells the assistant about pull requests in the instructions, the prompts and check_setup", async () => {
    const init = await s.request<{ instructions: string }>("initialize", {
      protocolVersion: "2025-06-18",
      capabilities: {},
      clientInfo: { name: "t", version: "0" },
    });
    const instructions = init.result!.instructions;
    expect(instructions).toContain("17. write_config");
    expect(instructions).toContain("only after the user has explicitly confirmed");
    expect(instructions).not.toContain("read-only");
    expect(instructions).not.toContain("repoPath");

    const prompt = await s.request<{ messages: Array<{ content: { text: string } }> }>("prompts/get", {
      name: "onboard-repo",
      arguments: { repo: "acme/new" },
    });
    const text = prompt.result!.messages[0]!.content.text;
    expect(text).toContain('call write_config with repo "acme/new"');
    expect(text).toContain("Never call write_config before that confirmation");
    expect(text).not.toContain("cannot write files");

    const setup = (await callRaw("check_setup", {})).result!.content[0]!.text;
    expect(JSON.parse(setup.slice(setup.indexOf("\n{") + 1)).pullRequests).toBe(true);
    expect(setup).not.toContain(WRITE_TOKEN);
  });
});

describe("service write_config: opening a pull request", () => {
  it("writes a new config, pushes it with the write token only and returns the pull request", async () => {
    const mark = s.stderr.length;
    const r = await call({ repo: "acme/new", config: { extends: ["config:recommended"] }, body: "Why: weekly updates." });
    expect(r.isError).toBe(false);
    expect(r.payload).toMatchObject({
      wrote: true,
      path: "renovate.json",
      mode: "fresh-write",
      valid: true,
      baseBranch: "main",
      branch: BRANCH,
      commit: "a".repeat(40),
      pullRequest: { url: "https://github.com/acme/new/pull/1", number: 1, action: "opened" },
    });
    expect(r.payload).not.toHaveProperty("warnings");

    const all = await dumps();
    expect(all.map((d) => d.argv.slice(0, 2).join(" "))).toEqual([
      expect.stringMatching(/^clone /),
      "symbolic-ref --quiet",
      "ls-files --stage",
      "add --force",
      "cat-file blob",
      "diff --cached",
      "commit --quiet",
      "rev-parse --verify",
      "cat-file commit",
      "ls-remote --exit-code",
      "push --quiet",
    ]);
    // No child sees the write token under its name, and only the push carries it.
    for (const d of all) expect(d.leaked, d.argv[0]).toEqual([]);
    for (const d of all) expect(d.argv.join(" "), d.argv[0]).not.toContain(WRITE_TOKEN);
    const push = all.at(-1)!;
    // The empty lease: the branch did not exist, and the push fails if it appeared in the meantime.
    expect(push.argv).toEqual(["push", "--quiet", `--force-with-lease=refs/heads/${BRANCH}:`, "--", "https://github.com/acme/new.git", `HEAD:refs/heads/${BRANCH}`]);
    expect(gitConfig(push)).toContain(`Authorization: Basic ${basic(WRITE_TOKEN)}`);
    expect(gitConfig(push)).not.toContain(basic(READ_TOKEN));
    for (const d of all.slice(0, -1)) expect(gitConfig(d), d.argv[0]).not.toContain(basic(WRITE_TOKEN));
    // Reading the repository, the look for the branch included, stays with the read token.
    const lsRemote = all.find((d) => d.argv[0] === "ls-remote")!;
    expect(lsRemote.argv).toEqual(["ls-remote", "--exit-code", "--", "https://github.com/acme/new.git", `refs/heads/${BRANCH}`]);
    for (const d of [all[0]!, lsRemote]) expect(gitConfig(d), d.argv[0]).toContain(`Authorization: Basic ${basic(READ_TOKEN)}`);
    // The hardening of the fetch holds for every later git call.
    for (const d of all) {
      expect(gitConfig(d), d.argv[0]).toContain("/dev/null");
      expect(d.env.GIT_CONFIG_GLOBAL, d.argv[0]).toBe("/dev/null");
      expect(d.env.GIT_ALLOW_PROTOCOL, d.argv[0]).toBe("https");
    }
    const commit = all.find((d) => d.argv[0] === "commit")!;
    expect(commit.argv).toEqual(["commit", "--quiet", "--no-verify", "--message=Configure Renovate"]);
    expect(commit.env).toMatchObject({
      GIT_AUTHOR_NAME: "Config Bot",
      GIT_AUTHOR_EMAIL: "config-bot@example.invalid",
      GIT_COMMITTER_NAME: "Config Bot",
      GIT_COMMITTER_EMAIL: "config-bot@example.invalid",
    });

    expect(await readFetchLog(fetchLog)).toEqual([
      { url: lookup("acme/new"), method: "GET", authorization: `Bearer ${WRITE_TOKEN}` },
      { url: pulls("acme/new"), method: "POST", authorization: `Bearer ${WRITE_TOKEN}` },
    ]);

    const log = s.stderr.slice(mark);
    expect(log).toContain(
      `[renovate-mcp] pull_request action=opened repo=acme/new branch=${BRANCH} commit=${"a".repeat(40)} url=https://github.com/acme/new/pull/1`,
    );
    expect(log).toMatch(/tool=write_config repo=acme\/new ms=\d+ outcome=ok/);
    expect(s.stderr).not.toContain(WRITE_TOKEN);
    // The clone is gone.
    expect((await readdir(serviceTmp)).filter((d) => d.startsWith("renovate-mcp-"))).toEqual([]);
  });

  it("opens one request per base branch, from a branch named after it", async () => {
    await writeFile(control, JSON.stringify({ branch: "release/1.x" }));
    const r = await call({ repo: "acme/app", ref: "release/1.x", config: { extends: ["config:recommended"], timezone: "Europe/Berlin" } });
    expect(r.payload).toMatchObject({ wrote: true, mode: "round-trip", baseBranch: "release/1.x", branch: RELEASE_BRANCH, pullRequest: { number: 13, action: "opened" } });
    expect(RELEASE_BRANCH).toMatch(/^renovate-mcp\/config-release-1\.x-[0-9a-f]{6}$/);
    const all = await dumps();
    expect(all[0]!.argv).toContain("release/1.x");
    expect(all.find((d) => d.argv[0] === "commit")!.argv).toContain("--message=Update Renovate config");
  });

  it("uses the caller's title for the commit and the pull request", async () => {
    await call({ repo: "acme/app", config: { enabled: false }, title: "  chore: pause Renovate " });
    expect((await dumps()).find((d) => d.argv[0] === "commit")!.argv).toContain("--message=chore: pause Renovate");
  });
});

describe("service write_config: updating the open pull request", () => {
  const REMOTE = "b".repeat(40);
  // The tip of the branch as the service left it: committed as its RENOVATE_MCP_GIT_AUTHOR.
  const OWN = { committer: "config-bot@example.invalid" };

  it("replaces its own commit on the branch and updates the request instead of opening a second one", async () => {
    const mark = s.stderr.length;
    await writeFile(control, JSON.stringify({ remoteBranch: { ...OWN, tree: "3".repeat(40) } }));
    const r = await call({ repo: "acme/app", config: { extends: ["config:recommended"], timezone: "Europe/Berlin" } });
    expect(r.isError).toBe(false);
    expect(r.payload).toMatchObject({
      wrote: true,
      branch: BRANCH,
      commit: "a".repeat(40),
      pullRequest: { url: "https://github.com/acme/app/pull/12", number: 12, action: "updated" },
    });

    const all = await dumps();
    expect(all.map((d) => d.argv[0]).slice(8)).toEqual(["cat-file", "ls-remote", "fetch", "rev-parse", "cat-file", "push"]);
    const fetch = all.find((d) => d.argv[0] === "fetch")!;
    expect(fetch.argv).toEqual(["fetch", "--quiet", "--depth=1", "--no-tags", "--", "https://github.com/acme/app.git", `refs/heads/${BRANCH}`]);
    expect(gitConfig(fetch)).toContain(`Authorization: Basic ${basic(READ_TOKEN)}`);
    // The lease names the commit that was inspected: the branch is replaced only while it is still that one.
    expect(all.at(-1)!.argv).toEqual(["push", "--quiet", `--force-with-lease=refs/heads/${BRANCH}:${REMOTE}`, "--", "https://github.com/acme/app.git", `HEAD:refs/heads/${BRANCH}`]);
    for (const d of all.slice(0, -1)) expect(gitConfig(d), d.argv[0]).not.toContain(basic(WRITE_TOKEN));

    expect(await readFetchLog(fetchLog)).toEqual([
      { url: lookup("acme/app"), method: "GET", authorization: `Bearer ${WRITE_TOKEN}` },
      { url: `${pulls("acme/app")}/12`, method: "PATCH", authorization: `Bearer ${WRITE_TOKEN}` },
    ]);
    expect(s.stderr.slice(mark)).toContain(
      `[renovate-mcp] pull_request action=updated repo=acme/app branch=${BRANCH} commit=${"a".repeat(40)} url=https://github.com/acme/app/pull/12`,
    );
  });

  it("pushes nothing when the branch already holds exactly this change", async () => {
    // Same tree and parent as the local commit (the fake git's defaults).
    await writeFile(control, JSON.stringify({ remoteBranch: OWN }));
    const r = await call({ repo: "acme/app", config: { extends: ["config:recommended"], timezone: "Europe/Berlin" } });
    expect(r.payload).toMatchObject({ wrote: true, commit: REMOTE, pullRequest: { number: 12, action: "updated" } });
    expect(await commands()).not.toContain("push");
    expect((await readFetchLog(fetchLog)).map((f) => f.method)).toEqual(["GET", "PATCH"]);
  });

  it("refuses to replace a branch that carries someone else's commit", async () => {
    await writeFile(control, JSON.stringify({ remoteBranch: { committer: "reviewer@example.com", tree: "3".repeat(40) } }));
    const r = await call({ repo: "acme/app", config: { enabled: false } });
    expect(r.isError).toBe(true);
    expect(r.payload).toMatchObject({ wrote: false, reason: "branch-modified" });
    expect(r.payload.hint).toContain(`The branch \`${BRANCH}\` in \`acme/app\` has a commit this service did not make`);
    expect(await commands()).not.toContain("push");
    expect(await readFetchLog(fetchLog)).toEqual([]);
  });
});

describe("service write_config: refusals", () => {
  it("pushes nothing when validation fails, and names the file instead of a temp path", async () => {
    const r = await call({ repo: "acme/new", config: { description: "INVALID" } });
    expect(r.isError).toBe(true);
    expect(r.payload).toMatchObject({ wrote: false, reason: "validation-failed" });
    expect(r.payload.validationOutput).toBe("ERROR: invalid option in renovate.json");
    expect(r.payload.hint).not.toMatch(/force/);
    expect(await commands()).toEqual(["clone", "symbolic-ref", "ls-files"]);
    expect(await readFetchLog(fetchLog)).toEqual([]);
  });

  it("opens nothing when the base branch already has the config", async () => {
    await writeFile(control, JSON.stringify({ diffExit: 0 }));
    const r = await call({ repo: "acme/app", config: { extends: ["config:recommended"] } });
    expect(r.isError).toBe(false);
    expect(r.payload).toMatchObject({ wrote: false, reason: "no-changes", baseBranch: "main" });
    expect(await commands()).toEqual(["clone", "symbolic-ref", "ls-files", "add", "cat-file", "diff"]);
    expect(await readFetchLog(fetchLog)).toEqual([]);
  });

  it("refuses a ref that is not a branch", async () => {
    await writeFile(control, JSON.stringify({ branch: null }));
    const r = await call({ repo: "acme/app", ref: "v1.0.0", config: {} });
    expect(r.isError).toBe(true);
    expect(r.payload).toMatchObject({ wrote: false, reason: "ref-not-a-branch" });
    expect(await commands()).toEqual(["clone", "symbolic-ref"]);
  });

  it("refuses a target that is a symlink in the repository, or sits under a file", async () => {
    await writeFile(control, JSON.stringify({ lsFiles: "120000 0123456789abcdef0123456789abcdef01234567 0\trenovate.json\n" }));
    const link = await call({ repo: "acme/app", config: {} });
    expect(link.payload).toMatchObject({ wrote: false, reason: "target-not-a-regular-file" });
    await rm(control, { force: true });
    const under = await call({ repo: "acme/new", config: {}, filename: ".github/renovate.json" });
    expect(under.payload).toMatchObject({ wrote: false, reason: "target-not-a-regular-file" });
    expect(await commands()).not.toContain("add");
  });

  it("reports a refused push without git's output and without opening anything", async () => {
    await writeFile(control, JSON.stringify({ pushExit: 1 }));
    const r = await call({ repo: "acme/new", config: { enabled: false } });
    expect(r.isError).toBe(true);
    expect(r.payload).toMatchObject({ wrote: false, reason: "push-failed" });
    expect(r.payload).not.toHaveProperty("branch");
    expect(r.text).not.toContain("secret-path");
    expect((await readFetchLog(fetchLog)).map((f) => f.method)).toEqual(["GET"]);
  });

  it("pushes nothing when the write token cannot look for an open pull request", async () => {
    const r = await call({ repo: "acme/blind", config: { enabled: false } });
    expect(r.isError).toBe(true);
    expect(r.payload).toMatchObject({ wrote: false, reason: "pull-request-failed" });
    expect(r.payload).not.toHaveProperty("branch");
    expect(r.payload.hint).toContain("HTTP 404 from the github API when looking for the pull request");
    expect(r.payload.hint).toContain("Nothing was pushed.");
    expect(await commands()).not.toContain("push");
  });

  it("takes a branch it just created back when the platform refuses the pull request", async () => {
    const r = await call({ repo: "acme/denied", config: { enabled: false } });
    expect(r.isError).toBe(true);
    expect(r.payload).toMatchObject({ wrote: false, reason: "pull-request-failed", branchRemoved: true });
    expect(r.payload.hint).toContain("HTTP 403 from the github API when opening the pull request: Resource not accessible by personal access token");
    const branch = r.payload.branch as string;
    expect(branch).toBe(BRANCH);
    const last = (await dumps()).at(-1)!;
    expect(last.argv).toEqual([
      "push",
      "--quiet",
      `--force-with-lease=refs/heads/${branch}:${"a".repeat(40)}`,
      "--",
      "https://github.com/acme/denied.git",
      `:refs/heads/${branch}`,
    ]);
  });

  it("refuses a repository off the allowlist before git runs", async () => {
    const r = await call({ repo: "other/app", config: {} });
    expect(r.isError).toBe(true);
    expect(r.text).toContain("not on this service's allowlist");
    expect(await dumps()).toEqual([]);
  });
});

describe("service write token: startup", () => {
  const start = (env: NodeJS.ProcessEnv) => runServe({ ...SERVICE_TEST_ENV, ...env });

  it("refuses a write token that is also a read token or the bearer token", async () => {
    const asRead = await start({ GITHUB_TOKEN: "same-value", RENOVATE_MCP_WRITE_TOKEN: "same-value" });
    expect(asRead.code).toBe(1);
    expect(asRead.stderr).toContain("The value of RENOVATE_MCP_WRITE_TOKEN is also set in GITHUB_TOKEN");
    expect(asRead.stderr).not.toContain("same-value");
    const asBearer = await start({ RENOVATE_MCP_AUTH_TOKEN: "same-value", RENOVATE_MCP_WRITE_TOKEN: "same-value" });
    expect(asBearer.code).toBe(1);
    expect(asBearer.stderr).toContain("The value of RENOVATE_MCP_WRITE_TOKEN is also set in RENOVATE_MCP_AUTH_TOKEN");
  });
});
