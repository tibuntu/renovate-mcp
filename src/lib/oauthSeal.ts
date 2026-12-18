import { createCipheriv, createDecipheriv, createHash, hkdfSync, randomBytes } from "node:crypto";

/**
 * Stateless OAuth artefacts (ADR-0014). Every client id, sign-in state,
 * authorization code and token the service hands out is its own payload,
 * encrypted and authenticated with AES-256-GCM under a key derived from
 * `RENOVATE_MCP_OAUTH_SIGNING_KEY`. The purpose is the additional data, so
 * a blob minted for one use never opens as another (a client id is not an
 * access token). Replicas that share the key need no shared store; rotating
 * the key revokes everything at once.
 */
export type SealPurpose = "client" | "upstream" | "code" | "access" | "refresh";

/** Longest blob `open` looks at; larger input is refused before any decoding. */
export const SEALED_MAX_CHARS = 8192;
const IV_BYTES = 12;
const TAG_BYTES = 16;

export interface Sealer {
  /** `ttlSeconds` stamps an expiry; without it the blob does not expire (client ids). */
  seal(purpose: SealPurpose, payload: Record<string, unknown>, ttlSeconds?: number): string;
  /** The payload, or undefined when the blob is malformed, forged, for another purpose or expired. */
  open<T extends Record<string, unknown>>(purpose: SealPurpose, blob: string): T | undefined;
}

export function createSealer(secret: string, now: () => number = Date.now): Sealer {
  const key = Buffer.from(hkdfSync("sha256", secret, "renovate-mcp", "oauth seal v1", 32));
  return {
    seal(purpose, payload, ttlSeconds) {
      const body = ttlSeconds === undefined ? payload : { ...payload, exp: Math.floor(now() / 1000) + ttlSeconds };
      const iv = randomBytes(IV_BYTES);
      const cipher = createCipheriv("aes-256-gcm", key, iv);
      cipher.setAAD(Buffer.from(purpose));
      const ct = Buffer.concat([cipher.update(JSON.stringify(body), "utf8"), cipher.final()]);
      return Buffer.concat([iv, ct, cipher.getAuthTag()]).toString("base64url");
    },
    open<T extends Record<string, unknown>>(purpose: SealPurpose, blob: string): T | undefined {
      if (typeof blob !== "string" || blob.length > SEALED_MAX_CHARS || !/^[A-Za-z0-9_-]+$/.test(blob)) return undefined;
      const raw = Buffer.from(blob, "base64url");
      if (raw.length <= IV_BYTES + TAG_BYTES) return undefined;
      try {
        const decipher = createDecipheriv("aes-256-gcm", key, raw.subarray(0, IV_BYTES));
        decipher.setAAD(Buffer.from(purpose));
        decipher.setAuthTag(raw.subarray(raw.length - TAG_BYTES));
        const text = Buffer.concat([decipher.update(raw.subarray(IV_BYTES, raw.length - TAG_BYTES)), decipher.final()]).toString("utf8");
        const payload: unknown = JSON.parse(text);
        if (typeof payload !== "object" || payload === null || Array.isArray(payload)) return undefined;
        const exp = (payload as { exp?: unknown }).exp;
        if (exp !== undefined && (typeof exp !== "number" || exp * 1000 <= now())) return undefined;
        return payload as T;
      } catch {
        return undefined;
      }
    },
  };
}

/** PKCE S256 (RFC 7636): base64url(sha256(verifier)). Also how a client id or a browser cookie is referenced inside a smaller blob. */
export function s256(value: string): string {
  return createHash("sha256").update(value).digest("base64url");
}

/** A fresh base64url random string of `bytes` bytes. */
export function randomToken(bytes = 32): string {
  return randomBytes(bytes).toString("base64url");
}
