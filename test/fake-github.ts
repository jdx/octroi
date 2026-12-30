import { createPrivateKey, createPublicKey, createSign, createVerify, generateKeyPairSync, type KeyObject } from "node:crypto";
import { createServer, type IncomingMessage } from "node:http";
import type { AddressInfo } from "node:net";
import { text } from "node:stream/consumers";

export type Call = { method: string; path: string; authorization: string; body: any };
type Answer = { status: number; body?: unknown };

const base64url = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");

export function signJwt(key: KeyObject, claims: object, header: object = { alg: "RS256", kid: "key-1" }): string {
  const signed = `${base64url(header)}.${base64url(claims)}`;
  return `${signed}.${createSign("RSA-SHA256").update(signed).sign(key, "base64url")}`;
}

/**
 * Plays GitHub: the API, the published OIDC keys, and the address where a job
 * asks for its OIDC token. All keys are made up on the spot.
 */
export class FakeGitHub {
  readonly calls: Call[] = [];
  readonly oidcKey = generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey;
  /** The app's key in the format that GitHub hands out. */
  readonly appKey = generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey.export({ type: "pkcs1", format: "pem" }) as string;
  readonly token = "ghs_made_up_token";
  /** Answers that replace the normal ones, by "METHOD /path". */
  readonly override = new Map<string, Answer>();
  /** Claims for the tokens that the fake job gets. */
  jobClaims: Record<string, unknown> = {};
  url = "";
  readonly #server = createServer(async (request, response) => {
    const { status, body } = await this.#answer(request);
    response.writeHead(status, { "content-type": "application/json" }).end(body === undefined ? undefined : JSON.stringify(body));
  });

  async start(): Promise<this> {
    await new Promise<void>((done) => this.#server.listen(0, "127.0.0.1", done));
    this.url = `http://127.0.0.1:${(this.#server.address() as AddressInfo).port}`;
    return this;
  }

  stop(): void {
    this.#server.close();
    this.#server.closeAllConnections();
  }

  claims(audience: string, changes: Record<string, unknown> = {}): Record<string, unknown> {
    const now = Math.floor(Date.now() / 1000);
    return {
      iss: this.url,
      aud: audience,
      iat: now,
      nbf: now - 5,
      exp: now + 300,
      repository: "octo/hello",
      repository_id: "22",
      repository_owner_id: "11",
      workflow_ref: "octo/hello/.github/workflows/upgrade.yml@refs/heads/main",
      job_workflow_ref: "octo/hello/.github/workflows/upgrade.yml@refs/heads/main",
      ref: "refs/heads/main",
      event_name: "schedule",
      run_id: "33",
      ...changes,
    };
  }

  async #answer(request: IncomingMessage): Promise<Answer> {
    const url = new URL(request.url ?? "/", this.url);
    const raw = await text(request);
    const authorization = request.headers.authorization ?? "";
    this.calls.push({ method: request.method!, path: url.pathname, authorization, body: raw ? JSON.parse(raw) : undefined });

    const route = `${request.method} ${url.pathname}`;
    const replaced = this.override.get(route);
    if (replaced) return replaced;
    switch (route) {
      case "GET /.well-known/jwks":
        return { status: 200, body: { keys: [{ ...createPublicKey(this.oidcKey).export({ format: "jwk" }), kid: "key-1", alg: "RS256", use: "sig" }] } };
      case "GET /oidc":
        return { status: 200, body: { value: signJwt(this.oidcKey, this.claims(url.searchParams.get("audience")!, this.jobClaims)) } };
      case "GET /repos/octo/hello/installation":
        return this.#isApp(authorization) ? { status: 200, body: { id: 44 } } : { status: 401 };
      case "POST /app/installations/44/access_tokens":
        if (!this.#isApp(authorization)) return { status: 401 };
        return {
          status: 201,
          body: { token: this.token, expires_at: "2030-01-01T00:00:00Z", repositories: JSON.parse(raw).repository_ids.map((id: number) => ({ id })) },
        };
      case "DELETE /installation/token":
        return { status: authorization === `Bearer ${this.token}` ? 204 : 401 };
      default:
        return { status: 404 };
    }
  }

  #isApp(authorization: string): boolean {
    const [head, body, signature] = authorization.replace("Bearer ", "").split(".");
    const valid = createVerify("RSA-SHA256").update(`${head}.${body}`).verify(createPublicKey(createPrivateKey(this.appKey)), signature!, "base64url");
    const claims = JSON.parse(Buffer.from(body!, "base64url").toString());
    return valid && claims.iss === "Iv1.madeup" && claims.exp - claims.iat <= 600;
  }
}

export function sampleConfig() {
  return {
    worker: "octroi",
    client_id: "Iv1.madeup",
    owners: { octo: 11 } as Record<string, number>,
    rules: {
      upgrade: {
        repositories: { "octo/hello": 22 } as Record<string, number>,
        workflow: ".github/workflows/upgrade.yml",
        events: ["schedule", "workflow_dispatch"],
        permissions: { contents: "write", pull_requests: "write" },
      } as Record<string, any>,
    } as Record<string, Record<string, any>>,
  };
}
