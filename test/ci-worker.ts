// For CI: a Worker on this machine that checks GitHub's real OIDC tokens, with a rule
// for the workflow that is running. Only the API, and so the token it gives, is made up.
import { FakeGitHub } from "./fake-github.ts";
import { startDevWorker } from "./dev-worker.ts";

const env = (name: string) => {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is not set`);
  return value;
};

const github = await new FakeGitHub().start();
const repository = env("GITHUB_REPOSITORY");
const id = Number(env("GITHUB_REPOSITORY_ID"));
github.override.set(`GET /repos/${repository}/installation`, { status: 200, body: { id: 44 } });

// The rule keeps the default ref. So a push to main gets a token, and a pull request is refused
// because of its ref, which is the last condition but one: everything before it has to fit.
const rule = {
  repositories: { [repository]: id },
  workflow: /\/(\.github\/workflows\/[^@]+)@/.exec(env("GITHUB_WORKFLOW_REF"))![1]!,
  events: [env("GITHUB_EVENT_NAME")],
  permissions: { contents: "read" },
};
const worker = await startDevWorker(
  {
    worker: "octroi",
    client_id: "Iv1.madeup",
    owners: { [repository.split("/")[0]!]: Number(env("GITHUB_REPOSITORY_OWNER_ID")) },
    rules: { ci: rule },
  },
  { api: github.url },
  github.appKey,
  8787,
);
console.log(`ready on ${worker.url}`);
process.on("SIGTERM", () => (worker.stop(), github.stop(), console.log(worker.output())));
