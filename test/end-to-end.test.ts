import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { startDevWorker } from "./dev-worker.ts";
import { FakeGitHub, sampleConfig } from "./fake-github.ts";
import { runAction } from "./run.ts";

const github = new FakeGitHub();
let worker: Awaited<ReturnType<typeof startDevWorker>>;

before(async () => {
  await github.start();
  worker = await startDevWorker(sampleConfig(), { api: github.url, issuer: github.url }, github.appKey);
});
after(() => (worker?.stop(), github.stop()));

test("the action gets a token from the Worker in Cloudflare's runtime", async () => {
  const { code, output, outputs } = await runAction(github.url, worker.url);
  assert.equal(code, 0, output + worker.output());
  assert.equal(outputs.token, github.token);
  assert.match(worker.output(), /"result":"issued"/);
  assert.ok(!worker.output().includes(github.token));
});

test("and nothing from a branch that the rule doesn't name", async () => {
  github.jobClaims = { ref: "refs/heads/evil", workflow_ref: "octo/hello/.github/workflows/upgrade.yml@refs/heads/evil" };
  const { code, output, outputs } = await runAction(github.url, worker.url);
  assert.equal(code, 1);
  assert.match(output, /::error::octroi answered with status 403: refused/);
  assert.deepEqual(outputs, {});
  assert.match(worker.output(), /refused: ref/);
});
