import { timingSafeEqual } from "node:crypto";
import { readBody } from "./externalPresetFetcher.js";
import { logOAuth } from "./log.js";
import { createSealer, randomToken, s256, type Sealer } from "./oauthSeal.js";
import { createUpstream, type Upstream } from "./oauthUpstream.js";
import { redirectUriAllowed, userAllowed, type OAuthConfig } from "./serviceConfig.js";

/**
 * The service's own OAuth 2.1 authorization server for hosted connectors
 * (ADR-0014): protected-resource and authorization-server metadata, dynamic
 * client registration for public clients whose callback is on the operator's
 * list, the authorization-code flow with PKCE, and refresh. Signing in is
 * delegated to the upstream (`oauthUpstream.ts`). Nothing is stored: every
 * artefact is a sealed blob (`oauthSeal.ts`), except the per-replica record of
 * redeemed authorization codes.
 */

export const ACCESS_TOKEN_TTL_SECONDS = 3600;
export const SESSION_TTL_SECONDS = 7 * 24 * 3600; // a refresh never outlives the sign-in by more than this
export const CODE_TTL_SECONDS = 60;
export const SIGN_IN_TTL_SECONDS = 600;
export const OAUTH_BODY_MAX_BYTES = 16 * 1024;
export const MAX_REDIRECT_URIS = 5;
const STATE_MAX_CHARS = 1024;
const CLIENT_NAME_MAX_CHARS = 200;
const COOKIE_PREFIX = "__Host-renovate-mcp-";

export const PROTECTED_RESOURCE_PATHS = ["/.well-known/oauth-protected-resource", "/.well-known/oauth-protected-resource/mcp"];
export const AUTHORIZATION_SERVER_PATH = "/.well-known/oauth-authorization-server";
const PATHS = {
  register: "/oauth/register",
  authorize: "/oauth/authorize",
  callback: "/oauth/callback",
  token: "/oauth/token",
};

/** Paths a browser-based client calls with `fetch`, so they get CORS headers for an allowed origin. */
export const OAUTH_CORS_PATHS = new Set([...PROTECTED_RESOURCE_PATHS, AUTHORIZATION_SERVER_PATH, PATHS.register, PATHS.token]);

export interface CallerIdentity {
  sub: string;
  names: string[];
}

export interface OAuthServer {
  /** Whether `pathname` is one of the OAuth or metadata endpoints. */
  owns(pathname: string): boolean;
  handle(request: Request, pathname: string): Promise<Response>;
  /** The caller behind a valid access token in `Authorization: Bearer`, still on the allowlist; otherwise undefined. */
  verify(authorization: string | null): CallerIdentity | undefined;
  /** `WWW-Authenticate` for a refused `/mcp` request. */
  challenge(invalidToken: boolean): string;
}

// Sealed payloads. Short keys keep the blobs, and so the URLs and headers carrying them, small.
interface ClientBlob extends Record<string, unknown> {
  r: string[]; // registered redirect URIs
}
interface SignInBlob extends Record<string, unknown> {
  c: string; // s256(client_id)
  ru: string; // client redirect URI
  rq?: 1; // the authorization request named it, so the token request must too
  cs?: string; // client state
  cc: string; // client code challenge
  f: string; // cookie name suffix
  b: string; // s256(cookie value): binds the sign-in to the browser that started it
  v: string; // upstream PKCE verifier
  n: string; // upstream nonce
}
interface GrantBlob extends Record<string, unknown> {
  c: string; // s256(client_id)
  s: string; // sub
  u: string[]; // names
  t: number; // sign-in time, seconds
}
interface CodeBlob extends GrantBlob {
  ru: string;
  rq?: 1;
  cc: string;
  j: string; // single-use id
}
interface AccessBlob extends GrantBlob {
  a: string; // audience: the resource URL
}

const json = (status: number, body: unknown, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", "cache-control": "no-store", ...headers },
  });
const page = (status: number, text: string, headers: Record<string, string> = {}) =>
  new Response(`${text}\n`, { status, headers: { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store", ...headers } });
const oauthError = (status: number, error: string, description: string) =>
  json(status, { error, error_description: description });

function safeEqual(a: string, b: string): boolean {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

function cookie(header: string | null, name: string): string | undefined {
  for (const part of (header ?? "").split(";")) {
    const i = part.indexOf("=");
    if (i > 0 && part.slice(0, i).trim() === name) return part.slice(i + 1).trim();
  }
  return undefined;
}

async function readForm(request: Request): Promise<URLSearchParams | Response> {
  const type = (request.headers.get("content-type") ?? "").split(";")[0]!.trim().toLowerCase();
  if (type !== "application/x-www-form-urlencoded") {
    return oauthError(400, "invalid_request", "Send application/x-www-form-urlencoded.");
  }
  const { text, overflow } = await readBody(new Response(request.body), OAUTH_BODY_MAX_BYTES);
  if (overflow) return oauthError(413, "invalid_request", "Request body too large.");
  return new URLSearchParams(text);
}

const PKCE_VERIFIER = /^[A-Za-z0-9._~-]{43,128}$/;
const PKCE_CHALLENGE = /^[A-Za-z0-9_-]{43}$/;

export function createOAuthServer(
  config: OAuthConfig,
  opts: { fetchImpl?: typeof fetch; now?: () => number; upstream?: Upstream } = {},
): OAuthServer {
  const now = opts.now ?? Date.now;
  const sealer: Sealer = createSealer(config.signingKey, now);
  const upstream = opts.upstream ?? createUpstream(config, opts.fetchImpl, now);
  const issuer = config.publicUrl;
  const resource = `${issuer}/mcp`;
  const callbackUrl = `${issuer}${PATHS.callback}`;
  const resourceMetadataUrl = `${issuer}${PROTECTED_RESOURCE_PATHS[1]}`;
  const nowSeconds = () => Math.floor(now() / 1000);

  // Redeemed codes, per replica, until they expire anyway. A code is also bound to its client's PKCE verifier.
  const redeemed = new Map<string, number>();
  function redeem(id: string, exp: number): boolean {
    const t = nowSeconds();
    for (const [k, e] of redeemed) if (e <= t) redeemed.delete(k);
    if (redeemed.has(id)) return false;
    redeemed.set(id, exp);
    return true;
  }

  function openClient(clientId: string | null): ClientBlob | undefined {
    if (!clientId) return undefined;
    const c = sealer.open<ClientBlob>("client", clientId);
    return c && Array.isArray(c.r) && c.r.every((u) => typeof u === "string") ? c : undefined;
  }

  /** Back to the connector, with the client's state and the issuer (RFC 9207). */
  function toClient(redirectUri: string, params: Record<string, string | undefined>, extraHeaders: Record<string, string> = {}): Response {
    const url = new URL(redirectUri);
    for (const [k, v] of Object.entries(params)) if (v !== undefined) url.searchParams.set(k, v);
    url.searchParams.set("iss", issuer);
    return new Response(null, { status: 302, headers: { location: url.href, "cache-control": "no-store", ...extraHeaders } });
  }

  function tokens(grant: GrantBlob): Response {
    const base: GrantBlob = { c: grant.c, s: grant.s, u: grant.u, t: grant.t };
    const access = sealer.seal("access", { ...base, a: resource }, ACCESS_TOKEN_TTL_SECONDS);
    const refresh = sealer.seal("refresh", base, Math.max(1, grant.t + SESSION_TTL_SECONDS - nowSeconds()));
    return json(200, { access_token: access, token_type: "Bearer", expires_in: ACCESS_TOKEN_TTL_SECONDS, refresh_token: refresh }, { pragma: "no-cache" });
  }

  const protectedResource = () =>
    json(200, { resource, authorization_servers: [issuer], bearer_methods_supported: ["header"], resource_name: "renovate-mcp" }, { "cache-control": "max-age=300" });

  const authorizationServer = () =>
    json(
      200,
      {
        issuer,
        authorization_endpoint: `${issuer}${PATHS.authorize}`,
        token_endpoint: `${issuer}${PATHS.token}`,
        registration_endpoint: `${issuer}${PATHS.register}`,
        response_types_supported: ["code"],
        grant_types_supported: ["authorization_code", "refresh_token"],
        code_challenge_methods_supported: ["S256"],
        token_endpoint_auth_methods_supported: ["none"],
        authorization_response_iss_parameter_supported: true,
      },
      { "cache-control": "max-age=300" },
    );

  async function register(request: Request): Promise<Response> {
    const type = (request.headers.get("content-type") ?? "").split(";")[0]!.trim().toLowerCase();
    if (type !== "application/json") return oauthError(400, "invalid_client_metadata", "Send application/json.");
    const { text, overflow } = await readBody(new Response(request.body), OAUTH_BODY_MAX_BYTES);
    if (overflow) return oauthError(413, "invalid_client_metadata", "Request body too large.");
    let meta: unknown;
    try {
      meta = JSON.parse(text);
    } catch {
      return oauthError(400, "invalid_client_metadata", "The body is not JSON.");
    }
    if (typeof meta !== "object" || meta === null || Array.isArray(meta)) {
      return oauthError(400, "invalid_client_metadata", "The body must be a JSON object.");
    }
    const m = meta as Record<string, unknown>;
    const uris = m.redirect_uris;
    if (!Array.isArray(uris) || uris.length === 0 || uris.length > MAX_REDIRECT_URIS || !uris.every((u) => typeof u === "string")) {
      return oauthError(400, "invalid_redirect_uri", `redirect_uris must list 1 to ${MAX_REDIRECT_URIS} URLs.`);
    }
    if (!uris.every((u) => redirectUriAllowed(config.redirectUris, u))) {
      return oauthError(400, "invalid_redirect_uri", "A redirect URI is not on this service's list of connector callbacks.");
    }
    const listed = (v: unknown, supported: string[]) => v === undefined || (Array.isArray(v) && v.every((x) => supported.includes(x as string)));
    if (!listed(m.grant_types, ["authorization_code", "refresh_token"]) || !listed(m.response_types, ["code"])) {
      return oauthError(400, "invalid_client_metadata", "Only the authorization_code and refresh_token grants with response type code are supported.");
    }
    const name = typeof m.client_name === "string" ? m.client_name.slice(0, CLIENT_NAME_MAX_CHARS) : undefined;
    const clientId = sealer.seal("client", { r: uris as string[] } satisfies ClientBlob);
    return json(201, {
      client_id: clientId,
      client_id_issued_at: nowSeconds(),
      redirect_uris: uris,
      // Public clients only: whatever the client asked for, it authenticates with PKCE, not a secret.
      token_endpoint_auth_method: "none",
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      ...(name ? { client_name: name } : {}),
    });
  }

  async function authorize(url: URL): Promise<Response> {
    const q = url.searchParams;
    const clientId = q.get("client_id");
    const client = openClient(clientId);
    if (!clientId || !client) return page(400, "Unknown client. Connect again from your client to register it.");
    const named = q.get("redirect_uri");
    const redirectUri = named ?? (client.r.length === 1 ? client.r[0]! : null);
    // Not registered, or taken off the operator's list since: never redirect there.
    if (!redirectUri || !client.r.includes(redirectUri) || !redirectUriAllowed(config.redirectUris, redirectUri)) {
      return page(400, "This redirect URI is not registered for the client, or no longer allowed on this service.");
    }
    const state = q.get("state") ?? undefined;
    if (state !== undefined && state.length > STATE_MAX_CHARS) {
      return toClient(redirectUri, { error: "invalid_request", error_description: "state is too long." });
    }
    const fail = (error: string, description: string) => toClient(redirectUri, { error, error_description: description, state });
    if (q.get("response_type") !== "code") return fail("unsupported_response_type", "Only response_type=code is supported.");
    const challenge = q.get("code_challenge");
    if (!challenge || q.get("code_challenge_method") !== "S256" || !PKCE_CHALLENGE.test(challenge)) {
      return fail("invalid_request", "PKCE with code_challenge_method=S256 is required.");
    }
    const target = q.get("resource");
    if (target !== null && target !== resource && target !== issuer) return fail("invalid_target", `The resource is ${resource}.`);

    const cookieSuffix = randomToken(9);
    const cookieValue = randomToken();
    const verifier = randomToken(48);
    const nonce = randomToken(16);
    const signIn: SignInBlob = { c: s256(clientId), ru: redirectUri, cc: challenge, f: cookieSuffix, b: s256(cookieValue), v: verifier, n: nonce };
    if (state !== undefined) signIn.cs = state;
    if (named !== null) signIn.rq = 1;
    const up = await upstream.authorizeUrl({
      redirectUri: callbackUrl,
      state: sealer.seal("upstream", signIn, SIGN_IN_TTL_SECONDS),
      nonce,
      codeChallenge: s256(verifier),
    });
    if (!up.ok) {
      logOAuth("sign_in_failed", "-", up.error);
      return fail("temporarily_unavailable", "The identity provider is not reachable. Try again later.");
    }
    return new Response(null, {
      status: 302,
      headers: {
        location: up.value,
        "cache-control": "no-store",
        "set-cookie": `${COOKIE_PREFIX}${cookieSuffix}=${cookieValue}; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=${SIGN_IN_TTL_SECONDS}`,
      },
    });
  }

  async function callback(request: Request, url: URL): Promise<Response> {
    const q = url.searchParams;
    const signIn = sealer.open<SignInBlob>("upstream", q.get("state") ?? "");
    if (!signIn) return page(400, "This sign-in has expired or is not valid. Start again from your client.");
    const cookieName = `${COOKIE_PREFIX}${signIn.f}`;
    const bound = cookie(request.headers.get("cookie"), cookieName);
    if (!bound || !safeEqual(s256(bound), signIn.b)) {
      return page(400, "This sign-in was started in another browser, or its cookie has expired. Start again from your client.");
    }
    // The connector's callback may have been taken off the list while the person was signing in.
    if (!redirectUriAllowed(config.redirectUris, signIn.ru)) return page(400, "This client's redirect URI is no longer allowed on this service.");
    const clear = { "set-cookie": `${cookieName}=; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=0` };
    const back = (params: Record<string, string>) => toClient(signIn.ru, { ...params, state: signIn.cs }, clear);

    const upstreamError = q.get("error");
    if (upstreamError !== null) {
      logOAuth("sign_in_failed", "-", `the identity provider answered ${upstreamError.replace(/[^\w.-]/g, "").slice(0, 60) || "an error"}`);
      return back({ error: "access_denied", error_description: "Sign-in was cancelled or refused by the identity provider." });
    }
    const code = q.get("code");
    if (!code) return back({ error: "server_error", error_description: "The identity provider returned no code." });
    const identity = await upstream.exchange({ code, redirectUri: callbackUrl, codeVerifier: signIn.v, nonce: signIn.n });
    if (!identity.ok) {
      logOAuth("sign_in_failed", "-", identity.error);
      return back({ error: "server_error", error_description: "Sign-in with the identity provider failed." });
    }
    const { sub, names } = identity.value;
    if (!userAllowed(config.allowedUsers, names)) {
      logOAuth("sign_in_refused", names.at(-1)!, "not on RENOVATE_MCP_OAUTH_ALLOWED_USERS");
      return back({ error: "access_denied", error_description: "This account may not use this service." });
    }
    logOAuth("sign_in", names.at(-1)!);
    const grant: CodeBlob = { c: signIn.c, s: sub, u: names, t: nowSeconds(), ru: signIn.ru, cc: signIn.cc, j: randomToken(16) };
    if (signIn.rq) grant.rq = 1;
    return back({ code: sealer.seal("code", grant, CODE_TTL_SECONDS) });
  }

  async function token(request: Request): Promise<Response> {
    const form = await readForm(request);
    if (form instanceof Response) return form;
    let clientId = form.get("client_id");
    // A client may send its id as HTTP Basic even with auth method `none`; the secret part is ignored.
    const basic = /^Basic ([A-Za-z0-9+/=]+)$/i.exec(request.headers.get("authorization") ?? "");
    if (!clientId && basic) {
      try {
        clientId = decodeURIComponent(Buffer.from(basic[1]!, "base64").toString("utf8").split(":")[0]!.replace(/\+/g, " "));
      } catch {
        clientId = null;
      }
    }
    if (!clientId || !openClient(clientId)) return oauthError(401, "invalid_client", "Unknown client_id.");
    const cid = s256(clientId);

    const grantType = form.get("grant_type");
    if (grantType === "authorization_code") {
      const code = sealer.open<CodeBlob>("code", form.get("code") ?? "");
      // OAuth 2.1: redirect_uri is required here exactly when the authorization request carried it.
      const sentUri = form.get("redirect_uri");
      if (!code || !safeEqual(code.c, cid) || (sentUri === null ? code.rq === 1 : sentUri !== code.ru)) {
        return oauthError(400, "invalid_grant", "The code is invalid, expired, or for another client or redirect URI.");
      }
      const verifier = form.get("code_verifier") ?? "";
      if (!PKCE_VERIFIER.test(verifier) || !safeEqual(s256(verifier), code.cc)) {
        return oauthError(400, "invalid_grant", "The code_verifier does not match.");
      }
      if (!redeem(code.j, code.exp as number)) return oauthError(400, "invalid_grant", "The code was already used.");
      if (!userAllowed(config.allowedUsers, code.u)) return oauthError(400, "invalid_grant", "This account may not use this service.");
      return tokens(code);
    }
    if (grantType === "refresh_token") {
      const grant = sealer.open<GrantBlob>("refresh", form.get("refresh_token") ?? "");
      if (!grant || !safeEqual(grant.c, cid) || grant.t + SESSION_TTL_SECONDS <= nowSeconds()) {
        return oauthError(400, "invalid_grant", "The refresh token is invalid, expired, or for another client. Sign in again.");
      }
      if (!userAllowed(config.allowedUsers, grant.u)) return oauthError(400, "invalid_grant", "This account may not use this service.");
      return tokens(grant);
    }
    return oauthError(400, "unsupported_grant_type", "Use authorization_code or refresh_token.");
  }

  const ownPaths = new Set([...OAUTH_CORS_PATHS, PATHS.authorize, PATHS.callback]);
  const methods: Record<string, string> = {
    [PATHS.register]: "POST",
    [PATHS.token]: "POST",
  };

  return {
    owns: (pathname) => ownPaths.has(pathname),
    async handle(request, pathname) {
      const want = methods[pathname] ?? "GET";
      if (request.method !== want) return page(405, "Method not allowed", { allow: want });
      const url = new URL(request.url);
      if (PROTECTED_RESOURCE_PATHS.includes(pathname)) return protectedResource();
      if (pathname === AUTHORIZATION_SERVER_PATH) return authorizationServer();
      if (pathname === PATHS.register) return register(request);
      if (pathname === PATHS.authorize) return authorize(url);
      if (pathname === PATHS.callback) return callback(request, url);
      return token(request);
    },
    verify(authorization) {
      const m = /^Bearer ([A-Za-z0-9_-]+)$/i.exec(authorization ?? "");
      if (!m) return undefined;
      const access = sealer.open<AccessBlob>("access", m[1]!);
      if (!access || access.a !== resource || !Array.isArray(access.u) || !userAllowed(config.allowedUsers, access.u)) return undefined;
      return { sub: access.s, names: access.u };
    },
    challenge(invalidToken) {
      return `Bearer resource_metadata="${resourceMetadataUrl}"${invalidToken ? ', error="invalid_token"' : ""}`;
    },
  };
}
