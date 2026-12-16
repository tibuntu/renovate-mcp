import { minimatch } from "minimatch";
import { HOSTED_PLATFORMS, type HostedPlatform } from "./gitRemote.js";
import { PUBLIC_API_BASE, PUBLIC_HOST, parseHostTokens } from "./hostTokens.js";

/** The variable holding the write-scoped token. Never a read token: see `writeAccess`. */
export const WRITE_TOKEN_ENV = "RENOVATE_MCP_WRITE_TOKEN";
export const GIT_AUTHOR_ENV = "RENOVATE_MCP_GIT_AUTHOR";
const DEFAULT_GIT_AUTHOR = { name: "renovate-mcp", email: "renovate-mcp@noreply.invalid" };

/** Present only when `RENOVATE_MCP_WRITE_TOKEN` is set. `src/lib/repoPublish.ts` is the only reader of `token`. */
export interface WriteAccess {
  token: string;
  author: { name: string; email: string }; // RENOVATE_MCP_GIT_AUTHOR, `Name <email>`
}

export interface ServiceConfig {
  port: number; // RENOVATE_MCP_PORT, default 8080, 0..65535 (0 = OS picks; tests)
  authToken?: string; // RENOVATE_MCP_AUTH_TOKEN, trimmed; empty or whitespace-only counts as unset
  allowedRepos: string[]; // RENOVATE_MCP_ALLOWED_REPOS, default []
  allowedHosts?: string[]; // RENOVATE_MCP_ALLOWED_HOSTS; absent when unset
  allowedOrigins?: string[]; // RENOVATE_MCP_ALLOWED_ORIGINS; absent when unset
  maxConcurrentRuns: number; // default 2, positive integer
  maxConcurrentFetches: number; // default 4, positive integer
  platform: HostedPlatform; // RENOVATE_PLATFORM, one of HOSTED_PLATFORMS
  cloneBaseUrl: string; // https origin (+ path prefix), no trailing slash
  apiBaseUrl: string; // https API base of the home platform, no trailing slash
  write?: WriteAccess; // absent = read-only service, write_config not registered
}

type Env = Record<string, string | undefined>;
type Result<T> = { ok: true; value: T } | { ok: false; error: string };

function intVar(env: Env, name: string, def: number, min: number, max: number): Result<number> {
  const raw = env[name]?.trim();
  if (!raw) return { ok: true, value: def };
  const n = /^\d+$/.test(raw) ? Number(raw) : NaN;
  if (!Number.isSafeInteger(n) || n < min || n > max) {
    return { ok: false, error: `${name} must be an integer from ${min} to ${max}.` };
  }
  return { ok: true, value: n };
}

/** A JSON array of non-empty strings, or undefined when the variable is unset/blank. Errors never echo the value. */
function listVar(env: Env, name: string): Result<string[] | undefined> {
  const raw = env[name]?.trim();
  if (!raw) return { ok: true, value: undefined };
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { ok: false, error: `${name} is not valid JSON; expected an array of strings.` };
  }
  if (!Array.isArray(parsed) || !parsed.every((s) => typeof s === "string" && s.length > 0)) {
    return { ok: false, error: `${name} must be a JSON array of non-empty strings.` };
  }
  return { ok: true, value: parsed as string[] };
}

export function loadServiceConfig(
  env: Env = process.env,
): { ok: true; config: ServiceConfig } | { ok: false; error: string } {
  const platform = env.RENOVATE_PLATFORM?.trim();
  if (!platform || !(HOSTED_PLATFORMS as readonly string[]).includes(platform)) {
    return {
      ok: false,
      error: `RENOVATE_PLATFORM must be one of ${HOSTED_PLATFORMS.join(", ")}; got ${platform ? JSON.stringify(platform) : "nothing"}.`,
    };
  }

  const authToken = env.RENOVATE_MCP_AUTH_TOKEN?.trim() || undefined;
  if (!authToken && env.RENOVATE_MCP_ALLOW_UNAUTHENTICATED !== "true") {
    return {
      ok: false,
      error:
        "Set RENOVATE_MCP_AUTH_TOKEN, or RENOVATE_MCP_ALLOW_UNAUTHENTICATED=true when an authenticating proxy sits in front.",
    };
  }

  const port = intVar(env, "RENOVATE_MCP_PORT", 8080, 0, 65535);
  if (!port.ok) return port;
  const runs = intVar(env, "RENOVATE_MCP_MAX_CONCURRENT_RUNS", 2, 1, Number.MAX_SAFE_INTEGER);
  if (!runs.ok) return runs;
  const fetches = intVar(env, "RENOVATE_MCP_MAX_CONCURRENT_FETCHES", 4, 1, Number.MAX_SAFE_INTEGER);
  if (!fetches.ok) return fetches;

  const repos = listVar(env, "RENOVATE_MCP_ALLOWED_REPOS");
  if (!repos.ok) return repos;
  const hosts = listVar(env, "RENOVATE_MCP_ALLOWED_HOSTS");
  if (!hosts.ok) return hosts;
  const origins = listVar(env, "RENOVATE_MCP_ALLOWED_ORIGINS");
  if (!origins.ok) return origins;

  const tokens = parseHostTokens(env);
  if (!tokens.ok) return tokens;

  const endpoint = env.RENOVATE_ENDPOINT?.trim() || undefined;
  const clone = cloneBaseUrl(platform as HostedPlatform, endpoint);
  if (!clone) {
    return { ok: false, error: "RENOVATE_ENDPOINT must be an https:// URL." };
  }

  const write = writeAccess(env, tokens.entries.map((e) => e.tokenEnv));
  if (!write.ok) return write;

  const config: ServiceConfig = {
    port: port.value,
    allowedRepos: repos.value ?? [],
    maxConcurrentRuns: runs.value,
    maxConcurrentFetches: fetches.value,
    platform: platform as HostedPlatform,
    cloneBaseUrl: clone,
    apiBaseUrl: apiBaseUrl(platform as HostedPlatform, endpoint),
  };
  if (write.value) config.write = write.value;
  if (authToken) config.authToken = authToken;
  if (hosts.value) config.allowedHosts = hosts.value;
  if (origins.value) config.allowedOrigins = origins.value;
  return { ok: true, config };
}

/**
 * The optional write-scoped credential. A read-only deployment holds nothing
 * that can push, so the token is its own variable and is refused when it is
 * also what a read path would send: a read token must never double as the
 * write token. Errors name variables, never values.
 */
function writeAccess(env: Env, hostTokenVars: string[]): Result<WriteAccess | undefined> {
  const token = env[WRITE_TOKEN_ENV]?.trim() || undefined;
  if (hostTokenVars.includes(WRITE_TOKEN_ENV)) {
    return { ok: false, error: `RENOVATE_MCP_HOST_TOKENS must not name ${WRITE_TOKEN_ENV}: the write token is never used to read.` };
  }
  if (!token) return { ok: true, value: undefined };
  // Every other variable, not a list of known ones: children inherit the whole environment, so the
  // token under any name (GH_TOKEN, inside RENOVATE_HOST_RULES) would reach a read path.
  // Contained counts too (a JSON variable), but only for a token long enough not to match by accident.
  const holds = (value: string) => value.trim() === token || (token.length >= 16 && value.includes(token));
  const same = Object.keys(env).find((name) => name !== WRITE_TOKEN_ENV && holds(env[name] ?? ""));
  if (same) {
    return {
      ok: false,
      error: `The value of ${WRITE_TOKEN_ENV} is also set in ${same}. Use a separate token: one that reads or authenticates callers must not be able to push.`,
    };
  }
  const raw = env[GIT_AUTHOR_ENV]?.trim();
  if (!raw) return { ok: true, value: { token, author: DEFAULT_GIT_AUTHOR } };
  // git refuses `<`, `>` and newlines in an ident; the email is not checked further.
  const m = /^([^<>\n]+?)\s*<([^<>\s]+@[^<>\s]+)>$/.exec(raw);
  // git drops punctuation around a name and refuses one with nothing left.
  if (!m || !/[\p{L}\p{N}]/u.test(m[1]!)) return { ok: false, error: `${GIT_AUTHOR_ENV} must look like \`Name <email@example.com>\`.` };
  return { ok: true, value: { token, author: { name: m[1]!, email: m[2]! } } };
}

/** Empty list allows nothing; `["**"]` allows everything. Negation and comments are literal, not special. */
export function repoAllowed(allowedRepos: string[], repo: string): boolean {
  return allowedRepos.some((p) =>
    minimatch(repo, p, { dot: true, nocase: true, nonegate: true, nocomment: true }),
  );
}

/** https origin (+ path prefix) to clone from; null when the endpoint is not a usable https URL. Never carries credentials. */
export function cloneBaseUrl(platform: HostedPlatform, endpoint?: string): string | null {
  const pub = PUBLIC_HOST[platform];
  if (!endpoint) return `https://${pub}`;
  let url: URL;
  try {
    url = new URL(endpoint);
  } catch {
    return null;
  }
  if (url.protocol !== "https:") return null;
  if (url.hostname === `api.${pub}`) return `https://${pub}`;
  const prefix = url.pathname.replace(/\/+$/, "").replace(/\/api\/v\d+$/, "").replace(/\/+$/, "");
  return `https://${url.host}${prefix}`;
}

/**
 * https API base of the home platform, no trailing slash, rebuilt from the
 * parsed endpoint so credentials, a query or a fragment in `RENOVATE_ENDPOINT`
 * never reach a request or an error message. Gitea and Forgejo get `/api/v1`
 * appended when the endpoint is the bare host, as Renovate does.
 */
export function apiBaseUrl(platform: HostedPlatform, endpoint?: string): string {
  if (!endpoint) return PUBLIC_API_BASE[platform];
  const url = new URL(endpoint); // parsed and held to https by cloneBaseUrl before this runs
  let pathname = url.pathname.replace(/\/+$/, "");
  if (platform === "gitea" || platform === "forgejo") pathname = `${pathname.replace(/\/api\/v1$/, "")}/api/v1`;
  return `https://${url.host}${pathname}`;
}

export interface Limiter {
  readonly max: number;
  tryAcquire(): (() => void) | null;
}

export function createLimiter(max: number): Limiter {
  let inUse = 0;
  return {
    max,
    tryAcquire() {
      if (inUse >= max) return null;
      inUse++;
      let released = false;
      return () => {
        if (released) return;
        released = true;
        inUse--;
      };
    },
  };
}
