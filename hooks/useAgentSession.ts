"use client";

import { stripAnsi } from "@/lib/ansi";
import {
  handshakePhase,
  hasTranscriptMessage,
  recordShownNoticeId,
  type AgentPhase,
} from "@/lib/agent-session-helpers";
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
import { createCustomUiInputQueue } from "@/lib/custom-ui-input";
import { normalizeToolCalls } from "@/lib/normalize";
import { missingCwdFromBody } from "@/lib/missing-cwd";
import type { AutocompleteItem } from "@earendil-works/pi-tui";
import { AgentCommandError, EXTENSION_REPORTED_CODE, isPromptRejectedError, sendAgentCommand as postAgentCommand } from "@/lib/agent-client";
import { clampThinkingLevelTo } from "@/lib/thinking-level";
import { getDraft, getDraftEditTarget, mergeRecalledPromptTexts, rekeyDraft, restoreDraftSubmission, setDraft, setDraftEditTarget, type ChatDraft } from "@/lib/draft-store";
import { getPreferredToolPreset, setPreferredToolPreset } from "@/lib/tool-preset-preference";
import { CONFIGURED_TOOL_PRESET, getPresetFromToolNames, getPresetFromTools, getToolNamesForPreset, type ToolEntry, type ToolPreset } from "@/lib/tool-presets";
import type { ContextUsage, SessionStatsInfo } from "@/lib/pi-types";
import type { BugReportOutcome } from "@/lib/rpc-manager";
import { mergeSessionStats, type SessionFileStats } from "@/lib/session-stats";
import { skillExpansionToCommand } from "@/lib/slash-display";
import { userMessageKey, userMessageReceiptKey } from "@/lib/prompt-recovery";
import {
  AgentEventConnection,
  AgentEventConnectionError,
  buildAgentEventSourceUrl,
} from "@/lib/agent-event-connection";
import { applyToolClockEvent, endedToolClocks, NO_TOOL_CLOCKS, withoutToolClock, type ToolClocks } from "@/lib/tool-clock";
import { applyBashCommandEvent, NO_BASH_COMMANDS, type BashCommandEvent, type BashCommandViews } from "@/lib/bash-status";
import { isSystemMessageEvent } from "@/lib/agent-event-wire";
import {
  CHAT_SCROLL_REATTACH_TOLERANCE,
  CHAT_SCROLL_TAIL_TOLERANCE,
  getLiveFollowAttached,
  isScrollAtTail,
} from "@/lib/chat-lazy-load";
import { mergeLoadedHistory } from "@/lib/chat-history-merge";
import { isAbortedAssistantError, isHiddenCustomMessage } from "@/lib/message-display";
import { toolPresentation } from "@/lib/tool-names";
import { carryMessageKeys, messageRenderKeys } from "@/lib/message-keys";
import {
  INITIAL_STREAMING_STATE,
  applyThinkingTimings,
  streamReducer,
  splitTextFrame,
  type ClientAssistantMessageEvent,
} from "@/lib/streaming-message";
import { PromptRunGate, dispatchBashRun, dispatchPromptRun } from "@/lib/prompt-run-control";
import { recalledQueuedPrompts, type QueuedPrompt } from "@/lib/queued-messages";
import { copyPendingText } from "@/lib/clipboard";
import type { AttachedImage, Base64ImageAttachment } from "@/lib/image-attachments";
import { IMAGE_ABORT_COMMAND, IMAGE_DIRECT_COMMAND, type ImageGenerationRequest, type ImageGenerationResult } from "@/lib/image-generation";
import {
  invalidateModelsClientCache,
  loadModelsWithClientCache,
  peekModelsClientCache,
  type ModelsResponse,
} from "@/lib/models-client-cache";

export interface SessionData {
  sessionId: string;
  info?: SessionInfo | null;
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
  contextUsage?: ContextUsage | null;
}

export async function readSessionHistory(sid: string, force: boolean, anchor?: string): Promise<SessionData | null> {
  const params = new URLSearchParams({ deferThinking: "1", deferMedia: "1" });
  if (force) params.set("force", "1");
  if (anchor) params.set("anchor", anchor);
  const res = await fetch(`/api/sessions/${encodeURIComponent(sid)}?${params}`);
  if (res.status === 404) return null;
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.json();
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
  contextUsage?: ContextUsage | null;
  systemPrompt?: string;
  thinkingLevel?: string;
  isStreaming?: boolean;
  isPromptRunning?: boolean;
  lastRunAborted?: boolean;
  lastRunFailed?: boolean;
  subagentsActive?: boolean;
  isBashRunning?: boolean;
  isCompacting?: boolean;
  queuedMessages?: { steering?: Array<string | { text?: string }>; followUp?: Array<string | { text?: string }> } | null;
};

type RecalledQueue = Partial<Record<keyof QueuedMessages, Array<string | QueuedPrompt>>>;
type PromptSubmission = { message: string; images?: Base64ImageAttachment[]; userMsg: AgentMessage; retry: boolean };

function promptCommand(message: string, images?: Base64ImageAttachment[]) {
  return {
    type: "prompt", message,
    ...(images?.length ? { images: images.map(({ data, mimeType }) => ({ type: "image", data, mimeType })) } : {}),
  };
}

export interface QueuedMessages {
  steering: string[];
  followUp: string[];
}

function queuedMessageText(item: string | { text?: string } | undefined): string {
  return typeof item === "string" ? item : (item?.text ?? "");
}

export function normalizeQueuedMessages(q?: AgentStateResponse["queuedMessages"]): QueuedMessages {
  return {
    steering: (q?.steering ?? []).map(queuedMessageText),
    followUp: (q?.followUp ?? []).map(queuedMessageText),
  };
}

export function keepContextUsage(prev: ContextUsage | null, next: ContextUsage | null): ContextUsage | null {
  return prev && next && prev.tokens === next.tokens && prev.percent === next.percent && prev.contextWindow === next.contextWindow ? prev : next;
}

export function keepQueuedMessages(prev: QueuedMessages, next: QueuedMessages): QueuedMessages {
  return (["steering", "followUp"] as const).every((key) =>
    prev[key].length === next[key].length && prev[key].every((text, i) => text === next[key][i]),
  ) ? prev : next;
}

type AgentStateSnapshot = { running?: boolean; state?: AgentStateResponse };

async function fetchAgentState(sid: string, full = false): Promise<AgentStateSnapshot> {
  const res = await fetch(`/api/agent/${encodeURIComponent(sid)}${full ? "" : "?systemPrompt=0"}`);
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.json() as Promise<AgentStateSnapshot>;
}

export function isAgentStateBusy({ running, state }: AgentStateSnapshot) {
  return Boolean(running && (state?.isStreaming || state?.isPromptRunning || state?.isCompacting));
}

export function isCurrentAgentRead(read: { sid: string; runId: number; mountId: number }, sid: string | null, runId: number, mountId: number) {
  return read.sid === sid && read.runId === runId && read.mountId === mountId;
}

export type { AgentPhase };

export function assistantUsageTokens(message: AgentMessage): number | null {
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
  | { type: "exit"; id: string }
  | { type: "remove"; id: string };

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
  /** The run's last reply is an error; an error a retry replaced does not count. */
  failed: boolean;
  /** Background work or an undelivered wave still keeps this task open. */
  subagentsActive?: boolean;
}

export interface UseAgentSessionOptions {
  session: SessionInfo | null;
  initialHistory?: Promise<SessionData | null>;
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
const RECONNECT_HINT_DELAY_MS = 3_000;
// Retry temporary model-list failures without requiring a page refresh.
const MODELS_RETRY_DELAYS_MS = [2_000, 5_000, 10_000];
const MAX_NOTICES = 5;
const NOTICE_VISIBLE_MS = 5000;
const NOTICE_LINK_VISIBLE_MS = 60_000;
const NOTICE_LONG_VISIBLE_MS = 15_000;
const NOTICE_EXIT_ANIMATION_MS = 120; // --motion-fast
function createNoticeId(): string {
  return globalThis.crypto?.randomUUID?.() ?? `${Date.now()}-${Math.random().toString(36).slice(2)}`;
}

/** From a terminal event, or the polled state that stands in for a missed one. */
function agentEndInfo(end: Record<string, unknown>): AgentEndInfo {
  return { aborted: end.aborted === true, failed: end.failed === true, subagentsActive: end.subagentsActive === true };
}

/** A server that did not see the run leaves only the history to tell how it ended: no final reply means it was cut off. */
function historyEndInfo(messages: AgentMessage[]) {
  const last = messages.findLast((message) => message.role === "user" || message.role === "assistant");
  const reply = last?.role === "assistant" && last.stopReason !== "toolUse" ? last : null;
  return {
    aborted: !reply || reply.stopReason === "aborted" || isAbortedAssistantError(reply),
    failed: reply?.stopReason === "error",
  };
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function markNoticeExiting(notices: NoticeItem[], id: string): NoticeItem[] {
  return notices.map((notice) => notice.id === id ? { ...notice, exiting: true } : notice);
}

export function noticeReducer({ visible, pending }: NoticeState, action: NoticeAction): NoticeState {
  if (action.type === "exit") return { visible: markNoticeExiting(visible, action.id), pending };
  if (action.type === "remove") visible = visible.filter((notice) => notice.id !== action.id);
  else pending = [...pending, action.notice];
  const exiting = visible.some((notice) => notice.exiting);
  const take = action.type === "add" && exiting ? 0 : Math.max(0, MAX_NOTICES - visible.length);
  if (take && pending.length) {
    visible = [...visible, ...pending.slice(0, take)];
    pending = pending.slice(take);
  }
  return { visible: pending.length && !exiting ? markNoticeExiting(visible, visible[0].id) : visible, pending };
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

function modelSnapshot(data?: ModelsResponse) {
  return {
    modelNames: data?.models ?? {}, modelList: data?.modelList ?? [],
    providerNames: data?.providerNames ?? {}, allModelList: data?.allModelList ?? null,
    modelsMissingCwd: typeof data?.missingCwd === "string" && data.missingCwd ? data.missingCwd : null,
    modelError: data?.modelError ?? null, modelScopeWarnings: data?.modelScopeWarnings ?? [],
    modelThinkingLevels: data?.thinkingLevels ?? {}, modelThinkingLevelMaps: data?.thinkingLevelMaps ?? {},
    modelThinkingLevelPins: data?.thinkingLevelPins ?? {}, modelDefaultThinkingLevel: data?.defaultThinkingLevel,
    rememberedThinkingLevels: data?.rememberedThinkingLevels ?? {},
  };
}

function getDefaultDisplayModel(data: ModelsResponse | undefined): SelectedModel | null {
  const selected = data?.defaultModel;
  return selected && data?.modelList?.some(({ provider, id }) => provider === selected.provider && id === selected.modelId)
    ? { provider: selected.provider, modelId: selected.modelId } : null;
}

// The level pi resolves for a fresh session on `model`: `enabledModels` pin, else the
// model's remembered level, else settings `defaultThinkingLevel`, clamped to the model.
function resolveDefaultThinkingLevel(data: ModelsResponse | undefined, model: SelectedModel | null): ThinkingLevelOption | null {
  if (!data || !model) return null;
  const pinned = data.thinkingLevelPins?.[`${model.provider}/${model.modelId}`];
  if (pinned) return pinned as ThinkingLevelOption;
  const level = data.rememberedThinkingLevels?.[`${model.provider}/${model.modelId}`] ?? data.defaultThinkingLevel;
  return level ? clampThinkingLevelTo(data.thinkingLevels?.[`${model.provider}:${model.modelId}`], level) as ThinkingLevelOption : null;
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
  const [bashCommands, setBashCommands] = useState<BashCommandViews>(NO_BASH_COMMANDS);
  const bashCommandsRef = useRef(bashCommands);
  bashCommandsRef.current = bashCommands;
  const [entryIds, setEntryIds] = useState<string[]>([]);
  const [liveUserEntryIds, setLiveUserEntryIds] = useState<ReadonlyMap<AgentMessage, string>>(() => new Map());
  const deliveredUserRef = useRef<{ message: AgentMessage; optimistic?: AgentMessage } | null>(null);
  const [messageKeyAliases, setMessageKeyAliases] = useState<ReadonlyMap<string, string>>(() => new Map());
  const [historyCursor, setHistoryCursor] = useState<string | null>(null);
  const [hasEarlierMessages, setHasEarlierMessages] = useState(false);
  const historyBranchRef = useRef(0);
  const history = { messages, entryIds, oldestEntryId: historyCursor, hasMore: hasEarlierMessages };
  const loadedHistoryRef = useRef(history);
  loadedHistoryRef.current = history;
  const [streamState, dispatch] = useReducer(streamReducer, INITIAL_STREAMING_STATE);
  const streamStateRef = useRef(streamState);
  streamStateRef.current = streamState;
  const [agentRunning, setAgentRunning] = useState(false);
  const [sessionEnded, setSessionEnded] = useState(false);
  const [sessionDeleted, setSessionDeleted] = useState(false);
  const [bashRunning, setBashRunning] = useState(false);
  const [pendingBash, setPendingBash] = useState<{ id?: string; command: string; excludeFromContext: boolean; startedAt: number; liveOutput?: string } | null>(null);
  const [directImageRunning, setDirectImageRunning] = useState(false);
  const directImageRef = useRef<{ id: string; cancelled: boolean } | null>(null);
  const [modelsData, setModelsData] = useState<ReturnType<typeof modelSnapshot>>(() => ({ ...modelSnapshot(initialModels), modelsMissingCwd: null }));
  const { modelNames, modelList, providerNames, allModelList, modelsMissingCwd, modelError, modelScopeWarnings,
    modelThinkingLevels, modelThinkingLevelMaps, modelThinkingLevelPins, modelDefaultThinkingLevel, rememberedThinkingLevels } = modelsData;
  const [promptMissingCwd, setPromptMissingCwd] = useState<string | null>(null);
  const [newSessionModel, setNewSessionModel] = useState<SelectedModel | null>(null);
  const [newSessionDefaultModel, setNewSessionDefaultModel] = useState<SelectedModel | null>(initialDefaultModel);
  const [toolPreset, setToolPreset] = useState<ToolPreset>(CONFIGURED_TOOL_PRESET);
  // null until known (models not loaded yet / session state not read yet).
  const [thinkingLevel, setThinkingLevel] = useState<ThinkingLevelOption | null>(initialThinkingLevel);
  const [retryInfo, setRetryInfo] = useState<{ attempt: number; maxAttempts: number; errorMessage?: string } | null>(null);
  const [contextUsage, setContextUsage] = useState<ContextUsage | null>(null);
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
  const [customUiInput] = useState(createCustomUiInputQueue);
  const clearExtensionUi = useCallback(() => {
    customUiInput.clearExcept();
    setExtensionDialogs([]);
    setExtensionCustomUis([]);
  }, [customUiInput]);
  const [queuedMessages, setQueuedMessages] = useState<QueuedMessages>({ steering: [], followUp: [] });

  const eventConnectionRef = useRef<AgentEventConnection | null>(null);
  const initialHandshakeRef = useRef(false);
  const [reconnecting, setReconnecting] = useState(false);
  const reconnectHintTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const clearReconnectHint = useCallback(() => {
    clearTimeout(reconnectHintTimerRef.current);
    reconnectHintTimerRef.current = undefined;
    setReconnecting(false);
  }, []);
  const eventStreamGraceRef = useRef<{ timer?: ReturnType<typeof setTimeout> } | null>(null);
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
  const handleNavigateRef = useRef<((entryId: string, replacePrompt: boolean) => Promise<boolean>) | undefined>(undefined);
  const navigationPendingRef = useRef<"moving" | "resync" | null>(null);
  const compactingRef = useRef(isCompacting);
  compactingRef.current = isCompacting;
  const navigationBusy = useCallback(() => Boolean(navigationPendingRef.current || endedSessionRef.current
    || agentRunningRef.current || sessionRunningRef.current || bashRunningRef.current || directImageRef.current || compactingRef.current), []);
  const scrollContainerRef = useRef<HTMLDivElement | null>(null);
  const ensuringNewSessionRef = useRef<Promise<string | null> | null>(null);
  const warmCwdRef = useRef(newSessionCwd);
  const newSessionPromotedRef = useRef(false);
  const newSessionModelOverrideRef = useRef<SelectedModel | null>(null);
  const thinkingLevelOverrideRef = useRef<ThinkingLevelOption | null>(null);
  const promptRunIdRef = useRef(0);
  // Every start seen, also those that keep the run id of our pending prompt: older state reads are void.
  const runStartRef = useRef(0);
  const promptRunGateRef = useRef(new PromptRunGate());
  const pendingPromptRef = useRef<(PromptSubmission & { runId: number }) | null>(null);
  const unconfirmedPromptsRef = useRef(new Map<number, PromptSubmission & {
    draftKey: string | undefined;
    baselineIds: Set<string>;
    branch: number;
    received: boolean;
    ambiguous: boolean;
    queuedBefore: number;
    unpersistedMatches: number;
  }>());
  const bashAbortRequestedRef = useRef(false);
  const optimisticUserMessageRef = useRef<AgentMessage | null>(null);
  // Bumped on every local (optimistic/SSE) append. A history snapshot requested
  // before an append must not overwrite it; the run's settle reload refreshes later.
  const localAppendSeqRef = useRef(0);
  const historyAppliedIdRef = useRef(0);
  const historyLeafIdRef = useRef<string | null | undefined>(undefined);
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
  const isMountedSession = useCallback((sid: string) => sessionHookMountedRef.current && sessionIdRef.current === sid, []);
  const startReconnectHint = useCallback((sid: string) => {
    if (document.visibilityState === "hidden" || reconnectHintTimerRef.current !== undefined) return;
    reconnectHintTimerRef.current = setTimeout(() => {
      if (isMountedSession(sid) && document.visibilityState === "visible") setReconnecting(true);
    }, RECONNECT_HINT_DELAY_MS);
  }, [isMountedSession]);
  const shouldKeepEventStream = useCallback((sid: string) => (
    isMountedSession(sid) && endedSessionRef.current !== sid
    && (visiblePaneRef.current || agentRunningRef.current || eventStreamGraceRef.current !== null
      || (sessionPropIdRef.current === sid && sessionRunningRef.current))
  ), [isMountedSession]);
  if (!eventConnectionRef.current) {
    let firstSource = isVisiblePane;
    eventConnectionRef.current = new AgentEventConnection({
      createSource: (sid) => {
        initialHandshakeRef.current = firstSource;
        firstSource = false;
        return new EventSource(buildAgentEventSourceUrl(sid));
      },
      onOpen: clearReconnectHint,
      onRetrying: startReconnectHint,
      onEvent: (event) => handleAgentEventRef.current?.(event as AgentEvent),
      shouldMaintain: shouldKeepEventStream,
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
    scrollToBottom(window.matchMedia("(prefers-reduced-motion: reduce)").matches ? "instant" : "smooth");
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
    images: Base64ImageAttachment[] | undefined,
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
    if (!isMountedSession(sid) || promptRunIdRef.current !== runId) return;
    // Active time merges by max, so an out-of-order reply is harmless and needs no fence.
    if (totalActiveMs !== undefined) {
      setLiveActiveTime((prev) => prev?.sessionId === sid && prev.value >= totalActiveMs ? prev : { sessionId: sid, value: totalActiveMs });
    }
    // Only an applied usage fences older replies; a newer reply without usage must not.
    if (next === undefined || requestId <= contextUsageAppliedIdRef.current) return;
    contextUsageAppliedIdRef.current = requestId;
    setContextUsage((prev) => keepContextUsage(prev, next));
  }, [isMountedSession]);

  const setQueuedMessagesIfChanged = useCallback((next = normalizeQueuedMessages()) => {
    setQueuedMessages((prev) => keepQueuedMessages(prev, next));
  }, []);

  const applyLiveAgentState = useCallback((state: AgentStateResponse, read?: { sid: string; runId: number; requestId: number }) => {
    if (read) applyContextUsage(state.contextUsage, read.sid, read.runId, read.requestId, state.totalActiveMs);
    if (state.systemPrompt !== undefined) setSystemPrompt(state.systemPrompt ?? null);
    if (state.thinkingLevel) setThinkingLevel(state.thinkingLevel as ThinkingLevelOption);
    if (state.isCompacting !== undefined) setIsCompacting(state.isCompacting);
    if (state.queuedMessages !== undefined) setQueuedMessagesIfChanged(normalizeQueuedMessages(state.queuedMessages));
  }, [applyContextUsage, setQueuedMessagesIfChanged]);

  const sendQueueRecall = useCallback(async (sid: string, type: "abort" | "abort_bash" | "clear_queue") => {
    const recalled = await sendAgentCommand<RecalledQueue>(sid, { type });
    // Also update when no SSE connection can receive queue_update.
    if (type !== "abort_bash") setQueuedMessagesIfChanged();
    restoreRecalledQueue(recalled);
  }, [restoreRecalledQueue, sendAgentCommand, setQueuedMessagesIfChanged]);

  const captureAgentRead = useCallback((sid: string) => {
    const read = { sid, runId: promptRunIdRef.current, mountId: sessionHookMountIdRef.current, requestId: ++contextUsageRequestIdRef.current };
    const runStart = runStartRef.current;
    return { ...read, isCurrent: () => sessionHookMountedRef.current && runStartRef.current === runStart
      && isCurrentAgentRead(read, sessionIdRef.current, promptRunIdRef.current, sessionHookMountIdRef.current) };
  }, []);

  const canApplyModelSelection = useCallback((version: number, requestId: number) => (
    modelSelectionVersionRef.current === version && !modelSwitchPendingRef.current
    && requestId > modelSelectionAppliedIdRef.current
  ), []);

  const replaceHistory = useCallback((history: Pick<SessionData["context"], "messages" | "entryIds" | "oldestEntryId" | "hasMore">, carryLiveKeys = true) => {
    const previous = loadedHistoryRef.current;
    setMessageKeyAliases((aliases) => carryMessageKeys({ ...previous, aliases }, history, carryLiveKeys));
    loadedHistoryRef.current = history;
    deliveredUserRef.current = null;
    setLiveUserEntryIds(new Map());
    setMessages(history.messages);
    setEntryIds(history.entryIds);
    setHistoryCursor(history.oldestEntryId);
    setHasEarlierMessages(history.hasMore);
  }, []);

  const loadSession = useCallback(async (sid: string, options: {
    showLoading?: boolean;
    includeState?: boolean;
    idleOnly?: boolean;
    initialHistory?: Promise<SessionData | null>;
  } = {}) => {
    const { showLoading, includeState = false, idleOnly, initialHistory } = options;
    if (navigationPendingRef.current === "moving") return null;
    const branch = historyBranchRef.current;
    const modelSelectionVersion = modelSelectionVersionRef.current;
    const runId = promptRunIdRef.current;
    const usageRequestId = ++contextUsageRequestIdRef.current;
    let messagesLoaded = false;
    const appendSeq = localAppendSeqRef.current;
    try {
      if (showLoading) setLoading(true);
      // Only a mount or page refresh probes the file for writes by another pi process.
      // A reader who scrolled up keeps the history above them: the page must overlap it.
      const anchor = idleOnly || endedSessionRef.current === sid || !isNearBottomRef.current ? loadedHistoryRef.current.entryIds.at(-1) : undefined;
      const historyPromise = initialHistory ?? readSessionHistory(sid, includeState, anchor);
      const read = includeState ? captureAgentRead(sid) : null;
      const statePromise = read ? fetch(`/api/sessions/${encodeURIComponent(sid)}/state`) : null;
      statePromise?.catch(() => {}); // Prevent unhandled rejection if history exits early.
      const d = await historyPromise;
      if (!isMountedSession(sid) || historyBranchRef.current !== branch) return null;
      if (!d) {
        if (navigationPendingRef.current === "resync") throw new Error("HTTP 404");
        if (showLoading && endedSessionRef.current !== sid && usageRequestId > historyAppliedIdRef.current
          && canApplyModelSelection(modelSelectionVersion, usageRequestId)) {
          modelSelectionAppliedIdRef.current = usageRequestId;
          setData(null);
          setActiveLeafId(null);
          replaceHistory({ messages: [], entryIds: [], oldestEntryId: null, hasMore: false });
          applyContextUsage(null, sid, runId, usageRequestId);
          setError(null);
        }
        return null;
      }

      if (idleOnly && (agentRunningRef.current || promptRunIdRef.current !== runId)) return null;
      if (localAppendSeqRef.current !== appendSeq) {
        messagesLoaded = true;
        if (showLoading) setLoading(false);
        return null;
      }
      // Reads overlap (reconnect, agent_end, settle): one started before the history
      // already shown is older and must not replace it; its state part still applies.
      if (usageRequestId > historyAppliedIdRef.current) {
        historyAppliedIdRef.current = usageRequestId;
        historyLeafIdRef.current = d.leafId;
        const incoming = { ...d.context, entryIds: d.context.entryIds ?? [] };
        const merged = showLoading ? incoming : mergeLoadedHistory(loadedHistoryRef.current, incoming);
        const syncModelSelection = canApplyModelSelection(modelSelectionVersion, usageRequestId);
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
        replaceHistory(merged);
        if (navigationPendingRef.current === "resync") navigationPendingRef.current = null;
        sessionToolsPinnedRef.current = d.toolNames !== undefined;
        setToolPresetState(d.toolNames !== undefined ? getPresetFromToolNames(d.toolNames) : CONFIGURED_TOOL_PRESET);
        if (syncModelSelection) {
          setCurrentModelOverride(null);
          if (d.context.thinkingLevel) setThinkingLevel(d.context.thinkingLevel as ThinkingLevelOption);
        }
        setError(null);
        applyContextUsage(d.contextUsage, sid, runId, usageRequestId);
        // A reconnect can supply the first history while the mount is still waiting.
        setLoading(false);
      }

      messagesLoaded = true;
      if (!statePromise || !read) return null;

      try {
        const stateRes = await statePromise;
        if (!stateRes.ok) throw new Error(`HTTP ${stateRes.status}`);
        const agentState = await stateRes.json() as AgentStateSnapshot;
        if (!read.isCurrent() || endedSessionRef.current === sid) return null;
        if (agentState.state) {
          const { thinkingLevel, isCompacting, ...liveState } = agentState.state;
          const sameSelection = modelSelectionVersionRef.current === modelSelectionVersion
            && !modelSwitchPendingRef.current && usageRequestId === modelSelectionAppliedIdRef.current;
          applyLiveAgentState({ ...liveState, isCompacting: showLoading ? isCompacting : undefined, thinkingLevel: sameSelection ? thinkingLevel : undefined }, read);
        } else if (!agentState.running) setQueuedMessagesIfChanged();
        return agentState;
      } catch (e) {
        console.error("Failed to load agent state:", e);
        return null;
      }
    } catch (e) {
      if (isMountedSession(sid) && endedSessionRef.current !== sid
        && historyBranchRef.current === branch && usageRequestId > historyAppliedIdRef.current) {
        setError(String(e));
      }
      return null;
    } finally {
      if (showLoading && !messagesLoaded) setLoading(false);
    }
  }, [applyContextUsage, applyLiveAgentState, canApplyModelSelection, captureAgentRead, isMountedSession, replaceHistory, setQueuedMessagesIfChanged, setToolPresetState]);

  const idleMessageReadRef = useRef({ sid: "", dirty: false, reading: false });
  const refreshIdleMessages = useCallback(async (sid: string) => {
    const read = idleMessageReadRef.current;
    read.sid = sid;
    read.dirty = true;
    if (read.reading) return;
    read.reading = true;
    try {
      await Promise.resolve(); // A synchronous notification burst shares a read.
      while (read.dirty) {
        if (bashRunningRef.current || navigationPendingRef.current === "moving") return;
        read.dirty = false;
        const current = read.sid;
        if (!isMountedSession(current) || endedSessionRef.current === current || agentRunningRef.current) continue;
        await loadSession(current, { idleOnly: true });
      }
    } finally { read.reading = false; }
  }, [isMountedSession, loadSession]);

  const resyncHistory = useCallback(async (sid: string) => {
    // The server already moved. Only a fresh history can unlock sends, even if this reload fails.
    navigationPendingRef.current = "resync";
    setData(null);
    setActiveLeafId(null);
    replaceHistory({ messages: [], entryIds: [], oldestEntryId: null, hasMore: false }, false);
    await loadSession(sid, { showLoading: true });
  }, [loadSession, replaceHistory]);

  const fetchContextPage = useCallback(async (sid: string, leafId: string | null, before?: string | null, options?: {
    tail?: number; signal?: AbortSignal; navigation?: { replacePrompt: boolean; runStart: number };
  }) => {
    if (before && navigationPendingRef.current) return;
    const branch = historyBranchRef.current;
    const modelSelectionVersion = modelSelectionVersionRef.current;
    const requestId = ++contextUsageRequestIdRef.current;
    try {
      const params = new URLSearchParams({ deferThinking: "1", deferMedia: "1" });
      if (leafId) params.set(options?.navigation?.replacePrompt ? "before" : "leafId", leafId);
      // Page upward: ask the server for the `tail` ancestors preceding `before`,
      // then prepend them. Omitting `before` fetches the most-recent `tail`.
      if (before) params.set("before", before);
      if (options?.tail) params.set("tail", String(options.tail));
      const url = `/api/sessions/${encodeURIComponent(sid)}/context?${params}`;
      const res = await fetch(url, { signal: options?.signal });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const d = await res.json() as { context: SessionData["context"] };
      if (!isMountedSession(sid) || historyBranchRef.current !== branch || options?.signal?.aborted) return;
      // Another tab can start and finish a run while Retry is waiting for its ancestors.
      if (options?.navigation?.replacePrompt && options.navigation.runStart !== runStartRef.current) {
        await resyncHistory(sid);
        return;
      }
      const syncModelSelection = !before && canApplyModelSelection(modelSelectionVersion, requestId);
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
        setHistoryCursor(d.context.oldestEntryId);
        setHasEarlierMessages(d.context.hasMore);
        const history = loadedHistoryRef.current;
        loadedHistoryRef.current = {
          ...d.context, messages: [...d.context.messages, ...history.messages], entryIds: [...d.context.entryIds, ...history.entryIds],
        };
      } else {
        // A branch replacement must not adopt live keys, even for identical prompts.
        replaceHistory({ ...d.context, entryIds: d.context.entryIds ?? [] }, false);
      }
      return d.context;
    } catch (e) {
      if (options?.navigation) throw e;
      if (!options?.signal?.aborted) console.error("Failed to load context:", e);
    }
  }, [canApplyModelSelection, isMountedSession, replaceHistory, resyncHistory]);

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
      if (!tools || !isMountedSession(sid)) return null;
      setToolPresetState(sessionToolsPinnedRef.current ? getPresetFromTools(tools) : CONFIGURED_TOOL_PRESET);
      onSystemToolsChange?.(tools);
      return tools;
    } catch (e) {
      console.error("Failed to load tools:", e);
      return null;
    }
  }, [isMountedSession, onSystemToolsChange, setToolPresetState, sendAgentCommand]);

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
          ...selectedModel,
          ...(selectedThinkingLevel ? { thinkingLevel: selectedThinkingLevel } : {}),
        }),
      });
      if (!res.ok) {
        // The server's reason (e.g. a deleted project folder) beats a bare status.
        const body = await res.json().catch(() => null) as { error?: unknown } | null;
        throw Object.assign(new Error(typeof body?.error === "string" ? body.error : `HTTP ${res.status}`), missingCwdFromBody(body));
      }
      // Explicit selections were just persisted as the new defaults.
      if (selectedModel || selectedThinkingLevel) invalidateModelsClientCache();
      const result = await res.json() as { sessionId: string; model?: SelectedModel | null; thinkingLevel?: ThinkingLevelOption; contextUsage?: ContextUsage | null };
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
      if (result.thinkingLevel && thinkingLevelOverrideRef.current === selectedThinkingLevel) {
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

  const loadPromptAndTools = useCallback(async (sid: string) => {
    const [state] = await Promise.all([sendAgentCommand<AgentStateResponse>(sid, { type: "get_state" }), loadTools(sid)]);
    if (isMountedSession(sid)) applyLiveAgentState({ systemPrompt: state.systemPrompt ?? "" });
  }, [applyLiveAgentState, isMountedSession, loadTools, sendAgentCommand]);

  // Opening the System or Tools panel may initialize an otherwise dormant
  // session. This is deliberately a non-prompt command: it creates no message
  // or model run, but lets users inspect the exact prompt before sending one.
  const loadSystemInfo = useCallback(async () => {
    if (endedSessionRef.current) return;
    const sid = sessionIdRef.current ?? await ensureNewSession();
    if (sid) await loadPromptAndTools(sid);
  }, [ensureNewSession, loadPromptAndTools]);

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
    clearTimeout(eventStreamGraceRef.current?.timer);
    eventStreamGraceRef.current = null;
  }, []);

  const closeEvents = useCallback(() => {
    clearReconnectHint();
    eventConnectionRef.current?.close();
  }, [clearReconnectHint]);

  // The slash menu / System panel pre-warm a runtime, which is bound to the cwd it
  // started in (resources, project overrides, context files). When the draft moves
  // to another cwd, drop it so commands, tools and the first prompt use the new cwd.
  // The orphaned runtime is reclaimed by the server idle timeout.
  useEffect(() => {
    if (!isNew || warmCwdRef.current === newSessionCwd) return;
    warmCwdRef.current = newSessionCwd;
    setPromptMissingCwd(null);
    setModelsData((current) => current.modelsMissingCwd === null ? current : { ...current, modelsMissingCwd: null });
    if (!sessionIdRef.current && !ensuringNewSessionRef.current) return;
    cancelEventStreamGrace();
    closeEvents();
    sessionIdRef.current = null;
    ensuringNewSessionRef.current = null;
    clearExtensionUi();
    setSlashCommands([]);
    setSlashCommandsLoading(false);
    setSystemPrompt(null);
    setContextUsage(null);
    onSystemToolsChange?.(null);
  }, [isNew, newSessionCwd, cancelEventStreamGrace, clearExtensionUi, closeEvents, onSystemToolsChange]);

  const ensureEventsConnected = useCallback((sid: string) => eventConnectionRef.current!.ensureConnected(sid), []);
  const maintainEventsConnected = useCallback((sid: string) => eventConnectionRef.current!.maintain(sid), []);

  const refreshEventStream = useCallback((sid: string) => {
    void eventConnectionRef.current?.reconnect(sid).catch(handleEventStreamError);
  }, [handleEventStreamError]);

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
    const stillHere = () => isMountedSession(sid) && sessionHookMountIdRef.current === mountId && endedSessionRef.current !== sid;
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
      const syncModel = canApplyModelSelection(selectionVersion, requestId)
        && newSessionModelOverrideRef.current === selectedModel && thinkingLevelOverrideRef.current === selectedThinking;
      applyLiveAgentState({ contextUsage: state.contextUsage, totalActiveMs: state.totalActiveMs,
        systemPrompt: state.systemPrompt ?? "", thinkingLevel: syncModel ? state.thinkingLevel : undefined }, { sid, runId, requestId });
      if (syncModel) {
        modelSelectionAppliedIdRef.current = requestId;
        if (state.model) {
          const model = { provider: state.model.provider, modelId: state.model.id };
          setCurrentModelOverride(model);
          setPendingModel(model);
          setNewSessionDefaultModel(model);
          if (selectedModel) setNewSessionModel(model);
        }
      }
      invalidateModelsClientCache();
    } catch (error) {
      console.error("Failed to refresh startup state:", error);
    } finally {
      if (startupRefreshRef.current === refresh) startupRefreshRef.current = null;
    }
  }, [applyLiveAgentState, canApplyModelSelection, isMountedSession, loadTools, sendAgentCommand]);

  const sendExtensionUiCommand = useCallback(async (sid: string, command: Record<string, unknown>, signal?: AbortSignal) => {
    if (!isMountedSession(sid)) return;
    const result = await sendAgentCommand<{ startupPending?: boolean }>(sid, command, signal);
    if (result?.startupPending && isMountedSession(sid)) void refreshStartupState(sid);
  }, [isMountedSession, refreshStartupState, sendAgentCommand]);

  const respondToExtensionUi = useCallback((
    request: ExtensionUiDialogRequest,
    response: { value: string } | { confirmed: boolean } | { cancelled: true },
  ) => {
    setExtensionDialogs((queue) => queue.filter((dialog) => dialog.id !== request.id));
    const sid = sessionIdRef.current;
    if (!sid) return;
    return sendExtensionUiCommand(sid, { type: "extension_ui_response", id: request.id, ...response })
      .catch((error) => console.error("Failed to send extension UI response:", error));
  }, [sendExtensionUiCommand]);

  const sendExtensionCustomInput = useCallback((request: ExtensionUiCustomRequest, data: string) => {
    const sid = sessionIdRef.current;
    if (!sid) return;
    return customUiInput.enqueue({ type: "extension_ui_input", id: request.id, data },
      (command, signal) => sendExtensionUiCommand(sid, command, signal));
  }, [customUiInput, sendExtensionUiCommand]);

  const shownNoticeIdsRef = useRef(new Set<string>());
  const addNotice = useCallback((notice: { id?: string; message: string; type?: NoticeType }) => {
    const message = notice.message.trim();
    if (!message) return;
    if (notice.id && !recordShownNoticeId(shownNoticeIdsRef.current, notice.id)) return;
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
        if (request.closed) customUiInput.close(request.id);
        setExtensionCustomUis((queue) => {
          if (request.closed) return queue.filter((panel) => panel.id !== request.id);
          return queue.some((panel) => panel.id === request.id)
            ? queue.map((panel) => panel.id === request.id ? request : panel)
            : [...queue, request];
        });
        break;
    }
  }, [addNotice, customUiInput, onAttentionNeeded, opts.chatInputRef, t]);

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

  const showAgentStage = useCallback((phase: AgentPhase) => {
    agentRunningRef.current = true;
    setAgentRunning(true);
    setAgentPhase(phase);
  }, []);

  const resumeAgentStage = useCallback((state?: AgentStateResponse) => {
    if (!state?.isStreaming && !state?.isPromptRunning) return false;
    sdkAgentActiveRef.current = Boolean(state.isStreaming);
    rpcPromptPendingRef.current = Boolean(state.isPromptRunning);
    showAgentStage({ kind: state.isStreaming ? "waiting_model" : "running_command" });
    return true;
  }, [showAgentStage]);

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
    setBashCommands(NO_BASH_COMMANDS);
    dispatch({ type: "end" });
    return wasRunning;
  }, [flushStreamDeltas]);

  const notifyPromptStage = useCallback((runId: number, end: AgentEndInfo) => {
    if (notifiedPromptRunIdRef.current === runId) return false;
    notifiedPromptRunIdRef.current = runId;
    onAgentEnd?.(end);
    return true;
  }, [onAgentEnd]);

  const scheduleEventStreamClose = useCallback((sid: string) => {
    if (!sessionHookMountedRef.current) return;
    cancelEventStreamGrace();
    if (visiblePaneRef.current && sessionIdRef.current === sid) return;

    const grace: NonNullable<typeof eventStreamGraceRef.current> = {};
    eventStreamGraceRef.current = grace;
    const isCurrent = () => eventStreamGraceRef.current === grace && sessionIdRef.current === sid;
    const schedule = (ms: number) => { grace.timer = setTimeout(() => void checkServerIdle(), ms); };
    async function checkServerIdle() {
      if (!isCurrent()) return;
      try {
        const { running, state } = await fetchAgentState(sid);
        if (!isCurrent()) return;
        if (running && resumeAgentStage(state)) {
          eventStreamGraceRef.current = null;
        } else if (running && state?.isCompacting) {
          setIsCompacting(true);
          schedule(PROMPT_SETTLE_POLL_MS);
        } else if (running && state?.subagentsActive) {
          // Background children will wake the parent for its final reply.
          schedule(EVENT_STREAM_IDLE_GRACE_MS);
        } else {
          eventStreamGraceRef.current = null;
          closeEvents();
        }
      } catch {
        // Keep the stream alive while state cannot be verified.
        if (isCurrent()) schedule(PROMPT_SETTLE_POLL_MS);
      }
    }
    schedule(EVENT_STREAM_IDLE_GRACE_MS);
  }, [cancelEventStreamGrace, closeEvents, resumeAgentStage]);

  const recoverUnconfirmedPrompt = useCallback(async (sid: string, runId: number, isCurrent: () => boolean) => {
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
    if (!isCurrent() || unconfirmedPromptsRef.current.get(runId) !== submission) return;
    unconfirmedPromptsRef.current.delete(runId);
    if (received || submission.received) return;
    // It never ran: claim the run's one notification before a parallel settlement calls it finished.
    sdkAgentActiveRef.current = false;
    notifyPromptStage(runId, agentEndInfo({ aborted: true }));
    if (!submission.retry) restoreSubmission(submission.message, submission.images, submission.draftKey);
    addNotice({ type: "warning", message: t(submission.retry ? "chat.retryUnconfirmed" : "chat.promptUnconfirmed") });
    if (historyRead) setMessages((prev) => prev.filter((msg) => msg !== submission.userMsg));
  }, [addNotice, notifyPromptStage, restoreSubmission, t]);

  const finishPromptWithoutStream = useCallback(async (sid: string, runId: number, isCurrent: () => boolean, state?: AgentStateResponse) => {
    // Bail out before loadSession too: a stale finish for a previous run
    // must not overwrite the messages of the run currently streaming.
    if (!isCurrent()) return;
    try {
      await recoverUnconfirmedPrompt(sid, runId, isCurrent);
      if (!isCurrent()) return;
      await loadSession(sid);
    } finally {
      if (!isCurrent()) return;
      const promptWasPending = rpcPromptPendingRef.current;
      const agentWasActive = sdkAgentActiveRef.current;
      rpcPromptPendingRef.current = false;
      sdkAgentActiveRef.current = false;
      optimisticUserMessageRef.current = null;
      const wasRunning = settleUiStage();
      const end = agentEndInfo({
        ...(state?.lastRunAborted === undefined ? historyEndInfo(loadedHistoryRef.current.messages)
          : { aborted: state.lastRunAborted, failed: state.lastRunFailed }),
        subagentsActive: state?.subagentsActive,
      });
      if (promptWasPending) notifyPromptStage(runId, end);
      else if (agentWasActive && wasRunning) onAgentEnd?.(end);
      scheduleEventStreamClose(sid);
    }
  }, [loadSession, notifyPromptStage, onAgentEnd, recoverUnconfirmedPrompt, scheduleEventStreamClose, settleUiStage]);

  const waitForPromptSettlement = useCallback(async (sid: string, runId = promptRunIdRef.current) => {
    // A detached composer may still need to restore a submission after idle is confirmed.
    const mountId = sessionHookMountIdRef.current;
    const isCurrent = () => isCurrentAgentRead({ sid, runId, mountId }, sessionIdRef.current, promptRunIdRef.current, sessionHookMountIdRef.current);
    await delay(PROMPT_SETTLE_INITIAL_DELAY_MS);
    const deadline = Date.now() + PROMPT_SETTLE_MAX_MS;
    while (isCurrent() && Date.now() < deadline) {
      const runStart = runStartRef.current;
      const isFresh = () => isCurrent() && runStartRef.current === runStart;
      try {
        const snapshot = await fetchAgentState(sid);
        if (!isAgentStateBusy(snapshot)) {
          await finishPromptWithoutStream(sid, runId, isFresh, snapshot.state);
          if (isFresh()) return;
        }
      } catch {
        // SSE remains the primary completion path.
      }
      await delay(PROMPT_SETTLE_POLL_MS);
    }
  }, [finishPromptWithoutStream]);

  const clearBash = useCallback(() => {
    bashRunningRef.current = false;
    setBashRunning(false);
    setPendingBash(null);
  }, []);

  const flushIdleMessages = useCallback(() => {
    const read = idleMessageReadRef.current;
    if (read.dirty) void refreshIdleMessages(read.sid);
  }, [refreshIdleMessages]);

  const waitForBashSettlement = useCallback(async (sid: string) => {
    const recoveryId = ++bashRecoveryIdRef.current;
    const isCurrent = () => bashRecoveryIdRef.current === recoveryId && sessionIdRef.current === sid;
    while (bashRunningRef.current && isCurrent()) {
      await delay(BASH_STATE_RECONCILE_MS);
      if (!isCurrent()) return;
      try {
        const data = await fetchAgentState(sid);
        if (!isCurrent()) return;
        if (data.state?.isBashRunning) continue;
        await loadSession(sid);
        if (!isCurrent()) return;
        bashRunRef.current.settled = true;
        clearBash();
        flushIdleMessages();
        return;
      } catch {
        // Keep polling while the page is mounted; network recovery is transparent.
      }
    }
  }, [clearBash, flushIdleMessages, loadSession]);

  const resumeBash = useCallback((sid: string) => {
    if (endedSessionRef.current || sessionIdRef.current !== sid || bashRunningRef.current) return;
    bashRunningRef.current = true;
    setBashRunning(true);
    void waitForBashSettlement(sid);
  }, [waitForBashSettlement]);

  // SSE is primary; status polling also settles runs whose terminal events were lost.
  const reconcileAgentState = useCallback(async (sid: string) => {
    if (!agentRunningRef.current || sessionIdRef.current !== sid) return;
    // The server may not have a prompt whose POST is unsent or unanswered; one whose delivery
    // stayed unconfirmed is settled by this read.
    if (pendingPromptRef.current || unconfirmedPromptsRef.current.get(promptRunIdRef.current)?.ambiguous === false) return;
    const read = captureAgentRead(sid);
    try {
      const snapshot = await fetchAgentState(sid);
      if (!read.isCurrent()) return;
      const { state } = snapshot;
      // A missed compaction_end or a destroyed wrapper must clear the old UI.
      applyLiveAgentState({ isCompacting: state?.isCompacting ?? false, queuedMessages: state?.queuedMessages ?? null,
        contextUsage: state?.contextUsage, totalActiveMs: state?.totalActiveMs }, read);
      if (isAgentStateBusy(snapshot)) {
        sdkAgentActiveRef.current = Boolean(state?.isStreaming);
        rpcPromptPendingRef.current = Boolean(state?.isPromptRunning);
      } else if (agentRunningRef.current) {
        await finishPromptWithoutStream(sid, read.runId, read.isCurrent, state);
        // Read the full prompt only when recovering a missed completion.
        if (!state || !read.isCurrent()) return;
        const full = await fetchAgentState(sid, true);
        if (read.isCurrent()) applyLiveAgentState({ systemPrompt: full.state?.systemPrompt });
      }
    } catch {
      // Network still down — the next poll / visibility / online tick retries.
    }
  }, [applyLiveAgentState, captureAgentRead, finishPromptWithoutStream]);

  useEffect(() => {
    const reconcile = () => {
      const sid = sessionIdRef.current;
      if (sid) void reconcileAgentState(sid);
    };
    const reconnect = () => {
      const sid = sessionIdRef.current;
      if (!sid || document.visibilityState === "hidden" || !shouldKeepEventStream(sid)) return;
      if (visiblePaneRef.current) refreshEventStream(sid);
      else maintainEventsConnected(sid);
      return visiblePaneRef.current ? sid : null;
    };
    const online = () => { reconcile(); reconnect(); };
    const onVisible = () => {
      if (document.visibilityState !== "visible") return clearReconnectHint();
      reconcile();
      const sid = reconnect();
      if (sid) startReconnectHint(sid);
    };
    const interval = agentRunning ? setInterval(reconcile, AGENT_STATE_RECONCILE_MS) : undefined;
    document.addEventListener("visibilitychange", onVisible);
    window.addEventListener("online", online);
    window.addEventListener("pageshow", reconnect);
    return () => {
      clearInterval(interval);
      document.removeEventListener("visibilitychange", onVisible);
      window.removeEventListener("online", online);
      window.removeEventListener("pageshow", reconnect);
    };
  }, [agentRunning, clearReconnectHint, maintainEventsConnected, reconcileAgentState, refreshEventStream, shouldKeepEventStream, startReconnectHint]);

  useEffect(() => {
    agentRunningRef.current = agentRunning;
  }, [agentRunning]);

  const handleAgentEvent = useCallback((event: AgentEvent) => {
    if (endedSessionRef.current) return;
    if (event.type === "session_ended" && event.sessionId === sessionIdRef.current) {
      endedSessionRef.current = sessionIdRef.current;
      setSessionEnded(true);
      setSessionDeleted(event.deleted === true);
      setLoading(false);
      setError(null);
      localAppendSeqRef.current += 1;
      promptRunIdRef.current += 1;
      rpcPromptPendingRef.current = false;
      sdkAgentActiveRef.current = false;
      cancelEventStreamGrace();
      closeEvents();
      settleUiStage();
      clearBash();
      setIsCompacting(false);
      setQueuedMessagesIfChanged();
      clearExtensionUi();
      // Disposal precedes this event: recover final custom messages from the read-only route.
      historyBranchRef.current += 1;
      navigationPendingRef.current = null;
      idleMessageReadRef.current.dirty = false;
      void loadSession(event.sessionId as string);
      return;
    }
    if (event.type !== "message_update") flushStreamDeltas();
    const unconfirmed = unconfirmedPromptsRef.current.get(promptRunIdRef.current);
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
        clearReconnectHint();
        if (Array.isArray(event.pendingExtensionUiIds)) {
          const pending = new Set(event.pendingExtensionUiIds);
          customUiInput.clearExcept(pending);
          // Retain live objects: reconnect replay must not reset typed dialog input.
          setExtensionDialogs((queue) => queue.filter((request) => pending.has(request.id)));
          setExtensionCustomUis((queue) => queue.filter((request) => pending.has(request.id)));
        }
        // Another tab can finish a run before either SSE or the session list catches up.
        const caughtUp = initialHandshakeRef.current && event.leafId !== undefined && event.leafId === historyLeafIdRef.current
          && !event.isStreaming && !agentRunningRef.current && !sessionRunningRef.current;
        initialHandshakeRef.current = false;
        const sid = sessionIdRef.current;
        if (event.isStreaming === true && !sdkAgentActiveRef.current && !rpcPromptPendingRef.current) {
          promptRunIdRef.current += 1;
        }
        if (sid && !caughtUp) void loadSession(sid);
        // The handshake carries the complete live state. A partial held from before
        // the disconnect may have ended while events were lost, so drop it: the
        // server re-sends the in-flight message as `message_start` right after this.
        dispatch({ type: event.isStreaming === true ? "reconnect" : "end" });
        setToolClocks(endedToolClocks);
        setBashCommands(NO_BASH_COMMANDS); // Running ones are replayed next.
        if (event.isStreaming === true) {
          runStartRef.current += 1;
          cancelEventStreamGrace();
          sdkAgentActiveRef.current = true;
          showAgentStage(handshakePhase(event.runningTools));
        } else if (sid) {
          // The run may have ended while the stream was down, its end sent to nobody:
          // confirm now instead of at the next poll.
          void reconcileAgentState(sid);
        }
        break;
      }
      case "agent_start":
        // Runs started by another tab/extensions also fence reads from the previous run.
        if (!rpcPromptPendingRef.current) promptRunIdRef.current += 1;
        runStartRef.current += 1;
        cancelEventStreamGrace();
        sdkAgentActiveRef.current = true;
        showAgentStage({ kind: "waiting_model" });
        // A retry's wait is over once its run starts: pi's successful auto_retry_end
        // only comes with the retry's first complete reply, which can stream for minutes.
        setRetryInfo(null);
        dispatch({ type: "start" });
        break;
      case "agent_end": {
        // One logical prompt can emit multiple agent_end events before retrying,
        // compacting, or continuing messages queued by extension handlers.
        // Keep the stream open until prompt_done/agent_settled and the idle grace.
        if (!agentRunningRef.current) break;
        // The run goes on while a command the model left running does.
        const waitingFor = [...bashCommandsRef.current].filter(([, command]) => command.running).map(([id, { toolName }]) => ({ id, name: toolName ?? "bash" }));
        setAgentPhase(waitingFor.length ? { kind: "running_tools", tools: waitingFor } : null);
        setRetryInfo(null);
        dispatch({ type: "end" });
        if (sessionIdRef.current) {
          const sid = sessionIdRef.current;
          void loadSession(sid);
          const read = captureAgentRead(sid);
          void fetchAgentState(sid, true).then(({ state }) => {
            if (!read.isCurrent()) return;
            const { contextUsage, totalActiveMs, systemPrompt, queuedMessages = null } = state ?? {};
            applyLiveAgentState({ contextUsage, totalActiveMs, systemPrompt, queuedMessages }, read);
          }).catch(() => {});
        }
        break;
      }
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
        if (wasRunning) onAgentEnd?.(agentEndInfo(event));
        break;
      }
      case "prompt_done":
        {
          const runId = promptRunIdRef.current;
          const promptWasPending = rpcPromptPendingRef.current;
          rpcPromptPendingRef.current = false;
          // Keep the optimistic message: an extension command's
          // pi.sendUserMessage() run starts after prompt_done, and its user
          // message_end must replace the command bubble (/x -> /skill:x).
          const firstNotification = notifyPromptStage(runId, agentEndInfo(event));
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
          const optimistic = optimisticUserMessageRef.current;
          const optimisticKey = optimistic && userMessageKey(optimistic);
          optimisticUserMessageRef.current = null;
          deliveredUserRef.current = { message: delivered, optimistic: optimisticKey === deliveredKey ? optimistic ?? undefined : undefined };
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
      case "bash_command": {
        const now = performance.now();
        setBashCommands((prev) => applyBashCommandEvent(prev, event as unknown as BashCommandEvent, now));
        break;
      }
      case "tool_execution_end": {
        const id = event.toolCallId as string;
        onToolEnd?.(event.toolName as string);
        if (event.parentToolCallId) break;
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
      case "queue_update": {
        const queue = normalizeQueuedMessages(event as AgentStateResponse["queuedMessages"]);
        if (unconfirmed && [...queue.steering, ...queue.followUp].filter((text) => text === unconfirmed.message).length > unconfirmed.queuedBefore) {
          unconfirmed.received = true;
        }
        setQueuedMessagesIfChanged(queue);
        break;
      }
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
          excludeFromContext: excludeFromContext === true, liveOutput: output,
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
        if (typeof event.id === "string") customUiInput.close(event.id);
        setExtensionDialogs((queue) => queue.filter((dialog) => dialog.id !== event.id));
        setExtensionCustomUis((queue) => queue.filter((panel) => panel.id !== event.id));
        break;
    }
  }, [addNotice, opts.chatInputRef, applyLiveAgentState, captureAgentRead, cancelEventStreamGrace, clearBash, clearExtensionUi, clearReconnectHint, closeEvents, customUiInput, flushStreamDeltas, handleExtensionUiRequest, loadSession, notifyPromptStage, onAgentEnd, onToolEnd, queueStreamDelta, reconcileAgentState, scheduleEventStreamClose, settleUiStage, setQueuedMessagesIfChanged, showAgentStage, waitForPromptSettlement, refreshIdleMessages, resumeBash, waitForBashSettlement, t]);
  handleAgentEventRef.current = handleAgentEvent;

  const rollbackOptimisticPrompt = useCallback((runId: number, submission: PromptSubmission, reconcileSid?: string | null) => {
    if (pendingPromptRef.current?.runId === runId) pendingPromptRef.current = null;
    setMessages((prev) => prev.includes(submission.userMsg) ? prev.filter((msg) => msg !== submission.userMsg) : prev);
    if (!submission.retry) restoreSubmission(submission.message, submission.images, composerDraftKey);
    if (promptRunIdRef.current !== runId) return;
    rpcPromptPendingRef.current = false;
    optimisticUserMessageRef.current = null;
    // Rejection says nothing about another tab's run; keep SSE until the server confirms idle.
    if (reconcileSid) {
      void reconcileAgentState(reconcileSid);
    } else {
      settleUiStage();
    }
  }, [composerDraftKey, reconcileAgentState, restoreSubmission, settleUiStage]);

  const handleSend = useCallback(async (message: string, images?: Base64ImageAttachment[], retryEntryId?: string) => {
    const retry = Boolean(retryEntryId);
    const trimmedMessage = message.trim();
    if (!trimmedMessage && !images?.length) return;
    if (navigationPendingRef.current) {
      // ChatInput clears a submitted draft first; Continue leaves the existing draft alone.
      if (!retry && !(composerDraftKey && getDraft(composerDraftKey))) restoreSubmission(message, images, composerDraftKey);
      return;
    }
    if (endedSessionRef.current || agentRunningRef.current || bashRunningRef.current) {
      if (retry) return;
      if (!endedSessionRef.current && !images?.length && trimmedMessage.startsWith("!")) {
        addNotice({ type: "warning", message: t("chat.bashBusy") });
      }
      restoreSubmission(message, images, composerDraftKey);
      return;
    }
    const editTarget = retryEntryId ?? (composerDraftKey && getDraftEditTarget(composerDraftKey));
    if (editTarget) {
      // Navigation and prompt are separate requests: rejection after navigation
      // keeps the moved leaf, but the normal prompt recovery preserves the draft.
      if (!(await handleNavigateRef.current?.(editTarget, retry)) || navigationBusy()) {
        if (!retry) restoreSubmission(message, images, composerDraftKey);
        return;
      }
      if (!retry) setEdit(null, composerDraftKey);
    }
    const isSlashCommandPrompt = !images?.length && trimmedMessage.startsWith("/");

    const isBashCommand = !retry && !images?.length && trimmedMessage.startsWith("!");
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
    optimisticUserMessageRef.current = userMsg;
    promptRunIdRef.current = promptRunId;
    showAgentStage({ kind: isSlashCommandPrompt ? "running_command" : "waiting_model" });
    dispatch({ type: "start" });
    pendingScrollToBottomRef.current = true;
    pendingPromptRef.current = { runId: promptRunId, message, images, userMsg, retry };

    const submission = {
      message, images, draftKey: composerDraftKey, userMsg, retry, baselineIds, branch,
      received: false, ambiguous: false,
      queuedBefore: [...queuedMessages.steering, ...queuedMessages.followUp].filter((text) => text === message).length,
      // SSE appends have no entry ids until reload; their later persistence is not this send's receipt.
      unpersistedMatches: loadedHistoryRef.current.messages.filter((msg, index) => msg.role === "user"
        && !loadedHistoryRef.current.entryIds[index] && userMessageReceiptKey(msg) === userMessageReceiptKey(userMsg)).length,
    };
    let managedSubagentPrompt = false;
    let promptQueued = false;

    const result = await dispatchPromptRun({
      gate: promptRunGateRef.current,
      runId: promptRunId,
      currentRunId: () => promptRunIdRef.current,
      currentSessionId: () => sessionIdRef.current,
      // prompt_done can arrive before a delayed POST reply, and another tab
      // can then start a run without incrementing this tab's local run id.
      promptPending: () => rpcPromptPendingRef.current,
      abandonUnsent: () => {
        if (pendingPromptRef.current?.runId === promptRunId) rollbackOptimisticPrompt(promptRunId, submission);
      },
      onDispatched: () => {
        unconfirmedPromptsRef.current.set(promptRunId, submission);
        if (pendingPromptRef.current?.runId === promptRunId) pendingPromptRef.current = null;
      },
      abort: (sid) => sendQueueRecall(sid, "abort").catch((error: unknown) => {
        addNotice({ type: "error", message: error instanceof Error ? error.message : String(error) });
      }),
      prepare: async () => {
        if (!isNew || !newSessionCwd) {
          if (!session) throw new Error("No active session for the prompt");
          await ensureEventsConnected(session.id);
          return session.id;
        }
        const cancelled = () => promptRunGateRef.current.isCancelled(promptRunId);
        const existingSid = sessionIdRef.current ?? await ensuringNewSessionRef.current;
        if (cancelled()) return null;
        const sid = existingSid ?? await ensureNewSession();
        if (cancelled()) return null;
        if (!sid) throw new Error("Unable to create a session for the prompt");
        if (newSessionModel) {
          setPendingModel(newSessionModel);
          if (existingSid) {
            const result = await sendAgentCommand<{ thinkingLevel?: string }>(sid, { type: "set_model", ...newSessionModel });
            if (result?.thinkingLevel) setThinkingLevel(result.thinkingLevel as ThinkingLevelOption);
            if (cancelled()) return null;
          }
        }
        // Tab switches close SSE, but must not prevent the first prompt from being sent (#1146).
        if (sessionHookMountedRef.current) await ensureEventsConnected(sid).catch((error: unknown) => {
          if (sessionHookMountedRef.current) throw error;
        });
        return sid;
      },
      send: async (sid) => {
        const response = await sendAgentCommand<{ queued?: boolean; subagentAction?: "steered" | "resumed" }>(sid, promptCommand(message, images));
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
      const missing = missingCwdFromBody(e);
      if (missing) setPromptMissingCwd(missing.cwd);
      else addNotice({ type: "error", message: e instanceof Error ? e.message : String(e) });
      rollbackOptimisticPrompt(promptRunId, submission, sentSessionId);
      return;
    }
    if (isNew && newSessionCwd) promoteNewSession(1, message);
    if (promptQueued) {
      // A late ACK after Recall + resend belongs to an older run: drop its bubble, leave the new run's state alone.
      if (promptRunIdRef.current !== promptRunId || sessionIdRef.current !== result.sessionId) {
        setMessages((prev) => prev.filter((msg) => msg !== userMsg));
        return;
      }
      if (optimisticUserMessageRef.current) setMessages((prev) => prev.filter((msg) => msg !== userMsg));
      optimisticUserMessageRef.current = null;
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
  }, [isNew, newSessionCwd, newSessionModel, session, ensureNewSession, ensureEventsConnected, promoteNewSession, waitForPromptSettlement, addNotice, cancelEventStreamGrace, composerDraftKey, navigationBusy, rollbackOptimisticPrompt, sendQueueRecall, restoreSubmission, setEdit, settleUiStage, showAgentStage, queuedMessages, t, sendAgentCommand]);

  const retryingRef = useRef(false);
  const handleRetry = useCallback(async (entryId: string, readPrompt: (message: UserMessage) => Promise<ChatDraft>) => {
    const sid = session?.id;
    const history = loadedHistoryRef.current;
    const index = history.entryIds.indexOf(entryId);
    const user = history.messages[index];
    if (!sid || user?.role !== "user" || retryingRef.current) return;
    retryingRef.current = true;
    try {
      const draft = await readPrompt(user).catch(() => null);
      // Loading deferred images can outlive the pane, the failed turn or the idle session.
      const current = loadedHistoryRef.current;
      if (!isMountedSession(sid) || current.messages !== history.messages || current.entryIds[index] !== entryId
        || directImageRef.current || streamStateRef.current.isStreaming || getDraftEditTarget(sid)) return;
      const imageCount = Array.isArray(user.content) ? user.content.filter((block) => block.type === "image").length : 0;
      if (!draft || draft.images.length !== imageCount) {
        addNotice({ type: "error", message: t("files.imageLoadError") });
        return;
      }
      await handleSend(skillExpansionToCommand(draft.value) ?? draft.value, draft.images, entryId);
    } finally {
      retryingRef.current = false;
    }
  }, [addNotice, handleSend, isMountedSession, session?.id, t]);

  const handleDirectImageGeneration = useCallback(async (request: ImageGenerationRequest, sourceImages: Base64ImageAttachment[] = []): Promise<ImageGenerationResult> => {
    if (navigationPendingRef.current || agentRunningRef.current || bashRunningRef.current || directImageRef.current) throw new Error("Cannot generate an image while the session is busy");
    const pending = { id: crypto.randomUUID(), cancelled: false };
    directImageRef.current = pending;
    setDirectImageRunning(true);
    try {
      const sid = session?.id ?? (isNew && newSessionCwd ? await ensureNewSession() : null);
      if (!sid) throw new Error("No active session for image generation");
      if (pending.cancelled) throw new DOMException("Image generation cancelled", "AbortError");
      const result = await sendAgentCommand<ImageGenerationResult>(sid, {
        type: IMAGE_DIRECT_COMMAND,
        requestId: pending.id,
        arguments: request,
        ...(sourceImages.length ? { sourceImages } : {}),
      });
      await loadSession(sid);
      if (isNew && newSessionCwd) promoteNewSession(1, request.prompt);
      return result;
    } finally {
      directImageRef.current = null;
      setDirectImageRunning(false);
    }
  }, [ensureNewSession, isNew, loadSession, newSessionCwd, promoteNewSession, session?.id, sendAgentCommand]);

  const abortDirectImageGeneration = useCallback(async () => {
    const pending = directImageRef.current;
    if (!pending) return;
    pending.cancelled = true;
    const sid = sessionIdRef.current;
    if (sid) await sendAgentCommand(sid, { type: IMAGE_ABORT_COMMAND, requestId: pending.id });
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
      if (bashRunRef.current.id === id) clearBash();
      flushIdleMessages();
    }
  }, [addNotice, clearBash, composerDraftKey, ensureEventsConnected, ensureNewSession, flushIdleMessages, loadSession, promoteNewSession, restoreSubmission, session, t, sendAgentCommand]);
  executeBashRef.current = executeBash;

  const handleAbort = useCallback(async () => {
    const runId = promptRunIdRef.current;
    const sid = sessionIdRef.current;
    const sendStop = async (type: "abort" | "abort_bash") => {
      if (!sid || stopRequestPendingRef.current) return;
      stopRequestPendingRef.current = true;
      try {
        await sendQueueRecall(sid, type);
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

    if (pending?.runId === runId && promptRunGateRef.current.shouldAbandonUnsent(runId)) {
      rollbackOptimisticPrompt(runId, pending);
      return;
    }
    const queuedSubagent = session?.relation?.kind === "subagent" && session.relation.status === "queued";
    if (sid && (queuedSubagent || agentRunningRef.current || rpcPromptPendingRef.current)) await sendStop("abort");
  }, [addNotice, rollbackOptimisticPrompt, sendQueueRecall, session]);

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
    setModelsData((current) => ({ ...current, rememberedThinkingLevels: { ...current.rememberedThinkingLevels, [`${provider}/${modelId}`]: level } }));
    invalidateModelsClientCache();
  }, []);

  // What a switch to this model applies (pi's setModel): its remembered level, else the default, clamped.
  const thinkingLevelAfterSwitch = useCallback((provider: string, modelId: string): ThinkingLevelOption | null => {
    const level = rememberedThinkingLevels[`${provider}/${modelId}`] ?? modelDefaultThinkingLevel;
    return level ? clampThinkingLevelTo(modelThinkingLevels[`${provider}:${modelId}`], level) as ThinkingLevelOption : null;
  }, [modelDefaultThinkingLevel, modelThinkingLevels, rememberedThinkingLevels]);

  const handleLeafChange = useCallback(async (leafId: string | null, replacePrompt = false): Promise<boolean> => {
    if (navigationBusy()) return false;
    const sid = sessionIdRef.current;
    if (!sid) return false;
    const runStart = runStartRef.current;
    navigationPendingRef.current = "moving";
    historyBranchRef.current += 1;
    let navigated = false;
    try {
      if (leafId) {
        const result = await sendAgentCommand<{ cancelled?: boolean; aborted?: boolean }>(sid, {
          type: "navigate_tree", targetId: leafId,
        });
        if (result?.cancelled || result?.aborted) return false;
        navigated = true;
      }
      if (!isMountedSession(sid) || endedSessionRef.current === sid) return false;
      // pi navigates a user entry to its parent. Load only its ancestors before replaying it.
      const context = await fetchContextPage(sid, leafId, undefined, { navigation: { replacePrompt, runStart } });
      if (!context) return false;
      setActiveLeafId(replacePrompt ? context.entryIds.at(-1) ?? null : leafId);
      return true;
    } catch (e) {
      if (!isMountedSession(sid) || endedSessionRef.current === sid) return false;
      addNotice({ type: "error", message: e instanceof Error ? e.message : String(e) });
      if (navigated) await resyncHistory(sid);
      return false;
    } finally {
      if (navigationPendingRef.current === "moving") navigationPendingRef.current = null;
      flushIdleMessages();
    }
  }, [addNotice, fetchContextPage, flushIdleMessages, isMountedSession, navigationBusy, resyncHistory, sendAgentCommand]);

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
    const stillHere = () => isMountedSession(sid);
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
  }, [addNotice, currentModelOverride, isMountedSession, isNew, loadSession, modelDefaultThinkingLevel, modelThinkingLevelPins, modelThinkingLevels, rememberThinkingLevel, rememberedThinkingLevels, setNewSessionModel, t, sendAgentCommand]);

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
        setModelsData((current) => ({ ...current, modelsMissingCwd: missing?.cwd ?? null,
          modelError: missing ? null : e instanceof Error ? e.message : String(e) }));
      }
      throw e;
    }
    const next = modelSnapshot(d);
    setModelsData(next);
    const nextModelList = next.modelList;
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
    const match = text.match(/^\/([^\s]+)(?:\s+([\s\S]*))?$/);
    if (!match) return { handled: false };

    const [, commandName, rawArgs = ""] = match;
    const args = rawArgs.trim();
    const sid = sessionIdRef.current ?? await ensureNewSession();
    const complete = (result: Extract<BuiltinSlashCommandResult, { handled: true }>) => {
      if (result.error) addNotice({ type: "error", message: result.error });
      else if (!result.action) addNotice({ type: "success", message: result.message ?? "Command completed" });
      return result;
    };

    const noSessionSuffix: Partial<Record<string, string>> = {
      compact: " to compact", reload: " to reload", name: " to name", clone: " to clone", bug: " to report",
      session: "", copy: "", "auto-compact": "",
    };
    if (!Object.hasOwn(noSessionSuffix, commandName)) return { handled: false };
    if (!sid || (commandName === "compact" && isCompacting)) {
      return complete({ handled: true, error: `No active session${noSessionSuffix[commandName] ?? ""}` });
    }
    if ((commandName === "clone" || commandName === "bug") && (agentRunningRef.current || bashRunningRef.current)) {
      const verb = commandName === "clone" ? "clone" : "report a bug";
      return complete({ handled: true, error: `Cannot ${verb} while the session is running` });
    }
    try {
      switch (commandName) {
        case "compact": {
          void handleCompact({ ...(args ? { customInstructions: args } : {}), restoreCommand: text });
          return complete({ handled: true, action: "compact" });
        }

        case "reload": {
          await sendAgentCommand(sid, { type: "reload" });
          await Promise.all([
            loadSession(sid, { includeState: true }),
            loadTools(sid),
            loadSlashCommands(),
            loadModels(undefined, true),
          ]);
          return complete({ handled: true, message: "Reloaded session resources" });
        }

        case "name": {
          if (!args) return complete({ handled: true, error: "Usage: /name <name>" });
          await sendAgentCommand(sid, { type: "set_session_name", name: args });
          if (await loadSession(sid)) promoteNewSession();
          return complete({ handled: true, message: `Session renamed to ${args}` });
        }

        case "session": {
          const stats = await sendAgentCommand<SessionStatsInfo>(sid, { type: "get_session_stats" });
          if (stats) setSessionStatsOverride(stats);
          onSessionStatsPanelOpen?.();
          return complete({ handled: true, action: "openSessionStats" });
        }

        case "copy": {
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
          // Read the live server value instead of a local default: an idle session
          // has no wrapper, and assuming "enabled" would write the wrong toggle
          // when settings.json already disabled it.
          const state = await sendAgentCommand<{ autoCompactionEnabled?: boolean }>(sid, { type: "get_state" });
          const next = state?.autoCompactionEnabled === false;
          await sendAgentCommand(sid, { type: "set_auto_compaction", enabled: next });
          return complete({ handled: true, message: next ? "Auto-compaction enabled" : "Auto-compaction disabled" });
        }

        case "clone": {
          const result = await sendAgentCommand<{ cancelled?: boolean; byExtension?: boolean; newSessionId?: string }>(sid, {
            type: "clone",
            leafId: activeLeafId,
          });
          if (result?.cancelled && result.byExtension) return { handled: true };
          if (result?.cancelled || !result?.newSessionId) return complete({ handled: true, error: "Cannot clone an empty or unsaved session" });
          const completed = complete({ handled: true, message: "Cloned current session branch" });
          onSessionForked?.(result.newSessionId);
          return completed;
        }

        case "bug": {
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
    if (navigationPendingRef.current || (composerDraftKey && getDraftEditTarget(composerDraftKey))) {
      restore();
      return;
    }
    if (!sid) {
      restore();
      addNotice({ type: "error", message: "No active session for the queued message" });
      return;
    }
    try {
      await sendAgentCommand(sid, { ...promptCommand(message, images), streamingBehavior: behavior });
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

  const handleSteer = useCallback((message: string, images?: AttachedImage[]) => sendStreamingPrompt(message, "steer", images), [sendStreamingPrompt]);
  const handleFollowUp = useCallback((message: string, images?: AttachedImage[]) => sendStreamingPrompt(message, "followUp", images), [sendStreamingPrompt]);

  const handleAbortCompaction = useCallback(async () => {
    const sid = sessionIdRef.current;
    if (!sid) return;
    try {
      await sendAgentCommand(sid, { type: "abort_compaction" });
    } catch (e) {
      console.error("Failed to abort compaction:", e);
    }
  }, [sendAgentCommand]);

  const handleStopCommand = useCallback((toolCallId: string) => {
    const sid = sessionIdRef.current;
    if (sid) void sendAgentCommand(sid, { type: "stop_command", toolCallId })
      .catch((error) => addNotice({ type: "error", message: error instanceof Error ? error.message : String(error) }));
  }, [addNotice, sendAgentCommand]);

  const handleRecallQueue = useCallback(async () => {
    const sid = sessionIdRef.current;
    if (!sid) return;
    try {
      await sendQueueRecall(sid, "clear_queue");
    } catch (e) {
      console.error("Failed to recall queued messages:", e);
      addNotice({ type: "error", message: e instanceof Error ? e.message : "Failed to recall queued messages" });
    }
  }, [addNotice, sendQueueRecall]);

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
        clearExtensionUi();
      }
      setSlashCommands([]);
      if (visiblePaneRef.current && (recreated || activeSessionId !== sid)) {
        refreshEventStream(activeSessionId);
      }
      await loadPromptAndTools(activeSessionId);
    } catch (e) {
      console.error("Failed to set tools:", e);
    }
  }, [cancelEventStreamGrace, clearExtensionUi, closeEvents, loadPromptAndTools, refreshEventStream, setToolPresetState, sendAgentCommand]);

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
    if (!container) return;
    const { scrollTop, clientHeight, scrollHeight } = container;
    const running = agentRunningRef.current, attached = isNearBottomRef.current;
    isNearBottomRef.current = getLiveFollowAttached(attached, previousScrollTopRef.current, scrollTop, clientHeight, scrollHeight,
      running ? CHAT_SCROLL_REATTACH_TOLERANCE : CHAT_SCROLL_TAIL_TOLERANCE);
    previousScrollTopRef.current = scrollTop;
    if (!attached && isNearBottomRef.current && running) scrollToBottom("instant");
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
      const openSession = (initialHistory?: Promise<SessionData | null>) => void loadSession(session.id, {
        showLoading: true, includeState: true, initialHistory,
      }).then((agentState) => {
        if (agentState?.running) {
          loadTools(session.id);
          // A retry after a later refresh failed must not attach a second time to a run already tracked.
          if (!agentRunningRef.current && resumeAgentStage(agentState.state)) {
            dispatch({ type: "resume" });
            maintainEventsConnected(session.id);
            if (!agentState.state?.isStreaming) void waitForPromptSettlement(session.id);
          }
          if (agentState.state?.isBashRunning) {
            resumeBash(session.id);
            refreshEventStream(session.id); // Replay the latest output after restoring shell-running state.
          }
        }
      });
      openSessionRef.current = openSession;
      openSession(opts.initialHistory);
    }
    return () => {
      sessionHookMountedRef.current = false;
      customUiInput.clearExcept();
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

  // Sidebar running state can reveal an external run even in an unviewed pane.
  // Declared after the mount effect so StrictMode remount sets sessionHookMountedRef first.
  useEffect(() => {
    const sid = sessionIdRef.current;
    if (!sid || !shouldKeepEventStream(sid)) {
      closeEvents();
    } else if (isVisiblePane) {
      cancelEventStreamGrace();
      void ensureEventsConnected(sid).catch(handleEventStreamError);
    } else {
      maintainEventsConnected(sid);
    }
  }, [cancelEventStreamGrace, closeEvents, ensureEventsConnected, handleEventStreamError, isVisiblePane, maintainEventsConnected, session?.id, sessionRunning, shouldKeepEventStream]);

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
      if (pendingScrollToBottomRef.current || !initialScrollDoneRef.current || isNearBottomRef.current) {
        pendingScrollToBottomRef.current = false;
        initialScrollDoneRef.current = true;
        scrollToBottom();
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

  // Pause notice expiry while hovered, focused by keyboard, or on a hidden page.
  // Resume the remaining time rather than restarting expiry.
  const [pausedNoticeId, setPausedNoticeId] = useState<string | null>(null);
  const [pageHidden, setPageHidden] = useState(false);
  useEffect(() => {
    const update = () => setPageHidden(document.visibilityState === "hidden");
    update();
    document.addEventListener("visibilitychange", update);
    return () => document.removeEventListener("visibilitychange", update);
  }, []);
  const dismissNotice = useCallback((id: string) => dispatchNotice({ type: "exit", id }), []);
  const noticeRemainingMsRef = useRef(NOTICE_VISIBLE_MS);
  const noticeOldestIdRef = useRef<string | null>(null);

  useEffect(() => {
    if (noticeState.visible.length === 0) {
      noticeOldestIdRef.current = null;
      return;
    }
    const exiting = noticeState.visible.find((notice) => notice.exiting);
    if (exiting) {
      const timer = setTimeout(() => dispatchNotice({ type: "remove", id: exiting.id }), NOTICE_EXIT_ANIMATION_MS);
      return () => clearTimeout(timer);
    }
    const oldest = noticeState.visible[0];
    // Oldest visible notice changed; restart the countdown
    if (noticeOldestIdRef.current !== oldest.id) {
      noticeOldestIdRef.current = oldest.id;
      // A link (an MCP sign-in URL) has to be opened, so it stays long enough to reach it.
      // A multi-line report (the /mcp status) needs time to read.
      noticeRemainingMsRef.current = /https?:\/\//.test(oldest.message)
        ? NOTICE_LINK_VISIBLE_MS
        : oldest.message.split("\n").length >= 3 ? NOTICE_LONG_VISIBLE_MS : NOTICE_VISIBLE_MS;
    }
    if (pageHidden || noticeState.visible.some((notice) => notice.id === pausedNoticeId)) return;
    const started = Date.now();
    const timer = setTimeout(() => dispatchNotice({ type: "exit", id: oldest.id }), noticeRemainingMsRef.current);
    return () => {
      clearTimeout(timer);
      noticeRemainingMsRef.current = Math.max(0, noticeRemainingMsRef.current - (Date.now() - started));
    };
  }, [noticeState.visible, pageHidden, pausedNoticeId]);

  useEffect(() => {
    setSessionStatsOverride(null);
  }, [messages.length, contextUsage?.tokens, contextUsage?.percent, contextUsage?.contextWindow]);

  const messageKeys = useMemo(
    () => messageRenderKeys(entryIds, messages.length, messageKeyAliases),
    [entryIds, messages.length, messageKeyAliases],
  );

  return {
    // State
    data, loading, error, activeLeafId, messages, activeToolResults, toolClocks, bashCommands, entryIds, liveUserEntryIds, messageKeys, historyCursor, hasEarlierMessages, streamState,
    agentRunning, sessionEnded, sessionDeleted, directImageRunning, modelNames, modelList, allModelList, providerNames, modelError, missingCwd: promptMissingCwd ?? modelsMissingCwd, modelScopeWarnings, modelThinkingLevels, modelThinkingLevelMaps, thinkingLevelAfterSwitch, newSessionModel, toolPreset, thinkingLevel,
    retryInfo, reconnecting, contextUsage, systemPrompt, forkingEntryId,
    isCompacting,
    compactError, compactResult, currentModel, displayModel, modelSwitching, sessionStats,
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
    handleSend, handleRetry, handleDirectImageGeneration, abortDirectImageGeneration, handleAbort, handleFork, handleNavigate, handleModelChange,
    retryLoadSession,
    handleCompact, handleSteer, handleFollowUp, handlePromptWithStreamingBehavior: sendStreamingPrompt, handleAbortCompaction, dismissCompactError,
    handleRecallQueue, handleStopCommand,
    handleBuiltinSlashCommand,
    addNotice, dismissNotice,
    setNoticePaused: setPausedNoticeId,
    handleToolPresetChange, handleThinkingLevelChange, loadTools, loadSlashCommands, loadArgumentCompletions, setActiveLeafId, setData, setMessages, loadContext, isOlderPageRequested,
    scrollToBottom, scrollToLatest, scrollToMessage, syncFollowAfterReflow,
    dispatch, setAgentRunning, setForkingEntryId,
    bashRunning, pendingBash,
  };
}
