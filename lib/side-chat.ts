import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { isRecord } from "./model-config-validation";
import { splitQuotedPrompt } from "./quoted-selection";
import { PRESET_READ_ONLY } from "./tool-presets";
import { truncateText } from "./truncate-text";

/**
 * A side chat is a fork that asks aside about its parent. Two marks, both written by
 * forkSessionBranch():
 * - the header's `piWebSide` names the main session: it makes the copy a side chat
 *   (tool guard, cache key, a member of the main session's family) and is read by the
 *   session scanner from the first line, however long the chat grows;
 * - one hidden custom message of SIDE_CHAT_TYPE ends the copied history: it tells the
 *   model the main agent goes on without it, and places the chat's divider.
 * Nothing else about the copy changes: model, thinking level, system prompt and declared
 * tools stay the parent's, so the first request reuses the parent's prompt cache (a removed
 * tool or a changed thinking level rewrites the prefix on providers without
 * mid-conversation updates). The header is not part of the prompt.
 * The side chat's runtime rebuilds the prompt from disk, so a section that changed since the
 * parent started (context files are frozen by freezeProjectContext; skills are not) would
 * append a patch that rewrites the prefix the same way; sideChatToolGuard keeps such patches
 * out of the request.
 */
export const SIDE_CHAT_TYPE = "pi-web:side";

/** The only tools that run in a side chat; the rest stay declared and are refused when called. */
export const SIDE_CHAT_TOOLS: readonly string[] = PRESET_READ_ONLY;

export const SIDE_CHAT_BOUNDARY = `<side-chat>
The user opened a side chat at this point of the conversation. You are a separate instance answering it. The main agent was not interrupted: it keeps working on its own, the latest turns above may still be unfinished, and nothing said here reaches it. Do not continue or resume the main task, and do not describe yourself as interrupted.
Only read-only tools run here: those of ${SIDE_CHAT_TOOLS.join(", ")} that you have. If direct tools are hidden, use codemode for these reads only (no models API). Any other tool call is refused. Answer from the conversation so far, and use those tools only when the answer needs a file's current content.
</side-chat>`;

export const SIDE_CHAT_HEADER_KEY = "piWebSide";

export interface SideChatHeader {
  /** The main session's id; a side chat of a side chat keeps it, since it is the cache key both send. */
  parentSessionId: string;
}

/** The main session's id when a session header marks a side chat. */
export function sideChatParentId(header: unknown): string | undefined {
  const side = (header as Record<string, unknown> | null | undefined)?.[SIDE_CHAT_HEADER_KEY];
  const parentSessionId = (side as Partial<SideChatHeader> | null | undefined)?.parentSessionId;
  return typeof parentSessionId === "string" && parentSessionId ? parentSessionId : undefined;
}

/**
 * Side chats run read tools only. Nested codemode calls pass this hook too.
 * After the boundary, omit section-only patches and codemode's restricted description so the
 * provider sees the same prefix as the parent. Call-time policy still applies to every tool.
 */
export function sideChatToolGuard(pi: ExtensionAPI): void {
  pi.on("context_with_system", (event, ctx) => {
    if (!sideChatParentId(ctx.sessionManager.getHeader())) return;
    // A nested side chat inherits the outer chat's on-disk patches, not its filtered request.
    const boundary = event.messages.findIndex((m) => m.role === "custom" && m.customType === SIDE_CHAT_TYPE);
    if (boundary < 0) return;
    return {
      messages: event.messages.filter((m, i) => {
        if (i < boundary || m.role !== "system") return true;
        // Disabling models.* changes codemode's description. Keep the parent's declaration and order.
        const { toolsAdded: added = [], toolsRemoved: removed = [] } = m;
        if (added.length === 1 && removed.length === 1 && added[0].name === "codemode" && removed[0].name === "codemode") return false;
        return added.length + removed.length > 0;
      }),
    };
  });
  pi.on("tool_call", (event, ctx) => {
    if (SIDE_CHAT_TOOLS.includes(event.toolName)) return;
    if (!sideChatParentId(ctx.sessionManager.getHeader())) return;
    if (!event.parentToolCallId) {
      if (event.toolName === "codemode" && pi.getSettings().codemode?.mode === "only"
        && pi.getAllTools().some((tool) => tool.name === "codemode" && tool.sourceInfo.path === "builtin:codemode")) return;
      // Bridge mirrors are not script tools; check operational kind, never display titles.
      const input: Record<string, unknown> | undefined = isRecord(event.input) ? event.input : undefined;
      if (/^[a-z][a-z0-9]*_read$/.test(event.toolName)) return;
      if (/^[a-z][a-z0-9]*_tool$/.test(event.toolName) && typeof input?.kind === "string" && ["read", "search", "fetch"].includes(input.kind)) return;
    }
    return {
      block: true,
      reason: `${event.toolName} does not run in a side chat. Only ${SIDE_CHAT_TOOLS.join(", ")} run here: answer from the conversation.`,
    };
  });
}

const GRAPHEME_SEGMENTER = typeof Intl !== "undefined" && typeof Intl.Segmenter === "function"
  ? new Intl.Segmenter(undefined, { granularity: "grapheme" })
  : null;

function truncateGraphemes(text: string, maxUnits: number): string {
  if (!GRAPHEME_SEGMENTER) return truncateText(text, maxUnits);
  let out = "";
  for (const { segment } of GRAPHEME_SEGMENTER.segment(text)) {
    if (out.length + segment.length > maxUnits) break;
    out += segment;
  }
  return out;
}

/** `prefix` plus the question's first words, quotes left out (a quote's text is the same for every question). */
export function getSideChatName(prompt: string, prefix: string): string {
  const { quotes, message } = splitQuotedPrompt(prompt);
  const text = (message || quotes[0]?.text || "").replace(/\s+/g, " ").trim();
  return `${prefix}${text.length > 60 ? `${truncateGraphemes(text, 59).trimEnd()}…` : text}`;
}
