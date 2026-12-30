import { type Config, DEFAULT_REF, type Rule } from "./config.ts";
import type { Claims } from "./oidc.ts";

/** The first condition that a run doesn't meet, or undefined when it meets all of them. */
export function mismatch(rule: Rule, owners: Config["owners"], claims: Claims): string | undefined {
  const entry = Object.entries(rule.repositories).find(([, id]) => String(id) === claims.repository_id);
  if (!entry) return "repository";

  // The ID stays when a repository moves to another account, so the owner is checked as well.
  const owner = entry[0].split("/")[0]!;
  if (String(owners[owner]) !== claims.repository_owner_id) return "owner";

  // GitHub ends `workflow_ref` with the ref that the workflow file was taken from.
  if (claims.workflow_ref !== `${claims.repository}/${rule.workflow}@${claims.ref}`) return "workflow";
  if (!refMatches(rule.ref ?? DEFAULT_REF, claims.ref)) return "ref";
  if (!rule.events.includes(claims.event_name)) return "event";
  if (rule.environment !== undefined && rule.environment !== claims.environment) return "environment";
  if (rule.job_workflow_ref !== undefined && rule.job_workflow_ref !== claims.job_workflow_ref) return "job_workflow_ref";
  return undefined;
}

function refMatches(pattern: string, ref: string): boolean {
  return pattern.endsWith("*") ? ref.startsWith(pattern.slice(0, -1)) : ref === pattern;
}
