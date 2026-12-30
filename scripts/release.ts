// Chooses the version of a release from the commits since the last one.
//
//   node scripts/release.ts due       prints whether the daily run should start a release
//   node scripts/release.ts prepare   sets the version, for `communique release start`
import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";

export type Commit = { subject: string; body: string };

const type = (commit: Commit) => /^([a-z]+)(\([^)]*\))?(!)?: /.exec(commit.subject);
const breaking = (commit: Commit) => type(commit)?.[3] === "!" || /^BREAKING[ -]CHANGE: /m.test(commit.body);
const matters = (commit: Commit) =>
  breaking(commit) || ["feat", "fix", "perf", "security"].includes(type(commit)?.[1] ?? "");

/** Before 1.0, the second number stands for breaking changes and the third for everything else. */
export function nextVersion(last: string | undefined, commits: Commit[]): string {
  if (!last) return "0.1.0";
  const [major, minor, patch] = last.split(".").map(Number) as [number, number, number];
  const level = commits.some(breaking) ? 0 : commits.some((c) => type(c)?.[1] === "feat") ? 1 : 2;
  if (major === 0) return level === 0 ? `0.${minor + 1}.0` : `0.${minor}.${patch + 1}`;
  return [`${major + 1}.0.0`, `${major}.${minor + 1}.0`, `${major}.${minor}.${patch + 1}`][level]!;
}

/** The first release is started by hand. Later ones wait 6.5 days, so that a weekly one doesn't slip to day eight. */
export function isDue(lastReleasedAt: number | undefined, commits: Commit[], now = Date.now()): boolean {
  return lastReleasedAt !== undefined && now - lastReleasedAt >= 156 * 3_600_000 && commits.some(matters);
}

const git = (...args: string[]) => execFileSync("git", args, { encoding: "utf8" }).trim();

function history() {
  const tag = git("tag", "--merged", "HEAD", "--sort=-v:refname", "--list", "v*")
    .split("\n")
    .find((name) => /^v\d+\.\d+\.\d+$/.test(name));
  const commits = git("log", "--format=%s%x1f%b%x1e", tag ? `${tag}..HEAD` : "HEAD")
    .split("\x1e")
    .map((entry) => entry.trim().split("\x1f"))
    .map(([subject = "", body = ""]) => ({ subject, body }))
    // What a release and its merge into main made isn't a change.
    .filter(({ subject }) => subject && !/^chore: (release|merge) v?\d/.test(subject));
  return { tag, commits };
}

function prepare() {
  const { tag, commits } = history();
  // Without changes, communique makes no release.
  if (commits.length === 0) return;
  const versionFile = process.env.COMMUNIQUE_VERSION_FILE;
  if (!versionFile) throw new Error("COMMUNIQUE_VERSION_FILE is not set. `communique release start` runs this");
  const version = nextVersion(tag?.slice(1), commits);
  const manifest = JSON.parse(readFileSync("package.json", "utf8"));
  writeFileSync("package.json", `${JSON.stringify({ ...manifest, version }, null, 2)}\n`);
  writeFileSync(versionFile, `${version}\n`);
  const notesFile = process.env.COMMUNIQUE_NOTES_FILE;
  if (notesFile) writeFileSync(notesFile, commits.map((c) => `- ${c.subject}\n`).join(""));
}

if (import.meta.main) {
  const command = process.argv[2];
  if (command === "prepare") prepare();
  else if (command === "due") {
    const { tag, commits } = history();
    console.log(isDue(tag ? Number(git("log", "-1", "--format=%ct", tag)) * 1000 : undefined, commits));
  } else throw new Error("Say due or prepare");
}
