import { minimatch } from "minimatch";
import { HOSTED_PLATFORMS, type HostedPlatform } from "./gitRemote.js";
import { PUBLIC_API_BASE, PUBLIC_HOST, parseHostTokens } from "./hostTokens.js";
import { REPORT_JSON_MAX_BYTES } from "./inputLimits.js";

/** The variable holding the write-scoped token. Never a read token: see `writeAccess`. */
export const WRITE_TOKEN_ENV = "RENOVATE_MCP_WRITE_TOKEN";
export const GIT_AUTHOR_ENV = "RENOVATE_MCP_GIT_AUTHOR";
const DEFAULT_GIT_AUTHOR = { name: "renovate-mcp", email: "renovate-mcp@noreply.invalid" };

/** Present only when `RENOVATE_MCP_WRITE_TOKEN` is set. `src/lib/repoPublish.ts` is the only reader of `token`. */
export interface WriteAccess {
  token: string;
  author: { name: string; email: string }; // RENOVATE_MCP_GIT_AUTHOR, `Name <email>`
}

/** OAuth for hosted connectors (ADR-0014). Present only when `RENOVATE_MCP_OAUTH_PROVIDER` is set. */
export const OAUTH_CLIENT_SECRET_ENV = "RENOVATE_MCP_OAUTH_CLIENT_SECRET";
export const OAUTH_SIGNING_KEY_ENV = "RENOVATE_MCP_OAUTH_SIGNING_KEY";
export const OAUTH_SIGNING_KEY_MIN_CHARS = 32;

export type OAuthProvider =
  | { kind: "oidc"; issuer: string } // RENOVATE_MCP_OAUTH_ISSUER, exactly as the IdP spells it
  | { kind: "github"; authorizeUrl: string; tokenUrl: string; userUrl: string }; // from the home platform

export interface OAuthConfig {
  publicUrl: string; // RENOVATE_MCP_PUBLIC_URL, an https origin, no trailing slash
  provider: OAuthProvider; // RENOVATE_MCP_OAUTH_PROVIDER: oidc | github
  clientId: string; // RENOVATE_MCP_OAUTH_CLIENT_ID, the service's client at the upstream
  clientSecret: string; // RENOVATE_MCP_OAUTH_CLIENT_SECRET
  signingKey: string; // RENOVATE_MCP_OAUTH_SIGNING_KEY, at least 32 characters
  allowedUsers: string[]; // RENOVATE_MCP_OAUTH_ALLOWED_USERS, glob patterns, non-empty
  redirectUris: string[]; // RENOVATE_MCP_OAUTH_REDIRECT_URIS, the connector callbacks allowed to register, non-empty
}

export interface ServiceConfig {
  port: number; // RENOVATE_MCP_PORT, default 8080, 0..65535 (0 = OS picks; tests)
  authToken?: string; // RENOVATE_MCP_AUTH_TOKEN, trimmed; empty or whitespace-only counts as unset
  allowedRepos: string[]; // RENOVATE_MCP_ALLOWED_REPOS, default []
  allowedHosts?: string[]; // RENOVATE_MCP_ALLOWED_HOSTS; absent when unset
  allowedOrigins?: string[]; // RENOVATE_MCP_ALLOWED_ORIGINS; absent when unset
  maxConcurrentRuns: number; // default 2, positive integer
  maxConcurrentFetches: number; // default 4, positive integer
  maxReportBytes: number; // default 64,000: a dry_run result over it is narrowed (ADR-0014)
  platform: HostedPlatform; // RENOVATE_PLATFORM, one of HOSTED_PLATFORMS
  cloneBaseUrl: string; // https origin (+ path prefix), no trailing slash
  apiBaseUrl: string; // https API base of the home platform, no trailing slash
  write?: WriteAccess; // absent = read-only service, write_config not registered
  oauth?: OAuthConfig; // absent = header-based bearer token only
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
  const oauthWanted = Boolean(env.RENOVATE_MCP_OAUTH_PROVIDER?.trim());
  if (oauthWanted && env.RENOVATE_MCP_ALLOW_UNAUTHENTICATED === "true") {
    return {
      ok: false,
      error: "RENOVATE_MCP_ALLOW_UNAUTHENTICATED=true contradicts RENOVATE_MCP_OAUTH_PROVIDER; unset one of them.",
    };
  }
  if (!authToken && !oauthWanted && env.RENOVATE_MCP_ALLOW_UNAUTHENTICATED !== "true") {
    return {
      ok: false,
      error:
        "Set RENOVATE_MCP_AUTH_TOKEN or RENOVATE_MCP_OAUTH_PROVIDER, or RENOVATE_MCP_ALLOW_UNAUTHENTICATED=true when an authenticating proxy sits in front.",
    };
  }

  const port = intVar(env, "RENOVATE_MCP_PORT", 8080, 0, 65535);
  if (!port.ok) return port;
  const runs = intVar(env, "RENOVATE_MCP_MAX_CONCURRENT_RUNS", 2, 1, Number.MAX_SAFE_INTEGER);
  if (!runs.ok) return runs;
  const fetches = intVar(env, "RENOVATE_MCP_MAX_CONCURRENT_FETCHES", 4, 1, Number.MAX_SAFE_INTEGER);
  if (!fetches.ok) return fetches;
  const reportBytes = intVar(env, "RENOVATE_MCP_MAX_REPORT_BYTES", 64_000, 4_096, REPORT_JSON_MAX_BYTES);
  if (!reportBytes.ok) return reportBytes;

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

  const oauth = oauthConfig(env, platform as HostedPlatform, clone, apiBaseUrl(platform as HostedPlatform, endpoint));
  if (!oauth.ok) return oauth;

  const config: ServiceConfig = {
    port: port.value,
    allowedRepos: repos.value ?? [],
    maxConcurrentRuns: runs.value,
    maxConcurrentFetches: fetches.value,
    maxReportBytes: reportBytes.value,
    platform: platform as HostedPlatform,
    cloneBaseUrl: clone,
    apiBaseUrl: apiBaseUrl(platform as HostedPlatform, endpoint),
  };
  if (write.value) config.write = write.value;
  if (oauth.value) config.oauth = oauth.value;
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

/** An https origin, or undefined. Credentials, a path, a query or a fragment make it unusable. */
function httpsOrigin(raw: string | undefined): string | undefined {
  const url = raw ? URL.parse(raw) : null;
  if (!url || url.protocol !== "https:" || url.username || url.password || url.search || url.hash) return undefined;
  if (url.pathname !== "/") return undefined;
  return url.origin;
}

const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);
export const REDIRECT_URI_MAX_CHARS = 512;

/** A redirect URI a connector may register: https, or http on a loopback host (RFC 8252); no credentials or fragment. */
export function usableRedirectUri(raw: string): boolean {
  if (raw.length > REDIRECT_URI_MAX_CHARS) return false;
  const url = URL.parse(raw);
  if (!url || url.username || url.password || url.hash || raw.includes("#")) return false;
  return url.protocol === "https:" || (url.protocol === "http:" && LOOPBACK_HOSTS.has(url.hostname));
}

/**
 * Whether `uri` is on the operator's list. Exact match after URL
 * normalisation, except that a loopback http entry matches any port, as
 * RFC 8252 section 7.3 asks of native-app redirects.
 */
export function redirectUriAllowed(allowed: string[], uri: string): boolean {
  const u = URL.parse(uri);
  if (!u || !usableRedirectUri(uri)) return false;
  const loopback = u.protocol === "http:" && LOOPBACK_HOSTS.has(u.hostname);
  return allowed.some((entry) => {
    const a = URL.parse(entry);
    if (!a) return false;
    if (!loopback) return a.href === u.href;
    return a.protocol === u.protocol && a.hostname === u.hostname && a.pathname === u.pathname && a.search === u.search;
  });
}

/**
 * The OAuth settings, or undefined when `RENOVATE_MCP_OAUTH_PROVIDER` is
 * unset. Fail closed: every part is required, the lists must not be empty,
 * and errors name variables, never values.
 */
function oauthConfig(env: Env, platform: HostedPlatform, clone: string, api: string): Result<OAuthConfig | undefined> {
  const kind = env.RENOVATE_MCP_OAUTH_PROVIDER?.trim();
  if (!kind) return { ok: true, value: undefined };
  if (kind !== "oidc" && kind !== "github") {
    return { ok: false, error: "RENOVATE_MCP_OAUTH_PROVIDER must be oidc or github." };
  }
  const publicUrl = httpsOrigin(env.RENOVATE_MCP_PUBLIC_URL?.trim());
  if (!publicUrl) {
    return { ok: false, error: "RENOVATE_MCP_PUBLIC_URL must be the service's https:// origin (no path) when OAuth is on." };
  }

  let provider: OAuthProvider;
  if (kind === "oidc") {
    const issuer = env.RENOVATE_MCP_OAUTH_ISSUER?.trim();
    const url = issuer ? URL.parse(issuer) : null;
    if (!issuer || !url || url.protocol !== "https:" || url.username || url.password || url.search || url.hash) {
      return { ok: false, error: "RENOVATE_MCP_OAUTH_ISSUER must be an https:// URL without query or fragment." };
    }
    provider = { kind, issuer };
  } else {
    if (platform !== "github") {
      return { ok: false, error: "RENOVATE_MCP_OAUTH_PROVIDER=github needs RENOVATE_PLATFORM=github; use oidc for other platforms." };
    }
    provider = {
      kind,
      authorizeUrl: `${clone}/login/oauth/authorize`,
      tokenUrl: `${clone}/login/oauth/access_token`,
      userUrl: `${api}/user`,
    };
  }

  const clientId = env.RENOVATE_MCP_OAUTH_CLIENT_ID?.trim();
  if (!clientId) return { ok: false, error: "Set RENOVATE_MCP_OAUTH_CLIENT_ID when OAuth is on." };
  const clientSecret = env[OAUTH_CLIENT_SECRET_ENV]?.trim();
  if (!clientSecret) return { ok: false, error: `Set ${OAUTH_CLIENT_SECRET_ENV} when OAuth is on.` };
  const signingKey = env[OAUTH_SIGNING_KEY_ENV]?.trim();
  if (!signingKey || signingKey.length < OAUTH_SIGNING_KEY_MIN_CHARS) {
    return { ok: false, error: `${OAUTH_SIGNING_KEY_ENV} must be at least ${OAUTH_SIGNING_KEY_MIN_CHARS} characters when OAuth is on.` };
  }
  if (signingKey === clientSecret || signingKey === env.RENOVATE_MCP_AUTH_TOKEN?.trim()) {
    return { ok: false, error: `${OAUTH_SIGNING_KEY_ENV} must be its own secret, not the value of another variable.` };
  }

  const users = listVar(env, "RENOVATE_MCP_OAUTH_ALLOWED_USERS");
  if (!users.ok) return users;
  if (!users.value?.length) {
    return { ok: false, error: "RENOVATE_MCP_OAUTH_ALLOWED_USERS must list who may sign in (`[\"**\"]` for everyone the provider lets through)." };
  }
  const redirects = listVar(env, "RENOVATE_MCP_OAUTH_REDIRECT_URIS");
  if (!redirects.ok) return redirects;
  if (!redirects.value?.length) {
    return { ok: false, error: "RENOVATE_MCP_OAUTH_REDIRECT_URIS must list the connector callback URLs that may register." };
  }
  if (!redirects.value.every(usableRedirectUri)) {
    return {
      ok: false,
      error: `RENOVATE_MCP_OAUTH_REDIRECT_URIS entries must be https:// URLs, or http:// on a loopback host, without a fragment and at most ${REDIRECT_URI_MAX_CHARS} characters.`,
    };
  }

  return {
    ok: true,
    value: { publicUrl, provider, clientId, clientSecret, signingKey, allowedUsers: users.value, redirectUris: redirects.value },
  };
}

/** Whether one of a signed-in caller's names matches `RENOVATE_MCP_OAUTH_ALLOWED_USERS`; the same glob rules as the repository allowlist. */
export function userAllowed(allowedUsers: string[], names: string[]): boolean {
  return names.some((n) => repoAllowed(allowedUsers, n));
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
