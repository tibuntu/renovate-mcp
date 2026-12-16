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
const probe = args.includes("ls-remote");
if (!probe && !args.includes("clone")) process.exit(0);
const env = {};
for (const [k, v] of Object.entries(process.env)) if (k.startsWith("GIT_")) env[k] = v;
if (process.env.FAKE_GIT_DUMP) fs.appendFileSync(process.env.FAKE_GIT_DUMP, JSON.stringify({ argv: args, env }) + "\\n");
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

/** Write a fake `git` (node script, chmod 755) into `dir`. `clone`: takes `<owner>/<repo>` from the URL argument (path without `.git`) and copies `$FAKE_GIT_SOURCE/<owner>/<repo>` into the last argument; a missing source directory exits 128. Appends {argv, env: GIT_* only} as a JSON line to FAKE_GIT_DUMP, sleeps FAKE_GIT_SLEEP_MS, exits FAKE_GIT_EXIT when set. `ls-remote`: the same dump, sleep, exit and missing-source handling, then prints a HEAD line and copies nothing; an empty source directory exits 2 (no HEAD). `--version`: prints `git version $FAKE_GIT_VERSION` (default 2.99.0). */
export async function makeFakeGit(dir: string): Promise<string> {
  const file = path.join(dir, "git");
  await writeFile(file, `#!${process.execPath}\n${FAKE_GIT}`);
  await chmod(file, 0o755);
  return file;
}
