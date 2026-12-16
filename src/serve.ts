import { createHash, timingSafeEqual } from "node:crypto";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { createMcpHandler, hostHeaderValidationResponse } from "@modelcontextprotocol/server";
import { buildServer } from "./server.js";
import { REPORT_JSON_MAX_BYTES } from "./lib/inputLimits.js";
import { logError } from "./lib/log.js";
import { formatMissingBinaryError, gitBin, installExitHooks, run } from "./lib/renovateCli.js";
import { gitVersionError } from "./lib/repoFetch.js";
import type { ServerMode } from "./lib/serverMode.js";
import { createLimiter, loadServiceConfig, WRITE_TOKEN_ENV, type ServiceConfig } from "./lib/serviceConfig.js";
import { checkSetup } from "./lib/setupCheck.js";

export const SERVICE_BODY_MAX_BYTES = 2 * REPORT_JSON_MAX_BYTES + 1_048_576; // dry_run_diff carries two reports

const sha256 = (s: string) => createHash("sha256").update(s).digest();

function bearerMatches(header: string | undefined, token: string): boolean {
  const m = /^Bearer (.+)$/i.exec(header ?? "");
  return m !== null && timingSafeEqual(sha256(m[1]!), sha256(token));
}

/** Host, Origin and bearer checks for `/mcp`; a Response refuses the request, undefined lets it through. */
function refuse(request: Request, config: ServiceConfig): Response | undefined {
  if (config.allowedHosts) {
    const res = hostHeaderValidationResponse(request, config.allowedHosts);
    if (res) return res;
  }
  const origin = request.headers.get("origin");
  if (config.allowedOrigins && origin !== null && !config.allowedOrigins.includes(origin)) {
    return new Response("Origin not allowed\n", { status: 403 });
  }
  if (config.authToken && !bearerMatches(request.headers.get("authorization") ?? undefined, config.authToken)) {
    return new Response("Unauthorized\n", { status: 401, headers: { "WWW-Authenticate": "Bearer" } });
  }
  return undefined;
}

/** node:http → web Request; the signal aborts when the client goes away before the response ends. */
function toWebRequest(req: http.IncomingMessage, res: http.ServerResponse): Request {
  const controller = new AbortController();
  res.once("close", () => {
    if (!res.writableFinished) controller.abort();
  });
  const headers = new Headers();
  for (let i = 0; i < req.rawHeaders.length; i += 2) headers.append(req.rawHeaders[i]!, req.rawHeaders[i + 1]!);
  const hasBody = req.method !== "GET" && req.method !== "HEAD";
  // ponytail: fixed base URL; the SDK routes on headers and body, and the Host header stays in `headers`.
  return new Request(new URL(req.url ?? "/", "http://localhost"), {
    method: req.method,
    headers,
    body: hasBody ? (Readable.toWeb(req) as ReadableStream<Uint8Array>) : undefined,
    duplex: "half",
    signal: controller.signal,
  } as RequestInit);
}

async function send(res: http.ServerResponse, response: Response): Promise<void> {
  res.writeHead(response.status, [...response.headers.entries()].flat());
  if (!response.body) {
    res.end();
    return;
  }
  await pipeline(Readable.fromWeb(response.body as import("node:stream/web").ReadableStream), res);
}

export async function serve(): Promise<void> {
  const loaded = loadServiceConfig();
  if (!loaded.ok) {
    logError(loaded.error);
    process.exitCode = 1;
    return;
  }
  const { config } = loaded;
  // The write token now lives in `config.write` only: no worker thread and no child inherits it.
  delete process.env[WRITE_TOKEN_ENV];

  const setup = await checkSetup();
  for (const status of [setup.renovate, setup.renovateConfigValidator]) {
    if (!status.found) {
      logError(formatMissingBinaryError(status.tool, new Error(status.error)));
      process.exitCode = 1;
      return;
    }
  }

  let gitVersion: string;
  try {
    const out = await run(gitBin(), ["--version"]);
    if (out.exitCode !== 0) throw new Error(`\`git --version\` exited with code ${out.exitCode}`);
    gitVersion = /git version (\S+)/.exec(out.stdout)?.[1] ?? out.stdout.trim();
  } catch (err) {
    logError(formatMissingBinaryError("git", err as Error));
    process.exitCode = 1;
    return;
  }
  const tooOld = gitVersionError(gitVersion);
  if (tooOld) {
    logError(tooOld);
    process.exitCode = 1;
    return;
  }

  const mode: ServerMode = {
    kind: "service",
    service: {
      config,
      fetches: createLimiter(config.maxConcurrentFetches),
      runs: createLimiter(config.maxConcurrentRuns),
      gitVersion,
    },
  };
  installExitHooks();
  const handler = createMcpHandler(() => buildServer(mode, setup), {
    maxRequestBodySize: SERVICE_BODY_MAX_BYTES,
  });

  const server = http.createServer(async (req, res) => {
    try {
      const pathname = new URL(req.url ?? "/", "http://localhost").pathname;
      if (req.method === "GET" && (pathname === "/healthz" || pathname === "/readyz")) {
        res.writeHead(200, { "content-type": "text/plain" }).end("ok\n");
        return;
      }
      if (pathname !== "/mcp") {
        res.writeHead(404, { "content-type": "text/plain" }).end("Not found\n");
        return;
      }
      const request = toWebRequest(req, res);
      await send(res, refuse(request, config) ?? (await handler.fetch(request)));
    } catch (err) {
      if (res.headersSent) {
        res.destroy();
        return;
      }
      logError("HTTP request failed", err);
      res.writeHead(500, { "content-type": "text/plain" }).end("Internal server error\n");
    }
  });
  server.listen(config.port, () => {
    const { port } = server.address() as AddressInfo;
    process.stderr.write(`[renovate-mcp] service listening on port ${port}\n`);
  });
}
