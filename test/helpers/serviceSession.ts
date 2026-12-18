import { spawn, type ChildProcess } from "node:child_process";
import { chmod, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { ISOLATED_ENV, type JsonRpcResponse, type ServerNotification } from "./mcpSession.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SERVER_ENTRY = path.resolve(__dirname, "../../dist/index.js");
const STARTUP_TIMEOUT_MS = 25_000;
const CLOSE_GRACE_MS = 5_000;
const STDERR_CAP_BYTES = 64 * 1024;

export const SERVICE_TEST_ENV = {
  RENOVATE_PLATFORM: "github",
  RENOVATE_MCP_ALLOW_UNAUTHENTICATED: "true",
  RENOVATE_MCP_PORT: "0",
  RENOVATE_MCP_ALLOWED_REPOS: '["acme/*"]',
};

export interface ServiceSession {
  readonly baseUrl: string; // http://127.0.0.1:<port>
  request<T = unknown>(
    method: string,
    params?: unknown,
    opts?: { headers?: Record<string, string>; signal?: AbortSignal },
  ): Promise<JsonRpcResponse & { result?: T; notifications: ServerNotification[] }>;
  readonly stderr: string;
  readonly child: ChildProcess;
  close(): Promise<void>; // SIGTERM, wait for exit
}

function spawnServe(env: NodeJS.ProcessEnv, args: string[]) {
  const inherited = { ...process.env };
  for (const name of ISOLATED_ENV) delete inherited[name];
  const child = spawn("node", [SERVER_ENTRY, ...args], {
    stdio: ["ignore", "ignore", "pipe"],
    env: { ...inherited, ...env },
  });
  const out = { stderr: "" };
  child.stderr!.setEncoding("utf8");
  child.stderr!.on("data", (chunk: string) => {
    out.stderr = (out.stderr + chunk).slice(-STDERR_CAP_BYTES);
  });
  const exited = new Promise<number | null>((resolve) => child.once("close", (code) => resolve(code)));
  return { child, out, exited };
}

/** Spawn `serve` expecting it to exit; resolves with its code and stderr. */
export async function runServe(
  env: NodeJS.ProcessEnv,
  args: string[] = ["serve"],
): Promise<{ code: number | null; stderr: string }> {
  const { child, out, exited } = spawnServe(env, args);
  const timer = setTimeout(() => child.kill("SIGKILL"), STARTUP_TIMEOUT_MS);
  const code = await exited;
  clearTimeout(timer);
  return { code, stderr: out.stderr };
}

/** Parse a JSON or SSE response body into its JSON-RPC messages. */
function parseMessages(contentType: string, body: string): Array<Record<string, unknown>> {
  if (!contentType.includes("text/event-stream")) return body ? [JSON.parse(body)] : [];
  const messages: Array<Record<string, unknown>> = [];
  for (const event of body.split(/\r?\n\r?\n/)) {
    const data = event
      .split(/\r?\n/)
      .filter((l) => l.startsWith("data:"))
      .map((l) => l.slice(5).trimStart())
      .join("\n");
    if (data) messages.push(JSON.parse(data));
  }
  return messages;
}

/** Spawn `node dist/index.js serve` with SERVICE_TEST_ENV + env (same ISOLATED_ENV scrub as startServer) and wait for the listening line. */
export async function startService(env: NodeJS.ProcessEnv = {}): Promise<ServiceSession> {
  const { child, out, exited } = spawnServe({ ...SERVICE_TEST_ENV, ...env }, ["serve"]);
  let exitCode: number | null | undefined;
  void exited.then((c) => (exitCode = c));

  const port = await new Promise<number>((resolve, reject) => {
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      reject(new Error(`service did not start in time\n--- stderr ---\n${out.stderr}`));
    }, STARTUP_TIMEOUT_MS);
    const onData = () => {
      const m = /service listening on port (\d+)/.exec(out.stderr);
      if (!m) return;
      clearTimeout(timer);
      child.stderr!.off("data", onData);
      resolve(Number(m[1]));
    };
    child.stderr!.on("data", onData);
    void exited.then((code) => {
      clearTimeout(timer);
      reject(new Error(`service exited (code ${code}) before listening\n--- stderr ---\n${out.stderr}`));
    });
  });

  const baseUrl = `http://127.0.0.1:${port}`;
  let nextId = 0;

  return {
    baseUrl,
    child,
    get stderr() {
      return out.stderr;
    },
    async request<T = unknown>(
      method: string,
      params?: unknown,
      opts: { headers?: Record<string, string>; signal?: AbortSignal } = {},
    ) {
      const id = nextId++;
      const res = await fetch(`${baseUrl}/mcp`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
          ...opts.headers,
        },
        body: JSON.stringify({ jsonrpc: "2.0", id, method, params }),
        signal: opts.signal,
      });
      const body = await res.text();
      if (!res.ok) throw new Error(`HTTP ${res.status} for ${method}: ${body}\n--- stderr ---\n${out.stderr}`);
      const messages = parseMessages(res.headers.get("content-type") ?? "", body);
      const reply = messages.find((m) => m.id === id) as JsonRpcResponse | undefined;
      if (!reply) throw new Error(`no reply for ${method} (id=${id}) in: ${body}`);
      const notifications = messages
        .filter((m) => m.id === undefined && typeof m.method === "string")
        .map((m) => ({ method: m.method as string, params: m.params }));
      return { ...reply, result: reply.result as T | undefined, notifications };
    },
    async close() {
      if (exitCode !== undefined) return;
      child.kill("SIGTERM");
      let timer: NodeJS.Timeout | undefined;
      const timedOut = await Promise.race([
        exited.then(() => false),
        new Promise<boolean>((resolve) => (timer = setTimeout(() => resolve(true), CLOSE_GRACE_MS))),
      ]);
      clearTimeout(timer);
      if (timedOut) {
        child.kill("SIGKILL");
        await exited;
      }
    },
  };
}

const FAKE_GIT = `
const fs = process.getBuiltinModule("node:fs");
const args = process.argv.slice(2);
if (args.includes("--version")) {
  process.stdout.write("git version " + (process.env.FAKE_GIT_VERSION || "2.99.0") + "\\n");
  process.exit(0);
}
// write_config asks for its own branch; every other ls-remote is the fetch probe.
const ownBranch = args[0] === "ls-remote" && args.some((a) => a.startsWith("refs/heads/renovate-mcp/"));
const probe = args.includes("ls-remote") && !ownBranch;
const local = ownBranch
  ? "ls-remote"
  : ["symbolic-ref", "ls-files", "add", "cat-file", "diff", "commit", "rev-parse", "fetch", "push"].find((c) => args[0] === c);
if (!probe && !local && !args.includes("clone")) process.exit(0);
const env = {};
for (const [k, v] of Object.entries(process.env)) if (k.startsWith("GIT_")) env[k] = v;
const leaked = ["RENOVATE_MCP_WRITE_TOKEN", "RENOVATE_MCP_AUTH_TOKEN", "RENOVATE_MCP_OAUTH_CLIENT_SECRET", "RENOVATE_MCP_OAUTH_SIGNING_KEY"].filter((k) => k in process.env);
if (process.env.FAKE_GIT_DUMP) fs.appendFileSync(process.env.FAKE_GIT_DUMP, JSON.stringify({ argv: args, env, leaked }) + "\\n");
if (local) {
  let control = {};
  try {
    control = JSON.parse(fs.readFileSync(process.env.FAKE_GIT_CONTROL, "utf8"));
  } catch {}
  if (local === "symbolic-ref") {
    if (control.branch === null) process.exit(1);
    process.stdout.write((control.branch || "main") + "\\n");
  }
  if (local === "ls-files") process.stdout.write(control.lsFiles || "");
  const remote = control.remoteBranch;
  const commitObject = (c) =>
    "tree " + (c.tree || "1".repeat(40)) + "\\nparent " + (c.parent || "2".repeat(40)) +
    "\\nauthor A <a@example.com> 1 +0000\\ncommitter C <" + (c.committer || "renovate-mcp@noreply.invalid") + "> 1 +0000\\n\\nsubject\\n";
  if (local === "ls-remote") {
    if (!remote) process.exit(2);
    process.stdout.write("b".repeat(40) + "\\t" + args[args.length - 1] + "\\n");
  }
  if (local === "fetch") process.exit(control.fetchExit ?? 0);
  if (local === "cat-file" && args[1] === "blob") process.stdout.write(fs.readFileSync(args[2].slice(1)));
  if (local === "cat-file" && args[1] === "commit") process.stdout.write(commitObject(args[2] === "b".repeat(40) ? remote || {} : {}));
  if (local === "diff") process.exit(control.diffExit ?? 1);
  if (local === "rev-parse") process.stdout.write((args.includes("FETCH_HEAD") ? "b" : "a").repeat(40) + "\\n");
  if (local === "push") {
    process.stderr.write("remote: push output naming /srv/git/secret-path\\n");
    process.exit(control.pushExit ?? 0);
  }
  process.exit(0);
}
const sleepMs = Number(process.env.FAKE_GIT_SLEEP_MS || 0);
if (sleepMs > 0) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, sleepMs);
if (process.env.FAKE_GIT_EXIT) process.exit(Number(process.env.FAKE_GIT_EXIT));
const url = args.find((a) => a.includes("://"));
const repo = new URL(url).pathname.replace(/^\\/+/, "").replace(/\\.git$/, "");
const src = process.getBuiltinModule("node:path").join(process.env.FAKE_GIT_SOURCE || "", repo);
if (!process.env.FAKE_GIT_SOURCE || !fs.existsSync(src)) {
  process.stderr.write("fatal: repository '" + url + "' not found\\n");
  process.exit(128);
}
if (probe) {
  if (fs.readdirSync(src).length === 0) process.exit(2);
  process.stdout.write("0000000000000000000000000000000000000000\\tHEAD\\n");
  process.exit(0);
}
fs.cpSync(src, args[args.length - 1], { recursive: true });
`;

/** Write a fake `git` (node script, chmod 755) into `dir`. `clone`: takes `<owner>/<repo>` from the URL argument (path without `.git`) and copies `$FAKE_GIT_SOURCE/<owner>/<repo>` into the last argument; a missing source directory exits 128. Appends {argv, env: GIT_* only} as a JSON line to FAKE_GIT_DUMP, sleeps FAKE_GIT_SLEEP_MS, exits FAKE_GIT_EXIT when set. `ls-remote`: the same dump, sleep, exit and missing-source handling, then prints a HEAD line and copies nothing; an empty source directory exits 2 (no HEAD). `--version`: prints `git version $FAKE_GIT_VERSION` (default 2.99.0). The commands `write_config` runs in the clone (`symbolic-ref`, `ls-files`, `add`, `cat-file blob` (prints the worktree file), `cat-file commit`, `diff`, `commit`, `rev-parse` (HEAD is 40 `a`, FETCH_HEAD 40 `b`), `ls-remote` of a `refs/heads/renovate-mcp/…` ref, `fetch`, `push`) are dumped too, with `leaked` naming service secrets found in the environment, and answer from the JSON file `$FAKE_GIT_CONTROL` when it exists: `branch` (default `main`, `null` = detached HEAD), `lsFiles` (stdout of `ls-files`), `diffExit` (default 1 = the file changed), `pushExit` (default 0), `fetchExit` (default 0), `remoteBranch` (absent = the service's branch does not exist yet, so that `ls-remote` exits 2; an object = it exists, with optional `tree`, `parent`, `committer` (an email) of its tip; the local commit has tree 40 `1`, parent 40 `2` and the default author's email). */
export async function makeFakeGit(dir: string): Promise<string> {
  const file = path.join(dir, "git");
  await writeFile(file, `#!${process.execPath}\n${FAKE_GIT}`);
  await chmod(file, 0o755);
  return file;
}
