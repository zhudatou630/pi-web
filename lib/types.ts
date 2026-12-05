// Types mirrored from pi-mono coding-agent session-manager
import type { RoutineSchedule } from "./routine-schedule";
import type { RoutineRunTag } from "./routine-run-entry";
import type { TimingCall } from "./model-timing";

export interface SessionHeader {
  type: "session";
  version?: number;
  id: string;
  timestamp: string;
  cwd: string;
  parentSession?: string;
}

export interface SessionEntryBase {
  type: string;
  id: string;
  parentId: string | null;
  timestamp: string;
}

export interface TextContent {
  type: "text";
  text: string;
}

export interface ImageContent {
  type: "image";
  source: {
    type: "base64" | "url";
    media_type?: string;
    data?: string;
    url?: string;
  };
}

export interface ThinkingContent {
  type: "thinking";
  thinking: string;
  /** Historical content is a short preview; full reasoning is loaded on demand. */
  deferred?: boolean;
  /** Index of a deferred block in its entry's persisted content: display drops empty blocks and reindexes. */
  sourceIndex?: number;
  /** Client-only. From thinking_start. Not persisted. */
  startedAt?: number;
  /** Client-only. From thinking_end or message_end. Not persisted. */
  endedAt?: number;
}

export interface ToolCallContent {
  type: "toolCall";
  toolCallId: string;
  toolName: string;
  input: Record<string, unknown>;
  /** Client-only buffer for streamed tool input. Never persisted to session files. */
  rawInput?: string;
}

export type AssistantContentBlock = TextContent | ImageContent | ThinkingContent | ToolCallContent;

export interface SystemMessage {
  role: "system";
  content: string | TextContent[];
  sections?: Record<string, string | null>;
  toolsAdded?: Array<{ name: string }>;
  toolsRemoved?: Array<{ name: string }>;
  timestamp?: number;
}

export interface UserMessage {
  role: "user";
  content: string | (TextContent | ImageContent)[];
  timestamp?: number;
  /** Sent by a routine's run (its pi-web:routine-run entry): shown as a run row, not a bubble. */
  routineRun?: RoutineRunTag;
}

export interface TokenCounts {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
}

export interface AgentUsage extends TokenCounts {
  /** Unscaled turn-billed tokens recorded when top-level prompt classes represent context size (e.g. antigravity). */
  billed?: TokenCounts;
  /** Set when a closing message merges usage from a superseded prompt (e.g. mid-turn steer); excluded from TPS. */
  carried?: boolean;
  cost: TokenCounts & { total: number };
}

export interface AssistantMessage {
  role: "assistant";
  content: AssistantContentBlock[];
  model: string;
  provider: string;
  stopReason?: string;
  errorMessage?: string;
  timestamp?: number;
  /** SDK-recorded response generation time; absent in older history. */
  durationMs?: number;
  usage?: AgentUsage;
  /** Client-only generation end. From jsonl entry.timestamp or message_end. Not persisted. */
  completedAt?: number;
  /** Client-only: this call's `pi-web:model-timing` record, attached by the session reader. */
  modelTiming?: TimingCall;
}

export interface ToolResultMessage {
  role: "toolResult";
  toolCallId: string;
  toolName?: string;
  content: (TextContent | ImageContent)[];
  isError?: boolean;
  details?: unknown;
  timestamp?: number;
  /** SDK-recorded tool execution time (monotonic); absent in older history. */
  durationMs?: number;
  usage?: AgentUsage;
  /** Calls this tool made to other tools (codemode scripts); results are not recorded. */
  nestedCalls?: NestedToolCalls;
}

export interface NestedToolCalls {
  calls: {
    id: string;
    name: string;
    /** Omitted when over pi's size limits. */
    arguments?: Record<string, unknown>;
    status: "ok" | "error" | "unfinished";
    durationMs?: number;
    error?: string;
  }[];
  /** False when calls were dropped, arguments omitted, or calls had not finished. */
  complete: boolean;
}

export interface CustomMessage {
  role: "custom";
  customType: string;
  content: string | (TextContent | ImageContent)[];
  display: boolean;
  details?: unknown;
  timestamp?: number;
}

export interface BashExecutionMessage {
  role: "bashExecution";
  command: string;
  output: string;
  exitCode?: number;
  cancelled?: boolean;
  truncated?: boolean;
  fullOutputPath?: string;
  fullOutputError?: string;
  excludeFromContext?: boolean;
  timestamp?: number;
}

export type AgentMessage = SystemMessage | UserMessage | AssistantMessage | ToolResultMessage | CustomMessage | BashExecutionMessage;

/** `create_routine`'s approval: shown inline at the end of the chat (components/RoutineApprovalCard.tsx). */
export interface RoutineApprovalCard {
  kind: "routine";
  name: string;
  schedule: RoutineSchedule;
  /** The server's zone, where the schedule fires. */
  timeZone: string;
  nextRunAt: string | null;
  runIn: "new_chat" | "this_chat";
  instructions: string;
  schedulerOn: boolean;
}

export type ExtensionUiRequest =
  | {
      type: "extension_ui_request";
      id: string;
      method: "select";
      title: string;
      options: string[];
      timeout?: number;
      expiresAt?: number;
    }
  | {
      type: "extension_ui_request";
      id: string;
      method: "confirm";
      title: string;
      message: string;
      /** Pi Web's own confirmations render as a dedicated card instead of the generic dialog. */
      card?: RoutineApprovalCard;
      timeout?: number;
      expiresAt?: number;
    }
  | {
      type: "extension_ui_request";
      id: string;
      method: "input";
      title: string;
      placeholder?: string;
      timeout?: number;
      expiresAt?: number;
    }
  | {
      type: "extension_ui_request";
      id: string;
      method: "editor";
      title: string;
      prefill?: string;
      timeout?: number;
      expiresAt?: number;
    }
  | {
      type: "extension_ui_request";
      id: string;
      method: "notify";
      message: string;
      notifyType?: "info" | "warning" | "error";
      messageKey?: "chat.extensionIssuesOmitted";
    }
  | {
      type: "extension_ui_request";
      id: string;
      method: "setStatus";
      statusKey: string;
      statusText?: string;
    }
  | {
      type: "extension_ui_request";
      id: string;
      method: "setWidget";
      widgetKey: string;
      widgetLines?: string[];
      widgetPlacement?: "aboveEditor" | "belowEditor";
    }
  | {
      type: "extension_ui_request";
      id: string;
      method: "setTitle";
      title: string;
    }
  | {
      type: "extension_ui_request";
      id: string;
      method: "set_editor_text";
      text: string;
    }
  | {
      type: "extension_ui_request";
      id: string;
      method: "custom";
      lines: string[];
      closed?: boolean;
    };

export type BlockingExtensionUiRequest = Extract<
  ExtensionUiRequest,
  { method: "select" | "confirm" | "input" | "editor" | "custom" }
>;

export type ExtensionUiResponse =
  | { type: "extension_ui_response"; id: string; value: string }
  | { type: "extension_ui_response"; id: string; confirmed: boolean }
  | { type: "extension_ui_response"; id: string; cancelled: true };

export interface SessionMessageEntry extends SessionEntryBase {
  type: "message";
  message: AgentMessage;
}

/**
 * Append-only edit of an earlier entry's model context (Pi 0.87). Raw history,
 * usage and the UI are unaffected: `replacement: null` omits the target from
 * future provider requests, a value replaces only its content.
 */
export interface ContextEditEntry extends SessionEntryBase {
  type: "context_edit";
  targetId: string;
  replacement: { content: unknown } | null;
}

export interface ThinkingLevelChangeEntry extends SessionEntryBase {
  type: "thinking_level_change";
  thinkingLevel: string;
}

export interface ModelChangeEntry extends SessionEntryBase {
  type: "model_change";
  provider: string;
  modelId: string;
}

export interface UsageEntry extends SessionEntryBase {
  type: "usage";
  kind: string;
  provider: string;
  model: string;
  usage: AgentUsage;
  note?: string;
}

export interface CompactionEntry extends SessionEntryBase {
  type: "compaction";
  summary: string;
  firstKeptEntryId: string;
  tokensBefore: number;
  details?: unknown;
  fromHook?: boolean;
  usage?: AgentUsage;
  systemMessage?: SystemMessage;
}

export interface BranchSummaryEntry extends SessionEntryBase {
  type: "branch_summary";
  fromId: string;
  summary: string;
  details?: unknown;
  fromHook?: boolean;
  usage?: AgentUsage;
}

export interface CustomEntry extends SessionEntryBase {
  type: "custom";
  customType: string;
  data?: unknown;
}

export interface CustomMessageEntry extends SessionEntryBase {
  type: "custom_message";
  customType: string;
  content: string | (TextContent | ImageContent)[];
  details?: unknown;
  display: boolean;
}

export interface LabelEntry extends SessionEntryBase {
  type: "label";
  targetId: string;
  label: string | undefined;
}

export interface SessionInfoEntry extends SessionEntryBase {
  type: "session_info";
  name?: string;
}

export type SessionEntry =
  | SessionMessageEntry
  | ThinkingLevelChangeEntry
  | ModelChangeEntry
  | UsageEntry
  | CompactionEntry
  | BranchSummaryEntry
  | CustomEntry
  | CustomMessageEntry
  | ContextEditEntry
  | LabelEntry
  | SessionInfoEntry;

export interface BranchPreview {
  /** Entry the preview was read from. */
  entryId?: string;
  role?: "user" | "assistant";
  text: string;
}

export type SubagentSessionStatus =
  | "starting"
  | "queued"
  | "running"
  | "completed"
  | "failed"
  | "aborted"
  | "interrupted";

export interface SessionTreeNode {
  entry: SessionEntry;
  children: SessionTreeNode[];
  label?: string;
  compressedEntryIds?: string[];
  branchPreview?: BranchPreview;
  /** User messages in this node plus the entries contracted into it (server projection). */
  userTurns?: number;
}

export interface SessionInfo {
  path: string;
  id: string;
  cwd: string;
  name?: string;
  created: string;
  modified: string;
  messageCount: number;
  firstMessage: string;
  /** Set when a routine's runs prompted this session (the latest such routine). */
  routineId?: string;
  /** A chat a routine's run started for itself that nobody has written in: not listed in the
   *  sidebar's projects (reached from the routine's history), archived with the routine. */
  routineRunOnly?: boolean;
  /** Last reply failed after its retries (lib/session-status.ts); the sidebar shows it until read. */
  lastError?: { at: number; message: string };
  /** A failed subagent whose failure was seen in the Agents panel (sidebar state, set by GET /api/sessions). */
  failureSeen?: true;
  parentSessionId?: string; // source session for a fork, or parent session for a subagent
  /** How this session relates to another session. Forks remain top-level in the
   *  UI; subagents and side chats live in their main session's family (lib/session-family.ts). */
  relation?:
    | { kind: "fork"; originSessionId?: string }
    /** lib/side-chat.ts; `parentSessionId` is the main session's, also for a side chat of a side chat. */
    | { kind: "side"; parentSessionId: string }
    | {
        kind: "subagent";
        parentSessionId: string;
        profile: string;
        description: string;
        status: SubagentSessionStatus;
        /** Model the subagent runs on; absent until a queued run has started. */
        model?: { provider: string; id: string };
        thinkingLevel?: string;
      };
  /** Main repo root shared by all worktrees of this cwd (cwd itself for non-git dirs).
   *  Always set by the server; optional because the client builds transient
   *  SessionInfo objects before the first refresh. Fall back to cwd. */
  projectRoot?: string;
  /** Stable server-computed project identity for grouping and comparison.
   *  Unlike projectRoot, Windows keys are case- and separator-insensitive.
   *  Internal only: use projectRoot/cwd for display and filesystem operations. */
  projectKey?: string;
  /** Current git branch for any git repo (undefined for non-git or detached HEAD) */
  branch?: string;
  /** True when cwd is a linked git worktree (not the main checkout) */
  isWorktree?: boolean;
  /** True while the runtime session exists only in memory and its JSONL file
   *  has not been created yet. Disk-backed actions must wait until this clears. */
  transient?: boolean;
}

export interface SessionContext {
  messages: AgentMessage[];
  entryIds: string[]; // parallel to messages — the session entry id for each message
  oldestEntryId: string | null;
  hasMore: boolean;
  thinkingLevel: string;
  model: { provider: string; modelId: string } | null;
}

export interface SessionOutlineItem {
  entryId: string;
  preview: string;
}
