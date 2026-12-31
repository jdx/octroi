import { parseConfig } from "./config.ts";
import { GITHUB_API, GitHubError, installationToken } from "./github.ts";
import { BadToken, type Claims, GITHUB_ISSUER, KeysUnavailable, Verifier } from "./oidc.ts";
import { mismatch } from "./rules.ts";

type RateLimit = { limit(options: { key: string }): Promise<{ success: boolean }> };

export type Env = {
  /** The app's private key, a Worker secret. */
  GITHUB_APP_KEY?: string;
  ADDRESS_LIMIT: RateLimit;
  REPOSITORY_LIMIT: RateLimit;
};

/** Other places than GitHub's own, for tests. */
export type Endpoints = { api?: string; issuer?: string };

const MAX_BODY = 1024;
const MAX_TOKEN = 16 * 1024;

/** Builds the Worker. A bad config throws right here, which makes the deploy fail. */
export function octroi(rawConfig: unknown, endpoints: Endpoints = {}) {
  const config = parseConfig(rawConfig);
  const api = endpoints.api ?? GITHUB_API;
  const verifier = new Verifier(endpoints.issuer ?? GITHUB_ISSUER);

  return {
    async fetch(request: Request, env: Env): Promise<Response> {
      const url = new URL(request.url);
      if (url.pathname !== "/token") return answer(404, { error: "not found" });
      if (request.method !== "POST") return answer(405, { error: "use POST" }, { allow: "POST" });

      const id = crypto.randomUUID();
      const entry: Record<string, string> = { id };
      const finish = (status: number, result: string, body: Record<string, unknown>) => {
        // Only these fields are ever logged, so no token or header can end up here.
        console.log(JSON.stringify({ ...entry, status, result }));
        return answer(status, status === 200 ? body : { ...body, id });
      };
      const refuse = (reason: string) => finish(403, `refused: ${reason}`, { error: "refused" });

      try {
        const address = request.headers.get("cf-connecting-ip") ?? "unknown";
        if (!(await env.ADDRESS_LIMIT.limit({ key: address })).success) {
          return finish(429, "too many requests from one address", { error: "too many requests" });
        }

        const token = /^Bearer ([\w.-]+)$/i.exec(request.headers.get("authorization") ?? "")?.[1];
        if (!token || token.length > MAX_TOKEN) return finish(401, "no token", { error: "send an OIDC token" });
        const name = await ruleName(request);
        if (name === undefined) return finish(400, "no rule", { error: 'send {"rule": "name"}' });

        // Cloudflare only routes this Worker's own addresses here, so the address
        // that was called is the audience. A token made for another service fails.
        const claims: Claims = await verifier.verify(token, url.origin);
        entry.repository_id = claims.repository_id;
        entry.run_id = claims.run_id;
        // Tells which job of the run it was. No rule depends on it, so it may be missing.
        const job = claims.check_run_id;
        if ((typeof job === "string" || typeof job === "number") && /^\d+$/.test(`${job}`)) entry.job_id = `${job}`;

        if (!(await env.REPOSITORY_LIMIT.limit({ key: claims.repository_id })).success) {
          return finish(429, "too many requests from one repository", { error: "too many requests" });
        }

        const rule = Object.hasOwn(config.rules, name) ? config.rules[name] : undefined;
        if (!rule) return refuse("no such rule");
        entry.rule = name;
        const wrong = mismatch(rule, config.owners, claims);
        if (wrong) return refuse(wrong);

        if (!env.GITHUB_APP_KEY) return finish(500, "no key stored", { error: "the Worker has no app key yet" });
        const issued = await installationToken(api, config.client_id, env.GITHUB_APP_KEY, claims, rule.permissions);
        return finish(200, "issued", { ...issued, permissions: rule.permissions });
      } catch (error) {
        if (error instanceof BadToken) return refuse(error.message);
        if (error instanceof KeysUnavailable) return finish(503, error.message, { error: "GitHub's keys are not available" });
        if (error instanceof GitHubError) return finish(502, error.message, { error: error.message });
        return finish(500, error instanceof Error ? error.message : "unknown error", { error: "internal error" });
      }
    },
  };
}

async function ruleName(request: Request): Promise<string | undefined> {
  if (Number(request.headers.get("content-length") ?? Infinity) > MAX_BODY) return undefined;
  try {
    const body = (await request.json()) as { rule?: unknown } | null;
    return typeof body?.rule === "string" ? body.rule : undefined;
  } catch {
    return undefined;
  }
}

function answer(status: number, body: unknown, headers: Record<string, string> = {}): Response {
  return Response.json(body, { status, headers: { "cache-control": "no-store", ...headers } });
}
