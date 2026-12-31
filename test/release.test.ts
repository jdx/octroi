import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { isDue, nextVersion } from "../scripts/release.ts";

const commit = (subject: string, body = "") => ({ subject, body });

test("the version follows from the commits", () => {
  const fix = commit("fix: a");
  const feat = commit("feat(cli): b");
  assert.equal(nextVersion(undefined, [feat]), "0.1.0");
  assert.equal(nextVersion("0.1.0", [fix, feat]), "0.1.1");
  assert.equal(nextVersion("0.1.4", [feat, commit("fix(cli)!: c")]), "0.2.0");
  assert.equal(nextVersion("0.1.4", [commit("fix: c", "Text\n\nBREAKING CHANGE: d")]), "0.2.0");
  assert.equal(nextVersion("1.2.3", [commit("docs: a")]), "1.2.4");
  assert.equal(nextVersion("1.2.3", [fix, feat]), "1.3.0");
  assert.equal(nextVersion("1.2.3", [commit("feat!: a")]), "2.0.0");
});

test("a release is due after a week with a change that matters, but never the first one", () => {
  const now = Date.now();
  const daysAgo = (days: number) => now - days * 86_400_000;
  assert.equal(isDue(undefined, [commit("feat: a")], now), false);
  assert.equal(isDue(daysAgo(6), [commit("feat: a")], now), false);
  assert.equal(isDue(daysAgo(7), [commit("docs: a"), commit("chore(deps): b")], now), false);
  assert.equal(isDue(daysAgo(7), [commit("docs: a"), commit("fix: b")], now), true);
});

test("prepare sets the version in a real repository, and does nothing without changes", () => {
  const folder = mkdtempSync(join(tmpdir(), "octroi-"));
  const file = (name: string) => join(folder, name);
  const notes = file("notes.txt");
  const git = (...args: string[]) =>
    execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", ...args], { cwd: folder });
  const prepare = () => {
    writeFileSync(file("version.txt"), "");
    const env = { ...process.env, COMMUNIQUE_VERSION_FILE: file("version.txt"), COMMUNIQUE_NOTES_FILE: notes };
    execFileSync(process.execPath, [resolve("scripts/release.ts"), "prepare"], { cwd: folder, env });
    return readFileSync(file("version.txt"), "utf8");
  };
  git("init", "-q", "-b", "main");
  writeFileSync(file("package.json"), JSON.stringify({ name: "x", version: "0.0.0" }));
  git("add", "package.json");
  git("commit", "-qm", "feat: start");
  assert.equal(prepare(), "0.1.0\n");
  assert.equal(readFileSync(notes, "utf8"), "- feat: start\n");
  assert.equal(readFileSync(file("package.json"), "utf8"), '{\n  "name": "x",\n  "version": "0.1.0"\n}\n');

  git("commit", "-qam", "chore: release v0.1.0");
  git("tag", "v0.1.0");
  assert.equal(prepare(), "");
  git("commit", "-q", "--allow-empty", "-m", "chore: merge v0.1.0 into main");
  assert.equal(prepare(), "");
  git("commit", "-q", "--allow-empty", "-m", "fix: a");
  assert.equal(prepare(), "0.1.1\n");
});

test("in the release workflow, only the job that asks octroi fits the rule in the README", () => {
  const jobs = readFileSync(".github/workflows/release.yml", "utf8").split(/^  (?=[a-z-]+:$)/m).slice(1);
  const environment = /"release-finish": \{[^}]*\}[^}]*"environment": "([^"]+)"/.exec(readFileSync("README.md", "utf8"))?.[1];
  assert.ok(environment);
  const withOidc = jobs.filter((job) => job.includes("id-token: write"));
  assert.equal(withOidc.length, 2);
  for (const job of withOidc) {
    // Also finds a quoted name, and one under `name:`.
    const used = /^    environment:(?:(?:\n {6}.*)*\n {6}name:)?\s*["']?([^"'\s]+)/m.exec(job)?.[1];
    assert.equal(used === environment, job.includes("rule: release-finish"), job.split("\n")[0]);
  }
});
