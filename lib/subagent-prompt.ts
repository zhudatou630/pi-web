import { loadProjectContextFiles } from "@earendil-works/pi-coding-agent";
import { isExistingPathWithinRoots } from "./path-security";
import { samePath } from "./paths";

export interface SubagentPromptPlan {
  chatOnly: boolean;
  appendSystemPrompt: string[];
  delegatedTask: string;
  exactSystemPrompt?: string;
}

export function buildSubagentPromptPlan(options: {
  profileSystemPrompt: string;
  tools: readonly string[];
  loadSkills?: boolean;
  loadExtensions?: boolean;
  promptMode?: "replace" | "append";
  task: string;
  inheritedParentContext?: string;
}): SubagentPromptPlan {
  const chatOnly = options.tools.length === 0 && !options.loadSkills && !options.loadExtensions;
  const exactPrompt = chatOnly || options.promptMode === "replace";
  const appendSystemPrompt = options.profileSystemPrompt.trim() ? [options.profileSystemPrompt] : [];
  // An exact prompt stays the profile body alone (Chat only, `prompt_mode: replace`):
  // inherited parent context travels with the task there instead.
  if (options.inheritedParentContext && !exactPrompt) {
    appendSystemPrompt.push(options.inheritedParentContext);
  }
  return {
    chatOnly,
    appendSystemPrompt,
    delegatedTask: options.inheritedParentContext && exactPrompt
      ? `${options.task}\n\n${options.inheritedParentContext}`
      : options.task,
    ...(exactPrompt ? { exactSystemPrompt: appendSystemPrompt.join("\n\n") } : {}),
  };
}

/**
 * Discover context files for an isolated worktree checkout while excluding anything
 * above the worktree root (e.g. a shared `/tmp/AGENTS.md` on multi-user hosts).
 * Global agentDir context files remain included.
 */
function loadIsolatedCheckoutContextFiles(childCwd: string, worktreeRoot: string, agentDir: string) {
  const allowedRoots = new Set([agentDir, worktreeRoot]);
  return loadProjectContextFiles({ cwd: childCwd, agentDir })
    .filter((file) => isExistingPathWithinRoots(file.path, allowedRoots));
}

export function subagentPromptLoaderOptions(
  prompt: Pick<SubagentPromptPlan, "appendSystemPrompt" | "exactSystemPrompt"> & { discoverContextFiles?: boolean },
  childCwd: string,
  configCwd: string,
  agentDir: string,
  worktreeRoot?: string,
) {
  const exact = prompt.exactSystemPrompt !== undefined;
  const discover = !exact && prompt.discoverContextFiles !== false;
  const useChildContext = discover && !samePath(childCwd, configCwd);
  return {
    // Keep pi's normal base in append mode, but never discover SYSTEM.md or APPEND_SYSTEM.md.
    systemPrompt: " ",
    systemPromptOverride: () => undefined,
    appendSystemPrompt: exact ? [] : prompt.appendSystemPrompt,
    noContextFiles: !discover || useChildContext,
    // Only context discovery follows the isolated checkout, not settings, extensions or trust.
    ...(useChildContext ? {
      agentsFilesOverride: () => ({
        agentsFiles: loadIsolatedCheckoutContextFiles(childCwd, worktreeRoot ?? childCwd, agentDir),
      }),
    } : {}),
  };
}
