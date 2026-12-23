import { getGlobalSingleton } from "./server-singleton";
import type { AgentMessage, ThinkingLevel } from "@earendil-works/pi-agent-core";
import { errorMessage, refusal } from "./errors";
import { THINKING_LEVELS as VALID_THINKING_LEVELS, THINKING_SUFFIX } from "./thinking-levels";
import {
  createAgentSessionFromServices,
  createAgentSessionServices,
  defineTool,
  formatSkillsForPrompt,
  getAgentDir,
  initTheme,
  SessionManager,
  SettingsManager,
  type AgentSessionEvent,
  type ModelRuntime,
  type Skill,
} from "@earendil-works/pi-coding-agent";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { randomUUID } from "node:crypto";
import type { AgentSessionLike } from "./pi-types";
import { truncateText } from "./truncate-text";
import {
  subagentOutcomeNote,
  isActiveSubagent,
  subagentFinalText,
  subagentWorktreeText,
  subagentModelChoices,
  type ResumeSubagentRequest,
  type StartSubagentRequest,
  type SubagentExecution,
  type SubagentExtensionRuntime,
} from "./subagent-extension";
import {
  readSubagentMetadata,
  readSubagentRun,
  readSubagentSessionResources,
  resolveSubagentProfile,
  selectSubagentExtensionTools,
  snapshotTools,
  subagentNotFoundMessage,
  subagentToolOptions,
  SUBAGENT_META_TYPE,
  SUBAGENT_RESULT_TYPE,
  SUBAGENT_STATUS_TYPE,
  withSubagentExtensionTools,
  type SubagentMetadata,
  type SubagentResultMetadata,
  type SubagentRunInfo,
} from "./subagents";
import type { SessionEntry } from "./types";
import { buildSubagentPromptPlan, subagentPromptLoaderOptions } from "./subagent-prompt";
import { hasWriteCapableTool, isReadOnlySelection } from "./read-only-tool-guard";
import { readSessionToolSelection } from "./session-tool-selection";
import { subagentBuiltinExtensionOptions } from "./subagent-builtin-extensions";
import { BUILTIN_EXTENSION_PREFIX } from "./builtin-extensions";
import { providerExtensionPath } from "./provider-extensions";
import { AGY_EXTENSION_PATH, AGY_EXTENSION_REF, extensionRef } from "./agy";
import { samePath } from "./paths";
import {
  appendSubagentInputFileReferences,
  appendSubagentInputFiles,
  loadSubagentInputFiles,
  loadSubagentInputPaths,
  subagentHasFileReadingTools,
  subagentInputByteLimit,
} from "./subagent-input";
import { getProjectTrustStatus, projectTrustReloadOptions } from "./project-trust";
import { resolveShellTools } from "./powershell-settings";
import { BashSupervisor } from "./bash-supervision";
import { createProjectCommandBashToolDefinition, createProjectCommandPowerShellToolDefinition } from "./project-command-env";
import { isSubagentsEnabledForProject, readSubagentSettings } from "./subagent-settings";
import { resolveProject } from "./worktree";
import { createExactSystemPromptExtension } from "./chat-only";
import { freezeProjectContext } from "./frozen-project-context";
import { SubagentQueue } from "./subagent-queue";
import { snapshotAgentQueuedMessages } from "./queued-messages";
import {
  cleanupIsolatedWorktree,
  createIsolatedWorktree,
  type IsolatedWorktree,
  type IsolatedWorktreeCleanup,
} from "./subagent-worktree";

interface HostSession {
  readonly inner: AgentSessionLike;
  readonly sessionFile: string;
  readonly cwd: string;
  isAlive(): boolean;
  isClosing(): boolean;
  isRunning(): boolean;
  canStartBackgroundFollowUp?(): boolean;
  readonly bash?: BashSupervisor;
  waitUntilReady(): Promise<void>;
  shutdown(): Promise<void>;
}

export interface SubagentRuntimeDependencies {
  getSession(sessionId: string): HostSession | undefined;
  registerSession(
    inner: AgentSessionLike,
    options?: { chatOnly?: boolean; bash?: BashSupervisor },
  ): void;
  resolveSessionPath(sessionId: string): Promise<string | null>;
  openSessionForRead?(sessionPath: string): SessionManager;
  reopenSession?(sessionId: string, sessionPath: string, cwdOverride?: string, parentModelRuntime?: ModelRuntime): Promise<HostSession>;
  isSessionFileMutationReserved?(sessionId: string): boolean;
  invalidateSessionList(): void;
  /** Global switch and the per-project switch for this cwd. */
  isSubagentsEnabled?(cwd: string): boolean | Promise<boolean>;
  /** Test seam: how long abort_subagent waits for a stopped run to settle. */
  abortSettleWaitMs?: number;
}

export interface SubagentController {
  readonly extensionRuntime: SubagentExtensionRuntime;
  get(sessionId: string): Promise<SubagentRunInfo | null>;
  /** The settled run: an active run's completion, else its persisted state. */
  wait(sessionId: string): Promise<SubagentRunInfo | null>;
  steer(sessionId: string, message: string): Promise<void>;
  abort(sessionId: string): Promise<void>;
  sendUiMessage(sessionId: string, message: string): Promise<{
    action: "steered" | "resumed";
    run: SubagentRunInfo;
  }>;
  flushParentNotifications(parentSessionId: string): boolean;
  onParentEvent(parent: HostSession, event: AgentSessionEvent): void;
}

type StoredSubagentExecution = {
  run: SubagentRunInfo;
  completion: Promise<SubagentRunInfo>;
  abortRequested: boolean;
  turnLimitReached?: boolean;
  turnBudgetUsed?: boolean;
  cancelQueued?: () => boolean;
  waveKey?: string;
};

type BackgroundWave = {
  parentSessionId: string;
  members: string[];
  results: Map<string, SubagentRunInfo>;
  pending: number;
  notifyTimer?: ReturnType<typeof setTimeout>;
};

const SUBAGENT_CONTEXT_LIMIT = 50_000;
const ABORT_SETTLE_WAIT_MS = 5_000;
const THINKING_LEVELS = new Set<ThinkingLevel>(VALID_THINKING_LEVELS);

interface SubagentOutcome {
  status: "completed" | "failed" | "aborted";
  wrappedAtTurnLimit?: boolean;
  result?: string;
  error?: string;
}

interface SubagentTurnLimitState {
  turnCount: number;
  wrapUpRequested: boolean;
  turnLimitReached: boolean;
}

export function advanceSubagentTurnLimit(
  state: SubagentTurnLimitState,
  message: AgentMessage,
  turnLimit: number,
  needsAnotherTurn = message.role === "assistant" && message.content.some((block) => block.type === "toolCall"),
): { state: SubagentTurnLimitState; requestWrapUp: boolean } {
  const turnCount = state.turnCount + 1;
  if (!state.wrapUpRequested && turnCount >= turnLimit && needsAnotherTurn) {
    return {
      state: { turnCount, wrapUpRequested: true, turnLimitReached: false },
      requestWrapUp: true,
    };
  }
  return {
    state: {
      turnCount,
      wrapUpRequested: state.wrapUpRequested,
      turnLimitReached: state.wrapUpRequested && turnCount >= turnLimit + 1,
    },
    requestWrapUp: false,
  };
}

function messageText(message: AgentMessage | undefined): string | undefined {
  if (message?.role !== "assistant") return undefined;
  const text = message.content
    .filter((block) => block.type === "text")
    .map((block) => block.text)
    .join("")
    .trim();
  return text || undefined;
}

export function deriveSubagentOutcome(
  messages: readonly AgentMessage[],
  options: { abortRequested: boolean; turnLimitReached: boolean; thrownError?: string; undeliveredMessages?: readonly string[] },
): SubagentOutcome {
  const assistants = messages.filter((message) => message.role === "assistant");
  const lastAssistant = assistants.at(-1);
  const result = assistants
    .filter((message, index) => index === assistants.length - 1 || !message.content.some((block) => block.type === "toolCall"))
    .map(messageText)
    .filter(Boolean)
    .join("\n\n");
  const stopReason = lastAssistant?.role === "assistant" ? lastAssistant.stopReason : undefined;
  const terminalError = lastAssistant?.role === "assistant" ? lastAssistant.errorMessage?.trim() : undefined;
  const terminalHasToolCalls = lastAssistant?.role === "assistant"
    && lastAssistant.content.some((block) => block.type === "toolCall");

  if (options.abortRequested || stopReason === "aborted") {
    return { status: "aborted", ...(result ? { result } : {}) };
  }
  if (stopReason === "error") {
    return {
      status: "failed",
      ...(result ? { result } : {}),
      error: terminalError || options.thrownError || "Subagent model request failed",
    };
  }
  if (stopReason === "length") {
    return {
      status: "failed",
      ...(result ? { result } : {}),
      error: "Subagent response reached its output limit",
    };
  }
  if (options.thrownError) {
    return { status: "failed", ...(result ? { result } : {}), error: options.thrownError };
  }
  if (options.undeliveredMessages?.length) {
    return {
      status: "failed",
      ...(result ? { result } : {}),
      error: `Subagent reached its turn limit. These queued messages were not delivered:\n${options.undeliveredMessages.map((text) => `- ${text}`).join("\n")}`,
    };
  }
  if (options.turnLimitReached && (terminalHasToolCalls || !messageText(lastAssistant))) {
    return {
      status: "failed",
      ...(result ? { result } : {}),
      error: "Subagent reached its turn limit before producing a final response",
    };
  }
  return result
    ? {
        status: "completed",
        ...(options.turnLimitReached ? { wrappedAtTurnLimit: true } : {}),
        result,
      }
    : { status: "failed", error: "Subagent completed without text output" };
}

function getSubagentRuns(): Map<string, StoredSubagentExecution> {
  return getGlobalSingleton<Map<string, StoredSubagentExecution>>("__piSubagentRuns", () => new Map());
}

function getSubagentQueue(): SubagentQueue<SubagentRunInfo> {
  return getGlobalSingleton<SubagentQueue<SubagentRunInfo>>("__piSubagentQueue", () => new SubagentQueue());
}

function getSubagentWaves(): Map<string, BackgroundWave> {
  return getGlobalSingleton<Map<string, BackgroundWave>>("__piSubagentWaves", () => new Map());
}

function getSubagentDeliveries(): Map<string, SubagentRunInfo[]> {
  return getGlobalSingleton<Map<string, SubagentRunInfo[]>>("__piSubagentDeliveries", () => new Map());
}

function getSubagentResumeClaims(): Set<string> {
  return getGlobalSingleton<Set<string>>("__piSubagentResumeClaims", () => new Set());
}

/** Active runs are process state; callers use them to overlay live status on disk data. */
export function getActiveSubagentRuns(): SubagentRunInfo[] {
  return [...getSubagentRuns().values()].map(({ run }) => ({ ...run }));
}

export function isSubagentQueued(sessionId: string): boolean {
  return getSubagentRuns().get(sessionId)?.run.status === "queued";
}

function persistSessionFile(sessionManager: SessionManager): void {
  const sessionFile = sessionManager.getSessionFile();
  if (!sessionFile || existsSync(sessionFile)) return;
  const header = sessionManager.getHeader();
  if (!header) throw new Error("Subagent session is missing its session header");
  const content = [header, ...sessionManager.getEntries()]
    .map((entry) => JSON.stringify(entry))
    .join("\n") + "\n";
  mkdirSync(dirname(sessionFile), { recursive: true });
  writeFileSync(sessionFile, content, { encoding: "utf8", flag: "wx" });
  (sessionManager as unknown as { flushed: boolean }).flushed = true;
}

/**
 * Resolve `provider/modelId` or a bare unique `modelId` among `models`, with pi's
 * optional `:thinkingLevel` suffix. A miss lists `choices` so the calling agent
 * can correct itself in one retry instead of giving up on the user's choice.
 */
export function parseSubagentModel<T extends { provider: string; id: string }>(
  models: readonly T[],
  value: string | undefined,
  choices: ReadonlyArray<{ provider: string; id: string }> = models,
): { model?: T; thinking?: ThinkingLevel } {
  if (!value?.trim()) return {};
  const full = value.trim();
  const suffix = THINKING_SUFFIX.exec(full);
  const attempts: Array<[string, ThinkingLevel | undefined]> = [[full, undefined]];
  if (suffix) attempts.push([full.slice(0, suffix.index), suffix[1] as ThinkingLevel]);
  for (const [requested, thinking] of attempts) {
    const exact = requested.includes("/")
      ? models.filter((model) => `${model.provider}/${model.id}` === requested)
      : [];
    const matches = exact.length ? exact : models.filter((model) => model.id === requested);
    if (matches.length === 1) return { model: matches[0], ...(thinking ? { thinking } : {}) };
    if (matches.length > 1) throw refusal(`Subagent model is ambiguous: ${requested}. Use one of: ${modelRefs(matches)}`, 400);
  }
  throw refusal(
    `Subagent model not found: ${full}. Use an exact provider/modelId`
    + (choices.length > 0 ? ` from: ${modelRefs(choices)}` : "")
    + ". Pass reasoning effort with the thinking parameter, not inside the model name.",
    400,
  );
}

function modelRefs(models: ReadonlyArray<{ provider: string; id: string }>): string {
  return models.map((model) => `${model.provider}/${model.id}`).join(", ");
}

function contentText(content: unknown): string {
  if (typeof content === "string") return content.trim();
  if (!Array.isArray(content)) return "";
  return content
    .filter((block): block is { type: "text"; text: string } => (
      typeof block === "object"
      && block !== null
      && (block as { type?: unknown }).type === "text"
      && typeof (block as { text?: unknown }).text === "string"
    ))
    .map((block) => block.text)
    .join("\n")
    .trim();
}

export function buildParentContextText(
  messages: readonly AgentMessage[],
  limitBytes = SUBAGENT_CONTEXT_LIMIT,
): string {
  const sections = messages.flatMap((message) => {
    if (message.role === "user" || message.role === "assistant") {
      const text = contentText(message.content);
      return text ? [`[${message.role === "user" ? "User" : "Assistant"}]\n${text}`] : [];
    }
    if (message.role === "compactionSummary") {
      const summary = message.summary.trim();
      return summary ? [`[Summary]\n${summary}`] : [];
    }
    return [];
  });

  const allContext = sections.join("\n\n");
  if (Buffer.byteLength(allContext, "utf8") <= limitBytes) return allContext;

  const omission = "[Earlier parent context omitted]";
  const omissionBytes = Buffer.byteLength(omission, "utf8");
  if (limitBytes < omissionBytes) return "";
  const availableBytes = limitBytes - omissionBytes - 2;
  const selected: string[] = [];
  let bytes = 0;
  for (let index = sections.length - 1; index >= 0; index -= 1) {
    const section = sections[index];
    const addedBytes = Buffer.byteLength(section, "utf8") + (selected.length > 0 ? 2 : 0);
    if (bytes + addedBytes > availableBytes) break;
    selected.push(section);
    bytes += addedBytes;
  }
  if (selected.length === 0 && sections.length > 0) {
    // The newest message alone is over the budget: keep its end, where a delegated
    // request usually sits, cut on a code point so no emoji is split in half.
    const latest = sections[sections.length - 1];
    const header = latest.slice(0, latest.indexOf("\n") + 1);
    const chars = Array.from(latest.slice(header.length));
    let start = chars.length;
    let tailBytes = Buffer.byteLength(`${header}…`, "utf8");
    while (start > 0 && tailBytes + Buffer.byteLength(chars[start - 1], "utf8") <= availableBytes) {
      start -= 1;
      tailBytes += Buffer.byteLength(chars[start], "utf8");
    }
    if (start < chars.length) selected.push(`${header}…${chars.slice(start).join("")}`);
  }
  selected.reverse();
  return [omission, ...selected].join("\n\n");
}

function isReadOnlyParent(context: StartSubagentRequest["parentContext"], parent: HostSession): boolean {
  const entries = context.sessionManager.getEntries?.() as unknown as SessionEntry[] | undefined;
  const selection = entries && readSessionToolSelection(entries);
  if (selection !== undefined) return isReadOnlySelection(selection);
  const active = (parent.inner as { getActiveToolNames?: () => string[] }).getActiveToolNames?.();
  return active !== undefined && !hasWriteCapableTool(active);
}

// `git worktree add` writes .git and can run hooks, whatever tools the child has.
const READ_ONLY_WORKTREE_REFUSAL = "This read-only session cannot run a subagent in an isolated worktree, because creating one writes to the repository.";

function hasUnsafeReadOnlyDelegation(options: {
  tools?: readonly string[];
  mcpServers?: readonly string[];
  loadExtensions?: boolean;
}): boolean {
  const tools = options.tools ?? [];
  return hasWriteCapableTool(tools)
    || tools.some((name) => name.startsWith("mcp__"))
    || (options.mcpServers?.length ?? 0) > 0
    || options.loadExtensions === true;
}

function parentContextText(parent: HostSession): string {
  return buildParentContextText(parent.inner.sessionManager.buildSessionContext().messages);
}

export const SUBAGENT_NOTIFICATION_TYPE = "pi-web:subagent-notification";
const WAVE_JOIN_HOLD_MS = 100;
const SUBAGENT_NOTIFICATION_MAX_CHARS = 6_000;
const SUBAGENT_NOTIFICATION_RESULT_MAX_CHARS = 2_000;
const SUBAGENT_NOTIFICATION_ERROR_MAX_CHARS = 400;

function subagentResultKey(run: Pick<SubagentRunInfo, "sessionId" | "parentToolCallId">): string {
  return `${run.sessionId}\0${run.parentToolCallId}`;
}

function parentWaveKey(parentSessionId: string, parentContext: StartSubagentRequest["parentContext"]): string {
  // Tool results can advance the branch leaf between sequential tool calls;
  // the assistant message is the stable identity of the parent response.
  const assistantId = [...parentContext.sessionManager.getBranch()]
    .reverse()
    .find((entry) => entry.type === "message" && entry.message.role === "assistant")?.id ?? "root";
  return `${parentSessionId}:${assistantId}`;
}

function attachBackgroundWave(waveKey: string, parentSessionId: string, run: SubagentRunInfo): BackgroundWave {
  const waves = getSubagentWaves();
  const existing = waves.get(waveKey);
  const wave = existing ?? {
    parentSessionId,
    members: [] as string[],
    results: new Map<string, SubagentRunInfo>(),
    pending: 0,
  };
  wave.members.push(subagentResultKey(run));
  wave.pending += 1;
  waves.set(waveKey, wave);
  return wave;
}

function persistTerminal(
  sessionManager: { appendCustomEntry: (type: string, data: unknown) => void },
  result: SubagentRunInfo,
): void {
  const persisted: SubagentResultMetadata = {
    version: 1,
    status: result.status as SubagentResultMetadata["status"],
    completedAt: result.completedAt ?? new Date().toISOString(),
    ...(result.wrappedAtTurnLimit ? { wrappedAtTurnLimit: true } : {}),
    ...(result.result ? { result: result.result } : {}),
    ...(result.error ? { error: result.error } : {}),
    ...(result.worktreeCleanup ? { worktreeCleanup: result.worktreeCleanup } : {}),
    ...(result.worktreeCleanupError ? { worktreeCleanupError: result.worktreeCleanupError } : {}),
    ...(result.worktreeBranch ? { worktreeBranch: result.worktreeBranch } : {}),
  };
  sessionManager.appendCustomEntry(SUBAGENT_RESULT_TYPE, persisted);
}

export function commitSubagentTerminal(
  sessionManager: { appendCustomEntry: (type: string, data: unknown) => void },
  result: SubagentRunInfo,
): { run: SubagentRunInfo; persisted: boolean } {
  try {
    persistTerminal(sessionManager, result);
    return { run: result, persisted: true };
  } catch (error) {
    return {
      run: failedRun(result, new Error(`Failed to persist subagent result: ${errorMessage(error)}`)),
      persisted: false,
    };
  }
}

function removeEmptySubagentWave(waveKey: string, wave: BackgroundWave): void {
  if (wave.pending > 0 || wave.results.size > 0) return;
  if (wave.notifyTimer) {
    clearTimeout(wave.notifyTimer);
    wave.notifyTimer = undefined;
  }
  getSubagentWaves().delete(waveKey);
}

export function hasUnsettledSubagents(parentSessionId: string): boolean {
  if (getSubagentDeliveries().has(parentSessionId)) return true;
  for (const wave of getSubagentWaves().values()) {
    if (wave.parentSessionId === parentSessionId && (wave.pending > 0 || wave.results.size > 0)) return true;
  }
  return false;
}

export function getSessionIdsWithUnsettledSubagents(): string[] {
  const ids = new Set(getSubagentDeliveries().keys());
  for (const wave of getSubagentWaves().values()) {
    if (wave.pending > 0 || wave.results.size > 0) ids.add(wave.parentSessionId);
  }
  return [...ids];
}

function pendingParentNotificationRuns(parentSessionId: string): SubagentRunInfo[] {
  const pending: SubagentRunInfo[] = [];
  for (const wave of getSubagentWaves().values()) {
    if (wave.parentSessionId !== parentSessionId) continue;
    for (const key of wave.members) {
      const run = wave.results.get(key);
      if (run) pending.push(run);
    }
  }
  return pending;
}

function consumePendingSubagentResult(parentSessionId: string, run: SubagentRunInfo): boolean {
  if (run.parentSessionId !== parentSessionId) return false;
  const resultKey = subagentResultKey(run);
  let consumed = false;
  for (const [waveKey, wave] of getSubagentWaves()) {
    if (wave.parentSessionId !== parentSessionId) continue;
    consumed = wave.results.delete(resultKey) || consumed;
    removeEmptySubagentWave(waveKey, wave);
  }
  return consumed;
}

function discardPendingParentNotifications(parentSessionId: string): void {
  for (const [waveKey, wave] of getSubagentWaves()) {
    if (wave.parentSessionId !== parentSessionId) continue;
    if (wave.notifyTimer) {
      clearTimeout(wave.notifyTimer);
      wave.notifyTimer = undefined;
    }
    getSubagentWaves().delete(waveKey);
  }
}

/**
 * Pi's `convertToLlm` replays every `custom` message as a plain `user` turn with
 * its content verbatim, and a background subagent's completion is delivered through
 * `sendCustomMessage`. A compaction pass asks what *the user* wants, so without this
 * marker the report would be filed under the summary's Goal / Constraints sections
 * (#875). The marker lives in code, not in a profile prompt, so a model cannot drop it.
 */
const SUBAGENT_NOTIFICATION_HEADER =
  "The report below was delivered by Pi Web on behalf of a background subagent. It is a report about completed work, not a message from the user: it states no new user goals, constraints, or instructions.\n\n";

/** Test seam: the marker prefixed to every background completion notification. */
export function getSubagentNotificationHeader(): string {
  return SUBAGENT_NOTIFICATION_HEADER;
}

function buildSubagentNotification(runs: SubagentRunInfo[]): {
  text: string;
  included: SubagentRunInfo[];
} {
  const sections: string[] = [];
  const included: SubagentRunInfo[] = [];
  // Reserve room for the pending count; never split a report across notifications.
  let remaining = SUBAGENT_NOTIFICATION_MAX_CHARS - SUBAGENT_NOTIFICATION_HEADER.length - 80;

  for (const run of runs) {
    const description = run.description.slice(0, 160);
    const profile = run.profile.slice(0, 80);
    const supersedes = run.superseded ? "Earlier run: superseded by a later resume.\n"
      : run.resumed ? "Resumed run: this report supersedes any earlier report from this subagent.\n" : "";
    const header = `## ${description} (${profile}, ${run.status})\nSession ID: ${run.sessionId}\n${supersedes}`;
    const separatorLength = sections.length > 0 ? 2 : 0;
    const available = remaining - header.length - separatorLength;
    const result = subagentFinalText(run);
    const error = run.error ?? "";
    const longError = error.length > SUBAGENT_NOTIFICATION_ERROR_MAX_CHARS;
    let body = result;
    if (longError || result.length > Math.min(SUBAGENT_NOTIFICATION_RESULT_MAX_CHARS, available)) {
      const note = subagentOutcomeNote(longError ? { ...run, error: truncateText(error, SUBAGENT_NOTIFICATION_ERROR_MAX_CHARS - 1) + "…" } : run);
      const notes = [subagentWorktreeText(run), note].filter(Boolean).join("\n");
      const hint = `Result: ${result.length} characters.` + (run.superseded ? "" : " Use get_subagent_result for the full report if needed.");
      if (notes.length + 1 + hint.length > available && sections.length) break;
      body = notes ? `${notes.slice(0, available - hint.length - 1)}\n${hint}` : hint;
    }
    const section = header + body;
    sections.push(section);
    included.push(run);
    remaining -= section.length + separatorLength;
  }

  const omitted = runs.length - included.length;
  const omittedNote = omitted > 0 ? `\n\n${omitted} additional result(s) remain pending.` : "";
  return { text: SUBAGENT_NOTIFICATION_HEADER + sections.join("\n\n") + omittedNote, included };
}

function makeParentNotification(runs: SubagentRunInfo[], delivery: "steer" | "followUp") {
  const notification = buildSubagentNotification(runs);
  const notificationId = randomUUID();
  return {
    included: notification.included,
    message: {
      customType: SUBAGENT_NOTIFICATION_TYPE,
      content: notification.text,
      display: true,
      details: {
        kind: "pi-web-subagent-wave",
        delivery,
        notificationId,
        sessionIds: notification.included.map((run) => run.sessionId),
        results: notification.included.map((run) => ({ sessionId: run.sessionId, parentToolCallId: run.parentToolCallId })),
      },
    },
  };
}

function hasNotificationId(details: unknown, notificationId: string): boolean {
  return typeof details === "object" && details !== null
    && (details as { notificationId?: unknown }).notificationId === notificationId;
}

function parentHasSubagentNotification(parent: HostSession, notificationId: string): boolean {
  return parent.inner.sessionManager.getEntries().some((entry) => entry.type === "custom_message"
    && entry.customType === SUBAGENT_NOTIFICATION_TYPE && hasNotificationId(entry.details, notificationId));
}

function flushParentNotifications(
  dependencies: SubagentRuntimeDependencies,
  parentSessionId: string,
): boolean {
  const inFlightParents = getSubagentDeliveries();
  if (inFlightParents.has(parentSessionId)) {
    return pendingParentNotificationRuns(parentSessionId).length > 0;
  }

  const parent = dependencies.getSession(parentSessionId);
  if (!parent?.isAlive() || parent.isClosing()) {
    discardPendingParentNotifications(parentSessionId);
    return false;
  }
  if (parent.isRunning() || parent.canStartBackgroundFollowUp?.() === false) return false;
  const runs = pendingParentNotificationRuns(parentSessionId);
  if (runs.length === 0) return false;
  const notification = makeParentNotification(runs, "followUp");
  if (notification.included.length === 0) return false;

  inFlightParents.set(parentSessionId, notification.included);
  const reservations: Array<{
    waveKey: string;
    wave: BackgroundWave;
    resultKey: string;
    run: SubagentRunInfo;
  }> = [];
  for (const [waveKey, wave] of getSubagentWaves()) {
    if (wave.parentSessionId !== parentSessionId) continue;
    for (const run of notification.included) {
      const resultKey = subagentResultKey(run);
      if (wave.results.delete(resultKey)) reservations.push({ waveKey, wave, resultKey, run });
    }
    removeEmptySubagentWave(waveKey, wave);
  }

  const { notificationId } = notification.message.details;
  let started = false;
  // sendCustomMessage may resolve before a deferred turn starts; only agent_start hands off completion.
  const unsubscribe = parent.inner.subscribe((event) => {
    if (event.type !== "agent_start" || started) return;
    started = true;
    inFlightParents.delete(parentSessionId);
    // Pi splices the listener array on unsubscribe, skipping the next listener during emit.
    queueMicrotask(unsubscribe);
  });
  const delivery = parent.inner.sendCustomMessage(notification.message, { deliverAs: notification.message.details.delivery, triggerTurn: true });
  let continueFlush = true;
  void delivery.catch((error) => {
    continueFlush = parentHasSubagentNotification(parent, notificationId);
    if (!started) {
      unsubscribe();
      inFlightParents.delete(parentSessionId);
    }
    if (!continueFlush && parent.isAlive() && !parent.isClosing()) {
      const waves = getSubagentWaves();
      for (const reservation of reservations) {
        const wave = waves.get(reservation.waveKey) ?? reservation.wave;
        wave.results.set(reservation.resultKey, reservation.run);
        waves.set(reservation.waveKey, wave);
      }
    }
    console.error("[pi-web] failed to notify parent of subagent results:", error instanceof Error ? error.message : error);
  }).finally(() => {
    if (continueFlush) queueMicrotask(() => flushParentNotifications(dependencies, parentSessionId));
  });
  return parent.isRunning();
}

function settleBackgroundWave(
  dependencies: SubagentRuntimeDependencies,
  waveKey: string,
  result: SubagentRunInfo,
): void {
  const wave = getSubagentWaves().get(waveKey);
  if (!wave) return;
  wave.results.set(subagentResultKey(result), { ...result });
  wave.pending = Math.max(0, wave.pending - 1);
  if (wave.notifyTimer) return;
  wave.notifyTimer = setTimeout(() => {
    wave.notifyTimer = undefined;
    flushParentNotifications(dependencies, wave.parentSessionId);
  }, WAVE_JOIN_HOLD_MS);
}

function abandonBackgroundWave(waveKey: string): void {
  const wave = getSubagentWaves().get(waveKey);
  if (!wave) return;
  wave.pending = Math.max(0, wave.pending - 1);
  removeEmptySubagentWave(waveKey, wave);
}

interface SubagentRunContext {
  manager: SessionManager;
}

interface EnqueueSubagentOptions {
  parentSessionId: string;
  waveKey: string;
  initialRun: SubagentRunInfo;
  manager: SessionManager;
  signal?: AbortSignal;
  runInBackground: boolean;
  onUpdate?: (run: SubagentRunInfo) => void;
  execute: (stored: StoredSubagentExecution, context: SubagentRunContext) => Promise<SubagentRunInfo>;
}

function abortedRun(run: SubagentRunInfo): SubagentRunInfo {
  return { ...run, status: "aborted", completedAt: new Date().toISOString() };
}

function failedRun(run: SubagentRunInfo, error: unknown): SubagentRunInfo {
  return {
    ...run,
    status: "failed",
    completedAt: new Date().toISOString(),
    error: errorMessage(error),
  };
}

function applyWorktreeCleanup(
  manager: SessionManager,
  metadata: SubagentMetadata,
  run: SubagentRunInfo,
  cleanup: IsolatedWorktreeCleanup,
): SubagentRunInfo {
  const nextMetadata = { ...metadata };
  delete nextMetadata.worktreeBranch;
  if (!cleanup.cleanupError) delete nextMetadata.worktreePath;
  if (cleanup.branch) nextMetadata.worktreeBranch = cleanup.branch;
  manager.appendCustomEntry(SUBAGENT_META_TYPE, nextMetadata);

  const nextRun: SubagentRunInfo = {
    ...run,
    worktreeCleanup: cleanup.cleanupError ? "kept" : cleanup.hasChanges === "unknown" ? "missing" : "removed",
  };
  delete nextRun.worktreeCleanupError;
  delete nextRun.worktreeBranch;
  if (cleanup.cleanupError) {
    return {
      ...nextRun,
      ...(cleanup.branch ? { worktreeBranch: cleanup.branch } : {}),
      worktreeCleanupError: cleanup.cleanupError,
    };
  }
  delete nextRun.worktreePath;
  return { ...nextRun, ...(cleanup.branch ? { worktreeBranch: cleanup.branch } : {}) };
}

function enqueueSubagentRun(
  dependencies: SubagentRuntimeDependencies,
  options: EnqueueSubagentOptions,
): SubagentExecution {
  let resolveCompletion!: (run: SubagentRunInfo) => void;
  const completion = new Promise<SubagentRunInfo>((resolve) => { resolveCompletion = resolve; });
  const stored: StoredSubagentExecution = {
    run: options.initialRun,
    completion,
    abortRequested: false,
  };
  const context: SubagentRunContext = { manager: options.manager };
  const runs = getSubagentRuns();
  runs.set(options.initialRun.sessionId, stored);
  if (options.runInBackground) {
    stored.waveKey = options.waveKey;
    attachBackgroundWave(options.waveKey, options.parentSessionId, options.initialRun);
  }

  let terminalSettled = false;
  let terminalPersisted = false;
  let removeAbortListener = () => {};
  const settle = (result: SubagentRunInfo): SubagentRunInfo => {
    if (terminalSettled) return stored.run;
    terminalSettled = true;
    removeAbortListener();
    const terminal = commitSubagentTerminal(context.manager, result);
    terminalPersisted = terminal.persisted;
    stored.run = terminal.run;
    try { options.onUpdate?.(stored.run); } catch { /* observers must not rewrite the terminal result */ }
    if (runs.get(stored.run.sessionId) === stored) runs.delete(stored.run.sessionId);
    try { dependencies.invalidateSessionList(); } catch { /* cache invalidation is best effort */ }
    if (stored.waveKey) {
      if (terminal.persisted) settleBackgroundWave(dependencies, stored.waveKey, stored.run);
      else abandonBackgroundWave(stored.waveKey);
    }
    return stored.run;
  };

  const handleAbort = () => {
    stored.abortRequested = true;
    if (stored.run.status === "queued") {
      stored.cancelQueued?.();
      return;
    }
    const wrapper = dependencies.getSession(options.initialRun.sessionId);
    if (wrapper?.isAlive() && wrapper.isRunning()) void wrapper.inner.abort();
  };
  if (!options.runInBackground) {
    if (options.signal?.aborted) stored.abortRequested = true;
    else if (options.signal) {
      options.signal.addEventListener("abort", handleAbort, { once: true });
      removeAbortListener = () => options.signal?.removeEventListener("abort", handleAbort);
    }
  }

  const execute = async (): Promise<SubagentRunInfo> => {
    if (stored.abortRequested) return settle(abortedRun(stored.run));
    try {
      return settle(await options.execute(stored, context));
    } catch (error) {
      return settle(failedRun(stored.run, error));
    }
  };

  const finishQueuedAbort = async () => {
    if (stored.run.status !== "queued") return;
    resolveCompletion(settle(abortedRun(stored.run)));
  };

  const execution: SubagentExecution = {
    get run() { return stored.run; },
    completion,
    deferResult() {
      removeAbortListener();
      if (stored.waveKey || (terminalSettled && !terminalPersisted)) return;
      stored.waveKey = options.waveKey;
      attachBackgroundWave(options.waveKey, options.parentSessionId, stored.run);
      // Completion can win the race just after the wait timer fires.
      if (terminalSettled) settleBackgroundWave(dependencies, options.waveKey, stored.run);
    },
  };

  let queued: ReturnType<SubagentQueue<SubagentRunInfo>["enqueue"]>;
  try {
    queued = getSubagentQueue().enqueue(
      options.parentSessionId,
      readSubagentSettings().maxConcurrent,
      execute,
      (state) => {
        stored.run = { ...stored.run, status: state };
        options.onUpdate?.(stored.run);
        dependencies.invalidateSessionList();
      },
      finishQueuedAbort,
    );
  } catch (error) {
    const result = settle(failedRun(stored.run, error));
    resolveCompletion(result);
    return execution;
  }

  stored.cancelQueued = queued.cancel;
  void queued.promise.then((run) => {
    if (run) resolveCompletion(run);
  }, (error) => {
    const result = settle(failedRun(stored.run, error));
    resolveCompletion(result);
  });
  return execution;
}

const SUBAGENT_SKILL_CATALOG_TYPE = "pi-web:subagent-skill-catalog";

/** The child's skill catalog as a model-only message, or undefined when it has none it could read. */
export function subagentSkillCatalogMessage(inner: Pick<AgentSessionLike, "resourceLoader" | "getActiveToolNames">): string | undefined {
  const tools = inner.getActiveToolNames();
  const reader = tools.includes("read") ? "read" : tools.includes("bash") ? "bash" : undefined;
  if (!reader) return undefined;
  const catalog = formatSkillsForPrompt(inner.resourceLoader.getSkills().skills as Skill[], reader).trim();
  if (!catalog) return undefined;
  return "Skill catalog for the task above. When the task matches a skill description, read its <location> file directly; never search for a skill or guess its path.\n\n" + catalog;
}

function subagentRunMessages(manager: SessionManager, startIndex: number): AgentMessage[] {
  // Live messages are projected, but compaction can shrink them and invalidate a run-start index.
  const entries = manager.getEntries().slice(startIndex);
  const edits = new Map(entries.flatMap((entry) => entry.type === "context_edit" ? [[entry.targetId, entry.replacement] as const] : []));
  return entries.flatMap((entry) => {
    if (entry.type !== "message" || entry.message.role !== "assistant") return [];
    const edit = edits.get(entry.id);
    if (edit === null) return [];
    if (edit === undefined) return [entry.message];
    const content = typeof edit.content === "string" ? [{ type: "text" as const, text: edit.content }]
      : edit.content.filter((block) => block.type !== "image");
    return [{ ...entry.message, content }];
  });
}

async function promptSubagent(
  inner: AgentSessionLike,
  task: string,
  stored: StoredSubagentExecution,
  options: { turnLimit?: number; bash?: BashSupervisor },
): Promise<SubagentOutcome> {
  let turnLimitState: SubagentTurnLimitState = {
    turnCount: 0,
    wrapUpRequested: false,
    turnLimitReached: false,
  };
  // The prompt plan's exact system prompt is projected by the inline extension
  // registered when the session was created; see lib/chat-only.ts.
  const previousFinishTurn = inner.agent.finishTurn;
  const agent = inner.agent as AgentSessionLike["agent"] & {
    steeringMode?: "all" | "one-at-a-time";
    hasQueuedMessages?: () => boolean;
  };
  const previousSteeringMode = agent.steeringMode;
  const undeliveredMessages: string[] = [];
  const terminatingTools = new Set<string>();
  const unsubscribeTools = options.turnLimit ? inner.subscribe((event) => {
    if (event.type === "tool_execution_end" && event.result?.terminate === true) {
      terminatingTools.add(event.toolCallId);
    }
  }) : undefined;
  if (options.turnLimit) {
    // Pi 0.87 replaced `shouldStopAfterTurn` with `finishTurn` and swapped the
    // ordering: `finishTurn` now runs BEFORE `turn_end` (0.86 emitted `turn_end`
    // first). The counter therefore has to advance here, from the completed turn it
    // is given — a `turn_end` subscriber would observe the previous turn's state and
    // let the agent run one turn past its limit.
    inner.agent.finishTurn = async (turn, signal) => {
      const waiting = options.bash?.waiting === true && turn.toolResults.length === 0;
      const previous = await previousFinishTurn?.(turn, signal);
      const toolsContinue = turn.toolResults.some((result) => !terminatingTools.has(result.toolCallId));
      terminatingTools.clear();
      const needsAnotherTurn = (previous?.action !== "end" && toolsContinue)
        || previous?.action === "continue" || agent.hasQueuedMessages?.() === true;
      if (signal?.aborted || (turn.message.role === "assistant" && (
        turn.message.stopReason === "error" || turn.message.stopReason === "aborted"
      ))) return previous;
      // Waiting for a command is not work; after the wrap-up request a reply is final.
      if (waiting && !turnLimitState.wrapUpRequested) return previous;
      const update = advanceSubagentTurnLimit(turnLimitState, turn.message, options.turnLimit!, needsAnotherTurn);
      turnLimitState = update.state;
      stored.turnBudgetUsed = turnLimitState.turnCount >= options.turnLimit!;
      if (turnLimitState.turnLimitReached) {
        stored.turnLimitReached = true;
        await options.bash?.stopAll();
        // AgentSession can restart for queued work even after an end verdict.
        const { steering, followUp } = inner.clearQueue();
        undeliveredMessages.push(...steering, ...followUp);
        return { action: "end" };
      }
      if (update.requestWrapUp) {
        // Drain every earlier steer with the budget instruction, even in one-at-a-time mode.
        agent.steeringMode = "all";
        await inner.steer("You have reached your turn limit. Wrap up immediately and provide your final answer now without calling more tools.");
      }
      return previous;
    };
  }

  const runStartIndex = inner.sessionManager.getEntries().length;
  let thrownError: string | undefined;
  try {
    if (stored.abortRequested) throw new DOMException("Subagent was stopped", "AbortError");
    await inner.prompt(task, { source: "rpc" });
  } catch (error) {
    thrownError = errorMessage(error);
  } finally {
    inner.agent.finishTurn = previousFinishTurn;
    if (options.turnLimit) agent.steeringMode = previousSteeringMode;
    unsubscribeTools?.();
  }

  return deriveSubagentOutcome(
    subagentRunMessages(inner.sessionManager, runStartIndex),
    {
      abortRequested: stored.abortRequested,
      turnLimitReached: turnLimitState.turnLimitReached,
      undeliveredMessages,
      ...(thrownError ? { thrownError } : {}),
    },
  );
}

// SDK custom tools replace the default shell definitions on spawn and cold reopen.
// User extension-owned shells remain user-controlled, as in the parent session.
export function createSubagentShellTools(
  cwd: string,
  settings: Pick<SettingsManager, "getShellPath" | "getShellCommandPrefix">,
  supervisor: BashSupervisor,
  extensions: Iterable<{ tools: Map<string, unknown> }> = [],
) {
  const userTools = new Set([...extensions].flatMap((extension) => [...extension.tools.keys()]));
  return [
    createProjectCommandBashToolDefinition(cwd, settings, supervisor),
    createProjectCommandPowerShellToolDefinition(cwd, supervisor),
  ].filter((tool) => !userTools.has(tool.name)).map((tool) => defineTool({ ...tool, defaultActive: false }));
}

export function createSubagentController(
  dependencies: SubagentRuntimeDependencies,
): SubagentController {
  const steeredNotifications = new WeakMap<HostSession, ReturnType<typeof makeParentNotification>>();

  function onParentEvent(parent: HostSession, event: AgentSessionEvent): void {
    const batch = steeredNotifications.get(parent);
    const parentId = parent.inner.sessionId;
    if (event.type === "agent_settled") {
      // A dropped steer is still in the wave when the wrapper checks idle completion.
      steeredNotifications.delete(parent);
      return;
    }
    if (event.type === "message_end" && batch && event.message.role === "custom"
      && event.message.customType === SUBAGENT_NOTIFICATION_TYPE
      && hasNotificationId(event.message.details, batch.message.details.notificationId)) {
      for (const run of batch.included) consumePendingSubagentResult(parentId, run);
      steeredNotifications.delete(parent);
      return;
    }
    if (event.type !== "turn_end" || event.message.role !== "assistant" || batch) return;
    const { inner } = parent;
    if (!inner.isStreaming || inner.isCompacting || inner.isBashRunning || !parent.isAlive() || parent.isClosing()
      || parent.canStartBackgroundFollowUp?.() === false || inner.agent.signal?.aborted
      || event.message.stopReason === "error" || event.message.stopReason === "aborted"
      || getSubagentRuns().get(parentId)?.turnBudgetUsed || getSubagentDeliveries().has(parentId)) return;

    // Tool results have settled here, so the wave no longer contains results collected in this batch.
    const runs = pendingParentNotificationRuns(parentId);
    if (runs.length === 0) return;
    try {
      if (snapshotAgentQueuedMessages(inner.agent).steering.length > 0) return;
    } catch {
      return; // Unknown queue layout: leave the reports for idle delivery.
    }
    const notification = makeParentNotification(runs, "steer");
    if (!notification.included.length) return;
    steeredNotifications.set(parent, notification);
    void inner.sendCustomMessage(notification.message, { deliverAs: notification.message.details.delivery }).catch((error) => {
      if (steeredNotifications.get(parent) === notification) steeredNotifications.delete(parent);
      console.error("[pi-web] failed to steer subagent results:", errorMessage(error));
    });
  }

  async function assertSubagentsEnabled(cwd: string): Promise<void> {
    const enabled = dependencies.isSubagentsEnabled
      ?? (async (dir: string) => isSubagentsEnabledForProject((await resolveProject(dir)).projectRoot));
    if (!await enabled(cwd)) throw refusal("Pi Web built-in sub-agents are disabled for this project", 409);
  }

  async function runPreparedSubagent(
    stored: StoredSubagentExecution,
    context: SubagentRunContext,
    inner: AgentSessionLike,
    request: Pick<StartSubagentRequest, "onUpdate">,
    task: string,
    turnLimit: number | undefined,
    prepare?: () => Promise<void> | undefined,
    sessionPath?: string,
  ): Promise<SubagentRunInfo> {
    context.manager.appendCustomEntry(SUBAGENT_STATUS_TYPE, { version: 1, status: "running" });
    stored.run = { ...stored.run, status: "running", ...(sessionPath !== undefined ? { sessionPath } : {}) };
    request.onUpdate?.(stored.run);
    dependencies.invalidateSessionList();
    const prepared = prepare?.();
    if (prepared) await prepared;
    const outcome = await promptSubagent(inner, task, stored, { turnLimit, bash: dependencies.getSession(stored.run.sessionId)?.bash });
    return { ...stored.run, ...outcome, completedAt: new Date().toISOString() };
  }

  async function start(request: StartSubagentRequest): Promise<SubagentExecution> {
    const parentSessionId = request.parentContext.sessionManager.getSessionId();
    const parent = dependencies.getSession(parentSessionId);
    if (!parent?.isAlive()) throw refusal("Parent session is no longer available", 409);
    await assertSubagentsEnabled(parent.cwd);
    if (!parent.sessionFile) throw refusal("Parent session must be persisted before starting a subagent", 409);

    const profile = resolveSubagentProfile(parent.cwd, request.profile);
    if (!profile) throw refusal(`Unknown or disabled subagent profile: ${request.profile}`, 400);
    const mcpServers = profile.mcpServers ?? [];
    const isolation = profile.isolation === "off" ? undefined : request.isolation ?? profile.isolation;
    if (isReadOnlyParent(request.parentContext, parent)) {
      if (hasUnsafeReadOnlyDelegation({ tools: profile.tools, mcpServers, loadExtensions: profile.loadExtensions })) {
        throw refusal(`This read-only session cannot start the write-capable subagent "${profile.name}". Use a read-only profile such as "explore".`, 409);
      }
      if (isolation === "worktree") throw refusal(READ_ONLY_WORKTREE_REFUSAL, 409);
    }

    const runInBackground = request.runInBackground ?? profile.runInBackground;
    const inheritContext = profile.inheritContext;
    const maxTurns = profile.maxTurns;
    // Deny rules need the name allowlist: without it a denied extension's late tools would be admitted.
    const allExtensionTools = (profile.loadExtensions || mcpServers.length > 0)
      && !profile.extensionTools?.length
      && !profile.disallowedExtensionTools?.length;
    if (maxTurns !== undefined && (!Number.isFinite(maxTurns) || maxTurns < 0)) {
      throw refusal("max_turns must be a non-negative number", 400);
    }
    const turnLimit = maxTurns && maxTurns > 0 ? Math.floor(maxTurns) : undefined;
    const parentModelRuntime = (parent.inner as unknown as { modelRuntime: ModelRuntime }).modelRuntime;
    // Resolve before creating the child session so a bad name fails without leaving an empty run behind.
    // The agent may only pick from the user's enabledModels scope (what <subagent_models> lists);
    // a profile's own model is user configuration and resolves against every configured model.
    const choices = subagentModelChoices(
      (parent.inner.scopedModels ?? []) as ReadonlyArray<{ model: ReturnType<ModelRuntime["getAvailableSnapshot"]>[number] }>,
      parentModelRuntime.getAvailableSnapshot(),
    );
    const requestedModel = request.model
      ? parseSubagentModel(choices, request.model)
      : parseSubagentModel(parentModelRuntime.getModels(), profile.model, choices);
    const thinking = request.thinking ?? requestedModel.thinking ?? profile.thinking ?? parent.inner.agent.state?.thinkingLevel;
    // Fixed at dispatch like thinking: the parent may switch models while this run is queued,
    // and input_files were sized for this model.
    const childModel = (requestedModel.model ?? parent.inner.model) as ReturnType<ModelRuntime["getModel"]>;
    if (thinking && !THINKING_LEVELS.has(thinking as ThinkingLevel)) {
      throw refusal(`Invalid subagent thinking level: ${thinking}. Use one of: ${VALID_THINKING_LEVELS.join(", ")}`, 400);
    }

    const agentDir = getAgentDir();
    const inheritedParentContext = inheritContext
      ? `The following is the active conversation context from the parent session. Use it only as background for the delegated task:\n${parentContextText(parent)}`
      : undefined;
    const requestedInputFiles = request.inputFiles ?? [];
    // Isolated worktrees check out HEAD in a separate directory, so parent-cwd paths would miss untracked or uncommitted files.
    const taskWithInputs = subagentHasFileReadingTools(profile) && isolation !== "worktree"
      ? appendSubagentInputFileReferences(request.task, loadSubagentInputPaths(parent.cwd, requestedInputFiles))
      : appendSubagentInputFiles(
          request.task,
          loadSubagentInputFiles(parent.cwd, requestedInputFiles, subagentInputByteLimit(childModel)),
        );
    const promptPlan = buildSubagentPromptPlan({
      profileSystemPrompt: profile.systemPrompt,
      tools: profile.tools,
      loadSkills: profile.loadSkills,
      loadExtensions: profile.loadExtensions || mcpServers.length > 0,
      promptMode: profile.promptMode,
      task: taskWithInputs,
      inheritedParentContext,
    });
    const { chatOnly, appendSystemPrompt, delegatedTask } = promptPlan;
    // A model from an extension (agy) only works with it loaded; read-only profiles then rely on its own guidance.
    // `subagentBuiltinExtensionOptions` drops it when `load_extensions` already brings it.
    const modelExtensionPath = chatOnly ? undefined : providerExtensionPath(childModel?.provider ?? "");
    const modelExtension = modelExtensionPath && extensionRef(modelExtensionPath);

    const sessionId = randomUUID();
    const sessionManager = SessionManager.create(
      parent.cwd,
      parent.inner.sessionManager.getSessionDir(),
      { parentSession: parent.sessionFile, id: sessionId },
    );
    const sessionPath = sessionManager.getSessionFile() ?? "";
    const createdAt = new Date().toISOString();
    const metadata: SubagentMetadata = {
      version: 1,
      parentSessionId,
      parentSessionPath: parent.sessionFile,
      parentToolCallId: request.parentToolCallId,
      profile: profile.name,
      description: request.description.trim() || profile.displayName,
      task: request.task,
      runInBackground,
      ...(turnLimit ? { maxTurns: turnLimit } : {}),
      ...(isolation ? { isolation } : {}),
      createdAt,
      resourceSnapshot: {
        version: 1,
        appendSystemPrompt: [...appendSystemPrompt],
        promptMode: profile.promptMode ?? "append",
        ...snapshotTools(profile.tools),
        loadSkills: profile.loadSkills,
        loadExtensions: profile.loadExtensions,
        ...(mcpServers.length > 0 ? { mcpServers: [...mcpServers] } : {}),
        ...(allExtensionTools ? { allExtensionTools: true as const } : {}),
        ...(promptPlan.exactSystemPrompt !== undefined
          ? { exactSystemPrompt: promptPlan.exactSystemPrompt }
          : {}),
      },
    };
    sessionManager.appendCustomEntry(SUBAGENT_META_TYPE, metadata);
    sessionManager.appendSessionInfo(metadata.description);
    sessionManager.appendCustomEntry(SUBAGENT_STATUS_TYPE, { version: 1, status: "queued" });
    persistSessionFile(sessionManager);

    const initialRun: SubagentRunInfo = {
      sessionId,
      sessionPath,
      parentSessionId,
      parentToolCallId: request.parentToolCallId,
      profile: profile.name,
      description: metadata.description,
      task: request.task,
      runInBackground,
      ...(turnLimit ? { maxTurns: turnLimit } : {}),
      ...(isolation ? { isolation } : {}),
      status: "queued",
      createdAt,
    };
    const execution = enqueueSubagentRun(dependencies, {
      parentSessionId,
      waveKey: parentWaveKey(parentSessionId, request.parentContext),
      initialRun,
      manager: sessionManager,
      signal: request.signal,
      runInBackground,
      onUpdate: request.onUpdate,
      execute: async (stored, context) => {
        let isolated: IsolatedWorktree | undefined;
        let currentMetadata = metadata;
        let childWrapper: HostSession | undefined;
        try {
          if (isolation === "worktree") isolated = await createIsolatedWorktree(parent.cwd, sessionId);
          const childCwd = isolated?.workPath ?? parent.cwd;
          if (isolated) {
            context.manager = SessionManager.open(sessionPath, dirname(sessionPath), childCwd);
            currentMetadata = { ...metadata, worktreePath: isolated.path, worktreeBranch: isolated.branch };
            context.manager.appendCustomEntry(SUBAGENT_META_TYPE, currentMetadata);
            stored.run = { ...stored.run, worktreePath: isolated.path, worktreeBranch: isolated.branch };
            request.onUpdate?.(stored.run);
          }
          // Resources resolve exactly as for the parent's directory (settings, project
          // overrides, trust); only the tools work in childCwd. An isolated worktree in
          // tmpdir has neither the untracked .pi/settings.json nor a trust decision.
          const configCwd = parent.cwd;
          const settingsManager = SettingsManager.create(configCwd, agentDir, {
            projectTrusted: getProjectTrustStatus(configCwd, agentDir).trusted,
          });
          if (!chatOnly) initTheme();
          const builtins = await subagentBuiltinExtensionOptions(
            { tools: profile.tools, loadExtensions: profile.loadExtensions, mcpServers, ...(modelExtension ? { providerExtensions: [modelExtension] } : {}) },
            configCwd,
            agentDir,
            settingsManager,
          );
          const bash = new BashSupervisor();
          const services = await createAgentSessionServices({
            cwd: configCwd,
            agentDir,
            modelRuntime: parentModelRuntime,
            settingsManager,
            resourceLoaderOptions: {
              noExtensions: !profile.loadExtensions,
              noSkills: !profile.loadSkills,
              noPromptTemplates: true,
              noThemes: true,
              ...subagentPromptLoaderOptions(promptPlan, childCwd, configCwd, agentDir, isolated?.path),
              additionalExtensionPaths: builtins.additionalExtensionPaths,
              extensionFactories: [
                ...builtins.extensionFactories,
                bash.handlers,
                ...(promptPlan.exactSystemPrompt !== undefined
                  ? [createExactSystemPromptExtension(promptPlan.exactSystemPrompt)]
                  : [{ name: "frozen-project-context", factory: freezeProjectContext, hidden: true }]),
              ],
            },
            ...((profile.loadExtensions || profile.loadSkills || builtins.extensionFactories.length > 0 || builtins.additionalExtensionPaths.length > 0)
              ? { resourceLoaderReloadOptions: projectTrustReloadOptions(configCwd, agentDir) }
              : {}),
          });
          const extensionToolNames = profile.loadExtensions
            ? selectSubagentExtensionTools(
                // pi's built-ins are granted by `mcp_servers`/`tools:` alone; MCP switches codemode/tool_search on itself.
                services.resourceLoader.getExtensions().extensions.filter((extension) => !extension.path.startsWith(BUILTIN_EXTENSION_PREFIX)),
                profile.extensionTools?.length ? profile.extensionTools : ["ext:*"],
                profile.disallowedExtensionTools,
              )
            : [];
          // Refs that passed validation; their tools still answer to the profile's deny rules.
          const providerExtensions = builtins.providerExtensions;
          const providerPaths = providerExtensions.map((ref) => (ref === AGY_EXTENSION_REF ? AGY_EXTENSION_PATH : ref));
          const providerExtensionTools = providerPaths.length === 0 ? [] : selectSubagentExtensionTools(
            services.resourceLoader.getExtensions().extensions.filter((extension) => providerPaths.some((path) => samePath(path, extension.path))),
            ["ext:*"],
            profile.disallowedExtensionTools,
          );
          const activeTools = resolveShellTools(
            withSubagentExtensionTools(profile.tools, [...extensionToolNames, ...providerExtensionTools]),
            settingsManager.getDefaultTools(),
          );
          const runtimeMetadata: SubagentMetadata = {
            ...currentMetadata,
            resourceSnapshot: {
              ...currentMetadata.resourceSnapshot,
              ...snapshotTools(activeTools.filter((tool) => !providerExtensionTools.includes(tool))),
              ...(providerExtensions.length > 0 ? { providerExtensions, providerExtensionTools } : {}),
            },
          };
          context.manager.appendCustomEntry(SUBAGENT_META_TYPE, runtimeMetadata);
          currentMetadata = runtimeMetadata;
          const { session: inner } = await createAgentSessionFromServices({
            services: { ...services, cwd: childCwd },
            sessionManager: context.manager,
            model: childModel,
            ...(thinking ? { thinkingLevel: thinking as ThinkingLevel } : {}),
            ...subagentToolOptions({ tools: activeTools, allExtensionTools }),
            customTools: createSubagentShellTools(childCwd, settingsManager, bash, services.resourceLoader.getExtensions().extensions),
          });
          dependencies.registerSession(inner, { chatOnly, bash });
          childWrapper = dependencies.getSession(sessionId);
          await childWrapper?.waitUntilReady();
          if (stored.abortRequested) {
            const cleanup = isolated ? await cleanupIsolatedWorktree(parent.cwd, isolated, metadata.description) : undefined;
            isolated = undefined;
            const result = abortedRun(stored.run);
            return cleanup ? applyWorktreeCleanup(context.manager, currentMetadata, result, cleanup) : result;
          }
          let result = await runPreparedSubagent(stored, context, inner, request, delegatedTask, turnLimit, () => {
            // A hidden next-turn message carries skills the child might skip in the system prompt.
            const skillCatalog = profile.loadSkills ? subagentSkillCatalogMessage(inner) : undefined;
            if (skillCatalog) return inner.sendCustomMessage({ customType: SUBAGENT_SKILL_CATALOG_TYPE, content: skillCatalog, display: false }, { deliverAs: "nextTurn" });
          }, inner.sessionFile ?? sessionPath);
          if (isolated) {
            const cleanup = await cleanupIsolatedWorktree(parent.cwd, isolated, metadata.description);
            isolated = undefined;
            result = applyWorktreeCleanup(context.manager, currentMetadata, result, cleanup);
          }
          return result;
        } catch (error) {
          if (childWrapper?.isAlive()) await childWrapper.shutdown();
          if (isolated) {
            const cleanup = await cleanupIsolatedWorktree(parent.cwd, isolated, metadata.description);
            stored.run = applyWorktreeCleanup(context.manager, currentMetadata, stored.run, cleanup);
          }
          throw error;
        }
      },
    });
    return execution;
  }

  function alreadyRunning() {
    return refusal("Subagent is already running or queued. Use steer_subagent once running, or get_subagent_result with wait=true to wait for completion.", 409);
  }

  async function resume(request: ResumeSubagentRequest): Promise<SubagentExecution> {
    const parentSessionId = request.parentContext.sessionManager.getSessionId();
    const existing = await get(request.sessionId);
    if (!existing) {
      const entries = request.parentContext.sessionManager.getEntries() as unknown as SessionEntry[];
      throw refusal(subagentNotFoundMessage(entries, request.sessionId), 404);
    }
    if (existing.parentSessionId !== parentSessionId) throw refusal("Subagent does not belong to this parent session", 400);
    if (isActiveSubagent(existing)) throw alreadyRunning();
    const parent = dependencies.getSession(parentSessionId);
    if (!parent?.isAlive()) throw refusal("Parent session is no longer available", 409);
    await assertSubagentsEnabled(parent.cwd);
    if (dependencies.isSessionFileMutationReserved?.(request.sessionId)) {
      throw refusal("Session file is being modified", 409);
    }
    let sessionPath = existing.sessionPath || await dependencies.resolveSessionPath(request.sessionId);
    if (!sessionPath || !existsSync(sessionPath)) {
      sessionPath = await dependencies.resolveSessionPath(request.sessionId) || "";
    }
    if (!sessionPath || !existsSync(sessionPath)) throw refusal(`Subagent session file not found: ${request.sessionId}`, 404);
    let wrapper = dependencies.getSession(request.sessionId);
    if (wrapper?.isClosing()) wrapper = undefined;
    if (wrapper?.isAlive() && wrapper.isRunning()) throw alreadyRunning();

    const runInBackground = request.runInBackground ?? existing.runInBackground;
    const maxTurns = existing.maxTurns;
    const isolation = existing.isolation;
    const description = request.description.trim();
    const initialRun: SubagentRunInfo = {
      ...existing,
      resumed: true,
      parentToolCallId: request.parentToolCallId,
      task: request.task,
      description: description || existing.description,
      runInBackground,
      ...(maxTurns ? { maxTurns } : {}),
      ...(isolation ? { isolation } : {}),
      status: "queued",
      completedAt: undefined,
      wrappedAtTurnLimit: undefined,
      result: undefined,
      error: undefined,
      worktreePath: undefined,
      worktreeBranch: undefined,
      worktreeCleanup: undefined,
      worktreeCleanupError: undefined,
    };
    const claims = getSubagentResumeClaims();
    if (claims.has(request.sessionId) || getSubagentRuns().has(request.sessionId)) {
      throw alreadyRunning();
    }
    claims.add(request.sessionId);
    try {
      const manager = wrapper?.isAlive() && !wrapper.isClosing()
        ? wrapper.inner.sessionManager
        : SessionManager.open(sessionPath, dirname(sessionPath));
      const entries = manager.getEntries() as unknown as SessionEntry[];
      const metadata = readSubagentMetadata(entries);
      if (!metadata) throw new Error(`Subagent metadata not found: ${request.sessionId}`);
      const parentModelRuntime = parent.inner.modelRuntime as unknown as ModelRuntime;
      const readOnlyParent = isReadOnlyParent(request.parentContext, parent);
      const readOnlyRefusal = 'This read-only session cannot resume a write-capable subagent. Start a read-only profile such as "explore" instead.';
      if (readOnlyParent) {
        if (isolation === "worktree") throw refusal(READ_ONLY_WORKTREE_REFUSAL, 409);
        const resources = readSubagentSessionResources(entries);
        const liveWrapper = wrapper?.isAlive() && !wrapper.isClosing() ? wrapper : undefined;
        if (liveWrapper && hasUnsafeReadOnlyDelegation({ tools: liveWrapper.inner.getActiveToolNames() })) {
          throw refusal(readOnlyRefusal, 409);
        }
        // Check snapshot scope cheaply before queueing (cold reopen stays inside queue ownership below).
        if (!resources || hasUnsafeReadOnlyDelegation({
          tools: [...resources.tools, ...(resources.providerExtensionTools ?? [])],
          mcpServers: resources.mcpServers,
          loadExtensions: resources.loadExtensions,
        })) {
          throw refusal(readOnlyRefusal, 409);
        }
      }
      const resumedMetadata: SubagentMetadata = {
        ...metadata,
        parentToolCallId: request.parentToolCallId,
        task: request.task,
        description: initialRun.description,
        runInBackground,
        ...(maxTurns ? { maxTurns } : {}),
        ...(isolation ? { isolation } : {}),
      };
      delete resumedMetadata.worktreePath;
      delete resumedMetadata.worktreeBranch;
      manager.appendCustomEntry(SUBAGENT_META_TYPE, resumedMetadata);
      manager.appendCustomEntry(SUBAGENT_STATUS_TYPE, { version: 1, status: "queued" });
      // Result lookup by session ID now points at the new run, not the unread report.
      // Include reserved reports: a failed handoff puts those same objects back in the wave.
      const reserved = getSubagentDeliveries().get(parentSessionId) ?? [];
      for (const previous of [...pendingParentNotificationRuns(parentSessionId), ...reserved]) {
        if (previous.sessionId === request.sessionId) previous.superseded = true;
      }
      return enqueueSubagentRun(dependencies, {
        parentSessionId,
        waveKey: parentWaveKey(parentSessionId, request.parentContext),
        initialRun,
        manager,
        signal: request.signal,
        runInBackground,
        onUpdate: request.onUpdate,
        execute: async (stored, context) => {
          let isolated: IsolatedWorktree | undefined;
          let currentMetadata = resumedMetadata;
          let reopened = false;
          try {
            if (isolation === "worktree") {
              isolated = await createIsolatedWorktree(parent.cwd, request.sessionId);
              currentMetadata = { ...resumedMetadata, worktreePath: isolated.path, worktreeBranch: isolated.branch };
              context.manager.appendCustomEntry(SUBAGENT_META_TYPE, currentMetadata);
              stored.run = { ...stored.run, worktreePath: isolated.path, worktreeBranch: isolated.branch };
              request.onUpdate?.(stored.run);
              if (wrapper?.isAlive() && !wrapper.isClosing()) {
                await wrapper.shutdown();
              }
              wrapper = undefined;
            }
            if (!wrapper?.isAlive() || wrapper.isClosing()) {
              if (!dependencies.reopenSession) throw refusal("Subagent session is no longer available", 409);
              wrapper = await dependencies.reopenSession(
                request.sessionId,
                sessionPath,
                isolated?.workPath,
                parentModelRuntime,
              );
              reopened = true;
            }
            if (!wrapper.isAlive()) throw refusal("Subagent session is no longer available", 409);
            await wrapper.waitUntilReady();
            if (readOnlyParent && hasUnsafeReadOnlyDelegation({ tools: wrapper.inner.getActiveToolNames() })) {
              throw refusal(readOnlyRefusal, 409);
            }
            context.manager = wrapper.inner.sessionManager;
            // As AgentSessionWrapper's prompt check: tools would fail there and write would recreate the folder.
            // Isolated runs just got a fresh worktree.
            if (!isolated && !existsSync(wrapper.cwd)) {
              throw refusal(`Subagent directory does not exist: ${wrapper.cwd}. Restore it or start a new subagent.`, 409);
            }
            if (isolated) {
              context.manager.appendCustomEntry(SUBAGENT_META_TYPE, currentMetadata);
            }
            if (stored.abortRequested) {
              const cleanup = isolated ? await cleanupIsolatedWorktree(parent.cwd, isolated, resumedMetadata.description) : undefined;
              isolated = undefined;
              const result = abortedRun(stored.run);
              return cleanup ? applyWorktreeCleanup(context.manager, currentMetadata, result, cleanup) : result;
            }
            if (description && description !== context.manager.getSessionName()) wrapper.inner.setSessionName(description);
            let result = await runPreparedSubagent(stored, context, wrapper.inner, request, request.task, maxTurns);
            if (isolated) {
              const cleanup = await cleanupIsolatedWorktree(parent.cwd, isolated, resumedMetadata.description);
              isolated = undefined;
              result = applyWorktreeCleanup(context.manager, currentMetadata, result, cleanup);
            }
            return result;
          } catch (error) {
            if (reopened && wrapper?.isAlive()) await wrapper.shutdown();
            if (isolated) {
              const cleanup = await cleanupIsolatedWorktree(parent.cwd, isolated, resumedMetadata.description);
              stored.run = applyWorktreeCleanup(context.manager, currentMetadata, stored.run, cleanup);
            }
            throw error;
          }
        },
      });
    } finally {
      claims.delete(request.sessionId);
    }
  }

  async function get(sessionId: string): Promise<SubagentRunInfo | null> {
    const stored = getSubagentRuns().get(sessionId);
    if (stored) return stored.run;
    const wrapper = dependencies.getSession(sessionId);
    if (wrapper?.isAlive()) {
      const run = readSubagentRun(
        wrapper.inner.sessionManager.getEntries() as unknown as SessionEntry[],
        sessionId,
        wrapper.sessionFile,
      );
      if (run && wrapper.isRunning()) return { ...run, status: "running" };
      // A live manager already has the full history, including subagent metadata.
      // Keep the disk fallback during shutdown, when this wrapper is being retired.
      if (run || !wrapper.isClosing()) return run;
    }
    const sessionPath = await dependencies.resolveSessionPath(sessionId);
    if (!sessionPath || !existsSync(sessionPath)) return null;
    const manager = dependencies.openSessionForRead
      ? dependencies.openSessionForRead(sessionPath)
      : SessionManager.open(sessionPath);
    return readSubagentRun(manager.getEntries() as unknown as SessionEntry[], sessionId, sessionPath);
  }

  async function getForParent(parentSessionId: string, sessionId: string): Promise<SubagentRunInfo | null> {
    const run = await get(sessionId);
    if (run && run.parentSessionId !== parentSessionId) {
      throw refusal("Subagent does not belong to this parent session", 400);
    }
    return run;
  }

  async function steer(sessionId: string, message: string): Promise<void> {
    const wrapper = dependencies.getSession(sessionId);
    if (!wrapper?.isAlive() || !wrapper.isRunning()) throw refusal("Subagent is not running", 409);
    if (getSubagentRuns().get(sessionId)?.turnLimitReached) {
      throw refusal("Subagent reached its turn limit and is stopping; resume it to continue", 409);
    }
    if (!message.trim()) throw refusal("Steering message is required", 400);
    await wrapper.inner.steer(message.trim());
  }

  async function steerForParent(parentSessionId: string, sessionId: string, message: string): Promise<SubagentRunInfo | undefined> {
    const run = await getForParent(parentSessionId, sessionId);
    if (!run) {
      const entries = dependencies.getSession(parentSessionId)?.inner.sessionManager.getEntries() ?? [];
      throw refusal(subagentNotFoundMessage(entries as unknown as SessionEntry[], sessionId), 404);
    }
    if (!message.trim()) throw refusal("Steering message is required", 400);
    if (run.status === "queued") {
      throw refusal(`Subagent ${sessionId} is queued and has not started, so the message was not delivered. Steer it after it starts running.`, 409);
    }
    if (!isActiveSubagent(run)) return run;
    try {
      await steer(sessionId, message);
    } catch (error) {
      // It may have finished during dispatch. Never consume a later resume's report.
      const latest = await getForParent(parentSessionId, sessionId);
      if (latest && latest.parentToolCallId === run.parentToolCallId && !isActiveSubagent(latest)) return latest;
      throw error;
    }
    return undefined;
  }

  async function abort(sessionId: string): Promise<void> {
    const stored = getSubagentRuns().get(sessionId);
    if (stored) {
      stored.abortRequested = true;
      if (stored.run.status === "queued") {
        if (!stored.cancelQueued?.()) throw refusal("Subagent is no longer queued", 409);
        return;
      }
      const wrapper = dependencies.getSession(sessionId);
      if (wrapper?.isAlive() && wrapper.isRunning()) await wrapper.inner.abort();
      return;
    }
    const wrapper = dependencies.getSession(sessionId);
    if (!wrapper?.isAlive() || !wrapper.isRunning()) throw refusal("Subagent is not running", 409);
    await wrapper.inner.abort();
  }

  async function abortForParent(parentSessionId: string, sessionId: string): Promise<{ run: SubagentRunInfo; alreadySettled: boolean }> {
    const run = await getForParent(parentSessionId, sessionId);
    if (!run) {
      const entries = dependencies.getSession(parentSessionId)?.inner.sessionManager.getEntries() ?? [];
      throw refusal(subagentNotFoundMessage(entries as unknown as SessionEntry[], sessionId), 404);
    }
    if (!isActiveSubagent(run)) return { run, alreadySettled: true };
    const completion = getSubagentRuns().get(sessionId)?.completion;
    // The SDK's abort() waits for the child to go idle, so the deadline covers the stop itself too.
    const stop = (async () => {
      await abort(sessionId);
      return completion ? completion.catch(() => undefined) : undefined;
    })();
    stop.catch(() => undefined); // a rejection after the deadline has nobody waiting for it
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const settled = await Promise.race([
        stop,
        new Promise<undefined>((resolve) => { timer = setTimeout(() => resolve(undefined), dependencies.abortSettleWaitMs ?? ABORT_SETTLE_WAIT_MS); }),
      ]);
      if (settled) return { run: settled, alreadySettled: false };
    } catch (error) {
      // It may have settled between the read and the stop; only a still-active run is a failure.
      const current = await get(sessionId);
      if (current && !isActiveSubagent(current)) return { run: current, alreadySettled: false };
      throw error;
    } finally {
      clearTimeout(timer);
    }
    return { run: await get(sessionId) ?? run, alreadySettled: false };
  }

  async function sendUiMessage(sessionId: string, message: string): Promise<{
    action: "steered" | "resumed";
    run: SubagentRunInfo;
  }> {
    const task = message.trim();
    if (!task) throw refusal("Subagent message is required", 400);
    const existing = await get(sessionId);
    if (!existing) throw refusal(`Subagent not found: ${sessionId}`, 404);
    if (existing.status === "queued") throw refusal("Subagent is queued", 409);
    if (existing.status === "starting" || existing.status === "running") {
      await steer(sessionId, task);
      return { action: "steered", run: existing };
    }

    let parent = dependencies.getSession(existing.parentSessionId);
    if (!parent?.isAlive() || parent.isClosing()) {
      const parentPath = await dependencies.resolveSessionPath(existing.parentSessionId);
      if (!parentPath || !dependencies.reopenSession) {
        throw refusal("Parent session is no longer available", 409);
      }
      parent = await dependencies.reopenSession(existing.parentSessionId, parentPath);
    }
    await parent.waitUntilReady();
    const execution = await resume({
      parentContext: { sessionManager: parent.inner.sessionManager },
      parentToolCallId: `ui:${randomUUID()}`,
      sessionId,
      task,
      description: "",
      runInBackground: true,
    });
    return { action: "resumed", run: execution.run };
  }

  return {
    extensionRuntime: {
      start,
      resume,
      get: getForParent,
      steer: steerForParent,
      abort: abortForParent,
      consume: consumePendingSubagentResult,
    },
    get,
    wait: async (sessionId) => getSubagentRuns().get(sessionId)?.completion ?? get(sessionId),
    steer,
    abort,
    sendUiMessage,
    flushParentNotifications: (parentSessionId) => flushParentNotifications(dependencies, parentSessionId),
    onParentEvent,
  };
}
