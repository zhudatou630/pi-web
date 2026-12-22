import type { AgentMessage, ToolResultMessage } from "./types";

/** Hidden message telling the model how a command it left running is doing (lib/bash-supervision.ts). */
export const BASH_STATUS_TYPE = "pi-web:bash-status";

/** How a command ended after its bash call had already returned; shown on that call's card. */
export interface BashEnding {
  toolCallId: string;
  text: string;
  isError: boolean;
  durationMs: number;
}

/** Live state of one supervised command for the browser. */
export type BashCommandEvent = { type: "bash_command"; toolCallId: string } & (
  | { state: "running"; toolName: string; elapsedMs: number; silentMs: number; /** Set once the bash call has returned. */ output?: string }
  | { state: "ended"; /** Set when the bash call had returned; otherwise its own result says it. */ ending?: BashEnding }
);

/** The browser's view of it, on its own monotonic clock. */
export interface BashCommandView {
  running: boolean;
  toolName?: string;
  startedAt: number;
  lastOutputAt: number;
  /** Replaces the hand-back text the bash call returned. */
  shown?: { text: string; isError: boolean; durationMs?: number };
}
export type BashCommandViews = ReadonlyMap<string, BashCommandView>;
export const NO_BASH_COMMANDS: BashCommandViews = new Map();

export function applyBashCommandEvent(views: BashCommandViews, event: BashCommandEvent, now: number): BashCommandViews {
  const next = new Map(views);
  if (event.state === "running") {
    next.set(event.toolCallId, {
      running: true, toolName: event.toolName, startedAt: now - event.elapsedMs, lastOutputAt: now - event.silentMs,
      ...(event.output === undefined ? {} : { shown: { text: event.output, isError: false } }),
    });
  } else if (event.ending) {
    next.set(event.toolCallId, { running: false, startedAt: now, lastOutputAt: now, shown: event.ending });
  } else next.delete(event.toolCallId);
  return next;
}

function showOutput(result: ToolResultMessage, { text, isError, durationMs }: NonNullable<BashCommandView["shown"]>): ToolResultMessage {
  return { ...result, content: [{ type: "text", text }], details: undefined, isError, durationMs };
}

/** Puts live commands over the hand-back results they left in the transcript. */
export function withBashCommands(results: Map<string, ToolResultMessage>, views: BashCommandViews): Map<string, ToolResultMessage> {
  const next = new Map(results);
  for (const [id, { shown }] of views) {
    const result = shown && results.get(id);
    if (result) next.set(id, showOutput(result, shown));
  }
  return next;
}

/** Tool results by call id. A command that outlived its call shows its ending, not the hand-back. */
export function collectToolResults(messages: readonly AgentMessage[]): Map<string, ToolResultMessage> {
  const map = new Map<string, ToolResultMessage>();
  for (const message of messages) {
    if (message.role === "toolResult") map.set(message.toolCallId, message);
    if (message.role !== "custom" || message.customType !== BASH_STATUS_TYPE) continue;
    for (const ending of (message.details as { ended?: BashEnding[] } | undefined)?.ended ?? []) {
      const handedBack = map.get(ending.toolCallId);
      if (handedBack) map.set(ending.toolCallId, showOutput(handedBack, ending));
    }
  }
  return map;
}
