import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { after, before, test } from "node:test";
import { FakeGitHub } from "./fake-github.ts";
import { run, runAction } from "./run.ts";

const github = new FakeGitHub();
const answers: { status: number; body: object }[] = [];
let asked = 0;
const worker = createServer((_, response) => {
  asked++;
  const { status, body } = answers.shift()!;
  response.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body));
});
let url = "";
const good = { status: 200, body: { token: "ghs_made_up_token", expires_at: "2030-01-01T00:00:00Z" } };

before(async () => {
  await github.start();
  await new Promise<void>((done) => worker.listen(0, "127.0.0.1", done));
  url = `http://127.0.0.1:${(worker.address() as AddressInfo).port}`;
});
after(() => (github.stop(), worker.close()));

test("tries again after an outage, masks both tokens and saves the result", async () => {
  answers.push({ status: 503, body: { error: "GitHub's keys are not available", id: "abc" } }, good);
  const { code, output, outputs, state } = await runAction(github.url, `${url}/`);
  assert.equal(code, 0, output);
  assert.match(output, /keys are not available.*under abc.*Trying again in 2 seconds/);
  assert.match(output, /::add-mask::ey/);
  assert.match(output, /::add-mask::ghs_made_up_token/);
  assert.equal(output.split("ghs_made_up_token").length, 2, "the token appears only in its mask");
  assert.deepEqual(outputs, { token: "ghs_made_up_token", "expires-at": "2030-01-01T00:00:00Z" });
  assert.deepEqual(state, { token: "ghs_made_up_token" });
});

test("a refusal fails at once and names the entry in the log", async () => {
  asked = 0;
  answers.push({ status: 403, body: { error: "refused", id: "abc" } });
  const { code, output, outputs } = await runAction(github.url, url);
  assert.equal(code, 1);
  assert.match(output, /::error::octroi answered with status 403: refused\..*under abc/);
  assert.equal(asked, 1);
  assert.deepEqual(outputs, {});
});

test("explains a missing permission, a missing input and an address without https", async () => {
  assert.match((await runAction(github.url, url, { ACTIONS_ID_TOKEN_REQUEST_URL: "" })).output, /::error::.*id-token: write/);
  assert.match((await runAction(github.url, url, { INPUT_RULE: "" })).output, /::error::The input `rule` is missing/);
  assert.match((await runAction(github.url, "http://octroi.example.com")).output, /::error::.*https/);
});

test("a token that can't be saved is revoked, and no other one is requested", async () => {
  for (const file of ["GITHUB_OUTPUT", "GITHUB_STATE"]) {
    asked = 0;
    github.calls.length = 0;
    answers.push(good);
    const { code, output } = await runAction(github.url, url, { [file]: "/", GITHUB_API_URL: github.url });
    assert.equal(code, 1);
    assert.match(output, /::error::/);
    assert.equal(asked, 1);
    assert.deepEqual(github.calls.filter((c) => c.method === "DELETE").map((c) => c.authorization), [`Bearer ${github.token}`]);
  }
});

test("revokes the token afterwards, and only warns when that fails", async () => {
  const post = (token?: string) => run("action/post.ts", [], { GITHUB_API_URL: github.url, ...(token ? { STATE_token: token } : {}) });
  github.calls.length = 0;
  assert.match((await post(github.token)).output, /is revoked/);
  assert.equal(github.calls[0]!.authorization, `Bearer ${github.token}`);

  github.override.set("DELETE /installation/token", { status: 500 });
  github.calls.length = 0;
  const failed = await post(github.token);
  assert.equal(failed.code, 0);
  assert.equal(github.calls.length, 3, "a short outage must not leave the token alive");
  assert.match(failed.output, /::warning::.*status 500/);
  assert.ok(!failed.output.includes(github.token));
  assert.deepEqual(await post(), { code: 0, output: "" });
});
