"use client";

import { stripAnsi } from "@/lib/ansi";
import { useState, useCallback, useRef, useEffect, useLayoutEffect, useMemo, useReducer } from "react";
import type {
  AgentMessage,
  BlockingExtensionUiRequest,
  ExtensionUiRequest,
  SessionInfo,
  SessionTreeNode,
  ToolResultMessage,
  UserMessage,
} from "@/lib/types";
import { useI18n } from "@/hooks/useI18n";
import { isBlockingExtensionUiRequest } from "@/lib/browser-notifications";
import { normalizeToolCalls } from "@/lib/normalize";
import { missingCwdFromBody } from "@/lib/missing-cwd";
import type { AutocompleteItem } from "@earendil-works/pi-tui";
import { AgentCommandError, EXTENSION_REPORTED_CODE, isPromptRejectedError, sendAgentCommand as postAgentCommand } from "@/lib/agent-client";
import { clampThinkingLevelTo } from "@/lib/thinking-level";
import { getDraft, getDraftEditTarget, mergeRecalledPromptTexts, rekeyDraft, restoreDraftSubmission, setDraft, setDraftEditTarget, type ChatDraft } from "@/lib/draft-store";
import { getPreferredToolPreset, setPreferredToolPreset } from "@/lib/tool-preset-preference";
import { CONFIGURED_TOOL_PRESET, getPresetFromToolNames, getToolNamesForPreset, type ToolEntry, type ToolPreset } from "@/lib/tool-presets";
import type { ContextUsage, SessionStatsInfo } from "@/lib/pi-types";
import type { BugReportOutcome } from "@/lib/rpc-manager";
import { mergeSessionStats, type SessionFileStats } from "@/lib/session-stats";
import { userMessageKey, userMessageReceiptKey } from "@/lib/prompt-recovery";
import {
  AgentEventConnection,
  AgentEventConnectionError,
  buildAgentEventSourceUrl,
} from "@/lib/agent-event-connection";
import { applyToolClockEvent, endedToolClocks, NO_TOOL_CLOCKS, withoutToolClock, type ToolClocks } from "@/lib/tool-clock";
import { isSystemMessageEvent } from "@/lib/agent-event-wire";
import {
  CHAT_SCROLL_REATTACH_TOLERANCE,
  CHAT_SCROLL_TAIL_TOLERANCE,
  getLiveFollowAttached,
  isScrollAtTail,
} from "@/lib/chat-lazy-load";
import { mergeLoadedHistory } from "@/lib/chat-history-merge";
import { isHiddenCustomMessage } from "@/lib/message-display";
import { toolPresentation } from "@/lib/tool-names";
import { carryMessageKeys, messageRenderKeys } from "@/lib/message-keys";
import {
  INITIAL_STREAMING_STATE,
  applyThinkingTimings,
  streamReducer,
  splitTextFrame,
  type ClientAssistantMessageEvent,
} from "@/lib/streaming-message";
import { PromptRunGate, dispatchBashRun, dispatchPromptRun, resolveStopCommand } from "@/lib/prompt-run-control";
import { recalledQueuedPrompts, type QueuedPrompt } from "@/lib/queued-messages";
import { copyPendingText } from "@/lib/clipboard";
import type { AttachedImage, Base64ImageAttachment } from "@/lib/image-attachments";
import { IMAGE_ABORT_COMMAND, IMAGE_DIRECT_COMMAND, type ImageGenerationRequest, type ImageGenerationResult } from "@/lib/image-generation";
import {
  invalidateModelsClientCache,
  loadModelsWithClientCache,
  peekModelsClientCache,
  type ModelEntry,
  type ModelsResponse as CachedModelsResponse,
} from "@/lib/models-client-cache";

type ModelsResponse = CachedModelsResponse & { missingCwd?: string };

export interface SessionData {
  sessionId: string;
  filePath: string;
  totalActiveMs: number;
  tree: SessionTreeNode[];
  leafId: string | null;
  toolNames?: string[];
  context: {
    messages: AgentMessage[];
    entryIds: string[];
    oldestEntryId: string | null;
    hasMore: boolean;
    thinkingLevel: string;
    model: { provider: string; modelId: string } | null;
  };
  /** Cumulative usage over ALL session-file entries (incl. compacted history). */
  stats?: SessionFileStats;
  contextUsage?: { percent: number | null; contextWindow: number; tokens: number | null } | null;
}

interface AgentEvent {
  type: string;
  [key: string]: unknown;
}

interface CompactCommandResult {
  tokensBefore?: number;
  estimatedTokensAfter?: number;
}

interface LastAssistantTextResponse {
  text?: string;
}

type AgentStateResponse = {
  model?: { provider: string; id: string };
  totalActiveMs?: number;
  contextUsage?: { percent: number | null; contextWindow: number; tokens: number | null } | null;
  systemPrompt?: string;
  thinkingLevel?: string;
  isStreaming?: boolean;
  isPromptRunning?: boolean;
  lastRunAborted?: boolean;
  subagentsActive?: boolean;
  isBashRunning?: boolean;
  isCompacting?: boolean;
  autoCompactionEnabled?: boolean;
  queuedMessages?: { steering?: Array<string | { text?: string }>; followUp?: Array<string | { text?: string }> } | null;
};

type RecalledQueue = { steering?: Array<string | QueuedPrompt>; followUp?: Array<string | QueuedPrompt> };

export interface QueuedMessages {
  steering: string[];
  followUp: string[];
}

function queuedMessageText(item: string | { text?: string } | undefined): string {
  return typeof item === "string" ? item : (item?.text ?? "");
}

function normalizeQueuedMessages(q?: { steering?: Array<string | { text?: string }>; followUp?: Array<string | { text?: string }> } | null): QueuedMessages {
  return {
    steering: (q?.steering ?? []).map(queuedMessageText),
    followUp: (q?.followUp ?? []).map(queuedMessageText),
  };
}

function keepContextUsage(prev: ContextUsage | null, next: ContextUsage | null): ContextUsage | null {
  if (
    prev === next
    || (
      prev !== null
      && next !== null
      && prev.tokens === next.tokens
      && prev.percent === next.percent
      && prev.contextWindow === next.contextWindow
    )
  ) return prev;
  return next;
}

function hasTranscriptMessage(messages: AgentMessage[], message: AgentMessage): boolean {
  return typeof message.timestamp === "number"
    && messages.some((existing) => existing.role === message.role
      && existing.timestamp === message.timestamp
      // Parallel tool results share one timestamp; only the call id tells them apart.
      && (existing.role !== "toolResult" || existing.toolCallId === (message as typeof existing).toolCallId));
}

function assistantUsageTokens(message: AgentMessage): number | null {
  if (message.role !== "assistant") return null;
  if (message.stopReason === "aborted" || message.stopReason === "error") return null;
  const usage = message.usage;
  if (!usage) return null;
  const totalTokens = (usage as { totalTokens?: number }).totalTokens;
  const tokens = totalTokens && totalTokens > 0
    ? totalTokens
    : usage.input + usage.output + usage.cacheRead + usage.cacheWrite;
  return tokens > 0 ? tokens : null;
}

type ExtensionUiDialogRequest = Extract<ExtensionUiRequest, { method: "select" | "confirm" | "input" | "editor" }>;
type ExtensionUiCustomRequest = Extract<ExtensionUiRequest, { method: "custom" }>;
export type NoticeType = "info" | "success" | "warning" | "error";

export type NoticeItem = {
  id: string;
  message: string;
  type: NoticeType;
  exiting?: boolean;
};

type NoticeState = {
  visible: NoticeItem[];
  pending: NoticeItem[];
};

type NoticeAction =
  | { type: "add"; notice: NoticeItem }
  | { type: "mark_oldest_exiting" }
  | { type: "remove"; id: string };

export type AgentPhase =
  | { kind: "waiting_model" }
  | { kind: "running_command" }
  /** label: the header text from the call's arguments (a catch-all's title); absent after a handshake. */
  | { kind: "running_tools"; tools: { id: string; name: string; label?: string }[] }
  | null;

/** Phase of a busy agent at SSE handshake; the server lists tools already executing. */
function handshakePhase(runningTools: unknown): AgentPhase {
  const tools = runningTools as { id: string; name: string }[] | undefined;
  return tools && tools.length > 0 ? { kind: "running_tools", tools } : { kind: "waiting_model" };
}

export interface CompactResultInfo {
  reason: "manual" | "threshold" | "overflow" | "auto" | string;
  tokensBefore: number;
  estimatedTokensAfter: number;
}

export interface SlashCommandInfo {
  name: string;
  description?: string;
  source: "extension" | "prompt" | "skill";
  sourceInfo?: {
    path: string;
    source: string;
    scope: "user" | "project" | "temporary";
    origin: "package" | "top-level";
    baseDir?: string;
  };
}

export type BuiltinSlashCommandResult =
  | { handled: false }
  | { handled: true; message?: string; error?: string; action?: "openSessionStats" | "compact" };

export interface AgentEndInfo {
  /** A stopped run is not a finished task. */
  aborted: boolean;
  /** Background work or an undelivered wave still keeps this task open. */
  subagentsActive?: boolean;
}

export interface UseAgentSessionOptions {
  session: SessionInfo | null;
  sessionRunning?: boolean;
  newSessionCwd: string | null;
  newSessionDraftKey: string | null;
  onAgentEnd?: (end: AgentEndInfo) => void;
  /** A tool call finished; the files it touched may have changed (the explorer reloads). */
  onToolEnd?: (toolName: string) => void;
  onAttentionNeeded?: (request: BlockingExtensionUiRequest) => void;
  onSessionCreated?: (session: SessionInfo, sourceDraftKey: string) => void;
  onSessionForked?: (newSessionId: string) => void;
  modelsRefreshKey?: number;
  chatInputRef?: React.RefObject<ChatInputHandle | null>;
  onBranchDataChange?: (tree: SessionTreeNode[], activeLeafId: string | null, onLeafChange: ((leafId: string | null) => Promise<boolean>) | undefined) => void;
  onSystemPromptChange?: (prompt: string | null) => void;
  onSystemToolsChange?: (tools: ToolEntry[] | null) => void;
  /** Registers an action that lazily starts the session and loads its prompt and tools. */
  onSystemInfoLoaderChange?: (loader: (() => Promise<void>) | null) => void;
  isVisiblePane?: boolean;
  onSessionStatsPanelOpen?: () => void;
  setToolPreset?: (preset: ToolPreset) => void;
  deferInitialScroll?: boolean;
}

export type ThinkingLevelOption = "off" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max";

const PROMPT_SETTLE_INITIAL_DELAY_MS = 800;
const PROMPT_SETTLE_POLL_MS = 600;
const PROMPT_SETTLE_MAX_MS = 20_000;
const EVENT_STREAM_IDLE_GRACE_MS = 30_000;
const AGENT_STATE_RECONCILE_MS = 15_000;
const BASH_STATE_RECONCILE_MS = 1_000;
const EVENT_STREAM_READY_TIMEOUT_MS = 60_000;
const EVENT_STREAM_RECONNECT_DELAY_MS = 1_000;
// Retry temporary model-list failures without requiring a page refresh.
const MODELS_RETRY_DELAYS_MS = [2_000, 5_000, 10_000];
const MAX_NOTICES = 5;
const NOTICE_VISIBLE_MS = 5000;
const NOTICE_LINK_VISIBLE_MS = 60_000;
const NOTICE_LONG_VISIBLE_MS = 15_000;
const NOTICE_EXIT_ANIMATION_MS = 180;
function createNoticeId(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return crypto.randomUUID();
  }
  return `${Date.now()}-${Math.random().toString(36).slice(2)}`;
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function markOldestNoticeExiting(notices: NoticeItem[]): NoticeItem[] {
  const index = notices.findIndex((notice) => !notice.exiting);
  if (index === -1) return notices;
  return notices.map((notice, i) => (
    i === index ? { ...notice, exiting: true } : notice
  ));
}

function fillPendingNotices(visible: NoticeItem[], pending: NoticeItem[]): NoticeState {
  let nextVisible = visible;
  let nextPending = pending;
  while (nextPending.length > 0 && nextVisible.length < MAX_NOTICES) {
    const [next, ...rest] = nextPending;
    nextVisible = [...nextVisible, next];
    nextPending = rest;
  }
  if (nextPending.length > 0 && !nextVisible.some((notice) => notice.exiting)) {
    nextVisible = markOldestNoticeExiting(nextVisible);
  }
  return { visible: nextVisible, pending: nextPending };
}

function noticeReducer(state: NoticeState, action: NoticeAction): NoticeState {
  switch (action.type) {
    case "add": {
      if (state.visible.some((notice) => notice.exiting) || state.visible.length >= MAX_NOTICES) {
        return {
          visible: state.visible.some((notice) => notice.exiting)
            ? state.visible
            : markOldestNoticeExiting(state.visible),
          pending: [...state.pending, action.notice],
        };
      }
      return { ...state, visible: [...state.visible, action.notice] };
    }
    case "mark_oldest_exiting":
      return { ...state, visible: markOldestNoticeExiting(state.visible) };
    case "remove": {
      const visible = state.visible.filter((notice) => notice.id !== action.id);
      return fillPendingNotices(visible, state.pending);
    }
    default:
      return state;
  }
}

function readCompactResult(result: unknown, reason: string): CompactResultInfo | null {
  if (!result || typeof result !== "object") return null;
  const r = result as CompactCommandResult;
  if (typeof r.tokensBefore !== "number" || typeof r.estimatedTokensAfter !== "number") return null;
  return { reason, tokensBefore: r.tokensBefore, estimatedTokensAfter: r.estimatedTokensAfter };
}

export interface ChatInputHandle {
  insertText: (text: string) => void;
  setText: (text: string) => void;
  pasteText: (text: string) => void;
  insertIfEmpty: (content: string) => void;
  replaceMessage: (message: UserMessage, accept: () => boolean) => Promise<boolean>;
  prependText: (text: string) => void;
  addImages: (files: File[]) => void;
  rekeyDraft: (previousKey: string, nextKey: string) => void;
  restoreSubmission: (text: string, images?: Array<{ data: string; mimeType: string }>, targetDraftKey?: string) => void;
}

type SelectedModel = { provider: string; modelId: string };

function getDefaultDisplayModel(data: ModelsResponse | undefined): SelectedModel | null {
  if (!data?.defaultModel) return null;
  const match = data.modelList?.find(
    (model) => model.id === data.defaultModel?.modelId && model.provider === data.defaultModel?.provider,
  );
  return match ? { provider: match.provider, modelId: match.id } : null;
}

// The level pi resolves for a fresh session on `model`: `enabledModels` pin, else the
// model's remembered level, else settings `defaultThinkingLevel`, clamped to the model.
function resolveDefaultThinkingLevel(data: ModelsResponse | undefined, model: SelectedModel | null): ThinkingLevelOption | null {
  if (!data || !model) return null;
  const pinned = data.thinkingLevelPins?.[`${model.provider}/${model.modelId}`];
  if (pinned) return pinned as ThinkingLevelOption;
  const level = data.rememberedThinkingLevels?.[`${model.provider}/${model.modelId}`] ?? data.defaultThinkingLevel;
  if (!level) return null;
  return clampThinkingLevelTo(data.thinkingLevels?.[`${model.provider}:${model.modelId}`], level) as ThinkingLevelOption;
}

type SlashCommandsResponse = {
  commands?: SlashCommandInfo[];
};

export function useAgentSession(opts: UseAgentSessionOptions) {
  const { t } = useI18n();
  const {
    session, sessionRunning, newSessionCwd, newSessionDraftKey, onAgentEnd, onToolEnd, onAttentionNeeded, onSessionCreated, onSessionForked,
    modelsRefreshKey, onBranchDataChange, onSystemPromptChange, onSystemToolsChange, onSystemInfoLoaderChange, onSessionStatsPanelOpen,
    isVisiblePane = false,
  } = opts;

  const isNew = session === null && newSessionCwd !== null;
  const modelCwd = newSessionCwd ?? session?.cwd ?? "";
  const modelsUrl = modelCwd ? `/api/models?cwd=${encodeURIComponent(modelCwd)}` : "/api/models";
  const initialModels = peekModelsClientCache(modelsUrl);
  const initialDefaultModel = isNew ? getDefaultDisplayModel(initialModels) : null;
  const initialThinkingLevel = resolveDefaultThinkingLevel(initialModels, initialDefaultModel);

  const [data, setData] = useState<SessionData | null>(null);
  const [loading, setLoading] = useState(!isNew);
  const [error, setError] = useState<string | null>(null);
  const [activeLeafId, setActiveLeafId] = useState<string | null>(null);
  const [messages, setMessages] = useState<AgentMessage[]>([]);
  const [activeToolResults, setActiveToolResults] = useState<Map<string, ToolResultMessage>>(new Map());
  const [toolClocks, setToolClocks] = useState<ToolClocks>(NO_TOOL_CLOCKS);
  const [entryIds, setEntryIds] = useState<string[]>([]);
  const [liveUserEntryIds, setLiveUserEntryIds] = useState<ReadonlyMap<AgentMessage, string>>(() => new Map());
  const deliveredUserRef = useRef<{ message: AgentMessage; optimistic?: AgentMessage } | null>(null);
  const [messageKeyAliases, setMessageKeyAliases] = useState<ReadonlyMap<string, string>>(() => new Map());
  const [historyCursor, setHistoryCursor] = useState<string | null>(null);
  const [hasEarlierMessages, setHasEarlierMessages] = useState(false);
  const historyBranchRef = useRef(0);
  const loadedHistoryRef = useRef({
    messages,
    entryIds,
    oldestEntryId: historyCursor,
    hasMore: hasEarlierMessages,
  });
  loadedHistoryRef.current = {
    messages,
    entryIds,
    oldestEntryId: historyCursor,
    hasMore: hasEarlierMessages,
  };
  const [streamState, dispatch] = useReducer(streamReducer, INITIAL_STREAMING_STATE);
  const streamStateRef = useRef(streamState);
  streamStateRef.current = streamState;
  const [agentRunning, setAgentRunning] = useState(false);
  const [sessionEnded, setSessionEnded] = useState(false);
  const [bashRunning, setBashRunning] = useState(false);
  const [pendingBash, setPendingBash] = useState<{ id?: string; command: string; excludeFromContext: boolean; startedAt: number; liveOutput?: string } | null>(null);
  const [directImageRunning, setDirectImageRunning] = useState(false);
  const directImageRunningRef = useRef(false);
  const directImageRequestIdRef = useRef<string | null>(null);
  const directImageCancelledRef = useRef(false);
  const [modelNames, setModelNames] = useState<Record<string, string>>(() => initialModels?.models ?? {});
  const [modelList, setModelList] = useState<ModelEntry[]>(() => initialModels?.modelList ?? []);
  const [providerNames, setProviderNames] = useState<Record<string, string>>(() => initialModels?.providerNames ?? {});
  const [allModelList, setAllModelList] = useState<ModelEntry[] | null>(() => initialModels?.allModelList ?? null);
  const [modelsMissingCwd, setModelsMissingCwd] = useState<string | null>(null);
  const [promptMissingCwd, setPromptMissingCwd] = useState<string | null>(null);
  const [modelError, setModelError] = useState<string | null>(() => initialModels?.modelError ?? null);
  const [modelScopeWarnings, setModelScopeWarnings] = useState<string[]>(() => initialModels?.modelScopeWarnings ?? []);
  const [modelThinkingLevels, setModelThinkingLevels] = useState<Record<string, string[]>>(() => initialModels?.thinkingLevels ?? {});
  const [modelThinkingLevelMaps, setModelThinkingLevelMaps] = useState<Record<string, Record<string, string | null>>>(() => initialModels?.thinkingLevelMaps ?? {});
  const [modelThinkingLevelPins, setModelThinkingLevelPins] = useState<Record<string, string>>(() => initialModels?.thinkingLevelPins ?? {});
  const [modelDefaultThinkingLevel, setModelDefaultThinkingLevel] = useState<string | undefined>(() => initialModels?.defaultThinkingLevel);
  const [rememberedThinkingLevels, setRememberedThinkingLevels] = useState<Record<string, string>>(() => initialModels?.rememberedThinkingLevels ?? {});
  const [newSessionModel, setNewSessionModel] = useState<SelectedModel | null>(null);
  const [newSessionDefaultModel, setNewSessionDefaultModel] = useState<SelectedModel | null>(initialDefaultModel);
  const [toolPreset, setToolPreset] = useState<ToolPreset>(CONFIGURED_TOOL_PRESET);
  // null until known (models not loaded yet / session state not read yet).
  const [thinkingLevel, setThinkingLevel] = useState<ThinkingLevelOption | null>(initialThinkingLevel);
  const [retryInfo, setRetryInfo] = useState<{ attempt: number; maxAttempts: number; errorMessage?: string } | null>(null);
  const [contextUsage, setContextUsage] = useState<{ percent: number | null; contextWindow: number; tokens: number | null } | null>(null);
  const [liveActiveTime, setLiveActiveTime] = useState<{ sessionId: string; value: number } | null>(null);
  const contextUsageRequestIdRef = useRef(0);
  // Only applied replies fence older ones; a failed newer read does not discard a good reply.
  const contextUsageAppliedIdRef = useRef(0);
  const sessionHookMountIdRef = useRef(0);
  const [systemPrompt, setSystemPrompt] = useState<string | null>(null);
  const [forkingEntryId, setForkingEntryId] = useState<string | null>(null);
  const [currentModelOverride, setCurrentModelOverride] = useState<{ provider: string; modelId: string } | null>(null);
  const [pendingModel, setPendingModel] = useState<{ provider: string; modelId: string } | null>(null);
  const [modelSwitching, setModelSwitching] = useState(false);
  const [isCompacting, setIsCompacting] = useState(false);
  /** Mirrors the server's auto-compaction toggle for the active session. */
  const [autoCompactionEnabled, setAutoCompactionEnabled] = useState(true);
  const [compactError, setCompactError] = useState<string | null>(null);
  const [compactResult, setCompactResult] = useState<CompactResultInfo | null>(null);
  const [agentPhase, setAgentPhase] = useState<AgentPhase>(null);
  const [slashCommands, setSlashCommands] = useState<SlashCommandInfo[]>([]);
  const [slashCommandsLoading, setSlashCommandsLoading] = useState(false);
  const [noticeState, dispatchNotice] = useReducer(noticeReducer, { visible: [], pending: [] });
  const [sessionStatsOverride, setSessionStatsOverride] = useState<SessionStatsInfo | null>(null);
  // Queued by id: a codemode script or parallel tools can ask several at once; the first is shown.
  const [extensionDialogs, setExtensionDialogs] = useState<ExtensionUiDialogRequest[]>([]);
  const extensionDialog = extensionDialogs[0] ?? null;
  const [extensionCustomUis, setExtensionCustomUis] = useState<ExtensionUiCustomRequest[]>([]);
  const extensionCustomUi = extensionCustomUis[0] ?? null;
  const [queuedMessages, setQueuedMessages] = useState<QueuedMessages>({ steering: [], followUp: [] });

  const eventConnectionRef = useRef<AgentEventConnection | null>(null);
  const eventStreamGraceTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const eventStreamGraceGenerationRef = useRef(0);
  const eventStreamGraceActiveRef = useRef(false);
  // False while the session carries no tool selection of its own, so its loadout
  // follows settings.json defaultTools and the picker must say so rather than
  // labelling it with whichever preset the resolved tools happen to match.
  const sessionToolsPinnedRef = useRef(false);
  const sessionIdRef = useRef<string | null>(session?.id ?? null);
  const endedSessionRef = useRef<string | null>(null);
  const sessionPropIdRef = useRef<string | null>(session?.id ?? null);
  const sessionRunningRef = useRef(Boolean(sessionRunning));
  const visiblePaneRef = useRef(isVisiblePane);
  const agentRunningRef = useRef(false);
  const sdkAgentActiveRef = useRef(false);
  const rpcPromptPendingRef = useRef(false);
  const notifiedPromptRunIdRef = useRef(-1);
  const bashRunningRef = useRef(false);
  const bashRunRef = useRef<{ id: string | null; settled: boolean; startedAt?: number }>({ id: null, settled: true });
  const stopRequestPendingRef = useRef(false);
  const bashRecoveryIdRef = useRef(0);
  const handleAgentEventRef = useRef<((event: AgentEvent) => void) | null>(null);
  const initialScrollDoneRef = useRef(Boolean(opts.deferInitialScroll));
  const pendingScrollToBottomRef = useRef(false);
  const isNearBottomRef = useRef(!opts.deferInitialScroll);
  const previousScrollTopRef = useRef(0);
  const smoothTextRef = useRef(false);
  const pendingToolProgressRef = useRef(new Map<string, ToolResultMessage>());
  const toolProgressFrameRef = useRef<number | null>(null);
  const streamDeltaFrameRef = useRef<number | null>(null);
  const pendingStreamDeltasRef = useRef<ClientAssistantMessageEvent[]>([]);
  const executeBashRef = useRef<(command: string, excludeFromContext: boolean) => Promise<void> | undefined>(undefined);
  const handleNavigateRef = useRef<((entryId: string) => Promise<boolean>) | undefined>(undefined);
  const navigationPendingRef = useRef(false);
  const scrollContainerRef = useRef<HTMLDivElement | null>(null);
  const ensuringNewSessionRef = useRef<Promise<string | null> | null>(null);
  const warmCwdRef = useRef(newSessionCwd);
  const newSessionPromotedRef = useRef(false);
  const newSessionModelOverrideRef = useRef<SelectedModel | null>(null);
  const thinkingLevelOverrideRef = useRef<ThinkingLevelOption | null>(null);
  const promptRunIdRef = useRef(0);
  const promptRunGateRef = useRef(new PromptRunGate());
  const pendingPromptRef = useRef<{
    runId: number;
    message: string;
    images?: AttachedImage[];
    userMsg: AgentMessage;
  } | null>(null);
  const unconfirmedPromptsRef = useRef(new Map<number, {
    message: string;
    images?: AttachedImage[];
    draftKey: string | undefined;
    userMsg: AgentMessage;
    baselineIds: Set<string>;
    branch: number;
    received: boolean;
    ambiguous: boolean;
    queuedBefore: number;
    unpersistedMatches: number;
  }>());
  const bashAbortRequestedRef = useRef(false);
  const optimisticUserMessageKeyRef = useRef<string | null>(null);
  const optimisticUserMessageRef = useRef<AgentMessage | null>(null);
  // Bumped on every local (optimistic/SSE) append. A history snapshot requested
  // before an append must not overwrite it; the run's settle reload refreshes later.
  const localAppendSeqRef = useRef(0);
  const modelSwitchPendingRef = useRef(false);
  const modelSelectionVersionRef = useRef(0);
  const modelSelectionAppliedIdRef = useRef(0);
  const modelsRefreshKeyRef = useRef(modelsRefreshKey);
  const draftKeyAliasesRef = useRef(new Map<string, string>());
  const sessionHookMountedRef = useRef(true);
  const sendAgentCommand = useCallback(async <T = unknown>(sid: string, command: Record<string, unknown>, signal?: AbortSignal): Promise<T> => {
    // Even read-style agent commands can create a runtime; ended views only read history.
    if (endedSessionRef.current === sid) {
      throw new AgentCommandError(t("chat.sessionEnded"), 409, command.type === "prompt" ? "prompt_rejected" : "session_ended", false);
    }
    return postAgentCommand<T>(sid, command, signal);
  }, [t]);

  sessionPropIdRef.current = session?.id ?? null;
  sessionRunningRef.current = Boolean(sessionRunning);
  visiblePaneRef.current = isVisiblePane;
  if (!eventConnectionRef.current) {
    eventConnectionRef.current = new AgentEventConnection({
      createSource: (sid) => new EventSource(buildAgentEventSourceUrl(sid)),
      onEvent: (event) => handleAgentEventRef.current?.(event as AgentEvent),
      shouldMaintain: (sid) => (
        sessionHookMountedRef.current
        && endedSessionRef.current !== sid
        && sessionIdRef.current === sid
        && (
          visiblePaneRef.current
          || agentRunningRef.current
          || eventStreamGraceActiveRef.current
          || (sessionPropIdRef.current === sid && sessionRunningRef.current)
        )
      ),
      readinessTimeoutMs: EVENT_STREAM_READY_TIMEOUT_MS,
      reconnectDelayMs: EVENT_STREAM_RECONNECT_DELAY_MS,
      onUnexpectedError: (error) => {
        console.error("Failed to maintain the agent event stream:", error);
      },
    });
  }

  const setToolPresetState = opts.setToolPreset ?? setToolPreset;
  const existingSessionId = session?.id;

  useLayoutEffect(() => {
    if (!existingSessionId && (!isNew || sessionIdRef.current)) return;
    setToolPresetState(getPreferredToolPreset());
  }, [existingSessionId, isNew, setToolPresetState]);

  const scrollToBottom = useCallback((behavior: ScrollBehavior = "instant") => {
    const container = scrollContainerRef.current;
    if (!container) return;
    // Scroll the chat container itself instead of scrolling a sentinel element
    // into view: that propagates to every scrollable ancestor, and on mobile
    // the keyboard-shifted document layer visibly jumps the whole app while
    // streaming content follows the tail.
    isNearBottomRef.current = true;
    container.scrollTo({ top: Math.max(0, container.scrollHeight - container.clientHeight), behavior });
    previousScrollTopRef.current = container.scrollTop;
  }, []);

  const scrollToLatest = useCallback(() => {
    isNearBottomRef.current = true;
    scrollToBottom("smooth");
  }, [scrollToBottom]);

  const currentModel = currentModelOverride ?? data?.context.model ?? pendingModel ?? null;
  const displayModel = isNew ? (newSessionModel ?? newSessionDefaultModel) : currentModel;
  const composerDraftKey = session?.id ?? newSessionDraftKey ?? undefined;
  const composerDraftKeyRef = useRef(composerDraftKey);
  composerDraftKeyRef.current = composerDraftKey;
  const [editEntryId, setEditEntryId] = useState<string | null>(null);
  useLayoutEffect(() => {
    if (composerDraftKey && !getDraft(composerDraftKey)) setDraftEditTarget(composerDraftKey, null);
    setEditEntryId((composerDraftKey && getDraftEditTarget(composerDraftKey)) || null);
  }, [composerDraftKey]);
  const setEdit = useCallback((entryId: string | null, key = composerDraftKey) => {
    if (!key) return;
    setDraftEditTarget(key, entryId);
    if (composerDraftKeyRef.current === key) setEditEntryId(entryId);
  }, [composerDraftKey]);

  const resolveComposerDraftKey = useCallback((key: string | undefined) => {
    if (!key) return undefined;
    let resolved = key;
    const visited = new Set<string>();
    while (!visited.has(resolved)) {
      visited.add(resolved);
      const next = draftKeyAliasesRef.current.get(resolved);
      if (!next) break;
      resolved = next;
    }
    return resolved;
  }, []);

  const restoreSubmission = useCallback((
    text: string,
    images: AttachedImage[] | undefined,
    targetDraftKey: string | undefined,
  ) => {
    const draftImages = images?.map(({ data, mimeType }) => ({ data, mimeType }));
    const destinationDraftKey = resolveComposerDraftKey(targetDraftKey);
    if (
      !sessionHookMountedRef.current
      && !newSessionPromotedRef.current
      && targetDraftKey === newSessionDraftKey
    ) return;
    const input = opts.chatInputRef?.current;
    if (input) {
      input.restoreSubmission(text, draftImages, destinationDraftKey);
    } else if (destinationDraftKey) {
      restoreDraftSubmission(destinationDraftKey, text, draftImages);
    }
  }, [newSessionDraftKey, opts.chatInputRef, resolveComposerDraftKey]);

  const restoreRecalledQueue = useCallback((result: RecalledQueue | null) => {
    const recalled = [...recalledQueuedPrompts(result?.steering), ...recalledQueuedPrompts(result?.followUp)];
    if (!recalled.length) return;
    restoreSubmission(
      mergeRecalledPromptTexts(recalled.map((item) => item.text)),
      recalled.flatMap((item) => item.images).map((image) => ({ ...image, previewUrl: "" })),
      composerDraftKey,
    );
  }, [composerDraftKey, restoreSubmission]);

  const hasSessionStatsOverride = Boolean(sessionStatsOverride);
  const mergedSessionStats = useMemo(() => {
    if (hasSessionStatsOverride) return null;
    const fileStats = data?.stats;
    const stats = mergeSessionStats(fileStats, data?.context.messages ?? [], messages);
    if (stats.tokens.total === 0 && messages.length === 0 && !fileStats) return null;
    return stats;
  }, [hasSessionStatsOverride, data?.stats, data?.context.messages, messages]);

  const sessionStats = useMemo(() => {
    const liveMs = liveActiveTime?.sessionId === data?.sessionId ? liveActiveTime?.value : undefined;
    // Either read can lead (streaming vs. a snapshot reload after compaction).
    const totalActiveMs = data?.totalActiveMs === undefined && liveMs === undefined
      ? undefined : Math.max(data?.totalActiveMs ?? 0, liveMs ?? 0);
    if (sessionStatsOverride) {
      return {
        ...sessionStatsOverride,
        totalActiveMs,
        ...(contextUsage ? { contextUsage } : {}),
      };
    }
    if (!mergedSessionStats) return null;
    return {
      sessionFile: data?.filePath || undefined,
      sessionId: sessionIdRef.current ?? session?.id ?? "",
      sessionName: session?.name,
      ...mergedSessionStats,
      totalActiveMs,
      ...(contextUsage ? { contextUsage } : {}),
    } satisfies SessionStatsInfo;
  }, [mergedSessionStats, sessionStatsOverride, contextUsage, liveActiveTime, data?.sessionId, data?.filePath, data?.totalActiveMs, session?.id, session?.name]);

  const applyContextUsage = useCallback((next: ContextUsage | null | undefined, sid: string, runId: number, requestId: number, totalActiveMs?: number) => {
    if (!sessionHookMountedRef.current || sessionIdRef.current !== sid || promptRunIdRef.current !== runId) return;
    // Active time merges by max, so an out-of-order reply is harmless and needs no fence.
    if (totalActiveMs !== undefined) {
      setLiveActiveTime((prev) => prev?.sessionId === sid && prev.value >= totalActiveMs ? prev : { sessionId: sid, value: totalActiveMs });
    }
    // Only an applied usage fences older replies; a newer reply without usage must not.
    if (next === undefined || requestId <= contextUsageAppliedIdRef.current) return;
    contextUsageAppliedIdRef.current = requestId;
    setContextUsage((prev) => keepContextUsage(prev, next));
  }, []);

  const loadSession = useCallback(async (sid: string, showLoading = false, includeState = false, idleOnly = false) => {
    if (navigationPendingRef.current) return null;
    const branch = historyBranchRef.current;
    const modelSelectionVersion = modelSelectionVersionRef.current;
    const runId = promptRunIdRef.current;
    const usageRequestId = ++contextUsageRequestIdRef.current;
    let messagesLoaded = false;
    const appendSeq = localAppendSeqRef.current;
    try {
      if (showLoading) setLoading(true);
      const params = new URLSearchParams({ deferThinking: "1", deferMedia: "1" });
      // `includeState` marks a session mount or page refresh. Only then does the
      // server probe the file tail for writes made by another pi process: ordinary
      // reads keep serving the live snapshot instead of stat-ing on every poll.
      if (includeState) params.set("force", "1");
      const anchor = idleOnly || endedSessionRef.current === sid ? loadedHistoryRef.current.entryIds.at(-1) : undefined;
      if (anchor) params.set("anchor", anchor);
      const res = await fetch(`/api/sessions/${encodeURIComponent(sid)}?${params}`);
      if (sessionIdRef.current !== sid || historyBranchRef.current !== branch) return null;
      if (res.status === 404) {
        if (showLoading && endedSessionRef.current !== sid
          && modelSelectionVersionRef.current === modelSelectionVersion && !modelSwitchPendingRef.current
          && usageRequestId > modelSelectionAppliedIdRef.current) {
          modelSelectionAppliedIdRef.current = usageRequestId;
          setData(null);
          setActiveLeafId(null);
          deliveredUserRef.current = null;
          setLiveUserEntryIds(new Map());
          setMessages([]);
          setEntryIds([]);
          setMessageKeyAliases(new Map());
          setHistoryCursor(null);
          setHasEarlierMessages(false);
          applyContextUsage(null, sid, runId, usageRequestId);
          setError(null);
        }
        return null;
      }
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const d = await res.json() as SessionData;
      if (sessionIdRef.current !== sid || historyBranchRef.current !== branch || !sessionHookMountedRef.current) return null;
      if (idleOnly && (agentRunningRef.current || promptRunIdRef.current !== runId)) return null;
      if (localAppendSeqRef.current !== appendSeq) {
        messagesLoaded = true;
        if (showLoading) setLoading(false);
        return null;
      }
      const incoming = {
        messages: d.context.messages,
        entryIds: d.context.entryIds ?? [],
        oldestEntryId: d.context.oldestEntryId,
        hasMore: d.context.hasMore,
      };
      const previous = loadedHistoryRef.current;
      const merged = showLoading ? incoming : mergeLoadedHistory(previous, incoming);
      setMessageKeyAliases((aliases) => carryMessageKeys({ ...previous, aliases }, merged));
      loadedHistoryRef.current = merged;
      const syncModelSelection = modelSelectionVersionRef.current === modelSelectionVersion
        && !modelSwitchPendingRef.current && usageRequestId > modelSelectionAppliedIdRef.current;
      if (syncModelSelection) modelSelectionAppliedIdRef.current = usageRequestId;
      setData((prev) => ({
        ...d,
        context: {
          ...d.context, ...merged,
          model: syncModelSelection ? d.context.model : prev?.context.model ?? null,
          thinkingLevel: syncModelSelection ? d.context.thinkingLevel : prev?.context.thinkingLevel ?? "",
        },
      }));
      setActiveLeafId(d.leafId);
      deliveredUserRef.current = null;
      setLiveUserEntryIds(new Map());
      setMessages(merged.messages);
      setEntryIds(merged.entryIds);
      setHistoryCursor(merged.oldestEntryId);
      setHasEarlierMessages(merged.hasMore);
      sessionToolsPinnedRef.current = d.toolNames !== undefined;
      setToolPresetState(d.toolNames !== undefined ? getPresetFromToolNames(d.toolNames) : CONFIGURED_TOOL_PRESET);
      if (syncModelSelection) {
        setCurrentModelOverride(null);
        if (d.context.thinkingLevel) setThinkingLevel(d.context.thinkingLevel as ThinkingLevelOption);
      }
      setError(null);
      applyContextUsage(d.contextUsage, sid, runId, usageRequestId);

      messagesLoaded = true;
      if (showLoading) setLoading(false);
      if (!includeState) return null;

      try {
        const stateRunId = promptRunIdRef.current;
        const stateUsageRequestId = ++contextUsageRequestIdRef.current;
        const stateRes = await fetch(`/api/sessions/${encodeURIComponent(sid)}/state`);
        if (!stateRes.ok) throw new Error(`HTTP ${stateRes.status}`);
        const agentState = await stateRes.json() as { running: boolean; state?: AgentStateResponse };
        if (sessionIdRef.current !== sid || endedSessionRef.current === sid || !sessionHookMountedRef.current) return null;

        const liveState = agentState.state;
        if (liveState) {
          applyContextUsage(liveState.contextUsage, sid, stateRunId, stateUsageRequestId, liveState.totalActiveMs);
          if (liveState.systemPrompt !== undefined) setSystemPrompt(liveState.systemPrompt ?? null);
          if (liveState.thinkingLevel && modelSelectionVersionRef.current === modelSelectionVersion
            && !modelSwitchPendingRef.current && usageRequestId === modelSelectionAppliedIdRef.current) {
            setThinkingLevel(liveState.thinkingLevel as ThinkingLevelOption);
          }
          if (liveState.queuedMessages !== undefined) setQueuedMessages(normalizeQueuedMessages(liveState.queuedMessages));
        } else if (!agentState.running) {
          setQueuedMessages({ steering: [], followUp: [] });
        }
        return agentState;
      } catch (e) {
        console.error("Failed to load agent state:", e);
        return null;
      }
    } catch (e) {
      if (endedSessionRef.current !== sid) setError(String(e));
      return null;
    } finally {
      if (showLoading && !messagesLoaded) setLoading(false);
    }
  }, [applyContextUsage, setToolPresetState]);

  const idleMessageReadRef = useRef({ sid: "", dirty: false, reading: false });
  const refreshIdleMessages = useCallback(async (sid: string) => {
    const read = idleMessageReadRef.current;
    read.sid = sid;
    read.dirty = true;
    if (read.reading || bashRunningRef.current || navigationPendingRef.current) return;
    read.reading = true;
    try {
      await Promise.resolve(); // A synchronous notification burst shares a read.
      while (read.dirty) {
        if (bashRunningRef.current || navigationPendingRef.current) return;
        read.dirty = false;
        const current = read.sid;
        if (!sessionHookMountedRef.current || sessionIdRef.current !== current || endedSessionRef.current === current || agentRunningRef.current || navigationPendingRef.current) continue;
        await loadSession(current, false, false, true);
      }
    } finally { read.reading = false; }
  }, [loadSession]);

  const fetchContextPage = useCallback(async (sid: string, leafId: string | null, before?: string | null, options?: { tail?: number; signal?: AbortSignal }) => {
    if (before && navigationPendingRef.current) return;
    const branch = historyBranchRef.current;
    const modelSelectionVersion = modelSelectionVersionRef.current;
    const requestId = ++contextUsageRequestIdRef.current;
    try {
      const params = new URLSearchParams({ deferThinking: "1", deferMedia: "1" });
      if (leafId) params.set("leafId", leafId);
      // Page upward: ask the server for the `tail` ancestors preceding `before`,
      // then prepend them. Omitting `before` fetches the most-recent `tail`.
      if (before) params.set("before", before);
      if (options?.tail) params.set("tail", String(options.tail));
      const url = `/api/sessions/${encodeURIComponent(sid)}/context?${params}`;
      const res = await fetch(url, { signal: options?.signal });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const d = await res.json() as { context: SessionData["context"] };
      if (sessionIdRef.current !== sid || historyBranchRef.current !== branch || options?.signal?.aborted || !sessionHookMountedRef.current) return;
      setHistoryCursor(d.context.oldestEntryId);
      setHasEarlierMessages(d.context.hasMore);
      const syncModelSelection = !before && modelSelectionVersionRef.current === modelSelectionVersion
        && !modelSwitchPendingRef.current && requestId > modelSelectionAppliedIdRef.current;
      if (syncModelSelection) modelSelectionAppliedIdRef.current = requestId;
      setData((prev) => {
        if (!prev || prev.sessionId !== sid) return prev;
        const context = before ? {
          ...prev.context,
          messages: [...d.context.messages, ...prev.context.messages],
          entryIds: [...d.context.entryIds, ...prev.context.entryIds],
          oldestEntryId: d.context.oldestEntryId,
          hasMore: d.context.hasMore,
        } : {
          ...d.context,
          model: syncModelSelection ? d.context.model : prev.context.model,
          thinkingLevel: syncModelSelection ? d.context.thinkingLevel : prev.context.thinkingLevel,
        };
        return { ...prev, context };
      });
      if (before) {
        // Prepending preserves all aliases and the live tail's anchor-relative keys.
        setMessages((prev) => [...d.context.messages, ...prev]);
        setEntryIds((prev) => [...d.context.entryIds, ...prev]);
      } else {
        const previous = loadedHistoryRef.current;
        // A branch replacement must not adopt live keys, even for identical prompts.
        setMessageKeyAliases((aliases) => carryMessageKeys({ ...previous, aliases }, d.context, false));
        deliveredUserRef.current = null;
        setLiveUserEntryIds(new Map());
        setMessages(d.context.messages);
        setEntryIds(d.context.entryIds ?? []);
      }
      loadedHistoryRef.current = before ? {
        messages: [...d.context.messages, ...loadedHistoryRef.current.messages],
        entryIds: [...d.context.entryIds, ...loadedHistoryRef.current.entryIds],
        oldestEntryId: d.context.oldestEntryId,
        hasMore: d.context.hasMore,
      } : d.context;
      return d.context;
    } catch (e) {
      if (!options?.signal?.aborted) console.error("Failed to load context:", e);
    }
  }, []);

  // One request per older cursor, kept until a different cursor renders. The sentinel can
  // report the same cursor again after its page landed but before React renders the next
  // one, and the outline locate can start from that stale cursor: both share the request
  // instead of prepending the same page twice. A failed or aborted request is forgotten.
  const olderPageRef = useRef<{ sid: string; leafId: string | null; before: string; page: Promise<SessionData["context"] | undefined> } | null>(null);
  const isOlderPageRequested = useCallback((sid: string, leafId: string | null, before: string) => {
    const asked = olderPageRef.current;
    return asked !== null && asked.sid === sid && asked.leafId === leafId && asked.before === before;
  }, []);
  useEffect(() => {
    // A reload can still bring an asked-for cursor back, so forget it once another one renders.
    if (olderPageRef.current && olderPageRef.current.before !== historyCursor) olderPageRef.current = null;
  }, [historyCursor]);
  const loadContext = useCallback((sid: string, leafId: string | null, before?: string | null, options?: { tail?: number; signal?: AbortSignal }) => {
    if (!before) return fetchContextPage(sid, leafId, before, options);
    const asked = olderPageRef.current;
    if (asked && isOlderPageRequested(sid, leafId, before)) return asked.page;
    const request = { sid, leafId, before, page: fetchContextPage(sid, leafId, before, options) };
    olderPageRef.current = request;
    void request.page.then((context) => {
      if (!context && olderPageRef.current === request) olderPageRef.current = null;
    });
    return request.page;
  }, [fetchContextPage, isOlderPageRequested]);

  const loadTools = useCallback(async (sid: string) => {
    if (endedSessionRef.current === sid) return null;
    try {
      const tools = await sendAgentCommand<ToolEntry[]>(sid, { type: "get_tools" });
      if (!tools || !sessionHookMountedRef.current || sessionIdRef.current !== sid) return null;
      const { getPresetFromTools } = await import("@/lib/tool-presets");
      setToolPresetState(sessionToolsPinnedRef.current ? getPresetFromTools(tools) : CONFIGURED_TOOL_PRESET);
      onSystemToolsChange?.(tools);
      return tools;
    } catch (e) {
      console.error("Failed to load tools:", e);
      return null;
    }
  }, [onSystemToolsChange, setToolPresetState, sendAgentCommand]);

  const promoteNewSession = useCallback((messageCount = 0, firstMessage = "(no messages)") => {
    const sid = sessionIdRef.current;
    if (!isNew || !newSessionCwd || !sid || newSessionPromotedRef.current) return;
    newSessionPromotedRef.current = true;
    const provisionalDraftKey = newSessionDraftKey;
    if (!provisionalDraftKey) return;
    if (provisionalDraftKey !== sid) {
      draftKeyAliasesRef.current.set(provisionalDraftKey, sid);
      const input = opts.chatInputRef?.current;
      if (input) input.rekeyDraft(provisionalDraftKey, sid);
      else rekeyDraft(provisionalDraftKey, sid);
    }
    onSessionCreated?.({
      id: sid,
      path: "",
      cwd: newSessionCwd,
      name: undefined,
      created: new Date().toISOString(),
      modified: new Date().toISOString(),
      messageCount,
      firstMessage,
      transient: true,
    }, provisionalDraftKey);
  }, [isNew, newSessionCwd, newSessionDraftKey, onSessionCreated, opts.chatInputRef]);

  const handleEventStreamError = useCallback((error: unknown) => {
    if (error instanceof AgentEventConnectionError) return;
    console.error("Failed to maintain the agent event stream:", error);
  }, []);

  const ensureNewSession = useCallback(async () => {
    if (sessionIdRef.current) return sessionIdRef.current;
    if (!isNew || !newSessionCwd) return sessionIdRef.current;
    if (ensuringNewSessionRef.current) return ensuringNewSessionRef.current;

    const cwd = newSessionCwd;
    const promise = (async () => {
      // Only send explicit user overrides. The server resolves the current
      // enabledModels scope atomically with AgentSession construction.
      const selectedModel = newSessionModelOverrideRef.current;
      const usageRunId = promptRunIdRef.current;
      const usageRequestId = ++contextUsageRequestIdRef.current;
      const selectedThinkingLevel = thinkingLevelOverrideRef.current;
      if (selectedModel) setPendingModel(selectedModel);
      // Undefined means the user never overrode the loadout: omit the field so Pi
      // resolves settings.json defaultTools instead of being pinned to ours.
      const toolNames = getToolNamesForPreset(toolPreset);
      sessionToolsPinnedRef.current = toolNames !== undefined;
      const res = await fetch("/api/agent/new", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          cwd: newSessionCwd,
          type: "ensure_session",
          ...(toolNames !== undefined ? { toolNames } : {}),
          ...(selectedModel ? { provider: selectedModel.provider, modelId: selectedModel.modelId } : {}),
          ...(selectedThinkingLevel
            ? { thinkingLevel: selectedThinkingLevel }
            : {}),
        }),
      });
      if (!res.ok) {
        // The server's reason (e.g. a deleted project folder) beats a bare status.
        const body = await res.json().catch(() => null) as { error?: unknown } | null;
        throw Object.assign(new Error(typeof body?.error === "string" ? body.error : `HTTP ${res.status}`), missingCwdFromBody(body));
      }
      // Explicit selections were just persisted as the new defaults.
      if (selectedModel || selectedThinkingLevel) invalidateModelsClientCache();
      const result = await res.json() as {
        sessionId: string;
        model?: SelectedModel | null;
        thinkingLevel?: ThinkingLevelOption;
        contextUsage?: { percent: number | null; contextWindow: number; tokens: number | null } | null;
      };
      // The draft moved to another cwd while this runtime was starting; drop it.
      if (warmCwdRef.current !== cwd) return null;
      const realId = result.sessionId;
      sessionIdRef.current = realId;
      if (sessionHookMountedRef.current && visiblePaneRef.current) {
        void eventConnectionRef.current?.ensureConnected(realId).catch(handleEventStreamError);
      }
      applyContextUsage(result.contextUsage, realId, usageRunId, usageRequestId);
      if (result.model && newSessionModelOverrideRef.current === selectedModel) {
        setPendingModel(result.model);
        if (!selectedModel) setNewSessionDefaultModel(result.model);
      }
      if (
        result.thinkingLevel
        && thinkingLevelOverrideRef.current === selectedThinkingLevel
      ) {
        setThinkingLevel(result.thinkingLevel);
      }
      return realId;
    })();

    ensuringNewSessionRef.current = promise;
    try {
      return await promise;
    } finally {
      ensuringNewSessionRef.current = null;
    }
  }, [applyContextUsage, handleEventStreamError, isNew, newSessionCwd, toolPreset]);

  // Opening the System or Tools panel may initialize an otherwise dormant
  // session. This is deliberately a non-prompt command: it creates no message
  // or model run, but lets users inspect the exact prompt before sending one.
  const loadSystemInfo = useCallback(async () => {
    if (endedSessionRef.current) return;
    const sid = sessionIdRef.current ?? await ensureNewSession();
    if (!sid) return;

    const [state] = await Promise.all([
      sendAgentCommand<AgentStateResponse>(sid, { type: "get_state" }),
      loadTools(sid),
    ]);
    if (!sessionHookMountedRef.current || sessionIdRef.current !== sid) return;
    setSystemPrompt(state.systemPrompt ?? "");
  }, [ensureNewSession, loadTools, sendAgentCommand]);

  const loadSlashCommands = useCallback(async () => {
    if (endedSessionRef.current) return [] as SlashCommandInfo[];
    const sid = sessionIdRef.current ?? await ensureNewSession();
    if (!sid) {
      setSlashCommands([]);
      return [] as SlashCommandInfo[];
    }
    setSlashCommandsLoading(true);
    try {
      const data = await sendAgentCommand<SlashCommandsResponse>(sid, { type: "get_commands" });
      if (sessionIdRef.current !== sid) return [];
      const commands = data?.commands ?? [];
      setSlashCommands(commands);
      return commands;
    } catch (e) {
      console.error("Failed to load slash commands:", e);
      if (sessionIdRef.current === sid) setSlashCommands([]);
      return [] as SlashCommandInfo[];
    } finally {
      if (sessionIdRef.current === sid) setSlashCommandsLoading(false);
    }
  }, [ensureNewSession, sendAgentCommand]);

  const loadArgumentCompletions = useCallback(async (name: string, prefix: string, signal: AbortSignal) => {
    // The slash palette may already have warmed this draft; completion itself never creates a session.
    const sid = sessionIdRef.current;
    if (!sid || endedSessionRef.current === sid || signal.aborted) return null;
    const items = await sendAgentCommand<AutocompleteItem[] | null>(sid, {
      type: "get_argument_completions", name, prefix,
    }, signal);
    return signal.aborted || sessionIdRef.current !== sid ? null : items;
  }, [sendAgentCommand]);

  const cancelEventStreamGrace = useCallback(() => {
    eventStreamGraceGenerationRef.current += 1;
    eventStreamGraceActiveRef.current = false;
    if (eventStreamGraceTimerRef.current) {
      clearTimeout(eventStreamGraceTimerRef.current);
      eventStreamGraceTimerRef.current = null;
    }
  }, []);

  const closeEvents = useCallback(() => {
    eventConnectionRef.current?.close();
  }, []);

  // The slash menu / System panel pre-warm a runtime, which is bound to the cwd it
  // started in (resources, project overrides, context files). When the draft moves
  // to another cwd, drop it so commands, tools and the first prompt use the new cwd.
  // The orphaned runtime is reclaimed by the server idle timeout.
  useEffect(() => {
    if (!isNew || warmCwdRef.current === newSessionCwd) return;
    warmCwdRef.current = newSessionCwd;
    setPromptMissingCwd(null);
    setModelsMissingCwd(null);
    if (!sessionIdRef.current && !ensuringNewSessionRef.current) return;
    cancelEventStreamGrace();
    closeEvents();
    sessionIdRef.current = null;
    ensuringNewSessionRef.current = null;
    setExtensionDialogs([]);
    setExtensionCustomUis([]);
    setSlashCommands([]);
    setSlashCommandsLoading(false);
    setSystemPrompt(null);
    setContextUsage(null);
    onSystemToolsChange?.(null);
  }, [isNew, newSessionCwd, cancelEventStreamGrace, closeEvents, onSystemToolsChange]);

  const ensureEventsConnected = useCallback((sid: string) => (
    eventConnectionRef.current!.ensureConnected(sid)
  ), []);

  const maintainEventsConnected = useCallback((sid: string) => {
    eventConnectionRef.current!.maintain(sid);
  }, []);

  // A different browser can start this session after it was opened here.
  // The sidebar's lightweight running-state poll gives us a cheap signal to
  // attach to the existing SSE stream without adding another synchronization
  // protocol to the chat.
  const refreshEventStream = useCallback((sid: string) => {
    void eventConnectionRef.current?.reconnect(sid).catch(handleEventStreamError);
  }, [handleEventStreamError]);

  useEffect(() => {
    if (!session?.id || !sessionRunning) return;
    maintainEventsConnected(session.id);
    return () => {
      if (
        sessionIdRef.current === session.id
        && !agentRunningRef.current
        && !eventStreamGraceActiveRef.current
        && !visiblePaneRef.current
        && (sessionPropIdRef.current !== session.id || !sessionRunningRef.current)
      ) {
        eventConnectionRef.current?.close();
      }
    };
  }, [maintainEventsConnected, session?.id, sessionRunning]);

  useEffect(() => {
    if (!isVisiblePane) {
      if (
        !agentRunningRef.current
        && !sessionRunningRef.current
        && !eventStreamGraceActiveRef.current
      ) {
        closeEvents();
      }
      return;
    }
    const sid = session?.id ?? sessionIdRef.current ?? null;
    if (!sid) return;
    cancelEventStreamGrace();
    void eventConnectionRef.current?.ensureConnected(sid).catch(handleEventStreamError);
  }, [cancelEventStreamGrace, closeEvents, handleEventStreamError, isVisiblePane, session?.id]);

  const startupRefreshRef = useRef<{ sid: string; mountId: number } | null>(null);
  const refreshStartupState = useCallback(async (sid: string) => {
    const mountId = sessionHookMountIdRef.current;
    if (startupRefreshRef.current?.sid === sid && startupRefreshRef.current.mountId === mountId) return;
    const refresh = { sid, mountId };
    startupRefreshRef.current = refresh;
    const selectionVersion = modelSelectionVersionRef.current;
    const selectedModel = newSessionModelOverrideRef.current;
    const selectedThinking = thinkingLevelOverrideRef.current;
    const runId = promptRunIdRef.current;
    const stillHere = () => sessionHookMountedRef.current && sessionHookMountIdRef.current === mountId
      && sessionIdRef.current === sid && endedSessionRef.current !== sid;
    try {
      // A handler can ask several dialogs, then change model/prompt: only full ready is final.
      const state = await sendAgentCommand<AgentStateResponse>(sid, { type: "get_state", waitUntilReady: true });
      if (!stillHere()) return;
      const requestId = ++contextUsageRequestIdRef.current;
      const [commands] = await Promise.all([
        sendAgentCommand<SlashCommandsResponse>(sid, { type: "get_commands" }),
        loadTools(sid),
      ]);
      if (!stillHere()) return;
      setSlashCommands(commands?.commands ?? []);
      setSystemPrompt(state.systemPrompt ?? "");
      if (typeof state.autoCompactionEnabled === "boolean") setAutoCompactionEnabled(state.autoCompactionEnabled);
      applyContextUsage(state.contextUsage, sid, runId, requestId, state.totalActiveMs);
      if (modelSelectionVersionRef.current === selectionVersion && !modelSwitchPendingRef.current
        && newSessionModelOverrideRef.current === selectedModel && thinkingLevelOverrideRef.current === selectedThinking
        && requestId > modelSelectionAppliedIdRef.current) {
        modelSelectionAppliedIdRef.current = requestId;
        if (state.model) {
          const model = { provider: state.model.provider, modelId: state.model.id };
          setCurrentModelOverride(model);
          setPendingModel(model);
          setNewSessionDefaultModel(model);
          if (selectedModel) setNewSessionModel(model);
        }
        if (state.thinkingLevel) setThinkingLevel(state.thinkingLevel as ThinkingLevelOption);
      }
      invalidateModelsClientCache();
    } catch (error) {
      console.error("Failed to refresh startup state:", error);
    } finally {
      if (startupRefreshRef.current === refresh) startupRefreshRef.current = null;
    }
  }, [applyContextUsage, loadTools, sendAgentCommand]);

  const respondToExtensionUi = useCallback(async (
    request: ExtensionUiDialogRequest,
    response: { value: string } | { confirmed: boolean } | { cancelled: true },
  ) => {
    const sid = sessionIdRef.current;
    setExtensionDialogs((queue) => queue.filter((dialog) => dialog.id !== request.id));
    if (!sid) return;
    try {
      const result = await sendAgentCommand<{ startupPending?: boolean }>(sid, {
        type: "extension_ui_response",
        id: request.id,
        ...response,
      });
      if (result?.startupPending) void refreshStartupState(sid);
    } catch (e) {
      console.error("Failed to send extension UI response:", e);
    }
  }, [refreshStartupState, sendAgentCommand]);

  const sendExtensionCustomInput = useCallback(async (request: ExtensionUiCustomRequest, data: string) => {
    const sid = sessionIdRef.current;
    if (!sid) return;
    try {
      const result = await sendAgentCommand<{ startupPending?: boolean }>(sid, {
        type: "extension_ui_input",
        id: request.id,
        data,
      });
      if (result?.startupPending) void refreshStartupState(sid);
    } catch (e) {
      console.error("Failed to send extension custom UI input:", e);
    }
  }, [refreshStartupState, sendAgentCommand]);

  const shownNoticeIdsRef = useRef(new Set<string>());
  const addNotice = useCallback((notice: { id?: string; message: string; type?: NoticeType }) => {
    const message = notice.message.trim();
    if (!message) return;
    if (notice.id) {
      const shown = shownNoticeIdsRef.current;
      if (shown.has(notice.id)) return;
      shown.add(notice.id);
      if (shown.size > 200) shown.delete(shown.values().next().value!);
    }
    dispatchNotice({
      type: "add",
      notice: {
        id: notice.id ?? createNoticeId(),
        message,
        type: notice.type ?? "info",
      },
    });
  }, []);

  const handleEditContent = useCallback(async (message: UserMessage, targetId: string) => {
    if (!session?.id || !composerDraftKey) return;
    try {
      await opts.chatInputRef?.current?.replaceMessage(message, () => {
        if (!sessionHookMountedRef.current || composerDraftKeyRef.current !== composerDraftKey) return false;
        setEdit(targetId);
        return true;
      });
    } catch (e) {
      addNotice({ type: "error", message: e instanceof Error ? e.message : String(e) });
    }
  }, [addNotice, composerDraftKey, opts.chatInputRef, session?.id, setEdit]);
  const cancelEdit = useCallback(() => setEdit(null), [setEdit]);

  const handleExtensionUiRequest = useCallback((request: ExtensionUiRequest) => {
    if (isBlockingExtensionUiRequest(request)) onAttentionNeeded?.(request);

    switch (request.method) {
      case "select":
      case "confirm":
      case "input":
      case "editor":
        setExtensionDialogs((queue) => queue.some((dialog) => dialog.id === request.id) ? queue : [...queue, request]);
        break;
      case "notify": {
        addNotice({
          id: request.id,
          message: request.messageKey ? t(request.messageKey) : stripAnsi(request.message),
          type: request.notifyType ?? "info",
        });
        break;
      }
      case "setTitle":
        if (request.title) document.title = stripAnsi(request.title);
        break;
      case "set_editor_text":
        opts.chatInputRef?.current?.setText(stripAnsi(request.text));
        break;
      case "custom":
        setExtensionCustomUis((queue) => {
          if (request.closed) return queue.filter((panel) => panel.id !== request.id);
          return queue.some((panel) => panel.id === request.id)
            ? queue.map((panel) => panel.id === request.id ? request : panel)
            : [...queue, request];
        });
        break;
    }
  }, [addNotice, onAttentionNeeded, opts.chatInputRef, t]);

  const flushStreamDeltas = useCallback(() => {
    if (streamDeltaFrameRef.current !== null) {
      cancelAnimationFrame(streamDeltaFrameRef.current);
      streamDeltaFrameRef.current = null;
    }
    const events = pendingStreamDeltasRef.current;
    if (events.length === 0) return;
    pendingStreamDeltasRef.current = [];
    dispatch({ type: "deltas", events });
  }, []);

  const queueStreamDelta = useCallback((event: ClientAssistantMessageEvent) => {
    pendingStreamDeltasRef.current.push(event);
    if (streamDeltaFrameRef.current !== null) return;
    function paint() {
      const events = pendingStreamDeltasRef.current;
      const tail = smoothTextRef.current && splitTextFrame(events);
      pendingStreamDeltasRef.current = tail ? [tail] : [];
      streamDeltaFrameRef.current = tail ? requestAnimationFrame(paint) : null;
      dispatch({ type: "deltas", events });
    }
    streamDeltaFrameRef.current = requestAnimationFrame(paint);
  }, []);

  const settleUiStage = useCallback(() => {
    flushStreamDeltas();
    const wasRunning = agentRunningRef.current;
    agentRunningRef.current = false;
    setAgentRunning(false);
    setAgentPhase(null);
    setRetryInfo(null);
    pendingToolProgressRef.current.clear();
    setActiveToolResults(new Map());
    setToolClocks(NO_TOOL_CLOCKS);
    dispatch({ type: "end" });
    return wasRunning;
  }, [flushStreamDeltas]);

  const notifyPromptStage = useCallback((runId: number, aborted = false, subagentsActive = false) => {
    if (notifiedPromptRunIdRef.current === runId) return false;
    notifiedPromptRunIdRef.current = runId;
    onAgentEnd?.({ aborted, subagentsActive });
    return true;
  }, [onAgentEnd]);

  const scheduleEventStreamClose = useCallback((sid: string) => {
    if (!sessionHookMountedRef.current) return;
    if (visiblePaneRef.current && sessionIdRef.current === sid) {
      cancelEventStreamGrace();
      return;
    }
    cancelEventStreamGrace();
    eventStreamGraceActiveRef.current = true;
    const generation = eventStreamGraceGenerationRef.current;

    const checkServerIdle = async () => {
      if (
        generation !== eventStreamGraceGenerationRef.current
        || sessionIdRef.current !== sid
        || !eventStreamGraceActiveRef.current
      ) return;

      try {
        const res = await fetch(`/api/agent/${encodeURIComponent(sid)}?systemPrompt=0`);
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const data = await res.json() as { running?: boolean; state?: AgentStateResponse };
        if (
          generation !== eventStreamGraceGenerationRef.current
          || sessionIdRef.current !== sid
          || !eventStreamGraceActiveRef.current
        ) return;

        const state = data.state;
        const promptActive = Boolean(data.running && state && (state.isStreaming || state.isPromptRunning));
        if (promptActive) {
          eventStreamGraceActiveRef.current = false;
          eventStreamGraceTimerRef.current = null;
          sdkAgentActiveRef.current = Boolean(state?.isStreaming);
          rpcPromptPendingRef.current = Boolean(state?.isPromptRunning);
          agentRunningRef.current = true;
          setAgentRunning(true);
          setAgentPhase(state?.isStreaming ? { kind: "waiting_model" } : { kind: "running_command" });
          return;
        }

        if (data.running && state?.isCompacting) {
          setIsCompacting(true);
          eventStreamGraceTimerRef.current = setTimeout(() => void checkServerIdle(), PROMPT_SETTLE_POLL_MS);
          return;
        }
        // Background children will wake the parent for its final reply; keep listening for it.
        if (data.running && state?.subagentsActive) {
          eventStreamGraceTimerRef.current = setTimeout(() => void checkServerIdle(), EVENT_STREAM_IDLE_GRACE_MS);
          return;
        }

        eventStreamGraceActiveRef.current = false;
        eventStreamGraceTimerRef.current = null;
        closeEvents();
      } catch {
        // Keep the stream alive while state cannot be verified.
        if (
          generation !== eventStreamGraceGenerationRef.current
          || sessionIdRef.current !== sid
          || !eventStreamGraceActiveRef.current
        ) return;
        eventStreamGraceTimerRef.current = setTimeout(() => void checkServerIdle(), PROMPT_SETTLE_POLL_MS);
      }
    };

    eventStreamGraceTimerRef.current = setTimeout(() => void checkServerIdle(), EVENT_STREAM_IDLE_GRACE_MS);
  }, [cancelEventStreamGrace, closeEvents]);

  const recoverUnconfirmedPrompt = useCallback(async (sid: string, runId: number) => {
    const submission = unconfirmedPromptsRef.current.get(runId);
    if (!submission?.ambiguous) return;
    if (submission.received) {
      unconfirmedPromptsRef.current.delete(runId);
      return;
    }
    let historyRead = false;
    let received = false;
    try {
      // Read after confirmed idle; entry ids distinguish an old identical prompt.
      const res = await fetch(`/api/sessions/${encodeURIComponent(sid)}?deferThinking=1&deferMedia=1&force=1`);
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const snapshot = await res.json() as SessionData;
      historyRead = true;
      received = historyBranchRef.current === submission.branch && snapshot.context.messages.filter((msg, index) => (
        msg.role === "user"
        && Boolean(snapshot.context.entryIds[index])
        && !submission.baselineIds.has(snapshot.context.entryIds[index])
        && userMessageReceiptKey(msg) === userMessageReceiptKey(submission.userMsg)
      )).length > submission.unpersistedMatches;
    } catch {
      // No positive proof: return the submission with a warning, never retry it.
    }
    if (promptRunIdRef.current !== runId || sessionIdRef.current !== sid
      || unconfirmedPromptsRef.current.get(runId) !== submission) return;
    unconfirmedPromptsRef.current.delete(runId);
    if (received || submission.received) return;
    restoreSubmission(submission.message, submission.images, submission.draftKey);
    addNotice({ type: "warning", message: t("chat.promptUnconfirmed") });
    if (historyRead) setMessages((prev) => prev.filter((msg) => msg !== submission.userMsg));
  }, [addNotice, restoreSubmission, t]);

  const finishPromptWithoutStream = useCallback(async (sid: string | null = sessionIdRef.current, runId = promptRunIdRef.current, aborted = false, subagentsActive = false) => {
    // Bail out before loadSession too: a stale finish for a previous run
    // must not overwrite the messages of the run currently streaming.
    if (promptRunIdRef.current !== runId) return;
    try {
      if (sid) {
        await recoverUnconfirmedPrompt(sid, runId);
        if (promptRunIdRef.current !== runId) return;
        await loadSession(sid);
      }
    } finally {
      if (promptRunIdRef.current !== runId) return;
      const promptWasPending = rpcPromptPendingRef.current;
      const agentWasActive = sdkAgentActiveRef.current;
      rpcPromptPendingRef.current = false;
      sdkAgentActiveRef.current = false;
      optimisticUserMessageKeyRef.current = null;
      const wasRunning = settleUiStage();
      if (promptWasPending) {
        notifyPromptStage(runId, aborted, subagentsActive);
      } else if (agentWasActive && wasRunning) {
        onAgentEnd?.({ aborted, subagentsActive });
      }
      if (sid) scheduleEventStreamClose(sid);
    }
  }, [loadSession, notifyPromptStage, onAgentEnd, recoverUnconfirmedPrompt, scheduleEventStreamClose, settleUiStage]);

  const waitForPromptSettlement = useCallback(async (sid: string, runId?: number) => {
    await delay(PROMPT_SETTLE_INITIAL_DELAY_MS);
    const startedAt = Date.now();

    while (sessionIdRef.current === sid && Date.now() - startedAt < PROMPT_SETTLE_MAX_MS) {
      if (runId !== undefined && promptRunIdRef.current !== runId) return;
      try {
        const res = await fetch(`/api/agent/${encodeURIComponent(sid)}?systemPrompt=0`);
        if (res.ok) {
          const data = await res.json() as { running?: boolean; state?: AgentStateResponse };
          const state = data.state;
          if (!data.running || !state || (!state.isStreaming && !state.isPromptRunning && !state.isCompacting)) {
            await finishPromptWithoutStream(sid, runId, state?.lastRunAborted === true, state?.subagentsActive === true);
            return;
          }
        }
      } catch {
        // SSE remains the primary completion path.
      }
      await delay(PROMPT_SETTLE_POLL_MS);
    }
  }, [finishPromptWithoutStream]);

  const waitForBashSettlement = useCallback(async (sid: string) => {
    const recoveryId = bashRecoveryIdRef.current + 1;
    bashRecoveryIdRef.current = recoveryId;

    while (
      bashRunningRef.current
      && bashRecoveryIdRef.current === recoveryId
      && sessionIdRef.current === sid
    ) {
      await delay(BASH_STATE_RECONCILE_MS);
      if (bashRecoveryIdRef.current !== recoveryId || sessionIdRef.current !== sid) return;
      try {
        const res = await fetch(`/api/agent/${encodeURIComponent(sid)}?systemPrompt=0`);
        if (!res.ok) continue;
        const data = await res.json() as { state?: AgentStateResponse };
        if (bashRecoveryIdRef.current !== recoveryId || sessionIdRef.current !== sid) return;
        if (data.state?.isBashRunning) continue;

        await loadSession(sid);
        if (bashRecoveryIdRef.current !== recoveryId || sessionIdRef.current !== sid) return;
        bashRunRef.current.settled = true;
        bashRunningRef.current = false;
        setBashRunning(false);
        setPendingBash(null);
        const idleRead = idleMessageReadRef.current;
        if (idleRead.dirty) void refreshIdleMessages(idleRead.sid);
        return;
      } catch {
        // Keep polling while the page is mounted; network recovery is transparent.
      }
    }
  }, [loadSession, refreshIdleMessages]);

  const resumeBash = useCallback((sid: string) => {
    if (endedSessionRef.current || sessionIdRef.current !== sid || bashRunningRef.current) return;
    bashRunningRef.current = true;
    setBashRunning(true);
    void waitForBashSettlement(sid);
  }, [waitForBashSettlement]);

  // Reconcile client streaming state with the server. When SSE events are
  // missed (network drop, mobile tab backgrounded, half-open connection),
  // agent_end never arrives and the UI stays in streaming state forever.
  // If the server reports idle while we still think it's running, finish
  // through the same settlement path used by non-streaming prompts.
  const reconcileAgentState = useCallback(async (sid: string) => {
    if (!agentRunningRef.current || sessionIdRef.current !== sid) return;
    const runId = promptRunIdRef.current;
    const usageRequestId = ++contextUsageRequestIdRef.current;
    const mountId = sessionHookMountIdRef.current;
    try {
      const res = await fetch(`/api/agent/${encodeURIComponent(sid)}?systemPrompt=0`);
      if (!res.ok) return;
      const data = await res.json() as { running?: boolean; state?: AgentStateResponse };
      // A slow response can straddle a run boundary (previous run finished
      // and the user already started the next one while this request was in
      // flight) — everything in it is stale, drop it.
      if (!sessionHookMountedRef.current || sessionHookMountIdRef.current !== mountId
        || sessionIdRef.current !== sid || promptRunIdRef.current !== runId) return;
      const state = data.state;
      // Mirror compaction state unconditionally: a missed compaction_end
      // would otherwise leave the "Stop compaction" UI stuck. No state
      // (wrapper destroyed) means nothing is compacting.
      setIsCompacting(state?.isCompacting ?? false);
      setQueuedMessages(normalizeQueuedMessages(state?.queuedMessages));
      // Mirror the server's auto-compaction toggle so a change made in another
      // client is reflected before the next /auto-compact reads the live value.
      if (typeof state?.autoCompactionEnabled === "boolean") {
        setAutoCompactionEnabled(state.autoCompactionEnabled);
      }
      applyContextUsage(state?.contextUsage, sid, runId, usageRequestId, state?.totalActiveMs);
      const busy = data.running && state
        && (state.isStreaming || state.isPromptRunning || state.isCompacting);
      if (busy) {
        sdkAgentActiveRef.current = Boolean(state.isStreaming);
        rpcPromptPendingRef.current = Boolean(state.isPromptRunning);
        return;
      }
      if (!agentRunningRef.current) return;
      await finishPromptWithoutStream(sid, runId, state?.lastRunAborted === true, state?.subagentsActive === true);
      // Recover the prompt refresh too when agent_end was missed, not on every poll.
      if (state) {
        const fullRes = await fetch(`/api/agent/${encodeURIComponent(sid)}`);
        if (!fullRes.ok) return;
        const full = await fullRes.json() as { state?: AgentStateResponse };
        if (!sessionHookMountedRef.current || sessionHookMountIdRef.current !== mountId
          || sessionIdRef.current !== sid || promptRunIdRef.current !== runId) return;
        if (full.state?.systemPrompt !== undefined) setSystemPrompt(full.state.systemPrompt ?? null);
      }
    } catch {
      // Network still down — the next poll / visibility / online tick retries.
    }
  }, [applyContextUsage, finishPromptWithoutStream]);

  // Recovery net for missed SSE events: while the agent is running, verify
  // against the server periodically and whenever the tab returns to the
  // foreground or the network comes back.
  useEffect(() => {
    if (!agentRunning) return;
    const reconcile = () => {
      // Read the ref on every tick: for brand-new sessions the id is
      // assigned only after ensure_session returns.
      const sid = sessionIdRef.current;
      if (sid) void reconcileAgentState(sid);
    };
    const onVisible = () => {
      if (document.visibilityState === "visible") reconcile();
    };
    const interval = setInterval(reconcile, AGENT_STATE_RECONCILE_MS);
    document.addEventListener("visibilitychange", onVisible);
    window.addEventListener("online", reconcile);
    return () => {
      clearInterval(interval);
      document.removeEventListener("visibilitychange", onVisible);
      window.removeEventListener("online", reconcile);
    };
  }, [agentRunning, reconcileAgentState]);

  useEffect(() => {
    const reconnectView = () => {
      const sid = sessionIdRef.current;
      if (!sid || document.visibilityState === "hidden") return;
      if (visiblePaneRef.current) {
        refreshEventStream(sid);
        return;
      }
      if (
        agentRunningRef.current
        || eventStreamGraceActiveRef.current
        || (sessionPropIdRef.current === sid && sessionRunningRef.current)
      ) {
        maintainEventsConnected(sid);
      }
    };
    const onVisible = () => {
      if (document.visibilityState === "visible") reconnectView();
    };
    document.addEventListener("visibilitychange", onVisible);
    window.addEventListener("online", reconnectView);
    window.addEventListener("pageshow", reconnectView);
    return () => {
      document.removeEventListener("visibilitychange", onVisible);
      window.removeEventListener("online", reconnectView);
      window.removeEventListener("pageshow", reconnectView);
    };
  }, [maintainEventsConnected, refreshEventStream]);

  useEffect(() => {
    agentRunningRef.current = agentRunning;
  }, [agentRunning]);

  const handleAgentEvent = useCallback((event: AgentEvent) => {
    if (endedSessionRef.current) return;
    if (event.type === "session_ended" && event.sessionId === sessionIdRef.current) {
      endedSessionRef.current = sessionIdRef.current;
      setSessionEnded(true);
      setLoading(false);
      setError(null);
      localAppendSeqRef.current += 1;
      promptRunIdRef.current += 1;
      rpcPromptPendingRef.current = false;
      sdkAgentActiveRef.current = false;
      bashRunningRef.current = false;
      cancelEventStreamGrace();
      eventConnectionRef.current?.close();
      settleUiStage();
      setBashRunning(false);
      setPendingBash(null);
      setIsCompacting(false);
      setQueuedMessages({ steering: [], followUp: [] });
      setExtensionDialogs([]);
      setExtensionCustomUis([]);
      // Disposal precedes this event: recover final custom messages from the read-only route.
      historyBranchRef.current += 1;
      navigationPendingRef.current = false;
      idleMessageReadRef.current.dirty = false;
      void loadSession(event.sessionId as string);
      return;
    }
    if (event.type !== "message_update") flushStreamDeltas();
    const unconfirmed = unconfirmedPromptsRef.current.get(promptRunIdRef.current);
    if (unconfirmed && event.type === "queue_update") {
      const queued = [...((event.steering as string[] | undefined) ?? []), ...((event.followUp as string[] | undefined) ?? [])];
      if (queued.filter((text) => text === unconfirmed.message).length > unconfirmed.queuedBefore) unconfirmed.received = true;
    }
    // The run's own user message is receipt even if a long run later pushes it out of the history page.
    if (unconfirmed && event.type === "message_end" && (event.message as AgentMessage | undefined)?.role === "user"
      && userMessageReceiptKey(event.message as AgentMessage) === userMessageReceiptKey(unconfirmed.userMsg)) {
      unconfirmed.received = true;
    }
    if (unconfirmed?.ambiguous && (event.type === "prompt_done" || event.type === "agent_settled")) {
      const sid = sessionIdRef.current;
      if (sid) void waitForPromptSettlement(sid, promptRunIdRef.current);
    }
    switch (event.type) {
      case "connected": {
        if (Array.isArray(event.pendingExtensionUiIds)) {
          const pending = new Set(event.pendingExtensionUiIds);
          // Retain live objects: reconnect replay must not reset typed dialog input.
          setExtensionDialogs((queue) => queue.filter((request) => pending.has(request.id)));
          setExtensionCustomUis((queue) => queue.filter((request) => pending.has(request.id)));
        }
        // SSE only snapshots the current message; completed steps missed while
        // disconnected must be recovered from persisted history on every handshake.
        const sid = sessionIdRef.current;
        if (event.isStreaming === true && !sdkAgentActiveRef.current && !rpcPromptPendingRef.current) {
          promptRunIdRef.current += 1;
        }
        if (sid) void loadSession(sid);
        // The handshake carries the complete live state. A partial held from before
        // the disconnect may have ended while events were lost, so drop it: the
        // server re-sends the in-flight message as `message_start` right after this.
        dispatch({ type: event.isStreaming === true ? "reconnect" : "end" });
        setToolClocks(endedToolClocks);
        if (event.isStreaming === true) {
          cancelEventStreamGrace();
          sdkAgentActiveRef.current = true;
          agentRunningRef.current = true;
          setAgentRunning(true);
          setAgentPhase(handshakePhase(event.runningTools));
        }
        break;
      }
      case "agent_start":
        // Runs started by another tab/extensions also fence reads from the previous run.
        if (!rpcPromptPendingRef.current) promptRunIdRef.current += 1;
        cancelEventStreamGrace();
        sdkAgentActiveRef.current = true;
        agentRunningRef.current = true;
        setAgentRunning(true);
        setAgentPhase({ kind: "waiting_model" });
        // A retry's wait is over once its run starts: pi's successful auto_retry_end
        // only comes with the retry's first complete reply, which can stream for minutes.
        setRetryInfo(null);
        dispatch({ type: "start" });
        break;
      case "agent_end":
        // One logical prompt can emit multiple agent_end events before retrying,
        // compacting, or continuing messages queued by extension handlers.
        // Keep the stream open until prompt_done/agent_settled and the idle grace.
        if (!agentRunningRef.current) break;
        setAgentPhase(null);
        setRetryInfo(null);
        dispatch({ type: "end" });
        if (sessionIdRef.current) {
          const sid = sessionIdRef.current;
          const runId = promptRunIdRef.current;
          const mountId = sessionHookMountIdRef.current;
          void loadSession(sid);
          const usageRequestId = ++contextUsageRequestIdRef.current;
          fetch(`/api/agent/${encodeURIComponent(sid)}`)
            .then((r) => r.ok ? r.json() : null)
            .then((d: { state?: AgentStateResponse } | null) => {
              if (!d || !sessionHookMountedRef.current || sessionHookMountIdRef.current !== mountId
                || sessionIdRef.current !== sid || promptRunIdRef.current !== runId) return;
              applyContextUsage(d.state?.contextUsage, sid, runId, usageRequestId, d.state?.totalActiveMs);
              if (d.state?.systemPrompt !== undefined) setSystemPrompt(d.state.systemPrompt ?? null);
              // Aborted turns can leave messages queued in pi (delivered with the
              // next turn); dead wrapper (no state) means the queue is gone.
              setQueuedMessages(normalizeQueuedMessages(d.state?.queuedMessages));
            })
            .catch(() => {});
        }
        break;
      case "agent_settled": {
        const agentWasActive = sdkAgentActiveRef.current;
        sdkAgentActiveRef.current = false;
        if (!agentWasActive || rpcPromptPendingRef.current) break;

        const sid = sessionIdRef.current;
        const wasRunning = settleUiStage();
        setIsCompacting(false);
        if (sid) {
          void loadSession(sid);
          scheduleEventStreamClose(sid);
        }
        if (wasRunning) onAgentEnd?.({ aborted: event.aborted === true, subagentsActive: event.subagentsActive === true });
        break;
      }
      case "prompt_done":
        {
          const runId = promptRunIdRef.current;
          const promptWasPending = rpcPromptPendingRef.current;
          rpcPromptPendingRef.current = false;
          // Keep optimisticUserMessageKeyRef: an extension command's
          // pi.sendUserMessage() run starts after prompt_done, and its user
          // message_end must replace the command bubble (/x -> /skill:x).
          const firstNotification = notifyPromptStage(runId, event.aborted === true, event.subagentsActive === true);
          if (!promptWasPending && !firstNotification) break;

          const sid = sessionIdRef.current;
          if (sid) void loadSession(sid);
          // An extension-injected agent may already have started before the
          // command's prompt_done. Keep that active stage visible and let its
          // agent_settled event perform the next completion transition.
          if (!sdkAgentActiveRef.current) {
            settleUiStage();
            if (sid) scheduleEventStreamClose(sid);
          }
        }
        break;
      case "prompt_error":
        addNotice({ type: "error", message: (event.errorMessage as string | undefined) ?? "Command failed" });
        break;
      case "extension_error":
        addNotice({
          id: typeof event.id === "string" ? event.id : undefined,
          type: "error",
          message: typeof event.extensionPath === "string" && event.extensionPath
            ? t("chat.extensionError", { path: event.extensionPath, error: String(event.error ?? "") })
            : String(event.error ?? t("chat.extensionCommandFailed")),
        });
        break;
      case "message_start":
      case "message_update": {
        // Ignore streaming events arriving after this run already finished
        // (e.g. SSE data buffered while the tab was frozen, flushed after
        // reconcile) — they would resurrect a ghost streaming bubble.
        if (!agentRunningRef.current) break;
        // Transcript system messages (prompt and tool loadout) are filtered
        // server-side; keep them out of the chat should one arrive.
        if (isSystemMessageEvent(event)) break;
        if (event.type === "message_start") {
          const msg = event.message as AgentMessage | undefined;
          if (msg?.role === "user") break;
          if (msg?.role === "assistant") {
            smoothTextRef.current = msg.provider === "antigravity"
              && !window.matchMedia("(prefers-reduced-motion: reduce)").matches;
            dispatch({ type: "snapshot", message: msg });
            if (msg.content.length > 0) setAgentPhase(null);
          } else if (msg) {
            setAgentPhase(null);
          }
        } else {
          const delta = event.assistantMessageEvent as ClientAssistantMessageEvent | undefined;
          if (delta) {
            queueStreamDelta(delta);
            if (delta.type !== "toolcall_start" && delta.type !== "toolcall_delta") {
              setAgentPhase(null);
            }
          }
        }
        break;
      }
      case "user_message_entry": {
        const delivered = deliveredUserRef.current;
        deliveredUserRef.current = null;
        const { entryId, timestamp } = event;
        if (!agentRunningRef.current || !delivered || delivered.message.timestamp !== timestamp || typeof entryId !== "string") break;
        setLiveUserEntryIds((ids) => {
          const next = new Map(ids).set(delivered.message, entryId);
          if (delivered.optimistic) next.set(delivered.optimistic, entryId);
          return next;
        });
        break;
      }
      case "message_end": {
        // Same late-event guard: after reconcile finished this run,
        // loadSession already loaded this message from the session file —
        // appending it again would duplicate it.
        if (!agentRunningRef.current) {
          const idle = event.message as AgentMessage | undefined;
          if (idle?.role === "custom" && !isHiddenCustomMessage(idle) && sessionIdRef.current) {
            // The SDK persisted it before this event; fence every earlier snapshot.
            localAppendSeqRef.current += 1;
            void refreshIdleMessages(sessionIdRef.current);
          }
          break;
        }
        if (isSystemMessageEvent(event)) break;
        const completed = event.message as AgentMessage | undefined;
        if (completed) localAppendSeqRef.current += 1;
        if (completed && completed.role === "user") {
          // Delivered steering/follow-up messages surface here as user
          // messages. The run's initial prompt also emits one, but handleSend
          // already appended it optimistically. Consume only the still-adjacent
          // optimistic bubble; later same-text queue deliveries must render.
          const delivered = normalizeToolCalls(completed);
          const deliveredKey = userMessageKey(delivered);
          const optimisticKey = optimisticUserMessageKeyRef.current;
          optimisticUserMessageKeyRef.current = null;
          const optimistic = optimisticKey === deliveredKey ? optimisticUserMessageRef.current ?? undefined : undefined;
          optimisticUserMessageRef.current = null;
          deliveredUserRef.current = { message: delivered, optimistic };
          setMessages((prev) => {
            if (hasTranscriptMessage(prev, delivered)) return prev;
            const last = prev[prev.length - 1];
            if (optimisticKey && last?.role === "user" && userMessageKey(last) === optimisticKey) {
              return optimisticKey === deliveredKey
                ? prev
                : [...prev.slice(0, -1), delivered];
            }
            return [...prev, delivered];
          });
        } else if (completed) {
          const normalized = normalizeToolCalls(completed) as AgentMessage;
          if (normalized.role === "toolResult") {
            setToolClocks((prev) => withoutToolClock(prev, normalized.toolCallId));
          }
          if (normalized.role === "assistant") {
            const usageTokens = assistantUsageTokens(normalized);
            if (usageTokens !== null) {
              // Local usage is newer than every network read already in flight.
              contextUsageAppliedIdRef.current = ++contextUsageRequestIdRef.current;
              setContextUsage((prev) => {
                const contextWindow = prev?.contextWindow ?? 0;
                if (contextWindow <= 0) return prev;
                return keepContextUsage(prev, {
                  tokens: usageTokens,
                  contextWindow,
                  percent: (usageTokens / contextWindow) * 100,
                });
              });
            }
            const completedAt = Date.now();
            const settled = { ...normalized, completedAt };
            const timed = applyThinkingTimings(settled, streamStateRef.current.streamingMessage, completedAt);
            setMessages((prev) => (
              hasTranscriptMessage(prev, normalized) ? prev : [...prev, timed]
            ));
          } else if (normalized.role !== "system") {
            setMessages((prev) => (
              hasTranscriptMessage(prev, normalized) ? prev : [...prev, normalized]
            ));
          }
        }
        dispatch({ type: "end" });
        setAgentPhase({ kind: "waiting_model" });
        break;
      }
      case "tool_execution_start": {
        const now = performance.now();
        setToolClocks((prev) => applyToolClockEvent(prev, event, now));
        const id = event.toolCallId as string;
        const name = event.toolName as string;
        const label = toolPresentation(name, event.args as Record<string, unknown> | undefined).label;
        setAgentPhase((prev) => {
          const tools = prev?.kind === "running_tools" ? [...prev.tools] : [];
          // A reconnect replays the start after the handshake listed the tool without its label.
          const at = tools.findIndex((t) => t.id === id);
          if (at < 0) tools.push({ id, name, label });
          else tools[at] = { ...tools[at], label };
          return { kind: "running_tools", tools };
        });
        break;
      }
      case "tool_execution_update": {
        const id = event.toolCallId as string;
        const name = event.toolName as string;
        const partialResult = event.partialResult as Partial<ToolResultMessage> | undefined;
        const content = partialResult?.content;
        if ((toolPresentation(name).as === "bash" || name === "powershell" || name === "Agent") && Array.isArray(content)) {
          pendingToolProgressRef.current.set(id, {
            role: "toolResult", toolCallId: id, toolName: name, content,
            isError: partialResult?.isError, details: partialResult?.details,
          });
          if (toolProgressFrameRef.current === null) {
            toolProgressFrameRef.current = requestAnimationFrame(() => {
              toolProgressFrameRef.current = null;
              const updates = pendingToolProgressRef.current;
              if (!updates.size) return;
              pendingToolProgressRef.current = new Map();
              setActiveToolResults((prev) => {
                const next = new Map(prev);
                for (const [key, partial] of updates) next.set(key, partial);
                return next;
              });
            });
          }
        }
        setAgentPhase((prev) => {
          const tools = prev?.kind === "running_tools" ? prev.tools : [];
          const existing = tools.find((tool) => tool.id === id);
          const nextName = name || existing?.name || "tool";
          if (existing?.name === nextName) return prev;
          return {
            kind: "running_tools",
            tools: [...tools.filter((tool) => tool.id !== id), { id, name: nextName }],
          };
        });
        break;
      }
      case "tool_execution_end": {
        const id = event.toolCallId as string;
        onToolEnd?.(event.toolName as string);
        pendingToolProgressRef.current.delete(id);
        const now = performance.now();
        setToolClocks((prev) => applyToolClockEvent(prev, event, now));
        setActiveToolResults((prev) => {
          if (!prev.has(id)) return prev;
          const next = new Map(prev);
          next.delete(id);
          return next;
        });
        setAgentPhase((prev) => {
          if (prev?.kind !== "running_tools") return prev;
          const tools = prev.tools.filter((t) => t.id !== id);
          if (tools.length === 0) return { kind: "waiting_model" };
          return { kind: "running_tools", tools };
        });
        break;
      }
      case "queue_update":
        setQueuedMessages({
          steering: [...((event.steering as string[] | undefined) ?? [])],
          followUp: [...((event.followUp as string[] | undefined) ?? [])],
        });
        break;
      case "auto_retry_start":
      case "summarization_retry_scheduled":
        setRetryInfo({ attempt: event.attempt as number, maxAttempts: event.maxAttempts as number, errorMessage: event.errorMessage as string | undefined });
        break;
      case "auto_retry_end":
      case "summarization_retry_attempt_start":
      case "summarization_retry_finished":
        setRetryInfo(null);
        break;
      case "auto_compaction_start":
      case "compaction_start":
        setIsCompacting(true);
        setCompactError(null);
        setCompactResult(null);
        break;
      case "auto_compaction_end":
      case "compaction_end":
        setIsCompacting(false);
        setRetryInfo(null);
        if (event.errorMessage) {
          setCompactError(event.errorMessage as string);
          setCompactResult(null);
        } else if (!event.aborted) {
          setCompactResult(readCompactResult(event.result, (event.reason as string | undefined) ?? "auto"));
          if (sessionIdRef.current) loadSession(sessionIdRef.current);
        }
        break;
      case "bash_output": {
        const { id, command, output, startedAt, excludeFromContext } = event;
        if (typeof id !== "string" || typeof command !== "string"
          || typeof output !== "string" || typeof startedAt !== "number" || !Number.isFinite(startedAt)) break;
        const sid = sessionIdRef.current;
        if (!sid) break;
        const run = bashRunRef.current;
        const replacesRun = run.id !== null && run.id !== id;
        if ((run.settled && run.id === id)
          || (replacesRun && run.startedAt !== undefined && startedAt <= run.startedAt)) break;
        // Server start times order runs even when polling missed the idle gap between them.
        bashRunRef.current = { id, settled: false, startedAt };
        if (!bashRunningRef.current) resumeBash(sid);
        else if (replacesRun) void waitForBashSettlement(sid);
        if (replacesRun && !run.settled) {
          localAppendSeqRef.current += 1; // Fence history reads started for the previous command.
          void loadSession(sid);
        }
        setPendingBash((pending) => ({
          id, command, startedAt: pending?.id === id ? pending.startedAt : startedAt,
          excludeFromContext: excludeFromContext === true, liveOutput: stripAnsi(output),
        }));
        break;
      }
      case "editor_paste":
        if (typeof event.text === "string") opts.chatInputRef?.current?.pasteText(stripAnsi(event.text));
        break;
      case "extension_ui_request":
        handleExtensionUiRequest(event as ExtensionUiRequest);
        break;
      case "cache_keepalive_refreshed":
        // Idle only: a running turn reloads at its end, and a reload mid-stream would disturb it.
        if (sessionIdRef.current && !agentRunningRef.current) loadSession(sessionIdRef.current);
        break;
      case "entry_appended":
        // Extensions may record usage via pi.appendUsage(); clear any cached /session snapshot, and
        // refresh while idle (running turns reload stats at agent_end).
        if ((event.entry as { type?: unknown } | undefined)?.type === "usage") {
          setSessionStatsOverride(null);
          if (sessionIdRef.current && !agentRunningRef.current) {
            void refreshIdleMessages(sessionIdRef.current);
          }
        }
        break;
      case "extension_ui_closed":
        setExtensionDialogs((queue) => queue.filter((dialog) => dialog.id !== event.id));
        setExtensionCustomUis((queue) => queue.filter((panel) => panel.id !== event.id));
        break;
    }
  }, [addNotice, opts.chatInputRef, applyContextUsage, cancelEventStreamGrace, flushStreamDeltas, handleExtensionUiRequest, loadSession, notifyPromptStage, onAgentEnd, onToolEnd, queueStreamDelta, scheduleEventStreamClose, settleUiStage, waitForPromptSettlement, refreshIdleMessages, resumeBash, waitForBashSettlement, t]);
  handleAgentEventRef.current = handleAgentEvent;

  const handleSend = useCallback(async (message: string, images?: AttachedImage[]) => {
    const trimmedMessage = message.trim();
    if (!trimmedMessage && !images?.length) return;
    if (endedSessionRef.current || agentRunningRef.current || bashRunningRef.current) {
      if (!endedSessionRef.current && !images?.length && trimmedMessage.startsWith("!")) {
        addNotice({ type: "warning", message: t("chat.bashBusy") });
      }
      restoreSubmission(message, images, composerDraftKey);
      return;
    }
    const editTarget = composerDraftKey && getDraftEditTarget(composerDraftKey);
    if (editTarget) {
      // Navigation and prompt are separate requests: rejection after navigation
      // keeps the moved leaf, but the normal prompt recovery preserves the draft.
      if (!(await handleNavigateRef.current?.(editTarget))) {
        restoreSubmission(message, images, composerDraftKey);
        return;
      }
      setEdit(null, composerDraftKey);
    }
    const isSlashCommandPrompt = !images?.length && trimmedMessage.startsWith("/");

    const isBashCommand = !images?.length && trimmedMessage.startsWith("!");
    if (isBashCommand) {
      const isExcluded = trimmedMessage.startsWith("!!");
      const bashCmd = (isExcluded ? trimmedMessage.slice(2) : trimmedMessage.slice(1)).trim();
      if (!bashCmd) {
        restoreSubmission(message, images, composerDraftKey);
        return;
      }
      await executeBashRef.current?.(bashCmd, isExcluded);
      return;
    }

    const baselineIds = new Set(loadedHistoryRef.current.entryIds.filter(Boolean));
    const branch = historyBranchRef.current;
    const promptRunId = promptRunIdRef.current + 1;
    cancelEventStreamGrace();
    rpcPromptPendingRef.current = true;

    const imageBlocks = images?.map((img) => ({ type: "image" as const, source: { type: "base64" as const, media_type: img.mimeType, data: img.data } }));
    const userMsg: AgentMessage = {
      role: "user",
      content: imageBlocks?.length
        ? [...(message.trim() ? [{ type: "text" as const, text: message }] : []), ...imageBlocks]
        : message,
      timestamp: Date.now(),
    };
    setMessages((prev) => [...prev, userMsg]);
    localAppendSeqRef.current += 1;
    optimisticUserMessageKeyRef.current = userMessageKey(userMsg);
    optimisticUserMessageRef.current = userMsg;
    promptRunIdRef.current = promptRunId;
    agentRunningRef.current = true;
    setAgentRunning(true);
    setAgentPhase(isSlashCommandPrompt ? { kind: "running_command" } : { kind: "waiting_model" });
    dispatch({ type: "start" });
    pendingScrollToBottomRef.current = true;
    pendingPromptRef.current = { runId: promptRunId, message, images, userMsg };

    const submission = {
      message, images, draftKey: composerDraftKey, userMsg, baselineIds, branch,
      received: false, ambiguous: false,
      queuedBefore: [...queuedMessages.steering, ...queuedMessages.followUp].filter((text) => text === message).length,
      // SSE appends have no entry ids until reload; their later persistence is not this send's receipt.
      unpersistedMatches: loadedHistoryRef.current.messages.filter((msg, index) => msg.role === "user"
        && !loadedHistoryRef.current.entryIds[index] && userMessageReceiptKey(msg) === userMessageReceiptKey(userMsg)).length,
    };
    const piImages = images?.map((img) => ({ type: "image" as const, data: img.data, mimeType: img.mimeType }));
    let managedSubagentPrompt = false;
    let promptQueued = false;
    promptRunGateRef.current.begin(promptRunId);

    const abandonUnsentPrompt = () => {
      if (pendingPromptRef.current?.runId !== promptRunId) return;
      pendingPromptRef.current = null;
      rpcPromptPendingRef.current = false;
      setMessages((prev) => {
        const optimisticIndex = prev.lastIndexOf(userMsg);
        return optimisticIndex === -1
          ? prev
          : [...prev.slice(0, optimisticIndex), ...prev.slice(optimisticIndex + 1)];
      });
      restoreSubmission(message, images, composerDraftKey);
      optimisticUserMessageKeyRef.current = null;
      if (promptRunIdRef.current === promptRunId) {
        agentRunningRef.current = false;
        setAgentRunning(false);
        setAgentPhase(null);
        dispatch({ type: "end" });
      }
    };

    const abortDispatchedPrompt = async (sid: string) => {
      try {
        const recalled = await sendAgentCommand<RecalledQueue>(sid, { type: "abort" });
        setQueuedMessages({ steering: [], followUp: [] });
        restoreRecalledQueue(recalled);
      } catch (abortError) {
        addNotice({
          type: "error",
          message: abortError instanceof Error ? abortError.message : String(abortError),
        });
      }
    };

    const result = await dispatchPromptRun({
      gate: promptRunGateRef.current,
      runId: promptRunId,
      currentRunId: () => promptRunIdRef.current,
      currentSessionId: () => sessionIdRef.current,
      // prompt_done can arrive before a delayed POST reply, and another tab
      // can then start a run without incrementing this tab's local run id.
      promptPending: () => rpcPromptPendingRef.current,
      abandonUnsent: abandonUnsentPrompt,
      onDispatched: () => {
        unconfirmedPromptsRef.current.set(promptRunId, submission);
        if (pendingPromptRef.current?.runId === promptRunId) pendingPromptRef.current = null;
      },
      abort: abortDispatchedPrompt,
      prepare: async () => {
        if (isNew && newSessionCwd) {
          const selectedModel = newSessionModel;
          const existingSid = sessionIdRef.current ?? await ensuringNewSessionRef.current;
          if (promptRunGateRef.current.isCancelled(promptRunId)) return null;
          const sid = existingSid ?? await ensureNewSession();
          if (promptRunGateRef.current.isCancelled(promptRunId)) return null;
          if (!sid) throw new Error("Unable to create a session for the prompt");
          if (selectedModel) {
            setPendingModel(selectedModel);
            if (existingSid) {
              const result = await sendAgentCommand<{ thinkingLevel?: string }>(sid, { type: "set_model", provider: selectedModel.provider, modelId: selectedModel.modelId });
              if (result?.thinkingLevel) setThinkingLevel(result.thinkingLevel as ThinkingLevelOption);
              if (promptRunGateRef.current.isCancelled(promptRunId)) return null;
            }
          }
          // Switching sessions unmounts this composer and closes its stream. The prompt
          // still goes out, so the new session runs and gets its sidebar row (#1146).
          if (sessionHookMountedRef.current) {
            await ensureEventsConnected(sid).catch((error) => {
              if (sessionHookMountedRef.current) throw error;
            });
          }
          if (promptRunGateRef.current.isCancelled(promptRunId)) return null;
          return sid;
        }
        if (session) {
          await ensureEventsConnected(session.id);
          if (promptRunGateRef.current.isCancelled(promptRunId)) return null;
          return session.id;
        }
        throw new Error("No active session for the prompt");
      },
      send: async (sid) => {
        const response = await sendAgentCommand<{ queued?: boolean; subagentAction?: "steered" | "resumed" }>(sid, {
          type: "prompt",
          message,
          ...(piImages?.length ? { images: piImages } : {}),
        });
        setPromptMissingCwd(null);
        promptQueued = response?.queued === true;
        managedSubagentPrompt = response?.subagentAction === "steered" || response?.subagentAction === "resumed";
      },
    });

    if (result.status === "cancelled_after_dispatch") {
      // Stopped while the POST failed: the server may never have seen it, so verify like any ambiguous send.
      submission.ambiguous = true;
      void waitForPromptSettlement(result.sessionId, promptRunId);
      return;
    }
    if (result.status !== "failed") unconfirmedPromptsRef.current.delete(promptRunId);
    if (result.status === "abandoned" || result.status === "aborted" || result.status === "stale") {
      return;
    }
    if (result.status === "failed") {
      const e = result.error;
      const sentSessionId = result.sessionId;
      const promptRequestStarted = result.requestStarted;
      console.error("Failed to send message:", e);
      const definitivelyRejected = !promptRequestStarted || isPromptRejectedError(e);
      // A transport/proxy failure after dispatch is ambiguous: the server may
      // have accepted the prompt before the response was lost. Keep SSE alive
      // until server state confirms the run is idle.
      if (!definitivelyRejected && sentSessionId) {
        submission.ambiguous = true;
        void waitForPromptSettlement(sentSessionId, promptRunId);
        return;
      }
      unconfirmedPromptsRef.current.delete(promptRunId);
      rpcPromptPendingRef.current = false;
      if (pendingPromptRef.current?.runId === promptRunId) pendingPromptRef.current = null;
      setMessages((prev) => {
        const optimisticIndex = prev.lastIndexOf(userMsg);
        return optimisticIndex === -1
          ? prev
          : [...prev.slice(0, optimisticIndex), ...prev.slice(optimisticIndex + 1)];
      });
      const missing = missingCwdFromBody(e);
      if (missing) setPromptMissingCwd(missing.cwd);
      else addNotice({ type: "error", message: e instanceof Error ? e.message : String(e) });
      restoreSubmission(message, images, composerDraftKey);
      optimisticUserMessageKeyRef.current = null;
      // Rejection only describes this submission. Another tab or an event we
      // missed may still have a real run active for the same session, so keep
      // its SSE connection until server state says the wrapper is idle.
      if (sentSessionId) {
        void reconcileAgentState(sentSessionId);
        return;
      }
      agentRunningRef.current = false;
      closeEvents();
      setAgentRunning(false);
      setAgentPhase(null);
      dispatch({ type: "end" });
      return;
    }
    if (isNew && newSessionCwd) promoteNewSession(1, message);
    if (promptQueued) {
      // A late ACK after Recall + resend belongs to an older run: drop its bubble, leave the new run's state alone.
      if (promptRunIdRef.current !== promptRunId || sessionIdRef.current !== result.sessionId) {
        setMessages((prev) => prev.filter((msg) => msg !== userMsg));
        return;
      }
      if (optimisticUserMessageKeyRef.current !== null) setMessages((prev) => prev.filter((msg) => msg !== userMsg));
      optimisticUserMessageKeyRef.current = null;
      rpcPromptPendingRef.current = false;
      if (!sdkAgentActiveRef.current) settleUiStage();
      return;
    }
    if (managedSubagentPrompt && result.sessionId) {
      rpcPromptPendingRef.current = false;
      void waitForPromptSettlement(result.sessionId, promptRunId);
      return;
    }
    if (isSlashCommandPrompt && result.sessionId) {
      void waitForPromptSettlement(result.sessionId, promptRunId);
    }
  }, [isNew, newSessionCwd, newSessionModel, session, ensureNewSession, ensureEventsConnected, promoteNewSession, waitForPromptSettlement, addNotice, cancelEventStreamGrace, closeEvents, composerDraftKey, reconcileAgentState, restoreRecalledQueue, restoreSubmission, setEdit, settleUiStage, queuedMessages, t, sendAgentCommand]);

  const handleDirectImageGeneration = useCallback(async (request: ImageGenerationRequest, sourceImages: Base64ImageAttachment[] = []): Promise<ImageGenerationResult> => {
    if (agentRunningRef.current || bashRunningRef.current || directImageRunningRef.current) throw new Error("Cannot generate an image while the session is busy");
    const requestId = crypto.randomUUID();
    directImageRunningRef.current = true;
    directImageRequestIdRef.current = requestId;
    directImageCancelledRef.current = false;
    setDirectImageRunning(true);
    try {
      const sid = session?.id ?? (isNew && newSessionCwd ? await ensureNewSession() : null);
      if (!sid) throw new Error("No active session for image generation");
      if (directImageCancelledRef.current) throw new DOMException("Image generation cancelled", "AbortError");
      const result = await sendAgentCommand<ImageGenerationResult>(sid, {
        type: IMAGE_DIRECT_COMMAND,
        requestId,
        arguments: request,
        ...(sourceImages.length ? { sourceImages } : {}),
      });
      await loadSession(sid);
      if (isNew && newSessionCwd) promoteNewSession(1, request.prompt);
      return result;
    } finally {
      if (directImageRequestIdRef.current === requestId) {
        directImageRunningRef.current = false;
        directImageRequestIdRef.current = null;
        directImageCancelledRef.current = false;
        setDirectImageRunning(false);
      }
    }
  }, [ensureNewSession, isNew, loadSession, newSessionCwd, promoteNewSession, session?.id, sendAgentCommand]);

  const abortDirectImageGeneration = useCallback(async () => {
    directImageCancelledRef.current = true;
    const sid = sessionIdRef.current;
    const requestId = directImageRequestIdRef.current;
    if (sid && requestId) await sendAgentCommand(sid, { type: IMAGE_ABORT_COMMAND, requestId });
  }, [sendAgentCommand]);

  const executeBash = useCallback(async (command: string, excludeFromContext: boolean) => {
    if (agentRunningRef.current || bashRunningRef.current) return;
    const inputText = `${excludeFromContext ? "!!" : "!"}${command}`;
    bashAbortRequestedRef.current = false;
    bashRunningRef.current = true;
    bashRecoveryIdRef.current += 1;
    const id = crypto.randomUUID();
    bashRunRef.current = { id, settled: false, startedAt: bashRunRef.current.startedAt };
    setPendingBash({ id, command, excludeFromContext, startedAt: Date.now() });
    setBashRunning(true);
    try {
      const result = await dispatchBashRun({
        abortRequested: () => bashAbortRequestedRef.current,
        prepare: async () => {
          const sid = sessionIdRef.current ?? session?.id ?? await ensureNewSession();
          // Extension dialogs need SSE; keep this inside prepare so Stop can still cancel an unsent command.
          if (sid && !bashAbortRequestedRef.current) await ensureEventsConnected(sid);
          return sid;
        },
        send: async (sid) => {
          await sendAgentCommand(sid, {
            type: "bash",
            id,
            command,
            excludeFromContext,
          });
        },
        loadResults: async (sid) => {
          if (sessionIdRef.current === sid) await loadSession(sid);
        },
        restoreUnsent: () => restoreSubmission(inputText, undefined, composerDraftKey),
      });
      if (result.status === "completed" || result.status === "cancelled_after_dispatch") {
        if (bashRunRef.current.id === id) bashRunRef.current.settled = true;
        promoteNewSession(1, inputText);
      }
    } catch (e) {
      console.error("Failed to execute shell command:", e);
      if (!(e instanceof AgentCommandError && e.code === EXTENSION_REPORTED_CODE)) {
        addNotice({ type: "error", message: e instanceof AgentCommandError && e.code === "bash_busy"
          ? t("chat.bashBusy") : e instanceof Error ? e.message : String(e) });
      }
      restoreSubmission(inputText, undefined, composerDraftKey);
    } finally {
      if (bashRunRef.current.id === id) {
        bashRunningRef.current = false;
        setPendingBash(null);
        setBashRunning(false);
      }
      const idleRead = idleMessageReadRef.current;
      if (idleRead.dirty) void refreshIdleMessages(idleRead.sid);
    }
  }, [addNotice, composerDraftKey, ensureEventsConnected, ensureNewSession, loadSession, promoteNewSession, refreshIdleMessages, restoreSubmission, session, t, sendAgentCommand]);
  executeBashRef.current = executeBash;

  const handleAbort = useCallback(async () => {
    const runId = promptRunIdRef.current;
    const sid = sessionIdRef.current;
    const sendStop = async (type: "abort" | "abort_bash") => {
      if (!sid || stopRequestPendingRef.current) return;
      stopRequestPendingRef.current = true;
      try {
        const recalled = await sendAgentCommand<RecalledQueue>(sid, { type });
        if (type === "abort") setQueuedMessages({ steering: [], followUp: [] });
        restoreRecalledQueue(recalled);
      } catch (e) {
        console.error("Failed to abort:", e);
        addNotice({ type: "error", message: e instanceof Error ? e.message : String(e) });
      } finally {
        stopRequestPendingRef.current = false;
      }
    };
    if (bashRunningRef.current) {
      bashAbortRequestedRef.current = true;
      await sendStop("abort_bash");
      return;
    }

    const pending = pendingPromptRef.current;
    if (promptRunGateRef.current.isInFlight(runId) || pending?.runId === runId) {
      promptRunGateRef.current.cancel(runId);
    }

    const localUnsent = Boolean(
      pending
      && pending.runId === runId
      && promptRunGateRef.current.shouldAbandonUnsent(runId),
    );
    if (localUnsent && pending) {
      pendingPromptRef.current = null;
      rpcPromptPendingRef.current = false;
      setMessages((prev) => {
        const optimisticIndex = prev.lastIndexOf(pending.userMsg);
        return optimisticIndex === -1
          ? prev
          : [...prev.slice(0, optimisticIndex), ...prev.slice(optimisticIndex + 1)];
      });
      restoreSubmission(pending.message, pending.images, composerDraftKey);
      optimisticUserMessageKeyRef.current = null;
      agentRunningRef.current = false;
      setAgentRunning(false);
      setAgentPhase(null);
      dispatch({ type: "end" });
      return;
    }

    const command = resolveStopCommand({
      bashRunning: false,
      hasSessionId: Boolean(sid),
      localUnsent,
      agentRunning: agentRunningRef.current || rpcPromptPendingRef.current,
    });
    const queuedSubagent = session?.relation?.kind === "subagent" && session.relation.status === "queued";
    if (queuedSubagent && sid) {
      await sendStop("abort");
      return;
    }
    if (command === "none" || !sid) return;
    await sendStop(command === "abort_bash" ? "abort_bash" : "abort");
  }, [addNotice, composerDraftKey, restoreRecalledQueue, restoreSubmission, session, sendAgentCommand]);

  const handleFork = useCallback(async (entryId: string, name?: string, draft?: () => Promise<ChatDraft>, preserveSource = false) => {
    if (bashRunningRef.current) return;
    const sid = sessionIdRef.current;
    if (!sid) return;
    setForkingEntryId(entryId);
    try {
      const result = await sendAgentCommand<{ cancelled?: boolean; newSessionId?: string }>(sid, {
        ...(preserveSource ? { type: "fork_branch", before: true } : { type: "fork" }),
        entryId,
        ...(name ? { name } : {}),
      });
      const { cancelled, newSessionId } = result ?? {};
      if (!cancelled && newSessionId) {
        if (draft) setDraft(newSessionId, await draft());
        onSessionForked?.(newSessionId);
      }
    } catch (e) {
      addNotice({ type: "error", message: e instanceof Error ? e.message : t("session.forkFailed") });
    } finally {
      setForkingEntryId(null);
    }
  }, [addNotice, onSessionForked, sendAgentCommand, t]);

  /** After the server saved an explicit effort: mirror it as that model's remembered level. */
  const rememberThinkingLevel = useCallback((provider: string, modelId: string, level: ThinkingLevelOption) => {
    setRememberedThinkingLevels((current) => ({ ...current, [`${provider}/${modelId}`]: level }));
    invalidateModelsClientCache();
  }, []);

  // What a switch to this model applies (pi's setModel): its remembered level, else the default, clamped.
  const thinkingLevelAfterSwitch = useCallback((provider: string, modelId: string): ThinkingLevelOption | null => {
    const level = rememberedThinkingLevels[`${provider}/${modelId}`] ?? modelDefaultThinkingLevel;
    return level ? clampThinkingLevelTo(modelThinkingLevels[`${provider}:${modelId}`], level) as ThinkingLevelOption : null;
  }, [modelDefaultThinkingLevel, modelThinkingLevels, rememberedThinkingLevels]);

  const handleLeafChange = useCallback(async (leafId: string | null): Promise<boolean> => {
    if (endedSessionRef.current || bashRunningRef.current || agentRunningRef.current || sessionRunningRef.current || isCompacting || navigationPendingRef.current) return false;
    const sid = sessionIdRef.current;
    if (!sid) return false;
    navigationPendingRef.current = true;
    historyBranchRef.current += 1;
    try {
      if (leafId) {
        const result = await sendAgentCommand<{ cancelled?: boolean; aborted?: boolean }>(sid, {
          type: "navigate_tree", targetId: leafId,
        });
        if (result?.cancelled || result?.aborted) return false;
      }
      if (!sessionHookMountedRef.current || sessionIdRef.current !== sid || endedSessionRef.current === sid) return false;
      setActiveLeafId(leafId);
      return Boolean(await loadContext(sid, leafId));
    } catch (e) {
      addNotice({ type: "error", message: e instanceof Error ? e.message : String(e) });
      return false;
    } finally {
      navigationPendingRef.current = false;
      if (idleMessageReadRef.current.dirty) void refreshIdleMessages(idleMessageReadRef.current.sid);
    }
  }, [addNotice, isCompacting, loadContext, refreshIdleMessages, sendAgentCommand]);

  const handleNavigate = handleLeafChange;
  handleNavigateRef.current = handleNavigate;

  /** `level` is an effort picked for this model in the same step; without it the model's remembered level applies. */
  const handleModelChange = useCallback(async (provider: string, modelId: string, level?: ThinkingLevelOption) => {
    if (endedSessionRef.current) return;
    if (isNew) {
      const selectedModel = { provider, modelId };
      newSessionModelOverrideRef.current = selectedModel;
      setNewSessionModel(selectedModel);
      setPendingModel(selectedModel);
      const sid = sessionIdRef.current ?? await ensuringNewSessionRef.current;
      if (!sid) {
        // No session yet — mirror what pi will resolve when the session is created. An
        // effort chosen for the previous model does not carry over: this one's own applies.
        thinkingLevelOverrideRef.current = level ?? null;
        setThinkingLevel(level ?? resolveDefaultThinkingLevel({
          models: {},
          thinkingLevels: modelThinkingLevels,
          thinkingLevelPins: modelThinkingLevelPins,
          rememberedThinkingLevels,
          defaultThinkingLevel: modelDefaultThinkingLevel,
        }, selectedModel));
        return;
      }
      try {
        const result = await sendAgentCommand<{ thinkingLevel?: string }>(sid, { type: "set_model", provider, modelId, ...(level ? { thinkingLevel: level } : {}) });
        if (level) rememberThinkingLevel(provider, modelId, level);
        // setModel may reset the level (per-model pin or global default); keep the picker honest.
        if (result?.thinkingLevel) {
          setThinkingLevel(result.thinkingLevel as ThinkingLevelOption);
        }
      } catch (e) {
        console.error("Failed to set model:", e);
      }
      return;
    }
    const sid = sessionIdRef.current;
    if (!sid || modelSwitchPendingRef.current) return;
    const target = { provider, modelId };
    const previousOverride = currentModelOverride;
    modelSwitchPendingRef.current = true;
    setCurrentModelOverride(target);
    setModelSwitching(true);
    // A file reload mid-run would replace live messages. The next request uses this choice.
    const midRun = agentRunningRef.current || bashRunningRef.current;
    const stillHere = () => sessionHookMountedRef.current && sessionIdRef.current === sid;
    const syncSelection = (selected: { provider: string; id: string; thinkingLevel?: string }) => {
      if (!stillHere()) return;
      modelSelectionVersionRef.current += 1;
      setCurrentModelOverride({ provider: selected.provider, modelId: selected.id });
      if (selected.thinkingLevel) setThinkingLevel(selected.thinkingLevel as ThinkingLevelOption);
    };
    try {
      const selected = await sendAgentCommand<{ provider: string; id: string; thinkingLevel?: string }>(sid, { type: "set_model", provider, modelId, ...(level ? { thinkingLevel: level } : {}) });
      if (level) rememberThinkingLevel(provider, modelId, level);
      if (!stillHere()) return;
      syncSelection(selected);
      modelSwitchPendingRef.current = false;
      if (!midRun && !agentRunningRef.current && !bashRunningRef.current) await loadSession(sid);
    } catch (e) {
      console.error("Failed to set model:", e);
      if (!stillHere()) return;
      modelSelectionVersionRef.current += 1;
      modelSwitchPendingRef.current = false;
      setCurrentModelOverride(previousOverride);
      addNotice({
        type: "error",
        message: t("chat.modelSwitchFailed", { error: e instanceof Error ? e.message : String(e) }),
      });
      // A lost response can follow a successful write: recover from live state, never disk mid-run.
      if (midRun || agentRunningRef.current || bashRunningRef.current) {
        const state = await sendAgentCommand<AgentStateResponse>(sid, { type: "get_state" }).catch(() => null);
        if (state?.model) syncSelection({ ...state.model, thinkingLevel: state.thinkingLevel });
      } else {
        await loadSession(sid);
      }
    } finally {
      modelSwitchPendingRef.current = false;
      if (stillHere()) setModelSwitching(false);
    }
  }, [addNotice, currentModelOverride, isNew, loadSession, modelDefaultThinkingLevel, modelThinkingLevelPins, modelThinkingLevels, rememberThinkingLevel, rememberedThinkingLevels, setNewSessionModel, t, sendAgentCommand]);

  const handleCompact = useCallback(async (options?: { customInstructions?: string; restoreCommand?: string }) => {
    const sid = sessionIdRef.current;
    if (!sid || isCompacting) return;
    setIsCompacting(true);
    setCompactError(null);
    setCompactResult(null);
    try {
      const result = await sendAgentCommand<CompactCommandResult>(sid, {
        type: "compact",
        ...(options?.customInstructions ? { customInstructions: options.customInstructions } : {}),
      });
      setCompactResult(readCompactResult(result, "manual"));
      // A loading screen would unmount the composer and discard focus and selection.
      await loadSession(sid);
      promoteNewSession();
    } catch (e) {
      setCompactError(e instanceof Error ? e.message : String(e));
      setCompactResult(null);
      // The detached slash caller must clear its input before a fast failure returns it.
      if (options?.restoreCommand) setTimeout(() => restoreSubmission(options.restoreCommand!, undefined, composerDraftKey), 0);
    } finally {
      setIsCompacting(false);
    }
  }, [composerDraftKey, isCompacting, loadSession, promoteNewSession, restoreSubmission, sendAgentCommand]);

  // The banner otherwise stays until the next compaction, e.g. "Nothing to compact".
  const dismissCompactError = useCallback(() => setCompactError(null), []);

  const loadModels = useCallback(async (signal?: AbortSignal, force = false, refreshToken?: number) => {
    let d: ModelsResponse;
    try {
      d = await loadModelsWithClientCache(modelsUrl, async () => {
        const res = await fetch(modelsUrl);
        if (!res.ok) {
          const body: unknown = await res.json().catch(() => null);
          const detail = body && typeof body === "object" && "error" in body && typeof body.error === "string"
            ? body.error : "";
          throw Object.assign(new Error(detail || `Failed to load models (HTTP ${res.status})`), missingCwdFromBody(body));
        }
        return res.json() as Promise<ModelsResponse>;
      }, { force, refreshToken });
      signal?.throwIfAborted();
    } catch (e) {
      if (!signal?.aborted && !(e instanceof DOMException && e.name === "AbortError")) {
        const missing = missingCwdFromBody(e);
        setModelsMissingCwd(missing?.cwd ?? null);
        setModelError(missing ? null : e instanceof Error ? e.message : String(e));
      }
      throw e;
    }
    setModelsMissingCwd(typeof d.missingCwd === "string" && d.missingCwd ? d.missingCwd : null);
    setModelNames(d.models);
    setModelError(d.modelError ?? null);
    setModelScopeWarnings(d.modelScopeWarnings ?? []);
    setModelThinkingLevels(d.thinkingLevels ?? {});
    setModelThinkingLevelMaps(d.thinkingLevelMaps ?? {});
    setModelThinkingLevelPins(d.thinkingLevelPins ?? {});
    setModelDefaultThinkingLevel(d.defaultThinkingLevel);
    setRememberedThinkingLevels(d.rememberedThinkingLevels ?? {});
    const nextModelList = d.modelList ?? [];
    setModelList(nextModelList);
    setProviderNames(d.providerNames ?? {});
    setAllModelList(d.allModelList ?? null);
    if (isNew && !sessionIdRef.current) {
      const selectedModel = newSessionModelOverrideRef.current;
      if (selectedModel && nextModelList.length > 0 && !(d.allModelList ?? nextModelList).some(
        (model) => model.provider === selectedModel.provider && model.id === selectedModel.modelId,
      )) {
        newSessionModelOverrideRef.current = null;
        setNewSessionModel(null);
        setPendingModel(null);
      }
      // The first listed model is not necessarily the runtime's automatic choice.
      const displayModel = getDefaultDisplayModel(d);
      setNewSessionDefaultModel(displayModel);
      if (thinkingLevelOverrideRef.current === null) {
        setThinkingLevel(resolveDefaultThinkingLevel(d, newSessionModelOverrideRef.current ?? displayModel));
      }
    }
  }, [isNew, modelsUrl]);

  const handleBuiltinSlashCommand = useCallback(async (text: string): Promise<BuiltinSlashCommandResult> => {
    if (!text.startsWith("/")) return { handled: false };
    const match = text.match(/^\/([^\s]+)(?:\s+([\s\S]*))?$/);
    if (!match) return { handled: false };

    const [, commandName, rawArgs = ""] = match;
    const args = rawArgs.trim();
    const sid = sessionIdRef.current ?? await ensureNewSession();
    const complete = (result: BuiltinSlashCommandResult): BuiltinSlashCommandResult => {
      if (!result.handled) return result;
      if (result.error) {
        addNotice({ type: "error", message: result.error });
      } else if (!result.action) {
        addNotice({ type: "success", message: result.message ?? "Command completed" });
      }
      return result;
    };

    try {
      switch (commandName) {
        case "compact": {
          if (!sid || isCompacting) return complete({ handled: true, error: "No active session to compact" });
          void handleCompact({ ...(args ? { customInstructions: args } : {}), restoreCommand: text });
          return complete({ handled: true, action: "compact" });
        }

        case "reload": {
          if (!sid) return complete({ handled: true, error: "No active session to reload" });
          await sendAgentCommand(sid, { type: "reload" });
          await Promise.all([
            loadSession(sid, false, true),
            loadTools(sid),
            loadSlashCommands(),
            loadModels(undefined, true),
          ]);
          return complete({ handled: true, message: "Reloaded session resources" });
        }

        case "name": {
          if (!sid) return complete({ handled: true, error: "No active session to name" });
          if (!args) return complete({ handled: true, error: "Usage: /name <name>" });
          await sendAgentCommand(sid, { type: "set_session_name", name: args });
          if (await loadSession(sid)) promoteNewSession();
          return complete({ handled: true, message: `Session renamed to ${args}` });
        }

        case "session": {
          if (!sid) return complete({ handled: true, error: "No active session" });
          const stats = await sendAgentCommand<SessionStatsInfo>(sid, { type: "get_session_stats" });
          if (stats) {
            setSessionStatsOverride(stats);
          }
          onSessionStatsPanelOpen?.();
          return complete({ handled: true, action: "openSessionStats" });
        }

        case "copy": {
          if (!sid) return complete({ handled: true, error: "No active session" });
          const text = sendAgentCommand<LastAssistantTextResponse>(sid, { type: "get_last_assistant_text" })
            .then((data) => data?.text ?? "");
          // Start the write before awaiting (Safari); an empty reply rejects so the clipboard is left alone.
          const copied = copyPendingText(text.then((value) => value || Promise.reject(new Error("empty"))));
          copied.catch(() => {});
          if (!(await text)) return complete({ handled: true, error: "No assistant message to copy" });
          try {
            await copied;
          } catch {
            return complete({ handled: true, error: t("chat.copyFailed") });
          }
          return complete({ handled: true, message: "Copied last assistant message" });
        }

        case "auto-compact": {
          if (!sid) return complete({ handled: true, error: "No active session" });
          // Read the live server value instead of a local default: an idle session
          // has no wrapper, and assuming "enabled" would write the wrong toggle
          // when settings.json already disabled it.
          const state = await sendAgentCommand<AgentStateResponse>(sid, { type: "get_state" });
          const current = typeof state?.autoCompactionEnabled === "boolean"
            ? state.autoCompactionEnabled
            : true;
          const next = !current;
          await sendAgentCommand(sid, { type: "set_auto_compaction", enabled: next });
          setAutoCompactionEnabled(next);
          return complete({
            handled: true,
            message: next ? "Auto-compaction enabled" : "Auto-compaction disabled",
          });
        }

        case "clone": {
          if (!sid) return complete({ handled: true, error: "No active session to clone" });
          if (agentRunningRef.current || bashRunningRef.current) {
            return complete({ handled: true, error: "Cannot clone while the session is running" });
          }
          const result = await sendAgentCommand<{ cancelled?: boolean; byExtension?: boolean; newSessionId?: string }>(sid, {
            type: "clone",
            leafId: activeLeafId,
          });
          if (result?.cancelled && result.byExtension) return { handled: true };
          if (result?.cancelled || !result?.newSessionId) {
            return complete({ handled: true, error: "Cannot clone an empty or unsaved session" });
          }
          const completed = complete({ handled: true, message: "Cloned current session branch" });
          onSessionForked?.(result.newSessionId);
          return completed;
        }

        case "bug": {
          if (!sid) return complete({ handled: true, error: "No active session to report" });
          if (agentRunningRef.current || bashRunningRef.current) {
            return complete({ handled: true, error: "Cannot report a bug while the session is running" });
          }
          const result = await sendAgentCommand<BugReportOutcome>(sid, {
            type: "bug_report",
            ...(args ? { hint: args } : {}),
          });
          if (!result) return complete({ handled: true, error: "Bug report failed" });
          return complete({
            handled: true,
            message: result.delivery === "upload"
              ? `Bug report uploaded. Report ID: ${result.id}`
              : `Upload failed (${result.error ?? "unknown error"}); exported to ${result.path}`,
          });
        }

        default:
          return { handled: false };
      }
    } catch (e) {
      return complete({ handled: true, error: e instanceof Error ? e.message : String(e) });
    }
  }, [activeLeafId, addNotice, ensureNewSession, handleCompact, isCompacting, loadModels, loadSession, loadSlashCommands, loadTools, promoteNewSession, onSessionForked, onSessionStatsPanelOpen, t, sendAgentCommand]);

  // Let AgentSession.prompt decide atomically whether to queue against the
  // current run or start a new turn if it settled while the request was in
  // flight. Direct steer/followUp calls can strand a message in an idle queue.
  const sendStreamingPrompt = useCallback(async (
    message: string,
    behavior: "steer" | "followUp",
    images?: AttachedImage[],
  ) => {
    const sid = sessionIdRef.current;
    const restore = () => restoreSubmission(message, images, composerDraftKey);
    if (composerDraftKey && getDraftEditTarget(composerDraftKey)) {
      restore();
      return;
    }
    if (!sid) {
      restore();
      addNotice({ type: "error", message: "No active session for the queued message" });
      return;
    }
    const piImages = images?.map((img) => ({ type: "image" as const, data: img.data, mimeType: img.mimeType }));
    try {
      await sendAgentCommand(sid, {
        type: "prompt",
        message,
        streamingBehavior: behavior,
        ...(piImages?.length ? { images: piImages } : {}),
      });
      setPromptMissingCwd(null);
    } catch (e) {
      console.error("Failed to submit streaming prompt:", e);
      restore();
      if (!isPromptRejectedError(e)) {
        addNotice({ type: "warning", message: t("chat.promptUnconfirmed") });
        return;
      }
      const missing = missingCwdFromBody(e);
      if (missing) setPromptMissingCwd(missing.cwd);
      else addNotice({
        type: "error",
        message: e instanceof Error ? e.message : String(e),
      });
    }
  }, [addNotice, composerDraftKey, restoreSubmission, t, sendAgentCommand]);

  const handleSteer = useCallback(async (message: string, images?: AttachedImage[]) => {
    await sendStreamingPrompt(message, "steer", images);
  }, [sendStreamingPrompt]);

  const handlePromptWithStreamingBehavior = useCallback(async (
    message: string,
    behavior: "steer" | "followUp",
    images?: AttachedImage[],
  ) => {
    await sendStreamingPrompt(message, behavior, images);
  }, [sendStreamingPrompt]);

  const handleFollowUp = useCallback(async (message: string, images?: AttachedImage[]) => {
    await sendStreamingPrompt(message, "followUp", images);
  }, [sendStreamingPrompt]);

  const handleAbortCompaction = useCallback(async () => {
    const sid = sessionIdRef.current;
    if (!sid) return;
    try {
      await sendAgentCommand(sid, { type: "abort_compaction" });
    } catch (e) {
      console.error("Failed to abort compaction:", e);
    }
  }, [sendAgentCommand]);

  const handleRecallQueue = useCallback(async () => {
    const sid = sessionIdRef.current;
    if (!sid) return;
    try {
      const result = await sendAgentCommand<RecalledQueue>(sid, { type: "clear_queue" });
      // clearQueue also emits an empty queue_update, but that only reaches us
      // while SSE is connected — clear locally so idle recalls update the UI.
      setQueuedMessages({ steering: [], followUp: [] });
      restoreRecalledQueue(result);
    } catch (e) {
      console.error("Failed to recall queued messages:", e);
      addNotice({ type: "error", message: e instanceof Error ? e.message : "Failed to recall queued messages" });
    }
  }, [addNotice, restoreRecalledQueue, sendAgentCommand]);

  const handleThinkingLevelChange = useCallback(async (level: ThinkingLevelOption) => {
    if (endedSessionRef.current) return;
    setThinkingLevel(level);
    if (isNew && !sessionIdRef.current) thinkingLevelOverrideRef.current = level;
    const sid = sessionIdRef.current ?? await ensuringNewSessionRef.current;
    // Without a runtime the choice is a startup override; the server records it at creation.
    if (!sid) return;
    try {
      await sendAgentCommand(sid, { type: "set_thinking_level", level });
      if (displayModel) rememberThinkingLevel(displayModel.provider, displayModel.modelId, level);
    } catch (e) {
      console.error("Failed to set thinking level:", e);
    }
  }, [displayModel, isNew, rememberThinkingLevel, sendAgentCommand]);

  const handleToolPresetChange = useCallback(async (preset: ToolPreset) => {
    if (endedSessionRef.current) return;
    const toolNames = getToolNamesForPreset(preset);
    setPreferredToolPreset(preset);
    setToolPresetState(preset);
    const sid = sessionIdRef.current ?? await ensuringNewSessionRef.current;
    if (!sid) {
      sessionToolsPinnedRef.current = toolNames !== undefined;
      return;
    }
    try {
      const result = await sendAgentCommand<{ sessionId?: string; recreated?: boolean }>(sid, {
        type: "set_tools",
        ...(toolNames !== undefined ? { toolNames } : {}),
      });
      sessionToolsPinnedRef.current = toolNames !== undefined;
      const activeSessionId = result?.sessionId ?? sid;
      const recreated = result?.recreated === true;
      if (activeSessionId !== sid) {
        cancelEventStreamGrace();
        closeEvents();
        sessionIdRef.current = activeSessionId;
      }
      if (recreated || activeSessionId !== sid) {
        // Requests of the replaced runtime can no longer be answered.
        setExtensionDialogs([]);
        setExtensionCustomUis([]);
      }
      setSlashCommands([]);
      if (visiblePaneRef.current && (recreated || activeSessionId !== sid)) {
        refreshEventStream(activeSessionId);
      }
      const [state] = await Promise.all([
        sendAgentCommand<AgentStateResponse>(activeSessionId, { type: "get_state" }),
        loadTools(activeSessionId),
      ]);
      if (sessionHookMountedRef.current && sessionIdRef.current === activeSessionId) {
        setSystemPrompt(state.systemPrompt ?? "");
      }
    } catch (e) {
      console.error("Failed to set tools:", e);
    }
  }, [cancelEventStreamGrace, closeEvents, loadTools, refreshEventStream, setToolPresetState, sendAgentCommand]);

  const scrollToMessage = useCallback((element: HTMLElement, viewportOffset = 16) => {
    const container = scrollContainerRef.current;
    if (!container) return;
    initialScrollDoneRef.current = true;
    pendingScrollToBottomRef.current = false;
    isNearBottomRef.current = false;
    container.scrollTo({
      top: element.getBoundingClientRect().top
        - container.getBoundingClientRect().top
        + container.scrollTop
        - viewportOffset,
      behavior: "instant",
    });
    previousScrollTopRef.current = container.scrollTop;
  }, []);

  function syncFollowAfterReflow(container: HTMLElement) {
    // The layout correction isn't a user scroll toward the tail. Only keep following at the actual bottom.
    previousScrollTopRef.current = container.scrollTop;
    isNearBottomRef.current = isScrollAtTail(container.scrollTop, container.clientHeight, container.scrollHeight);
  }

  const handleScrollPositionChange = useCallback(() => {
    const container = scrollContainerRef.current;
    if (container) {
      const { scrollTop, clientHeight, scrollHeight } = container;
      const isAgentRunning = agentRunningRef.current;
      const wasAttached = isNearBottomRef.current;
      const isAttached = getLiveFollowAttached(
        wasAttached,
        previousScrollTopRef.current,
        scrollTop,
        clientHeight,
        scrollHeight,
        isAgentRunning
          ? CHAT_SCROLL_REATTACH_TOLERANCE
          : CHAT_SCROLL_TAIL_TOLERANCE,
      );
      isNearBottomRef.current = isAttached;
      previousScrollTopRef.current = scrollTop;
      if (!wasAttached && isAttached && isAgentRunning) {
        scrollToBottom("instant");
      }
    }
  }, [scrollToBottom]);

  // Load session on mount; a failed load can rerun the same open via retryLoadSession.
  const openSessionRef = useRef<() => void>(() => {});
  const retryLoadSession = useCallback(() => openSessionRef.current(), []);
  useEffect(() => {
    sessionHookMountedRef.current = true;
    sessionHookMountIdRef.current += 1;
    contextUsageAppliedIdRef.current = contextUsageRequestIdRef.current;
    if (session) {
      sessionIdRef.current = session.id;
      const openSession = () => void loadSession(session.id, true, true).then((agentState) => {
        if (agentState?.running) {
          loadTools(session.id);
          // A retry after a later refresh failed must not attach a second time to a run already tracked.
          if (!agentRunningRef.current && (agentState.state?.isStreaming || agentState.state?.isPromptRunning)) {
            sdkAgentActiveRef.current = Boolean(agentState.state.isStreaming);
            rpcPromptPendingRef.current = Boolean(agentState.state.isPromptRunning);
            agentRunningRef.current = true;
            setAgentRunning(true);
            setAgentPhase(agentState.state.isStreaming ? { kind: "waiting_model" } : { kind: "running_command" });
            dispatch({ type: "resume" });
            void maintainEventsConnected(session.id);
            if (!agentState.state.isStreaming && agentState.state.isPromptRunning) {
              void waitForPromptSettlement(session.id);
            }
          }
          if (agentState.state?.isBashRunning) {
            resumeBash(session.id);
            refreshEventStream(session.id); // Replay the latest output after restoring shell-running state.
          }
        }
        if (agentState?.state) {
          if (agentState.state.isCompacting !== undefined) setIsCompacting(agentState.state.isCompacting);
          if (typeof agentState.state.autoCompactionEnabled === "boolean") setAutoCompactionEnabled(agentState.state.autoCompactionEnabled);
          if (agentState.state.systemPrompt !== undefined) setSystemPrompt(agentState.state.systemPrompt ?? null);
          if (agentState.state.queuedMessages !== undefined) setQueuedMessages(normalizeQueuedMessages(agentState.state.queuedMessages));
        }
      });
      openSessionRef.current = openSession;
      openSession();
    }
    return () => {
      sessionHookMountedRef.current = false;
      if (toolProgressFrameRef.current !== null) cancelAnimationFrame(toolProgressFrameRef.current);
      toolProgressFrameRef.current = null;
      pendingToolProgressRef.current.clear();
      if (streamDeltaFrameRef.current !== null) cancelAnimationFrame(streamDeltaFrameRef.current);
      streamDeltaFrameRef.current = null;
      pendingStreamDeltasRef.current = [];
      bashRecoveryIdRef.current += 1;
      cancelEventStreamGrace();
      closeEvents();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    onSystemPromptChange?.(systemPrompt);
  }, [systemPrompt, onSystemPromptChange]);

  useEffect(() => {
    onSystemInfoLoaderChange?.(loadSystemInfo);
    return () => onSystemInfoLoaderChange?.(null);
  }, [loadSystemInfo, onSystemInfoLoaderChange]);

  useEffect(() => {
    if (!onBranchDataChange) return;
    onBranchDataChange(data?.tree ?? [], activeLeafId, sessionEnded ? undefined : handleLeafChange);
  }, [data?.tree, activeLeafId, handleLeafChange, onBranchDataChange, sessionEnded]);

  const hasMessages = messages.length > 0;
  useEffect(() => {
    const container = scrollContainerRef.current;
    if (!container) return;
    previousScrollTopRef.current = container.scrollTop;
    container.addEventListener("scroll", handleScrollPositionChange, { passive: true });
    return () => {
      container.removeEventListener("scroll", handleScrollPositionChange);
    };
  }, [hasMessages, loading, handleScrollPositionChange]);

  useLayoutEffect(() => {
    if (messages.length > 0) {
      if (pendingScrollToBottomRef.current) {
        pendingScrollToBottomRef.current = false;
        initialScrollDoneRef.current = true;
        scrollToBottom("instant");
      } else if (!initialScrollDoneRef.current) {
        initialScrollDoneRef.current = true;
        scrollToBottom("instant");
      } else if (isNearBottomRef.current) {
        scrollToBottom("instant");
      }
    }
  }, [messages.length, agentRunning, scrollToBottom, streamState.streamingMessage]);

  // A draft shows the default model but sends none, so re-read the default when its tab
  // is shown again: another tab may have changed it meanwhile.
  const draftVisible = isNew && isVisiblePane;
  // Load the model list with bounded retries; loadModels exposes each failure.
  useEffect(() => {
    const controller = new AbortController();
    const force = modelsRefreshKeyRef.current !== modelsRefreshKey;
    modelsRefreshKeyRef.current = modelsRefreshKey;
    (async () => {
      for (let attempt = 0; ; attempt++) {
        try {
          await loadModels(controller.signal, force, modelsRefreshKey);
          return;
        } catch (e) {
          if (controller.signal.aborted) return;
          if (e instanceof DOMException && e.name === "AbortError") return;
          if (attempt >= MODELS_RETRY_DELAYS_MS.length) return;
          await delay(MODELS_RETRY_DELAYS_MS[attempt]);
          if (controller.signal.aborted) return;
        }
      }
    })();
    return () => controller.abort();
  }, [loadModels, modelsRefreshKey, draftVisible]);

  useEffect(() => {
    if (!compactResult) return;
    const t = setTimeout(() => setCompactResult(null), 6000);
    return () => clearTimeout(t);
  }, [compactResult]);

  // Pause notice expiry while hovered or focused.
  // The remainingMs/startedAt/oldestId refs implement a true pause-and-resume instead of resetting the 5s timer.
  const [pausedNoticeId, setPausedNoticeId] = useState<string | null>(null);
  const noticeRemainingMsRef = useRef(NOTICE_VISIBLE_MS);
  const noticeTimerStartedAtRef = useRef<number | null>(null);
  const noticeOldestIdRef = useRef<string | null>(null);

  useEffect(() => {
    if (noticeState.visible.length === 0) {
      noticeOldestIdRef.current = null;
      return;
    }
    const exiting = noticeState.visible.find((notice) => notice.exiting);
    if (exiting) {
      const t = setTimeout(() => {
        dispatchNotice({ type: "remove", id: exiting.id });
      }, NOTICE_EXIT_ANIMATION_MS);
      return () => clearTimeout(t);
    }
    const oldest = noticeState.visible[0];
    if (!oldest) return;
    // Oldest visible notice changed; restart the countdown
    if (noticeOldestIdRef.current !== oldest.id) {
      noticeOldestIdRef.current = oldest.id;
      // A link (an MCP sign-in URL) has to be opened, so it stays long enough to reach it.
      // A multi-line report (the /mcp status) needs time to read.
      noticeRemainingMsRef.current = /https?:\/\//.test(oldest.message)
        ? NOTICE_LINK_VISIBLE_MS
        : oldest.message.split("\n").length >= 3 ? NOTICE_LONG_VISIBLE_MS : NOTICE_VISIBLE_MS;
    }
    if (noticeState.visible.some((notice) => notice.id === pausedNoticeId)) return;
    noticeTimerStartedAtRef.current = Date.now();
    const t = setTimeout(() => {
      dispatchNotice({ type: "mark_oldest_exiting" });
    }, noticeRemainingMsRef.current);
    return () => {
      clearTimeout(t);
      // Accrue the elapsed time so the countdown resumes from the remaining time
      if (noticeTimerStartedAtRef.current !== null) {
        noticeRemainingMsRef.current = Math.max(
          0,
          noticeRemainingMsRef.current - (Date.now() - noticeTimerStartedAtRef.current),
        );
        noticeTimerStartedAtRef.current = null;
      }
    };
  }, [noticeState.visible, pausedNoticeId]);

  useEffect(() => {
    setSessionStatsOverride(null);
  }, [messages.length, contextUsage?.tokens, contextUsage?.percent, contextUsage?.contextWindow]);

  const messageKeys = useMemo(
    () => messageRenderKeys(entryIds, messages.length, messageKeyAliases),
    [entryIds, messages.length, messageKeyAliases],
  );

  return {
    // State
    data, loading, error, activeLeafId, messages, activeToolResults, toolClocks, entryIds, liveUserEntryIds, messageKeys, historyCursor, hasEarlierMessages, streamState,
    agentRunning, sessionEnded, directImageRunning, modelNames, modelList, allModelList, providerNames, modelError, missingCwd: promptMissingCwd ?? modelsMissingCwd, modelScopeWarnings, modelThinkingLevels, modelThinkingLevelMaps, thinkingLevelAfterSwitch, newSessionModel, toolPreset, thinkingLevel,
    retryInfo, contextUsage, systemPrompt, forkingEntryId,
    isCompacting,
    autoCompactionEnabled, compactError, compactResult, currentModel, displayModel, modelSwitching, sessionStats,
    slashCommands, slashCommandsLoading, queuedMessages,
    notices: noticeState.visible, extensionDialog, extensionCustomUi, respondToExtensionUi, sendExtensionCustomInput,
    isAutoModelSelection: isNew && newSessionModel === null,
    agentPhase,
    isNew,
    editEntryId,
    // Refs
    sessionIdRef, scrollContainerRef,
    initialScrollDoneRef, isNearBottomRef,
    // Actions
    handleEditContent, cancelEdit,
    handleSend, handleDirectImageGeneration, abortDirectImageGeneration, handleAbort, handleFork, handleNavigate, handleModelChange,
    retryLoadSession,
    handleCompact, handleSteer, handleFollowUp, handlePromptWithStreamingBehavior, handleAbortCompaction, dismissCompactError,
    handleRecallQueue,
    handleBuiltinSlashCommand,
    addNotice,
    setNoticePaused: setPausedNoticeId,
    handleToolPresetChange, handleThinkingLevelChange, loadTools, loadSlashCommands, loadArgumentCompletions, setActiveLeafId, setData, setMessages, loadContext, isOlderPageRequested,
    scrollToBottom, scrollToLatest, scrollToMessage, syncFollowAfterReflow,
    dispatch, setAgentRunning, setForkingEntryId,
    bashRunning, pendingBash,
    // Subscriptions
    handleAgentEventRef,
  };
}
