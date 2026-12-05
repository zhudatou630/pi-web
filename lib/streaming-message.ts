import type { ClientAssistantMessageEvent } from "./agent-event-wire";
import { normalizeStreamingToolCalls } from "./normalize";
import type {
  AgentMessage,
  AssistantContentBlock,
  AssistantMessage,
  ThinkingContent,
} from "./types";

export type { ClientAssistantMessageEvent } from "./agent-event-wire";

// Paint all older events now; only the newest text may spill into later frames.
export function splitTextFrame(events: ClientAssistantMessageEvent[]) {
  const index = events.length - 1;
  const last = events[index];
  if (last?.type !== "text_delta" || last.delta.length <= 8) return;
  // Keep at most twelve extra frames even for a very large chunk.
  let cut = Math.max(8, last.delta.length - 12 * 8);
  if (last.delta.charCodeAt(cut - 1) >= 0xd800 && last.delta.charCodeAt(cut - 1) <= 0xdbff) cut++;
  if (cut === last.delta.length) return;
  events[index] = { ...last, delta: last.delta.slice(0, cut) };
  return { ...last, delta: last.delta.slice(cut) };
}

export interface StreamingState {
  isStreaming: boolean;
  streamingMessage: AssistantMessage | null;
  /**
   * The partial held when the event stream reconnected. It is not rendered: it
   * may have ended while events were lost. It only lends client-side thinking
   * timings to the server's re-sent snapshot of that same message.
   */
  reconnectedFrom?: AssistantMessage | null;
}

export type StreamAction =
  | { type: "start" }
  | { type: "resume" }
  | { type: "reconnect" }
  | { type: "snapshot"; message: AgentMessage }
  | { type: "delta"; event: ClientAssistantMessageEvent }
  | { type: "deltas"; events: ClientAssistantMessageEvent[] }
  | { type: "end" };

export const INITIAL_STREAMING_STATE: StreamingState = {
  isStreaming: false,
  streamingMessage: null,
};

function mutateContentBlock(
  content: AssistantContentBlock[],
  contentIndex: number,
  update: (current: AssistantContentBlock | undefined) => AssistantContentBlock | null,
): boolean {
  if (!Number.isInteger(contentIndex) || contentIndex < 0) return false;
  const nextBlock = update(content[contentIndex]);
  if (!nextBlock) return false;
  content[contentIndex] = nextBlock;
  return true;
}

function applyDeltaInPlace(
  content: AssistantContentBlock[],
  event: ClientAssistantMessageEvent,
): boolean {
  switch (event.type) {
    case "text_start":
      // pi-ai documents `partial` as a shared live response-so-far object, not an
      // event-time snapshot, and blocks as empty at their `*_start` until `*_delta`
      // grows them. By the time this start is consumed the shared object may already
      // carry the block's first chunk, so a start must reset the block: keeping the
      // snapshot renders that chunk twice until the authoritative `text_end`.
      return mutateContentBlock(content, event.contentIndex, () => ({ type: "text", text: "" }));
    case "text_delta":
      return mutateContentBlock(content, event.contentIndex, (current) => (
        current?.type === "text"
          ? { ...current, text: current.text + event.delta }
          : null
      ));
    case "text_end":
      return mutateContentBlock(content, event.contentIndex, (current) => ({
        ...(current?.type === "text" ? current : {}),
        type: "text",
        text: event.content,
      }));
    case "thinking_start": {
      if (!Number.isInteger(event.contentIndex) || event.contentIndex < 0) return false;
      const now = Date.now();
      for (let i = 0; i < content.length; i++) {
        const block = content[i];
        if (i !== event.contentIndex && block?.type === "thinking" && typeof block.endedAt !== "number") {
          content[i] = { ...block, endedAt: now };
        }
      }
      // Same shared-snapshot leak as text_start: reset so the first thinking chunk
      // is not appended on top of the text the snapshot already carried.
      content[event.contentIndex] = { type: "thinking", thinking: "", startedAt: now };
      return true;
    }
    case "thinking_delta":
      return mutateContentBlock(content, event.contentIndex, (current) => (
        current?.type === "thinking"
          ? { ...current, thinking: current.thinking + event.delta, startedAt: current.startedAt ?? Date.now() }
          : null
      ));
    case "thinking_end":
      return mutateContentBlock(content, event.contentIndex, (current) => ({
        ...(current?.type === "thinking" ? current : { startedAt: Date.now() }),
        type: "thinking",
        thinking: event.content,
        endedAt: Date.now(),
      }));
    case "toolcall_start":
      return mutateContentBlock(content, event.contentIndex, (current) => {
        if (current?.type === "toolCall") {
          return {
            ...current,
            toolCallId: event.id ?? current.toolCallId,
            toolName: event.toolName ?? current.toolName,
            // Same shared-snapshot leak: the deltas rebuild rawInput, so any
            // argument text the snapshot already carried would be duplicated.
            rawInput: "",
          };
        }
        if (typeof event.toolName !== "string") return null;
        return {
          type: "toolCall",
          toolCallId: event.id ?? "",
          toolName: event.toolName,
          input: {},
          rawInput: "",
        };
      });
    case "toolcall_delta":
      return mutateContentBlock(content, event.contentIndex, (current) => (
        // Without a raw baseline (a snapshot that had none) appending would leave a fragment:
        // keep the snapshot's parsed input until toolcall_end.
        current?.type === "toolCall" && current.rawInput !== undefined
          ? {
            ...current,
            toolCallId: event.id || current.toolCallId,
            toolName: event.toolName || current.toolName,
            rawInput: current.rawInput + event.delta,
          }
          : null
      ));
    case "toolcall_end":
      return mutateContentBlock(content, event.contentIndex, () => ({
        type: "toolCall",
        toolCallId: event.toolCall.id,
        toolName: event.toolCall.name,
        input: event.toolCall.arguments,
      }));
    default:
      return false;
  }
}

function applyDeltas(
  state: StreamingState,
  events: readonly ClientAssistantMessageEvent[],
): StreamingState {
  const message = state.streamingMessage;
  if (!message || events.length === 0) return state;
  const content = [...message.content];
  let mutated = false;
  for (const event of events) {
    if (applyDeltaInPlace(content, event)) mutated = true;
  }
  return mutated
    ? { isStreaming: true, streamingMessage: { ...message, content } }
    : state;
}

export function streamReducer(
  state: StreamingState,
  action: StreamAction,
): StreamingState {
  switch (action.type) {
    case "start":
      return { isStreaming: true, streamingMessage: null };
    case "resume":
      return { ...state, isStreaming: true };
    case "reconnect":
      return {
        isStreaming: true,
        streamingMessage: null,
        reconnectedFrom: state.streamingMessage ?? state.reconnectedFrom ?? null,
      };
    case "snapshot": {
      const message = normalizeStreamingToolCalls(action.message);
      if (message.role !== "assistant") return state;
      const timestamp = typeof message.timestamp === "number" ? message.timestamp : Date.now();
      const carried = state.reconnectedFrom;
      const prev = state.streamingMessage
        ?? (carried && typeof carried.timestamp === "number" && carried.timestamp === message.timestamp ? carried : null);
      const content = message.content.map((block, i) => {
        if (block.type !== "thinking") return block;
        const prevBlock = prev?.content[i];
        const startedAt = block.startedAt
          ?? (prevBlock?.type === "thinking" ? prevBlock.startedAt : undefined)
          ?? timestamp;
        const endedAt = block.endedAt ?? (prevBlock?.type === "thinking" ? prevBlock.endedAt : undefined);
        if (block.startedAt === startedAt && block.endedAt === endedAt) return block;
        return { ...block, startedAt, ...(typeof endedAt === "number" ? { endedAt } : {}) };
      });
      return {
        isStreaming: true,
        streamingMessage: { ...message, timestamp, content },
      };
    }
    case "delta":
      return applyDeltas(state, [action.event]);
    case "deltas":
      return applyDeltas(state, action.events);
    case "end":
      return INITIAL_STREAMING_STATE;
    default:
      return state;
  }
}

export function applyThinkingTimings(
  message: AssistantMessage,
  streamed: AssistantMessage | null | undefined,
  endedAt: number,
): AssistantMessage {
  if (!streamed) return message;
  let changed = false;
  const content = message.content.map((block, i) => {
    if (block.type !== "thinking") return block;
    const src = streamed.content[i];
    const startedAt = (src?.type === "thinking" ? src.startedAt : undefined) ?? block.startedAt ?? streamed.timestamp;
    const finishedAt = (src?.type === "thinking" ? src.endedAt : undefined) ?? block.endedAt ?? endedAt;
    if (block.startedAt === startedAt && block.endedAt === finishedAt) return block;
    changed = true;
    return {
      ...block,
      ...(typeof startedAt === "number" ? { startedAt } : {}),
      ...(typeof finishedAt === "number" ? { endedAt: finishedAt } : {}),
    } satisfies ThinkingContent;
  });
  return changed ? { ...message, content } : message;
}
