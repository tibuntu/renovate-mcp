import { discardBody, isRedirectResponse, readBody } from "./externalPresetFetcher.js";
import type { OAuthConfig } from "./serviceConfig.js";

/**
 * The upstream that signs a person in for the service's own OAuth flow
 * (ADR-0014): an OpenID Connect provider, or the home platform's OAuth app on
 * GitHub. The service is that upstream's confidential client. Only the
 * identity leaves this module; the upstream's tokens are dropped here.
 */
export interface UpstreamIdentity {
  sub: string; // stable id at the upstream: the OIDC `sub`, or the GitHub user id
  names: string[]; // what RENOVATE_MCP_OAUTH_ALLOWED_USERS is matched against
}

export interface AuthorizeParams {
  redirectUri: string;
  state: string;
  nonce: string;
  codeChallenge: string;
}

export interface ExchangeParams {
  code: string;
  redirectUri: string;
  codeVerifier: string;
  nonce: string;
}

export type UpstreamResult<T> = { ok: true; value: T } | { ok: false; error: string };

export interface Upstream {
  authorizeUrl(p: AuthorizeParams): Promise<UpstreamResult<string>>;
  exchange(p: ExchangeParams): Promise<UpstreamResult<UpstreamIdentity>>;
}

export const UPSTREAM_TIMEOUT_MS = 15_000;
const UPSTREAM_BODY_MAX_BYTES = 256 * 1024;
const CLOCK_SKEW_SECONDS = 60;

interface Discovery {
  authorizationEndpoint: string;
  tokenEndpoint: string;
  basicAuth: boolean;
}

/** One request to the upstream: https only, no redirect followed, capped answer, JSON or an error. Errors never carry the client secret. */
async function call(url: string, init: RequestInit, fetchImpl: typeof fetch): Promise<UpstreamResult<Record<string, unknown>>> {
  const where = URL.parse(url)?.host ?? "the identity provider";
  if (!/^https:\/\//i.test(url)) return { ok: false, error: `${where}: endpoint is not https.` };
  try {
    const res = await fetchImpl(url, {
      ...init,
      headers: { "User-Agent": "renovate-mcp", Accept: "application/json", ...init.headers },
      signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS),
      redirect: "manual",
    });
    if (isRedirectResponse(res)) {
      await discardBody(res);
      return { ok: false, error: `${where} answered with a redirect; it is not followed.` };
    }
    const { text, overflow } = await readBody(res, UPSTREAM_BODY_MAX_BYTES);
    let json: unknown;
    try {
      if (overflow) throw new Error("too large");
      json = JSON.parse(text);
    } catch {
      return { ok: false, error: `${where} answered HTTP ${res.status} with something other than JSON.` };
    }
    if (typeof json !== "object" || json === null || Array.isArray(json)) {
      return { ok: false, error: `${where} answered HTTP ${res.status} with unexpected JSON.` };
    }
    const body = json as Record<string, unknown>;
    if (!res.ok) {
      const code = typeof body.error === "string" ? body.error.slice(0, 100) : "";
      return { ok: false, error: `${where} answered HTTP ${res.status}${code ? ` (${code})` : ""}.` };
    }
    return { ok: true, value: body };
  } catch (e) {
    const err = e as Error;
    if (err.name === "AbortError" || err.name === "TimeoutError") {
      return { ok: false, error: `${where} did not answer within ${UPSTREAM_TIMEOUT_MS / 1000} s.` };
    }
    return { ok: false, error: `${where}: network error: ${err.message}` };
  }
}

const isHttps = (v: unknown): v is string => typeof v === "string" && URL.parse(v)?.protocol === "https:";

/** The payload of a JWT, unverified. See `oidcIdentity` for why that is enough here. */
function jwtPayload(token: unknown): Record<string, unknown> | undefined {
  if (typeof token !== "string") return undefined;
  const parts = token.split(".");
  if (parts.length !== 3) return undefined;
  try {
    const payload: unknown = JSON.parse(Buffer.from(parts[1]!, "base64url").toString("utf8"));
    return typeof payload === "object" && payload !== null && !Array.isArray(payload) ? (payload as Record<string, unknown>) : undefined;
  } catch {
    return undefined;
  }
}

/**
 * The identity in an ID token. The token comes straight from the provider's
 * token endpoint over TLS, which OpenID Connect Core 3.1.3.7 (6) allows in
 * place of checking the signature. The claims that bind it to this sign-in
 * are still checked: issuer, audience, authorized party, expiry and nonce.
 * `email` counts as a name only when the provider says it is verified.
 */
export function oidcIdentity(
  idToken: unknown,
  expect: { issuer: string; clientId: string; nonce: string },
  nowSeconds: number,
): UpstreamResult<UpstreamIdentity> {
  const c = jwtPayload(idToken);
  if (!c) return { ok: false, error: "The token response carried no readable ID token." };
  if (c.iss !== expect.issuer) return { ok: false, error: "The ID token names another issuer." };
  const aud = Array.isArray(c.aud) ? c.aud : [c.aud];
  if (!aud.includes(expect.clientId)) return { ok: false, error: "The ID token is for another client." };
  if (aud.length > 1 && c.azp !== undefined && c.azp !== expect.clientId) return { ok: false, error: "The ID token is for another client." };
  if (typeof c.exp !== "number" || c.exp + CLOCK_SKEW_SECONDS <= nowSeconds) return { ok: false, error: "The ID token has expired." };
  if (c.nonce !== expect.nonce) return { ok: false, error: "The ID token's nonce does not match this sign-in." };
  if (typeof c.sub !== "string" || !c.sub) return { ok: false, error: "The ID token has no subject." };
  const names = [c.sub];
  if (typeof c.email === "string" && c.email && (c.email_verified === true || c.email_verified === "true")) names.push(c.email);
  return { ok: true, value: { sub: c.sub, names } };
}

function oidcUpstream(config: OAuthConfig & { provider: { kind: "oidc" } }, fetchImpl: typeof fetch, now: () => number): Upstream {
  const { issuer } = config.provider;
  let discovered: Discovery | undefined;

  // Cached once it succeeds; a failure is retried on the next sign-in, so an IdP outage never blocks startup or the header path.
  async function discover(): Promise<UpstreamResult<Discovery>> {
    if (discovered) return { ok: true, value: discovered };
    const res = await call(`${issuer.replace(/\/+$/, "")}/.well-known/openid-configuration`, { method: "GET" }, fetchImpl);
    if (!res.ok) return res;
    const d = res.value;
    if (d.issuer !== issuer) return { ok: false, error: "The discovery document names another issuer than RENOVATE_MCP_OAUTH_ISSUER." };
    if (!isHttps(d.authorization_endpoint) || !isHttps(d.token_endpoint)) {
      return { ok: false, error: "The discovery document lacks https authorization and token endpoints." };
    }
    const methods = Array.isArray(d.token_endpoint_auth_methods_supported) ? d.token_endpoint_auth_methods_supported : ["client_secret_basic"];
    if (!methods.includes("client_secret_basic") && !methods.includes("client_secret_post")) {
      return { ok: false, error: "The provider supports neither client_secret_basic nor client_secret_post." };
    }
    discovered = {
      authorizationEndpoint: d.authorization_endpoint,
      tokenEndpoint: d.token_endpoint,
      basicAuth: methods.includes("client_secret_basic"),
    };
    return { ok: true, value: discovered };
  }

  return {
    async authorizeUrl(p) {
      const d = await discover();
      if (!d.ok) return d;
      const url = new URL(d.value.authorizationEndpoint);
      url.searchParams.set("response_type", "code");
      url.searchParams.set("client_id", config.clientId);
      url.searchParams.set("redirect_uri", p.redirectUri);
      url.searchParams.set("scope", "openid email profile");
      url.searchParams.set("state", p.state);
      url.searchParams.set("nonce", p.nonce);
      url.searchParams.set("code_challenge", p.codeChallenge);
      url.searchParams.set("code_challenge_method", "S256");
      return { ok: true, value: url.href };
    },
    async exchange(p) {
      const d = await discover();
      if (!d.ok) return d;
      const form = new URLSearchParams({ grant_type: "authorization_code", code: p.code, redirect_uri: p.redirectUri, code_verifier: p.codeVerifier });
      const headers: Record<string, string> = { "Content-Type": "application/x-www-form-urlencoded" };
      if (d.value.basicAuth) {
        // RFC 6749 2.3.1: both parts form-encoded before Basic.
        const enc = (s: string) => encodeURIComponent(s).replace(/%20/g, "+");
        headers.Authorization = `Basic ${Buffer.from(`${enc(config.clientId)}:${enc(config.clientSecret)}`).toString("base64")}`;
      } else {
        form.set("client_id", config.clientId);
        form.set("client_secret", config.clientSecret);
      }
      const res = await call(d.value.tokenEndpoint, { method: "POST", headers, body: form.toString() }, fetchImpl);
      if (!res.ok) return res;
      return oidcIdentity(res.value.id_token, { issuer, clientId: config.clientId, nonce: p.nonce }, Math.floor(now() / 1000));
    },
  };
}

function githubUpstream(config: OAuthConfig & { provider: { kind: "github" } }, fetchImpl: typeof fetch): Upstream {
  const { authorizeUrl, tokenUrl, userUrl } = config.provider;
  return {
    async authorizeUrl(p) {
      const url = new URL(authorizeUrl);
      url.searchParams.set("client_id", config.clientId);
      url.searchParams.set("redirect_uri", p.redirectUri);
      url.searchParams.set("state", p.state);
      url.searchParams.set("code_challenge", p.codeChallenge);
      url.searchParams.set("code_challenge_method", "S256");
      url.searchParams.set("allow_signup", "false");
      return { ok: true, value: url.href };
    },
    async exchange(p) {
      const form = new URLSearchParams({
        client_id: config.clientId,
        client_secret: config.clientSecret,
        code: p.code,
        redirect_uri: p.redirectUri,
        code_verifier: p.codeVerifier,
      });
      const token = await call(tokenUrl, { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" }, body: form.toString() }, fetchImpl);
      if (!token.ok) return token;
      // GitHub answers a refused code with HTTP 200 and an `error` field.
      const accessToken = token.value.access_token;
      if (typeof accessToken !== "string" || !accessToken) {
        const code = typeof token.value.error === "string" ? ` (${token.value.error.slice(0, 100)})` : "";
        return { ok: false, error: `GitHub returned no access token${code}.` };
      }
      const user = await call(userUrl, { method: "GET", headers: { Authorization: `Bearer ${accessToken}`, Accept: "application/vnd.github+json" } }, fetchImpl);
      if (!user.ok) return user;
      const { login, id } = user.value;
      if (typeof login !== "string" || !login || typeof id !== "number" || !Number.isSafeInteger(id)) {
        return { ok: false, error: "GitHub's user answer has no login or id." };
      }
      return { ok: true, value: { sub: String(id), names: [login] } };
    },
  };
}

export function createUpstream(config: OAuthConfig, fetchImpl: typeof fetch = fetch, now: () => number = Date.now): Upstream {
  const { provider } = config;
  return provider.kind === "oidc"
    ? oidcUpstream({ ...config, provider }, fetchImpl, now)
    : githubUpstream({ ...config, provider }, fetchImpl);
}
