import type { Nodes } from "mdast";
import { fromMarkdown } from "mdast-util-from-markdown";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import { resolveLocalFilePath } from "./file-links";
import { normalizeLocalFileLinks } from "./markdown";
import { hasParentDirectorySegment } from "./path-security";
import type { SUBAGENT_CONTROL_TOOL_NAMES } from "./subagents";
import type { SessionEntry, ToolResultMessage } from "./types";

// Type-only SDK-heavy import: keep this module independently importable.
const SUBAGENT_TOOL_NAMES: ReadonlyArray<typeof SUBAGENT_CONTROL_TOOL_NAMES[number]> = [
  "Agent", "get_subagent_result", "steer_subagent", "abort_subagent",
];
// Keep aligned with pi's coding tools in rpc-manager.ts.
const CODING_TOOL_NAMES = new Set<string>(["read", "bash", "powershell", "edit", "write", "grep", "find", "ls"]);
const TOOL_PATH_KEYS = new Set(["path", "file_path", "source", "destination"]);
const PATH_REPORTING_TOOL_NAMES = new Set<string>([...CODING_TOOL_NAMES, ...SUBAGENT_TOOL_NAMES]);

const SESSION_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function isValidSessionId(sessionId: string | null): sessionId is string {
  return !!sessionId && SESSION_ID_RE.test(sessionId);
}

// Most text with a "%" is not URL-encoded; a stray one would make decodeURIComponent throw.
const STRAY_PERCENT_RE = /%(?![0-9A-Fa-f]{2})/;

function safeDecode(value: string): string {
  if (!value.includes("%") || STRAY_PERCENT_RE.test(value)) return value;
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

function normalizeSlashes(value: string): string {
  return value.includes("\\") ? value.replace(/\\/g, "/") : value;
}

function referenceTargets(filePath: string, home?: string): string[] {
  const target = filePath.startsWith("/") ? filePath : normalizeSlashes(filePath);
  const targets = target.startsWith("/") ? [target, `file://${target}`, `sandbox:${target}`] : [target];
  if (home) {
    const prefix = normalizeSlashes(home) + "/";
    const inHome = /^[A-Za-z]:/.test(prefix)
      ? target.toLowerCase().startsWith(prefix.toLowerCase())
      : target.startsWith(prefix);
    if (inHome) targets.push("~/" + target.slice(prefix.length));
  }
  return targets;
}

const lineSuffix = /:\d+(?::\d+)?(?:-\d+(?::\d+)?)?$/;

function matchesFilePath(path: string, target: string, home?: string): boolean {
  if (!target.startsWith("/")) path = normalizeSlashes(path);
  return !hasParentDirectorySegment(path) && resolveLocalFilePath(path, undefined, home) === target;
}

function containsExactPathReference(text: string, targets: string[], home?: string): boolean {
  const target = targets[0];
  if (!target.startsWith("/")) text = normalizeSlashes(text);
  if (!text.includes("%") && !text.includes(target.slice(target.lastIndexOf("/") + 1))) return false;

  function matchesPlain(value: string): boolean {
    const decode = !STRAY_PERCENT_RE.test(value);
    // Spaces belong to the filename unless another explicit path starts.
    for (const token of value.split(/[\r\n]|[ \t](?=[`"']?(?:~|file:\/\/|sandbox:|[a-zA-Z]:)?\/)/)) {
      const part = token.replace(/^([`"'])(.*)\1$/, "$2");
      const path = part.replace(lineSuffix, "");
      if (targets.includes(part) || targets.includes(path)) return true;
      if (decode && part.includes("%") && targets.includes(safeDecode(path))) return true;
    }
    return false;
  }

  function matchesNode(node: Nodes): boolean {
    // Never rescan a destination as prose after decoding it.
    if ("url" in node) {
      const path = safeDecode(node.url.split(/[?#]/, 1)[0]).replace(lineSuffix, "");
      return matchesFilePath(path.replace(/^(?:file:\/\/|sandbox:)(?=\/)/, ""), target, home);
    }
    if ("children" in node) return node.children.some(matchesNode);
    return "value" in node && matchesPlain(node.value);
  }

  return text.includes("](") || text.includes("]:") ? matchesNode(fromMarkdown(normalizeLocalFileLinks(text))) : matchesPlain(text);
}

type References = { text: string[]; paths: string[] };

function collectStrings(value: unknown, out: References): void {
  if (typeof value === "string") {
    out.text.push(value);
    return;
  }
  if (!value || typeof value !== "object") return;
  if (Array.isArray(value)) {
    for (const item of value) collectStrings(item, out);
    return;
  }
  for (const [key, item] of Object.entries(value)) {
    // Tool paths are literal filenames, not Markdown or source locations.
    if (typeof item === "string" && TOOL_PATH_KEYS.has(key)) out.paths.push(item);
    else collectStrings(item, out);
  }
}

function recordField(value: unknown, key: string): unknown {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)[key]
    : undefined;
}

// Non-coding results relay remote-controlled text. Only the output file and
// arguments of nested coding calls (ctx.executeTool) describe local operations.
function collectUntrustedToolResultStrings(message: ToolResultMessage, out: References): void {
  const fullOutputPath = recordField(message.details, "fullOutputPath");
  if (typeof fullOutputPath === "string") out.paths.push(fullOutputPath);
  const nestedCalls = recordField(message.nestedCalls, "calls");
  if (!Array.isArray(nestedCalls)) return;
  for (const call of nestedCalls) {
    const name = recordField(call, "name");
    if (typeof name === "string" && CODING_TOOL_NAMES.has(name)) {
      collectStrings(recordField(call, "arguments"), out);
    }
  }
}

// A streaming assistant message has no session entry metadata yet.
type ReferenceEntry = SessionEntry | { type: "message"; message: AssistantMessage };

function collectEntryStrings(entry: ReferenceEntry, out: References): void {
  if (entry.type === "custom" && entry.customType === "codemode-store") return;
  if (entry.type === "context_edit") return;
  if (entry.type === "message") {
    const { message } = entry;
    // System prompts include schemas; they are not user-visible file references.
    if (message.role === "system") return;
    if (message.role === "toolResult" && !PATH_REPORTING_TOOL_NAMES.has(message.toolName ?? "")) {
      collectUntrustedToolResultStrings(message, out);
      return;
    }
  }
  collectStrings(entry, out);
}

export function isFilePathReferencedByEntries(filePath: string, entries: ReferenceEntry[], home?: string): boolean {
  const targets = referenceTargets(filePath, home);
  for (const entry of entries) {
    const refs: References = { text: [], paths: [] };
    collectEntryStrings(entry, refs);
    if (refs.paths.some((path) => matchesFilePath(path, targets[0], home))) return true;
    if (refs.text.some((text) => containsExactPathReference(text, targets, home))) return true;
  }
  return false;
}

export function isBashOutputPathReferencedByEntries(filePath: string, entries: SessionEntry[]): boolean {
  return entries.some((entry) => (
    entry.type === "message"
    && entry.message.role === "bashExecution"
    && entry.message.fullOutputPath === filePath
  ));
}
