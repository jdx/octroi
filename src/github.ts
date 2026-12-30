import type { webcrypto } from "node:crypto";
import type { Rule } from "./config.ts";
import { fromBase64, toBase64Url } from "./encoding.ts";
import type { Claims } from "./oidc.ts";

export const GITHUB_API = "https://api.github.com";

/** GitHub didn't give a token. The message is safe to show: the caller has passed the rule by then. */
export class GitHubError extends Error {}

export type InstallationToken = { token: string; expires_at: string };

/** Asks GitHub for a token for the one repository that the claims name. */
export async function installationToken(
  api: string,
  clientId: string,
  privateKey: string,
  claims: Claims,
  permissions: Rule["permissions"],
): Promise<InstallationToken> {
  const jwt = await appJwt(clientId, privateKey);
  const repositoryId = Number(claims.repository_id);

  const installation = (await call(api, "GET", `/repos/${claims.repository}/installation`, jwt, undefined, {
    404: "the GitHub App is not installed on this repository",
  })) as { id?: unknown };
  if (!Number.isSafeInteger(installation.id)) throw new GitHubError("GitHub sent no installation ID");

  const answer = (await call(
    api,
    "POST",
    `/app/installations/${installation.id}/access_tokens`,
    jwt,
    { repository_ids: [repositoryId], permissions },
    { 422: "the GitHub App lacks a permission that the rule asks for, or nobody has accepted it yet" },
  )) as { token?: unknown; expires_at?: unknown; repositories?: { id?: unknown }[] };
  if (typeof answer.token !== "string" || typeof answer.expires_at !== "string") {
    throw new GitHubError("GitHub sent no token");
  }
  // GitHub was asked for one repository. Don't pass on anything wider.
  if (answer.repositories?.length !== 1 || answer.repositories[0]?.id !== repositoryId) {
    throw new GitHubError("GitHub's token is not for exactly this repository");
  }
  return { token: answer.token, expires_at: answer.expires_at };
}

async function call(
  api: string,
  method: string,
  path: string,
  jwt: string,
  body: unknown,
  reasons: Record<number, string>,
): Promise<unknown> {
  let response: Response;
  try {
    response = await fetch(api + path, {
      method,
      headers: {
        accept: "application/vnd.github+json",
        authorization: `Bearer ${jwt}`,
        "user-agent": "octroi",
        "x-github-api-version": "2022-11-28",
        ...(body === undefined ? {} : { "content-type": "application/json" }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      signal: AbortSignal.timeout(10_000),
    });
  } catch {
    throw new GitHubError("GitHub did not answer");
  }
  if (!response.ok) {
    const reason =
      reasons[response.status] ??
      (response.status === 401 ? "GitHub refused the app's key. Is it the key of the app in client_id?" : undefined);
    throw new GitHubError(reason ?? `GitHub answered with status ${response.status}`);
  }
  try {
    return await response.json();
  } catch {
    throw new GitHubError("GitHub's answer was not JSON");
  }
}

/** The only place that uses the app's key. A signing service could take over here. */
async function appJwt(clientId: string, privateKey: string): Promise<string> {
  const encode = (value: unknown) => toBase64Url(new TextEncoder().encode(JSON.stringify(value)));
  const now = Math.floor(Date.now() / 1000);
  // GitHub allows ten minutes, and advises to start a minute early in case the clocks differ.
  const text = `${encode({ alg: "RS256", typ: "JWT" })}.${encode({ iss: clientId, iat: now - 60, exp: now + 300 })}`;
  const key = await importPrivateKey(privateKey);
  const signature = await crypto.subtle.sign("RSASSA-PKCS1-v1_5", key, new TextEncoder().encode(text));
  return `${text}.${toBase64Url(new Uint8Array(signature))}`;
}

export async function importPrivateKey(pem: string): Promise<webcrypto.CryptoKey> {
  const match = /-----BEGIN (RSA )?PRIVATE KEY-----([\sA-Za-z0-9+/=]+)-----END (RSA )?PRIVATE KEY-----/.exec(pem);
  if (!match) throw new Error("the app's key is not a PEM private key");
  try {
    const der = fromBase64(match[2]!.replace(/\s/g, ""));
    return await crypto.subtle.importKey(
      "pkcs8",
      match[1] ? wrapPkcs1(der) : der,
      { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
      false,
      ["sign"],
    );
  } catch {
    // The original error might quote its input.
    throw new Error("the app's key can't be read");
  }
}

/** GitHub hands out PKCS#1 keys and WebCrypto takes only PKCS#8, which is the same key in an envelope. */
function wrapPkcs1(key: Uint8Array): Uint8Array<ArrayBuffer> {
  const version = [0x02, 0x01, 0x00];
  const rsaEncryption = [0x30, 0x0d, 0x06, 0x09, 0x2a, 0x86, 0x48, 0x86, 0xf7, 0x0d, 0x01, 0x01, 0x01, 0x05, 0x00];
  return der(0x30, [...version, ...rsaEncryption, ...der(0x04, key)]);
}

function der(tag: number, content: ArrayLike<number>): Uint8Array<ArrayBuffer> {
  const length: number[] = [];
  for (let rest = content.length; rest > 0; rest >>>= 8) length.unshift(rest & 0xff);
  const header = content.length < 0x80 ? [tag, content.length] : [tag, 0x80 | length.length, ...length];
  const result = new Uint8Array(header.length + content.length);
  result.set(header);
  result.set(content, header.length);
  return result;
}
