import type { AgentMessage } from "./types";

export type AgentPhase =
  | { kind: "waiting_model" }
  | { kind: "running_command" }
  /** label: the header text from the call's arguments (a catch-all's title); absent after a handshake. */
  | { kind: "running_tools"; tools: { id: string; name: string; label?: string }[] }
  | null;

/** Phase of a busy agent at SSE handshake; the server lists tools already executing. */
export function handshakePhase(runningTools: unknown): AgentPhase {
  const tools = runningTools as { id: string; name: string }[] | undefined;
  return tools && tools.length > 0 ? { kind: "running_tools", tools } : { kind: "waiting_model" };
}

export function hasTranscriptMessage(messages: AgentMessage[], message: AgentMessage): boolean {
  return typeof message.timestamp === "number"
    && messages.some((existing) => existing.role === message.role
      && existing.timestamp === message.timestamp
      // Parallel tool results share one timestamp; only the call id tells them apart.
      && (existing.role !== "toolResult" || existing.toolCallId === (message as typeof existing).toolCallId));
}

export function hasSameTranscriptIdentity(messages: AgentMessage[], message: AgentMessage): boolean {
  if (typeof message.timestamp !== "number") return false;
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const existing = messages[i];
    if (existing.role === message.role && existing.timestamp === message.timestamp) return true;
  }
  return false;
}

/** Deduplicate and bound pane-local notice IDs (returns false if already seen). */
export function recordShownNoticeId(shown: Set<string>, id: string, limit = 200): boolean {
  if (shown.has(id)) return false;
  shown.add(id);
  if (shown.size > limit) shown.delete(shown.values().next().value!);
  return true;
}
