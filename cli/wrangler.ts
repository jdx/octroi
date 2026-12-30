import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { type Config, parseConfig } from "../src/config.ts";

const ROOT = resolve(import.meta.dirname, "..");
const WRANGLER = join(ROOT, "node_modules", "wrangler", "bin", "wrangler.js");

export function readConfig(folder: string): Config {
  const file = join(folder, "octroi.json");
  let text: string;
  try {
    text = readFileSync(file, "utf8");
  } catch {
    throw new Error(`${file} can't be read. Run \`aubr setup ${folder}\` first.`);
  }
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch (error) {
    throw new Error(`${file} is not valid JSON: ${error instanceof Error ? error.message : error}`);
  }
  return parseConfig(value);
}

/** Writes what wrangler needs to build this Worker, and returns the path of its config. */
export function prepare(folder: string, config: Config): string {
  const build = join(ROOT, ".build", config.worker);
  mkdirSync(build, { recursive: true });
  const path = (file: string) => JSON.stringify(file);
  writeFileSync(
    join(build, "entry.ts"),
    [
      `import config from ${path(resolve(folder, "octroi.json"))};`,
      `import { octroi } from ${path(join(ROOT, "src", "worker.ts"))};`,
      "export default octroi(config);",
      "",
    ].join("\n"),
  );
  const file = join(build, "wrangler.json");
  writeFileSync(file, JSON.stringify(wranglerConfig(config), null, 2));
  return file;
}

export function wranglerConfig(config: Config): Record<string, unknown> {
  return {
    name: config.worker,
    main: "entry.ts",
    compatibility_date: "2026-12-01",
    ...(config.account_id ? { account_id: config.account_id } : {}),
    ...(config.domain
      ? { workers_dev: false, routes: [{ pattern: config.domain, custom_domain: true }] }
      : { workers_dev: true }),
    // Older versions stay reachable under preview addresses otherwise, with their old rules.
    preview_urls: false,
    observability: { enabled: true, logs: { enabled: true, invocation_logs: false } },
    ratelimits: [
      { name: "ADDRESS_LIMIT", namespace_id: "7301", simple: { limit: 60, period: 60 } },
      { name: "REPOSITORY_LIMIT", namespace_id: "7302", simple: { limit: 60, period: 60 } },
    ],
  };
}

/** Stops when nobody is logged in to Cloudflare. Plain `whoami` succeeds even then. */
export function requireLogin(): void {
  const result = spawnSync(process.execPath, [WRANGLER, "whoami", "--json"], { cwd: ROOT, stdio: "ignore" });
  if (result.status !== 0) throw new Error("Log in to Cloudflare first: aube exec wrangler login");
}

/** Runs wrangler. `stdin` is for secrets: arguments would show up in the process list. */
export function wrangler(args: string[], stdin?: string): void {
  const result = spawnSync(process.execPath, [WRANGLER, ...args], {
    cwd: ROOT,
    stdio: [stdin === undefined ? "inherit" : "pipe", "inherit", "inherit"],
    ...(stdin === undefined ? {} : { input: stdin }),
  });
  if (result.status !== 0) throw new Error(`wrangler ${args[0]} failed.`);
}
