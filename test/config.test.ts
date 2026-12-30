import assert from "node:assert/strict";
import { test } from "node:test";
import { parseConfig } from "../src/config.ts";
import { sampleConfig } from "./fake-github.ts";

test("accepts a complete config, and one without rules", () => {
  const full = sampleConfig();
  Object.assign(full.rules.upgrade!, {
    ref: "refs/heads/release/*",
    environment: "release",
    job_workflow_ref: "octo/shared/.github/workflows/upgrade.yml@refs/heads/main",
  });
  assert.equal(parseConfig(full), full);
  parseConfig({ ...sampleConfig(), rules: {} });
});

const bad: [string, (config: any) => void, RegExp][] = [
  ["a misspelled condition", (c) => (c.rules.upgrade.enviroment = "x"), /rules\.upgrade\.enviroment: unknown field/],
  ["an unknown top field", (c) => (c.key = "x"), /key: unknown field/],
  ["no events", (c) => delete c.rules.upgrade.events, /events: needs at least one/],
  ["empty events", (c) => (c.rules.upgrade.events = []), /events: needs at least one/],
  ["no permissions", (c) => (c.rules.upgrade.permissions = {}), /permissions: needs at least one/],
  ["an admin permission", (c) => (c.rules.upgrade.permissions.contents = "admin"), /must be "read" or "write"/],
  ["no repository", (c) => (c.rules.upgrade.repositories = {}), /needs at least one repository/],
  ["a repository without an ID", (c) => (c.rules.upgrade.repositories = { "octo/hello": "22" }), /must be a GitHub ID/],
  ["an owner that isn't listed", (c) => (c.rules.upgrade.repositories = { "other/hello": 5 }), /add other to owners/],
  ["every branch", (c) => (c.rules.upgrade.ref = "refs/heads/*"), /upgrade\.ref/],
  ["a star in the middle", (c) => (c.rules.upgrade.ref = "refs/heads/a*b"), /upgrade\.ref/],
  ["a branch without refs/heads", (c) => (c.rules.upgrade.ref = "main"), /upgrade\.ref/],
  ["a workflow elsewhere", (c) => (c.rules.upgrade.workflow = "upgrade.yml"), /upgrade\.workflow/],
  ["an empty environment", (c) => (c.rules.upgrade.environment = ""), /environment: must not be empty/],
  ["no owners", (c) => delete c.owners, /owners: must be an object/],
  ["a domain with https", (c) => (c.domain = "https://octroi.example.com"), /domain/],
];
for (const [name, change, message] of bad) {
  test(`refuses ${name}`, () => {
    const config = sampleConfig();
    change(config);
    assert.throws(() => parseConfig(config), message);
  });
}
