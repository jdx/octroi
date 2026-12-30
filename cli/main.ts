import { accessSync, constants, existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { text } from "node:stream/consumers";
import { parseArgs } from "node:util";
import { type Config, parseConfig } from "../src/config.ts";
import { importPrivateKey } from "../src/github.ts";
import { createApp, type NewApp } from "./app.ts";
import { prepare, readConfig, requireLogin, wrangler } from "./wrangler.ts";

const USAGE = `octroi

  npm run setup -- FOLDER --owner ACCOUNT   create the GitHub App and the Worker
      --worker NAME          name of the Worker, "octroi" by default
      --app-name NAME        name of the GitHub App, "ACCOUNT-octroi" by default
      --domain HOST          use this host of yours instead of a workers.dev address
      --permission NAME=LEVEL   a permission of the app, can be repeated
                             (default: contents=write and pull_requests=write)
  npm run validate -- FOLDER                check octroi.json
  npm run deploy -- FOLDER                  deploy after a change to octroi.json
  npm run key -- FOLDER < KEY.pem           store a new key of the app

FOLDER is yours and holds octroi.json. Keep it in a private repository.`;

const KEY = "GITHUB_APP_KEY";

async function setup(folder: string, options: Options): Promise<void> {
  const file = join(folder, "octroi.json");
  if (existsSync(file)) throw new Error(`${file} exists already. Use \`npm run deploy\` to deploy it.`);
  if (!options.owner) throw new Error("--owner is missing: the GitHub account that has the repositories.");

  const response = await fetch(`https://api.github.com/users/${encodeURIComponent(options.owner)}`, {
    headers: { "user-agent": "octroi" },
  });
  if (response.status === 404) throw new Error(`GitHub has no account named ${options.owner}.`);
  if (response.status === 403 || response.status === 429) {
    // The reset time only says when to try again if no requests are left.
    const usedUp = response.headers.get("x-ratelimit-remaining") === "0";
    const reset = new Date(Number(response.headers.get("x-ratelimit-reset")) * 1000);
    const when = usedUp ? `after ${reset.toLocaleTimeString()}` : "in a few minutes";
    throw new Error(`GitHub refused to look up the account, most likely after too many requests from your network. Try again ${when}.`);
  }
  if (!response.ok) throw new Error(`GitHub couldn't look up the account: status ${response.status}.`);
  const account = (await response.json()) as { id: number; login: string; type: string };

  const config: Config = {
    worker: options.worker ?? "octroi",
    client_id: "not-created-yet",
    ...(options.domain ? { domain: options.domain } : {}),
    owners: { [account.login]: account.id },
    rules: {},
  };
  // Everything that can go wrong should do so now. Later there would be an app whose key has nowhere to go.
  parseConfig(config);
  const permissions = parsePermissions(options.permission ?? ["contents=write", "pull_requests=write"]);
  mkdirSync(folder, { recursive: true });
  accessSync(folder, constants.W_OK);
  requireLogin();

  const app = await createApp({
    name: options["app-name"] ?? `${account.login}-octroi`,
    owner: account.login,
    organization: account.type === "Organization",
    permissions,
  });
  config.client_id = app.client_id;
  const json = `${JSON.stringify(config, null, 2)}\n`;

  try {
    writeFileSync(file, json, { flag: "wx" });
    const built = prepare(folder, config);
    wrangler(["deploy", "--config", built]);
    wrangler(["secret", "put", KEY, "--config", built], app.pem);
  } catch (error) {
    console.error(
      `\nThe app exists, but its key didn't reach the Worker and is gone now.
This belongs in ${file}, if it isn't there yet:

${json}
Then:
  1. npm run deploy -- ${folder}
  2. make a new key at ${app.html_url}, and run npm run key -- ${folder} < KEY.pem`,
    );
    throw error;
  }
  console.log(`
Done. No rule exists yet, so the Worker refuses everything. Next:
  1. Install the app on your repositories: ${app.html_url}/installations/new
  2. Add a rule to ${file}
  3. npm run deploy -- ${folder}`);
}

function parsePermissions(list: string[]): NewApp["permissions"] {
  const permissions: NewApp["permissions"] = {};
  for (const item of list) {
    const [, name, level] = /^([a-z_]+)=(read|write)$/.exec(item) ?? [];
    if (!name || !level) throw new Error(`--permission ${item}: write it like contents=write.`);
    permissions[name] = level as "read" | "write";
  }
  return permissions;
}

async function storeKey(folder: string): Promise<void> {
  const config = readConfig(folder);
  if (process.stdin.isTTY) throw new Error(`Send the key file into the command: npm run key -- ${folder} < KEY.pem`);
  const pem = await text(process.stdin);
  await importPrivateKey(pem);
  wrangler(["secret", "put", KEY, "--config", prepare(folder, config)], pem);
  console.log("Stored. Run a workflow to test it, then delete the old key on GitHub and the key file here.");
}

const { values: options, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    owner: { type: "string" },
    worker: { type: "string" },
    "app-name": { type: "string" },
    domain: { type: "string" },
    permission: { type: "string", multiple: true },
  },
});
type Options = typeof options;

try {
  const [command, target, ...rest] = positionals;
  if (!command || !target || rest.length > 0) throw new Error(USAGE);
  const folder = resolve(target);
  if (command === "setup") await setup(folder, options);
  else if (command === "key") await storeKey(folder);
  else if (command === "deploy") wrangler(["deploy", "--config", prepare(folder, readConfig(folder))]);
  else if (command === "validate") {
    const rules = Object.keys(readConfig(folder).rules).length;
    console.log(`octroi.json is fine: ${rules} ${rules === 1 ? "rule" : "rules"}.`);
  } else throw new Error(USAGE);
} catch (error) {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
}
