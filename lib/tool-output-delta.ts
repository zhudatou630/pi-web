import type { AgentEventLike } from "./agent-event-wire";

/**
 * A running tool's output on the event stream (`?outputDeltas=1`), as what changed since the last
 * update: each `tool_execution_update` holds the whole output tail, of which a line or two is new.
 * The new output is `[start, end)` of the last one the page has, then `append`.
 */
export interface ToolOutputDelta {
  start: number;
  end: number;
  append: string;
}

/** Long enough that ordinary output has it once; a window that kept less is sent whole. */
const PROBE_CHARS = 256;
/** Output that repeats itself (a progress line) has the probe in many places. */
const MAX_PROBES = 16;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function commonLength(previous: string, start: number, next: string): number {
  const limit = Math.min(previous.length - start, next.length);
  let length = 0;
  while (length < limit && previous.charCodeAt(start + length) === next.charCodeAt(length)) length += 1;
  return length;
}

/** `next` out of `previous`, or null when that would save less than half of it. */
export function toolOutputDelta(previous: string, next: string): ToolOutputDelta | null {
  // Output grows at its end and is cut at its start, so `next` begins somewhere in `previous`.
  const probe = next.slice(0, PROBE_CHARS);
  let start = 0;
  let length = commonLength(previous, 0, next);
  for (let tries = 0, at = 0; tries < MAX_PROBES && start + length < previous.length; tries += 1) {
    at = previous.indexOf(probe, at + 1);
    if (at === -1) break;
    const found = commonLength(previous, at, next);
    if (found > length) {
      start = at;
      length = found;
    }
  }
  return length * 2 > next.length ? { start, end: start + length, append: next.slice(length) } : null;
}

/** The text of a partial result that is one plain text block and no more. */
function outputText(partialResult: unknown): string | null {
  if (!isRecord(partialResult) || !Array.isArray(partialResult.content) || partialResult.content.length !== 1) return null;
  const block: unknown = partialResult.content[0];
  return isRecord(block) && block.type === "text" && typeof block.text === "string" && Object.keys(block).length === 2
    ? block.text
    : null;
}

/** The output each running tool has reached on one connection. Both ends keep one, in step. */
class ToolOutputs {
  protected readonly texts = new Map<unknown, string>();

  /** Records an event both ends now have. */
  note(event: AgentEventLike): void {
    if (event.type === "tool_execution_update") {
      const text = outputText(event.partialResult);
      if (text === null) this.texts.delete(event.toolCallId);
      else this.texts.set(event.toolCallId, text);
    } else if (event.type === "tool_execution_end") {
      this.texts.delete(event.toolCallId);
    } else if (event.type === "agent_end") {
      this.texts.clear();
    }
  }
}

export class ToolOutputEncoder extends ToolOutputs {
  /** The event as it goes out. Call `note()` with the original only once it was really queued. */
  encode(event: AgentEventLike): AgentEventLike {
    if (event.type !== "tool_execution_update") return event;
    const previous = this.texts.get(event.toolCallId);
    const text = outputText(event.partialResult);
    const outputDelta = previous === undefined || text === null ? null : toolOutputDelta(previous, text);
    return outputDelta ? { ...event, partialResult: { ...(event.partialResult as object), content: [] }, outputDelta } : event;
  }
}

export class ToolOutputDecoder extends ToolOutputs {
  /** The event with its whole output back; null for a change to an output this stream never sent. */
  decode(event: AgentEventLike): AgentEventLike | null {
    let decoded = event;
    if (event.type === "tool_execution_update" && event.outputDelta) {
      const { outputDelta, ...update } = event;
      const { start, end, append } = outputDelta as ToolOutputDelta;
      const previous = this.texts.get(event.toolCallId);
      if (previous === undefined) return null;
      const content = [{ type: "text", text: previous.slice(start, end) + append }];
      decoded = { ...update, type: event.type, partialResult: { ...(event.partialResult as object), content } };
    }
    this.note(decoded);
    return decoded;
  }
}
