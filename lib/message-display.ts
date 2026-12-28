import type { AgentMessage, AssistantContentBlock, AssistantMessage, ThinkingContent } from "./types";
import { AGY_TODO_TOOL } from "./agy-todo";
import { stripAnsi } from "./ansi";
import { BASH_STATUS_TYPE } from "./bash-status";

interface DisplayOptions {
  isStreaming?: boolean;
}

/** A thinking block's duration in whole seconds; history falls back to the message's own start and end. */
export function thinkingDurationSeconds(
  block: ThinkingContent,
  message: Pick<AssistantMessage, "timestamp" | "completedAt">,
): number | undefined {
  const start = block.startedAt ?? message.timestamp;
  const end = block.endedAt ?? message.completedAt;
  if (typeof start !== "number" || typeof end !== "number") return undefined;
  const secs = Math.round((end - start) / 1000);
  return secs > 0 ? secs : undefined;
}

export const THINKING_PIECE_CHARS = 8_000;

/** Stable prefix cuts: keep every character, prefer newlines, cap unbroken lines at 16K. */
export function splitThinkingPieces(thinking: string): string[] {
  const pieces: string[] = [];
  let start = 0;
  while (thinking.length - start > THINKING_PIECE_CHARS) {
    const hardEnd = start + 2 * THINKING_PIECE_CHARS;
    const window = thinking.slice(start + THINKING_PIECE_CHARS, hardEnd);
    const newline = window.indexOf("\n");
    let end: number;
    if (newline !== -1) {
      end = start + THINKING_PIECE_CHARS + newline + 1;
    } else if (thinking.length > hardEnd) {
      end = hardEnd;
      const last = thinking.charCodeAt(end - 1);
      // Decide from the prefix alone, even when the low surrogate / LF arrives later.
      if ((last >= 0xd800 && last <= 0xdbff) || last === 13) end--;
    } else {
      break;
    }
    // Leave the trailing piece in place until more text arrives (also preserves trailing blank lines).
    if (end === thinking.length) break;
    pieces.push(thinking.slice(start, end));
    start = end;
  }
  pieces.push(thinking.slice(start));
  return pieces;
}

export function getThinkingPreview(thinking: string): string {
  return stripAnsi(thinking).trimStart().match(/^[^\r\n]{0,240}/u)?.[0].trimEnd() ?? "";
}

/**
 * pi's TUI draws a custom message only when `display` is set; `display: false` (or a
 * missing flag, as in older entries) keeps it for the model alone. The chat skips it too.
 */
export function isHiddenCustomMessage(message: { role?: AgentMessage["role"]; display?: boolean }): boolean {
  return message.role === "custom" && !message.display;
}

export function isMessageGroupAnchor(message: { role?: AgentMessage["role"]; customType?: string; display?: boolean }): boolean {
  return message.role === "user"
    || (message.role === "custom" && message.customType === "compaction" && !isHiddenCustomMessage(message));
}

// Both Pi Web and @tintinweb/pi-subagents have a visible completion notice.
export function isSubagentNotificationMessage(
  message: { role?: AgentMessage["role"]; customType?: string; display?: boolean },
): boolean {
  return message.role === "custom"
    && (message.customType === "pi-web:subagent-notification" || message.customType === "subagent-notification")
    && !isHiddenCustomMessage(message);
}

export function isInRunSubagentNotification(message: MessageGroupMessage): boolean {
  return message.customType === "pi-web:subagent-notification" && isSubagentNotificationMessage(message)
    && (message.details as { delivery?: string } | undefined)?.delivery === "steer";
}

export function isMessageGroupBoundary(message: MessageGroupMessage): boolean {
  return isMessageGroupAnchor(message) || (isSubagentNotificationMessage(message) && !isInRunSubagentNotification(message));
}

export interface MessageGroupMessage {
  role?: AgentMessage["role"];
  customType?: string;
  display?: boolean;
  details?: unknown;
  stopReason?: string;
  timestamp?: number;
}

/** Boundaries and visible anchors differ: subagent notices stay in process details. */
export function getMessageGroupBoundaries(
  messages: readonly MessageGroupMessage[],
  options: { openTail?: boolean } = {},
): Map<number, { anchor: boolean; startedAt?: number }> {
  const boundaries = new Map<number, { anchor: boolean; startedAt?: number }>();
  messages.forEach((message, index) => {
    if (isMessageGroupBoundary(message)) {
      boundaries.set(index, { anchor: isMessageGroupAnchor(message), startedAt: message.timestamp });
    }
  });
  const isConversation = (message: MessageGroupMessage) => (
    message.role === "user" || message.role === "assistant" || message.role === "toolResult"
  );
  for (let start = 0; start < messages.length;) {
    if (isConversation(messages[start])) {
      start++;
      continue;
    }
    let end = start;
    let hasBoundary = false;
    let lastCustom = -1;
    let lastVisibleCustom = -1;
    while (end < messages.length && !isConversation(messages[end])) {
      hasBoundary ||= boundaries.has(end);
      // An explicit in-run delivery is not evidence that an extension woke the parent.
      if (messages[end].role === "custom" && !isInRunSubagentNotification(messages[end]) && messages[end].customType !== BASH_STATUS_TYPE) {
        lastCustom = end;
        if (!isHiddenCustomMessage(messages[end])) lastVisibleCustom = end;
      }
      end++;
    }
    const previous = messages[start - 1];
    const answered = end < messages.length ? messages[end].role === "assistant" : options.openTail === true;
    // shortcut: pi persists no triggerTurn flag; replace this inference if it gains one.
    if (!hasBoundary && lastCustom >= 0 && answered && previous?.role === "assistant"
      && (previous.stopReason === "stop" || previous.stopReason === "aborted")) {
      const index = lastVisibleCustom >= 0 ? lastVisibleCustom : lastCustom;
      boundaries.set(index, {
        anchor: lastVisibleCustom >= 0,
        startedAt: messages[lastCustom].timestamp,
      });
    }
    start = end;
  }
  return boundaries;
}

/**
 * A reply that only waited for a command (docs/bash-supervision.md): the same turn went on after it.
 * The status message cannot tell, since it reaches the browser only when the session is reloaded.
 */
export function isWaitingReply(messages: readonly MessageGroupMessage[], index: number, tailWaiting = false): boolean {
  if (messages[index].role !== "assistant" || messages[index].stopReason !== "stop") return false;
  let next = index + 1;
  while (messages[next]?.customType === BASH_STATUS_TYPE) next++;
  return next < messages.length ? messages[next].role === "assistant" : tailWaiting;
}

export function isEmptyThinkingBlock(block: AssistantContentBlock, options: DisplayOptions = {}): block is ThinkingContent {
  return block.type === "thinking" && !block.deferred && !options.isStreaming && block.thinking.trim() === "";
}

// Whitespace text is dropped while streaming too: settled messages drop it, so a
// streamed-then-dropped row would shrink the live tail and bounce the scroll.
export function isEmptyTextBlock(block: AssistantContentBlock): boolean {
  return block.type === "text" && block.text.trim() === "";
}

export function getDisplayableAssistantBlocks(
  message: AssistantMessage,
  options: DisplayOptions = {},
): AssistantContentBlock[] {
  return (message.content ?? []).filter((block) => (
    !isEmptyThinkingBlock(block, options) && !isEmptyTextBlock(block)
  ));
}

export function getAssistantErrorMessage(
  message: AssistantMessage,
  options: DisplayOptions = {},
): string | null {
  if (options.isStreaming || message.stopReason !== "error") return null;
  return message.errorMessage?.trim() || "Unknown provider error";
}

/**
 * A user Stop can be saved as `stopReason: "error"` carrying the fetch AbortError text
 * instead of `"aborted"` (seen with an openai-completions provider after Stop during a tool).
 * Only the exact abort messages count: a timeout ("...aborted due to timeout") is a real failure.
 * Shared by the chat (no Continue / error line) and the session scanner (no sidebar error state).
 */
export function isAbortedAssistantError(message: Pick<AssistantMessage, "stopReason" | "errorMessage">): boolean {
  return message.stopReason === "error"
    // The scanner passes raw JSON: anything but a string is a real failure, never a throw.
    && typeof message.errorMessage === "string"
    && /^(?:(?:This|The) operation was aborted|Request was aborted)\.?$/.test(message.errorMessage.trim());
}

export function isAssistantAborted(message: AssistantMessage, options: DisplayOptions = {}): boolean {
  return !options.isStreaming && message.stopReason === "aborted";
}

// Stop during a tool can leave an empty reply under a newly selected model that did no work.
export function answeringModels(replies: readonly AssistantMessage[]): AssistantMessage[] {
  const models: AssistantMessage[] = [];
  for (const reply of replies) {
    if (!reply.model) continue;
    const previous = models.at(-1);
    if (previous?.provider === reply.provider && previous?.model === reply.model) continue;
    if (getDisplayableAssistantBlocks(reply).length) models.push(reply);
  }
  return models.length ? models : replies.slice(-1);
}

/**
 * A response cut off by the model's output limit ends with `stopReason: "length"`.
 * Without a notice it looks exactly like a normally finished reply.
 */
export function isAssistantTruncated(
  message: AssistantMessage,
  options: DisplayOptions = {},
): boolean {
  return !options.isStreaming && message.stopReason === "length";
}

export const PROCESS_TEXT_PROMOTE_MIN_CHARS = 400;

function isFinalAnswerBlock(block: AssistantContentBlock, options: DisplayOptions = {}): boolean {
  return block.type === "image"
    || (block.type === "toolCall" && block.toolName === "ask_user")
    || (block.type === "text" && (options.isStreaming ? block.text.length > 0 : block.text.trim().length > 0));
}

function isPromotedProcessText(block: AssistantContentBlock): boolean {
  return block.type === "text" && block.text.trim().length > PROCESS_TEXT_PROMOTE_MIN_CHARS;
}

function splitTrailingAssistantBlocks(
  message: AssistantMessage,
  options: DisplayOptions = {},
): { answerBlocks: AssistantContentBlock[]; processBlocks: AssistantContentBlock[] } {
  const blocks = getDisplayableAssistantBlocks(message, options);
  const lastProcessIndex = blocks.findLastIndex((block) => !isFinalAnswerBlock(block, options));
  if (lastProcessIndex === -1) return { answerBlocks: blocks, processBlocks: [] };
  return {
    processBlocks: blocks.slice(0, lastProcessIndex + 1),
    answerBlocks: blocks.slice(lastProcessIndex + 1),
  };
}

export function hasTrailingFinalAnswer(
  message: AssistantMessage,
  options: DisplayOptions = {},
): boolean {
  return splitTrailingAssistantBlocks(message, options).answerBlocks.length > 0;
}

export function splitFinalAssistantBlocks(
  message: AssistantMessage,
  options: DisplayOptions = {},
): { answerBlocks: AssistantContentBlock[]; processBlocks: AssistantContentBlock[] } {
  return promoteProcessText(splitTrailingAssistantBlocks(message, options));
}

function promoteProcessText({ processBlocks, answerBlocks }: ReturnType<typeof splitTrailingAssistantBlocks>) {
  const keptProcess: AssistantContentBlock[] = [];
  const promoted: AssistantContentBlock[] = [];
  for (const block of processBlocks) {
    if (isPromotedProcessText(block)) promoted.push(block);
    else keptProcess.push(block);
  }
  return {
    answerBlocks: [...promoted, ...answerBlocks],
    processBlocks: keptProcess,
  };
}

export function countToolCallBlocks(blocks: AssistantContentBlock[]): number {
  return blocks.filter((block) => block.type === "toolCall" && block.toolName !== AGY_TODO_TOOL).length;
}

function withAssistantBlocks(
  message: AssistantMessage,
  content: AssistantContentBlock[],
  options: { omitUsage?: boolean; omitError?: boolean; omitAbort?: boolean } = {},
): AssistantMessage {
  const next = { ...message, content };
  if (options.omitUsage) next.usage = undefined;
  if (options.omitError) {
    if (next.stopReason === "error") next.stopReason = "stop";
    next.errorMessage = undefined;
  }
  if (options.omitAbort && next.stopReason === "aborted") {
    next.stopReason = "stop";
    next.errorMessage = undefined;
  }
  return next;
}

export function formatMessageCost(cost: number): string {
  return cost > 0 ? `$${cost.toFixed(cost < 0.01 ? 4 : 2)}` : "";
}

type AssistantParts = { processMessage: AssistantMessage | null; answerMessage: AssistantMessage | null };
const completedPartitionCache = new WeakMap<AssistantMessage, AssistantParts>();
const waitingPartitionCache = new WeakMap<AssistantMessage, AssistantParts>();

export function partitionAssistantMessage(
  message: AssistantMessage,
  options: DisplayOptions & { /** See isWaitingReply(): its text is a step, not the answer. */ waiting?: boolean } = {},
): AssistantParts {
  const cache = options.waiting ? waitingPartitionCache : completedPartitionCache;
  if (!options.isStreaming) {
    const cached = cache.get(message);
    if (cached) return cached;
  }
  const trailing = options.waiting
    ? { processBlocks: getDisplayableAssistantBlocks(message, options), answerBlocks: [] }
    : splitTrailingAssistantBlocks(message, options);
  const hasTrailingAnswer = trailing.answerBlocks.length > 0;
  const split = promoteProcessText(trailing);
  const hasError = Boolean(getAssistantErrorMessage(message, options));
  const aborted = isAssistantAborted(message, options);
  const answerMessage = split.answerBlocks.length > 0 || aborted
    ? withAssistantBlocks(message, split.answerBlocks, { omitError: !hasTrailingAnswer })
    : null;
  const processMessage = (split.processBlocks.length > 0 || (hasError && !hasTrailingAnswer))
    ? withAssistantBlocks(message, split.processBlocks, {
        omitUsage: Boolean(answerMessage),
        omitError: hasTrailingAnswer,
        omitAbort: aborted && Boolean(answerMessage),
      })
    : null;
  const result = { processMessage, answerMessage };
  if (!options.isStreaming) cache.set(message, result);
  return result;
}
