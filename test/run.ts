import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

export const ROOT = resolve(import.meta.dirname, "..");

export function run(file: string, args: string[], env: NodeJS.ProcessEnv, stdin = ""): Promise<{ code: number | null; output: string }> {
  return new Promise((done) => {
    const child = spawn(process.execPath, [join(ROOT, file), ...args], { env, cwd: ROOT });
    let output = "";
    child.stdout.on("data", (data) => (output += data));
    child.stderr.on("data", (data) => (output += data));
    child.on("close", (code) => done({ code, output }));
    child.stdin.end(stdin);
  });
}

/** Runs the action the way the runner does, and reads back what it saved. */
export async function runAction(github: string, url: string, env: NodeJS.ProcessEnv = {}) {
  const folder = mkdtempSync(join(tmpdir(), "octroi-"));
  const files = { GITHUB_OUTPUT: join(folder, "output"), GITHUB_STATE: join(folder, "state") };
  for (const file of Object.values(files)) writeFileSync(file, "");
  const result = await run("action/main.ts", [], {
    PATH: process.env.PATH,
    INPUT_URL: url,
    INPUT_RULE: "upgrade",
    GITHUB_REPOSITORY: "octo/hello",
    ACTIONS_ID_TOKEN_REQUEST_URL: `${github}/oidc?api-version=1`,
    ACTIONS_ID_TOKEN_REQUEST_TOKEN: "made-up",
    ...files,
    ...env,
  });
  const read = (file: string) =>
    Object.fromEntries([...readFileSync(file, "utf8").matchAll(/^(.+)<<(.+)\n([\s\S]*?)\n\2$/gm)].map((m) => [m[1], m[3]]));
  return { ...result, outputs: read(files.GITHUB_OUTPUT), state: read(files.GITHUB_STATE) };
}
