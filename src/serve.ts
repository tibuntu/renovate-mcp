import { timingSafeEqual } from "node:crypto";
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
import { createOAuthServer, OAUTH_CORS_PATHS, type OAuthServer } from "./lib/oauthServer.js";
import {
  createLimiter,
  loadServiceConfig,
  OAUTH_CLIENT_SECRET_ENV,
  OAUTH_SIGNING_KEY_ENV,
  WRITE_TOKEN_ENV,
  type ServiceConfig,
} from "./lib/serviceConfig.js";
import { checkSetup } from "./lib/setupCheck.js";

export const SERVICE_BODY_MAX_BYTES = 2 * REPORT_JSON_MAX_BYTES + 1_048_576; // dry_run_diff carries two reports

/**
 * Constant-time equality for secrets of any length: both sides are copied into
 * zero-filled buffers of the longer length, so `timingSafeEqual` always runs
 * over the same number of bytes and the length check comes after it.
 */
function secretEquals(given: string, expected: string): boolean {
  const a = Buffer.from(given, "utf8");
  const b = Buffer.from(expected, "utf8");
  const len = Math.max(a.length, b.length, 1);
  const pa = Buffer.alloc(len);
  const pb = Buffer.alloc(len);
  a.copy(pa);
  b.copy(pb);
  return timingSafeEqual(pa, pb) && a.length === b.length;
}

function bearerMatches(header: string | undefined, token: string): boolean {
  const m = /^Bearer (.+)$/i.exec(header ?? "");
  return m !== null && secretEquals(m[1]!, token);
}

/**
 * Host and Origin checks for every path but the health endpoints, then the
 * bearer check for `/mcp`: the static token or, with OAuth, an access token
 * the service issued. A Response refuses the request, undefined lets it through.
 */
function refuse(request: Request, pathname: string, config: ServiceConfig, oauth: OAuthServer | undefined): Response | undefined {
  if (config.allowedHosts) {
    const res = hostHeaderValidationResponse(request, config.allowedHosts);
    if (res) return res;
  }
  const origin = request.headers.get("origin");
  if (config.allowedOrigins && origin !== null && !config.allowedOrigins.includes(origin)) {
    return new Response("Origin not allowed\n", { status: 403 });
  }
  // A CORS preflight carries no credentials; it is answered without a bearer check.
  if (pathname !== "/mcp" || request.method === "OPTIONS" || (!config.authToken && !oauth)) return undefined;
  const authorization = request.headers.get("authorization");
  if (config.authToken && bearerMatches(authorization ?? undefined, config.authToken)) return undefined;
  if (oauth?.verify(authorization)) return undefined;
  const challenge = oauth ? oauth.challenge(authorization !== null) : "Bearer";
  return new Response("Unauthorized\n", { status: 401, headers: { "WWW-Authenticate": challenge } });
}

const CORS_PREFLIGHT = {
  "access-control-allow-methods": "GET, POST, DELETE, OPTIONS",
  "access-control-allow-headers": "Authorization, Content-Type, Accept, Mcp-Session-Id, Mcp-Protocol-Version, Last-Event-ID",
  "access-control-max-age": "600",
};

/** CORS for a browser-based client: only for an origin on RENOVATE_MCP_ALLOWED_ORIGINS, never with credentials. */
function corsHeaders(request: Request, pathname: string, config: ServiceConfig): Record<string, string> {
  const origin = request.headers.get("origin");
  if (origin === null || !config.allowedOrigins?.includes(origin)) return {};
  if (pathname !== "/mcp" && !OAUTH_CORS_PATHS.has(pathname)) return {};
  return {
    "access-control-allow-origin": origin,
    "access-control-expose-headers": "Mcp-Session-Id, Mcp-Protocol-Version, WWW-Authenticate",
    vary: "Origin",
  };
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

async function send(res: http.ServerResponse, response: Response, extra: Record<string, string> = {}): Promise<void> {
  const headers = new Headers(response.headers);
  for (const [k, v] of Object.entries(extra)) headers.set(k, v);
  res.writeHead(response.status, [...headers.entries()].flat());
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
  // The write token and the OAuth secrets now live in `config` only: no worker thread and no child inherits them.
  delete process.env[WRITE_TOKEN_ENV];
  delete process.env[OAUTH_CLIENT_SECRET_ENV];
  delete process.env[OAUTH_SIGNING_KEY_ENV];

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

  const oauth = config.oauth ? createOAuthServer(config.oauth) : undefined;

  const server = http.createServer(async (req, res) => {
    try {
      const pathname = new URL(req.url ?? "/", "http://localhost").pathname;
      if (req.method === "GET" && (pathname === "/healthz" || pathname === "/readyz")) {
        res.writeHead(200, { "content-type": "text/plain" }).end("ok\n");
        return;
      }
      if (pathname !== "/mcp" && !oauth?.owns(pathname)) {
        res.writeHead(404, { "content-type": "text/plain" }).end("Not found\n");
        return;
      }
      const request = toWebRequest(req, res);
      const refused = refuse(request, pathname, config, oauth);
      const cors = refused?.status === 403 ? {} : corsHeaders(request, pathname, config);
      if (refused) {
        await send(res, refused, cors);
        return;
      }
      if (req.method === "OPTIONS") {
        await send(res, new Response(null, { status: 204 }), Object.keys(cors).length ? { ...cors, ...CORS_PREFLIGHT } : {});
        return;
      }
      await send(res, oauth?.owns(pathname) ? await oauth.handle(request, pathname) : await handler.fetch(request), cors);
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
