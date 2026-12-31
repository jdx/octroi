import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";

export type NewApp = {
  name: string;
  owner: string;
  /** GitHub's ID of the owner. The app that comes back must belong to it. */
  owner_id: number;
  organization: boolean;
  permissions: Record<string, "read" | "write">;
};
export type CreatedApp = { client_id: string; html_url: string; pem: string };
export type Places = { web: string; api: string; open: (url: string) => void };

const GITHUB: Places = { web: "https://github.com", api: "https://api.github.com", open: openBrowser };
const ONE_HOUR = 60 * 60 * 1000;

/**
 * Creates the GitHub App with GitHub's manifest flow: a page on this computer
 * sends the settings to GitHub, you confirm there, and GitHub hands the key
 * back to this program. The key is only ever in memory.
 */
export async function createApp(app: NewApp, places: Places = GITHUB): Promise<CreatedApp> {
  const state = randomUUID();
  const code = Promise.withResolvers<string>();

  const server = createServer((request, response) => {
    const url = new URL(request.url ?? "/", "http://127.0.0.1");
    const send = (status: number, html: string) =>
      response.writeHead(status, { "content-type": "text/html; charset=utf-8", "referrer-policy": "no-referrer" }).end(html);

    // A website can point its own name at this computer, and would then be able to read the state.
    const { port } = server.address() as AddressInfo;
    if (request.headers.host !== `127.0.0.1:${port}`) return send(403, "Wrong address");

    if (url.pathname === "/") return send(200, startPage(app, places.web, state, port));
    if (url.pathname !== "/created") return send(404, "Not found");
    const received = url.searchParams.get("code");
    // Any website could call this address, but only GitHub's answer knows the state.
    if (url.searchParams.get("state") !== state || !received) return send(400, "This doesn't belong to the running setup.");
    send(200, "<p>The app exists. Go back to the terminal.</p>");
    code.resolve(received);
  });
  await new Promise<void>((done, failed) => server.once("error", failed).listen(0, "127.0.0.1", done));

  const timer = setTimeout(() => code.reject(new Error("GitHub gives an hour for this, and it is over. Start again.")), ONE_HOUR);
  try {
    const address = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;
    console.log(`Confirm the new app in your browser. If none opens, go to ${address}`);
    places.open(address);
    return await convert(places.api, await code.promise, app);
  } finally {
    clearTimeout(timer);
    server.close();
    server.closeAllConnections();
  }
}

async function convert(api: string, code: string, app: NewApp): Promise<CreatedApp> {
  const response = await fetch(`${api}/app-manifests/${encodeURIComponent(code)}/conversions`, {
    method: "POST",
    headers: { accept: "application/vnd.github+json", "user-agent": "octroi" },
  });
  if (!response.ok) throw new Error(`GitHub didn't hand over the new app: status ${response.status}.`);
  const { client_id, html_url, pem, owner } = (await response.json()) as Partial<CreatedApp> & { owner?: { id?: unknown } };
  if (!client_id || !html_url || !pem) throw new Error("GitHub's answer about the new app is incomplete.");
  // Other programs on this computer can read the state and send the code of an app of their own.
  // Whoever owns that app would have its key, and with it your repositories once you install it.
  if (owner?.id !== app.owner_id) {
    throw new Error(`The app that came back, ${html_url}, doesn't belong to ${app.owner}. Don't install it. Start again.`);
  }
  return { client_id, html_url, pem };
}

function startPage(app: NewApp, web: string, state: string, port: number): string {
  const manifest = {
    name: app.name,
    url: "https://github.com/jdx/octroi",
    redirect_url: `http://127.0.0.1:${port}/created`,
    public: false,
    default_permissions: app.permissions,
  };
  const path = app.organization ? `/organizations/${app.owner}/settings/apps/new` : "/settings/apps/new";
  return `<!doctype html><title>octroi</title>
<form method="post" action="${escape(`${web}${path}?state=${state}`)}">
<input type="hidden" name="manifest" value="${escape(JSON.stringify(manifest))}">
<button>Continue to GitHub</button></form>
<script>document.forms[0].submit()</script>`;
}

function escape(text: string): string {
  return text.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
}

function openBrowser(url: string): void {
  const [command, ...args] =
    process.platform === "darwin" ? ["open"] : process.platform === "win32" ? ["rundll32", "url.dll,FileProtocolHandler"] : ["xdg-open"];
  const child = spawn(command!, [...args, url], { stdio: "ignore", detached: true });
  // No browser here. The address is printed as well.
  child.on("error", () => {});
  child.unref();
}
