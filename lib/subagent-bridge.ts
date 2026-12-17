// Lets a same-process extension (pi-agy-acp) start a session's sub-agents on behalf of an agent
// that cannot call `Agent` itself. Not a model tool: nothing here is visible to any model.
import type { SessionEntry } from "./types";
import type { AgentSessionLike } from "./pi-types";
import { sideChatParentId } from "./side-chat";
import {
  abortSubagent,
  assertResumeOptions,
  getSubagentResult,
  newSubagentProfile,
  steerSubagent,
  subagentBackgroundStartedText,
  subagentFinalText,
  subagentModelChoices,
  subagentToolDetails,
  type SubagentExecution,
  type SubagentExtensionRuntime,
  type SubagentToolDetails,
} from "./subagent-extension";
import type { SubagentController } from "./subagent-runtime";
import { subagentHasFileReadingTools } from "./subagent-input";
import { readSubagentMetadata, subagentNotFoundMessage, type SubagentProfile, type SubagentRunInfo } from "./subagents";

export const SUBAGENT_BRIDGE_KEY = Symbol.for("pi-web.subagent-bridge.v1");
export const SUBAGENT_BRIDGE_V2_KEY = Symbol.for("pi-web.subagent-bridge.v2");

interface BridgeHostSession {
  readonly inner: AgentSessionLike & { getActiveToolNames(): string[] };
  readonly cwd: string;
  isAlive(): boolean;
}

export interface SubagentBridgeProfile {
  name: string;
  description: string;
  model?: string;
  thinking?: string;
  inheritContext: boolean;
  canReadFiles?: boolean;
}

export interface SubagentBridgeStart {
  parentSessionId: string;
  /** The parent transcript's tool call that shows this run (its card links to the child). */
  parentToolCallId: string;
  profile: string;
  task: string;
  description: string;
  model?: string;
  thinking?: string;
}

export interface SubagentBridgeResume {
  parentSessionId: string;
  parentToolCallId: string;
  sessionId: string;
  task: string;
}

export interface SubagentBridgeRun {
  run: SubagentRunInfo;
  details: SubagentToolDetails;
}

export interface SubagentBridgeV1 {
  version: 1;
  /** What the session may delegate to; null when it may not delegate (same rule as its `Agent` tool). */
  available(parentSessionId: string): { profiles: SubagentBridgeProfile[]; models: string[] } | null;
  /** Starts a foreground run that the parent's Stop does not cancel; wait for it with `wait`. */
  start(request: SubagentBridgeStart): Promise<SubagentBridgeRun>;
  resume(request: SubagentBridgeResume): Promise<SubagentBridgeRun>;
  /** Resolves when the run settles (at once if it already has); text is the report `Agent` would return. */
  wait(sessionId: string): Promise<SubagentBridgeRun & { text: string }>;
}

/** `Agent`'s rules: an omitted profile means general-purpose while it is enabled. */
export interface SubagentBridgeV2Start extends Omit<SubagentBridgeStart, "profile"> {
  profile?: string;
  inputFiles?: string[];
  /** As `Agent`: only "worktree" isolates; other values keep the profile default. */
  isolation?: string;
}

/** Like `Agent`, resume ignores model and thinking; a non-empty description retitles the child. */
export interface SubagentBridgeV2Resume extends SubagentBridgeResume {
  description?: string;
  model?: string;
  thinking?: string;
  inputFiles?: string[];
  isolation?: string;
}

export interface SubagentBridgeV2 {
  version: 2;
  available(parentSessionId: string): { profiles: SubagentBridgeProfile[]; models: string[] } | null;
  /** Background run (parent Stop does not cancel it); its result joins the parent's wave and is delivered as a pi-web:subagent-notification. */
  start(request: SubagentBridgeV2Start): Promise<SubagentBridgeRun & { text: string }>;
  resume(request: SubagentBridgeV2Resume): Promise<SubagentBridgeRun & { text: string }>;
  /** get_subagent_result for this parent (ownership checked); text is what that tool returns. */
  /** signal: the caller's turn; aborting it ends the wait without consuming, as Stop does for the native tool. */
  result(request: { parentSessionId: string; sessionId: string; waitMs?: number; signal?: AbortSignal }): Promise<{ text: string; details?: SubagentToolDetails }>;
  /** steer_subagent for this parent; text is what that tool returns. */
  steer(request: { parentSessionId: string; sessionId: string; message: string }): Promise<{ text: string }>;
  /** abort_subagent for this parent; text is what that tool returns. */
  abort(request: { parentSessionId: string; sessionId: string }): Promise<{ text: string; details: SubagentToolDetails }>;
}

function bridgeOperations(
  runtime: SubagentExtensionRuntime,
  getSession: (sessionId: string) => BridgeHostSession | undefined,
  listProfiles: (cwd: string) => readonly SubagentProfile[],
  runInBackground: boolean,
) {
  // The `Agent` tool being active already encodes the host's rules: switched on for the project,
  // an enabled profile, not Chat only, not itself a sub-agent (the read-only preset keeps it). Side chats keep the
  // parent's tools but must not act.
  const parentOf = (parentSessionId: string) => {
    const parent = getSession(parentSessionId);
    if (!parent?.isAlive()) return undefined;
    const manager = parent.inner.sessionManager;
    if (!parent.inner.getActiveToolNames().includes("Agent")) return undefined;
    if (sideChatParentId(manager.getHeader())) return undefined;
    if (readSubagentMetadata(manager.getEntries() as unknown as SessionEntry[])) return undefined;
    return parent;
  };
  const required = (parentSessionId: string) => {
    const parent = parentOf(parentSessionId);
    if (!parent) throw new Error("This session cannot start Pi Web sub-agents");
    return parent;
  };
  return {
    required,
    available(parentSessionId: string) {
      const parent = parentOf(parentSessionId);
      if (!parent) return null;
      const profiles = listProfiles(parent.cwd).filter((profile) => profile.enabled).map((profile) => ({
        name: profile.name,
        description: profile.description,
        ...(profile.model ? { model: profile.model } : {}),
        ...(profile.thinking ? { thinking: profile.thinking } : {}),
        inheritContext: profile.inheritContext,
        canReadFiles: subagentHasFileReadingTools(profile),
      }));
      if (profiles.length === 0) return null;
      const runtime = parent.inner.modelRuntime as unknown as { getAvailableSnapshot(): Array<{ provider: string; id: string }> };
      const models = subagentModelChoices(parent.inner.scopedModels ?? [], runtime.getAvailableSnapshot());
      return { profiles, models: models.map((model) => `${model.provider}/${model.id}`) };
    },
    start(request: SubagentBridgeV2Start) {
      const parent = required(request.parentSessionId);
      return runtime.start({
        parentContext: { sessionManager: parent.inner.sessionManager },
        parentToolCallId: request.parentToolCallId,
        profile: newSubagentProfile(request.profile, listProfiles(parent.cwd)),
        task: request.task,
        description: request.description,
        ...(request.model ? { model: request.model } : {}),
        ...(request.thinking ? { thinking: request.thinking } : {}),
        ...(runInBackground && request.inputFiles !== undefined ? { inputFiles: request.inputFiles } : {}),
        ...(runInBackground && request.isolation === "worktree" ? { isolation: "worktree" as const } : {}),
        // Neither bridge passes the parent's signal, so parent Stop leaves the child running.
        runInBackground,
      });
    },
    resume(request: SubagentBridgeV2Resume) {
      const parent = required(request.parentSessionId);
      assertResumeOptions(request);
      return runtime.resume({
        parentContext: { sessionManager: parent.inner.sessionManager },
        parentToolCallId: request.parentToolCallId,
        sessionId: request.sessionId,
        task: request.task,
        description: runInBackground ? request.description ?? "" : "",
        runInBackground,
      });
    },
  };
}

const bridgeRun = (run: SubagentRunInfo): SubagentBridgeRun => ({ run, details: subagentToolDetails(run) });
const settle = (completion: Promise<SubagentRunInfo>) => {
  completion.catch((error) => console.error("[pi-web] bridged subagent failed to settle:", error instanceof Error ? error.message : error));
};

export function createSubagentBridge(
  controller: Pick<SubagentController, "extensionRuntime" | "wait">,
  getSession: (sessionId: string) => BridgeHostSession | undefined,
  listProfiles: (cwd: string) => readonly SubagentProfile[],
): SubagentBridgeV1 {
  const operations = bridgeOperations(controller.extensionRuntime, getSession, listProfiles, false);
  return {
    version: 1,
    available: operations.available,
    async start(request) {
      const execution = await operations.start(request);
      settle(execution.completion);
      return bridgeRun(execution.run);
    },
    async resume(request) {
      const execution = await operations.resume(request);
      settle(execution.completion);
      return bridgeRun(execution.run);
    },
    async wait(sessionId) {
      const run = await controller.wait(sessionId);
      if (!run) throw new Error(`Unknown subagent: ${sessionId}`);
      return { ...bridgeRun(run), text: subagentFinalText(run) };
    },
  };
}

export function createSubagentBridgeV2(
  controller: Pick<SubagentController, "extensionRuntime">,
  getSession: (sessionId: string) => BridgeHostSession | undefined,
  listProfiles: (cwd: string) => readonly SubagentProfile[],
): SubagentBridgeV2 {
  const runtime = controller.extensionRuntime;
  const operations = bridgeOperations(runtime, getSession, listProfiles, true);
  const report = async (parentSessionId: string, execution: SubagentExecution) => {
    if (execution.run.status === "failed") {
      const run = await execution.completion;
      runtime.consume(parentSessionId, run);
      return { ...bridgeRun(run), text: subagentFinalText(run) };
    }
    settle(execution.completion);
    return { ...bridgeRun(execution.run), text: subagentBackgroundStartedText(execution.run.sessionId) };
  };

  return {
    version: 2,
    available: operations.available,
    async start(request) {
      return report(request.parentSessionId, await operations.start(request));
    },
    async resume(request) {
      return report(request.parentSessionId, await operations.resume(request));
    },
    async result({ parentSessionId, sessionId, waitMs, signal }) {
      const parent = operations.required(parentSessionId);
      return getSubagentResult(runtime, parentSessionId, sessionId, {
        waitMs,
        signal,
        notFound: () => new Error(subagentNotFoundMessage(parent.inner.sessionManager.getEntries() as unknown as SessionEntry[], sessionId)),
      });
    },
    async steer({ parentSessionId, sessionId, message }) {
      operations.required(parentSessionId);
      return steerSubagent(runtime, parentSessionId, sessionId, message);
    },
    async abort({ parentSessionId, sessionId }) {
      operations.required(parentSessionId);
      return abortSubagent(runtime, parentSessionId, sessionId);
    },
  };
}

export function installSubagentBridge(bridge: SubagentBridgeV1 | SubagentBridgeV2): void {
  const key = bridge.version === 2 ? SUBAGENT_BRIDGE_V2_KEY : SUBAGENT_BRIDGE_KEY;
  (globalThis as Record<symbol, unknown>)[key] = bridge;
}
