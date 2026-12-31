import { getGlobalSingleton } from "./server-singleton";
import { EXTENSION_REPORTED_CODE } from "./agent-client";
import { assertAppNotUpdating } from "./app-update";
import type { ThinkingLevel } from "@earendil-works/pi-agent-core";
import { createAgentSessionFromServices, createAgentSessionServices, getAgentDir, getPackageDir, initTheme, loadProjectContextFiles, SessionManager, SettingsManager, Theme, type ModelRuntime } from "@earendil-works/pi-coding-agent";
import { KeybindingsManager as TuiKeybindingsManager, TUI_KEYBINDINGS } from "@earendil-works/pi-tui";
import { createHash, randomUUID } from "crypto";
import { collectExtensionIssues, type ExtensionIssue } from "./extension-diagnostics";
import { computeLiveSessionTotalActiveMs } from "./session-timing";
import { refusal } from "./errors";
import { cwdMissingError } from "./missing-cwd";
import { existsSync, mkdirSync, realpathSync, writeFileSync } from "fs";
import { dirname, join, resolve } from "path";
import { pathToFileURL } from "url";
import { isDeepStrictEqual } from "util";
import { isBase64ImageWithinLimits, validateAgentImages } from "./image-attachments";
import { parseQueuedDeliverySnapshot, snapshotAgentQueuedMessages, stampQueuedMessagesOnDelivery } from "./queued-messages";
import { invalidateModelsCache } from "./models-cache";
import { isBlockingExtensionUiRequest } from "./browser-notifications";
import { truncateStatusReason } from "./session-status";
import { THINKING_LEVELS as VALID_THINKING_LEVELS } from "./thinking-levels";
import { resolveVisibleModels, selectInitialModelScope } from "./model-scope";
import {
  createProjectCommandBashExtension,
  createProjectCommandBashOperations,
  createProjectCommandPowerShellExtension,
  preferUserShellExtensions,
} from "./project-command-env";
import { cacheSessionPath, getLatestModelChange, invalidateSessionListCache, invalidateSessionPathCache, openSessionForRead, probeLatestEntryId, resolveSessionPath, takeCachedSessionForRpc } from "./session-reader";
import { forkLeafWithSettings, forkSessionBefore, forkSessionBranch, getForkLeafId, SessionForkError, sessionTitleSource, writeSessionCopy } from "./session-fork";
import { isAbortedAssistantError } from "./message-display";
import { getSessionDisplayTitle, getSessionFirstMessagePreview } from "./session-display-title";
import { computeSessionStats } from "./session-stats";
import { TimingRecorder } from "./model-timing";
import { StreamingToolInput, type BashOutputEvent } from "./agent-event-wire";
import { getProjectTrustStatus, projectTrustReloadOptions } from "./project-trust";
import { persistExplicitStartupPreferences, rememberModelThinkingLevel, type StartupSelection } from "./startup-preferences";
import { notifySessionComplete } from "./web-push";
import { hasActiveSessionLivenessProvider } from "./session-liveness";
import { expandMultiSkillCommand } from "./skill-expansion";
import type { SlashCommandInfo } from "@earendil-works/pi-coding-agent";
import type { AgentSessionLike, ExtensionUiContextLike, NavigateTreeOptions } from "./pi-types";
import { getModelToolEntries } from "./tool-declarations";
import type {
  ExtensionUiRequest,
  ExtensionUiResponse,
  SessionContext,
  SessionEntry,
  SessionInfo,
  SessionMessageEntry,
} from "./types";
import { stripAnsi } from "./ansi";
import { createHeadlessCustomUiTui, DEFAULT_CUSTOM_UI_COLUMNS } from "./custom-ui-terminal";
import {
  createSubagentExtension,
  preferPiWebSubagentExtension,
} from "./subagent-extension";
import {
  listSubagentProfiles,
  readSubagentMetadata,
  readSubagentRun,
  readSubagentSessionResources,
  subagentToolOptions,
  subagentUsesBuiltinExtensions,
  SUBAGENT_CONTROL_TOOL_NAMES,
} from "./subagents";
import { subagentBuiltinExtensionOptions } from "./subagent-builtin-extensions";
import { subagentPromptLoaderOptions } from "./subagent-prompt";
import { createSubagentBridge, createSubagentBridgeV2, installSubagentBridge } from "./subagent-bridge";
import { createSubagentController, createSubagentShellTools, getActiveSubagentRuns, hasUnsettledSubagents, isSubagentQueued, SUBAGENT_NOTIFICATION_TYPE, type SubagentController } from "./subagent-runtime";
import { isSubagentsEnabledForProject } from "./subagent-settings";
import { resolveProject } from "./worktree";
import { resolveShellTools } from "./powershell-settings";
import { readOnlyToolGuard } from "./read-only-tool-guard";
import { sideChatParentId, sideChatToolGuard } from "./side-chat";
import { freezeProjectContext } from "./frozen-project-context";
import { createBuiltinExtensions } from "./builtin-extensions";
import { contextFilesSystemPrompt, createExactSystemPromptExtension } from "./chat-only";
import { createImageGenerationExtension, reservePiWebImageTool } from "./image-generation-extension";
import { recordProviderExtensions } from "./provider-extensions";
import { agyExtensionPaths } from "./agy";
import { createRoutineToolExtension } from "./routine-tool-extension";
import { foldRoutineMarks, routineMarksInfo, type RoutineMarks } from "./routine-run-entry";
import { IMAGE_ABORT_COMMAND, IMAGE_DIRECT_COMMAND, IMAGE_RESULT_TYPE, MAX_REFERENCE_IMAGES } from "./image-generation";
import { executeImageGeneration, generatedImagePreview, parseImageGenerationRequest, saveSourceImage } from "./image-generation-runtime";
import { retryStreamDrops } from "./retry-stream-drops";
import { ROUTINE_RUN_END_ENTRY_TYPE, ROUTINE_RUN_ENTRY_TYPE, type RoutineRunTag } from "./routine-run-entry";
import { applyAnthropicCacheTtlToSession, loadRuntimeStreamMarker } from "./prompt-cache-settings";
import { BashSupervisor } from "./bash-supervision";
import type { CacheKeepalive } from "./cache-keepalive";
import {
  appendClearedSessionToolSelection,
  appendSessionToolSelection,
  readSessionToolSelection,
  validateSessionToolSelection,
} from "./session-tool-selection";

// Types

export interface AgentEvent {
  type: string;
  [key: string]: unknown;
}

type EventListener = (event: AgentEvent) => void;
type PromptImage = { type: "image"; data: string; mimeType: string };
type EventSubscription = {
  listener: EventListener;
  keepAlive: boolean;
};
type AgentRunCompleteListener = (sessionId: string, failed: boolean) => void;
type AgentRunCompletionGate = (sessionId: string) => boolean;

type PendingUiResponse = {
  resolve: (response: ExtensionUiResponse) => void;
  cancel: () => void;
};

type CustomUiComponent = {
  render: (width: number) => readonly string[];
  handleInput?: (data: string) => void;
  dispose?: () => void;
  invalidate?: () => void;
};

type ActiveCustomUi = {
  component: CustomUiComponent;
  width: number;
  resolve: (value: unknown) => void;
  settled: boolean;
};

type ExtensionUiRequestBody = Record<string, unknown> & {
  method: ExtensionUiRequest["method"];
  timeout?: number;
  expiresAt?: number;
};

type ExtensionCommandContextActionsLike = {
  waitForIdle: () => Promise<void>;
  newSession: () => Promise<{ cancelled: boolean }>;
  fork: () => Promise<{ cancelled: boolean }>;
  navigateTree: (targetId: string, options?: NavigateTreeOptions) => Promise<{ cancelled: boolean }>;
  switchSession: () => Promise<{ cancelled: boolean }>;
  reload: () => Promise<void>;
};

type AgentSessionWrapperOptions = {
  chatOnly?: boolean;
  getExactSystemPrompt?: () => string;
  beforeAgentRunComplete?: AgentRunCompletionGate;
  onSubagentParentEvent?: SubagentController["onParentEvent"];
  onAgentRunComplete?: AgentRunCompleteListener;
  suppressCompletionNotifications?: boolean;
  finishStartup?: () => Promise<void>;
  startupSelection?: StartupSelection;
  cacheKeepalive?: CacheKeepalive;
  bash?: BashSupervisor;
};

const IDLE_RESET_EVENT_TYPES = new Set([
  "agent_end",
  "agent_settled",
  "auto_compaction_end",
  "compaction_end",
]);

const DEFAULT_SESSION_IDLE_TIMEOUT_MS = 10 * 60 * 1000;

/**
 * Resolves the PI_WEB_IDLE_TIMEOUT_MS environment variable into a session idle
 * timeout in milliseconds. An unset/blank value returns the 10-minute default,
 * `0` disables idle shutdown, and positive values up to Node's timer limit
 * (2147483647 ms) are used as-is. Invalid or out-of-range values fall back to
 * the default with a console warning.
 */
export function resolveSessionIdleTimeoutMs(
  rawValue: string | undefined = process.env.PI_WEB_IDLE_TIMEOUT_MS,
): number {
  if (rawValue !== undefined && rawValue.trim() !== "") {
    const parsed = Number(rawValue);
    if (Number.isFinite(parsed) && parsed >= 0 && parsed <= 2_147_483_647) return parsed;
    console.warn(`[pi-web] invalid PI_WEB_IDLE_TIMEOUT_MS "${rawValue}", falling back to 10 minutes`);
  }
  return DEFAULT_SESSION_IDLE_TIMEOUT_MS;
}

const SESSION_IDLE_TIMEOUT_MS = resolveSessionIdleTimeoutMs();

const SESSION_REPLACEMENT_COMMAND_TYPES = new Set(["fork", "clone"]);
const COMMANDS_ALLOWED_DURING_SESSION_REPLACEMENT = new Set([
  "get_state",
  "get_session_stats",
  "get_last_assistant_text",
  "get_tools",
  "get_commands",
  "get_argument_completions",
  "extension_ui_response",
  "extension_ui_input",
]);

// Reads, cancellations and dialog answers (which unblock startup).
const COMMANDS_BEFORE_READY = new Set([
  "get_state", "get_commands", "get_argument_completions", "get_tools", "get_session_stats", "get_last_assistant_text", "get_cache_keepalive",
  "abort", "abort_bash", "abort_compaction", "extension_ui_response", "extension_ui_input",
]);

const RUN_COMMANDS = new Set(["prompt", "steer", "follow_up", "compact", IMAGE_DIRECT_COMMAND]);

export interface RpcSessionStartOptions {
  /** Internal carry-over when a dialog interrupted startup before model/thinking recovery. */
  startupSelection?: StartupSelection;
  toolNames?: string[];
  initialModel?: { provider: string; modelId: string };
  allowInitialModelFallback?: boolean;
  thinkingLevel?: ThinkingLevel;
  cwdOverride?: string;
  parentModelRuntime?: ModelRuntime;
  /** False keeps an explicit model/thinking choice session-local (routines must not rewrite user defaults). */
  persistStartupPreferences?: boolean;
}

const EXTENSION_MODE = "tui" as const;
const MAX_UNDELIVERED_NOTICES = 10;
const UNDELIVERED_NOTICE_MAX_AGE_MS = 2 * 60_000;

const CODING_TOOL_NAMES = ["read", "bash", "powershell", "edit", "write", "grep", "find", "ls"];
// Pi SDK's built-in selection when `defaultTools` is unset.
const PI_DEFAULT_TOOL_NAMES = ["read", "bash", "edit", "write"];
const THINKING_LEVEL_NAMES = new Set<ThinkingLevel>(VALID_THINKING_LEVELS);
// pi's DEFAULT_THINKING_LEVEL (not exported by the SDK); /api/models reports the same.
const DEFAULT_THINKING_LEVEL: ThinkingLevel = "medium";
const isThinkingLevel = (value: unknown): value is ThinkingLevel => THINKING_LEVEL_NAMES.has(value as ThinkingLevel);

class ExtensionTheme extends Theme {
  constructor() {
    super(
      { muted: "", text: "", thinkingXhigh: "", searchMatchText: "" } as ConstructorParameters<typeof Theme>[0],
      { selectedBg: "" } as ConstructorParameters<typeof Theme>[1],
      "truecolor",
    );
  }
}

// custom() keeps the historical unstyled theme so overlay dialogs stay unchanged.
class PlainTextTheme extends ExtensionTheme {
  override fg(...[, text]: Parameters<Theme["fg"]>): string { return text; }
  override bg(...[, text]: Parameters<Theme["bg"]>): string { return text; }
  override bold(text: string): string { return text; }
  override italic(text: string): string { return text; }
  override underline(text: string): string { return text; }
  override inverse(text: string): string { return text; }
  override strikethrough(text: string): string { return text; }
  override getFgAnsi(): string { return ""; }
  override getBgAnsi(): string { return ""; }
  override getThinkingBorderColor(): (text: string) => string {
    return (text) => text;
  }
  override getBashModeBorderColor(): (text: string) => string { return (text) => text; }
}

const PLAIN_TEXT_THEME = new PlainTextTheme();
const CUSTOM_UI_KEYBINDINGS = new TuiKeybindingsManager(TUI_KEYBINDINGS);

const WEB_THEME_FG = new Map<string, number>([["accent", 34], ["success", 32], ["error", 31], ["warning", 33], ["muted", 90], ["dim", 90]]);

class WebExtensionTheme extends ExtensionTheme {
  override fg(color: Parameters<Theme["fg"]>[0], text: string): string {
    return `${this.getFgAnsi(color)}${text}\x1b[39m`;
  }
  override bg(color: Parameters<Theme["bg"]>[0], text: string): string {
    return `${this.getBgAnsi(color)}${text}\x1b[49m`;
  }
  override bold(text: string): string { return `\x1b[1m${text}\x1b[22m`; }
  override italic(text: string): string { return `\x1b[3m${text}\x1b[23m`; }
  override underline(text: string): string { return `\x1b[4m${text}\x1b[24m`; }
  override strikethrough(text: string): string { return `\x1b[9m${text}\x1b[29m`; }
  override getFgAnsi(color: Parameters<Theme["fg"]>[0]): string {
    return `\x1b[${WEB_THEME_FG.get(color) ?? 39}m`;
  }
  override getBgAnsi(color: Parameters<Theme["bg"]>[0]): string {
    return color === "selectedBg" ? "\x1b[100m" : "\x1b[49m";
  }
}

const WEB_EXTENSION_THEME = new WebExtensionTheme();

const SESSION_SHUTDOWN_DEADLINE_MS = 5_000;

/** Closing an MCP connection has no upper bound (HTTP close, a token refresh), so shutdown handlers get one. */
async function withShutdownDeadline(work: unknown, phase = "session_shutdown"): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<void>((resolve) => {
    timer = setTimeout(() => {
      console.error(`[pi-web] ${phase} handlers still running after ${SESSION_SHUTDOWN_DEADLINE_MS} ms; disposing anyway`);
      resolve();
    }, SESSION_SHUTDOWN_DEADLINE_MS);
    timer.unref?.();
  });
  try {
    await Promise.race([work, deadline]);
  } finally {
    clearTimeout(timer);
  }
}

const SESSION_TOOL_NAMES = new Set<string>(["codemode", "tool_search", ...SUBAGENT_CONTROL_TOOL_NAMES]);

function withExtensionTools(
  session: AgentSessionLike,
  toolNames: string[],
  carry = session.getActiveToolNames(),
): string[] {
  if (toolNames.length === 0) return [];

  const codingToolNames = new Set(CODING_TOOL_NAMES);
  const selectedToolNames = resolveShellTools(toolNames, session.settingsManager.getDefaultTools());
  // Tool order is prompt input: keep the carried order (the pi CLI's, or what pi restored for a branch)
  // and append newly selected built-ins. Regrouping built-ins first rewrote the prompt's tool list
  // and missed the provider cache on the first turn after switching between pi and Pi Web.
  const carried = carry.filter((name) => !codingToolNames.has(name) || selectedToolNames.includes(name));
  return [...new Set([...carried, ...selectedToolNames])];
}

/**
 * Configured sessions: built-ins follow `defaultTools`, extension tools stay as activated.
 * Pi Web's host `bash` is registered as an extension tool, so the SDK activates it
 * regardless of `defaultTools`; it is judged here by name like the built-in it replaces.
 */
export function withConfiguredBuiltInTools(
  activeToolNames: readonly string[],
  defaultTools: readonly string[] | undefined,
): string[] {
  const codingToolNames = new Set(CODING_TOOL_NAMES);
  const allowed = new Set(resolveShellTools(defaultTools ?? PI_DEFAULT_TOOL_NAMES, defaultTools));
  return activeToolNames.filter((name) => !codingToolNames.has(name) || allowed.has(name));
}

// AgentSessionWrapper
// Wraps AgentSession with the same interface the rest of the app expects

type CompactionQueuedPrompt = {
  command: Record<string, unknown>;
  settle: () => void;
  notifyDone: boolean;
  flushing?: boolean;
};

export class AgentSessionWrapper {
  private subscriptions: EventSubscription[] = [];
  private activeToolEvents = new Map<string, { start: AgentEvent; startedAt: number; update?: AgentEvent }>();
  private bashOutput: { event: BashOutputEvent; timer: ReturnType<typeof setTimeout> | null } | null = null;
  private lastBashOutputStartedAt = 0;
  private readonly timing = new TimingRecorder();
  private readonly streamingToolInput = new StreamingToolInput();
  private closeListeners = new Set<() => void>();
  private pendingUiResponses = new Map<string, PendingUiResponse>();
  private pendingUiRequests = new Map<string, AgentEvent>();
  /**
   * Notices emitted while no view was attached, e.g. MCP's startup report right after a new
   * session is created and before its SSE connects. The next view gets the recent ones.
   */
  private undeliveredNotices: { event: AgentEvent; at: number }[] = [];
  private diagnosticGeneration = 0;
  private activeCustomUis = new Map<string, ActiveCustomUi>();
  private extensionUiAbortController = new AbortController();
  // shortcut: parked prompts survive browser reloads, not server restarts; persist if crash recovery is needed.
  private compactionQueue: CompactionQueuedPrompt[] = [];
  private pendingPromptCount = 0;
  private directImageAbortController: AbortController | null = null;
  private directImageRequestId: string | null = null;
  private pendingImageCancellationId: string | null = null;
  private activeMutatingCommands = 0;
  private sessionReplacement: "fork" | "clone" | null = null;
  private agentRunNeedsCompletion = false;
  /** Both undefined until this runtime accepts a run: a new one cannot say how an earlier run ended. */
  private lastRunAborted?: boolean;
  /** The last assistant reply is an error, or the prompt rejected after acceptance. A Stop outranks it. */
  private lastRunFailed?: boolean;
  /** Set by markRoutineRun() until the run's prompt surfaces as a user message. */
  private pendingRoutineRun: RoutineRunTag | null = null;
  /** The marker entry and run of the routine run in progress, for endRoutineRun(). */
  private routineRunMarker: { id: string; runId: string } | null = null;
  private promptAdmissionTail: Promise<void> = Promise.resolve();
  private extensionsBound = false;
  private extensionBindingSettled = false;
  private extensionBindingPromise: Promise<void> | null = null;
  private extensionBindingError: unknown = null;
  private startupPromise: Promise<void> | null = null;
  private startupComplete = false;
  private stateReadWaiters = new Set<() => void>();
  private startupSelection?: StartupSelection;
  private readonly finishStartup?: () => Promise<void>;
  private readonly chatOnly: boolean;
  private readonly getExactSystemPrompt?: () => string;
  private readonly beforeAgentRunComplete?: AgentRunCompletionGate;
  private readonly onSubagentParentEvent?: SubagentController["onParentEvent"];
  private readonly onAgentRunComplete?: AgentRunCompleteListener;
  private readonly suppressCompletionNotifications: boolean;
  private readonly cacheKeepalive?: CacheKeepalive;
  readonly bash?: BashSupervisor;
  private unsubscribe: (() => void) | null = null;
  private idleTimer: ReturnType<typeof setTimeout> | null = null;
  private onDestroyCallback: (() => void) | null = null;
  private shutdownPromise: Promise<void> | null = null;
  private sessionShutdownEmitted = false;
  private extensionShutdownRequested = false;
  private extensionShutdownComplete = false;
  private extensionShutdownScheduled = false;
  private forceShutdownOnIdle = false;
  /** Includes the extension hook, before pi starts its own bash executor. */
  private userBashAbortController: AbortController | null = null;
  private bashStopGeneration = 0;
  // Stop while a run-starting command still waits for startup (a session_start dialog) cancels it.
  private runStopGeneration = 0;
  private forcedIdleTimerArmed = false;
  private resolveDisposed: () => void = () => {};
  private readonly disposed = new Promise<void>((resolve) => { this.resolveDisposed = resolve; });
  private _alive = true;
  private _closing = false;

  constructor(
    public readonly inner: AgentSessionLike,
    options: AgentSessionWrapperOptions = {},
  ) {
    retryStreamDrops(inner);
    this.chatOnly = options.chatOnly ?? false;
    this.getExactSystemPrompt = options.getExactSystemPrompt;
    this.beforeAgentRunComplete = options.beforeAgentRunComplete;
    this.onSubagentParentEvent = options.onSubagentParentEvent;
    this.onAgentRunComplete = options.onAgentRunComplete;
    this.suppressCompletionNotifications = options.suppressCompletionNotifications ?? false;
    this.finishStartup = options.finishStartup;
    this.startupSelection = options.startupSelection;
    this.cacheKeepalive = options.cacheKeepalive;
    this.bash = options.bash;
    this.bash?.attach(inner);
    if (this.bash) this.bash.onChange = (event) => this.emit(event);
    if (this.cacheKeepalive) this.cacheKeepalive.onRefreshed = () => this.emit({ type: "cache_keepalive_refreshed" });
  }

  get sessionId(): string {
    return this.inner.sessionId;
  }

  get sessionFile(): string {
    return this.inner.sessionFile ?? "";
  }

  get cwd(): string {
    return this.inner.sessionManager.getCwd();
  }

  get leafId(): string | null {
    return this.inner.sessionManager.getLeafId();
  }

  get streamingMessage() {
    return this.streamingToolInput.project(this.inner.agent.state?.streamingMessage);
  }

  /** Executing tool calls, named from the assistant message that issued them. */
  get runningTools(): { id: string; name: string }[] {
    const state = this.inner.agent.state;
    const pending = state?.pendingToolCalls;
    // Between replies the run may be waiting for a command whose call has returned.
    if (!pending || pending.size === 0) return this.bash?.running().map(({ toolCallId, toolName }) => ({ id: toolCallId, name: toolName })) ?? [];
    const names = new Map<string, string>();
    const issuer = this.inner.messages.findLast((message) => message.role === "assistant");
    if (issuer?.role === "assistant") {
      for (const block of issuer.content) {
        if (block.type === "toolCall") names.set(block.id, block.name);
      }
    }
    return [...pending].map((id) => ({ id, name: names.get(id) ?? "tool" }));
  }

  get isStreaming(): boolean {
    return this.inner.isStreaming;
  }

  isAlive(): boolean {
    return this._alive && !this._closing;
  }

  isExtensionShutdownRequested(): boolean {
    return this.extensionShutdownRequested;
  }

  isClosing(): boolean {
    return this._closing;
  }

  /** The model/effort the next prompt uses. Navigation keeps them, so they can differ from the viewed branch's entries. */
  liveSelection(): Pick<SessionContext, "model" | "thinkingLevel"> | undefined {
    const model = this.inner.model;
    return model ? { model: { provider: model.provider, modelId: model.id }, thinkingLevel: this.inner.thinkingLevel } : undefined;
  }

  /**
   * set_model/set_thinking_level record on the branch active at that moment. After an
   * in-session edit or branch switch the new branch still names the old choice, which
   * startup restore and file-based reads would bring back, so record it here.
   */
  // pi records only virtual models here (and, since 1.5.1, the clamped thinking level itself).
  private recordModelOnBranch(): void {
    const model = this.inner.model;
    if (!model) return;
    const manager = this.inner.sessionManager;
    const savedModel = getLatestModelChange(manager.getBranch() as unknown as SessionEntry[]);
    if (savedModel && (savedModel.provider !== model.provider || savedModel.modelId !== model.id)) {
      manager.appendModelChange(model.provider, model.id);
    }
  }

  /** Keep at most 16K UTF-16 units (<=64 KiB UTF-8), and send at most once per 150ms. */
  private updateBashOutput(chunk: string): void {
    const snapshot = this.bashOutput;
    if (!snapshot || !this._alive) return;
    const limit = 16 * 1024;
    let output = (snapshot.event.output + chunk.slice(-limit)).slice(-limit);
    if (/^[\uDC00-\uDFFF]/.test(output)) output = output.slice(1);
    snapshot.event = { ...snapshot.event, output };
    if (snapshot.timer !== null) return;
    snapshot.timer = setTimeout(() => {
      snapshot.timer = null;
      if (this.bashOutput === snapshot && this._alive) this.emit(snapshot.event);
    }, 150);
  }

  private clearBashOutput(): void {
    if (this.bashOutput?.timer) clearTimeout(this.bashOutput.timer);
    this.bashOutput = null;
  }

  private get shellRunning(): boolean {
    return this.userBashAbortController !== null || this.inner.isBashRunning;
  }

  isRunning(): boolean {
    return this._alive && this.isSessionRunningForReplacement();
  }

  /** When the kept-alive prompt cache refreshes next (a scheduled refresh costs money); null when none. */
  cacheKeepaliveNextRefreshAt(): number | null {
    return this._alive ? this.cacheKeepalive?.status().nextRefreshAt ?? null : null;
  }

  /** A running session parked on an extension dialog only a person can answer (select/confirm/input/editor, or an open custom overlay). */
  isAwaitingInput(): boolean {
    return this.isRunning() && this.hasBlockingUiRequest();
  }

  /** Title of the dialog a waiting run is parked on (custom panels: their first text line), for the sidebar row. */
  awaitingInputReason(): string | null {
    if (!this.isRunning()) return null;
    for (const event of this.pendingUiRequests.values()) {
      const request = event as unknown as ExtensionUiRequest;
      if (!isBlockingExtensionUiRequest(request)) continue;
      const text = request.method === "custom" ? request.lines.map(stripAnsi).find((line) => line.trim()) ?? "" : stripAnsi(request.title);
      return truncateStatusReason(text);
    }
    return null;
  }

  private hasBlockingUiRequest(): boolean {
    return [...this.pendingUiRequests.values()].some((request) =>
      isBlockingExtensionUiRequest(request as unknown as ExtensionUiRequest));
  }

  isBusyForFileMutation(): boolean {
    return this._closing
      || this.activeMutatingCommands > 0
      || this.sessionReplacement !== null
      || this.isRunning();
  }

  isChatOnly(): boolean {
    return this.chatOnly;
  }

  hasSuppressedCompletionNotifications(): boolean {
    return this.suppressCompletionNotifications;
  }

  /**
   * Records that a routine's run sends the next prompt: the session entry tags it in history,
   * and its live user message events carry the same tag (SSE has no custom-entry events).
   */
  markRoutineRun(data: RoutineRunTag & { runId: string; mode: string }): void {
    this.routineRunMarker = { id: this.inner.sessionManager.appendCustomEntry(ROUTINE_RUN_ENTRY_TYPE, { version: 1, ...data }), runId: data.runId };
    this.pendingRoutineRun = data.name ? { routineId: data.routineId, name: data.name } : { routineId: data.routineId };
  }

  /** After the run: closes a marker no user message followed, so a later message is not read as the run's. */
  endRoutineRun(): void {
    const marker = this.routineRunMarker;
    this.routineRunMarker = null;
    this.pendingRoutineRun = null;
    // Routine notifications cover this run even if background subagents settle after endRoutineRun().
    this.agentRunNeedsCompletion = false;
    if (!marker) return;
    const branch = this.inner.sessionManager.getBranch();
    const at = branch.findIndex((entry) => entry.id === marker.id);
    if (at === -1 || branch.slice(at + 1).some((entry) => entry.type === "message" && entry.message.role === "user")) return;
    this.inner.sessionManager.appendCustomEntry(ROUTINE_RUN_END_ENTRY_TYPE, { version: 1, runId: marker.runId });
  }

  canStartBackgroundFollowUp(): boolean {
    return this._alive && !this._closing && !this.extensionShutdownRequested && !getPausedAutomaticFollowUps().has(this.sessionId);
  }

  start(): void {
    this.unsubscribe = this.inner.subscribe((sdkEvent) => {
      if (this.onSubagentParentEvent && (sdkEvent.type === "turn_end" || sdkEvent.type === "agent_settled"
        || (sdkEvent.type === "message_end" && sdkEvent.message.role === "custom"))) {
        this.onSubagentParentEvent(this, sdkEvent);
      }
      if (sdkEvent.type === "queue_update") this.bash?.queueChanged(sdkEvent.steering.length, sdkEvent.followUp.length);
      let event: AgentEvent = sdkEvent;
      if (event.type === "agent_start") {
        this.agentRunNeedsCompletion = true;
        this.lastRunAborted = false;
        this.lastRunFailed = false;
      }
      if (sdkEvent.type === "message_end" && sdkEvent.message.role === "assistant") {
        this.lastRunFailed = sdkEvent.message.stopReason === "error" && !isAbortedAssistantError(sdkEvent.message);
      }
      if (event.type === "agent_settled") this.lastRunAborted = event.aborted === true;
      // session_info_changed: an extension (e.g. auto-naming) may set the title after agent_end.
      if (event.type === "agent_end" || event.type === "session_info_changed") {
        invalidateSessionListCache();
      }
      const toolCallId = event.toolCallId;
      if (typeof toolCallId === "string" && !event.parentToolCallId) {
        if (event.type === "tool_execution_start") {
          this.activeToolEvents.set(toolCallId, { start: event, startedAt: performance.now() });
        } else if (event.type === "tool_execution_update") {
          const active = this.activeToolEvents.get(toolCallId);
          if (active) active.update = event;
        } else if (event.type === "tool_execution_end") {
          this.activeToolEvents.delete(toolCallId);
        }
      }
      if (event.type === "agent_end") this.activeToolEvents.clear();
      if (IDLE_RESET_EVENT_TYPES.has(event.type)) this.resetIdleTimer();
      this.timing.observe(event);
      this.streamingToolInput.observe(event);
      // turn_end: the call and its tool results are persisted, so the entry lands before the next
      // call and branch copies keep it. Before emit: the client reloads stats on agent_end.
      if (event.type === "turn_end" || event.type === "agent_end") {
        try {
          this.timing.flush(this.inner.sessionManager);
        } catch (error) {
          console.error("[pi-web] failed to persist model timing:", error instanceof Error ? error.message : error);
        }
      }
      if (event.type === "compaction_end") {
        this.flushCompactionQueue();
        this.resumeReportsWhenIdle();
      }
      if (event.type === "message_end" && this.subscriptions.length) {
        const message = event.message as { role?: unknown; timestamp?: unknown } | undefined;
        if (message?.role === "user") {
          // pi appends the original message synchronously after notifying listeners.
          const manager = this.inner.sessionManager;
          queueMicrotask(() => {
            if (!this._alive || this.inner.sessionManager !== manager) return;
            const entry = manager.getLeafEntry();
            if (entry?.type === "message" && entry.message === message) {
              this.emit({ type: "user_message_entry", entryId: entry.id, timestamp: message.timestamp });
            }
          });
        }
      }
      const routineRun = this.pendingRoutineRun;
      if (routineRun && (event.type === "message_start" || event.type === "message_end")
        && (event.message as { role?: unknown } | undefined)?.role === "user") {
        if (event.type === "message_end") this.pendingRoutineRun = null;
        // A copy: pi persists its own message object.
        event = { ...event, message: { ...(event.message as object), routineRun } };
      }
      this.emit(event.type === "agent_settled" ? this.withRunOutcome(event) : event);
      if (event.type === "agent_settled") this.notifyAgentRunCompleteIfIdle();
      this.checkExtensionShutdown();
    });
    this.resetIdleTimer();
  }

  /** A child that finished during a compaction or shell command found the parent busy; deliver now. */
  private resumeReportsWhenIdle(): void {
    setTimeout(() => {
      if (this._alive && !this.isRunning()) this.notifyAgentRunCompleteIfIdle();
    }, 0);
  }

  private notifyAgentRunCompleteIfIdle(): void {
    if (!this.agentRunNeedsCompletion || this.isRunning() || this.extensionShutdownRequested) return;
    if (this.lastRunAborted) {
      this.agentRunNeedsCompletion = false;
      return;
    }
    try {
      if (this.beforeAgentRunComplete?.(this.sessionId) || this.isRunning()) return;
    } catch (error) {
      console.error("[pi-web] pre-completion listener failed:", error instanceof Error ? error.message : error);
    }
    if (hasUnsettledSubagents(this.sessionId)) return;
    this.agentRunNeedsCompletion = false;
    if (this.suppressCompletionNotifications || this.routineRunMarker) return;
    try {
      this.onAgentRunComplete?.(this.sessionId, this.lastRunFailed === true);
    } catch (error) {
      console.error("[pi-web] completion listener failed:", error instanceof Error ? error.message : error);
    }
  }

  private withRunOutcome(event: AgentEvent): AgentEvent {
    return {
      ...event, aborted: this.lastRunAborted === true, failed: this.lastRunFailed === true,
      // A report can start before the original prompt's prompt_done is emitted.
      subagentsActive: hasUnsettledSubagents(this.sessionId) || this.isRunning(),
    };
  }

  beginExtensionBinding(): void {
    void this.ensureExtensionsBound().catch((err) => {
      console.error("[pi-web] failed to dispatch session_start to extensions:", err instanceof Error ? err.message : err);
    });
  }

  async waitUntilReady(): Promise<void> {
    await this.waitForExtensionsBound();
    if (this.finishStartup) await (this.startupPromise ??= this.finishStartup());
    if (!this.isAlive()) return;
    this.startupComplete = true;
  }

  /** A dialog may yield the id/state to its browser, never admission to a prompt or model write. */
  async waitForStateRead(): Promise<void> {
    let release!: () => void;
    const blocked = new Promise<void>((resolve) => { release = resolve; });
    this.stateReadWaiters.add(release);
    try {
      if (!this.extensionBindingSettled && this.hasBlockingUiRequest()) release();
      await Promise.race([this.waitUntilReady(), blocked]);
    } finally {
      this.stateReadWaiters.delete(release);
    }
  }

  startupOptions(): RpcSessionStartOptions {
    if (!this.startupComplete && this.startupSelection) return { startupSelection: this.startupSelection };
    const model = this.inner.model;
    // The rebuild keeps the session's current choice; it is not a new global default.
    return {
      ...(model ? { initialModel: { provider: model.provider, modelId: model.id } } : {}),
      allowInitialModelFallback: true,
      persistStartupPreferences: false,
      ...(THINKING_LEVEL_NAMES.has(this.inner.thinkingLevel as ThinkingLevel)
        ? { thinkingLevel: this.inner.thinkingLevel as ThinkingLevel } : {}),
    };
  }

  private ensureExtensionsBound(): Promise<void> {
    if (this.extensionsBound) {
      return Promise.resolve();
    }
    if (this.extensionBindingPromise) return this.extensionBindingPromise;

    this.extensionBindingError = null;
    this.extensionBindingPromise = (async () => {
      if (!this._alive) return;
      const uiContext = this.createExtensionUiContext();
      if (typeof this.inner.bindExtensions === "function") {
        const bindExtensions = this.inner.bindExtensions as (bindings: {
          uiContext?: ExtensionUiContextLike;
          mode?: typeof EXTENSION_MODE;
          commandContextActions?: ExtensionCommandContextActionsLike;
          shutdownHandler?: () => void;
          onError?: (error: { extensionPath: string; event: string; error: string }) => void;
        }) => Promise<void>;
        await bindExtensions.call(this.inner, {
          uiContext,
          mode: EXTENSION_MODE,
          commandContextActions: this.createExtensionCommandContextActions(),
          shutdownHandler: () => {
            this.extensionShutdownRequested = true;
            this.checkExtensionShutdown();
          },
          onError: (error) => this.emit({
            type: "extension_error",
            extensionPath: error.extensionPath,
            event: error.event,
            error: error.error,
          }),
        });
      } else {
        this.inner.extensionRunner.setUIContext?.(uiContext, EXTENSION_MODE);
      }
      if (!this._alive) return;
      this.extensionsBound = true;
      console.log(`[pi-web] session_start dispatched to extensions for session ${this.inner.sessionId}`);
    })().catch((err) => {
      this.extensionBindingError = err;
      this.emit({
        type: "extension_error",
        extensionPath: "extensions",
        event: "session_start",
        error: err instanceof Error ? err.message : String(err),
      });
      throw err;
    }).finally(() => {
      this.extensionBindingSettled = true;
      this.checkExtensionShutdown();
    });

    return this.extensionBindingPromise;
  }

  private checkExtensionShutdown(): void {
    if (!this.extensionShutdownRequested || this.extensionShutdownScheduled) return;
    this.extensionShutdownScheduled = true;
    queueMicrotask(() => {
      this.extensionShutdownScheduled = false;
      if (!this.isAlive() || this.isRunning() || this.activeMutatingCommands > 0
        || (this.extensionBindingPromise && !this.extensionBindingSettled)) return;
      void this.shutdown().catch((error) => console.error("[pi-web] extension-requested shutdown failed:", error));
    });
  }

  private async waitForExtensionsBound(): Promise<void> {
    try {
      if (this.extensionBindingPromise) await this.extensionBindingPromise;
    } catch (err) {
      throw err instanceof Error ? err : new Error(String(err));
    }
    if (this.extensionBindingError) {
      throw this.extensionBindingError instanceof Error
        ? this.extensionBindingError
        : new Error(String(this.extensionBindingError));
    }
  }

  /** startRpcSession() may return while a session_start dialog holds startup: anything but these waits for ready. */
  private shouldWaitUntilReady(type: string): boolean {
    return !COMMANDS_BEFORE_READY.has(type);
  }

  private async withFinalIdleReset<T>(operation: () => Promise<T>): Promise<T> {
    try {
      return await operation();
    } finally {
      this.resetIdleTimer();
    }
  }

  setActiveToolSelection(toolNames: string[], carry?: string[]): void {
    const next = withExtensionTools(this.inner, toolNames, carry);
    const active = this.inner.getActiveToolNames();
    if (active.length === next.length && active.every((name, index) => name === next[index])) return;
    this.inner.setActiveToolsByName(next);
  }

  private async navigateTree(
    targetId: string,
    { allowSameLeaf, ...options }: NavigateTreeOptions & { allowSameLeaf?: boolean },
  ): Promise<{ cancelled: boolean }> {
    if (this.isRunning()) throw refusal("Cannot navigate while the session is running", 409);
    // Since pi 1.8, navigating to the current user/custom leaf moves to its parent; UI navigation
    // checks the live server leaf so multi-tab edits never skip an actual branch switch.
    if (!allowSameLeaf && targetId === this.inner.sessionManager.getLeafId?.()) {
      return { cancelled: false };
    }
    this.renewExtensionUiStop();
    const activeBefore = this.inner.getActiveToolNames();
    const result = await this.inner.navigateTree(targetId, options);
    if (!result.cancelled) {
      const activeAfter = this.inner.getActiveToolNames();
      // Pins belong to the session (all entries), other extension tools to the target branch.
      const pin = readSessionToolSelection(this.inner.sessionManager.getEntries() as unknown as SessionEntry[]);
      this.setActiveToolSelection(
        this.chatOnly ? [] : pin ?? activeAfter,
        [...activeAfter, ...activeBefore.filter((name) => SESSION_TOOL_NAMES.has(name))],
      );
    }
    return { cancelled: result.cancelled };
  }

  private queuedMessages() {
    return {
      steering: [...this.inner.getSteeringMessages(), ...this.compactionQueue.filter((item) => item.command.streamingBehavior === "steer").map((item) => item.command.message as string)],
      // A parked plain prompt runs after the compaction, so it reads as a follow-up rather than a steer.
      followUp: [...this.inner.getFollowUpMessages(), ...this.compactionQueue.filter((item) => item.command.streamingBehavior !== "steer").map((item) => item.command.message as string)],
    };
  }

  private recallCompactionQueue() {
    const recalled = { steering: [] as Array<{ text: string; images: PromptImage[] }>, followUp: [] as Array<{ text: string; images: PromptImage[] }> };
    const pending = this.compactionQueue;
    this.compactionQueue = [];
    for (const item of pending) {
      recalled[item.command.streamingBehavior === "steer" ? "steering" : "followUp"].push({
        text: item.command.message as string,
        images: (item.command.images as PromptImage[] | undefined) ?? [],
      });
      item.settle();
      if (item.notifyDone) this.emit(this.withRunOutcome({ type: "prompt_done" }));
    }
    if (pending.length) this.emit({ type: "queue_update" });
    return recalled;
  }

  private recallQueue(stopping = false) {
    // Snapshot, validate and clear in one JS turn: delivery must not drain between them.
    const snapshot = snapshotAgentQueuedMessages(this.inner.agent);
    const custom: Parameters<AgentSessionLike["sendCustomMessage"]>[0][] = [];
    const userMessages = (messages: unknown[]) => messages.filter((message) => {
      const candidate = message as { role?: string; customType?: string } | null;
      if (candidate?.role !== "custom") return true;
      // An unread report dropped here stays in its wave, not in the draft or custom history.
      if (candidate.customType === SUBAGENT_NOTIFICATION_TYPE) return false;
      if (!stopping) return true;
      custom.push(message as Parameters<AgentSessionLike["sendCustomMessage"]>[0]);
      return false;
    });
    const recalled = parseQueuedDeliverySnapshot({ steering: userMessages(snapshot.steering), followUp: userMessages(snapshot.followUp) });
    // triggerTurn:false lets pi defer these until tool results land, preserving custom
    // identity and provider message ordering without starting another run after Stop.
    for (const message of custom) {
      void this.inner.sendCustomMessage(message, { triggerTurn: false }).catch((error) => {
        console.error("[pi-web] failed to preserve stopped extension message:", error);
        this.emit({ type: "extension_error", extensionPath: "queue", event: "abort", error: String(error) });
      });
    }
    this.inner.clearQueue();
    const parked = this.recallCompactionQueue();
    return { steering: [...recalled.steering, ...parked.steering], followUp: [...recalled.followUp, ...parked.followUp] };
  }

  private flushCompactionQueue(): void {
    if (this.forceShutdownOnIdle) return; // Ordinary Stop may precede a late SDK refusal.
    for (const item of this.compactionQueue) {
      if (item.flushing) continue;
      item.flushing = true;
      // Reserve admission now, but leave later entries recallable until they own it.
      void this.send({ ...item.command, streamingBehavior: item.command.streamingBehavior ?? "steer" }, item)
        .catch((error) => {
          if (!this.isAlive()) return;
          if (!this.compactionQueue.includes(item)) this.compactionQueue.push(item);
          this.emit({ type: "queue_update" });
          this.emit({ type: "prompt_error", errorMessage: error instanceof Error ? error.message : String(error) });
        })
        .finally(() => { item.settle(); item.flushing = false; });
    }
  }

  private emit(event: AgentEvent, diagnosticReplay = false): void {
    if (event.type === "extension_error" && !diagnosticReplay) {
      console.warn(`[pi-web] extension ${event.extensionPath} (${event.event}): ${event.error}`);
      if (event.event === "session_start") {
        this.reportDiagnosticEvent(event);
        return;
      }
    }
    if (event.type === "extension_ui_request" && !this.extensionBindingSettled
      && isBlockingExtensionUiRequest(event as unknown as ExtensionUiRequest)) {
      for (const release of this.stateReadWaiters) release();
    }
    // The run's prompt ended without a user message (a command, a rejected prompt): tag nothing later.
    if (event.type === "prompt_done" || event.type === "prompt_error") this.pendingRoutineRun = null;
    if (event.type === "queue_update") event = { ...event, ...this.queuedMessages() };
    for (const { listener } of [...this.subscriptions]) {
      try {
        listener(event);
      } catch (error) {
        console.error(
          `[pi-web] failed to deliver ${event.type} event:`,
          error instanceof Error ? error.message : error,
        );
      }
    }
  }

  private async acquirePromptAdmission(): Promise<() => void> {
    const previous = this.promptAdmissionTail;
    let release!: () => void;
    this.promptAdmissionTail = new Promise<void>((resolve) => {
      release = resolve;
    });
    await previous;
    return release;
  }

  /** Browser renewals use the wrapper's one idle clock, never Stop's forced deadline. */
  renewIdleTimer(): boolean {
    if (!this.isAlive() || this.forceShutdownOnIdle) return false;
    this.resetIdleTimer();
    return true;
  }

  private resetIdleTimer(): void {
    if (!this._alive || this._closing) {
      if (this.idleTimer) clearTimeout(this.idleTimer);
      return;
    }
    if (!this.isRunning()) this.forceShutdownOnIdle = false;
    // Stop's deadline is fixed, even with idle shutdown disabled or repeated commands.
    if (this.forceShutdownOnIdle && this.forcedIdleTimerArmed) return;
    if (this.idleTimer) clearTimeout(this.idleTimer);
    const timeoutMs = this.forceShutdownOnIdle ? DEFAULT_SESSION_IDLE_TIMEOUT_MS : SESSION_IDLE_TIMEOUT_MS;
    this.forcedIdleTimerArmed = this.forceShutdownOnIdle;
    if (timeoutMs === 0) return;
    this.idleTimer = setTimeout(() => {
      // Background children report into this wrapper; disposing it would drop their results.
      const awaitingReports = this.canStartBackgroundFollowUp() && hasUnsettledSubagents(this.sessionId);
      // A scheduled cache refresh replays from this runtime, so it must outlive viewers.
      if (!this.forceShutdownOnIdle && (this.isRunning() || awaitingReports || this.hasConnectedKeepAlive() || this.cacheKeepalive?.isScheduled || hasActiveSessionLivenessProvider({
        sessionId: this.sessionId,
        sessionFile: this.sessionFile || undefined,
      }))) {
        this.resetIdleTimer();
        return;
      }
      void this.shutdown().catch((error) => {
        console.error("[pi-web] failed to shut down idle session:", error instanceof Error ? error.message : error);
      });
    }, timeoutMs);
  }

  private persistCommandOnlySession(): void {
    const manager = this.inner.sessionManager;
    const sessionFile = manager.getSessionFile();
    if (!sessionFile || existsSync(sessionFile) || this.extensionShutdownRequested) return;

    const header = manager.getHeader();
    if (!header) return;

    const content = [header, ...manager.getEntries()]
      .map((entry) => JSON.stringify(entry))
      .join("\n") + "\n";
    mkdirSync(dirname(sessionFile), { recursive: true });
    writeFileSync(sessionFile, content, { encoding: "utf8", flag: "wx" });

    // Pi delays the first flush until a user or assistant message exists.
    // Reopen the leading command entries so the SDK appends to this file on the first prompt.
    manager.setSessionFile(sessionFile);
    cacheSessionPath(this.inner.sessionId, sessionFile);
  }

  onEvent(listener: EventListener, keepAlive = false): () => void {
    if (this.extensionShutdownComplete) {
      listener({ type: "session_ended", sessionId: this.sessionId });
      return () => {};
    }
    const subscription: EventSubscription = {
      listener,
      keepAlive: keepAlive === true,
    };
    this.subscriptions.push(subscription);
    for (const event of this.pendingUiRequests.values()) listener(event);
    const noticeCutoff = Date.now() - UNDELIVERED_NOTICE_MAX_AGE_MS;
    for (const { event, at } of this.undeliveredNotices) if (at >= noticeCutoff) listener(event);
    this.undeliveredNotices = this.undeliveredNotices.filter(({ at }) => at >= noticeCutoff);
    const now = performance.now();
    for (const { start, startedAt, update } of this.activeToolEvents.values()) {
      listener({ ...start, elapsedMs: Math.max(0, now - startedAt) });
      if (update) listener(update);
    }
    if (this.bashOutput) listener(this.bashOutput.event);
    for (const event of this.bash?.replay() ?? []) listener(event);
    this.resetIdleTimer();
    return () => {
      const i = this.subscriptions.indexOf(subscription);
      if (i !== -1) this.subscriptions.splice(i, 1);
      this.resetIdleTimer();
    };
  }

  onClose(listener: () => void): () => void {
    if (!this._alive && (!this.extensionShutdownRequested || this.extensionShutdownComplete)) {
      listener();
      return () => {};
    }
    this.closeListeners.add(listener);
    return () => this.closeListeners.delete(listener);
  }

  onDestroy(cb: () => void): void {
    this.onDestroyCallback = cb;
  }

  waitUntilDisposed(timeoutMs: number): Promise<boolean> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timedOut = new Promise<boolean>((resolve) => {
      timer = setTimeout(() => resolve(false), timeoutMs);
      timer.unref?.();
    });
    return Promise.race([this.disposed.then(() => true), timedOut]).finally(() => clearTimeout(timer));
  }

  private async withSessionReplacement<T>(
    replacement: "fork" | "clone",
    operation: () => Promise<T>,
  ): Promise<T> {
    if (this.sessionReplacement) throw refusal("Session is already being copied", 409);
    this.sessionReplacement = replacement;
    try {
      return await operation();
    } finally {
      if (this._alive) this.sessionReplacement = null;
    }
  }

  /**
   * A level the user picked: applied to this session and remembered as this model's level
   * (pi's `modelThinkingLevels`, which setModel applies on later switches). The global
   * default is left alone, so models without a remembered level keep showing it.
   */
  private applyExplicitThinkingLevel(level: ThinkingLevel): void {
    this.inner.setThinkingLevel(level);
    const model = this.inner.model;
    if (model && (model as { reasoning?: boolean }).reasoning) rememberModelThinkingLevel(this.inner.settingsManager, model.provider, model.id, level);
    // setThinkingLevel clamps xhigh→high for models where supportsXhigh()===false.
    // If the model has DeepSeek thinking compat (reasoningEffortMap maps xhigh→max),
    // force the state back so the compat layer can use it correctly.
    if (level === "xhigh" && (model as { compat?: { thinkingFormat?: string } } | null)?.compat?.thinkingFormat === "deepseek" && this.inner.agent?.state) {
      this.inner.agent.state.thinkingLevel = "xhigh";
    }
    invalidateModelsCache();
    invalidateSessionListCache();
  }

  private isSessionRunningForReplacement(): boolean {
    return this.shellRunning
      || this.inner.isStreaming
      || this.inner.isCompacting
      || this.pendingPromptCount > 0
      || this.directImageAbortController !== null;
  }

  private async finishSessionReplacement(replacement: "fork" | "clone", newSessionId: string, path: string) {
    cacheSessionPath(newSessionId, path);
    invalidateSessionListCache();
    try {
      await this.shutdown();
    } catch (error) {
      console.error(
        `[pi-web] ${replacement} succeeded, but source session shutdown failed:`,
        error instanceof Error ? error.message : error,
      );
    }
    return { cancelled: false, newSessionId };
  }

  private expandSkills(message: string): string {
    return expandMultiSkillCommand(message, this.inner.resourceLoader?.getSkills?.()?.skills ?? []);
  }

  private markForcedIdleAfterStop(): void {
    this.forceShutdownOnIdle = true;
    this.resetIdleTimer();
    getPausedAutomaticFollowUps().add(this.sessionId);
  }

  async send(command: Record<string, unknown>, compactionDelivery?: CompactionQueuedPrompt): Promise<unknown> {
    assertAppNotUpdating();
    const type = command.type as string;
    const allowedDuringReplacement = COMMANDS_ALLOWED_DURING_SESSION_REPLACEMENT.has(type);
    if (this.sessionReplacement && !allowedDuringReplacement) {
      throw refusal("Session is being copied to a new session", 409);
    }
    if (!this._alive || this._closing) {
      throw refusal("Session is closing", 409);
    }
    if (SESSION_REPLACEMENT_COMMAND_TYPES.has(type) && this.activeMutatingCommands > 0) {
      throw refusal(`Cannot ${type} while another session command is running`, 409);
    }

    const bashStopGeneration = this.bashStopGeneration;
    const runStopGeneration = this.runStopGeneration;
    const tracksMutation = !allowedDuringReplacement;
    if (tracksMutation) this.activeMutatingCommands += 1;

    try {
      // Status reconciliation must not postpone forced cleanup after Stop.
      if (type !== "get_state") this.resetIdleTimer();
      if (type === "get_state" || type === "get_commands" || type === "get_argument_completions") {
        await (command.waitUntilReady === true ? this.waitUntilReady() : this.waitForStateRead());
      } else if (this.shouldWaitUntilReady(type)) {
        await this.waitUntilReady();
      }
      // Stop also invalidates shell requests that have not reached their executor/controller yet.
      if (type === "bash" && bashStopGeneration !== this.bashStopGeneration) {
        throw new DOMException("Shell command cancelled by Stop", "AbortError");
      }
      if (RUN_COMMANDS.has(type) && runStopGeneration !== this.runStopGeneration) {
        throw new DOMException("Command cancelled by Stop", "AbortError");
      }
      if (!this._alive || this._closing) throw refusal("Session is closing", 409);
      if ((type === "fork" || type === "fork_branch" || type === "clone") && isRpcSessionFileMutationReserved(this.sessionId)) {
        throw refusal("Session file is reserved for deletion", 409);
      }
      if (this.sessionReplacement && !allowedDuringReplacement) {
        throw refusal("Session is being copied to a new session", 409);
      }

      if (type === "prompt" || type === "steer" || type === "follow_up") {
        const imageError = validateAgentImages(command.images);
        if (imageError) throw refusal(imageError, 400);
      }
      // A deleted folder stays readable, but a run there only fails its tools, and pi's
      // write would recreate the folder. Refuse as /api/agent/new does; the composer keeps the draft.
      if (type === "prompt" && !existsSync(this.cwd)) {
        throw cwdMissingError(this.cwd);
      }

      switch (type) {
      case "prompt": {
        // Serialize only admission. Once the preceding prompt has either
        // passed or failed preflight, the SDK can atomically decide whether
        // this submission starts a run or joins its streaming queue.
        const releaseAdmission = await this.acquirePromptAdmission();
        try {
          if (!this.isAlive()) throw refusal("Session is closing", 409);
          if (compactionDelivery) {
            const index = this.compactionQueue.indexOf(compactionDelivery);
            if (index === -1) return null; // Recall won admission.
            this.compactionQueue.splice(index, 1);
            this.emit({ type: "queue_update" });
          }
          if (this.shellRunning || this.directImageAbortController) {
            throw refusal("Cannot send a prompt while another session command is running", 409);
          }
          this.renewExtensionUiStop();
          const streamingBehavior = command.streamingBehavior as "steer" | "followUp" | undefined;
          // pi resizes queued (steer/follow-up) images itself when it delivers them (1.5.1).
          const promptImages = command.images as PromptImage[] | undefined;
          let parked = false;
          let started = false;
          let preflightAccepted = false;
          let preflightSettled = false;
          let promptSettled = false;
          let acceptPreflight!: () => void;
          let rejectPreflight!: (error: unknown) => void;
          const preflight = new Promise<void>((resolve, reject) => {
            acceptPreflight = () => {
              if (preflightAccepted) return;
              preflightAccepted = true;
              // An extension command may already have had its own run or been stopped: keep that outcome.
              if (!this.agentRunNeedsCompletion && this.runStopGeneration === runStopGeneration) {
                this.lastRunAborted = false;
                this.lastRunFailed = false;
              }
              getPausedAutomaticFollowUps().delete(this.sessionId);
              if (preflightSettled) return;
              preflightSettled = true;
              resolve();
            };
            rejectPreflight = (error) => {
              if (preflightSettled) return;
              preflightSettled = true;
              reject(error);
            };
          });
          const finishPrompt = () => {
            if (promptSettled) return;
            promptSettled = true;
            this.pendingPromptCount = Math.max(0, this.pendingPromptCount - 1);
            this.resetIdleTimer();
            this.notifyAgentRunCompleteIfIdle();
            this.checkExtensionShutdown();
          };

          this.pendingPromptCount += 1;
          let prompt: Promise<void>;
          try {
            const promptMessage = this.expandSkills(command.message as string);
            prompt = this.inner.prompt(promptMessage, {
              ...(promptImages?.length ? { images: promptImages } : {}),
              ...(streamingBehavior ? { streamingBehavior } : {}),
              source: "rpc",
              // Match pi's RPC contract: acknowledge only after synchronous prompt
              // validation and extension preflight have accepted the submission.
              preflightResult: (disposition) => {
                started = disposition === "started";
                // Right before pi's own _recordSelection(): only a prompt that starts a run
                // records, not one an extension handled or the run queued.
                if (started) {
                  try {
                    this.recordModelOnBranch();
                  } catch (error) {
                    // A throw here would escape pi's _startRun with the run marked active.
                    console.error("[rpc-manager] could not record the model on the branch:", error);
                  }
                }
                acceptPreflight();
              },
            });
          } catch (error) {
            finishPrompt();
            throw error;
          }

          void prompt.then(() => {
            // Compatibility fallback if a future SDK resolves without invoking
            // the internal callback. This waits for the run, but never acks early.
            acceptPreflight();
            finishPrompt();
            // An extension-only command (no agent_end) may have renamed the session;
            // browsers reload the list on prompt_done without forcing a rescan.
            invalidateSessionListCache();
            if (!streamingBehavior || (compactionDelivery && started)) this.emit(this.withRunOutcome({ type: "prompt_done" }));
          }, (error) => {
            // Only the SDK's pre-input manual-compaction refusal is safe to park.
            if (!preflightAccepted && error instanceof Error
              && error.message === "Cannot submit a prompt while compaction is in progress. Wait for compaction to finish and retry.") {
              parked = true;
              this.compactionQueue.push({ command, settle: finishPrompt, notifyDone: compactionDelivery?.notifyDone ?? !streamingBehavior });
              acceptPreflight();
              this.emit({ type: "queue_update" });
              if (!this.inner.isCompacting) this.flushCompactionQueue();
              return;
            }
            rejectPreflight(error);
            if (preflightAccepted) this.lastRunFailed = true; // Before finishPrompt() sends the push.
            finishPrompt();
            invalidateSessionListCache();
            // A preflight rejection is returned by the POST itself. Only an
            // unexpected failure after acceptance needs the asynchronous event.
            if (preflightAccepted) {
              this.emit({
                type: "prompt_error",
                errorMessage: error instanceof Error ? error.message : String(error),
              });
              if (!streamingBehavior || (compactionDelivery && started)) this.emit(this.withRunOutcome({ type: "prompt_done" }));
            }
          }).catch((error) => {
            console.error(
              "[pi-web] prompt completion handler failed:",
              error instanceof Error ? error.message : error,
            );
          });

          await preflight;
          return parked ? { queued: true } : null;
        } finally {
          releaseAdmission();
        }
      }

      case "abort": {
        this.bashStopGeneration += 1;
        this.runStopGeneration += 1;
        this.userBashAbortController?.abort();
        if (this.inner.isBashRunning) this.inner.abortBash();
        this.lastRunAborted = true; // Extension commands may stop before an SDK run starts.
        let recalled: ReturnType<AgentSessionWrapper["recallQueue"]> | undefined;
        let recallError: unknown;
        try { recalled = this.recallQueue(true); } catch (error) { recallError = error; }
        this.markForcedIdleAfterStop();
        this.directImageAbortController?.abort(new DOMException("Image generation cancelled", "AbortError"));
        // Stop must unwind extension commands that have not started the agent yet.
        this.extensionUiAbortController.abort(new DOMException("Extension UI cancelled by Stop", "AbortError"));
        try {
          await this.withFinalIdleReset(() => this.inner.abort());
          if (recallError) throw recallError; // A corrupt queue must not prevent the abort itself.
          return recalled && (recalled.steering.length || recalled.followUp.length) ? recalled : null;
        } finally {
          if (!this.isRunning()) this.forceShutdownOnIdle = false;
        }
      }

      case "get_state": {
        const model = this.inner.model;
        const contextUsage = this.inner.getContextUsage();
        return {
          sessionId: this.inner.sessionId,
          startupPending: !this.startupComplete,
          totalActiveMs: computeLiveSessionTotalActiveMs(this.inner.sessionManager),
          sessionFile: this.inner.sessionFile ?? "",
          isStreaming: this.inner.isStreaming,
          isPromptRunning: this.pendingPromptCount > 0,
          lastRunAborted: this.lastRunAborted,
          lastRunFailed: this.lastRunFailed,
          subagentsActive: hasUnsettledSubagents(this.sessionId),
          isBashRunning: this.shellRunning,
          isCompacting: this.inner.isCompacting,
          autoCompactionEnabled: this.inner.autoCompactionEnabled,
          autoRetryEnabled: this.inner.autoRetryEnabled,
          model: model ? { id: model.id, provider: model.provider } : undefined,
          messageCount: 0,
          pendingMessageCount: this.inner.pendingMessageCount,
          queuedMessages: this.queuedMessages(),
          contextUsage: contextUsage
            ? { percent: contextUsage.percent, contextWindow: contextUsage.contextWindow, tokens: contextUsage.tokens }
            : null,
          // Exact prompts are projected onto requests, not stored in the transcript.
          systemPrompt: this.getExactSystemPrompt?.() ?? (this.inner.agent.state?.systemPrompt
            || (this.inner as AgentSessionLike & { readonly systemPrompt?: string }).systemPrompt || ""),
          thinkingLevel: this.inner.agent.state?.thinkingLevel ?? "off",
        };
      }

      case "set_model": {
        const { provider, modelId, thinkingLevel: explicitLevel } = command as { provider: string; modelId: string; thinkingLevel?: unknown };
        if (explicitLevel !== undefined && !isThinkingLevel(explicitLevel)) throw refusal("Invalid thinking level", 400);
        // Re-read saved definitions even for a known id; failed refreshes leave cached models usable.
        await this.inner.modelRuntime.refresh({
          allowNetwork: false,
          providers: [provider],
          signal: AbortSignal.timeout(15_000),
        }).catch(() => undefined);
        const model = this.inner.modelRuntime.getModel(provider, modelId);
        if (!model) throw refusal(`Model not found: ${provider}/${modelId}`, 400);
        const previous = this.inner.model;
        if (!isDeepStrictEqual(previous, model)) {
          const sameId = previous?.provider === model.provider && previous.id === model.id;
          const thinkingLevel = this.inner.thinkingLevel;
          // Like pi's /model: the last explicit choice becomes the default for new sessions.
          await this.inner.setModel(model, { persist: true });
          // A definition update is not a new choice; the SDK clamps to the updated capabilities.
          if (sameId) this.inner.setThinkingLevel(thinkingLevel);
          // Without a remembered level or a configured default, pi would carry this session's
          // effort over; the menu shows pi's default for such a model, so apply that.
          else if (explicitLevel === undefined
            && this.inner.settingsManager.getModelThinkingLevel(model.provider, model.id) === undefined
            && this.inner.settingsManager.getDefaultThinkingLevel() === undefined) this.inner.setThinkingLevel(DEFAULT_THINKING_LEVEL);
          invalidateModelsCache();
          invalidateSessionListCache();
        } else {
          // Re-picking the current model is still an explicit choice: it becomes the default again.
          this.inner.settingsManager.setDefaultModelAndProvider(model.provider, model.id);
          invalidateModelsCache();
        }
        // An effort picked together with the model (the model menu's effort list).
        if (explicitLevel !== undefined) this.applyExplicitThinkingLevel(explicitLevel);
        // Return the effective level so clients can re-sync their picker.
        return { id: model.id, provider: model.provider, thinkingLevel: this.inner.thinkingLevel };
      }

      case "fork": {
        if (this.isSessionRunningForReplacement()) {
          throw refusal("Cannot fork while the session is running", 409);
        }
        const entryId = command.entryId as string;
        if (this.inner.sessionManager.isPersisted()) {
          // The copy reads the file; an entry this runtime has not seen would skip the extension's guard.
          if (!this.inner.sessionManager.getEntry(entryId)) throw refusal("Invalid entry ID for forking", 400);
          if (await this.forkCancelledByExtension(entryId, "before")) return { cancelled: true };
        }
        this.validateCopyAfterHook("fork");
        return await this.withSessionReplacement("fork", async () => {
          const sessionManager = this.inner.sessionManager;
          const currentSessionFile = this.inner.sessionFile;

          if (!sessionManager.isPersisted()) return { cancelled: true };
          if (!currentSessionFile) throw new Error("Persisted session is missing a session file");
          assertSessionFileExists(this.sessionId, currentSessionFile);

          const { sessionId: newSessionId, path } = forkSessionBefore(currentSessionFile, entryId, command.name as string | undefined);
          return this.finishSessionReplacement("fork", newSessionId, path);
        });
      }

      case "fork_branch": {
        if (command.entryId !== undefined && (typeof command.entryId !== "string" || !command.entryId)) {
          throw refusal("Invalid entry ID for forking", 400);
        }
        // Copy only persisted entries on a separate manager, even during a prompt or ! shell.
        // Keep leaf selection and copying in the same synchronous turn.
        const currentSessionFile = this.inner.sessionFile ?? "";
        const liveLeafId = getForkLeafId(currentSessionFile, this);
        const name = command.name as string | undefined;
        const before = command.before === true;
        const entryId = command.entryId === undefined ? liveLeafId
          : before ? command.entryId as string
          : forkLeafWithSettings(this.inner.sessionManager, command.entryId as string, liveLeafId);
        if (before) {
          const entry = typeof entryId === "string" ? this.inner.sessionManager.getEntry(entryId) : undefined;
          if (command.side === true || !command.entryId || entry?.type !== "message" || entry.message.role !== "user") {
            throw refusal("Invalid user entry for forking", 400);
          }
          // Do not bypass a replacement guard or run its extension UI during the source run.
          if (this.inner.extensionRunner.hasHandlers?.("session_before_fork")) {
            throw refusal("An extension guards message forks. Try again when the session is idle.", 409);
          }
        }
        const fork = before
          ? forkSessionBefore(currentSessionFile, entryId as string, name)
          : forkSessionBranch(currentSessionFile, entryId, name, command.side === true);
        cacheSessionPath(fork.sessionId, fork.path);
        invalidateSessionListCache();
        return { cancelled: false, newSessionId: fork.sessionId };
      }

      case "clone": {
        if (this.isSessionRunningForReplacement()) {
          throw refusal("Cannot clone while the session is running", 409);
        }
        const sessionManager = this.inner.sessionManager;
        const currentSessionFile = this.inner.sessionFile;
        const leafId = typeof command.leafId === "string" ? command.leafId : sessionManager.getLeafId();
        const branchHasAssistant = leafId && sessionManager.getBranch(leafId).some(
          (entry) => entry.type === "message" && entry.message.role === "assistant",
        );

        if (!sessionManager.isPersisted() || !leafId || !branchHasAssistant) return { cancelled: true };
        if (!currentSessionFile || !existsSync(currentSessionFile)) return { cancelled: true };

        if (await this.forkCancelledByExtension(leafId, "at")) return { cancelled: true, byExtension: true };
        this.validateCopyAfterHook("clone");
        if (!sessionManager.getEntry(leafId) || this.inner.sessionFile !== currentSessionFile
          || !existsSync(currentSessionFile)) return { cancelled: true };
        return await this.withSessionReplacement("clone", async () => {
          const sessionDir = sessionManager.getSessionDir();
          const sourceManager = SessionManager.open(currentSessionFile, sessionDir, sessionManager.getCwd());
          const sideParentId = sideChatParentId(sourceManager.getHeader());
          const clonedPath = sourceManager.createBranchedSession(leafId);
          if (!clonedPath || !existsSync(clonedPath)) throw new Error("Failed to clone current session branch");
          writeSessionCopy(sourceManager, clonedPath, sideParentId);

          return this.finishSessionReplacement("clone", sourceManager.getSessionId(), clonedPath);
        });
      }

      case "bug_report": {
        if (this.isSessionRunningForReplacement()) {
          throw refusal("Cannot report a bug while the session is running", 409);
        }
        return await this.withFinalIdleReset(() =>
          runBugReport(this.inner, (command.hint as string | undefined)?.trim() || undefined)
        );
      }

      case "navigate_tree": {
        return await this.navigateTree(command.targetId as string, {});
      }

      case "set_thinking_level": {
        if (!isThinkingLevel(command.level)) throw refusal("Invalid thinking level", 400);
        this.applyExplicitThinkingLevel(command.level);
        return null;
      }

      case "compact": {
        if (this.shellRunning) throw refusal("Cannot compact while a shell command is running", 409);
        this.renewExtensionUiStop();
        try {
          return await this.withFinalIdleReset(() =>
            this.inner.compact(command.customInstructions as string | undefined)
          );
        } finally {
          invalidateSessionListCache();
        }
      }

      case "set_session_name": {
        const name = typeof command.name === "string" ? command.name.trim() : "";
        if (!name) throw refusal("Session name cannot be empty", 400);
        this.inner.setSessionName(name);
        invalidateSessionListCache();
        return null;
      }

      case "get_session_stats": {
        const fileStats = computeSessionStats(this.inner.sessionManager.getEntries() as never);
        return {
          ...this.inner.getSessionStats(),
          tokens: fileStats.tokens,
          costs: fileStats.costs,
          timing: fileStats.timing,
          sessionName: this.inner.sessionManager.getSessionName(),
        };
      }

      case "get_last_assistant_text": {
        return { text: this.inner.getLastAssistantText() ?? "" };
      }

      case "set_auto_compaction": {
        this.inner.setAutoCompactionEnabled(command.enabled as boolean);
        return null;
      }

      case "clear_queue": {
        return this.recallQueue();
      }

      case "steer":
      case "follow_up": {
        const images = command.images as PromptImage[] | undefined;
        const message = this.expandSkills(command.message as string);
        const method = type === "steer" ? "steer" : "followUp";
        await this.inner[method](message, images?.length ? images : undefined, { source: "rpc" });
        return null;
      }

      case "get_tools": {
        return getModelToolEntries(this.inner);
      }

      case "get_argument_completions": {
        const { name, prefix } = command;
        if (typeof name !== "string" || typeof prefix !== "string") {
          throw refusal("name and prefix must be strings", 400);
        }
        try {
          const complete = this.inner.extensionRunner.getCommand(name)?.getArgumentCompletions;
          return complete ? await complete(prefix) : null;
        } catch (error) {
          console.warn(`[pi-web] argument completion for /${name} failed:`, error);
          return null;
        }
      }

      case "get_commands": {
        const toCommand = (source: SlashCommandInfo["source"], name: string, { description, sourceInfo }: Pick<SlashCommandInfo, "description" | "sourceInfo">): SlashCommandInfo =>
          ({ name, description, source, sourceInfo });
        const commands = [
          ...this.inner.extensionRunner.getRegisteredCommands().map((entry) => toCommand("extension", entry.invocationName, entry)),
          ...this.inner.promptTemplates.map((entry) => toCommand("prompt", entry.name, entry)),
          ...this.inner.resourceLoader.getSkills().skills.map((entry) => toCommand("skill", `skill:${entry.name}`, entry)),
        ];
        return { commands };
      }

      case IMAGE_DIRECT_COMMAND: {
        if (this.isRunning()) throw refusal("Cannot generate an image while the session is busy", 409);
        const requestId = typeof command.requestId === "string" && command.requestId ? command.requestId : null;
        if (!requestId) throw refusal("Image generation requestId is required", 400);
        if (this.pendingImageCancellationId === requestId) {
          this.pendingImageCancellationId = null;
          throw new DOMException("Image generation cancelled", "AbortError");
        }
        this.pendingImageCancellationId = null;
        const controller = new AbortController();
        this.directImageAbortController = controller;
        this.directImageRequestId = requestId;
        try {
          let request = command.arguments;
          // A tab opened before multi-image sources still sends one `sourceImage`.
          const sourceImages = command.sourceImages ?? (command.sourceImage === undefined ? undefined : [command.sourceImage]);
          if (sourceImages !== undefined) {
            // Source images picked in the input-bar dialog are stored in the cwd and follow any reference already named.
            if (!Array.isArray(sourceImages) || !sourceImages.every(isBase64ImageWithinLimits)) throw refusal("sourceImages must be base64 images within the attachment size limit", 400);
            // Validate the whole request before writing files, so a rejected one leaves none behind.
            const parsed = parseImageGenerationRequest(request);
            const named = parsed.reference_images ?? [];
            if (named.length + sourceImages.length > MAX_REFERENCE_IMAGES) {
              throw refusal(`At most ${MAX_REFERENCE_IMAGES} reference images are supported per request`, 400);
            }
            const saved = [];
            for (const image of sourceImages) saved.push(await saveSourceImage(this.cwd, image));
            request = { ...parsed, reference_images: [...named, ...saved] };
          }
          const details = await executeImageGeneration(getAgentDir(), request, {
            cwd: this.cwd,
            sessionManager: this.inner.sessionManager,
            modelRegistry: {
              getProviderAuth: (provider) => this.inner.modelRuntime.getAuth(provider),
              getProvider: (provider) => this.inner.modelRuntime.getProvider(provider),
            },
          }, controller.signal);
          const content = [
            `Generated image: ${details.path}`,
            `Prompt: ${details.prompt}`,
            `Connection: ${details.connection}`,
            `Model: ${details.model}`,
            ...(details.size ? [`Size: ${details.size}`] : []),
            ...(details.resolution ? [`Resolution: ${details.resolution}`] : []),
            ...(details.quality ? [`Quality: ${details.quality}`] : []),
          ].join("\n");
          const preview = await generatedImagePreview(this.cwd, details);
          await this.inner.sendCustomMessage({ customType: IMAGE_RESULT_TYPE, content: preview ? [{ type: "text", text: content }, preview] : content, display: true, details });
          this.persistCommandOnlySession();
          invalidateSessionListCache();
          return details;
        } finally {
          this.directImageAbortController = null;
          this.directImageRequestId = null;
          this.resetIdleTimer();
        }
      }

      case IMAGE_ABORT_COMMAND: {
        const requestId = typeof command.requestId === "string" && command.requestId ? command.requestId : null;
        if (!requestId) throw refusal("Image generation requestId is required", 400);
        if (this.directImageRequestId === requestId) {
          this.directImageAbortController?.abort(new DOMException("Image generation cancelled", "AbortError"));
        } else {
          this.pendingImageCancellationId = requestId;
        }
        return null;
      }

      case "set_tools": {
        const toolNames = command.toolNames as string[];
        this.setActiveToolSelection(toolNames);
        return null;
      }

      case "reload": {
        // A reload invalidates the extension ctx a running turn still holds; the
        // turn would then fail at its next extension hook. pi refuses too.
        if (this.isSessionRunningForReplacement()) {
          throw refusal("Wait for the current response to finish before reloading.", 409);
        }
        this.renewExtensionUiStop();
        const activeToolNames = this.inner.getActiveToolNames();
        await this.waitForExtensionsBound();
        // A prompt may have been admitted while extensions were binding.
        // ponytail: check, not a reservation; a prompt admitted during inner.reload() itself is not blocked.
        if (this.isSessionRunningForReplacement()) {
          throw refusal("Wait for the current response to finish before reloading.", 409);
        }
        this.syncProjectTrust();
        this.beginExtensionReload();
        try { await this.inner.reload(); } finally { this.reportExtensionIssues(); }
        this.setActiveToolSelection(activeToolNames);
        if (typeof this.inner.bindExtensions !== "function") {
          this.inner.extensionRunner.setUIContext?.(this.createExtensionUiContext(), EXTENSION_MODE);
        }
        invalidateModelsCache();
        return { success: true };
      }

      case "abort_compaction": {
        this.inner.abortCompaction();
        return null;
      }

      case "extension_ui_response": {
        const startupPending = !this.startupComplete;
        this.resolveExtensionUiResponse(command as ExtensionUiResponse);
        return { startupPending };
      }

      case "extension_ui_input": {
        const startupPending = !this.startupComplete;
        const { id, data } = command;
        const keys = Array.isArray(data) ? data : [data];
        if (typeof id === "string" && keys.every((key) => typeof key === "string")) {
          for (const key of keys) {
            if (!this.activeCustomUis.has(id)) break;
            this.handleExtensionUiInput(id, key);
          }
        }
        return { startupPending };
      }

      case "set_auto_retry": {
        this.inner.setAutoRetryEnabled(command.enabled as boolean);
        return null;
      }

      case "get_cache_keepalive":
        return this.cacheKeepalive?.status() ?? { enabled: false, available: false, nextRefreshAt: null };

      case "set_cache_keepalive": {
        const keepalive = this.cacheKeepalive;
        if (!keepalive) throw refusal("Cache keepalive is unavailable for this session", 409);
        if (typeof command.enabled !== "boolean") throw refusal("enabled must be a boolean", 400);
        if (command.enabled && !keepalive.status().available) throw refusal("Cache keepalive needs an Anthropic Messages model", 409);
        keepalive.setEnabled(command.enabled);
        return keepalive.status();
      }

      case "bash": {
        // shortcut: shell/agent work stays mutually exclusive; parallel execution needs pending-result, compaction and Stop reconciliation.
        if (this.isRunning()) {
          throw Object.assign(refusal("Cannot run a shell command while the session is busy", 409), { code: "bash_busy" });
        }
        const bashCommand = command.command as string;
        const excludeFromContext = command.excludeFromContext === true;
        const controller = new AbortController();
        this.userBashAbortController = controller;
        if (this.extensionUiAbortController.signal.aborted) this.extensionUiAbortController = new AbortController();
        try {
          const hooked = await this.inner.extensionRunner.emitUserBash?.({
            type: "user_bash", command: bashCommand, excludeFromContext, cwd: this.cwd,
          }).catch((error: unknown) => {
            // The SDK runner already emitted extension_error; never fall back to a local shell.
            throw Object.assign(new Error(error instanceof Error ? error.message : String(error)), { code: EXTENSION_REPORTED_CODE });
          });
          controller.signal.throwIfAborted();
          if (!this.isAlive()) throw refusal("Session is closing", 409);
          let result;
          if (hooked?.result) {
            result = hooked.result;
            this.inner.recordBashResult(bashCommand, result, { excludeFromContext });
          } else {
            // A strict server-side order distinguishes back-to-back commands without an observed idle gap.
            this.lastBashOutputStartedAt = Math.max(Date.now(), this.lastBashOutputStartedAt + 1);
            this.bashOutput = {
              event: {
                type: "bash_output", id: typeof command.id === "string" ? command.id : randomUUID(),
                command: bashCommand, excludeFromContext, startedAt: this.lastBashOutputStartedAt, output: "",
              },
              timer: null,
            };
            result = await this.inner.executeBash(bashCommand, (chunk) => this.updateBashOutput(chunk), {
              excludeFromContext,
              // A remote executor owns its environment; do not inject host credentials or PATH.
              operations: hooked?.operations ?? createProjectCommandBashOperations({
                shellPath: this.inner.settingsManager.getShellPath(),
              }),
            });
          }
          this.persistCommandOnlySession();
          return result;
        } finally {
          this.userBashAbortController = null;
          this.clearBashOutput();
          this.resetIdleTimer();
          invalidateSessionListCache();
          this.resumeReportsWhenIdle();
        }
      }

      case "stop_command": {
        return { stopped: this.bash?.stop(command.toolCallId as string) ?? false };
      }

      case "abort_bash": {
        this.bashStopGeneration += 1;
        this.markForcedIdleAfterStop();
        this.userBashAbortController?.abort();
        this.extensionUiAbortController.abort(new DOMException("Extension UI cancelled by Stop", "AbortError"));
        this.inner.abortBash();
        return null;
      }

        default:
          throw refusal(`Unsupported command: ${type}`, 400);
      }
    } catch (error) {
      if ((type === "fork" || type === "fork_branch") && error instanceof SessionForkError) {
        throw Object.assign(refusal(error.message, error.code === "not_found" ? 404 : 409), { code: error.code });
      }
      throw error;
    } finally {
      if (tracksMutation) this.activeMutatingCommands = Math.max(0, this.activeMutatingCommands - 1);
      this.checkExtensionShutdown();
    }
  }

  private closeStreams(): void {
    for (const listener of this.closeListeners) {
      try { listener(); } catch { /* one consumer must not block shutdown */ }
    }
    this.closeListeners.clear();
  }

  destroy(): void {
    if (!this._alive) return;
    this._closing = true;
    this._alive = false;
    if (!this.extensionShutdownRequested) this.closeStreams();
    if (this.idleTimer) clearTimeout(this.idleTimer);
    this.cacheKeepalive?.stop();
    this.directImageAbortController?.abort(new DOMException("Session closed", "AbortError"));
    this.userBashAbortController?.abort();
    if (this.inner.isBashRunning) this.inner.abortBash();
    this.unsubscribe?.();
    this.cancelExtensionUi();
    this.extensionUiAbortController.abort(new DOMException("Session closed", "AbortError"));
    this.pendingUiResponses.clear();
    this.pendingUiRequests.clear();
    this.activeToolEvents.clear();
    this.clearBashOutput();
    const finishDispose = () => {
      try {
        this.inner.dispose();
      } finally {
        try {
          this.onDestroyCallback?.();
        } finally {
          if (this.extensionShutdownRequested) {
            invalidateSessionPathCache(this.sessionId);
            if (this.sessionFile) globalThis.__piSessionReadCache?.delete(this.sessionFile);
            invalidateSessionListCache();
            this.extensionShutdownComplete = true;
            this.emit({ type: "session_ended", sessionId: this.sessionId });
            this.closeStreams();
          }
          this.resolveDisposed();
        }
      }
    };

    // Always emit session_shutdown before dispose, even when callers skip
    // shutdown() (process exit, direct destroy). Await when possible so
    // extension MCP children can reap before the runner is invalidated.
    const shutdown = this.emitSessionShutdown();
    if (!shutdown) {
      finishDispose();
      return;
    }

    void shutdown
      .catch((error) => {
        console.error(
          "[pi-web] session_shutdown before dispose failed:",
          error instanceof Error ? error.message : error,
        );
      })
      .finally(finishDispose);
  }

  private emitSessionShutdown(): Promise<void> | undefined {
    if (this.sessionShutdownEmitted) return;
    this.sessionShutdownEmitted = true;
    const runner = this.inner.extensionRunner;
    const emit = runner?.emit;
    if (typeof emit !== "function") return;
    return withShutdownDeadline((async () => emit.call(runner, { type: "session_shutdown", reason: "quit" }))());
  }

  async shutdown(): Promise<void> {
    if (this.shutdownPromise) return this.shutdownPromise;
    if (!this._alive) return;

    // Close admission synchronously before the first await so a concurrent API
    // request cannot start work that dispose() would immediately abort.
    this._closing = true;
    this.cancelExtensionUi();
    this.shutdownPromise = (async () => {
      try {
        try {
          await withShutdownDeadline(this.waitForExtensionsBound(), "session_start");
        } catch (error) {
          console.error(
            "[pi-web] extension binding failed before session shutdown:",
            error instanceof Error ? error.message : error,
          );
        }
        await this.emitSessionShutdown();
      } finally {
        this.destroy();
      }
    })();
    return this.shutdownPromise;
  }

  private cancelExtensionUi(): void {
    for (const pending of Array.from(this.pendingUiResponses.values())) pending.cancel();
    for (const id of Array.from(this.activeCustomUis.keys())) this.closeCustomUi(id, undefined);
  }

  private resolveExtensionUiResponse(response: ExtensionUiResponse): void {
    const pending = this.pendingUiResponses.get(response.id);
    if (!pending) return;
    pending.resolve(response);
  }

  private getCustomUiWidth(options: unknown): number {
    if (!options || typeof options !== "object") return DEFAULT_CUSTOM_UI_COLUMNS;
    const overlayOptions = (options as { overlayOptions?: unknown }).overlayOptions;
    const resolved = typeof overlayOptions === "function" ? overlayOptions() : overlayOptions;
    if (!resolved || typeof resolved !== "object") return DEFAULT_CUSTOM_UI_COLUMNS;
    const width = (resolved as { width?: unknown }).width;
    return typeof width === "number" && Number.isFinite(width)
      ? Math.max(40, Math.min(140, Math.round(width)))
      : 92;
  }

  private emitCustomUiRender(id: string, custom: ActiveCustomUi): void {
    let lines: readonly string[];
    try {
      lines = custom.component.render(custom.width);
    } catch (error) {
      lines = [`Extension custom UI render failed: ${error instanceof Error ? error.message : String(error)}`];
    }
    const event = {
      type: "extension_ui_request",
      id,
      method: "custom",
      lines,
    } as ExtensionUiRequest as AgentEvent;
    this.pendingUiRequests.set(id, event);
    this.emit(event);
  }

  private closeCustomUi(id: string, value: unknown): void {
    const custom = this.activeCustomUis.get(id);
    if (!custom || custom.settled) return;
    custom.settled = true;
    this.activeCustomUis.delete(id);
    this.pendingUiRequests.delete(id);
    try {
      custom.component.dispose?.();
    } catch {
      // Ignore dispose errors from extension UI components.
    }
    this.emit({
      type: "extension_ui_request",
      id,
      method: "custom",
      lines: [],
      closed: true,
    } as ExtensionUiRequest as AgentEvent);
    custom.resolve(value);
  }

  private handleExtensionUiInput(id: string, data: string): void {
    const custom = this.activeCustomUis.get(id);
    if (!custom) return;
    try {
      custom.component.handleInput?.(data);
      if (this.activeCustomUis.has(id)) this.emitCustomUiRender(id, custom);
    } catch (error) {
      this.closeCustomUi(id, undefined);
      this.emit({
        type: "extension_error",
        extensionPath: `custom-ui:${id}`,
        event: "custom_ui_input",
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  private requestExtensionCustomUi<T>(
    factory: unknown,
    options?: unknown,
  ): Promise<T> {
    if (!this.isAlive()) return Promise.reject(refusal("Session is closing; no dialog can be shown", 409));
    if (typeof factory !== "function") return Promise.resolve(undefined as T);

    const stopSignal = this.extensionUiAbortController.signal;
    if (stopSignal.aborted) return Promise.reject(stopSignal.reason);

    const id = randomUUID();
    const width = this.getCustomUiWidth(options);

    return new Promise<T>((resolve, reject) => {
      let completed = false;
      const tui = createHeadlessCustomUiTui(
        () => {
          const custom = this.activeCustomUis.get(id);
          if (custom) this.emitCustomUiRender(id, custom);
        },
        width,
      );
      const finish = (value: T) => {
        if (completed) return;
        completed = true;
        stopSignal.removeEventListener("abort", onStop);
        if (stopSignal.aborted) reject(stopSignal.reason);
        else resolve(value);
      };
      const done = (value: T) => {
        if (this.activeCustomUis.has(id)) {
          this.closeCustomUi(id, value);
        } else {
          finish(value);
        }
      };
      const onStop = () => done(undefined as T);
      stopSignal.addEventListener("abort", onStop, { once: true });

      Promise.resolve()
        .then(() => completed || !this.isAlive() ? undefined : factory(tui, PLAIN_TEXT_THEME, CUSTOM_UI_KEYBINDINGS, done))
        .then((component) => {
          if (completed || !this.isAlive()) {
            finish(undefined as T);
            try {
              (component as CustomUiComponent | undefined)?.dispose?.();
            } catch {
              // Ignore dispose errors from a component completed before mounting.
            }
            return;
          }
          if (!component || typeof component !== "object" || typeof (component as CustomUiComponent).render !== "function") {
            finish(undefined as T);
            return;
          }
          const custom: ActiveCustomUi = {
            component: component as CustomUiComponent,
            width,
            resolve: (value) => finish(value as T),
            settled: false,
          };
          this.activeCustomUis.set(id, custom);
          this.emitCustomUiRender(id, custom);
        })
        .catch((error) => {
          if (completed) return;
          this.emit({
            type: "extension_error",
            extensionPath: `custom-ui:${id}`,
            event: "custom_ui",
            error: error instanceof Error ? error.message : String(error),
          });
          finish(undefined as T);
        });
    });
  }

  private requestExtensionUi<T>(
    request: ExtensionUiRequestBody,
    defaultValue: T,
    parseResponse: (response: ExtensionUiResponse) => T,
    rawTimeout?: number,
    signal?: AbortSignal,
  ): Promise<T> {
    // As pi's TUI (`timeout > 0`): only a positive number is a deadline. One past setTimeout's
    // range (Infinity included) would fire at once, so it waits for the person, as there.
    const timeout = typeof rawTimeout === "number" && rawTimeout > 0 && rawTimeout <= 2_147_483_647
      ? rawTimeout
      : undefined;
    if (!this.isAlive()) return Promise.reject(refusal("Session is closing; no dialog can be shown", 409));
    if (signal?.aborted) return Promise.resolve(defaultValue);
    const stopSignal = this.extensionUiAbortController.signal;
    if (stopSignal.aborted) return Promise.reject(stopSignal.reason);
    const abortSignal = signal ? AbortSignal.any([signal, stopSignal]) : stopSignal;

    const id = randomUUID();
    const fullRequest = {
      type: "extension_ui_request",
      id,
      ...request,
      ...(timeout ? { timeout, expiresAt: Date.now() + timeout } : {}),
    };

    return new Promise((resolve, reject) => {
      let settled = false;
      let timeoutId: ReturnType<typeof setTimeout> | undefined;
      const cleanup = () => {
        if (timeoutId) clearTimeout(timeoutId);
        abortSignal.removeEventListener("abort", onAbort);
        this.pendingUiRequests.delete(id);
        this.pendingUiResponses.delete(id);
        this.emit({ type: "extension_ui_closed", id });
      };
      const settle = (value: T) => {
        if (settled) return;
        settled = true;
        cleanup();
        if (stopSignal.aborted) reject(stopSignal.reason);
        else resolve(value);
      };
      const onAbort = () => settle(defaultValue);

      if (timeout) timeoutId = setTimeout(() => settle(defaultValue), timeout);
      abortSignal.addEventListener("abort", onAbort, { once: true });

      this.pendingUiRequests.set(id, fullRequest as AgentEvent);
      this.pendingUiResponses.set(id, {
        resolve: (response) => settle(parseResponse(response)),
        cancel: () => settle(defaultValue),
      });
      this.emit(fullRequest as AgentEvent);
    });
  }

  private hasConnectedKeepAlive(): boolean {
    return this.subscriptions.some((subscription) => subscription.keepAlive);
  }

  private emitUiRequest(request: ExtensionUiRequestBody): void {
    this.emit({ type: "extension_ui_request", id: randomUUID(), ...request } as ExtensionUiRequest as AgentEvent);
  }

  private retainStartupNotice(event: AgentEvent, retain = true): void {
    if (retain) this.undeliveredNotices.push({ event, at: Infinity });
    this.emit(event, true);
  }

  private createExtensionUiContext(): ExtensionUiContextLike {
    return {
      select: (title, options, opts) => this.requestExtensionUi(
        { method: "select", title, options },
        undefined,
        (response) => "value" in response ? response.value : undefined,
        opts?.timeout,
        opts?.signal,
      ),
      confirm: (title, message, opts) => this.requestExtensionUi(
        {
          method: "confirm", title, message,
          // Pi Web's own tools may attach a card (RoutineApprovalCard); other clients read title/message.
          ...((opts as { piWebCard?: unknown } | undefined)?.piWebCard ? { card: (opts as { piWebCard: unknown }).piWebCard } : {}),
        },
        false,
        (response) => "confirmed" in response ? response.confirmed : false,
        opts?.timeout,
        opts?.signal,
      ),
      input: (title, placeholder, opts) => this.requestExtensionUi(
        { method: "input", title, ...(placeholder !== undefined ? { placeholder } : {}) },
        undefined,
        (response) => "value" in response ? response.value : undefined,
        opts?.timeout,
        opts?.signal,
      ),
      editor: (title, prefill, opts) => this.requestExtensionUi(
        { method: "editor", title, ...(prefill !== undefined ? { prefill } : {}) },
        undefined,
        (response) => "value" in response ? response.value : undefined,
        opts?.timeout,
        opts?.signal,
      ),
      notify: (message, type) => {
        const notice = {
          type: "extension_ui_request",
          method: "notify",
          message: stripAnsi(message),
          notifyType: type,
        } as const;
        if (!this.extensionBindingSettled) {
          const id = `startup-notify:${this.sessionId}:${this.diagnosticGeneration}:${createHash("sha256").update(JSON.stringify(notice)).digest("hex").slice(0, 16)}`;
          const retained = this.undeliveredNotices.filter((item) => typeof item.event.id === "string" && item.event.id.startsWith("startup-notify:"));
          if (retained.some((item) => item.event.id === id)) return;
          const event = { ...notice, id } as ExtensionUiRequest as AgentEvent;
          // Bound replay retention without suppressing live delivery or consuming diagnostic error slots.
          this.retainStartupNotice(event, retained.length < MAX_UNDELIVERED_NOTICES);
          return;
        }
        const event = { ...notice, id: randomUUID() };
        this.undeliveredNotices = [
          ...this.undeliveredNotices.filter((item) => item.at === Infinity),
          ...this.undeliveredNotices.filter((item) => item.at !== Infinity).concat({ event, at: Date.now() }).slice(-MAX_UNDELIVERED_NOTICES),
        ];
        this.emit(event);
      },
      onTerminalInput: () => () => {},
      setStatus: (key, text) => this.emitUiRequest({ method: "setStatus", statusKey: key, statusText: text }),
      setWorkingMessage: () => {},
      setWorkingVisible: () => {},
      setWorkingIndicator: () => {},
      setHiddenThinkingLabel: () => {},
      setWidget: (key, content, options) => {
        if (content !== undefined && !Array.isArray(content)) return;
        this.emitUiRequest({ method: "setWidget", widgetKey: key, widgetLines: content, widgetPlacement: options?.placement });
      },
      setFooter: () => {},
      setHeader: () => {},
      setTitle: (title) => this.emitUiRequest({ method: "setTitle", title }),
      custom: <T = unknown>(factory: unknown, options?: unknown) => this.requestExtensionCustomUi<T>(factory, options),
      pasteToEditor: (text) => {
        this.emit({ type: "editor_paste", text });
      },
      setEditorText: (text) => this.emitUiRequest({ method: "set_editor_text", text }),
      getEditorText: () => "",
      addAutocompleteProvider: () => {},
      setEditorComponent: () => {},
      getEditorComponent: () => undefined,
      get theme() { return WEB_EXTENSION_THEME; },
      getAllThemes: () => [],
      getTheme: () => undefined,
      setTheme: () => ({ success: false, error: "Theme switching is not supported in Pi Web extension UI yet" }),
      getToolsExpanded: () => false,
      setToolsExpanded: () => {},
    };
  }

  private createExtensionCommandContextActions(): ExtensionCommandContextActionsLike {
    return {
      waitForIdle: async () => {
        const agent = this.inner.agent as { waitForIdle?: () => Promise<void> };
        await agent.waitForIdle?.();
      },
      newSession: async () => ({ cancelled: true }),
      fork: async () => ({ cancelled: true }),
      navigateTree: (targetId, options) => this.navigateTree(targetId, { ...options, allowSameLeaf: true }),
      switchSession: async () => ({ cancelled: true }),
      reload: async () => {
        // As pi's TUI: a command runs inside its own prompt, so the pending prompt
        // does not count; only a streaming or compacting turn does.
        const busy = this.inner.isStreaming
          ? "Wait for the current response to finish before reloading."
          : this.inner.isCompacting
            ? "Wait for compaction to finish before reloading."
            : null;
        if (busy) {
          this.emitUiRequest({ method: "notify", notifyType: "warning", message: busy });
          return;
        }
        this.syncProjectTrust();
        this.beginExtensionReload();
        try {
          await this.inner.reload({
            beforeSessionStart: () => {
              this.inner.extensionRunner.setUIContext?.(this.createExtensionUiContext(), EXTENSION_MODE);
            },
          });
        } finally { this.reportExtensionIssues(); }
      },
    };
  }

  private reportDiagnosticEvent(event: AgentEvent): void {
    const id = `extension-diagnostic:${this.sessionId}:${this.diagnosticGeneration}:${createHash("sha256").update(JSON.stringify(event)).digest("hex").slice(0, 16)}`;
    if (this.undeliveredNotices.some((item) => item.event.id === id)) return;
    const count = this.undeliveredNotices.filter((item) => item.at === Infinity && typeof item.event.id === "string" && item.event.id.startsWith("extension-diagnostic:")).length;
    if (count >= 8) return;
    const notice = count === 7 ? {
      type: "extension_ui_request", id: `extension-diagnostic:${this.sessionId}:${this.diagnosticGeneration}:overflow`,
      method: "notify", notifyType: "warning", message: "", messageKey: "chat.extensionIssuesOmitted",
    } : { ...event, id };
    this.retainStartupNotice(notice);
  }

  reportExtensionIssues(diagnostics?: Parameters<typeof collectExtensionIssues>[0]["diagnostics"], modelsJsonError?: string): void {
    const issues = collectExtensionIssues({
      diagnostics, modelsJsonError,
      extensions: this.inner.resourceLoader?.getExtensions?.(),
      prompts: this.inner.resourceLoader?.getPrompts?.(),
    });
    for (const issue of issues) this.reportExtensionIssue(issue);
  }

  reportExtensionIssue(issue: ExtensionIssue): void {
    console.warn(`[pi-web] session ${this.sessionId}: ${issue.message}`);
    this.reportDiagnosticEvent({ type: "extension_ui_request", method: "notify", notifyType: issue.type, message: issue.message });
  }

  private beginExtensionReload(): void {
    this.diagnosticGeneration += 1;
    this.undeliveredNotices = this.undeliveredNotices.filter((item) => item.at !== Infinity);
    this.renewExtensionUiStop();
  }

  private renewExtensionUiStop(): AbortSignal {
    if (this.extensionUiAbortController.signal.aborted) this.extensionUiAbortController = new AbortController();
    return this.extensionUiAbortController.signal;
  }

  private async forkCancelledByExtension(entryId: string, position: "before" | "at"): Promise<boolean> {
    await this.waitForExtensionsBound();
    const signal = this.renewExtensionUiStop();
    const runner = this.inner.extensionRunner;
    if (!runner.hasHandlers?.("session_before_fork")) return false;
    const result = await runner.emit?.({ type: "session_before_fork", entryId, position });
    // pi logs and swallows a rejected dialog; Stop must not turn that into approval.
    return signal.aborted || (result as { cancel?: unknown } | undefined)?.cancel === true;
  }

  private validateCopyAfterHook(type: "fork" | "clone"): void {
    if (!this.isAlive()) throw refusal("Session is closing", 409);
    if (this.isSessionRunningForReplacement()) throw refusal(`Cannot ${type} while the session is running`, 409);
    if (this.activeMutatingCommands > 1) throw refusal(`Cannot ${type} while another session command is running`, 409);
    if (isRpcSessionFileMutationReserved(this.sessionId)) throw refusal("Session file is reserved for deletion", 409);
  }

  private syncProjectTrust(): void {
    const status = getProjectTrustStatus(this.cwd, getAgentDir());
    this.inner.settingsManager.setProjectTrusted(status.trusted);
  }
}

// Session registry

type SessionStartLock = Promise<{ session: AgentSessionWrapper; realSessionId: string }> & {
  registered?: Promise<void>;
};

declare global {
  var __piSessions: Map<string, AgentSessionWrapper> | undefined;
}

function getPausedAutomaticFollowUps(): Set<string> {
  return getGlobalSingleton<Set<string>>("__piPausedAutomaticFollowUps", () => new Set());
}

function getRegistry(): Map<string, AgentSessionWrapper> {
  if (!globalThis.__piSessions) {
    globalThis.__piSessions = new Map();
    const destroy = () => globalThis.__piSessions?.forEach((session) => session.destroy());
    const shutdown = () => {
      const sessions = Array.from(globalThis.__piSessions?.values() ?? []);
      void Promise.allSettled(sessions.map((session) => session.shutdown()));
    };
    // Node cannot await work from an exit handler; direct destruction starts
    // extension cleanup synchronously as a final best effort.
    process.once("exit", destroy);
    process.once("SIGINT", shutdown);
    process.once("SIGTERM", shutdown);
  }
  return globalThis.__piSessions;
}

function registerRpcWrapper(wrapper: AgentSessionWrapper): void {
  const registry = getRegistry();
  const sessionId = wrapper.sessionId;
  if (wrapper.sessionFile) cacheSessionPath(sessionId, wrapper.sessionFile);
  wrapper.onDestroy(() => {
    if (registry.get(sessionId) === wrapper) registry.delete(sessionId);
  });
  registry.set(sessionId, wrapper);
  wrapper.start();
  if (!wrapper.isChatOnly()) wrapper.beginExtensionBinding();
}

const SUBAGENT_CONTROLLER = createSubagentController({
  getSession: (sessionId) => getRegistry().get(sessionId),
  registerSession: (inner, options) => {
    const resources = readSubagentSessionResources(inner.sessionManager.getEntries() as unknown as SessionEntry[]);
    stampQueuedMessagesOnDelivery(inner.agent);
    const cacheKeepalive = applyAnthropicCacheTtlToSession(inner);
    const wrapper = new AgentSessionWrapper(inner, {
      cacheKeepalive,
      bash: options?.bash,
      chatOnly: options?.chatOnly,
      suppressCompletionNotifications: true,
      ...(resources?.exactSystemPrompt !== undefined
        ? { getExactSystemPrompt: () => resources.exactSystemPrompt! }
        : {}),
    });
    registerRpcWrapper(wrapper);
  },
  resolveSessionPath,
  openSessionForRead,
  reopenSession: async (sessionId, sessionPath, cwdOverride, parentModelRuntime) => {
    const { session } = await startRpcSession(sessionId, sessionPath, undefined, { cwdOverride, parentModelRuntime });
    return session;
  },
  isSessionFileMutationReserved: (sessionId) => getSessionFileMutations().has(sessionId),
  invalidateSessionList: invalidateSessionListCache,
});

const getBridgeSession = (sessionId: string) => getRegistry().get(sessionId);
installSubagentBridge(createSubagentBridge(SUBAGENT_CONTROLLER, getBridgeSession, listSubagentProfiles));
installSubagentBridge(createSubagentBridgeV2(SUBAGENT_CONTROLLER, getBridgeSession, listSubagentProfiles));

export function getSubagentRun(sessionId: string) {
  return SUBAGENT_CONTROLLER.get(sessionId);
}

export function steerSubagent(sessionId: string, message: string) {
  return SUBAGENT_CONTROLLER.steer(sessionId, message);
}

export function abortSubagent(sessionId: string) {
  return SUBAGENT_CONTROLLER.abort(sessionId);
}

export function sendSubagentUiMessage(sessionId: string, message: string) {
  return SUBAGENT_CONTROLLER.sendUiMessage(sessionId, message);
}

export { isSubagentQueued };

function getLocks(): Map<string, SessionStartLock> {
  return getGlobalSingleton<Map<string, SessionStartLock>>("__piStartLocks", () => new Map());
}

function assertSessionFileExists(sessionId: string, sessionFile: string): void {
  if (existsSync(sessionFile)) return;
  invalidateSessionPathCache(sessionId);
  invalidateSessionListCache();
  throw refusal("Session not found", 404);
}

const closingSessionWaits = new WeakMap<AgentSessionWrapper, { done: boolean; promise: Promise<void> }>();

function closingRpcSessionWait(sessionId: string): Promise<void> | null {
  const closing = getRegistry().get(sessionId);
  // Wrappers retained across a hot reload may lack the dispose barrier.
  if (!closing || closing.isAlive() || typeof closing.waitUntilDisposed !== "function") return null;
  let wait = closingSessionWaits.get(closing);
  if (!wait) {
    const entry = { done: false, promise: Promise.resolve() };
    // Binding and session_shutdown each have their own deadline.
    entry.promise = closing.waitUntilDisposed(2 * SESSION_SHUTDOWN_DEADLINE_MS + 1_000)
      .then((disposed) => {
        if (!disposed) console.warn(`[pi-web] session ${sessionId} is still shutting down; starting it again anyway`);
      })
      .finally(() => { entry.done = true; });
    closingSessionWaits.set(closing, entry);
    wait = entry;
  }
  return wait.done ? null : wait.promise;
}

/** Returns the title in effect: with `onlyIfUnnamed`, one set meanwhile (also by another process) wins. */
export async function renameRpcSession(
  sessionId: string,
  sessionFile: string,
  name: string,
  { onlyIfUnnamed = false }: { onlyIfUnnamed?: boolean } = {},
): Promise<string> {
  const keptName = (manager: Pick<SessionManager, "getSessionName">) => (onlyIfUnnamed && manager.getSessionName()?.trim()) || undefined;
  let observedStart: SessionStartLock | undefined;
  for (;;) {
    // Naming a stale wrapper would append beside another process's entries and hide them from later probes.
    evictRpcSessionIfDiskAhead(sessionId);
    const wrapper = getRpcSession(sessionId);
    if (wrapper?.isAlive()) {
      const kept = keptName(wrapper.inner.sessionManager);
      if (kept) return kept;
      // setSessionName emits to already-loaded extensions without awaiting session_start dialogs.
      wrapper.inner.setSessionName(name);
      return name;
    }
    const closing = closingRpcSessionWait(sessionId);
    if (closing) {
      await closing;
      continue;
    }
    const starting = getLocks().get(sessionId);
    if (starting && starting !== observedStart) {
      observedStart = starting;
      await (starting.registered ?? starting).catch(() => undefined);
      continue;
    }
    assertSessionFileExists(sessionId, sessionFile);
    // No await between checking ownership and appending to the file.
    const manager = SessionManager.open(sessionFile);
    const kept = keptName(manager);
    if (kept) return kept;
    manager.appendSessionInfo(name);
    return name;
  }
}

function normalizeRpcCwd(cwd: string): string {
  const resolvedCwd = resolve(cwd);
  try {
    return realpathSync(resolvedCwd);
  } catch {
    return resolvedCwd;
  }
}

function getStartingSessionCwds(): Map<string, number> {
  return getGlobalSingleton<Map<string, number>>("__piStartingSessionCwds", () => new Map());
}

function trackStartingSession(cwd: string): () => void {
  const startingCwds = getStartingSessionCwds();
  const key = normalizeRpcCwd(cwd);
  startingCwds.set(key, (startingCwds.get(key) ?? 0) + 1);
  return () => {
    const remaining = (startingCwds.get(key) ?? 1) - 1;
    if (remaining > 0) startingCwds.set(key, remaining);
    else startingCwds.delete(key);
  };
}

export function hasAppUpdateBlockingSessions(): boolean {
  return getLocks().size > 0
    || getSessionFileMutations().size > 0
    || getActiveSubagentRuns().length > 0
    || [...getRegistry().values()].some((session) => session.isBusyForFileMutation());
}

export function getRpcSession(sessionId: string): AgentSessionWrapper | undefined {
  return getRegistry().get(sessionId);
}

/**
 * Drop an idle wrapper whose session file was written by another process, so the
 * next read rebuilds it from disk.
 *
 * Deliberately refuses while a prompt, bash command, or in-flight start owns the
 * session: mid-run the wrapper owns the write path, so an external write then is
 * the unsupported concurrent-write case, not a stale read. Rebuilding is otherwise
 * safe because startRpcSession restores the persisted tool selection from the file
 * and the model from its model_change entries, exactly like a cold start.
 */
export function releaseRpcSessionForExternalWrite(sessionId: string): boolean {
  if (getLocks().has(sessionId)) return false;
  const wrapper = getRegistry().get(sessionId);
  if (!wrapper?.isAlive() || wrapper.isRunning() || wrapper.isBusyForFileMutation()) return false;
  if (getSessionFileMutations().has(sessionId)) return false;
  wrapper.destroy();
  return true;
}

/**
 * A live wrapper only reflects appends Pi Web itself made. When another pi process
 * (e.g. the TUI) appended to the same file, its newest entry is unknown to the wrapper:
 * drop the idle wrapper so the request rebuilds from the file. Returns whether it did;
 * a wrapper that is or became busy keeps serving.
 */
export function evictRpcSessionIfDiskAhead(sessionId: string): boolean {
  const rpc = getRpcSession(sessionId);
  if (!rpc?.isAlive()) return false;
  const filePath = rpc.sessionFile;
  if (!filePath || rpc.isRunning()) return false;

  let latest = probeLatestEntryId(filePath);
  // The newest entry outgrows the default 64 KiB window (an image result): widen it. The probe caps
  // the window at the file size, where no line is cut, so this ends.
  for (let window = 256 * 1024; latest.overlongLine; window *= 4) latest = probeLatestEntryId(filePath, window);
  if (!latest.entryId || rpc.inner.sessionManager.getEntry(latest.entryId)) return false;
  if (!releaseRpcSessionForExternalWrite(sessionId)) return false;
  console.log(`[pi-web] session ${sessionId} changed on disk; rebuilding from the file`);
  return true;
}

/** Before a command that may write: never append to a branch another process has moved past. */
export function evictStaleRpcSession(sessionId: string, commandType: string): boolean {
  return !COMMANDS_BEFORE_READY.has(commandType) && evictRpcSessionIfDiskAhead(sessionId);
}

function getSessionFileMutations(): Set<string> {
  return getGlobalSingleton<Set<string>>("__piSessionFileMutations", () => new Set());
}

export function isRpcSessionFileMutationReserved(sessionId: string): boolean {
  return getSessionFileMutations().has(sessionId);
}

/**
 * Reserve session files for a destructive mutation and close idle wrappers.
 * Returns null when any session is starting, running, mutating, or already reserved.
 */
export async function reserveRpcSessionFileMutation(
  sessionIds: readonly string[],
): Promise<(() => void) | null> {
  const ids = [...new Set(sessionIds.filter(Boolean))];
  const reservations = getSessionFileMutations();
  const locks = getLocks();
  if (ids.some((id) => reservations.has(id) || locks.has(id))) return null;

  const wrappers = ids
    .map((id) => getRegistry().get(id))
    .filter((wrapper): wrapper is AgentSessionWrapper => Boolean(wrapper));
  if (getActiveSubagentRuns().some((run) => ids.includes(run.sessionId))) return null;
  if (wrappers.some((wrapper) => wrapper.isBusyForFileMutation())) return null;

  for (const id of ids) reservations.add(id);
  const release = () => {
    for (const id of ids) reservations.delete(id);
  };
  try {
    await Promise.all(wrappers.map((wrapper) => wrapper.shutdown()));
    return release;
  } catch (error) {
    release();
    throw error;
  }
}

export interface SetRpcSessionToolsResult {
  session: AgentSessionWrapper;
  sessionId: string;
  recreated: boolean;
}

/**
 * Persist a normal session's tool selection and rebuild when resource policy changes.
 *
 * An undefined `requestedToolNames` returns the session to Pi's configured
 * `defaultTools`: the pin is retracted by a `cleared` entry and the session is
 * rebuilt, because the loadout that settings.json resolves to is only known once
 * Pi builds the session.
 */
export async function setRpcSessionTools(
  sessionId: string,
  sessionFile: string | undefined,
  requestedToolNames: unknown,
): Promise<SetRpcSessionToolsResult> {
  const toolNames = requestedToolNames === undefined
    ? undefined
    : validateSessionToolSelection(requestedToolNames);
  const pending = getLocks().get(sessionId) ?? closingRpcSessionWait(sessionId);
  if (pending) {
    await pending.catch(() => undefined);
    return setRpcSessionTools(sessionId, sessionFile, requestedToolNames);
  }
  const existing = getRpcSession(sessionId);

  if (!existing?.isAlive()) {
    if (!sessionFile) throw refusal("Session not found", 404);
    assertSessionFileExists(sessionId, sessionFile);
    const manager = SessionManager.open(sessionFile, undefined);
    if (readSubagentSessionResources(manager.getEntries() as unknown as SessionEntry[])) {
      throw refusal("Subagent tool selection is fixed by its profile", 409);
    }
    if (toolNames === undefined) appendClearedSessionToolSelection(manager);
    else appendSessionToolSelection(manager, toolNames);
    invalidateSessionListCache();
    const started = await startRpcSession(sessionId, sessionFile, undefined);
    return { session: started.session, sessionId: started.realSessionId, recreated: false };
  }

  if (existing.isRunning()) throw refusal("Cannot change tools while the session is running", 409);
  if (readSubagentSessionResources(existing.inner.sessionManager.getEntries() as unknown as SessionEntry[])) {
    throw refusal("Subagent tool selection is fixed by its profile", 409);
  }

  const hasCurrentResourcePolicy = typeof existing.isChatOnly === "function"
    && typeof existing.setActiveToolSelection === "function";
  // Returning to configured defaults always rebuilds: the resolved loadout is not
  // known until Pi builds the session.
  const crossesChatOnlyBoundary = toolNames === undefined
    || !hasCurrentResourcePolicy
    || existing.isChatOnly() !== (toolNames.length === 0);
  if (toolNames === undefined) appendClearedSessionToolSelection(existing.inner.sessionManager);
  else appendSessionToolSelection(existing.inner.sessionManager, toolNames);
  invalidateSessionListCache();

  if (toolNames !== undefined && !crossesChatOnlyBoundary) {
    existing.setActiveToolSelection(toolNames);
    return { session: existing, sessionId, recreated: false };
  }

  const persistedFile = existing.sessionFile && existsSync(existing.sessionFile)
    ? existing.sessionFile
    : undefined;
  const sessionCwd = existing.cwd;
  const startupOptions = typeof existing.startupOptions === "function"
    ? existing.startupOptions()
    : {
        initialModel: existing.inner.model && { provider: existing.inner.model.provider, modelId: existing.inner.model.id },
        allowInitialModelFallback: true,
        persistStartupPreferences: false,
        ...(THINKING_LEVEL_NAMES.has(existing.inner.thinkingLevel as ThinkingLevel)
          ? { thinkingLevel: existing.inner.thinkingLevel as ThinkingLevel } : {}),
      };
  await existing.shutdown();

  if (persistedFile) {
    const started = await startRpcSession(sessionId, persistedFile, undefined, startupOptions);
    return { session: started.session, sessionId: started.realSessionId, recreated: true };
  }

  const started = await startRpcSession(`__recreate__${randomUUID()}`, "", sessionCwd, {
    ...(toolNames !== undefined ? { toolNames } : {}),
    ...startupOptions,
  });
  return { session: started.session, sessionId: started.realSessionId, recreated: true };
}

export interface BugReportOutcome {
  delivery: "upload" | "zip";
  id: string;
  path?: string;
  error?: string;
}

interface BugReportModules {
  bugReport: {
    BUG_REPORT_CUSTOM_ENTRY_TYPE: string;
    bugReportArchiveFileName(id: string): string;
    collectBugReportMetadata(options: Record<string, unknown>): { id: string; createdAt: string; hint: string | null };
    collectBugReportDiagnostics(sessionManager: SessionManager, crashes?: unknown[]): unknown;
    writeBugReportArchive(bundle: unknown, filePath: string): Promise<void>;
  };
  bugReportUpload: { uploadBugReport(bundle: unknown): Promise<{ id: string }> };
  crashLog: { readCrashLog(): unknown[]; clearCrashLog(): void };
}

let bugReportModulesPromise: Promise<BugReportModules> | null = null;

// /bug is a TUI-only command upstream: its building blocks live in the SDK at
// dist/core/bug-report.js but are not exported from the package entry, so load
// them by file path (available since pi 0.86.0).
function loadBugReportModules(): Promise<BugReportModules> {
  bugReportModulesPromise ??= (async () => {
    const base = join(getPackageDir(), "dist/core");
    const load = (file: string) => import(pathToFileURL(join(base, file)).href);
    const [bugReport, bugReportUpload, crashLog] = await Promise.all([
      load("bug-report.js"),
      load("bug-report-upload.js"),
      load("crash-log.js"),
    ]);
    return { bugReport, bugReportUpload, crashLog } as BugReportModules;
  })();
  return bugReportModulesPromise;
}

/** Mirror the TUI /bug flow with privacy-safe defaults: no transcript, no model-written summary. */
async function runBugReport(session: AgentSessionLike, hint: string | undefined): Promise<BugReportOutcome> {
  const { bugReport, bugReportUpload, crashLog } = await loadBugReportModules();
  const crashes = crashLog.readCrashLog();
  const extensions = session.resourceLoader.getExtensions();
  const bundle = {
    metadata: bugReport.collectBugReportMetadata({
      hint,
      sessionId: session.sessionId,
      cwd: session.sessionManager.getCwd(),
      includeSession: false,
      includeSummary: false,
      messageCount: session.messages.length,
      model: session.model,
      modelRuntime: session.modelRuntime,
      thinkingLevel: session.thinkingLevel,
      extensions: extensions.extensions,
      extensionErrors: extensions.errors,
      globalSettings: session.settingsManager.getGlobalSettings(),
      projectSettings: session.settingsManager.getProjectSettings(),
    }),
    diagnostics: bugReport.collectBugReportDiagnostics(session.sessionManager, crashes),
  };
  const record = (delivery: Record<string, unknown>) => {
    session.sessionManager.appendCustomEntry(bugReport.BUG_REPORT_CUSTOM_ENTRY_TYPE, {
      id: bundle.metadata.id,
      createdAt: bundle.metadata.createdAt,
      hint: bundle.metadata.hint,
      sessionIncluded: false,
      summaryIncluded: false,
      ...delivery,
    });
    if (crashes.length > 0) crashLog.clearCrashLog();
    invalidateSessionListCache();
  };
  try {
    const result = await bugReportUpload.uploadBugReport(bundle);
    record({ delivery: "upload" });
    return { delivery: "upload", id: result.id };
  } catch (error) {
    const archivePath = join(session.sessionManager.getCwd(), bugReport.bugReportArchiveFileName(bundle.metadata.id));
    await bugReport.writeBugReportArchive(bundle, archivePath);
    record({ delivery: "zip", path: archivePath });
    return {
      delivery: "zip",
      id: bundle.metadata.id,
      path: archivePath,
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

function runtimeMessageText(entry: SessionMessageEntry): string {
  if (entry.message.role === "bashExecution") return "";
  const content = entry.message.content;
  if (typeof content === "string") return content;
  return content
    .map((block) => block.type === "text" ? block.text : "")
    .filter(Boolean)
    .join(" ");
}

function runtimeMessageActivityMs(entry: SessionMessageEntry): number | undefined {
  if (entry.message.role !== "user" && entry.message.role !== "assistant") return undefined;
  if (typeof entry.message.timestamp === "number") return entry.message.timestamp;
  const timestamp = new Date(entry.timestamp).getTime();
  return Number.isNaN(timestamp) ? undefined : timestamp;
}

/**
 * Return live sessions that should be visible in the session list. Pi delays
 * the first JSONL flush until a user or assistant message exists, so an accepted new
 * prompt must temporarily be described from its in-memory SessionManager.
 */
export function getRpcSessionInfos(): SessionInfo[] {
  const sessions: SessionInfo[] = [];
  const activeSubagents = new Map(getActiveSubagentRuns().map((run) => [run.sessionId, run]));
  for (const session of getRegistry().values()) {
    if (!session.isAlive()) continue;

    const manager = session.inner.sessionManager;
    const header = manager.getHeader();
    const entries = manager.getEntries() as unknown as Array<
      { type: string; timestamp: string; customType?: string; details?: unknown } | SessionMessageEntry
    >;
    const messages = entries.filter((entry): entry is SessionMessageEntry => entry.type === "message");
    const firstUserMessage = messages.find((entry) => entry.message.role === "user");
    const imageResults = entries.filter((entry): entry is { type: string; timestamp: string; customType?: string; details?: unknown } => (
      entry.type === "custom_message" && "customType" in entry && entry.customType === IMAGE_RESULT_TYPE
    ));
    const firstImagePrompt = (imageResults[0]?.details as { prompt?: unknown } | undefined)?.prompt;
    const sessionFile = manager.getSessionFile() ?? session.sessionFile;
    const persisted = Boolean(sessionFile && existsSync(sessionFile));
    const subagent = readSubagentRun(entries as unknown as SessionEntry[], header?.id ?? session.sessionId, sessionFile ?? "");
    // Same rule as the disk scan, so a routine's run stays out of the sidebar while it runs too.
    const routineMarks: RoutineMarks = {};
    for (const entry of entries) foldRoutineMarks(routineMarks, entry);

    // An ensure_session call creates an idle, empty runtime while the composer
    // loads commands. Do not leak it into history before a prompt is accepted.
    if (!persisted && (!session.isRunning() || !firstUserMessage)) continue;

    const created = header?.timestamp
      ?? entries[0]?.timestamp
      ?? new Date().toISOString();
    const headerTimestamp = new Date(created).getTime();
    let lastActivityMs = Number.isNaN(headerTimestamp) ? Date.now() : headerTimestamp;
    for (const message of messages) {
      const activityMs = runtimeMessageActivityMs(message);
      if (activityMs !== undefined) lastActivityMs = Math.max(lastActivityMs, activityMs);
    }
    for (const image of imageResults) {
      const activityMs = new Date(image.timestamp).getTime();
      if (!Number.isNaN(activityMs)) lastActivityMs = Math.max(lastActivityMs, activityMs);
    }

    sessions.push({
      path: sessionFile ?? "",
      id: header?.id ?? session.sessionId,
      cwd: header?.cwd ?? session.cwd,
      name: manager.getSessionName(),
      created,
      modified: new Date(lastActivityMs).toISOString(),
      messageCount: messages.length + imageResults.length,
      firstMessage: getSessionFirstMessagePreview(
        firstUserMessage
          ? runtimeMessageText(firstUserMessage) || "(no messages)"
          : typeof firstImagePrompt === "string" && firstImagePrompt.trim() ? firstImagePrompt : "(no messages)",
      ),
      ...(subagent ? {
        parentSessionId: subagent.parentSessionId,
        relation: {
          kind: "subagent" as const,
          parentSessionId: subagent.parentSessionId,
          profile: subagent.profile,
          description: subagent.description,
          status: activeSubagents.get(session.sessionId)?.status
            ?? (session.isRunning() ? "running" as const : subagent.status),
          ...(session.inner.model ? { model: { provider: session.inner.model.provider, id: session.inner.model.id } } : {}),
          thinkingLevel: session.inner.thinkingLevel,
        },
      } : {}),
      ...routineMarksInfo(routineMarks, Boolean(header?.parentSession)),
      transient: !persisted,
    });
  }
  const listedIds = new Set(sessions.map((session) => session.id));
  for (const run of activeSubagents.values()) {
    if (listedIds.has(run.sessionId)) continue;
    const parent = getRegistry().get(run.parentSessionId);
    sessions.push({
      path: run.sessionPath,
      id: run.sessionId,
      cwd: parent?.cwd ?? "",
      name: run.description,
      created: run.createdAt,
      modified: run.createdAt,
      messageCount: 0,
      firstMessage: getSessionFirstMessagePreview(run.task || "(no messages)"),
      parentSessionId: run.parentSessionId,
      relation: {
        kind: "subagent",
        parentSessionId: run.parentSessionId,
        profile: run.profile,
        description: run.description,
        status: run.status,
      },
      transient: !run.sessionPath || !existsSync(run.sessionPath),
    });
  }
  return sessions;
}

export function hasBusyRpcSessionForCwd(cwd: string): boolean {
  const targetCwd = normalizeRpcCwd(cwd);
  if (getStartingSessionCwds().has(targetCwd)) return true;
  return Array.from(getRegistry().values()).some(
    (session) => normalizeRpcCwd(session.cwd) === targetCwd && session.isRunning(),
  );
}

export async function destroyRpcSessionsForCwd(cwd: string): Promise<number> {
  const targetCwd = normalizeRpcCwd(cwd);
  const sessions = Array.from(getRegistry().values()).filter(
    (session) => normalizeRpcCwd(session.cwd) === targetCwd,
  );
  await Promise.all(sessions.map((session) => session.shutdown()));
  return sessions.length;
}

function collectRpcSessionStats(collect: (session: AgentSessionWrapper, id: string) => void): void {
  for (const [id, session] of getRegistry()) collect(session, session.sessionId || id);
}

function collectRpcSessionIds(include: (session: AgentSessionWrapper) => boolean | undefined, ids = new Set<string>()): string[] {
  collectRpcSessionStats((session, id) => { if (include(session)) ids.add(id); });
  return [...ids];
}

export function getRunningRpcSessionIds(): string[] {
  return collectRpcSessionIds((session) => session.isRunning());
}

/** Subset of getRunningRpcSessionIds(): the runs waiting on a person, so the sidebar can tell them apart. */
export function getAwaitingInputRpcSessionIds(): string[] {
  return collectRpcSessionIds((session) => session.isAwaitingInput?.());
}

/** Session id -> what a waiting run asks (truncated), for the sidebar row's title and menu header. */
export function getAwaitingInputRpcSessionReasons(): Record<string, string> {
  const reasons: Record<string, string> = {};
  collectRpcSessionStats((session, id) => {
    const reason = session.awaitingInputReason?.();
    if (reason) reasons[id] = reason;
  });
  return reasons;
}

/** Session id -> next scheduled cache refresh, for sessions whose keepalive is actually spending. */
export function getCacheKeepaliveRpcSessions(): Record<string, number> {
  const sessions: Record<string, number> = {};
  collectRpcSessionStats((session, id) => {
    const next = session.cacheKeepaliveNextRefreshAt?.();
    if (next != null) sessions[id] = next;
  });
  return sessions;
}

export function getCompletionNotificationSuppressedRpcSessionIds(): string[] {
  // Stop survives wrapper replacement and pauses reports until an accepted user prompt.
  return collectRpcSessionIds((session) => session.isRunning() && session.hasSuppressedCompletionNotifications(), new Set(getPausedAutomaticFollowUps()));
}

function openParentModelRuntime(entries: readonly SessionEntry[]): ModelRuntime | undefined {
  const parentId = readSubagentMetadata(entries)?.parentSessionId;
  const parent = parentId ? getRegistry().get(parentId) : undefined;
  return parent?.isAlive() ? parent.inner.modelRuntime as unknown as ModelRuntime : undefined;
}

/**
 * Get or create an AgentSession for the given session.
 * For new sessions (sessionFile === ""), pi generates its own id.
 * New sessions resolve enabledModels before construction so the initial model,
 * thinking pin, and SDK scopedModels share one settings snapshot.
 * Pass options.toolNames to pre-configure active tools (empty = all disabled).
 */
export async function startRpcSession(
  sessionId: string,
  sessionFile: string,
  cwd: string | undefined,
  options: RpcSessionStartOptions = {},
): Promise<{ session: AgentSessionWrapper; realSessionId: string }> {
  assertAppNotUpdating();
  const { cwdOverride } = options;
  if (getSessionFileMutations().has(sessionId)) {
    throw refusal("Session file is being modified", 409);
  }
  const requestedToolNames = options.toolNames === undefined
    ? undefined
    : validateSessionToolSelection(options.toolNames);
  const registry = getRegistry();
  const locks = getLocks();

  const inflight = locks.get(sessionId);
  if (inflight) return inflight;

  const existing = registry.get(sessionId);
  if (existing?.isAlive()) return { session: existing, realSessionId: sessionId };

  const closingWait = closingRpcSessionWait(sessionId);
  if (closingWait) {
    const waiting: SessionStartLock = closingWait.then(() => {
      if (locks.get(sessionId) === waiting) locks.delete(sessionId);
      return startRpcSession(sessionId, sessionFile, cwd, options);
    });
    waiting.registered = closingWait;
    locks.set(sessionId, waiting);
    return waiting;
  }

  let sessionManager: SessionManager;
  if (sessionFile) {
    assertSessionFileExists(sessionId, sessionFile);
    sessionManager = (cwdOverride === undefined ? takeCachedSessionForRpc(sessionFile) : undefined)
      ?? SessionManager.open(sessionFile, dirname(sessionFile), cwdOverride);
  } else {
    if (!cwd) throw refusal("cwd is required for a new session", 400);
    sessionManager = SessionManager.create(cwd, undefined);
  }
  // A tool rebuild while a session_start dialog held startup carries the original intent, not the stand-in.
  const pendingSelection = options.startupSelection;
  const initialModel = options.initialModel ?? pendingSelection?.model;
  const allowInitialModelFallback = options.allowInitialModelFallback ?? pendingSelection?.allowInitialModelFallback;
  const thinkingLevel = options.thinkingLevel ?? pendingSelection?.thinkingLevel;
  const persistStartupPreferences = options.persistStartupPreferences ?? pendingSelection?.persistStartupPreferences ?? true;
  const sideParentId = sideChatParentId(sessionManager.getHeader());
  const sessionCwd = sessionManager.getCwd();
  const sessionEntries = sessionManager.getEntries() as unknown as SessionEntry[];
  const headerCwd = sessionManager.getHeader()?.cwd ?? sessionCwd;
  const subagentMetadata = sessionFile ? readSubagentMetadata(sessionEntries) : null;
  const subagentResources = sessionFile ? readSubagentSessionResources(sessionEntries, headerCwd) : null;
  const parentModelRuntime = subagentResources ? options.parentModelRuntime ?? openParentModelRuntime(sessionEntries) : undefined;
  const persistedToolNames = subagentResources ? undefined : readSessionToolSelection(sessionEntries);
  const selectedToolNames = subagentResources?.tools ?? persistedToolNames ?? requestedToolNames;
  if (!subagentResources && persistedToolNames === undefined && requestedToolNames !== undefined) {
    appendSessionToolSelection(sessionManager, requestedToolNames);
  }
  const subagentLoadsResources = Boolean(
    subagentResources?.loadExtensions || subagentResources?.loadSkills
    || (subagentResources && subagentUsesBuiltinExtensions(subagentResources))
    || subagentResources?.providerExtensions?.length,
  );
  const chatOnly = selectedToolNames?.length === 0 && !subagentLoadsResources;
  const finishStartingSession = trackStartingSession(sessionCwd);
  let registered!: () => void;
  const registration = new Promise<void>((resolve) => { registered = resolve; });
  const starting: SessionStartLock = (async () => {
    // Some extensions access the SDK's global theme even outside the terminal UI.
    if (!chatOnly) initTheme();
    const agentDir = getAgentDir();
    // Chat only's prompt is the session's context files. Resolved per run through
    // the inline extension below, not captured here: a /reload re-reads them, and
    // .pi/extensions is left out because chatOnly already disables extensions.
    const readChatOnlySystemPrompt = () => (
      contextFilesSystemPrompt(loadProjectContextFiles({ cwd: sessionCwd, agentDir })) || " "
    );
    const chatOnlyExtension = chatOnly && !subagentResources
      ? createExactSystemPromptExtension(readChatOnlySystemPrompt)
      : undefined;
    // Per-project feature switches (sub-agents, images) are keyed by the sidebar project root.
    // Kick off independent async startup work in parallel instead of awaiting sequentially.
    const projectRootPromise = !chatOnly && !subagentResources
      ? resolveProject(sessionCwd).then((info) => info.projectRoot)
      : Promise.resolve(sessionCwd);
    if (!chatOnly && !subagentResources) void createBuiltinExtensions().catch(() => {});
    const streamMarkerPromise = loadRuntimeStreamMarker();

    // Determine which tools to pass based on requested toolNames.
    // Since v0.68.0, session creation expects string[] tool names instead of Tool[] instances.
    // A subagent's tools come from its snapshot (subagentToolOptions below), not from this allow-list.
    let toolsOption: string[] | undefined;
    if (!subagentResources && selectedToolNames !== undefined) {
      // toolNames === [] -> "all off" (an empty allow-list disables every tool).
      // Otherwise DO NOT pass a builtin-only allow-list: passing CODING_TOOL_NAMES
      // set allowedToolNames to coding builtins only, which filtered every
      // extension/package-provided tool (e.g. subagents, web access) out of the
      // tool registry — so they were unavailable in Pi Web sessions even though the
      // `pi` CLI keeps them. Leaving the allow-list unset lets the SDK register all
      // tools (and activate extension tools); we narrow the ACTIVE set below.
      toolsOption = selectedToolNames.length === 0 ? [] : undefined;
    }

    // Build services first so extension-registered providers are available
    // before the SDK restores the saved model from the session file.
    // Gate untrusted project extensions so opening a repository does not run
    // its .pi/extensions code automatically (see lib/project-trust.ts, #236).
    // A subagent resolves resources from its parent's directory (the header cwd);
    // a resumed isolated run only works in the tmpdir worktree (cwdOverride).
    const configCwd = subagentResources ? headerCwd : sessionCwd;
    const trustReloadOptions = subagentResources
      ? subagentLoadsResources
        ? projectTrustReloadOptions(configCwd, agentDir)
        : undefined
      : chatOnly
        ? undefined
        : projectTrustReloadOptions(sessionCwd, agentDir);
    // Chat only and resource-less subagents pass no trust callback, yet the loader still
    // resolves (and installs) project packages: never default an untrusted project to trusted.
    const settingsManager = SettingsManager.create(configCwd, agentDir, {
      projectTrusted: getProjectTrustStatus(configCwd, agentDir).trusted,
    });
    const [projectRoot, subagentBuiltins] = await Promise.all([
      projectRootPromise,
      subagentResources
        ? subagentBuiltinExtensionOptions(subagentResources, configCwd, agentDir, settingsManager)
        : Promise.resolve(undefined),
    ]);
    const bash = new BashSupervisor();
    const services = await createAgentSessionServices({
      cwd: configCwd,
      agentDir,
      settingsManager,
      ...(parentModelRuntime ? { modelRuntime: parentModelRuntime } : {}),
      resourceLoaderOptions: subagentResources
        ? {
            noExtensions: !subagentResources.loadExtensions,
            extensionsOverride: (base) => reservePiWebImageTool(recordProviderExtensions(base)),
            noSkills: !subagentResources.loadSkills,
            noPromptTemplates: true,
            noThemes: true,
            ...subagentPromptLoaderOptions(
              { ...subagentResources, discoverContextFiles: Boolean(subagentResources.discoverContextFiles) },
              sessionCwd,
              configCwd,
              agentDir,
              subagentMetadata?.worktreePath,
            ),
            additionalExtensionPaths: subagentBuiltins!.additionalExtensionPaths,
            extensionFactories: [
              ...subagentBuiltins!.extensionFactories,
              bash.handlers,
              ...(subagentResources.exactSystemPrompt !== undefined
                ? [createExactSystemPromptExtension(subagentResources.exactSystemPrompt)]
                : subagentResources.discoverContextFiles
                  ? [{ name: "frozen-project-context", factory: freezeProjectContext, hidden: true }]
                  : []),
            ],
          }
        : chatOnly
          ? {
              noExtensions: true,
              noSkills: true,
              noPromptTemplates: true,
              noThemes: true,
              noContextFiles: true,
              extensionFactories: [chatOnlyExtension!],
              systemPrompt: " ",
              systemPromptOverride: () => undefined,
              appendSystemPrompt: [],
            }
        : {
            additionalExtensionPaths: agyExtensionPaths(settingsManager, agentDir),
            extensionFactories: [
              // sub-agents get them per profile, without llama.cpp (`subagentBuiltinExtensionOptions`).
              ...(await createBuiltinExtensions(undefined, !!sideParentId)),
              { name: "read-only-guard", factory: readOnlyToolGuard, hidden: true },
              { name: "side-chat-guard", factory: sideChatToolGuard, hidden: true },
              { name: "frozen-project-context", factory: freezeProjectContext, hidden: true },
              bash.handlers,
              createProjectCommandBashExtension({
                cwd: sessionCwd,
                settings: settingsManager,
                supervisor: bash,
              }),
              createProjectCommandPowerShellExtension(sessionCwd, bash),
              createImageGenerationExtension(agentDir, { projectRoot }),
              createRoutineToolExtension(undefined, projectRoot),
              createSubagentExtension(
                SUBAGENT_CONTROLLER.extensionRuntime,
                () => listSubagentProfiles(sessionCwd),
                () => isSubagentsEnabledForProject(projectRoot),
              ),
            ],
            extensionsOverride: (base) => recordProviderExtensions(preferUserShellExtensions(reservePiWebImageTool(preferPiWebSubagentExtension(base)))),
          },
      ...(trustReloadOptions ? { resourceLoaderReloadOptions: trustReloadOptions } : {}),
    });
    const enabledModels = pendingSelection?.enabledModels ?? services.settingsManager.getEnabledModels();
    const scope = await resolveVisibleModels(services.modelRuntime, enabledModels);
    // A model outside `enabledModels` is still a valid explicit choice (pi's --model with --models).
    const effectiveInitialModel = initialModel && (
      !allowInitialModelFallback
      || scope.available.some((model) => model.provider === initialModel.provider && model.id === initialModel.modelId)
    )
      ? initialModel
      : undefined;
    const defaultProvider = pendingSelection ? pendingSelection.defaultModel?.provider : services.settingsManager.getDefaultProvider();
    const defaultModelId = pendingSelection ? pendingSelection.defaultModel?.modelId : services.settingsManager.getDefaultModel();
    const branch = sessionManager.getBranch();
    const hasExistingMessages = branch.some((entry) => entry.type === "message");
    const savedModel = hasExistingMessages
      ? getLatestModelChange(branch as unknown as SessionEntry[])
      : null;
    const restoredModel = savedModel
      ? services.modelRuntime.getModel(savedModel.provider, savedModel.modelId)
      : undefined;
    if (!hasExistingMessages && effectiveInitialModel && !scope.available.some(
      (model) => model.provider === effectiveInitialModel.provider && model.id === effectiveInitialModel.modelId,
    )) {
      throw refusal(`Model is not available: ${effectiveInitialModel.provider}/${effectiveInitialModel.modelId}`, 400);
    }
    const initial = hasExistingMessages ? null : selectInitialModelScope(scope, {
        ...(effectiveInitialModel ? { requestedModel: effectiveInitialModel } : {}),
        ...(defaultProvider && defaultModelId
          ? { defaultModel: { provider: defaultProvider, modelId: defaultModelId } }
          : {}),
        ...(thinkingLevel ? { thinkingLevel } : {}),
      });
    const startupModel = restoredModel && services.modelRuntime.hasConfiguredAuth(restoredModel.provider)
      ? restoredModel
      : initial?.model;
    const { session: inner, modelFallbackMessage } = await createAgentSessionFromServices({
      services: { ...services, cwd: sessionCwd },
      sessionManager,
      ...(startupModel ? { model: startupModel } : {}),
      ...(initial?.thinkingLevel ? { thinkingLevel: initial.thinkingLevel } : {}),
      ...(scope.scopedModels.length > 0 ? { scopedModels: [...scope.scopedModels] } : {}),
      ...(toolsOption !== undefined ? { tools: toolsOption } : {}),
      ...(subagentResources ? {
        ...subagentToolOptions(subagentBuiltins!.providerExtensions.length > 0
          ? { ...subagentResources, tools: [...subagentResources.tools, ...(subagentResources.providerExtensionTools ?? [])] }
          : subagentResources),
        customTools: createSubagentShellTools(sessionCwd, settingsManager, bash, services.resourceLoader.getExtensions().extensions),
      } : {}),
    });
    // The provider cache key (OpenAI's prompt_cache_key, relay affinity headers) is the session id:
    // a side chat sends its parent's, so its first request can reuse the parent's cached prefix.
    if (sideParentId) inner.agent.sessionId = sideParentId;

    // shortcut: explicit late-provider requests still use eager scope validation; defer them when needed.
    const retryStartupModel = !initialModel && !chatOnly && !subagentResources && !hasExistingMessages && (
      (defaultProvider && defaultModelId
        && (inner.model?.provider !== defaultProvider || inner.model.id !== defaultModelId))
      || (enabledModels?.some((pattern) => pattern.trim()) && (
        scope.scopedModels.length === 0 || !initial?.model
        || inner.model?.provider !== initial.model.provider || inner.model.id !== initial.model.id
      ))
    );

    // Keep extension tools that the extension has already activated (for example
    // web_enable's selected web tools), instead of reactivating every extension
    // tool whenever the runtime is rebuilt.
    if (!subagentResources && !chatOnly) {
      inner.setActiveToolsByName(selectedToolNames
        ? withExtensionTools(inner, selectedToolNames)
        : withConfiguredBuiltInTools(inner.getActiveToolNames(), services.settingsManager.getDefaultTools()));
    }

    stampQueuedMessagesOnDelivery(inner.agent);
    // Before the wrapper exists: session_start handlers may compact. Subagents are registered later, so loaded.
    await streamMarkerPromise;
    const cacheKeepalive = applyAnthropicCacheTtlToSession(inner);
    const builtOnModel = inner.model && { provider: inner.model.provider, id: inner.model.id };
    const builtOnThinkingLevel = inner.thinkingLevel;
    const wrapper = new AgentSessionWrapper(inner, {
      cacheKeepalive,
      bash,
      chatOnly,
      startupSelection: {
        ...(effectiveInitialModel ? { model: effectiveInitialModel } : {}),
        ...(thinkingLevel ? { thinkingLevel } : {}),
        defaultModel: defaultProvider && defaultModelId ? { provider: defaultProvider, modelId: defaultModelId } : null,
        enabledModels: enabledModels ?? [],
        persistStartupPreferences,
        allowInitialModelFallback: allowInitialModelFallback ?? false,
      },
      finishStartup: async () => {
        if (!wrapper.isAlive()) return;
        // session_start can add the default or the first in-scope model after construction.
        if (retryStartupModel) {
          const runtime = services.modelRuntime;
          const controller = new AbortController();
          const { signal } = controller;
          let timer: ReturnType<typeof setTimeout> | undefined;
          const deadline = new Promise<never>((_, reject) => {
            timer = setTimeout(() => {
              const error = new Error("Startup model recovery timed out after 15000 ms");
              controller.abort(error);
              reject(error);
            }, 15_000);
            timer.unref?.();
          });
          try {
            await Promise.race([deadline, (async () => {
              // Registration refreshes availability asynchronously; wait for an offline snapshot.
              await runtime.refresh({ allowNetwork: false, signal });
              signal.throwIfAborted();
              const boundScope = await resolveVisibleModels(runtime, enabledModels, signal);
              signal.throwIfAborted();
              if (!wrapper.isAlive()) return;
              const boundInitial = selectInitialModelScope(boundScope, {
                ...(defaultProvider && defaultModelId
                  ? { defaultModel: { provider: defaultProvider, modelId: defaultModelId } }
                  : {}),
                ...(thinkingLevel ? { thinkingLevel } : {}),
              });
              inner.setScopedModels([...boundScope.scopedModels]);
              const model = boundInitial.model;
              if (!model) return;
              const changedByHandler = inner.model?.provider !== builtOnModel?.provider || inner.model?.id !== builtOnModel?.id;
              if (changedByHandler && (inner.model?.provider !== model.provider || inner.model?.id !== model.id)) return;
              const handlerThinkingLevel = inner.thinkingLevel !== builtOnThinkingLevel ? inner.thinkingLevel : undefined;
              if (inner.model?.provider !== model.provider || inner.model.id !== model.id) {
                // shortcut: SDK setModel takes no signal, so late auth may still switch models after timeout; upgrade when it accepts a signal.
                await Promise.race([inner.setModel(model), deadline]);
                signal.throwIfAborted();
              }
              if (!wrapper.isAlive()) return;
              // setModel otherwise inherits the stand-in's clamped thinking level.
              inner.setThinkingLevel(handlerThinkingLevel ?? boundInitial.thinkingLevel
                ?? services.settingsManager.getModelThinkingLevel(model.provider, model.id)
                ?? services.settingsManager.getDefaultThinkingLevel()
                ?? "medium");
            })()]);
          } catch (error) {
            console.error("[pi-web] could not restore startup model:", error instanceof Error ? error.message : error);
          } finally {
            clearTimeout(timer);
            controller.abort();
          }
        }
        wrapper.reportExtensionIssues(services.diagnostics, services.modelRuntime.getError());
        // The SDK decided fallback before session_start and our model recovery.
        // Only report it if the saved/requested choice still was not recovered.
        const desired = savedModel ?? (defaultProvider && defaultModelId ? { provider: defaultProvider, modelId: defaultModelId } : undefined);
        if (modelFallbackMessage && inner.model && (!desired
          || inner.model.provider !== desired.provider || inner.model.id !== desired.modelId)) {
          wrapper.reportExtensionIssue({ type: "warning", message: modelFallbackMessage });
        }
        if (!wrapper.isAlive() || !persistStartupPreferences) return;
        const persistedPreferences = await persistExplicitStartupPreferences(
          services.settingsManager,
          {
            ...(effectiveInitialModel ? { model: effectiveInitialModel } : {}),
            ...(thinkingLevel ? { thinkingLevel } : {}),
          },
          {
            ...(inner.model
              ? { model: { provider: inner.model.provider, modelId: inner.model.id } }
              : {}),
            thinkingLevel: inner.thinkingLevel,
            supportsThinking: inner.supportsThinking(),
          },
        );
        // An explicit effort changed the default and the model's remembered level too.
        if (persistedPreferences.modelDefaultChanged || thinkingLevel) invalidateModelsCache();
      },
      onSubagentParentEvent: SUBAGENT_CONTROLLER.onParentEvent,
      beforeAgentRunComplete: (completedSessionId) => (
        SUBAGENT_CONTROLLER.flushParentNotifications(completedSessionId)
      ),
      onAgentRunComplete: (completedSessionId, failed) => {
        void notifySessionComplete(completedSessionId, getSessionDisplayTitle(sessionTitleSource(inner.sessionManager)), failed).catch((error) => {
          console.error("[pi-web] failed to send completion push:", error instanceof Error ? error.message : error);
        });
      },
      suppressCompletionNotifications: Boolean(subagentResources),
      ...(subagentResources?.exactSystemPrompt !== undefined
        ? { getExactSystemPrompt: () => subagentResources.exactSystemPrompt! }
        : chatOnly && !subagentResources
          ? { getExactSystemPrompt: readChatOnlySystemPrompt }
          : {}),
    });
    const realSessionId = inner.sessionId as string;
    registerRpcWrapper(wrapper);
    registered();
    await wrapper.waitForStateRead();

    return { session: wrapper, realSessionId };
  })().finally(() => {
    locks.delete(sessionId);
    registered();
    finishStartingSession();
  });

  starting.registered = registration;
  locks.set(sessionId, starting);
  return starting;
}
