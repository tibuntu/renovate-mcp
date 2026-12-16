import { spawn, type ChildProcess } from "node:child_process";
import { createInterface } from "node:readline";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_SERVER_ENTRY = path.resolve(__dirname, "../../dist/index.js");
// Tool calls that spawn a Renovate worker pay a cold load of the renovate
// module graph: 1-5 s alone, far more under the parallel vitest fan-out (#421).
// Kept below the 30 s vitest testTimeout so a hung request fails here, with the
// server stderr attached, rather than at the bare vitest timeout.
const DEFAULT_REQUEST_TIMEOUT_MS = 25_000;
const CLOSE_GRACE_MS = 5_000;
const STDERR_CAP_BYTES = 64 * 1024;

export interface JsonRpcRequest {
  jsonrpc: "2.0";
  id: number;
  method: string;
  params?: unknown;
}

export interface JsonRpcResponse {
  jsonrpc: "2.0";
  id: number;
  result?: unknown;
  error?: { code: number; message: string; data?: unknown };
}

export interface StartServerOptions {
  /**
   * Per-request wall-clock timeout in milliseconds for `request()`. Default: 25_000.
   * The initialize handshake never gets less than the default, so a short value
   * does not race server startup on a slow runner.
   */
  requestTimeoutMs?: number;
  /** Override the script to spawn. Default: dist/index.js of this repo. */
  serverEntry?: string;
  /** Working directory of the server process. Default: inherited. */
  cwd?: string;
}

export interface ServerNotification {
  method: string;
  params?: unknown;
}

export interface McpSession {
  request<T = unknown>(
    method: string,
    params?: unknown,
  ): Promise<JsonRpcResponse & { result?: T }>;
  notify(method: string, params?: unknown): void;
  /** JSON-RPC id the next `request()` will use (for `notifications/cancelled`). */
  readonly nextRequestId: number;
  close(): Promise<void>;
  readonly child: ChildProcess;
  readonly instructions: string;
  /** Server capabilities advertised in the `initialize` response. */
  readonly capabilities: Record<string, unknown>;
  /** Current buffered stderr from the server (capped). */
  readonly stderr: string;
  /** All notifications received from the server (in arrival order). */
  readonly notifications: ServerNotification[];
  /** Register a listener for notifications from the server. */
  onNotification(listener: (n: ServerNotification) => void): () => void;
}

/** Env vars that select or carry credentials; never inherited from the developer's shell. */
export const ISOLATED_ENV = [
  "RENOVATE_TOKEN",
  "GITHUB_TOKEN",
  "GITLAB_TOKEN",
  "GITEA_TOKEN",
  "FORGEJO_TOKEN",
  "BITBUCKET_TOKEN",
  "GITHUB_COM_TOKEN",
  "RENOVATE_GITHUB_COM_TOKEN",
  "RENOVATE_MCP_HOST_TOKENS",
  "RENOVATE_PLATFORM",
  "RENOVATE_ENDPOINT",
  "RENOVATE_CONFIG_FILE",
  "RENOVATE_ADDITIONAL_CONFIG_FILE",
  "RENOVATE_HOST_RULES",
  "RENOVATE_MCP_WRITE_TOKEN",
  "RENOVATE_MCP_GIT_AUTHOR",
];

/**
 * Spawn the MCP server, run the initialize handshake, and return a session you
 * can call request/notify on. The server shuts down cleanly when you call
 * close() (which ends stdin, triggering StdioServerTransport to close).
 *
 * Pending requests reject on wall-clock timeout, on `child error`, or on
 * `child exit` — the rejection message includes the buffered stderr so a
 * crashed server surfaces diagnostics instead of hanging the test.
 */
export async function startServer(
  env: NodeJS.ProcessEnv = {},
  options: StartServerOptions = {},
): Promise<McpSession> {
  const requestTimeoutMs = options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
  const serverEntry = options.serverEntry ?? DEFAULT_SERVER_ENTRY;

  // The developer's own tokens and platform settings must not leak into a
  // test: they change which credential the server picks and which host rules
  // it writes for Renovate. A test that needs one passes it in `env`.
  const inherited = { ...process.env };
  for (const name of ISOLATED_ENV) delete inherited[name];
  const child = spawn("node", [serverEntry], {
    cwd: options.cwd,
    stdio: ["pipe", "pipe", "pipe"],
    env: { ...inherited, ...env },
  });

  let stderrBuffer = "";
  child.stderr!.setEncoding("utf8");
  child.stderr!.on("data", (chunk: string) => {
    stderrBuffer += chunk;
    if (stderrBuffer.length > STDERR_CAP_BYTES) {
      stderrBuffer = stderrBuffer.slice(stderrBuffer.length - STDERR_CAP_BYTES);
    }
  });

  interface Pending {
    method: string;
    resolve: (msg: JsonRpcResponse) => void;
    reject: (err: Error) => void;
    timer: NodeJS.Timeout;
  }
  const pending = new Map<number, Pending>();

  let terminated = false;
  let terminationError: Error | null = null;
  let closed = false;

  function stderrSuffix(): string {
    return stderrBuffer ? `\n--- server stderr ---\n${stderrBuffer.trimEnd()}` : "";
  }

  function failAllPending(err: Error) {
    for (const p of pending.values()) {
      clearTimeout(p.timer);
      p.reject(err);
    }
    pending.clear();
  }

  child.on("error", (err) => {
    terminated = true;
    terminationError = new Error(`MCP server spawn error: ${err.message}${stderrSuffix()}`);
    failAllPending(terminationError);
  });

  child.on("exit", (code, signal) => {
    terminated = true;
    if (pending.size === 0) return;
    const desc = signal ? `signal ${signal}` : `code ${code}`;
    terminationError = new Error(
      `MCP server exited (${desc}) with ${pending.size} pending request(s)${stderrSuffix()}`,
    );
    failAllPending(terminationError);
  });

  child.on("close", () => {
    closed = true;
  });

  // Writing to a server that has already exited produces an async EPIPE on
  // child.stdin. The pending request is already going to be rejected by the
  // 'exit' handler with a meaningful message — swallow the raw EPIPE so it
  // doesn't surface as an unhandled error and fail the run (macOS-prone race).
  child.stdin!.on("error", (err: NodeJS.ErrnoException) => {
    if (err.code === "EPIPE") return;
    terminated = true;
    terminationError = new Error(
      `MCP server stdin error: ${err.message}${stderrSuffix()}`,
    );
    failAllPending(terminationError);
  });

  const notifications: ServerNotification[] = [];
  const notificationListeners = new Set<(n: ServerNotification) => void>();

  const rl = createInterface({ input: child.stdout! });
  rl.on("line", (line) => {
    if (!line.trim()) return;
    try {
      const msg = JSON.parse(line) as JsonRpcResponse & {
        method?: string;
        params?: unknown;
      };
      if (typeof msg.id === "number") {
        const p = pending.get(msg.id);
        if (!p) return;
        clearTimeout(p.timer);
        pending.delete(msg.id);
        p.resolve(msg);
      } else if (typeof msg.method === "string") {
        const entry: ServerNotification = { method: msg.method, params: msg.params };
        notifications.push(entry);
        for (const l of notificationListeners) l(entry);
      }
    } catch {
      // non-JSON stdout line — ignore
    }
  });

  let nextId = 0;

  function request<T = unknown>(
    method: string,
    params?: unknown,
    timeoutMs = requestTimeoutMs,
  ): Promise<JsonRpcResponse & { result?: T }> {
    if (terminated) {
      return Promise.reject(
        terminationError ??
          new Error(`MCP server has terminated before request ${method}${stderrSuffix()}`),
      );
    }
    const id = nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(
          new Error(
            `MCP request ${method} (id=${id}) timed out after ${timeoutMs}ms${stderrSuffix()}`,
          ),
        );
      }, timeoutMs);
      timer.unref?.();
      pending.set(id, {
        method,
        resolve: resolve as (msg: JsonRpcResponse) => void,
        reject,
        timer,
      });
      child.stdin!.write(
        JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n",
      );
    });
  }

  function notify(method: string, params?: unknown): void {
    if (terminated) return;
    child.stdin!.write(JSON.stringify({ jsonrpc: "2.0", method, params }) + "\n");
  }

  let init: JsonRpcResponse & {
    result?: { instructions?: string; capabilities?: Record<string, unknown> };
  };
  try {
    init = await request<{
      instructions?: string;
      capabilities?: Record<string, unknown>;
    }>(
      "initialize",
      {
        protocolVersion: "2025-06-18",
        capabilities: {},
        clientInfo: { name: "vitest", version: "0" },
      },
      Math.max(requestTimeoutMs, DEFAULT_REQUEST_TIMEOUT_MS),
    );
  } catch (err) {
    // A server that fails (or hangs in) initialize would otherwise leak.
    child.kill("SIGKILL");
    throw err;
  }
  notify("notifications/initialized");

  return {
    request,
    notify,
    get nextRequestId() {
      return nextId;
    },
    child,
    instructions: init.result?.instructions ?? "",
    capabilities: init.result?.capabilities ?? {},
    get stderr() {
      return stderrBuffer;
    },
    get notifications() {
      return notifications;
    },
    onNotification(listener) {
      notificationListeners.add(listener);
      return () => notificationListeners.delete(listener);
    },
    async close() {
      if (closed) return;
      try {
        child.stdin!.end();
      } catch {
        // stdin may already be closed — fine.
      }
      const closedP = new Promise<void>((resolve) => {
        if (closed) return resolve();
        child.once("close", () => resolve());
      });
      // A server that ignores the stdin EOF must not hang the suite.
      let timer: NodeJS.Timeout | undefined;
      const timedOut = await Promise.race([
        closedP.then(() => false),
        new Promise<boolean>((resolve) => {
          timer = setTimeout(() => resolve(true), CLOSE_GRACE_MS);
        }),
      ]);
      clearTimeout(timer);
      if (timedOut) {
        child.kill("SIGKILL");
        await closedP;
      }
    },
  };
}
