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
 * Every definition of one agent name, highest precedence first. The editor needs all
 * sources, including project files that are not loaded in restricted mode.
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

/** A disabled definition still wins whole; only unloaded scopes are skipped. */
export function activeSubagentProfile(sources: readonly SubagentProfile[], projectResourcesLoaded: boolean) {
  return projectResourcesLoaded ? sources[0] : sources.find(({ scope }) => scope === "global" || scope === "builtin");
}

export function subagentProfileRows(profiles: readonly SubagentProfile[], projectResourcesLoaded: boolean) {
  return [...new Set(profiles.map((profile) => profile.name.toLowerCase()))]
    .map((name) => {
      const sources = subagentProfileSources(profiles, name);
      const active = activeSubagentProfile(sources, projectResourcesLoaded);
      // Keep local-only profiles visible, and borrow a stub's label from the definition it hides.
      const profile = active ?? sources[0];
      const shown = profile.disableStub ? sources[sources.indexOf(profile) + 1] ?? profile : profile;
      return { name, sources, active, label: shown.displayName, description: shown.description };
    })
    .sort(compareSubagentProfiles);
}
