import type { SubagentProfile, SubagentScope } from "./subagents";

const SUBAGENT_SCOPE_PRIORITY: Record<SubagentScope, number> = {
  builtin: 0,
  global: 1,
  workspace: 2,
  project: 3,
};

const BUILTIN_PROFILE_ORDER = ["explore", "general-purpose", "review"] as const;

function builtInProfileRank(name: string): number {
  const index = BUILTIN_PROFILE_ORDER.indexOf(name.toLowerCase() as (typeof BUILTIN_PROFILE_ORDER)[number]);
  return index === -1 ? BUILTIN_PROFILE_ORDER.length : index;
}

/** Built-ins in workflow order first, then custom profiles alphabetically by label. */
export function compareSubagentProfiles(
  a: { name: string; label: string },
  b: { name: string; label: string },
): number {
  const rankDiff = builtInProfileRank(a.name) - builtInProfileRank(b.name);
  return rankDiff !== 0 ? rankDiff : a.label.localeCompare(b.label);
}

/**
 * Every definition of one agent name, highest precedence first. The first entry is the
 * effective one and wins whole: lower entries never fill in, even when it is disabled.
 */
export function subagentProfileSources<T extends Pick<SubagentProfile, "name" | "scope">>(
  profiles: readonly T[],
  name: string,
): T[] {
  const key = name.toLowerCase();
  return profiles
    .filter((profile) => profile.name.toLowerCase() === key)
    .sort((a, b) => SUBAGENT_SCOPE_PRIORITY[b.scope] - SUBAGENT_SCOPE_PRIORITY[a.scope]);
}
