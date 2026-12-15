import { minimatch } from "minimatch";
import { HOSTED_PLATFORMS, type HostedPlatform } from "./gitRemote.js";
import { PUBLIC_HOST, parseHostTokens } from "./hostTokens.js";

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

  const config: ServiceConfig = {
    port: port.value,
    allowedRepos: repos.value ?? [],
    maxConcurrentRuns: runs.value,
    maxConcurrentFetches: fetches.value,
    platform: platform as HostedPlatform,
    cloneBaseUrl: clone,
  };
  if (authToken) config.authToken = authToken;
  if (hosts.value) config.allowedHosts = hosts.value;
  if (origins.value) config.allowedOrigins = origins.value;
  return { ok: true, config };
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
