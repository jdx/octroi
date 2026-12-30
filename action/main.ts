import { randomUUID } from "node:crypto";
import { appendFileSync } from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";
import { revoke } from "./revoke.ts";

const ATTEMPTS = 4;

/** Something that another try won't change. */
class Final extends Error {}

function input(name: string): string {
  const value = process.env[`INPUT_${name.toUpperCase()}`]?.trim();
  if (!value) throw new Final(`The input \`${name}\` is missing.`);
  return value;
}

function mask(value: string): void {
  console.log(`::add-mask::${value}`);
}

/** Writes to one of the files that the runner reads outputs and state from. */
function save(file: "GITHUB_OUTPUT" | "GITHUB_STATE", name: string, value: string): void {
  const path = process.env[file];
  if (!path) throw new Final(`${file} is not set. This action only runs in GitHub Actions.`);
  const end = `end-${randomUUID()}`;
  appendFileSync(path, `${name}<<${end}\n${value}\n${end}\n`);
}

/** The Worker's origin, which is also the audience of the OIDC token. */
function origin(address: string): string {
  let url: URL;
  try {
    url = new URL(address);
  } catch {
    throw new Final(`\`url\` is not an address: ${address}`);
  }
  if (url.protocol !== "https:" && url.hostname !== "127.0.0.1") throw new Final("`url` must start with https://");
  return url.origin;
}

async function oidcToken(audience: string): Promise<string> {
  const { ACTIONS_ID_TOKEN_REQUEST_URL: address, ACTIONS_ID_TOKEN_REQUEST_TOKEN: secret } = process.env;
  if (!address || !secret) {
    throw new Final(
      "This job can't get an OIDC token. Add `id-token: write` to its `permissions`. Pull requests from forks never get one.",
    );
  }
  const url = new URL(address);
  url.searchParams.set("audience", audience);
  const response = await request(url.href, { headers: { authorization: `Bearer ${secret}` } }, "GitHub's OIDC service");
  const { value } = (await response.json()) as { value?: unknown };
  if (typeof value !== "string") throw new Error("GitHub sent no OIDC token.");
  mask(value);
  return value;
}

async function request(url: string, init: RequestInit, who: string): Promise<Response> {
  let response: Response;
  try {
    response = await fetch(url, { ...init, redirect: "error", signal: AbortSignal.timeout(30_000) });
  } catch (error) {
    throw new Error(`${who} did not answer: ${error instanceof Error ? error.message : error}`);
  }
  if (response.ok) return response;

  const body = (await response.json().catch(() => ({}))) as { error?: unknown; id?: unknown };
  const reason = typeof body.error === "string" ? body.error : "no reason given";
  const reference = typeof body.id === "string" ? ` The Worker's log has the details under ${body.id}.` : "";
  const message = `${who} answered with status ${response.status}: ${reason}.${reference}`;
  throw response.status >= 500 || response.status === 429 ? new Error(message) : new Final(message);
}

async function getToken(url: string, rule: string): Promise<{ token: string; expires_at: string }> {
  // Every try takes a new OIDC token, because they only live for minutes.
  const response = await request(
    `${url}/token`,
    {
      method: "POST",
      headers: { authorization: `Bearer ${await oidcToken(url)}`, "content-type": "application/json" },
      body: JSON.stringify({ rule }),
    },
    "octroi",
  );
  const body = (await response.json()) as { token?: unknown; expires_at?: unknown };
  if (typeof body.token !== "string" || typeof body.expires_at !== "string") throw new Final("octroi sent no token.");
  return { token: body.token, expires_at: body.expires_at };
}

/**
 * Tries again after outages. If only the answer got lost, the Worker has made a
 * token that nobody received. It can't be revoked from here and expires within an hour.
 */
async function getTokenPatiently(url: string, rule: string) {
  for (let attempt = 1; ; attempt++) {
    try {
      return await getToken(url, rule);
    } catch (error) {
      if (error instanceof Final || attempt === ATTEMPTS) throw error;
      const seconds = 2 ** attempt;
      console.log(`${error instanceof Error ? error.message : error} Trying again in ${seconds} seconds.`);
      await sleep(seconds * 1000);
    }
  }
}

async function main(): Promise<void> {
  const { token, expires_at } = await getTokenPatiently(origin(input("url")), input("rule"));
  mask(token);
  try {
    save("GITHUB_STATE", "token", token);
    save("GITHUB_OUTPUT", "token", token);
    save("GITHUB_OUTPUT", "expires-at", expires_at);
  } catch (error) {
    // Nobody can use the token now, and the step at the end of the job may not know it.
    await revoke(token).catch(() => {});
    throw error;
  }
  console.log(`Got a token for ${process.env.GITHUB_REPOSITORY}. It is valid until ${expires_at}.`);
}

try {
  await main();
} catch (error) {
  console.log(`::error::${error instanceof Error ? error.message : error}`);
  process.exitCode = 1;
}
