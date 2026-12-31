import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { get } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mock, test } from "node:test";
import { createApp } from "../cli/app.ts";
import { requireLogin, wranglerConfig } from "../cli/wrangler.ts";
import { parseConfig } from "../src/config.ts";
import { FakeGitHub, sampleConfig } from "./fake-github.ts";
import { run } from "./run.ts";

const unescape = (text: string) => text.replace(/&#(\d+);/g, (_, code) => String.fromCharCode(Number(code)));

test("creates the app through the browser and gets the key back", async () => {
  const github = await new FakeGitHub().start();
  const log = mock.method(console, "log", () => {});
  const created = { client_id: "Iv1.new", html_url: "https://github.com/apps/x", pem: "made-up" };
  github.override.set("POST /app-manifests/right/conversions", { status: 201, body: { ...created, owner: { id: 11 } } });
  try {
    for (const organization of [false, true]) {
      const browser = Promise.withResolvers<void>();
      const app = createApp(
        { name: `it's "octo"`, owner: "octo", owner_id: 11, organization, permissions: { contents: "write" } },
        {
          web: "https://github.example",
          api: github.url,
          open: async (address) => {
            try {
              const page = await (await fetch(address)).text();
              const action = new URL(unescape(/action="([^"]+)"/.exec(page)![1]!));
              const manifest = JSON.parse(unescape(/value="([^"]+)"/.exec(page)![1]!));
              assert.equal(action.pathname, organization ? "/organizations/octo/settings/apps/new" : "/settings/apps/new");
              assert.equal(manifest.name, `it's "octo"`);
              assert.equal(manifest.public, false);
              assert.deepEqual(manifest.default_permissions, { contents: "write" });

              const state = action.searchParams.get("state");
              assert.equal((await fetch(`${manifest.redirect_url}?code=wrong&state=guessed`)).status, 400);
              assert.equal((await fetch(`${manifest.redirect_url}?state=${state}`)).status, 400);
              assert.equal((await fetch(`${manifest.redirect_url}?code=right&state=${state}`)).status, 200);
              browser.resolve();
            } catch (error) {
              browser.reject(error);
            }
          },
        },
      );
      const [result] = await Promise.all([app, browser.promise]);
      assert.deepEqual(result, created);
    }
    assert.ok(log.mock.calls.every((c) => !String(c.arguments[0]).includes("made-up")));
  } finally {
    log.mock.restore();
    github.stop();
  }
});

test("setup takes no app of somebody else, and answers only under its own address", async () => {
  const github = await new FakeGitHub().start();
  const log = mock.method(console, "log", () => {});
  const foreign = { client_id: "Iv1.other", html_url: "https://github.com/apps/other", pem: "made-up", owner: { id: 99 } };
  github.override.set("POST /app-manifests/foreign/conversions", { status: 201, body: foreign });
  // fetch can't set the host, which is what a website that points its name here would send.
  const statusAs = (host: string, address: string) =>
    new Promise((done, failed) => get(address, { headers: { host } }, (r) => done(r.resume().statusCode)).on("error", failed));
  let status: unknown;
  try {
    const app = createApp(
      { name: "x", owner: "octo", owner_id: 11, organization: false, permissions: { contents: "write" } },
      {
        web: "https://github.example",
        api: github.url,
        open: async (address) => {
          status = await statusAs("evil.example:80", address);
          const state = /state=([\w-]+)/.exec(await (await fetch(address)).text())![1];
          await fetch(`${address}created?code=foreign&state=${state}`);
        },
      },
    );
    await assert.rejects(app, /doesn't belong to octo/);
    assert.equal(status, 403);
  } finally {
    log.mock.restore();
    github.stop();
  }
});

test("validate names the problem and the exit code tells", async () => {
  const folder = mkdtempSync(join(tmpdir(), "octroi-"));
  const validate = () => run("cli/main.ts", ["validate", folder], process.env);
  assert.match((await validate()).output, /can't be read/);
  writeFileSync(join(folder, "octroi.json"), JSON.stringify(sampleConfig()));
  assert.deepEqual(await validate(), { code: 0, output: "octroi.json is fine: 1 rule.\n" });
  writeFileSync(join(folder, "octroi.json"), JSON.stringify({ ...sampleConfig(), rules: { upgrade: {} } }));
  const bad = await validate();
  assert.equal(bad.code, 1);
  assert.match(bad.output, /rules\.upgrade\.events/);
});

test("key refuses something that isn't a key before it calls Cloudflare", async () => {
  const folder = mkdtempSync(join(tmpdir(), "octroi-"));
  writeFileSync(join(folder, "octroi.json"), JSON.stringify(sampleConfig()));
  const { code, output } = await run("cli/main.ts", ["key", folder], process.env, "hello");
  assert.equal(code, 1);
  assert.match(output, /not a PEM private key/);
});

test("setup needs a Cloudflare login", () => {
  const saved = { ...process.env };
  const home = mkdtempSync(join(tmpdir(), "octroi-"));
  for (const name of Object.keys(process.env)) if (/^(CLOUDFLARE|CF)_/.test(name)) delete process.env[name];
  Object.assign(process.env, { HOME: home, XDG_CONFIG_HOME: home, WRANGLER_HOME: home });
  try {
    assert.throws(requireLogin, /wrangler login/);
  } finally {
    process.env = saved;
  }
});

test("setup leaves an existing folder alone", async () => {
  const folder = mkdtempSync(join(tmpdir(), "octroi-"));
  writeFileSync(join(folder, "octroi.json"), "{}");
  assert.match((await run("cli/main.ts", ["setup", folder, "--owner", "octo"], process.env)).output, /exists already/);
});

test("a domain turns the workers.dev address off, and preview addresses are always off", () => {
  const own = wranglerConfig(parseConfig({ ...sampleConfig(), domain: "octroi.example.com" }));
  assert.equal(own.workers_dev, false);
  assert.deepEqual(own.routes, [{ pattern: "octroi.example.com", custom_domain: true }]);
  assert.equal(own.preview_urls, false);
  assert.equal(wranglerConfig(parseConfig(sampleConfig())).workers_dev, true);
});
