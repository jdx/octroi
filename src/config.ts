/** What `octroi.json` holds. It has no secrets. */
export type Config = {
  /** The Worker's name on Cloudflare. */
  worker: string;
  /** Client ID of the GitHub App. */
  client_id: string;
  /** Address on a domain of yours, such as `octroi.example.com`. Without it the Worker gets a workers.dev address. */
  domain?: string;
  /** Which Cloudflare account to deploy to, when your login has several. */
  account_id?: string;
  /** Accounts whose repositories may appear in rules, with their GitHub IDs. */
  owners: Record<string, number>;
  rules: Record<string, Rule>;
};

export type Rule = {
  /** Full names with their GitHub IDs. The ID decides. */
  repositories: Record<string, number>;
  /** The workflow file that starts the run, such as `.github/workflows/upgrade.yml`. */
  workflow: string;
  /** `refs/heads/main` unless set. May end in `*`. */
  ref?: string;
  events: string[];
  /** The job's deployment environment. */
  environment?: string;
  /** The reusable workflow that the job is defined in, as in GitHub's `job_workflow_ref` claim. */
  job_workflow_ref?: string;
  permissions: Record<string, "read" | "write">;
};

export const DEFAULT_REF = "refs/heads/main";

const NAME = /^[a-z0-9][a-z0-9-]{0,62}$/;
const LOGIN = /^[A-Za-z0-9][A-Za-z0-9-]*$/;
const REPOSITORY = /^([A-Za-z0-9][A-Za-z0-9-]*)\/[A-Za-z0-9._-]+$/;
const WORKFLOW = /^\.github\/workflows\/[^/@]+\.ya?ml$/;
// At least one character has to come before the `*`, so that a rule can't trust every branch by accident.
const REF = /^refs\/(heads|tags)\/[^*\s]+\*?$/;

/**
 * Reads a config strictly. An unknown field is an error, because a misspelled
 * condition would otherwise be a condition that is never checked.
 */
export function parseConfig(value: unknown): Config {
  const problems: string[] = [];
  const fail = (where: string, what: string) => void problems.push(`${where}: ${what}`);

  const object = (v: unknown, where: string): Record<string, unknown> => {
    if (typeof v === "object" && v !== null && !Array.isArray(v)) return v as Record<string, unknown>;
    fail(where, "must be an object");
    return {};
  };
  const onlyFields = (v: Record<string, unknown>, allowed: string[], where: string) => {
    for (const key of Object.keys(v)) if (!allowed.includes(key)) fail(`${where}${key}`, "unknown field");
  };
  const text = (v: unknown, where: string, pattern: RegExp, hint: string) => {
    if (typeof v !== "string" || !pattern.test(v)) fail(where, hint);
  };
  const id = (v: unknown, where: string) => {
    if (!Number.isSafeInteger(v) || (v as number) <= 0) fail(where, "must be a GitHub ID, a number");
  };

  const config = object(value, "octroi.json");
  onlyFields(config, ["$schema", "worker", "client_id", "domain", "account_id", "owners", "rules"], "");
  text(config.worker, "worker", NAME, "must be a name in lowercase letters, digits and dashes");
  text(config.client_id, "client_id", /^[A-Za-z0-9._-]+$/, "must be the client ID of your GitHub App");
  if (config.domain !== undefined) text(config.domain, "domain", /^[a-z0-9.-]+\.[a-z]+$/, "must be a host name without https://");
  if (config.account_id !== undefined) text(config.account_id, "account_id", /^[0-9a-f]{32}$/, "must be a Cloudflare account ID");

  const owners = object(config.owners, "owners");
  for (const [login, ownerId] of Object.entries(owners)) {
    text(login, `owners.${login}`, LOGIN, "is not a GitHub account name");
    id(ownerId, `owners.${login}`);
  }

  for (const [name, raw] of Object.entries(object(config.rules, "rules"))) {
    const where = `rules.${name}`;
    text(name, where, NAME, "names use lowercase letters, digits and dashes");
    const rule = object(raw, where);
    onlyFields(
      rule,
      ["repositories", "workflow", "ref", "events", "environment", "job_workflow_ref", "permissions"],
      `${where}.`,
    );

    const repositories = Object.entries(object(rule.repositories, `${where}.repositories`));
    if (repositories.length === 0) fail(`${where}.repositories`, "needs at least one repository");
    for (const [repository, repositoryId] of repositories) {
      const at = `${where}.repositories.${repository}`;
      const owner = REPOSITORY.exec(repository)?.[1];
      if (owner === undefined) fail(at, "must look like owner/name");
      else if (!Object.hasOwn(owners, owner)) fail(at, `add ${owner} to owners`);
      id(repositoryId, at);
    }

    text(rule.workflow, `${where}.workflow`, WORKFLOW, "must be a file such as .github/workflows/upgrade.yml");
    if (rule.ref !== undefined) {
      text(rule.ref, `${where}.ref`, REF, "must start with refs/heads/ or refs/tags/ and a name, and may end in *");
    }
    if (rule.environment !== undefined) text(rule.environment, `${where}.environment`, /\S/, "must not be empty");
    if (rule.job_workflow_ref !== undefined) {
      text(
        rule.job_workflow_ref,
        `${where}.job_workflow_ref`,
        /^[^/\s]+\/[^/\s]+\/\.github\/workflows\/[^/@]+\.ya?ml@\S+$/,
        "must look like owner/name/.github/workflows/file.yml@ref",
      );
    }

    const events = rule.events;
    if (!Array.isArray(events) || events.length === 0) fail(`${where}.events`, "needs at least one event");
    else for (const event of events) text(event, `${where}.events`, /^[a-z_]+$/, "must be names such as schedule");

    const permissions = Object.entries(object(rule.permissions, `${where}.permissions`));
    // Without this list GitHub would give the token everything that the app has.
    if (permissions.length === 0) fail(`${where}.permissions`, "needs at least one permission");
    for (const [permission, level] of permissions) {
      const at = `${where}.permissions.${permission}`;
      text(permission, at, /^[a-z_]+$/, "use GitHub's API names, such as pull_requests");
      if (level !== "read" && level !== "write") fail(at, 'must be "read" or "write"');
    }
  }

  if (problems.length > 0) throw new Error(`octroi.json has problems:\n${problems.map((p) => `  ${p}`).join("\n")}`);
  return config as Config;
}
