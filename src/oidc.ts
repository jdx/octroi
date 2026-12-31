import type { webcrypto } from "node:crypto";
import { fromBase64Url } from "./encoding.ts";

export const GITHUB_ISSUER = "https://token.actions.githubusercontent.com";

/** The claims octroi uses, after the signature was checked. GitHub sends IDs as strings. */
export type Claims = {
  repository: string;
  repository_id: string;
  repository_owner_id: string;
  workflow_ref: string;
  ref: string;
  event_name: string;
  run_id: string;
  environment?: string;
  job_workflow_ref?: string;
  check_run_id?: unknown;
};

/** The token is bad. The reason goes to the log, not to the caller. */
export class BadToken extends Error {}
/** GitHub's keys could not be fetched, which says nothing about the token. */
export class KeysUnavailable extends Error {}

const LEEWAY_SECONDS = 30;
/** Longer than GitHub's tokens live. Guards against one with a far away expiry. */
const MAX_AGE_SECONDS = 15 * 60;
const KEYS_TTL_MS = 60 * 60 * 1000;
const KEYS_RETRY_MS = 60 * 1000;

type Jwk = webcrypto.JsonWebKey & { kid?: string };

/** Checks tokens against the issuer's published keys, which it keeps for an hour. */
export class Verifier {
  readonly #issuer: string;
  readonly #now: () => number;
  #keys = new Map<string, webcrypto.CryptoKey>();
  #fetchedAt = -Infinity;

  constructor(issuer: string, now: () => number = Date.now) {
    this.#issuer = issuer;
    this.#now = now;
  }

  async verify(token: string, audience: string): Promise<Claims> {
    const parts = token.split(".");
    const [head, body, signature] = parts;
    if (parts.length !== 3 || !head || !body || !signature) throw new BadToken("not a JWT");

    const header = parseJson(head);
    if (header.alg !== "RS256") throw new BadToken("algorithm is not RS256");
    if (typeof header.kid !== "string") throw new BadToken("no key ID");

    const key = await this.#key(header.kid);
    const signed = new TextEncoder().encode(`${head}.${body}`);
    const valid = await crypto.subtle.verify("RSASSA-PKCS1-v1_5", key, decode(signature), signed);
    if (!valid) throw new BadToken("wrong signature");

    const claims = parseJson(body);
    if (claims.iss !== this.#issuer) throw new BadToken("wrong issuer");
    if (claims.aud !== audience) throw new BadToken("wrong audience");

    const now = this.#now() / 1000;
    const { exp, iat, nbf } = claims;
    if (typeof exp !== "number" || exp <= now) throw new BadToken("expired");
    if (typeof iat !== "number" || iat > now + LEEWAY_SECONDS) throw new BadToken("issued in the future");
    if (iat < now - MAX_AGE_SECONDS) throw new BadToken("too old");
    if (nbf !== undefined && (typeof nbf !== "number" || nbf > now + LEEWAY_SECONDS)) throw new BadToken("not valid yet");

    for (const name of ["repository", "repository_id", "repository_owner_id", "workflow_ref", "ref", "event_name", "run_id"]) {
      if (typeof claims[name] !== "string" || claims[name] === "") throw new BadToken(`no ${name}`);
    }
    return claims as Claims;
  }

  async #key(kid: string): Promise<webcrypto.CryptoKey> {
    const age = this.#now() - this.#fetchedAt;
    const known = this.#keys.get(kid);
    if (known && age < KEYS_TTL_MS) return known;
    // An unknown key ID may be a new key, but made-up ones must not cause a request each.
    if (known || this.#keys.size === 0 || age >= KEYS_RETRY_MS) await this.#fetchKeys();
    const key = this.#keys.get(kid);
    if (!key) throw new BadToken("unknown key");
    return key;
  }

  async #fetchKeys(): Promise<void> {
    let jwks: { keys?: Jwk[] };
    try {
      const response = await fetch(`${this.#issuer}/.well-known/jwks`, { signal: AbortSignal.timeout(10_000) });
      if (!response.ok) throw new Error(`status ${response.status}`);
      jwks = (await response.json()) as { keys?: Jwk[] };
    } catch (error) {
      throw new KeysUnavailable(`GitHub's keys: ${error instanceof Error ? error.message : "no answer"}`);
    }
    const keys = new Map<string, webcrypto.CryptoKey>();
    for (const jwk of jwks.keys ?? []) {
      if (jwk.kty !== "RSA" || !jwk.kid || !jwk.n || !jwk.e) continue;
      const key = await crypto.subtle.importKey(
        "jwk",
        { kty: "RSA", n: jwk.n, e: jwk.e },
        { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
        false,
        ["verify"],
      );
      keys.set(jwk.kid, key);
    }
    if (keys.size === 0) throw new KeysUnavailable("GitHub's keys: none in the answer");
    this.#keys = keys;
    this.#fetchedAt = this.#now();
  }
}

function decode(part: string): Uint8Array<ArrayBuffer> {
  try {
    return fromBase64Url(part);
  } catch {
    throw new BadToken("not base64url");
  }
}

function parseJson(part: string): Record<string, unknown> {
  const bytes = decode(part);
  let value: unknown;
  try {
    value = JSON.parse(new TextDecoder().decode(bytes));
  } catch {
    throw new BadToken("not JSON");
  }
  if (typeof value !== "object" || value === null) throw new BadToken("not an object");
  return value as Record<string, unknown>;
}
