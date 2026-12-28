/**
 * Tool-name predicates shared by the chat views.
 *
 * Pi's built-in names are plain `write` / `edit`, but MCP servers expose the
 * same operations under prefixed or namespaced names, so each predicate also
 * accepts the common decorated forms.
 */

import type { Translate } from "./i18n/types";
import type { ToolResultMessage } from "./types";

export function isWriteToolName(toolName: string): boolean {
  const name = toolName.toLowerCase();
  return name === "write" ||
    name.startsWith("write_") ||
    name.endsWith(".write") ||
    name.endsWith("_write");
}

export function isEditToolName(toolName: string): boolean {
  const name = toolName.toLowerCase();
  return name === "edit" ||
    name.startsWith("edit_") ||
    name.endsWith(".edit") ||
    name.endsWith("_edit") ||
    name.includes("str_replace") ||
    name.includes("replace_editor");
}

/**
 * Codex-style patch tools write files too, and their input is the patch itself
 * rather than a `file_path` argument, so callers must read the patch instead.
 * Matches the bare name and the common MCP-decorated forms.
 */
export function isApplyPatchToolName(toolName: string): boolean {
  const name = toolName.toLowerCase();
  return name === "apply_patch" ||
    name.endsWith(".apply_patch") ||
    name.endsWith("/apply_patch") ||
    name.endsWith("_apply_patch");
}

/** Pi names MCP tools `mcp__<server>__<tool>`; show them as `server/tool` like the TUI. */
export function displayToolName(toolName: string): string {
  const match = /^mcp__([A-Za-z0-9_-]+?)__(.+)$/.exec(toolName);
  return match ? `${match[1]}/${match[2]}` : toolName;
}

const MIRRORED_BUILTINS = new Set(["bash", "read", "edit", "write"]);
// ACP tool kinds → the closest built-in glyph (ToolIcon matches "search"/"fetch"/"mcp__" itself).
const ACP_KIND_AS: Record<string, string> = { read: "read", edit: "edit", delete: "edit", move: "edit", search: "search", fetch: "fetch", execute: "bash", mcp: "mcp__agy" };
const WEB_SEARCH_TITLE_KINDS = new Set(["search", "fetch"]);

const MOVE_TARGET_KEYS = ["destination", "Destination", "DestinationPath", "TargetPath", "NewPath", "newPath", "to", "To", "file_path", "path", "Path", "AbsolutePath"] as const;
const DELETE_TARGET_KEYS = ["file_path", "path", "Path", "AbsolutePath", "TargetFile"] as const;

/** A bridge's catch-all tool (`<source>_tool`), which names its action in its arguments. */
const BRIDGE_TOOL = /^[a-z][a-z0-9]*_tool$/;

/** Target path for a catch-all bridge (`*_tool`) move or delete call; supports both normalized and legacy keys. */
export function bridgeMutationPath(toolName: string, input: Record<string, unknown> | undefined): string | null {
  if (!input || !BRIDGE_TOOL.test(toolName)) return null;
  const kind = input.kind;
  const keys = kind === "move" ? MOVE_TARGET_KEYS : kind === "delete" ? DELETE_TARGET_KEYS : null;
  if (!keys) return null;
  for (const key of keys) {
    const value = input[key];
    if (typeof value === "string" && value.trim()) return value;
  }
  return null;
}

/** Extract query from legacy agy `search_web` titles (`"\"...\" on Web"`). */
export function extractAgyWebSearchQuery(title: unknown): string | null {
  if (typeof title !== "string") return null;
  const match = /^"([\s\S]+)"\s+on Web$/.exec(title.trim());
  if (!match) return null;
  const raw = match[1];
  try {
    const parsed = JSON.parse(`"${raw}"`);
    return typeof parsed === "string" && parsed.trim() ? parsed : null;
  } catch {
    const fallback = raw.replace(/\\"/g, "\"");
    return fallback.trim() ? fallback : null;
  }
}

/** Normalize legacy agy external MCP titles (`Run mcp_<server>[_<hex>]_<tool>`) to `server/tool`. */
function normalizeAgyMcpTitle(title: string): string | null {
  const trimmed = title.trim();
  const hashed = /^(?:(?:Run|Running)\s+)?mcp_([A-Za-z0-9_-]+?)_[0-9a-f]{8,16}_(.+)$/.exec(trimmed);
  if (hashed) return hashed[1] === "pi" ? null : `${hashed[1]}/${hashed[2]}`;
  const plain = /^(?:(?:Run|Running)\s+)?mcp_([A-Za-z0-9-]+?)_(.+)$/.exec(trimmed);
  if (!plain || plain[1] === "pi") return null;
  return `${plain[1]}/${plain[2]}`;
}

type ToolOutcome = Pick<ToolResultMessage, "details" | "isError">;

function agyDetails(result?: ToolOutcome) {
  return (result?.details as { agy?: { name?: string; status?: string } } | undefined)?.agy;
}

/** A completed invoke_subagent call acknowledges dispatch, not completion of the child. */
export function isAgyDelegation(toolName: string, result?: ToolOutcome): boolean {
  const agy = agyDetails(result);
  return toolName === "agy_tool" && !result?.isError && agy?.name === "invoke_subagent" && agy.status === "completed";
}

export function agyDelegationLabel(
  toolName: string,
  title: unknown,
  result: ToolOutcome | undefined,
  t: Translate,
): string | null {
  if (toolName !== "agy_tool") return null;
  // Before the result arrives, the mirror call identifies delegation by its title.
  const prefix = "agy subagent: ";
  const hasTitle = typeof title === "string" && title.startsWith(prefix);
  const name = agyDetails(result)?.name;
  if (name ? name !== "invoke_subagent" : !hasTitle) return null;
  const role = hasTitle ? title.slice(prefix.length).trim() : "";
  const acknowledged = isAgyDelegation(toolName, result);
  if (!role || role === "task") {
    return t(acknowledged ? "subagent.agyDelegatedUnknown" : "subagent.agyDelegation");
  }
  return t(acknowledged ? "subagent.agyDelegated" : "subagent.agyDelegationRole", { role });
}

export interface ToolPresentation {
  label: string;
  /** Namespace shown as a tag, e.g. the agent a bridge extension replays. */
  source?: string;
  /** Name to pick the icon and activity category by: the built-in it stands for, else the tool name. */
  as: string;
}

/**
 * Bridge extensions replay another agent's actions as `<source>_<builtin>` tools with the
 * built-in's arguments (pi forbids reusing a built-in name): show those as the built-in,
 * tagged with the source. A `<source>_tool` catch-all shows its `title`; an ACP `kind` picks the icon.
 */
export function toolPresentation(toolName: string, input?: Record<string, unknown>): ToolPresentation {
  const match = /^([a-z][a-z0-9]*)_([a-z]+)$/.exec(toolName);
  if (match && MIRRORED_BUILTINS.has(match[2])) return { label: match[2], source: match[1], as: match[2] };
  if (match?.[2] === "tool" && typeof input?.title === "string" && input.title.trim()) {
    const title = input.title.trim();
    const kind = typeof input.kind === "string" ? input.kind : undefined;
    // Never let a search-shaped title disguise an unknown or mutating ACP kind as a read-only fetch.
    if (kind && WEB_SEARCH_TITLE_KINDS.has(kind) && extractAgyWebSearchQuery(title) !== null) {
      return { label: "web_search", source: match[1], as: "fetch" };
    }
    const mcp = normalizeAgyMcpTitle(title);
    if (mcp) {
      return { label: mcp, source: match[1], as: "mcp__agy" };
    }
    return { label: input.title, source: match[1], as: ACP_KIND_AS[String(input.kind)] ?? toolName };
  }
  return { label: displayToolName(toolName), as: toolName };
}

/** The arguments toolPresentation() reads, for sending a call without the rest. */
export function toolPresentationInput(toolName: string, input?: Record<string, unknown>): Record<string, unknown> | undefined {
  return BRIDGE_TOOL.test(toolName) ? { title: input?.title, kind: input?.kind } : undefined;
}
