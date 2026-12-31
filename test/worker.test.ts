import assert from "node:assert/strict";
import { createPrivateKey, generateKeyPairSync } from "node:crypto";
import { after, afterEach, before, beforeEach, mock, test } from "node:test";
import { octroi } from "../src/worker.ts";
import { FakeGitHub, sampleConfig, signJwt } from "./fake-github.ts";

const WORKER = "https://octroi.example.com";
const TOKENS = "POST /app/installations/44/access_tokens";
const github = new FakeGitHub();
const allow = { limit: async () => ({ success: true }) };
let log: ReturnType<typeof mock.method<typeof console, "log">>;

before(() => github.start());
after(() => github.stop());
beforeEach(() => {
  github.calls.length = 0;
  github.override.clear();
  log = mock.method(console, "log", () => {});
});
afterEach(() => log.mock.restore());

type Options = { claims?: Record<string, unknown>; token?: string; rule?: unknown; config?: any; env?: object; init?: RequestInit; path?: string };

async function ask({ claims, token, rule = "upgrade", config = sampleConfig(), env, init, path = "/token" }: Options = {}) {
  const body = JSON.stringify({ rule });
  const worker = octroi(config, { api: github.url, issuer: github.url });
  const response = await worker.fetch(
    new Request(WORKER + path, {
      method: "POST",
      headers: {
        authorization: `Bearer ${token ?? signJwt(github.oidcKey, github.claims(WORKER, claims))}`,
        "content-length": String(body.length),
      },
      body,
      ...init,
    }),
    { GITHUB_APP_KEY: github.appKey, ADDRESS_LIMIT: allow, REPOSITORY_LIMIT: allow, ...env },
  );
  return { status: response.status, body: (await response.json()) as any, headers: response.headers };
}

const asked = () => github.calls.filter((c) => `${c.method} ${c.path}` === TOKENS);
const logged = () => JSON.parse(log.mock.calls.at(-1)!.arguments[0]);

test("gives a token for exactly the calling repository and the rule's permissions", async () => {
  const { status, body, headers } = await ask();
  assert.equal(status, 200);
  assert.deepEqual(body, {
    token: github.token,
    expires_at: "2030-01-01T00:00:00Z",
    permissions: { contents: "write", pull_requests: "write" },
  });
  assert.equal(headers.get("cache-control"), "no-store");
  assert.deepEqual(asked().map((c) => c.body), [{ repository_ids: [22], permissions: { contents: "write", pull_requests: "write" } }]);
});

test("a rule with several repositories still gives a token for only one", async () => {
  const config = sampleConfig();
  config.rules.upgrade!.repositories = { "octo/other": 21, "octo/hello": 22 };
  assert.equal((await ask({ config })).status, 200);
  assert.deepEqual(asked()[0]!.body.repository_ids, [22]);
});

test("the caller can't ask for permissions or repositories", async () => {
  const body = JSON.stringify({ rule: "upgrade", permissions: { administration: "write" }, repository_ids: [1] });
  const token = signJwt(github.oidcKey, github.claims(WORKER));
  await ask({ init: { body, headers: { authorization: `Bearer ${token}`, "content-length": String(body.length) } } });
  assert.deepEqual(asked()[0]!.body, { repository_ids: [22], permissions: { contents: "write", pull_requests: "write" } });
});

const now = Math.floor(Date.now() / 1000);
const refusals: [string, Record<string, unknown>, string][] = [
  ["another audience", { aud: "https://other.example.com" }, "wrong audience"],
  ["a list of audiences", { aud: [WORKER] }, "wrong audience"],
  ["another issuer", { iss: "https://evil.example.com" }, "wrong issuer"],
  ["an expired token", { exp: now - 1 }, "expired"],
  ["a token without expiry", { exp: undefined }, "expired"],
  ["a token from the future", { iat: now + 600 }, "issued in the future"],
  ["a token that isn't valid yet", { nbf: now + 600 }, "not valid yet"],
  ["an old token with a long life", { iat: now - 3600, exp: now + 3600 }, "too old"],
  ["a missing claim", { event_name: undefined }, "no event_name"],
  ["another repository", { repository_id: "99" }, "repository"],
  ["a repository that has taken over the name", { repository_id: "99", repository: "octo/hello" }, "repository"],
  ["a repository that moved to another owner", { repository_owner_id: "99" }, "owner"],
  ["another workflow", { workflow_ref: "octo/hello/.github/workflows/evil.yml@refs/heads/main" }, "workflow"],
  ["a workflow file from another repository", { workflow_ref: "evil/hello/.github/workflows/upgrade.yml@refs/heads/main" }, "workflow"],
  ["a workflow file from another branch", { workflow_ref: "octo/hello/.github/workflows/upgrade.yml@refs/heads/evil" }, "workflow"],
  ["another branch", { ref: "refs/heads/evil", workflow_ref: "octo/hello/.github/workflows/upgrade.yml@refs/heads/evil" }, "ref"],
  ["a pull request", { ref: "refs/pull/1/merge", workflow_ref: "octo/hello/.github/workflows/upgrade.yml@refs/pull/1/merge", event_name: "pull_request" }, "ref"],
  ["pull_request_target on the default branch", { event_name: "pull_request_target" }, "event"],
  ["an event the rule doesn't name", { event_name: "issue_comment" }, "event"],
];
for (const [name, claims, reason] of refusals) {
  test(`refuses ${name}`, async () => {
    const { status, body } = await ask({ claims });
    assert.equal(status, 403);
    // The caller doesn't learn why. The log does.
    assert.deepEqual(Object.keys(body), ["error", "id"]);
    assert.equal(body.error, "refused");
    assert.deepEqual([logged().result, logged().id], [`refused: ${reason}`, body.id]);
    assert.equal(asked().length, 0);
  });
}

test("refuses bad signatures and algorithms", async () => {
  const claims = github.claims(WORKER);
  const good = signJwt(github.oidcKey, claims);
  const [head, , signature] = good.split(".");
  const other = generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey;
  const forged = Buffer.from(JSON.stringify({ ...claims, repository_id: "1" })).toString("base64url");
  const unsigned = `${Buffer.from('{"alg":"none","kid":"key-1"}').toString("base64url")}.${good.split(".")[1]}`;
  for (const [token, reason] of [
    [signJwt(other, claims), "wrong signature"],
    [`${head}.${forged}.${signature}`, "wrong signature"],
    [signJwt(github.oidcKey, claims, { alg: "HS256", kid: "key-1" }), "algorithm is not RS256"],
    [`${unsigned}.AAAA`, "algorithm is not RS256"],
    [`${unsigned}.`, "not a JWT"],
    [signJwt(github.oidcKey, claims, { alg: "RS256", kid: "key-2" }), "unknown key"],
    [signJwt(github.oidcKey, claims, { alg: "RS256" }), "no key ID"],
    ["a.b.c", "not base64url"],
    ["bm8.bm8.bm8", "not JSON"],
  ] as const) {
    assert.equal((await ask({ token })).status, 403, reason);
    assert.equal(logged().result, `refused: ${reason}`);
  }
  assert.equal(asked().length, 0);
});

test("refuses unknown rules, also ones named like built-in properties", async () => {
  for (const rule of ["other", "constructor", "__proto__"]) assert.equal((await ask({ rule })).status, 403);
  assert.equal(asked().length, 0);
});

test("checks the environment and the reusable workflow when the rule names them", async () => {
  const shared = "octo/shared/.github/workflows/upgrade.yml@refs/heads/main";
  const config = sampleConfig();
  Object.assign(config.rules.upgrade!, { environment: "release", job_workflow_ref: shared });
  assert.equal((await ask({ config })).status, 403);
  assert.equal(logged().result, "refused: environment");
  assert.equal((await ask({ config, claims: { environment: "release" } })).status, 403);
  assert.equal(logged().result, "refused: job_workflow_ref");
  assert.equal((await ask({ config, claims: { environment: "release", job_workflow_ref: shared } })).status, 200);
});

test("a ref that ends in * matches only what starts with it", async () => {
  const config = sampleConfig();
  config.rules.upgrade!.ref = "refs/heads/release/*";
  const on = (ref: string) => ask({ config, claims: { ref, workflow_ref: `octo/hello/.github/workflows/upgrade.yml@${ref}` } });
  assert.equal((await on("refs/heads/release/1.0")).status, 200);
  assert.equal((await on("refs/heads/releases")).status, 403);
  assert.equal((await on("refs/heads/main")).status, 403);
});

test("answers other requests without looking at tokens", async () => {
  assert.equal((await ask({ path: "/" })).status, 404);
  assert.equal((await ask({ init: { method: "GET", body: null } })).status, 405);
  assert.equal((await ask({ init: { headers: {} } })).status, 401);
  assert.equal((await ask({ rule: 5 })).status, 400);
  assert.equal((await ask({ rule: "x".repeat(2000) })).status, 400);
  assert.equal(github.calls.length, 0);
});

test("limits by address before it checks a token, and by repository after", async () => {
  const keys: string[] = [];
  const deny = { limit: async ({ key }: { key: string }) => (keys.push(key), { success: false }) };
  assert.equal((await ask({ env: { ADDRESS_LIMIT: deny } })).status, 429);
  assert.equal(github.calls.length, 0);
  assert.equal((await ask({ env: { REPOSITORY_LIMIT: deny } })).status, 429);
  assert.deepEqual(keys, ["unknown", "22"]);
  assert.equal(asked().length, 0);
});

test("says what is wrong with the app once the rule fits", async () => {
  const installation = "GET /repos/octo/hello/installation";
  for (const [route, answer, message] of [
    [installation, { status: 404 }, /not installed/],
    [installation, { status: 401 }, /refused the app's key/],
    [TOKENS, { status: 422 }, /lacks a permission/],
    [TOKENS, { status: 500 }, /status 500/],
    [TOKENS, { status: 201, body: { token: "t", expires_at: "e", repositories: [{ id: 22 }, { id: 23 }] } }, /not for exactly this repository/],
    [TOKENS, { status: 201, body: { token: "t", expires_at: "e" } }, /not for exactly this repository/],
  ] as const) {
    github.override.clear();
    github.override.set(route, answer);
    const { status, body } = await ask();
    assert.equal(status, 502);
    assert.match(body.error, message);
    assert.equal(body.token, undefined);
  }
});

test("GitHub's keys being away is not a refusal", async () => {
  github.override.set("GET /.well-known/jwks", { status: 500 });
  assert.equal((await ask()).status, 503);
});

test("fetches GitHub's keys once, and not again for every made-up key ID", async () => {
  const worker = octroi(sampleConfig(), { api: github.url, issuer: github.url });
  for (const kid of ["key-1", "x", "y", "key-1"]) {
    const token = signJwt(github.oidcKey, github.claims(WORKER), { alg: "RS256", kid });
    const request = new Request(`${WORKER}/token`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-length": "18" },
      body: '{"rule":"upgrade"}',
    });
    await worker.fetch(request, { GITHUB_APP_KEY: github.appKey, ADDRESS_LIMIT: allow, REPOSITORY_LIMIT: allow });
  }
  assert.equal(github.calls.filter((c) => c.path === "/.well-known/jwks").length, 1);
});

test("takes PKCS#8 keys too, and never repeats a broken key", async () => {
  const pkcs8 = createPrivateKey(github.appKey).export({ type: "pkcs8", format: "pem" });
  assert.equal((await ask({ env: { GITHUB_APP_KEY: pkcs8 } })).status, 200);
  assert.equal((await ask({ env: { GITHUB_APP_KEY: undefined } })).status, 500);
  const broken = "-----BEGIN RSA PRIVATE KEY-----\nc2VjcmV0\n-----END RSA PRIVATE KEY-----";
  const { status, body } = await ask({ env: { GITHUB_APP_KEY: broken } });
  assert.equal(status, 500);
  assert.equal(body.error, "internal error");
  assert.doesNotMatch(log.mock.calls.at(-1)!.arguments[0], /c2Vj|secret/);
});

test("logs who asked and what came out, and no token", async () => {
  const token = signJwt(github.oidcKey, github.claims(WORKER, { check_run_id: "55" }));
  await ask({ token });
  await ask({ token: `${token}x` });
  const lines = log.mock.calls.map((c) => String(c.arguments[0]));
  assert.deepEqual({ ...JSON.parse(lines[0]!), id: "" }, { id: "", repository_id: "22", run_id: "33", job_id: "55", rule: "upgrade", status: 200, result: "issued" });
  for (const line of lines) for (const secret of [token, token.split(".")[2]!, github.token, "PRIVATE KEY"]) assert.ok(!line.includes(secret));
});

test("a job ID that isn't a number is left out of the log and changes nothing", async () => {
  for (const [check_run_id, job_id] of [[55, "55"], [undefined, undefined], [{ toString: null }, undefined], [["55"], undefined], ["x", undefined]]) {
    assert.equal((await ask({ claims: { check_run_id } })).status, 200);
    assert.equal(logged().job_id, job_id);
  }
});

test("a bad config stops the Worker from starting", () => {
  assert.throws(() => octroi({ worker: "octroi" }), /octroi\.json has problems/);
});
