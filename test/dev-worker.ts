import { type ChildProcess, spawn } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { join } from "node:path";
import { prepare } from "../cli/wrangler.ts";
import { type Endpoints } from "../src/worker.ts";
import { parseConfig } from "../src/config.ts";
import { ROOT } from "./run.ts";

/** Runs the Worker in Cloudflare's own runtime on this computer, built the way `deploy` builds it. */
export async function startDevWorker(rawConfig: object, endpoints: Endpoints, key: string, port?: number) {
  const config = parseConfig(rawConfig);
  const folder = join(ROOT, ".build", "test");
  mkdirSync(folder, { recursive: true });
  writeFileSync(join(folder, "octroi.json"), JSON.stringify(config));

  const file = prepare(folder, config);
  const entry = join(file, "..", "entry.ts");
  const code = readFileSync(entry, "utf8");
  const changed = code.replace("octroi(config)", `octroi(config, ${JSON.stringify(endpoints)})`);
  if (changed === code) throw new Error("the entry file looks different than expected");
  writeFileSync(entry, changed);
  writeFileSync(join(file, "..", ".dev.vars"), `GITHUB_APP_KEY=${JSON.stringify(key)}\n`);

  port ??= await freePort();
  const child = spawn(
    process.execPath,
    [join(ROOT, "node_modules/wrangler/bin/wrangler.js"), "dev", "--config", file, "--ip", "127.0.0.1", "--port", String(port)],
    { cwd: ROOT, env: { ...process.env, CI: "true", WRANGLER_SEND_METRICS: "false" }, detached: true },
  );
  let output = "";
  child.stdout.on("data", (data) => (output += data));
  child.stderr.on("data", (data) => (output += data));

  const url = `http://127.0.0.1:${port}`;
  for (let tries = 0; ; tries++) {
    const status = await fetch(url).then((r) => r.status, () => 0);
    if (status === 404) break;
    if (tries === 120 || child.exitCode !== null) {
      stop(child);
      throw new Error(`the Worker did not start:\n${output}`);
    }
    await new Promise((done) => setTimeout(done, 500));
  }
  return { url, output: () => output, stop: () => stop(child) };
}

/** wrangler starts further programs, so this ends the whole group that was started above. */
function stop(child: ChildProcess): void {
  try {
    process.kill(-child.pid!, "SIGTERM");
  } catch {
    child.kill();
  }
}

function freePort(): Promise<number> {
  return new Promise((done) => {
    const server = createServer().listen(0, "127.0.0.1", () => {
      const { port } = server.address() as { port: number };
      server.close(() => done(port));
    });
  });
}
