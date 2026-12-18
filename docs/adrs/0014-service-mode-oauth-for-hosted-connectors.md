# 0014. OAuth and CORS for hosted connectors in service mode

**Date:** 2026-12-18

**Status:** Accepted. Amends [ADR-0010](0010-service-mode-and-its-trust-model.md): "Header-capable clients only … No OAuth and no CORS work in v3" no longer holds for a deployment that sets `RENOVATE_MCP_OAUTH_PROVIDER`.

## Context

Service mode authenticates a caller with one static bearer token (`RENOVATE_MCP_AUTH_TOKEN`) that the client sends on every request. Hosted chat connectors cannot do that. They run in the vendor's cloud or in a browser, take only the server URL, and expect the server to send them through an OAuth flow they drive themselves: protected-resource metadata, authorization-server metadata, dynamic client registration, the authorization-code flow with PKCE, then a bearer token they refresh. A connector running in a browser also needs CORS on every endpoint it calls with `fetch` ([#551](https://github.com/tibuntu/renovate-mcp/issues/551)).

Per-user authorization ([#550](https://github.com/tibuntu/renovate-mcp/issues/550)) does not exist yet. The trust model stays "whoever may use the service sees what the shared token sees". So the question is who signs a person in, and how the service hands out and checks tokens without any state that replicas would have to share. The chart runs stateless replicas with no sticky routing.

## Considered Options

### Option 1: The service signs people in itself, against the static bearer token

The authorize page asks for `RENOVATE_MCP_AUTH_TOKEN` once and issues OAuth tokens in exchange.

**Cons:** everyone shares one secret and has to paste it into a browser page, and nobody has an identity. It gives #550 nothing to build on.

### Option 2: Resource server only, behind the operator's identity provider

The service publishes protected-resource metadata that points at the operator's IdP, and checks the IdP's JWT access tokens against its JWKS.

**Cons:** the connector has to register at the IdP. Many IdPs do not offer open dynamic registration (Entra ID, Google, GitHub), and the ones that do (Keycloak) often keep it off. Audience and scope set-up for a third-party resource differs per IdP. There is no answer for a deployment that only has its forge's login.

### Option 3: The service is the connectors' authorization server and delegates sign-in upstream (chosen)

The service implements the OAuth endpoints connectors need and sends the person to an upstream to sign in. The upstream is either any OpenID Connect provider (`oidc`: Keycloak, Entra ID, Okta, Dex, Google, and also GitLab, Gitea and Forgejo, which are OIDC providers themselves) or the home platform's OAuth app (`github`). The service is one confidential client at that upstream, so the upstream needs no dynamic registration.

**Cons:** the service now runs an authorization server, which is more security-relevant code. The well-known risk of this "proxy" shape is the confused deputy: an attacker registers a client with their own callback and gets a victim who is already signed in upstream to approve it. The decision below addresses it.

## Decision

**We will implement Option 3, stateless, with an operator allowlist of connector callbacks in place of a consent screen.**

- **Opt-in.** Everything below exists only when `RENOVATE_MCP_OAUTH_PROVIDER` is set (`oidc` or `github`). Without it the service behaves exactly as before. With it, `RENOVATE_MCP_AUTH_TOKEN` stays valid next to OAuth for header-based clients, and `RENOVATE_MCP_ALLOW_UNAUTHENTICATED=true` is refused at startup as a contradiction.
- **Fail closed.** The service refuses to start unless all of these are set: `RENOVATE_MCP_PUBLIC_URL` (an https origin, which is the issuer), the upstream client id and secret, `RENOVATE_MCP_OAUTH_SIGNING_KEY` (32 characters or more, not the value of another secret), a non-empty `RENOVATE_MCP_OAUTH_ALLOWED_USERS`, a non-empty `RENOVATE_MCP_OAUTH_REDIRECT_URIS` and, for `oidc`, an https `RENOVATE_MCP_OAUTH_ISSUER`. `github` requires `RENOVATE_PLATFORM=github` and takes its endpoints from `RENOVATE_ENDPOINT`.
- **Endpoints.** `/.well-known/oauth-protected-resource[/mcp]` (RFC 9728), `/.well-known/oauth-authorization-server` (RFC 8414), `POST /oauth/register` (RFC 7591, public clients only, `token_endpoint_auth_method: none`), `GET /oauth/authorize` (code flow, PKCE `S256` required, `resource` checked if sent, RFC 8707), `GET /oauth/callback` (the upstream's redirect target), and `POST /oauth/token` (`authorization_code` and `refresh_token`). A refused `/mcp` request answers `WWW-Authenticate: Bearer resource_metadata="…"`. The authorization response carries `iss` (RFC 9207).
- **The confused deputy is handled by the allowlist.** A client may register only redirect URIs on `RENOVATE_MCP_OAUTH_REDIRECT_URIS` (exact match; a loopback `http` entry matches any port, per RFC 8252). Authorize and callback check the list again, so removing an entry takes effect at once. An attacker cannot register a callback they control. Codes go only to connector callbacks the operator chose, which bind the code to the victim's own session there. On top of that, the sign-in is bound to the starting browser by a `__Host-` cookie whose hash travels in the sealed state, and the upstream leg uses its own PKCE and, for OIDC, a nonce.
- **Who may sign in.** `RENOVATE_MCP_OAUTH_ALLOWED_USERS` holds glob patterns (the same rules as the repository allowlist). For OIDC they are matched against `sub` and against `email` when the provider marks it verified. For GitHub they are matched against the login. The list is checked at sign-in, at every token request and on every `/mcp` request, so narrowing it takes effect at once.
- **Stateless.** Client ids, the sign-in state, authorization codes, access tokens and refresh tokens are sealed blobs: AES-256-GCM under a key derived from the signing key, with the purpose as additional data, and an expiry inside. Lifetimes: code 60 s, sign-in 10 min, access token 1 h, session (refresh) 7 days from sign-in. Replicas that share the key need no store. Rotating the key revokes every client, session and token. The one piece of state is a per-replica record of redeemed codes, so a code is single-use per replica. Across replicas a code can be replayed within its 60 s only together with its PKCE verifier.
- **OIDC ID tokens** are read without a signature check. They come directly from the token endpoint over TLS (OpenID Connect Core 3.1.3.7, item 6). Issuer, audience, authorized party, expiry and nonce are checked. Discovery happens on the first sign-in and is cached once it succeeds, so an IdP outage never blocks startup or the header path.
- **Upstream credentials stay in.** The client secret and the signing key are removed from the environment after startup and stripped from every child, like the write token. The upstream's own tokens (the GitHub access token, the OIDC tokens) are dropped right after the identity is read. Nothing is stored for #550 yet. Upstream requests are https only, follow no redirect, time out after 15 s and cap the answer. The hosts come from server configuration only, never from a request.
- **CORS** is answered only for origins on `RENOVATE_MCP_ALLOWED_ORIGINS`, on `/mcp` and on the endpoints a browser calls with `fetch` (metadata, register, token). It never allows credentials. A preflight skips the bearer check because it carries none. Every other origin is refused as before.
- **Identity reaches the log, not the tools.** One stderr line per sign-in outcome. Tools see no identity and behave as before. Per-user repository checks stay with #550, which can build on the identity carried in the tokens.

## Consequences

- Hosted connectors (Claude.ai custom connectors and other remote-MCP clients that support OAuth) can reach a service-mode deployment with only its URL, and only for people the operator's IdP or GitHub signs in and the user allowlist admits.
- The trust statement does not change in kind. Everyone admitted sees what the shared token sees, and with a write token can open pull requests. OAuth narrows *who* gets in, not *what* they see. The deployment docs say so.
- The operator configures an upstream client whose callback is `<RENOVATE_MCP_PUBLIC_URL>/oauth/callback`, and keeps the connector callback list current. A connector whose callback is not on the list cannot register. That is the intended failure.
- Tokens cannot be revoked one by one. The levers are the user allowlist, which applies at once, and rotating the signing key, which ends every session. Access tokens live one hour.
- No new tool and no new tool input. `check_setup` reports `oauth` (the provider or `null`), and `authRequired` counts OAuth.
- The chart needs no change. The secrets go into `existingSecret` and the other variables into `extraEnv`.

## Alternatives

### Consent screen per client instead of a callback allowlist

The MCP security guidance asks proxy servers with a static upstream client to get consent for each dynamically registered client. A consent page shows the client's callback host and asks the person to approve it. It works for any connector without operator set-up, but it relies on people reading the page, and it needs a CSRF-protected form and more state. Rejected for now. The allowlist gives a stronger guarantee for the few connectors a team actually uses. A consent page can be added later for deployments that want open registration.

### Opaque tokens in a shared store (Redis, the Kubernetes API)

Allows revoking tokens one by one and strictly single-use codes across replicas. Rejected: it adds a stateful dependency to a service that is stateless on purpose, for a gain that the one-hour access tokens and the allowlist mostly cover.
