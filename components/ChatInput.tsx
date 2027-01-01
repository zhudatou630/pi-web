"use client";

import type { MessageKey, Translate } from "@/lib/i18n/types";
import { Icon } from "./Icons";
import React, { memo, useRef, useState, useCallback, useEffect, useId, useLayoutEffect, useImperativeHandle, useMemo, useSyncExternalStore, forwardRef, KeyboardEvent } from "react";
import type { AutocompleteItem } from "@earendil-works/pi-tui";
import type { BuiltinSlashCommandResult, CompactResultInfo, QueuedMessages, SlashCommandInfo } from "@/hooks/useAgentSession";
import type { SkillsResponse } from "@/lib/api-types";
import type { TextContent, UserMessage } from "@/lib/types";
import {
  clearDraft,
  exceedsAttachedImageSendLimit,
  getDraft,
  holdIssuedCommand,
  mergeRestoredSubmissionDraft,
  mergeRestoredSubmissionText,
  rekeyDraft as rekeyStoredDraft,
  setDraft,
  type ChatDraftImage,
} from "@/lib/draft-store";
import {
  MAX_ATTACHED_IMAGE_BYTES,
  MAX_ATTACHED_IMAGES,
  isBase64ImageWithinLimits,
  type AttachedImage,
  type Base64ImageAttachment,
} from "@/lib/image-attachments";
import {
  AT_RESULT_LIMIT, atReplaceEnd, buildEntriesFromFiles, buildAtInsertText, buildFileAtMentionsText, filterFileEntries, narrowPathListing, nextAtQuery,
  type AtQueryMatch, type FileIndexEntry, type PathListingResponse,
} from "@/lib/file-fuzzy";
import { isOutsideCwdPathQuery, lastPathSeparator, splitAtPath } from "@/lib/at-path";
import { useDebouncedQuery } from "@/hooks/useDebouncedQuery";
import { getMarkdownListContinuation } from "@/lib/markdown-list-continuation";
import { buildQuotedPrompt, joinQuotedDraft, splitQuotedPrompt, trimQuoteText, type Quote } from "@/lib/quoted-selection";
import { buildSkillPrompt, joinSkillDraft, splitSkillPrefix } from "@/lib/slash-display";
import { SvgFrame } from "./Icons";
import { MenuCheck } from "./MenuCheck";
import { ConfigButton } from "./SettingsUi";
import { QuoteCard } from "./QuoteCard";
import { ImageMentionChip } from "./GeneratedImageResult";
import { ImageAttachmentStrip } from "./ImageAttachmentStrip";
import { FolderIcon, getFileIcon } from "./FileIcons";
import { ChatWidthResizeHandles } from "./ChatWidthResizeHandles";
import { useIsMobile } from "@/hooks/useIsMobile";
import { useNotes } from "@/hooks/useNotes";
import { groupNotesByTag, noteTitle } from "@/lib/note-text";
import { useI18n } from "@/hooks/useI18n";
import { useChatAppearance } from "@/hooks/useChatAppearance";
import { CONFIGURED_TOOL_PRESET, type ToolPreset } from "@/lib/tool-presets";
import { formatTokensK } from "@/lib/token-display";
import { effectiveSendKey, getStoredSendKey, type SendKey } from "@/lib/send-key-preference";
import { computeFlyoutStyle, FLYOUT_CLOSE_DELAY_MS, hasFinePointer, isMousePointer, rectOf, type MenuRect } from "@/lib/menu-flyout";
import { ModelSelector, type ModelSelectorOption, type ModelSelectorThinking } from "./ModelSelector";
import { formatModelTiming, type ModelTiming } from "@/lib/model-timing";


interface Props {
  isEditing?: boolean;
  onSend: (message: string, images?: AttachedImage[]) => void;
  /** Opens the direct image dialog; attached images are offered as its sources. */
  onOpenImageGeneration?: (sourceImages: Base64ImageAttachment[]) => void;
  onAbort: () => void;
  onSteer?: (message: string, images?: AttachedImage[]) => void;
  onFollowUp?: (message: string, images?: AttachedImage[]) => void;
  onPromptWithStreamingBehavior?: (message: string, behavior: "steer" | "followUp", images?: AttachedImage[]) => void;
  isStreaming: boolean;
  /** Keep a session inspectable while preventing it from accepting new input. */
  disabled?: boolean;
  /** Text-only composer without the session controls or outer spacing. */
  compact?: boolean;
  model?: { provider: string; modelId: string } | null;
  isAutoModelSelection?: boolean;
  modelNames?: Record<string, string>;
  modelList?: { id: string; name: string; provider: string; input?: string[]; modelOrder?: number }[];
  /** Every available model while `enabledModels` narrows `modelList`: covers a current model outside it. */
  allModelList?: { id: string; name: string; provider: string; input?: string[]; modelOrder?: number }[] | null;
  providerNames?: Record<string, string>;
  missingCwd?: string | null;
  onForkMissingCwd?: () => void;
  modelError?: string | null;
  /** Diagnostics from resolving `enabledModels`, e.g. a pattern that matched nothing. */
  modelScopeWarnings?: string[];
  onModelChange?: (provider: string, modelId: string) => void;
  modelSwitching?: boolean;
  onCompact?: () => void;
  onAbortCompaction?: () => void;
  isCompacting?: boolean;
  compactError?: string | null;
  onDismissCompactError?: () => void;
  compactResult?: CompactResultInfo | null;
  contextUsage?: { percent: number | null; contextWindow: number; tokens: number | null } | null;
  cacheHitRate?: number | null;
  /** Session spend; shown beside context when the window has stats. */
  sessionCost?: number | null;
  modelTiming?: ModelTiming | null;
  onOpenSessionStats?: () => void;
  /** The usage panel this pill opens is showing. */
  statsOpen?: boolean;
  toolPreset?: ToolPreset;
  onToolPresetChange?: (preset: ToolPreset) => void;
  /** Thinking effort, chosen in the model menu. */
  modelThinking?: ModelSelectorThinking;
  retryInfo?: { attempt: number; maxAttempts: number; errorMessage?: string } | null;
  /** The page came back and its event stream has not answered yet. */
  reconnecting?: boolean;
  queuedMessages?: QueuedMessages | null;
  extensionUiOpen?: boolean;
  extensionUiWaiting?: boolean;
  /** An extension's question is unanswered: nothing is sent past it. */
  questionWaiting?: boolean;
  /** PageUp (-1) and PageDown (1) scroll the transcript of this pane. */
  onPageTranscript?: (step: -1 | 1) => void;
  /** What needs you, docked above the composer at its width: extension dialogs, the run error. */
  attention?: React.ReactNode;
  inputHistory?: string[];
  onRecallQueue?: () => void;
  slashCommands?: SlashCommandInfo[];
  slashCommandsLoading?: boolean;
  onLoadSlashCommands?: () => Promise<SlashCommandInfo[]> | SlashCommandInfo[];
  onLoadArgumentCompletions?: (name: string, prefix: string, signal: AbortSignal) => Promise<AutocompleteItem[] | null>;
  onBuiltinCommand?: (message: string) => Promise<BuiltinSlashCommandResult>;
  onAudioUnlock?: () => void;
  draftKey?: string;
  onDraftChange?: (draftKey: string, value: string, imageCount: number) => void;
  draftPersistenceWarning?: boolean;
  /** Session working directory — enables the @ file autocomplete menu */
  cwd?: string | null;
  /** Files picked with the attach button or pasted, handled like files dropped onto the chat. */
  onAttachFiles?: (files: File[]) => void;
}

export interface ChatInputHandle {
  focus: () => void;
  insertText: (text: string) => void;
  setText: (text: string) => void;
  pasteText: (text: string) => void;
  insertIfEmpty: (text: string) => void;
  addQuote: (quote: Quote) => void;
  replaceMessage: (message: UserMessage, accept: () => boolean) => Promise<boolean>;
  prependText: (text: string) => void;
  addImages: (files: File[]) => void;
  clearDraftInput: () => void;
  rekeyDraft: (previousKey: string, nextKey: string) => void;
  restoreSubmission: (text: string, images?: ChatDraftImage[], targetDraftKey?: string) => void;
  mentionImage: (path: string) => void;
  removeAttachedImage: (data: string) => void;
}

// "configured" sends no override, so the session follows settings.json defaultTools.
const TOOL_PRESETS = ["configured", "chat-only", "read-only", "default", "full"] as const;
type ToolPresetLabel = typeof TOOL_PRESETS[number];
// The ids above stay as the toolbar's lowercase state label (docs/ui.md); menu rows show these.
const TOOL_PRESET_NAME_KEYS: Record<ToolPresetLabel, MessageKey> = {
  configured: "chat.toolPresetConfigured",
  "chat-only": "chat.chatOnly",
  "read-only": "chat.toolPresetReadOnly",
  default: "chat.toolPresetDefault",
  full: "chat.toolPresetFull",
};
const TOOL_PRESET_MAP: Record<ToolPresetLabel, ToolPreset> = {
  configured: CONFIGURED_TOOL_PRESET,
  "chat-only": "none",
  "read-only": "read-only",
  default: "default",
  full: "full",
};
const COMPOSITION_END_ENTER_GRACE_MS = 100;
const COMPOSER_MAX_HEIGHT = 200;
const TEXT_COLLATOR = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" });
const ANCHORED_MENU_GAP = 8;

/** Room between a menu's anchored edge and the visible edge it grows toward. */
export function getAnchoredMenuMaxHeight(bottom: number, top: number, gap = ANCHORED_MENU_GAP): number {
  return Math.max(0, Math.floor(bottom - top - gap));
}

function getVisibleBounds(element: HTMLElement): { top: number; bottom: number } {
  const viewport = window.visualViewport;
  let visibleTop = viewport?.offsetTop ?? 0;
  let visibleBottom = visibleTop + (viewport?.height ?? window.innerHeight);

  for (let parent = element.parentElement; parent; parent = parent.parentElement) {
    const overflowY = window.getComputedStyle(parent).overflowY;
    if (overflowY === "auto" || overflowY === "scroll" || overflowY === "hidden" || overflowY === "clip") {
      const top = parent.getBoundingClientRect().top + parent.clientTop;
      visibleTop = Math.max(visibleTop, top);
      visibleBottom = Math.min(visibleBottom, top + parent.clientHeight);
    }
  }

  return { top: visibleTop, bottom: visibleBottom };
}

// Native edits scroll themselves; programmatic caret-at-end edits need an explicit reveal.
export function scrollTextareaCaretIntoView(textarea: HTMLTextAreaElement): void {
  if (textarea.selectionStart === textarea.value.length && textarea.selectionEnd === textarea.value.length) {
    textarea.scrollTop = textarea.scrollHeight;
  }
}

// Native replacement participates in undo. Engines that refuse execCommand
// still insert the text; only that fallback lacks a native undo entry.
export function replaceTextareaRange(
  textarea: HTMLTextAreaElement, start: number, end: number, text: string, cursorOffset = text.length,
): void {
  textarea.focus();
  textarea.setSelectionRange(start, end);
  let inserted = false;
  try {
    inserted = document.execCommand(text ? "insertText" : "delete", false, text);
  } catch { /* Unsupported engine: use the plain edit below. */ }
  if (!inserted) {
    textarea.setRangeText(text, start, end, "end");
    textarea.dispatchEvent(new Event("input", { bubbles: true }));
  }
  textarea.setSelectionRange(start + cursorOffset, start + cursorOffset);
  scrollTextareaCaretIntoView(textarea);
}

function isPlainAddress(label: string, href: string): boolean {
  if (label === href || href === `mailto:${label}`) return true;
  try {
    return new URL(label).href === new URL(href).href;
  } catch {
    return false;
  }
}

export function replaceLinksWithMarkdown(
  text: string,
  links: Iterable<{ label: string; href: string; occurrence: number }>,
): string | null {
  let result = "";
  let searchFrom = 0;
  let replaced = false;

  for (const { label, href, occurrence } of links) {
    if (!label || !href || isPlainAddress(label, href)) continue;
    let index = 0;
    for (let match = 0; match <= occurrence; match++) {
      index = text.indexOf(label, match ? index + label.length : 0);
      if (index < 0) break;
    }
    if (index < searchFrom) continue;
    const escapedLabel = label.replace(/([\\[\]])/g, "\\$1");
    const escapedHref = href.replace(/([\\()])/g, "\\$1");
    result += `${text.slice(searchFrom, index)}[${escapedLabel}](${escapedHref})`;
    searchFrom = index + label.length;
    replaced = true;
  }

  return replaced ? result + text.slice(searchFrom) : null;
}

export function subscribeMenuMaxHeight(
  menu: HTMLElement,
  onChange: (height: number) => void,
  placement: "above" | "below" = "above",
): () => void {
  let frameId: number | null = null;
  const update = () => {
    frameId = null;
    const rect = menu.getBoundingClientRect();
    const visible = getVisibleBounds(menu);
    onChange(placement === "above"
      ? getAnchoredMenuMaxHeight(rect.bottom, visible.top)
      : getAnchoredMenuMaxHeight(visible.bottom, rect.top));
  };
  const scheduleUpdate = () => {
    if (frameId !== null) cancelAnimationFrame(frameId);
    frameId = requestAnimationFrame(update);
  };

  update();
  const parent = menu.parentElement;
  const layoutContainer = parent?.parentElement;
  const anchorObserver = typeof ResizeObserver === "undefined" || !parent
    ? null
    : new ResizeObserver(scheduleUpdate);
  if (parent) anchorObserver?.observe(parent);
  if (layoutContainer) anchorObserver?.observe(layoutContainer);
  const viewport = window.visualViewport;
  viewport?.addEventListener("resize", scheduleUpdate);
  viewport?.addEventListener("scroll", scheduleUpdate);
  window.addEventListener("resize", scheduleUpdate);
  window.addEventListener("scroll", scheduleUpdate, true);

  return () => {
    anchorObserver?.disconnect();
    viewport?.removeEventListener("resize", scheduleUpdate);
    viewport?.removeEventListener("scroll", scheduleUpdate);
    window.removeEventListener("resize", scheduleUpdate);
    window.removeEventListener("scroll", scheduleUpdate, true);
    if (frameId !== null) cancelAnimationFrame(frameId);
  };
}


type BuiltinSlashCommand = {
  name: string;
  description: MessageKey;
  source: "builtin";
  availableWhileStreaming?: boolean;
};

type SlashCommandPaletteItem = SlashCommandInfo | BuiltinSlashCommand;

export function getSlashArgumentTarget(value: string, caret: number) {
  const beforeCaret = value.slice(0, caret);
  if (beforeCaret.includes("\n")) return null; // Pi only offers slash completion on line one.
  const command = beforeCaret.trimStart();
  const space = command.indexOf(" ");
  if (!command.startsWith("/") || space < 2) return null;
  return {
    name: command.slice(1, space),
    prefix: command.slice(space + 1),
    start: beforeCaret.length - command.length + space + 1,
    end: caret,
  };
}

type ArgumentSnapshot = {
  value: string;
  caret: number;
  draftKey?: string;
  signal: AbortSignal;
};

export function isCurrentSlashArgumentSnapshot(
  snapshot: ArgumentSnapshot,
  textarea: Pick<HTMLTextAreaElement, "value" | "selectionStart" | "selectionEnd"> | null,
  draftKey: string | undefined,
  composing: boolean,
): boolean {
  return !snapshot.signal.aborted && !composing && snapshot.draftKey === draftKey
    && textarea?.value === snapshot.value
    && textarea.selectionStart === snapshot.caret && textarea.selectionEnd === snapshot.caret;
}

type SlashCommandSource = SlashCommandPaletteItem["source"];

const BUILTIN_SLASH_COMMANDS: BuiltinSlashCommand[] = [
  { name: "compact", description: "chat.commandCompact", source: "builtin" },
  { name: "reload", description: "chat.commandReload", source: "builtin" },
  { name: "name", description: "chat.commandName", source: "builtin" },
  { name: "session", description: "chat.commandSession", source: "builtin", availableWhileStreaming: true },
  { name: "copy", description: "chat.commandCopy", source: "builtin", availableWhileStreaming: true },
  { name: "side", description: "chat.commandSide", source: "builtin", availableWhileStreaming: true },
  { name: "clone", description: "chat.commandClone", source: "builtin" },
  { name: "bug", description: "chat.commandBug", source: "builtin" },
  { name: "auto-compact", description: "chat.commandAutoCompact", source: "builtin" },
];

function getBuiltinSlashCommand(message: string): BuiltinSlashCommand | undefined {
  const match = message.trim().match(/^\/([^\s]+)(?:\s|$)/);
  if (!match) return undefined;
  return BUILTIN_SLASH_COMMANDS.find((command) => command.name === match[1]);
}

export function canRunBuiltinSlashCommandWhileStreaming(message: string): boolean {
  return getBuiltinSlashCommand(message)?.availableWhileStreaming === true;
}

export function isExactSlashCommand(message: string, command: SlashCommandPaletteItem): boolean {
  return command.source === "builtin" && message.trim() === `/${command.name}`;
}

export function canClearBuiltinCommandInput(message: string, imageCount: number, submittedMessage: string): boolean {
  return imageCount === 0 && message.trim() === submittedMessage;
}

export function prependImageMentions(message: string, paths: string[]): string {
  return `${buildFileAtMentionsText(paths)}${message.trim()}`.trim();
}

const SLASH_SOURCES: SlashCommandSource[] = ["builtin", "extension", "prompt", "skill"];

const SLASH_SOURCE_GROUP_LABEL_KEYS: Record<SlashCommandSource, MessageKey> = {
  builtin: "chat.builtIn",
  extension: "chat.extensions",
  prompt: "chat.prompts",
  skill: "chat.skills",
};

const SLASH_SOURCE_ORDER: Record<SlashCommandSource, number> = {
  builtin: 0,
  extension: 1,
  prompt: 2,
  skill: 3,
};

function slashMatchRank(command: SlashCommandPaletteItem, query: string, t: Translate): number {
  const fullName = command.name.toLowerCase();
  // Rank by the bare skill name, but keep the full name so a typed `/skill:…` prefix still matches.
  const nameRank = Math.min(...[fullName.replace(/^skill:/, ""), fullName].map((name) =>
    name === query ? 0 : name.startsWith(query) ? 1 : name.includes(query) ? 2 : 4));
  if (nameRank < 4) return nameRank;
  return getSlashDescription(command, t).toLowerCase().includes(query) ? 3 : 4;
}

export function filterSlashCommands(commands: SlashCommandPaletteItem[], query: string, t: Translate): SlashCommandPaletteItem[] {
  const nameMatches = commands.filter((command) => slashMatchRank(command, query, t) < 3);
  const matches = nameMatches.length ? nameMatches : commands.filter((command) => getSlashDescription(command, t).toLowerCase().includes(query));
  return matches.sort((a, b) => slashMatchRank(a, query, t) - slashMatchRank(b, query, t)
    || SLASH_SOURCE_ORDER[a.source] - SLASH_SOURCE_ORDER[b.source]
    || TEXT_COLLATOR.compare(a.name, b.name));
}

function getSlashDescription(command: SlashCommandPaletteItem, t: Translate): string {
  return command.source === "builtin" ? t(command.description) : command.description ?? "";
}

export function focusTextareaEnd(textarea: HTMLTextAreaElement | null): void {
  if (!textarea) return;
  textarea.focus({ preventScroll: true });
  textarea.setSelectionRange(textarea.value.length, textarea.value.length);
  scrollTextareaCaretIntoView(textarea);
}

function focusTextareaAt(ref: React.RefObject<HTMLTextAreaElement | null>, position?: number | "end", expected?: HTMLTextAreaElement | null): void {
  requestAnimationFrame(() => {
    const textarea = ref.current;
    if (!textarea || (expected !== undefined && textarea !== expected)) return;
    textarea.focus();
    const caret = position === "end" ? textarea.value.length : position;
    if (caret !== undefined) textarea.setSelectionRange(caret, caret);
    scrollTextareaCaretIntoView(textarea);
  });
}

export function measureComposerTextarea(ta: HTMLTextAreaElement): void {
  // Already at max and still overflowing: the height cannot change. Collapsing anyway forces
  // a layout at full content height, where the browser's pending scroll-to-caret finds the
  // caret visible, so a new last line stayed hidden below.
  if (ta.value && ta.style.height === `${COMPOSER_MAX_HEIGHT}px` && ta.scrollHeight > COMPOSER_MAX_HEIGHT) return;
  // Measure without a scrollbar: the fine-pointer ::-webkit-scrollbar takes
  // 5px of layout width, which would wrap a nearly-full last line during
  // measurement and leave a phantom blank line afterwards.
  // Collapsing to `auto` must not shrink the composer even transiently: the
  // forced layout would clamp the message list's scrollTop while it is taller.
  const row = ta.parentElement;
  if (row) row.style.minHeight = `${row.offsetHeight}px`;
  ta.style.overflowY = "hidden";
  ta.style.height = "auto";
  // Measure even when empty: scrollHeight is an integer, so leaving an empty draft at its
  // fractional natural height (15px × 1.5) made the first keystroke grow the composer.
  const height = ta.scrollHeight;
  ta.style.height = `${Math.min(height, COMPOSER_MAX_HEIGHT)}px`;
  if (height > COMPOSER_MAX_HEIGHT) ta.style.overflowY = "auto";
  if (row) row.style.minHeight = "";
}

export function canRecoverNativePaste(textarea: HTMLTextAreaElement, current: HTMLTextAreaElement | null, before: string, prevented: boolean): boolean {
  return !prevented && textarea.isConnected && textarea === current && textarea.value === before;
}

/** What a paste attaches. Beside text, a file that is no image is only another rendering of that text (Word, spreadsheets). */
export function pastedFiles(data: Pick<DataTransfer, "items" | "getData">): File[] {
  const files = Array.from(data.items).filter((item) => item.kind === "file")
    .map((item) => item.getAsFile()).filter((file): file is File => file !== null);
  return data.getData("text/plain") ? files.filter((file) => file.type.startsWith("image/")) : files;
}

export function selectPromptImageFiles(files: File[], occupied: number): File[] {
  return files.filter((file) => file.type.startsWith("image/") && file.size <= MAX_ATTACHED_IMAGE_BYTES)
    .slice(0, Math.max(0, MAX_ATTACHED_IMAGES - occupied));
}

export function composerKeyIntent(event: Pick<KeyboardEvent<HTMLTextAreaElement>, "key" | "shiftKey" | "ctrlKey" | "metaKey" | "nativeEvent">,
  sendKey: SendKey, composing: boolean, sinceCompositionMs: number) {
  const send = event.key === "Enter" && event.shiftKey === (sendKey === "shiftEnter")
    && (sendKey !== "ctrlEnter" || Boolean(event.ctrlKey || event.metaKey));
  return {
    send,
    composing: composing || event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229,
    recentlyComposed: sinceCompositionMs < COMPOSITION_END_ENTER_GRACE_MS,
  };
}

/** Which way a page key scrolls the transcript; 0 leaves the key to the draft. */
export function transcriptPageStep(event: Pick<KeyboardEvent<HTMLTextAreaElement>, "key" | "shiftKey" | "ctrlKey" | "metaKey" | "altKey" | "currentTarget">): -1 | 0 | 1 {
  const step = event.key === "PageUp" ? -1 : event.key === "PageDown" ? 1 : 0;
  if (!step || event.shiftKey || event.ctrlKey || event.metaKey || event.altKey) return 0;
  return event.currentTarget.scrollHeight > event.currentTarget.clientHeight ? 0 : step;
}

export function moveListboxIndex(index: number, step: -1 | 1, count: number, wrap: boolean): number {
  if (!count) return 0;
  const next = Math.min(index, count - 1) + step;
  return wrap ? (next + count) % count : Math.max(0, Math.min(next, count - 1));
}

function useListboxNavigation(count: number, open: boolean, wrap = true) {
  const [index, setIndex] = useState(0);
  const items = useRef<Array<HTMLButtonElement | null>>([]);
  useEffect(() => {
    setIndex((current) => Math.min(current, Math.max(0, count - 1)));
    items.current.length = count;
  }, [count]);
  useEffect(() => {
    if (open) items.current[index]?.scrollIntoView({ block: "nearest", inline: "nearest" });
  }, [index, open]);
  const navigate = useCallback((event: KeyboardEvent<HTMLTextAreaElement>) => {
    const step = event.key === "ArrowDown" ? 1 : event.key === "ArrowUp" ? -1 : 0;
    if (!step) return false;
    event.preventDefault();
    setIndex((current) => moveListboxIndex(current, step, count, wrap));
    return true;
  }, [count, wrap]);
  return { index, setIndex, items, navigate };
}

function ComposerMenuGlyph({ direction, className }: { direction: "next" | "back" | "close"; className?: string }) {
  const path = direction === "next" ? "M4 2.5 6.5 5 4 7.5" : direction === "back" ? "M6 2.5 3.5 5 6 7.5" : "M2 2l6 6M8 2l-6 6";
  return <svg width="10" height="10" viewBox="0 0 10 10" fill="none" stroke="currentColor" strokeWidth="1.3" strokeLinecap="square"
    strokeLinejoin="miter" aria-hidden="true" className={className}><path d={path} /></svg>;
}

function ComposerOption({ listboxId, index, active, itemRefs, select, accept, style, children }: {
  listboxId: string; index: number; active: boolean; itemRefs: React.RefObject<(HTMLButtonElement | null)[]>;
  select: (index: number) => void; accept: () => void; style?: React.CSSProperties; children: React.ReactNode;
}) {
  return <button type="button" id={`${listboxId}-${index}`} role="option" aria-selected={active} tabIndex={-1}
    ref={(node) => { itemRefs.current[index] = node; }}
    onMouseDown={(event) => {
      event.preventDefault();
      if (event.button === 0) accept();
    }} onMouseEnter={() => select(index)}
    style={{ width: "100%", height: "var(--ui-row-height)", display: "flex", alignItems: "center", gap: 8,
      padding: "0 8px", border: "none", background: active ? "var(--bg-hover)" : "none",
      color: "var(--text)", cursor: "pointer", textAlign: "left", fontSize: 12, transition: "background var(--motion-fast)", ...style }}>
    {children}
  </button>;
}

function ComposerPopupShell({ id, historyTitle, maxHeight, padding = 4, title, hint, children, menuRef }: {
  menuRef: React.RefObject<HTMLDivElement | null>;
  id: string; historyTitle?: string; maxHeight: string; padding?: number;
  title?: React.ReactNode; hint?: string; children: React.ReactNode;
}) {
  const [available, setAvailable] = useState<number | null>(null);
  const history = historyTitle !== undefined;
  useLayoutEffect(() => {
    if (!history && menuRef.current) return subscribeMenuMaxHeight(menuRef.current, setAvailable);
  }, [history, menuRef]);
  return (
    <div ref={menuRef} className="popover-surface" style={{
      position: "absolute", left: 0, right: 0, bottom: "calc(100% + 8px)", zIndex: 120, overflow: "hidden",
      // Typed many times a day: "/" and "@" just appear (docs/design.md, "Motion").
      ...(!history && { animation: "none", boxSizing: "border-box", display: "flex", flexDirection: "column" }),
      maxHeight: available === null ? `min(${maxHeight})` : `min(${maxHeight}, ${available}px)`,
    }}>
      <div title={historyTitle} style={{
        borderBottom: "1px solid var(--border)", display: "flex", alignItems: "center", color: "var(--text-dim)",
        ...(history ? { height: "var(--ui-row-height)", padding: "0 10px" }
          : { padding: "8px 10px", justifyContent: "space-between", gap: 8, fontSize: 11, flexShrink: 0 }),
      }}>
        {history ? <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="square" strokeLinejoin="miter" aria-hidden="true"><path d="M3 12a9 9 0 1 0 3-6.7M3 4v5h5M12 7v5l3 2" /></svg>
          : <><span>{title}</span><span>{hint}</span></>}
      </div>
      <div id={id} role="listbox" style={{ overflowY: "auto", padding, ...(history
        ? { maxHeight: "calc(min(44vh, 360px) - 31px)" } : { flex: "1 1 auto", minHeight: 0 }) }}>
        {children}
      </div>
    </div>
  );
}

function renderSlashCommandName(name: string, query: string | null): React.ReactNode {
  if (!query) return `/${name}`;
  const matchStart = name.toLocaleLowerCase().indexOf(query.toLocaleLowerCase());
  if (matchStart < 0) return `/${name}`;
  return <>{`/${name.slice(0, matchStart)}`}<span style={{ textDecoration: "underline" }}>{name.slice(matchStart, matchStart + query.length)}</span>{name.slice(matchStart + query.length)}</>;
}

const BUILTIN_SIGNATURES: Record<string, string> = {
  name: "<session-title>",
  session: "[session-id]",
  clone: "[new-title]",
  // pi's built-in MCP extension; its argument completions are TUI-only, so the forms are listed here.
  mcp: "[login | logout | reconnect] [server]",
};

function highlightText(text: string, query: string | null): React.ReactNode {
  if (!query) return text;
  const start = text.toLocaleLowerCase().indexOf(query.toLocaleLowerCase());
  if (start < 0) return text;
  return <>{text.slice(0, start)}<mark style={{ padding: 0, color: "inherit", background: "transparent", textDecoration: "underline" }}>{text.slice(start, start + query.length)}</mark>{text.slice(start + query.length)}</>;
}

// Skill slash commands are named "skill:<skillName>"; look the skill up in the
// dormancy map fetched from /api/skills. Unknown skills are treated as active.
function isDormantSkillCommand(command: SlashCommandPaletteItem, dormancy: Record<string, boolean>): boolean {
  if (command.source !== "skill" || !command.name.startsWith("skill:")) return false;
  return dormancy[command.name.slice("skill:".length)] === true;
}

export function buildSlashCommandLayout(
  commands: SlashCommandPaletteItem[],
  dormancy: Record<string, boolean>,
  query = "",
) {
  let index = 0;
  const groups = SLASH_SOURCES
    .map((source) => {
      const sourceCommands = commands.filter((command) => command.source === source);
      // A search keeps filterSlashCommands' match ranking; dormant skills sink only in the full list.
      const orderedCommands = source === "skill" && !query
        ? [
            ...sourceCommands.filter((command) => !isDormantSkillCommand(command, dormancy)),
            ...sourceCommands.filter((command) => isDormantSkillCommand(command, dormancy)),
          ]
        : sourceCommands;
      return {
        source,
        items: orderedCommands.map((command) => ({ command, index: index++ })),
      };
    })
    .filter((group) => group.items.length > 0);

  return {
    commands: groups.flatMap((group) => group.items.map(({ command }) => command)),
    groups,
  };
}

const CLIENT_IMAGE_COMPRESSION_THRESHOLD_BYTES = 1024 * 1024;
// Matches Pi's own prompt-image cap (2000px): compression must not go below what the model would get.
const CLIENT_MAX_IMAGE_SIDE = 2000;
const CLIENT_JPEG_QUALITY = 0.85;
const PROMPT_IMAGE_MAX_BASE64_BYTES = 4.5 * 1024 * 1024;

export function shouldCompressImageFile(file: Pick<File, "size" | "type">): boolean {
  return file.size > CLIENT_IMAGE_COMPRESSION_THRESHOLD_BYTES && file.type !== "image/gif";
}

// Browsers derive File.type from the extension; providers reject a type that contradicts the bytes.
function sniffImageMimeType(data: string): string | undefined {
  let head: string;
  try {
    head = atob(data.slice(0, 16));
  } catch {
    return undefined;
  }
  if (head.startsWith("\x89PNG\r\n\x1a\n")) return "image/png";
  if (head.startsWith("\xff\xd8\xff")) return "image/jpeg";
  if (head.startsWith("GIF8")) return "image/gif";
  if (head.startsWith("RIFF") && head.slice(8, 12) === "WEBP") return "image/webp";
  return undefined;
}

function readImageFile(file: Blob, mimeType: string): Promise<{ data: string; mimeType: string }> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const data = typeof reader.result === "string" ? reader.result.split(",")[1] : undefined;
      if (!data) {
        reject(new Error("Failed to read image"));
        return;
      }
      resolve({ data, mimeType: sniffImageMimeType(data) ?? mimeType });
    };
    reader.onerror = reject;
    reader.onabort = reject;
    reader.readAsDataURL(file);
  });
}

export async function readPromptImageFile(file: File): Promise<{ data: string; mimeType: string }> {
  const image = await readImageFile(file, file.type);
  // shortcut: pi skips resizing when disabled and for queued images; keep its byte ceiling until both paths normalize.
  return image.data.length < PROMPT_IMAGE_MAX_BASE64_BYTES ? image : reencodeImageFile(file);
}

export async function readPromptImageFiles(files: File[]) {
  const results = await Promise.allSettled(files.map(readPromptImageFile));
  const images: { file: File; image: Base64ImageAttachment }[] = [];
  const failed: string[] = [];
  for (const [index, result] of results.entries()) {
    if (result.status === "fulfilled") images.push({ file: files[index], image: result.value });
    else failed.push(files[index].name);
  }
  return { images, failed };
}

// Image-generation references do not go through AgentSession's prompt normalization.
export async function compressImageFile(file: File): Promise<{ data: string; mimeType: string }> {
  return shouldCompressImageFile(file) ? reencodeImageFile(file) : readImageFile(file, file.type);
}

async function reencodeImageFile(file: File): Promise<{ data: string; mimeType: string }> {
  const original = () => readImageFile(file, file.type);
  if (typeof createImageBitmap !== "function") return original();

  const bitmap = await createImageBitmap(file).catch(() => null);
  if (!bitmap) return original();

  try {
    const scale = Math.min(1, CLIENT_MAX_IMAGE_SIDE / Math.max(bitmap.width, bitmap.height));
    const canvas = document.createElement("canvas");
    canvas.width = Math.max(1, Math.round(bitmap.width * scale));
    canvas.height = Math.max(1, Math.round(bitmap.height * scale));
    const ctx = canvas.getContext("2d");
    if (!ctx) return await original();
    ctx.fillStyle = "#fff";
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    ctx.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
    const data = canvas.toDataURL("image/jpeg", CLIENT_JPEG_QUALITY).split(",")[1];
    return data && data.length < Math.ceil(file.size / 3) * 4
      ? { data, mimeType: "image/jpeg" }
      : await original();
  } catch {
    return await original();
  } finally {
    bitmap.close();
  }
}

function imageToDraftImage(image: AttachedImage): ChatDraftImage {
  return { data: image.data, mimeType: image.mimeType };
}

function splitComposerDraft(
  text: string,
  options?: { allowBareFinal?: boolean },
): { skills: string[]; quotes: Quote[]; message: string } {
  const { skills, rest } = splitSkillPrefix(text, options);
  const { quotes, message } = splitQuotedPrompt(rest);
  return { skills, quotes, message };
}

function joinComposerDraft(skills: readonly string[], quotes: Quote[], value: string): string {
  return joinSkillDraft(skills, joinQuotedDraft(quotes, value));
}

function buildComposerPrompt(skills: readonly string[], quotes: Quote[], message: string): string {
  return buildSkillPrompt(skills, buildQuotedPrompt(quotes, message));
}

function mergeSkillLists(primary: readonly string[], secondary: readonly string[]): string[] {
  const merged = [...primary];
  for (const name of secondary) {
    if (!merged.includes(name)) merged.push(name);
  }
  return merged;
}

function draftImageToAttachedImage(image: ChatDraftImage): AttachedImage {
  return {
    ...image,
    previewUrl: `data:${image.mimeType};base64,${image.data}`,
  };
}

function draftImagesToAttachedImages(images: ChatDraftImage[] | undefined): AttachedImage[] {
  return (images ?? []).map(draftImageToAttachedImage);
}

export function canRestoreUserMessage(
  value: string,
  attachedImageCount: number,
  pendingImageCount: number,
): boolean {
  return !value.trim() && attachedImageCount === 0 && pendingImageCount === 0;
}

export function getUserMessageText(message: UserMessage): string {
  if (typeof message.content === "string") return message.content;
  return message.content
    .filter((block): block is TextContent => block.type === "text")
    .map((block) => block.text)
    .join("\n");
}

export async function getUserMessageDraftImages(message: UserMessage): Promise<ChatDraftImage[]> {
  if (typeof message.content === "string") return [];
  const images = await Promise.all(message.content.map(async (block): Promise<ChatDraftImage[]> => {
    if (block.type !== "image") return [];

    // History defers user images to a URL (deferMedia); fetch the original bytes back.
    if (block.source?.type === "url" && block.source.url) {
      try {
        const response = await fetch(block.source.url, { mode: "same-origin", redirect: "error" });
        if (!response.ok) return [];
        const blob = await response.blob();
        const image = await readImageFile(blob, block.source.media_type || blob.type);
        return isBase64ImageWithinLimits(image) ? [image] : [];
      } catch {
        return [];
      }
    }

    // Support both the current nested image format and older flat pi-ai entries.
    const flat = block as unknown as { data?: unknown; mimeType?: unknown };
    const data = block.source?.type === "base64" ? block.source.data : flat.data;
    const mimeType = block.source?.type === "base64" ? block.source.media_type : flat.mimeType;
    if (typeof data !== "string" || typeof mimeType !== "string") return [];

    const image = { data, mimeType };
    return isBase64ImageWithinLimits(image) ? [image] : [];
  }));
  return images.flat();
}

function revokeImagePreview(image: AttachedImage): void {
  if (image.previewUrl.startsWith("blob:")) {
    URL.revokeObjectURL(image.previewUrl);
  }
}

const subscribeNever = () => () => {};

function QueuedMessageRow({ kind, text, action }: { kind: "steer" | "follow-up"; text: string; action?: React.ReactNode }) {
  const { quotes, message } = splitQuotedPrompt(text);
  return (
    <div className="chat-input-queue-row" title={text}>
      <span className="chat-input-queue-kind">{kind}</span>
      <span className="chat-input-queue-text">{message || quotes.map((quote) => quote.text).join(" ")}</span>
      {action}
    </div>
  );
}

function ModelNoticeBanner({ tone, title, body, onClose, action }: { tone: "error" | "warning"; title: string; body: string; onClose?: () => void; action?: React.ReactNode }) {
  const { t } = useI18n();
  const color = tone === "error" ? "var(--danger)" : "var(--warning)";
  return (
    <div
      role="alert"
      style={{
        display: "flex",
        alignItems: "flex-start",
        gap: 8,
        maxHeight: 120,
        marginBottom: 8,
        padding: "7px 10px",
        overflowY: "auto",
        border: `1px solid color-mix(in srgb, ${color} 30%, transparent)`,
        background: `color-mix(in srgb, ${color} 7%, transparent)`,
        color,
        fontSize: 11,
        lineHeight: 1.45,
      }}
    >
      <svg
        width="12"
        height="12"
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        strokeWidth="2.2"
        strokeLinecap="square"
        strokeLinejoin="miter"
        style={{ flexShrink: 0, marginTop: 1 }}
        aria-hidden="true"
      >
        <path d="M12 2.5 1.5 20.5h21Z" />
        <line x1="12" y1="9" x2="12" y2="13" />
        <line x1="12" y1="17" x2="12.01" y2="17" />
      </svg>
      <div style={{ minWidth: 0, flex: 1 }}>
        <div style={{ fontWeight: 600 }}>{title}</div>
        <div style={{ whiteSpace: "pre-wrap", overflowWrap: "anywhere" }}>{body}</div>
        {action}
      </div>
      {onClose && (
        <button
          type="button"
          onClick={onClose}
          aria-label={t("i18n.close")}
          style={{
            flexShrink: 0,
            background: "none",
            border: "none",
            padding: "0 2px",
            cursor: "pointer",
            color: "inherit",
            opacity: 0.7,
            fontSize: 12,
            lineHeight: 1,
          }}
        >
          ×
        </button>
      )}
    </div>
  );
}

export function ModelErrorBanner({ error }: { error?: string | null }) {
  const { t } = useI18n();
  if (!error) return null;
  return <ModelNoticeBanner tone="error" title={t("chat.modelError")} body={error} />;
}

/** True when the selected model is known to accept image input (#584). Unknown modality info never blocks the user. */
export function modelSupportsImageInput(
  model: { provider: string; modelId: string } | null | undefined,
  modelList: { id: string; name: string; provider: string; input?: string[] }[] | undefined
): boolean {
  if (!model) return true;
  const entry = modelList?.find((m) => m.provider === model.provider && m.id === model.modelId);
  if (!entry || !entry.input) return true;
  return entry.input.includes("image");
}

/** Surfaces `enabledModels` patterns that matched nothing, so a typo is visible (#307). */
export function ModelScopeWarningBanner({ warnings }: { warnings?: string[] }) {
  const { t } = useI18n();
  if (!warnings || warnings.length === 0) return null;
  return (
    <ModelNoticeBanner
      tone="warning"
      title={warnings.length > 1 ? t("chat.modelScopeWarnings") : t("chat.modelScopeWarning")}
      body={warnings.join("\n")}
    />
  );
}

function useSubmenuFlyout(panelRef: React.RefObject<HTMLDivElement | null>) {
  const [flyout, setFlyout] = useState<{ panel: MenuRect; row: MenuRect } | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const cancel = useCallback(() => {
    if (timer.current !== null) clearTimeout(timer.current);
    timer.current = null;
  }, []);
  useEffect(() => cancel, [cancel]);
  const close = useCallback(() => { cancel(); setFlyout(null); }, [cancel]);
  const scheduleClose = useCallback(() => {
    cancel();
    timer.current = setTimeout(close, FLYOUT_CLOSE_DELAY_MS);
  }, [cancel, close]);
  const open = useCallback((element: Element | null) => {
    cancel();
    const panel = rectOf(panelRef.current), row = rectOf(element);
    if (panel && row) setFlyout({ panel, row });
  }, [cancel, panelRef]);
  function triggerProps(flyoutRef: React.RefObject<HTMLDivElement | null>, drill: () => void, disabled = false) {
    return {
      disabled, "aria-haspopup": "menu" as const, "aria-expanded": Boolean(flyout), "data-active": flyout ? true : undefined,
      onPointerEnter(event: React.PointerEvent<HTMLButtonElement>) {
        if (!disabled && isMousePointer(event)) open(event.currentTarget);
      },
      onPointerLeave(event: React.PointerEvent<HTMLButtonElement>) {
        if (isMousePointer(event)) scheduleClose();
      },
      onKeyDown(event: React.KeyboardEvent<HTMLButtonElement>) {
        if (event.key !== "ArrowRight" || disabled) return;
        event.preventDefault();
        event.stopPropagation();
        if (!hasFinePointer()) { drill(); return; }
        open(event.currentTarget);
        requestAnimationFrame(() => flyoutRef.current?.querySelector<HTMLButtonElement>("button:not(:disabled)")?.focus());
      },
      onClick(event: React.MouseEvent<HTMLButtonElement>) {
        if (isMousePointer(event)) { open(event.currentTarget); return; }
        close();
        drill();
      },
    };
  }
  return { flyout, setFlyout, cancel, close, scheduleClose, triggerProps };
}

export const ChatInput = memo(forwardRef<ChatInputHandle, Props>(function ChatInput({
  isEditing = false, onSend, onOpenImageGeneration, onAbort, onSteer, onFollowUp, isStreaming, disabled = false, model, isAutoModelSelection, modelNames, modelList, allModelList, providerNames, modelError, missingCwd, onForkMissingCwd, modelScopeWarnings, onModelChange, modelSwitching,
  onCompact, onAbortCompaction, isCompacting, compactError, onDismissCompactError, compactResult, toolPreset, onToolPresetChange,
  contextUsage, cacheHitRate, sessionCost, modelTiming, onOpenSessionStats, statsOpen,
  modelThinking,
  retryInfo, reconnecting, queuedMessages, inputHistory = [], onRecallQueue, extensionUiOpen = false, extensionUiWaiting = false, questionWaiting = false, onPageTranscript, attention,
  slashCommands, slashCommandsLoading, onLoadSlashCommands, onLoadArgumentCompletions,
  onBuiltinCommand,
  onAudioUnlock,
  onPromptWithStreamingBehavior,
  draftKey,
  onDraftChange,
  draftPersistenceWarning = false,
  cwd,
  onAttachFiles,
  compact = false,
}: Props, ref) {
  const { t } = useI18n();
  const { fontSize } = useChatAppearance();
  const isMobile = useIsMobile();
  // Re-read on every render (the setting has no change event); false on the server.
  const sendKey = effectiveSendKey(useSyncExternalStore(subscribeNever, getStoredSendKey, () => null), isMobile);
  // Explains a no-op Enter during a queue-less busy run; cleared by typing or the run ending.
  const [sendHeld, setSendHeld] = useState(false);
  const menuId = useId();
  // Drafts store attached skills and quotes as leading prefixes of the value; the composer keeps them apart.
  const [initialDraft] = useState(() => splitComposerDraft(draftKey ? getDraft(draftKey)?.value ?? "" : ""));
  const [value, setValue] = useState(initialDraft.message);
  const [attachedSkills, setAttachedSkills] = useState<string[]>(initialDraft.skills);
  const attachedSkillsRef = useRef(attachedSkills);
  attachedSkillsRef.current = attachedSkills;
  const [quotes, setQuotes] = useState<Quote[]>(initialDraft.quotes);
  const quotesRef = useRef(quotes);
  quotesRef.current = quotes;
  const [controlsView, setControlsView] = useState<"root" | "tools" | "compact">("root");
  const [controlsDrillMinWidth, setControlsDrillMinWidth] = useState<number | null>(null);
  const [imageMenuOpen, setImageMenuOpen] = useState(false);
  const [attachView, setAttachView] = useState<"root" | "snippets">("root");
  const [attachDrillMinWidth, setAttachDrillMinWidth] = useState<number | null>(null);
  const notes = useNotes();
  const snippetGroups = useMemo(
    () => groupNotesByTag((notes ?? []).filter((note) => note.kind === "phrase")),
    [notes],
  );
  const hasAttachMenu = Boolean(onOpenImageGeneration) || snippetGroups.length > 0;
  const [controlsMenuOpen, setControlsMenuOpen] = useState(false);
  const [sendMenuOpen, setSendMenuOpen] = useState(false);
  const [mentionedImages, setMentionedImages] = useState<string[]>([]);
  const mentionedImagesRef = useRef<string[]>([]);
  mentionedImagesRef.current = mentionedImages;
  const [attachedImages, setAttachedImages] = useState<AttachedImage[]>(() => (
    draftKey ? draftImagesToAttachedImages(getDraft(draftKey)?.images) : []
  ));
  const trimmedValue = value.trimStart();
  const bashMode = attachedImages.length === 0 && quotes.length === 0 && attachedSkills.length === 0 && trimmedValue.startsWith("!");
  const bashExcluded = bashMode && trimmedValue.startsWith("!!");
  const [slashMenuOpen, setSlashMenuOpen] = useState(false);
  const [cursorPosition, setCursorPosition] = useState<number | null>(null);
  const [selectionCollapsed, setSelectionCollapsed] = useState(true);
  const [textareaFocused, setTextareaFocused] = useState(false);
  const [composing, setComposing] = useState(false);
  const [argumentResult, setArgumentResult] = useState<{ snapshot: ArgumentSnapshot; items: AutocompleteItem[] } | null>(null);
  const [atQuery, setAtQuery] = useState<AtQueryMatch | null>(null);
  /** The file the @ menu just inserted, until the next edit: a backspace over its space reopens the menu. */
  const pickedFileRef = useRef<AtQueryMatch["folder"]>(undefined);
  const [atMenuOpen, setAtMenuOpen] = useState(false);
  const [builtinCommandPending, setBuiltinCommandPending] = useState(false);
  const [imageWarningDismissed, setImageWarningDismissed] = useState(false);
  const [historyMenuOpen, setHistoryMenuOpen] = useState(false);
  const showHistoryMenu = !extensionUiOpen && historyMenuOpen;
  const { index: historyActiveIndex, setIndex: setHistoryActiveIndex, items: historyItemRefs, navigate: navigateHistory } = useListboxNavigation(inputHistory.length, showHistoryMenu, false);
  const historyStashRef = useRef<{ text: string } | null>(null);
  const [draftPersistenceFailed, setDraftPersistenceFailed] = useState(false);
  const [fileIndex, setFileIndex] = useState<{
    cwd: string;
    entries: FileIndexEntry[];
    clientTruncated: boolean;
    serverHardTruncated: boolean;
  } | null>(null);
  const [fileIndexLoading, setFileIndexLoading] = useState(false);
  const [atServerResult, setAtServerResult] = useState<{ cwd: string; query: string; matches: FileIndexEntry[] } | null>(null);
  const [skillDormancyState, setSkillDormancyState] = useState<{
    cwd: string;
    values: Record<string, boolean>;
  } | null>(null);
  const skillDormancy = cwd && skillDormancyState?.cwd === cwd
    ? skillDormancyState.values
    : {};

  const textareaRef = useRef<HTMLTextAreaElement>(null);
  // The near-full reminder above the composer, dismissed per session until it drops below the line.
  const [contextTrayDismissed, setContextTrayDismissed] = useState(false);
  const imageMenuRef = useRef<HTMLDivElement>(null);
  const attachMenuPanelRef = useRef<HTMLDivElement>(null);
  const attachFlyoutRef = useRef<HTMLDivElement>(null);
  const attachSnippetsTriggerRef = useRef<HTMLButtonElement>(null);
  const controlsMenuRef = useRef<HTMLDivElement>(null);
  const controlsMenuPanelRef = useRef<HTMLDivElement>(null);
  const controlsFlyoutRef = useRef<HTMLDivElement>(null);
  const controlsToolsTriggerRef = useRef<HTMLButtonElement>(null);
  const attachSubmenu = useSubmenuFlyout(attachMenuPanelRef);
  const controlsSubmenu = useSubmenuFlyout(controlsMenuPanelRef);
  const { flyout: attachFlyout, setFlyout: setAttachFlyout, cancel: cancelAttachFlyoutClose,
    close: closeAttachFlyout, scheduleClose: scheduleAttachFlyoutClose } = attachSubmenu;
  const { flyout: controlsFlyout, setFlyout: setControlsFlyout, cancel: cancelControlsFlyoutClose,
    close: closeControlsFlyout, scheduleClose: scheduleControlsFlyoutClose } = controlsSubmenu;
  const sendMenuRef = useRef<HTMLDivElement>(null);
  const fieldsetRef = useRef<HTMLFieldSetElement>(null);
  const composerBoxRef = useRef<HTMLDivElement>(null);
  const historyMenuRef = useRef<HTMLDivElement>(null);
  const slashMenuRef = useRef<HTMLDivElement>(null);
  const atMenuRef = useRef<HTMLDivElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const isComposingRef = useRef(false);
  const lastCompositionEndAtRef = useRef(0);
  const pendingPasteRef = useRef<object | null>(null);
  const slashCommandsRequestedRef = useRef<{ draftKey?: string; cwd?: string | null } | null>(null);
  const argumentRequestRef = useRef<AbortController | null>(null);
  const argumentDismissedRef = useRef(false);
  const closeArgumentMenu = useCallback(() => {
    argumentRequestRef.current?.abort();
    argumentRequestRef.current = null;
    setArgumentResult(null);
  }, []);
  const builtinCommandPendingRef = useRef(false);
  const builtinCommandFocusRef = useRef<{ textarea: HTMLTextAreaElement; value: string; start: number; end: number; direction: "forward" | "backward" | "none" } | null>(null);
  const fileIndexMetaRef = useRef<{ cwd: string; fetchedAt: number } | null>(null);
  const fileIndexFetchingRef = useRef<string | null>(null);
  const imageProcessEpochRef = useRef(0);
  const draftKeyRef = useRef(draftKey);
  const valueRef = useRef(value);
  const attachedImagesRef = useRef(attachedImages);
  const pendingImageCountRef = useRef(0);
  const [failedImages, setFailedImages] = useState<string[]>([]);
  const resetImageReads = useCallback(() => {
    imageProcessEpochRef.current += 1;
    pendingImageCountRef.current = 0;
    setFailedImages([]);
  }, []);
  valueRef.current = value;
  attachedImagesRef.current = attachedImages;

  const syncText = useCallback((text: string, caret?: number) => {
    valueRef.current = text;
    setValue(text);
    if (caret !== undefined) setCursorPosition(caret);
  }, []);
  const syncFromTextarea = useCallback((textarea: HTMLTextAreaElement) => {
    syncText(textarea.value, textarea.selectionStart);
  }, [syncText]);
  const applyComposerDraft = useCallback(({ message, skills, quotes }: ReturnType<typeof splitComposerDraft>, images?: AttachedImage[], caret?: number) => {
    syncText(message, caret);
    attachedSkillsRef.current = skills;
    quotesRef.current = quotes;
    setAttachedSkills(skills);
    setQuotes(quotes);
    if (images) {
      attachedImagesRef.current = images;
      setAttachedImages((current) => { current.forEach(revokeImagePreview); return images; });
    }
    setAtQuery(null);
    setHistoryMenuOpen(false);
  }, [syncText]);

  useImperativeHandle(ref, () => ({
    focus() { focusTextareaEnd(textareaRef.current); },
    insertIfEmpty(text: string) {
      const ta = textareaRef.current;
      const current = ta ? ta.value : value;
      if (current.trim()) return;
      syncText(text);
      setAtQuery(null);
      focusTextareaAt(textareaRef, undefined, ta);
    },
    async replaceMessage(message: UserMessage, accept: () => boolean) {
      const ta = textareaRef.current;
      const restoreKey = draftKeyRef.current;
      const restoreEpoch = imageProcessEpochRef.current;
      const canRestore = () => attachedSkillsRef.current.length === 0 && quotesRef.current.length === 0 && canRestoreUserMessage(ta ? ta.value : valueRef.current, attachedImagesRef.current.length, pendingImageCountRef.current);
      if (!canRestore()) return false;

      const restoredText = getUserMessageText(message);
      const draftImages = await getUserMessageDraftImages(message);
      // Refuse late media after typing, switching drafts, or unmounting.
      if (draftKeyRef.current !== restoreKey || imageProcessEpochRef.current !== restoreEpoch || !canRestore() || !accept()) return false;
      const restoredImages = draftImagesToAttachedImages(draftImages);
      const restored = splitComposerDraft(restoredText, { allowBareFinal: true });
      valueRef.current = restored.message;
      attachedSkillsRef.current = restored.skills;
      quotesRef.current = restored.quotes;
      attachedImagesRef.current = restoredImages;
      setValue(restored.message);
      setAttachedSkills(restored.skills);
      setQuotes(restored.quotes);
      setAtQuery(null);
      setHistoryMenuOpen(false);
      setAttachedImages((previous) => { previous.forEach(revokeImagePreview); return restoredImages; });
      if (restoreKey) setDraft(restoreKey, { value: joinComposerDraft(restored.skills, restored.quotes, restored.message), images: draftImages });
      if (ta) focusTextareaAt(textareaRef, undefined, ta);
      return true;
    },
    prependText(text: string) {
      if (!text.trim()) return;
      const ta = textareaRef.current;
      const current = ta ? ta.value : value;
      // Mirrors the TUI's queue restore: queued text first, then whatever
      // the user already typed, separated by a blank line.
      const combined = [text, current].filter((t) => t.trim()).join("\n\n");
      syncText(combined);
      setAtQuery(null);
      focusTextareaAt(textareaRef, combined.length, ta);
    },
    clearDraftInput() { clearInput(); },
    rekeyDraft(previousKey: string, nextKey: string) {
      if (previousKey === nextKey) return;
      if (draftKeyRef.current !== previousKey) {
        rekeyStoredDraft(previousKey, nextKey);
        return;
      }

      const currentDraft = {
        value: joinComposerDraft(attachedSkillsRef.current, quotesRef.current, valueRef.current),
        images: attachedImagesRef.current.map(imageToDraftImage),
      };
      const moved = rekeyStoredDraft(previousKey, nextKey, currentDraft) ?? { value: "", images: [] };
      const unchanged = moved.value === currentDraft.value
        && moved.images.length === currentDraft.images.length
        && moved.images.every((image, index) => (
          image.data === currentDraft.images[index]?.data
          && image.mimeType === currentDraft.images[index]?.mimeType
        ));
      draftKeyRef.current = nextKey;
      if (unchanged) return;

      const movedImages = draftImagesToAttachedImages(moved.images);
      const movedText = splitComposerDraft(moved.value);
      applyComposerDraft(movedText, movedImages);
    },
    restoreSubmission(text: string, images?: ChatDraftImage[], targetDraftKey?: string) {
      if (!text.trim() && !images?.length) return;

      // clearInput is queued before the submission handler runs. Compose with
      // that queued state so a fast rejection cannot observe stale DOM text and
      // then get overwritten by the clear.
      const currentDraftKey = draftKeyRef.current;
      const destinationDraftKey = targetDraftKey ?? currentDraftKey;
      const targetsCurrentComposer = destinationDraftKey === currentDraftKey;
      const storedDraft = !targetsCurrentComposer && destinationDraftKey
        ? getDraft(destinationDraftKey)
        : null;
      const restoredDraft = mergeRestoredSubmissionDraft(
        text,
        images,
        targetsCurrentComposer ? joinComposerDraft(attachedSkillsRef.current, quotesRef.current, valueRef.current) : (storedDraft?.value ?? ""),
        targetsCurrentComposer
          ? attachedImagesRef.current.map(imageToDraftImage)
          : (storedDraft?.images ?? []),
      );
      // The first optimistic message switches ChatWindow out of its empty-state
      // layout and remounts this component. Persist synchronously so recovery is
      // not lost if this instance is the one being unmounted.
      if (destinationDraftKey) setDraft(destinationDraftKey, restoredDraft);
      if (!targetsCurrentComposer) return;
      const restoredImages = draftImagesToAttachedImages(restoredDraft.images);
      const restoredText = splitComposerDraft(restoredDraft.value);
      const submitted = splitComposerDraft(text, { allowBareFinal: true });
      // Session promotion can rekey this composer before React flushes the
      // functional updates below, so update the imperative snapshot first.
      valueRef.current = restoredText.message;
      attachedSkillsRef.current = restoredText.skills;
      quotesRef.current = restoredText.quotes;
      attachedImagesRef.current = restoredImages;
      setValue((current) => {
        const restored = mergeRestoredSubmissionText(submitted.message, current);
        valueRef.current = restored;
        return restored;
      });
      setAttachedSkills((current) => {
        const restored = mergeSkillLists(submitted.skills, current);
        attachedSkillsRef.current = restored;
        return restored;
      });
      setQuotes((current) => {
        const restored = [...submitted.quotes, ...current];
        quotesRef.current = restored;
        return restored;
      });
      setAtQuery(null);
      setHistoryMenuOpen(false);
      setAttachedImages((current) => {
        current.forEach(revokeImagePreview);
        attachedImagesRef.current = restoredImages;
        return restoredImages;
      });
      focusTextareaAt(textareaRef, "end");
    },
    addQuote(added: Quote) {
      const quote = { ...added, text: trimQuoteText(added.text) };
      if (!quote.text.trim()) return;
      const next = quotesRef.current.some((item) => buildQuotedPrompt([item], "") === buildQuotedPrompt([quote], ""))
        ? quotesRef.current
        : [...quotesRef.current, quote];
      quotesRef.current = next;
      setQuotes(next);
      requestAnimationFrame(() => textareaRef.current?.focus());
    },
    setText(text: string) {
      const ta = textareaRef.current;
      if (ta) replaceTextareaRange(ta, 0, ta.value.length, text);
      syncText(text, text.length);
      setAtQuery(null);
    },
    pasteText(text: string) {
      if (!text) return; // Empty paste must not delete a selection.
      const ta = textareaRef.current;
      if (ta) replaceTextareaRange(ta, ta.selectionStart, ta.selectionEnd, text);
      const next = ta ? ta.value : valueRef.current + text;
      syncText(next, ta ? ta.selectionStart : next.length);
      setAtQuery(null);
    },
    insertText(text: string) {
      const ta = textareaRef.current;
      if (!ta) {
        setValue((v) => v + (v ? " " : "") + text);
        return;
      }
      const start = ta.selectionStart ?? ta.value.length;
      const end = ta.selectionEnd ?? ta.value.length;
      const before = ta.value.slice(0, start);
      const sep = before.length > 0 && !before.endsWith(" ") ? " " : "";
      replaceTextareaRange(ta, start, end, sep + text);
      syncFromTextarea(ta);
      setAtQuery(null);
    },
    addImages(files: File[]) {
      processImageFiles(files);
    },
    mentionImage(path: string) {
      setMentionedImages((prev) => prev.includes(path) ? prev : [...prev, path]);
      requestAnimationFrame(() => textareaRef.current?.focus());
    },
    removeAttachedImage(data: string) {
      const index = attachedImagesRef.current.findIndex((image) => image.data === data);
      if (index >= 0) removeImage(index);
    },
  }));

  const processImageFiles = useCallback(async (files: File[]) => {
    if (compact) return;
    const imageFiles = selectPromptImageFiles(files, attachedImagesRef.current.length + pendingImageCountRef.current);
    if (!imageFiles.length) return;
    const epoch = imageProcessEpochRef.current;
    if (!pendingImageCountRef.current) setFailedImages([]);
    pendingImageCountRef.current += imageFiles.length;
    try {
      const { images, failed } = await readPromptImageFiles(imageFiles);
      if (imageProcessEpochRef.current !== epoch) return;
      if (failed.length) setFailedImages((prev) => [...prev, ...failed]);

      // A restored submission can fill slots during the read. Only allocate previews that fit.
      const current = attachedImagesRef.current;
      const accepted = images.slice(0, Math.max(0, MAX_ATTACHED_IMAGES - current.length));
      if (!accepted.length) return;
      const previews = accepted.map(({ file, image }) => {
        try {
          return { ...image, previewUrl: URL.createObjectURL(file) };
        } catch {
          return draftImageToAttachedImage(image);
        }
      });
      attachedImagesRef.current = [...current, ...previews];
      setAttachedImages(attachedImagesRef.current);
    } finally {
      if (imageProcessEpochRef.current === epoch) pendingImageCountRef.current -= imageFiles.length;
    }
  }, [compact]);

  const moveImage = useCallback((from: number, to: number) => {
    setAttachedImages((prev) => {
      if (from === to || to < 0 || to >= prev.length) return prev;
      const next = [...prev];
      next.splice(to, 0, ...next.splice(from, 1));
      attachedImagesRef.current = next;
      return next;
    });
  }, []);

  const removeImage = useCallback((index: number) => {
    setAttachedImages((prev) => {
      const next = [...prev];
      const [removed] = next.splice(index, 1);
      if (removed) revokeImagePreview(removed);
      attachedImagesRef.current = next;
      return next;
    });
  }, []);

  const clearImages = useCallback(() => {
    attachedImagesRef.current = [];
    setAttachedImages((prev) => {
      prev.forEach(revokeImagePreview);
      return [];
    });
  }, []);

  const clearInput = useCallback(() => {
    resetImageReads();
    historyStashRef.current = null;
    applyComposerDraft({ message: "", skills: [], quotes: [] });
    if (draftKey) clearDraft(draftKey);
    if (draftKeyRef.current && draftKeyRef.current !== draftKey) clearDraft(draftKeyRef.current);
    clearImages();
    mentionedImagesRef.current = [];
    setMentionedImages([]);
  }, [applyComposerDraft, clearImages, draftKey, resetImageReads]);

  useEffect(() => {
    if (!draftKey || draftKeyRef.current !== draftKey) return;
    const draftValue = joinComposerDraft(attachedSkills, quotes, value);
    const persisted = setDraft(draftKey, {
      value: draftValue,
      images: attachedImages.map(imageToDraftImage),
    });
    setDraftPersistenceFailed(!persisted);
    onDraftChange?.(draftKey, draftValue, attachedImages.length);
  }, [attachedImages, attachedSkills, draftKey, onDraftChange, quotes, value]);

  useEffect(() => {
    const previousDraftKey = draftKeyRef.current;
    if (previousDraftKey === draftKey) return;

    if (previousDraftKey) {
      setDraft(previousDraftKey, {
        value: joinComposerDraft(attachedSkillsRef.current, quotesRef.current, valueRef.current),
        images: attachedImagesRef.current.map(imageToDraftImage),
      });
    }

    const draft = draftKey ? getDraft(draftKey) : null;
    draftKeyRef.current = draftKey;
    argumentDismissedRef.current = false;
    const nextValue = draft?.value ?? "";
    const nextText = splitComposerDraft(nextValue);
    const nextImages = draftImagesToAttachedImages(draft?.images);
    resetImageReads();
    applyComposerDraft(nextText, nextImages);
    if (draftKey) onDraftChange?.(draftKey, nextValue, nextImages.length);
  }, [applyComposerDraft, draftKey, onDraftChange, resetImageReads]);

  const resizeTextarea = useCallback(() => {
    if (textareaRef.current) measureComposerTextarea(textareaRef.current);
  }, []);

  useLayoutEffect(resizeTextarea, [value, fontSize, resizeTextarea]);

  useEffect(() => {
    const ta = textareaRef.current;
    if (!ta) return;
    let previousWidth = -1;
    const observer = new ResizeObserver(([entry]) => {
      // Height updates also notify the observer; only remeasure on width changes.
      if (entry.contentRect.width === previousWidth) return;
      previousWidth = entry.contentRect.width;
      resizeTextarea();
    });
    observer.observe(ta);
    return () => observer.disconnect();
  }, [resizeTextarea]);

  useEffect(() => {
    const ta = textareaRef.current;
    if (!ta) return;
    // Only native newline edits reach here: send-key swaps stay in keydown.
    const continueList = (event: InputEvent) => {
      if (event.inputType !== "insertLineBreak" || !event.cancelable || event.isComposing || isComposingRef.current) return;
      const edit = getMarkdownListContinuation(ta.value, ta.selectionStart, ta.selectionEnd);
      if (!edit) return;
      event.preventDefault();
      replaceTextareaRange(ta, edit.start, edit.end, edit.text);
      syncFromTextarea(ta);
    };
    ta.addEventListener("beforeinput", continueList);
    return () => ta.removeEventListener("beforeinput", continueList);
  }, [syncFromTextarea]);

  useEffect(() => {
    return () => {
      imageProcessEpochRef.current += 1;
      attachedImagesRef.current.forEach(revokeImagePreview);
    };
  }, []);

  useLayoutEffect(() => {
    if (builtinCommandPending) {
      const cancelRestore = (event: Event) => {
        if (event.target !== builtinCommandFocusRef.current?.textarea) builtinCommandFocusRef.current = null;
      };
      const cancelOnTab = (event: globalThis.KeyboardEvent) => {
        if (event.key === "Tab") builtinCommandFocusRef.current = null;
      };
      document.addEventListener("pointerdown", cancelRestore, true);
      document.addEventListener("focusin", cancelRestore, true);
      document.addEventListener("keydown", cancelOnTab, true);
      return () => {
        document.removeEventListener("pointerdown", cancelRestore, true);
        document.removeEventListener("focusin", cancelRestore, true);
        document.removeEventListener("keydown", cancelOnTab, true);
      };
    }
    const saved = builtinCommandFocusRef.current;
    builtinCommandFocusRef.current = null;
    // Restore only focus the command lock took away, after the enabling DOM commit.
    if (saved?.textarea.isConnected && document.activeElement === document.body
      && !document.querySelector('dialog[open], [aria-modal="true"]')) {
      saved.textarea.focus({ preventScroll: true });
      if (saved.textarea.value === saved.value) saved.textarea.setSelectionRange(saved.start, saved.end, saved.direction);
    }
  }, [builtinCommandPending]);

  const runBuiltinCommand = useCallback(async (msg: string): Promise<boolean> => {
    if (isEditing || attachedImages.length || quotes.length || attachedSkills.length || !msg.startsWith("/") || !onBuiltinCommand) return false;
    if (builtinCommandPendingRef.current) return true;
    const textarea = textareaRef.current;
    builtinCommandFocusRef.current = textarea && document.activeElement === textarea
      ? { textarea, value: textarea.value, start: textarea.selectionStart, end: textarea.selectionEnd, direction: textarea.selectionDirection }
      : null;
    builtinCommandPendingRef.current = true;
    setBuiltinCommandPending(true);
    const key = draftKeyRef.current;
    const release = key && getBuiltinSlashCommand(msg) ? holdIssuedCommand(key, msg) : undefined;
    try {
      const result = await onBuiltinCommand(msg);
      if (!result.handled) return false;
      if (!result.error && !pendingImageCountRef.current && canClearBuiltinCommandInput(valueRef.current, attachedImagesRef.current.length, msg)) clearInput();
      return true;
    } finally {
      release?.();
      builtinCommandPendingRef.current = false;
      setBuiltinCommandPending(false);
    }
  }, [isEditing, attachedImages.length, quotes.length, attachedSkills.length, clearInput, onBuiltinCommand]);

  const handleSend = useCallback(async () => {
    if (disabled || questionWaiting || pendingImageCountRef.current > 0) return;
    const msg = value.trim();
    if (exceedsAttachedImageSendLimit(attachedImages.length)) return;
    const outgoing = buildComposerPrompt(attachedSkills, quotes, prependImageMentions(msg, mentionedImages));
    if (!outgoing && !attachedImages.length) return;
    onAudioUnlock?.();
    const builtinAllowed = !isStreaming || canRunBuiltinSlashCommandWhileStreaming(msg);
    if (builtinAllowed && await runBuiltinCommand(msg)) return;
    if (isStreaming || pendingImageCountRef.current > 0 || attachedImagesRef.current !== attachedImages) return;
    const images = attachedImages.length ? attachedImages : undefined;
    clearInput();
    onSend(outgoing, images);
    // Touch: dismiss the keyboard so the reply is readable; desktop keeps focus for follow-ups.
    if (window.matchMedia("(hover: none)").matches) (document.activeElement as HTMLElement | null)?.blur();
  }, [disabled, questionWaiting, value, attachedSkills, quotes, attachedImages, mentionedImages, isStreaming, runBuiltinCommand, onSend, clearInput, onAudioUnlock]);

  // `/Users/` from the @ menu starts the draft with a slash while that menu goes on inside it.
  const slashQuery = !compact && !atQuery?.folder && value.startsWith("/") && !/\s/.test(value.slice(1))
    ? value.slice(1).toLowerCase()
    : null;

  const filteredSlashCommands = (() => {
    if (slashQuery === null) return [];
    if (attachedSkills.length > 0) {
      const attachedSet = new Set(attachedSkills);
      const remainingSkills = (slashCommands ?? []).filter(
        (command) => command.source === "skill" && command.name.startsWith("skill:") && !attachedSet.has(command.name.slice("skill:".length)),
      );
      return filterSlashCommands(remainingSkills, slashQuery, t);
    }
    const builtinCommands = isStreaming
      ? BUILTIN_SLASH_COMMANDS.filter((command) => command.availableWhileStreaming)
      : BUILTIN_SLASH_COMMANDS;
    const commands = [...builtinCommands, ...(slashCommands ?? [])];
    return filterSlashCommands(commands, slashQuery, t);
  })();

  const {
    commands: displayedSlashCommands,
    groups: groupedSlashCommands,
  } = buildSlashCommandLayout(filteredSlashCommands, skillDormancy, slashQuery ?? "");

  const argumentCaret = cursorPosition ?? value.length;
  const argumentTarget = !compact && textareaFocused && selectionCollapsed && !composing && !disabled && !extensionUiOpen
    ? getSlashArgumentTarget(value, argumentCaret)
    : null;
  const hasSlashContext = slashQuery !== null || Boolean(argumentTarget && onLoadArgumentCompletions);
  const argumentCommand = argumentTarget && !BUILTIN_SLASH_COMMANDS.some(({ name }) => name === argumentTarget.name)
    ? slashCommands?.find(({ name, source }) => source === "extension" && name === argumentTarget.name)?.name
    : undefined;
  const argumentItems = argumentCommand && argumentResult?.snapshot.draftKey === draftKey
    && argumentResult?.snapshot.value === value && argumentResult.snapshot.caret === argumentCaret
    ? argumentResult.items
    : null;
  const showSlashMenu = !extensionUiOpen && (Boolean(argumentItems) || (slashMenuOpen && slashQuery !== null));
  const showAtMenu = !extensionUiOpen && atMenuOpen && !argumentItems;
  const slashItemCount = argumentItems?.length ?? displayedSlashCommands.length;
  const { index: slashActiveIndex, setIndex: setSlashActiveIndex, items: slashItemRefs, navigate: navigateSlash } = useListboxNavigation(slashItemCount, showSlashMenu);
  const slashGroups = argumentItems
    ? [{ source: null, items: argumentItems.map((completion, index) => ({ completion, index })) }]
    : groupedSlashCommands;

  useLayoutEffect(() => {
    setArgumentResult(null);
    if (!argumentCommand || !onLoadArgumentCompletions || argumentDismissedRef.current) return;
    const target = getSlashArgumentTarget(value, argumentCaret);
    if (!target) return;
    const controller = new AbortController();
    const snapshot = { value, caret: argumentCaret, draftKey, signal: controller.signal };
    const isCurrent = () => isCurrentSlashArgumentSnapshot(snapshot, textareaRef.current, draftKeyRef.current, isComposingRef.current);
    argumentRequestRef.current = controller;
    const timer = setTimeout(async () => {
      try {
        if (!isCurrent()) return;
        const items = await onLoadArgumentCompletions(argumentCommand, target.prefix, controller.signal);
        if (!items?.length || !isCurrent()) return;
        const exact = target.prefix ? items.findIndex(({ value }) => value === target.prefix) : -1;
        const partial = target.prefix ? items.findIndex(({ value }) => value.startsWith(target.prefix)) : -1;
        setSlashActiveIndex(exact >= 0 ? exact : Math.max(0, partial));
        setArgumentResult({ snapshot, items });
      } catch { /* Completion is optional; failures leave the palette closed. */ }
      finally {
        if (argumentRequestRef.current === controller) argumentRequestRef.current = null;
      }
    }, 100);
    return () => {
      clearTimeout(timer);
      controller.abort();
      if (argumentRequestRef.current === controller) argumentRequestRef.current = null;
    };
  }, [argumentCommand, argumentCaret, value, draftKey, cwd, onLoadArgumentCompletions, setSlashActiveIndex]);

  const slashUsage = (() => {
    if (compact) return null;
    const cursor = cursorPosition ?? value.length;
    const beforeCursor = value.slice(0, cursor);
    if (beforeCursor.includes("\n")) return null;
    const match = /^\/([^\s]+)\s(.*)$/.exec(beforeCursor);
    if (!match || !BUILTIN_SIGNATURES[match[1]]) return null;
    return {
      command: match[1],
      signature: BUILTIN_SIGNATURES[match[1]],
      hasArgument: match[2].trim().length > 0,
    };
  })();

  const slashCommandCountLabel = filteredSlashCommands.length === 1
    ? t(slashQuery ? "chat.match" : "chat.command")
    : t(slashQuery ? "chat.matches" : "chat.commands", { count: filteredSlashCommands.length });
  const hasInputText = Boolean(value.trim());
  const imageSendBlocked = exceedsAttachedImageSendLimit(attachedImages.length);
  const hasAttachments = attachedImages.length > 0 || mentionedImages.length > 0 || quotes.length > 0 || attachedSkills.length > 0;
  const canQueueStreamingMessage = !imageSendBlocked && (hasInputText || hasAttachments);
  const canSendMessage = !disabled && !questionWaiting && !imageSendBlocked && (hasInputText || hasAttachments);
  // Warn when images are attached but the selected model is known not to accept
  // image input (#584), including a resolved default. Unknown models stay silent.
  const showImageUnsupportedWarning = (
    attachedImages.length > 0
    && !modelSupportsImageInput(model, allModelList ?? modelList)
    && !imageWarningDismissed
  );
  useEffect(() => {
    if (attachedImages.length === 0) setImageWarningDismissed(false);
  }, [attachedImages.length]);

  // ── @ file autocomplete ──────────────────────────────────────────────────
  // Recomputed from the text before the caret on every change/caret move.
  // Disabled entirely when there is no cwd (new session without a directory).
  const updateAtQuery = useCallback((text: string, cursor: number | null) => {
    if (!cwd) {
      setAtQuery(null);
      return;
    }
    const pos = cursor ?? text.length;
    const picked = pickedFileRef.current;
    if (picked && text.slice(0, pos) === `${picked.before}${picked.inserted} `) {
      setAtQuery(null);
      return;
    }
    pickedFileRef.current = undefined;
    setAtQuery((previous) => nextAtQuery(
      picked ? { start: picked.before.length, query: "", quoted: false, folder: picked } : previous, text, pos,
    ));
  }, [cwd]);

  const atQueryText = atQuery?.query ?? null;
  // A token naming a directory as the filesystem has it (`../`, `./`, `~/`, absolute,
  // Windows, UNC) lists that directory on demand instead of filtering the project index.
  const atPathQuery = atQueryText !== null && isOutsideCwdPathQuery(atQueryText) ? atQueryText : null;
  const atLocalMatches: FileIndexEntry[] = React.useMemo(() => (
    atQueryText !== null && atPathQuery === null && fileIndex && fileIndex.cwd === cwd
      ? filterFileEntries(fileIndex.entries, atQueryText)
      : []
  ), [atQueryText, atPathQuery, fileIndex, cwd]);

  // When the client index is truncated (repo larger than the index cap),
  // local filtering cannot see deep files, so queries are also ranked
  // server-side against the full listing. Local matches render immediately
  // and are replaced when the (debounced) server result for the current
  // query arrives; stale responses are ignored via the query/cwd tag.
  const needsServerSearch = Boolean(atPathQuery === null && atQueryText && fileIndex?.clientTruncated && fileIndex.cwd === cwd);
  useEffect(() => {
    if (!needsServerSearch || !cwd || !atQueryText) return;
    const fetchCwd = cwd;
    const query = atQueryText;
    const timer = setTimeout(() => {
      fetch(`/api/file-index?cwd=${encodeURIComponent(fetchCwd)}&q=${encodeURIComponent(query)}`)
        .then((res) => {
          if (!res.ok) throw new Error(`file search failed: ${res.status}`);
          return res.json() as Promise<{ matches?: FileIndexEntry[] }>;
        })
        .then((data) => setAtServerResult({ cwd: fetchCwd, query, matches: data.matches ?? [] }))
        .catch(() => {
          // Keep showing local matches; the next keystroke retries.
        });
    }, 150);
    return () => clearTimeout(timer);
  }, [needsServerSearch, atQueryText, cwd]);

  const serverResultInUse = needsServerSearch
    && atServerResult !== null
    && atServerResult.cwd === cwd
    && atServerResult.query === atQueryText;
  // One debounced request per paused prefix. While the next is in flight, the last listing
  // of the same directory (and cwd: another session's `../` is another folder) narrows
  // locally, so typing on inside a directory never blanks the menu.
  const pathListing = useDebouncedQuery<PathListingResponse>(
    atPathQuery !== null && cwd
      ? `/api/file-index/browse?cwd=${encodeURIComponent(cwd)}&path=${encodeURIComponent(atPathQuery)}`
      : null,
  );
  const pathListingData = pathListing.data;
  const lastPathListingRef = useRef<{ cwd: string; query: string; data: PathListingResponse } | null>(null);
  useEffect(() => {
    if (pathListingData && atPathQuery !== null && cwd) lastPathListingRef.current = { cwd, query: atPathQuery, data: pathListingData };
  }, [pathListingData, atPathQuery, cwd]);
  const atMatches: FileIndexEntry[] = React.useMemo(() => {
    if (atPathQuery !== null) {
      const last = lastPathListingRef.current?.cwd === cwd ? lastPathListingRef.current : null;
      return (pathListingData?.entries ?? narrowPathListing(atPathQuery, last)).slice(0, AT_RESULT_LIMIT);
    }
    return serverResultInUse && atServerResult ? atServerResult.matches : atLocalMatches;
  }, [atPathQuery, pathListingData, cwd, serverResultInUse, atServerResult, atLocalMatches]);
  // A listing's label counts its whole answer, a lower bound when the server capped it.
  const atMatchCount = atPathQuery !== null && pathListingData ? pathListingData.entries?.length ?? 0 : atMatches.length;
  const atMatchCountCapped = atPathQuery !== null && Boolean(pathListingData?.truncated);
  const { index: atActiveIndex, setIndex: setAtActiveIndex, items: atItemRefs, navigate: navigateAt } = useListboxNavigation(atMatches.length, showAtMenu && atQuery !== null);

  // Open/reset the menu whenever the @token appears or changes (mirrors the
  // slash menu: Escape closes it, the next keystroke re-opens it).
  const atTokenKey = atQuery === null ? null : `${atQuery.start}:${atQuery.quoted ? 1 : 0}:${atQuery.query}`;
  useEffect(() => {
    setAtMenuOpen(atTokenKey !== null);
    setAtActiveIndex(0);
  }, [atTokenKey, setAtActiveIndex]);

  // Fetch the file index when the menu opens. The server caches per cwd for
  // ~10s, so re-opening refreshes cheaply; while typing nothing refetches.
  // A path query never reads it: the index holds only the cwd's files.
  const atTokenActive = atQuery !== null && atPathQuery === null;
  useEffect(() => {
    if (!atTokenActive || !cwd) return;
    const meta = fileIndexMetaRef.current;
    if (meta && meta.cwd === cwd && Date.now() - meta.fetchedAt < 10_000) return;
    if (fileIndexFetchingRef.current === cwd) return;
    fileIndexFetchingRef.current = cwd;
    const fetchCwd = cwd;
    setFileIndexLoading(true);
    fetch(`/api/file-index?cwd=${encodeURIComponent(fetchCwd)}`)
      .then((res) => {
        if (!res.ok) throw new Error(`file index failed: ${res.status}`);
        return res.json() as Promise<{
          files?: string[];
          clientTruncated?: boolean;
          serverHardTruncated?: boolean;
        }>
      })
      .then((data) => {
        setFileIndex({
          cwd: fetchCwd,
          entries: buildEntriesFromFiles(data.files ?? []),
          clientTruncated: !!data.clientTruncated,
          serverHardTruncated: !!data.serverHardTruncated,
        });
        fileIndexMetaRef.current = { cwd: fetchCwd, fetchedAt: Date.now() };
      })
      .catch(() => {
        // Leave any previous index in place; next open retries.
        fileIndexMetaRef.current = null;
      })
      .finally(() => {
        fileIndexFetchingRef.current = null;
        setFileIndexLoading(false);
      });
  }, [atTokenActive, cwd]);

  const applyAtCompletion = useCallback((entry: FileIndexEntry) => {
    if (!atQuery) return;
    const ta = textareaRef.current;
    if (!ta) return;
    const cursor = ta.selectionStart;
    const replaceEnd = atReplaceEnd(atQuery, ta.value, cursor);
    const insert = buildAtInsertText(entry.path, entry.isDir, atQuery.quoted);
    const newPos = atQuery.start + insert.cursorOffset;
    replaceTextareaRange(ta, atQuery.start, replaceEnd, insert.text, insert.cursorOffset);
    syncText(ta.value, newPos);
    // Quoted directories put the caret before their closing quote for drill-down.
    const before = ta.value.slice(0, atQuery.start);
    pickedFileRef.current = entry.isDir ? undefined : { before, inserted: insert.text.trimEnd() };
    const folder = entry.isDir ? { before, inserted: insert.text.slice(0, insert.cursorOffset) } : undefined;
    setAtQuery(nextAtQuery(folder ? { ...atQuery, folder } : null, ta.value, newPos));
  }, [atQuery, syncText]);

  const dismissHistoryMenu = useCallback(() => {
    const stash = historyStashRef.current;
    historyStashRef.current = null;
    if (stash) syncText(stash.text);
    setHistoryMenuOpen(false);
  }, [syncText]);

  const applyHistoryInput = useCallback((historyText: string) => {
    const draft = splitComposerDraft(historyText, { allowBareFinal: true });
    historyStashRef.current = null;
    applyComposerDraft(draft, undefined, draft.message.length);
    setHistoryActiveIndex(0);
    focusTextareaAt(textareaRef, draft.message.length);
  }, [applyComposerDraft, setHistoryActiveIndex]);

  const applySlashCommand = useCallback((command: SlashCommandPaletteItem) => {
    if (command.source === "skill" && command.name.startsWith("skill:")) {
      const skillName = command.name.slice("skill:".length);
      if (skillName) {
        const nextSkills = attachedSkillsRef.current.includes(skillName)
          ? attachedSkillsRef.current
          : [...attachedSkillsRef.current, skillName];
        attachedSkillsRef.current = nextSkills;
        setAttachedSkills(nextSkills);
        syncText("", 0);
        setSlashMenuOpen(false);
        setSlashActiveIndex(0);
        focusTextareaAt(textareaRef, 0);
        return;
      }
    }
    const nextValue = `/${command.name} `;
    syncText(nextValue, nextValue.length);
    setSlashMenuOpen(false);
    setSlashActiveIndex(0);
    focusTextareaAt(textareaRef, nextValue.length);
  }, [setSlashActiveIndex, syncText]);

  const applySlashSuggestion = useCallback((index: number) => {
    const item = argumentItems?.[index];
    if (!item) {
      const command = displayedSlashCommands[index];
      if (command) applySlashCommand(command);
      return;
    }
    const ta = textareaRef.current;
    if (!ta || !argumentResult || !isCurrentSlashArgumentSnapshot(argumentResult.snapshot, ta, draftKeyRef.current, isComposingRef.current)) return;
    const target = getSlashArgumentTarget(ta.value, ta.selectionStart);
    if (!target) return;
    // The native helper emits input synchronously; suppress after it has notified React.
    if (target.prefix !== item.value) replaceTextareaRange(ta, target.start, target.end, item.value);
    argumentDismissedRef.current = true;
    closeArgumentMenu();
    setAtMenuOpen(false);
    syncFromTextarea(ta);
    setSelectionCollapsed(true);
  }, [argumentItems, argumentResult, displayedSlashCommands, applySlashCommand, closeArgumentMenu, syncFromTextarea]);

  const sendQueued = useCallback((mode: "steer" | "followup") => {
    if (isEditing || questionWaiting || pendingImageCountRef.current > 0 || attachedImagesRef.current !== attachedImages) return;
    const msg = value.trim();
    if (exceedsAttachedImageSendLimit(attachedImages.length)) return;
    const outgoing = buildComposerPrompt(attachedSkills, quotes, prependImageMentions(msg, mentionedImages));
    if (!outgoing && !attachedImages.length) return;
    onAudioUnlock?.();
    if (!attachedImages.length && !quotes.length && !attachedSkills.length && onBuiltinCommand && canRunBuiltinSlashCommandWhileStreaming(msg)) {
      void runBuiltinCommand(msg);
      return;
    }
    if (!attachedImages.length && !quotes.length && !attachedSkills.length && outgoing.startsWith("!")) {
      clearInput();
      onSend(outgoing);
      return;
    }
    const streamingBehavior = mode === "steer" ? "steer" : "followUp";
    const images = attachedImages.length ? attachedImages : undefined;
    if (outgoing.startsWith("/") && !quotes.length && onPromptWithStreamingBehavior) {
      clearInput();
      onPromptWithStreamingBehavior(outgoing, streamingBehavior, images);
      return;
    }
    clearInput();
    if (mode === "steer" && onSteer) {
      onSteer(outgoing, images);
    } else if (mode === "followup" && onFollowUp) {
      onFollowUp(outgoing, images);
    }
  }, [isEditing, questionWaiting, value, attachedSkills, quotes, attachedImages, mentionedImages, onBuiltinCommand, onPromptWithStreamingBehavior, onSend, onSteer, onFollowUp, clearInput, onAudioUnlock, runBuiltinCommand]);

  const handleKeyDown = useCallback(
    (e: KeyboardEvent<HTMLTextAreaElement>) => {
      const { send: sendShortcut, composing: isComposing, recentlyComposed } = composerKeyIntent(
        e, effectiveSendKey(getStoredSendKey(), isMobile), isComposingRef.current, Date.now() - lastCompositionEndAtRef.current,
      );

      if (sendShortcut && (isComposing || recentlyComposed)) {
        if (recentlyComposed) e.preventDefault();
        return;
      }

      // Hidden menus (an extension dialog is open) leave their keys to the composer.
      if (showHistoryMenu && !isComposing) {
        if (navigateHistory(e)) return;
        if (e.key === "Escape") {
          e.preventDefault();
          dismissHistoryMenu();
          return;
        }
        if ((e.key === "Tab" || sendShortcut) && inputHistory[historyActiveIndex]) {
          e.preventDefault();
          applyHistoryInput(inputHistory[historyActiveIndex]);
          return;
        }
      }

      if (!isComposing && e.key === "Escape" && (showSlashMenu || argumentRequestRef.current)) {
        e.preventDefault();
        argumentDismissedRef.current = true;
        closeArgumentMenu();
        setSlashMenuOpen(false);
        return;
      }
      if (showSlashMenu && !isComposing) {
        if (navigateSlash(e)) return;
        const selectedCommand = displayedSlashCommands[slashActiveIndex];
        const acceptArgument = !!argumentItems && e.key === "Enter" && (!e.shiftKey || sendShortcut) && !recentlyComposed;
        if ((e.key === "Tab" || acceptArgument) && slashActiveIndex < slashItemCount) {
          e.preventDefault();
          applySlashSuggestion(slashActiveIndex);
          return;
        }
        if (sendShortcut && selectedCommand) {
          e.preventDefault();
          const canSubmitNow = !isStreaming
            || (selectedCommand.source === "builtin" && selectedCommand.availableWhileStreaming === true);
          if (canSubmitNow && isExactSlashCommand(value, selectedCommand)) {
            setSlashMenuOpen(false);
            void handleSend();
          } else {
            applySlashCommand(selectedCommand);
          }
          return;
        }
      }

      // @ file menu — skip while composing so IME candidate navigation
      // (arrows/Enter/Tab) is never intercepted.
      if (showAtMenu && atQuery !== null && !isComposing) {
        if (navigateAt(e)) return;
        if (e.key === "Escape") {
          e.preventDefault();
          setAtMenuOpen(false);
          return;
        }
        if ((e.key === "Tab" || sendShortcut) && atMatches[atActiveIndex]) {
          e.preventDefault();
          applyAtCompletion(atMatches[atActiveIndex]);
          return;
        }
      }

      if (e.key === "Backspace" && !value && !isComposing && attachedSkillsRef.current.length > 0) {
        e.preventDefault();
        const next = attachedSkillsRef.current.slice(0, -1);
        attachedSkillsRef.current = next;
        setAttachedSkills(next);
        return;
      }

      if (e.key === "ArrowUp" && !value && attachedSkillsRef.current.length === 0 && !isComposing && !isStreaming && inputHistory.length > 0) {
        e.preventDefault();
        setSlashMenuOpen(false);
        setAtMenuOpen(false);
        historyStashRef.current = { text: value };
        setHistoryActiveIndex(inputHistory.length - 1);
        setHistoryMenuOpen(true);
        return;
      }

      if (e.key === "Escape" && (imageMenuOpen || controlsMenuOpen || sendMenuOpen)) {
        e.preventDefault();
        setImageMenuOpen(false);
        setControlsMenuOpen(false);
        setSendMenuOpen(false);
        setControlsView("root");
        return;
      }

      const menuOpen = showHistoryMenu || showSlashMenu || (showAtMenu && atQuery !== null) || imageMenuOpen || controlsMenuOpen || sendMenuOpen;
      const pageStep = onPageTranscript && !menuOpen && !isComposing ? transcriptPageStep(e) : 0;
      if (pageStep) {
        e.preventDefault();
        onPageTranscript?.(pageStep);
        return;
      }

      // Esc stops the agent when no slash/@/history menu or IME composition is active.
      if (e.key === "Escape" && !isComposing && isStreaming && !extensionUiWaiting && onAbort) {
        e.preventDefault();
        onAbort();
        return;
      }

      if (sendShortcut) {
        e.preventDefault();
        if (isStreaming && (onSteer || onFollowUp)) {
          sendQueued((e.altKey && onFollowUp) || !onSteer ? "followup" : "steer");
        } else {
          // A shell or direct image run has no queue: say why Enter did nothing.
          if (isStreaming && canQueueStreamingMessage && !canRunBuiltinSlashCommandWhileStreaming(value.trim())) {
            setSendHeld(true);
          }
          handleSend();
        }
      }
    },
    [isMobile, navigateHistory, navigateSlash, navigateAt, setHistoryActiveIndex, isStreaming, canQueueStreamingMessage, onSteer, onFollowUp, onAbort, onPageTranscript, extensionUiWaiting, imageMenuOpen, controlsMenuOpen, sendMenuOpen, showSlashMenu, slashItemCount, argumentItems, displayedSlashCommands, slashActiveIndex, applySlashCommand, applySlashSuggestion, closeArgumentMenu, sendQueued, handleSend, showAtMenu, atQuery, atMatches, atActiveIndex, applyAtCompletion, showHistoryMenu, inputHistory, historyActiveIndex, applyHistoryInput, dismissHistoryMenu, value]
  );

  const handlePaste = useCallback((e: React.ClipboardEvent<HTMLTextAreaElement>) => {
    pendingPasteRef.current = null;
    const files = compact ? [] : pastedFiles(e.clipboardData);
    if (files.length) {
      e.preventDefault();
      onAttachFiles?.(files);
      return;
    }

    const html = e.clipboardData.getData("text/html");
    const text = e.clipboardData.getData("text/plain");
    if (text) {
      // Chrome can abandon default insertion when dictation restores the clipboard mid-paste.
      const ta = e.currentTarget;
      const native = e.nativeEvent;
      const before = ta.value;
      const start = ta.selectionStart;
      const end = ta.selectionEnd;
      const paste = {};
      pendingPasteRef.current = paste;
      setTimeout(() => {
        if (pendingPasteRef.current !== paste) return;
        pendingPasteRef.current = null;
        if (!canRecoverNativePaste(ta, textareaRef.current, before, native.defaultPrevented)) return;
        replaceTextareaRange(ta, start, end, text);
        syncFromTextarea(ta);
        setHistoryMenuOpen(false);
        updateAtQuery(ta.value, ta.selectionStart);
      }, 0);
    }
    if (!html || !text) return;
    const parsed = new DOMParser().parseFromString(html, "text/html");
    const links = Array.from(parsed.querySelectorAll("a[href]"), (link) => {
      const label = link.textContent ?? "";
      const range = parsed.createRange();
      range.setStart(parsed.body, 0);
      range.setEndBefore(link);
      return {
        label,
        href: link.getAttribute("href")?.trim() ?? "",
        occurrence: label ? range.toString().split(label).length - 1 : 0,
      };
    });
    const markdown = replaceLinksWithMarkdown(text, links);
    if (markdown === null) return;

    const ta = e.currentTarget;
    const start = ta.selectionStart;
    const nextValue = ta.value.slice(0, start) + markdown + ta.value.slice(ta.selectionEnd);
    e.preventDefault();
    syncText(nextValue);
    setHistoryMenuOpen(false);
    updateAtQuery(nextValue, start + markdown.length);
    focusTextareaAt(textareaRef, start + markdown.length, ta);
  }, [compact, onAttachFiles, syncFromTextarea, syncText, updateAtQuery]);

  useEffect(() => {
    setSlashMenuOpen(slashQuery !== null);
    setSlashActiveIndex(0);
    if (!hasSlashContext) {
      slashCommandsRequestedRef.current = null;
      return;
    }
    const requested = slashCommandsRequestedRef.current;
    if (onLoadSlashCommands && (!requested || requested.draftKey !== draftKey || requested.cwd !== cwd)) {
      const request = { draftKey, cwd };
      slashCommandsRequestedRef.current = request;
      Promise.resolve(onLoadSlashCommands()).catch(() => {
        if (slashCommandsRequestedRef.current === request) slashCommandsRequestedRef.current = null;
      });
    }
  }, [slashQuery, hasSlashContext, draftKey, cwd, onLoadSlashCommands, setSlashActiveIndex]);

  // Lazy-load skill dormancy (disable-model-invocation) each time the slash
  // palette opens, so toggles made in the skills panel are reflected on the
  // next open. Failures degrade silently to the unannotated palette.
  useEffect(() => {
    if (!slashMenuOpen || !cwd) return;
    const requestCwd = cwd;
    let cancelled = false;
    setSkillDormancyState({ cwd: requestCwd, values: {} });
    fetch(`/api/skills?cwd=${encodeURIComponent(requestCwd)}`)
      .then((res) => {
        if (!res.ok) throw new Error(`skills fetch failed: ${res.status}`);
        return res.json() as Promise<Partial<SkillsResponse>>;
      })
      .then((data) => {
        if (cancelled) return;
        const dormancy: Record<string, boolean> = {};
        for (const skill of data.skills ?? []) dormancy[skill.name] = skill.disableModelInvocation;
        setSkillDormancyState({ cwd: requestCwd, values: dormancy });
      })
      .catch(() => {
        if (!cancelled) setSkillDormancyState({ cwd: requestCwd, values: {} });
      });
    return () => {
      cancelled = true;
    };
  }, [slashMenuOpen, cwd]);

  // Build model options: prefer modelList (has provider info), fallback to modelNames
  const modelOptions = useMemo<ModelSelectorOption[]>(() => {
    const next: ModelSelectorOption[] = modelList && modelList.length > 0
      ? modelList.map((m) => ({ provider: m.provider, modelId: m.id, name: m.name, modelOrder: m.modelOrder }))
      : Object.entries(modelNames ?? {}).map(([modelId, name]) => ({
          provider: model?.provider ?? "unknown",
          modelId,
          name,
        }));
    // A session may run a model outside `enabledModels`: list it so the menu shows the choice.
    const outsideModel = model && !next.some((m) => m.provider === model.provider && m.modelId === model.modelId)
      ? allModelList?.find((m) => m.provider === model.provider && m.id === model.modelId)
      : undefined;
    if (outsideModel) {
      next.push({ provider: outsideModel.provider, modelId: outsideModel.id, name: outsideModel.name, modelOrder: outsideModel.modelOrder });
    }
    return next;
  }, [allModelList, model, modelList, modelNames]);

  const compactSavedTokens = compactResult
    ? Math.max(0, compactResult.tokensBefore - compactResult.estimatedTokensAfter)
    : 0;
  const compactResultText = compactResult
    ? `${compactResult.reason && compactResult.reason !== "manual" ? `${compactResult.reason[0].toUpperCase()}${compactResult.reason.slice(1)} ` : t("chat.compacted")} ${formatTokensK(compactResult.tokensBefore)} -> ${formatTokensK(compactResult.estimatedTokensAfter)} tokens (${t("chat.tokensSaved", { saved: formatTokensK(compactSavedTokens) })})`
    : null;
  const rawToolPresetLabel = (Object.entries(TOOL_PRESET_MAP).find(([, v]) => v === (toolPreset ?? CONFIGURED_TOOL_PRESET))?.[0] ?? "configured") as ToolPresetLabel;
  const toolPresetLabel = t(TOOL_PRESET_NAME_KEYS[rawToolPresetLabel]);
  const toolPresetOffDefault = rawToolPresetLabel !== "configured";
  const showSessionMenu = Boolean(onToolPresetChange || onCompact);

  // Close dropdowns on outside click
  useEffect(() => {
    const handler = (e: Event) => {
      const target = e.target as Node;
      if (imageMenuRef.current && !imageMenuRef.current.contains(target)) {
        setImageMenuOpen(false);
        setAttachView("root");
        setAttachFlyout(null);
      }
      if (controlsMenuRef.current && !controlsMenuRef.current.contains(target)) {
        setControlsMenuOpen(false);
        setControlsView("root");
        setControlsFlyout(null);
      }
      if (sendMenuRef.current && !sendMenuRef.current.contains(target)) {
        setSendMenuOpen(false);
      }
      if ((slashMenuRef.current || argumentRequestRef.current) && !slashMenuRef.current?.contains(target) && !textareaRef.current?.contains(target)) {
        closeArgumentMenu();
        setSlashMenuOpen(false);
      }
      if (atMenuRef.current && !atMenuRef.current.contains(target) && !textareaRef.current?.contains(target)) {
        setAtMenuOpen(false);
      }
      if (historyMenuRef.current && !historyMenuRef.current.contains(target) && !textareaRef.current?.contains(target)) {
        dismissHistoryMenu();
      }
    };
    document.addEventListener("pointerdown", handler);
    return () => {
      document.removeEventListener("pointerdown", handler);
    };
  }, [closeArgumentMenu, dismissHistoryMenu, setAttachFlyout, setControlsFlyout]);

  const contextPercent = contextUsage && contextUsage.contextWindow > 0
    ? contextUsage.percent ?? (contextUsage.tokens !== null ? (contextUsage.tokens / contextUsage.contextWindow) * 100 : null)
    : null;

  const contextNearFull = contextPercent !== null && contextPercent >= 85;
  // A dismissed reminder comes back after the context drops below the line (a compaction) and refills.
  useEffect(() => {
    if (!contextNearFull) setContextTrayDismissed(false);
  }, [contextNearFull]);

  // Context usage is a readout: it opens the usage panel, never compacts. Color only past 70%.
  const renderContextUsageWidget = () => {
    if (!contextUsage || contextUsage.contextWindow <= 0) return null;
    const windowTokens = contextUsage.contextWindow;
    const tokens = contextUsage.tokens;
    // Reading unknown (right after a compaction): empty ring, "?" tokens; the pill still opens the panel.
    const percent = contextPercent ?? 0;
    const isHigh = percent >= 85;
    const isWarning = percent >= 70 && !isHigh;
    const remaining = tokens !== null ? Math.max(0, windowTokens - tokens) : null;
    const costLabel = sessionCost == null
      ? null
      : sessionCost >= 0.01 ? `$${sessionCost.toFixed(2)}` : sessionCost > 0 ? `<$0.01` : "$0.00";
    const timing = formatModelTiming(modelTiming);
    const tooltip = [
      `${t("chat.contextUsage")}: ${tokens !== null ? formatTokensK(tokens) : "?"} / ${formatTokensK(windowTokens)} (${contextPercent !== null ? `${contextPercent.toFixed(1)}%` : "?"})`,
      remaining !== null ? `${t("chat.contextRemaining")}: ${formatTokensK(remaining)}` : null,
      cacheHitRate !== null && cacheHitRate !== undefined
        ? `${t("session.cacheHitRate")}: ${cacheHitRate.toFixed(1)}%`
        : null,
      timing && `${t("session.performance")}: ${timing.text}`,
      costLabel && `${t("usage.cost")}: ${costLabel}`,
      isHigh ? t("chat.contextHighWarning") : null,
    ].filter(Boolean).join("\n");

    return (
      <button
        type="button"
        className={`composer-btn chat-input-context${isHigh ? " is-high" : isWarning ? " is-warning" : ""}`}
        aria-pressed={onOpenSessionStats ? Boolean(statsOpen) : undefined}
        onClick={onOpenSessionStats}
        title={tooltip}
        aria-label={tooltip}
        data-top-panel-trigger={onOpenSessionStats ? "session" : undefined}
        aria-controls={onOpenSessionStats ? "workspace-top-panel" : undefined}
      >
        {/* A ring drawn square: it fills clockwise from the top and closes when the window is full. */}
        <svg width="12" height="12" viewBox="0 0 12 12" fill="none" stroke="currentColor" aria-hidden="true">
          <path d="M6 1H11V11H1V1Z" strokeWidth="2" opacity="0.3" />
          <path d="M6 1H11V11H1V1Z" strokeWidth="2" pathLength="100" strokeDasharray={`${Math.min(100, percent)} 100`} />
        </svg>
        {/* A bare ring at rest; the percentage appears with the warning color (docs/ui.md, Composer). */}
        {(isWarning || isHigh) && <span>{Math.round(percent)}%</span>}
      </button>
    );
  };

  const menuChevron = <ComposerMenuGlyph direction="next" className="chat-input-menu-chevron" />;

  useEffect(() => {
    if (!imageMenuOpen) {
      closeAttachFlyout();
      setAttachView("root");
      setAttachDrillMinWidth(null);
    }
  }, [imageMenuOpen, closeAttachFlyout]);

  useEffect(() => {
    if (!controlsMenuOpen) {
      closeControlsFlyout();
      setControlsView("root");
      setControlsDrillMinWidth(null);
    }
  }, [controlsMenuOpen, closeControlsFlyout]);

  const closeMenuOnEscape = (e: React.KeyboardEvent) => {
    if (e.key !== "Escape") return;
    e.stopPropagation();
    setImageMenuOpen(false);
    setAttachView("root");
    closeAttachFlyout();
    setControlsMenuOpen(false);
    setControlsView("root");
    closeControlsFlyout();
    setSendMenuOpen(false);
    textareaRef.current?.focus();
  };

  const renderSnippetItems = () => (
    <div className="chat-input-menu-scroll">
      {snippetGroups.map((group, index) => (
        <React.Fragment key={group.tag ?? ""}>
          {index > 0 && <div role="separator" className="menu-surface-divider" />}
          {snippetGroups.some((item) => item.tag !== null) && <div className="menu-surface-label">{group.tag ?? t("notes.untagged")}</div>}
          {group.notes.map((note) => (
            <button key={note.id} type="button" role="menuitem" title={note.text.slice(0, 500)} onClick={() => {
              setImageMenuOpen(false);
              const ta = textareaRef.current;
              if (!ta) return;
              // At the caret, replacing a selection, as a paste does.
              replaceTextareaRange(ta, ta.selectionStart, ta.selectionEnd, note.text);
              syncFromTextarea(ta);
              ta.focus();
            }}>
              <span className="chat-input-menu-label">{noteTitle(note.text) || t("notes.untitled")}</span>
            </button>
          ))}
        </React.Fragment>
      ))}
    </div>
  );

  const renderToolPresetItems = () => onToolPresetChange && TOOL_PRESETS.map((lvl) => {
    const preset = TOOL_PRESET_MAP[lvl];
    const isActive = (toolPreset ?? CONFIGURED_TOOL_PRESET) === preset;
    return (
      <button
        key={lvl}
        type="button"
        role="menuitemradio"
        aria-checked={isActive}
        onClick={() => {
          setControlsMenuOpen(false);
          if (!isActive) onToolPresetChange(preset);
        }}
      >
        <span>{t(TOOL_PRESET_NAME_KEYS[lvl])}</span>
        <MenuCheck checked={isActive} />
      </button>
    );
  });

  // Return glyph after Claude Desktop's ⏎ (tight corners, open arrowhead), drawn on the
  // settings sliders' 13px box and 4-20 ink span so the column reads as one set.
  const sendIcon = (
    <Icon size={13}>
      <path d="M14 4h6v10H4" />
      <path d="m8 8.7-4 5.3 4 5.3" />
    </Icon>
  );
  // As tall as the ↵ ink (4-19.3), as in Claude Desktop where the square matches its neighbour.
  const stopIcon = (
    <svg width="13" height="13" viewBox="0 0 24 24" aria-hidden="true">
      <rect x="4.5" y="4.5" width="15" height="15" fill="currentColor" />
    </svg>
  );
  // Same key rules as handleKeyDown (the Send key in effect on this device).
  const enterPrefix = sendKey === "ctrlEnter" ? "Ctrl/Cmd+" : sendKey === "shiftEnter" ? "Shift+" : "";
  const enterAriaPrefixes = sendKey === "ctrlEnter" ? ["Control+", "Meta+"] : [enterPrefix];
  const steerShortcut = enterAriaPrefixes.map((prefix) => `${prefix}Enter`).join(" ");
  const followUpShortcut = enterAriaPrefixes.map((prefix) => `${prefix}Alt+Enter`).join(" ");
  // One filled slot: Send, Stop, or (with a draft during a run) Send again. Steer and
  // follow-up are one act with two delivery times, so they share that button: Enter steers,
  // Alt+Enter follows up, and a click opens a menu naming both. A quiet Stop joins it; keep it
  // mounted during a run so it widens instead of remounting the whole cluster.
  const queuedSteering = queuedMessages?.steering ?? [];
  const queuedFollowUp = queuedMessages?.followUp ?? [];
  const queueCount = queuedSteering.length + queuedFollowUp.length;
  const recallQueueButton = onRecallQueue ? (
    <button
      type="button"
      className="chat-input-queue-recall"
      onClick={onRecallQueue}
      title={t("chat.recallTitle")}
      aria-label={t("chat.recall")}
    >
      <Icon size={13}>
        <polyline points="9 14 4 9 9 4" />
        <path d="M20 20V9H4" />
      </Icon>
    </button>
  ) : null;
  // Bash / direct image runs are busy without a queue: the verb stays Stop, so a click
  // cannot clear a draft that nothing would accept.
  const queueStreamingActions = isStreaming && Boolean(onSteer || onFollowUp) && canQueueStreamingMessage;
  // A click chooses the delivery; the keyboard already names it (Enter / Alt+Enter).
  const chooseDelivery = queueStreamingActions && !bashMode && Boolean(onSteer && onFollowUp);
  const actionButtons = !isStreaming ? (
    <button
      type="button"
      className="composer-send"
      aria-label={t("chat.send")}
      title={questionWaiting ? t("chat.answerFirst") : imageSendBlocked ? t("chat.tooManyImagesTitle") : t("chat.send")}
      // Clicking send must not move focus: it ends up where Enter would leave it.
      onMouseDown={(e) => e.preventDefault()}
      onClick={handleSend}
      disabled={!canSendMessage}
    >
      {sendIcon}
    </button>
  ) : (
    <>
      <button
        type="button"
        className="composer-btn is-icon chat-input-queue-action"
        aria-label={t("chat.stop")}
        title={t("chat.stopAgent")}
        inert={!queueStreamingActions ? true : undefined}
        onClick={onAbort}
      >
        {stopIcon}
      </button>
      <div ref={sendMenuRef} className="chat-input-popover-anchor">
      <button
        type="button"
        className={`composer-send${queueStreamingActions ? "" : " is-stop"}`}
        aria-label={!queueStreamingActions ? t("chat.stop") : chooseDelivery || bashMode ? t("chat.send") : onSteer ? t("chat.steer") : t("chat.followUp")}
        title={!queueStreamingActions
          ? `${t("chat.stopAgent")} (Esc)`
          : questionWaiting
            ? t("chat.answerFirst")
          : bashMode
            ? t("chat.bashBusy")
          : chooseDelivery
            ? `${t("chat.sendOptions")} (${enterPrefix}Enter: steer · ${enterPrefix}Alt+Enter: follow-up)`
            : `${onSteer ? t("chat.steerHint") : t("chat.followUpHint")} (${enterPrefix}Enter)`}
        aria-keyshortcuts={queueStreamingActions ? steerShortcut : "Escape"}
        aria-haspopup={chooseDelivery ? "menu" : undefined}
        aria-expanded={chooseDelivery ? sendMenuOpen : undefined}
        disabled={queueStreamingActions && questionWaiting}
        onClick={!queueStreamingActions
          ? onAbort
          : bashMode
            ? handleSend
          : chooseDelivery
            ? () => setSendMenuOpen((open) => !open)
            : () => sendQueued(onSteer ? "steer" : "followup")}
        onKeyDown={chooseDelivery ? closeMenuOnEscape : undefined}
      >
        {queueStreamingActions ? sendIcon : stopIcon}
      </button>
      {sendMenuOpen && chooseDelivery && !questionWaiting && (
        <div role="menu" className="chat-input-menu menu-surface" style={{ right: 0, minWidth: 180 }} onKeyDown={closeMenuOnEscape}>
          <button type="button" role="menuitem" title={t("chat.steerHint")} aria-keyshortcuts={steerShortcut} onClick={() => { setSendMenuOpen(false); sendQueued("steer"); }}>
            <span>steer</span>
            {!isMobile && <span className="chat-input-menu-note">{enterPrefix}Enter</span>}
          </button>
          <button type="button" role="menuitem" title={t("chat.followUpHint")} aria-keyshortcuts={followUpShortcut} onClick={() => { setSendMenuOpen(false); sendQueued("followup"); }}>
            <span>follow-up</span>
            {!isMobile && <span className="chat-input-menu-note">{enterPrefix}Alt+Enter</span>}
          </button>
        </div>
      )}
      </div>
    </>
  );

  useEffect(() => {
    if (!isStreaming) {
      setSendHeld(false);
      setSendMenuOpen(false);
      return;
    }
    setControlsView("root");
    setImageMenuOpen(false);
    setControlsMenuOpen(false);
  }, [isStreaming]);

  const historyListboxId = `${menuId}-history`;
  const slashListboxId = `${menuId}-slash`;
  const fileListboxId = `${menuId}-files`;
  const activeListboxId = showHistoryMenu && inputHistory.length > 0
    ? historyListboxId
    : showSlashMenu
      ? slashListboxId
      : showAtMenu && atQuery !== null
        ? fileListboxId
        : undefined;
  const activeOptionId = activeListboxId === historyListboxId && inputHistory[historyActiveIndex] !== undefined
    ? `${historyListboxId}-${historyActiveIndex}`
    : activeListboxId === slashListboxId && slashActiveIndex < slashItemCount
      ? `${slashListboxId}-${slashActiveIndex}`
      : activeListboxId === fileListboxId && atMatches[atActiveIndex]
        ? `${fileListboxId}-${atActiveIndex}`
        : undefined;

  return (
    <fieldset
      ref={fieldsetRef}
      disabled={disabled || builtinCommandPending}
      aria-busy={builtinCommandPending}
      className={compact ? "chat-input is-compact" : "chat-input"}
      style={{
        ...(compact ? { flexShrink: 0 } : { display: "flex", flexDirection: "column", minHeight: 0 }),
        minWidth: 0,
        margin: 0,
        border: 0,
        background: "transparent",
        padding: compact ? 0 : "0 16px 8px",
        paddingRight: compact ? 0 : 16,
        opacity: builtinCommandPending ? 0.5 : 1,
        transition: "opacity var(--motion-fast)",
      }}
    >
      {/* Hidden file input. No `accept` or `capture`: any file, and phones still offer the photo library and camera. */}
      {!compact && <input
        ref={fileInputRef}
        type="file"
        multiple
        disabled={disabled}
        style={{ display: "none" }}
        onChange={(e) => {
          const files = Array.from(e.target.files ?? []);
          // Clearing the value lets the same file be picked again.
          e.target.value = "";
          onAttachFiles?.(files);
        }}
      />}
      <div className={compact ? undefined : "chat-input-column"} style={{ maxWidth: "var(--chat-content-max-width, 820px)", margin: "0 auto" }}>
        {attention}
        {/* Near the limit, what the bare ring cannot say gets one line where what needs you sits. */}
        {contextNearFull && onCompact && !contextTrayDismissed && !isCompacting && (
          <div role="status" className="composer-attention run-error-tray">
            <span className="run-error-tag">{Math.round(contextPercent ?? 0)}%</span>
            <span className="run-error-reason">{t("chat.contextHighWarning")}</span>
            <ConfigButton variant="ghost" size="small" disabled={isStreaming} onClick={onCompact}>{t("chat.compactNow")}</ConfigButton>
            <button type="button" className="ghost-icon-button" onClick={() => setContextTrayDismissed(true)} title={t("i18n.close")} aria-label={t("i18n.close")}>
              <ComposerMenuGlyph direction="close" />
            </button>
          </div>
        )}
        {missingCwd
          ? <ModelNoticeBanner tone="error" title={t("chat.folderMissing")} body={t("chat.folderMissingDetail", { cwd: missingCwd })}
              action={onForkMissingCwd && <ConfigButton variant="ghost" size="small" style={{ marginTop: 4 }} onClick={onForkMissingCwd}>{t("chat.forkMissingFolder")}</ConfigButton>} />
          : <ModelErrorBanner error={modelError} />}
        <ModelScopeWarningBanner warnings={modelScopeWarnings} />
        {draftKeyRef.current === draftKey && failedImages.length > 0 && (
          <ModelNoticeBanner tone="error" title={t("files.imageLoadError")} body={failedImages.join(", ")} onClose={() => setFailedImages([])} />
        )}
        {imageSendBlocked && (
          <ModelNoticeBanner
            tone="error"
            title={t("chat.tooManyImagesTitle")}
            body={t("chat.tooManyImagesBody", { count: attachedImages.length, max: MAX_ATTACHED_IMAGES })}
          />
        )}
        {showImageUnsupportedWarning && (() => {
          const entry = (allModelList ?? modelList)?.find((m) => m.provider === model?.provider && m.id === model?.modelId);
          return (
            <ModelNoticeBanner
              tone="warning"
              title={t("chat.imageNotSupportedTitle")}
              body={t("chat.imageNotSupportedBody", { model: entry?.name || model?.modelId || "" })}
              onClose={() => setImageWarningDismissed(true)}
            />
          );
        })()}
        {reconnecting && (
          <div role="status" className="chat-input-feedback chat-input-feedback-draft" style={{ color: "var(--text-dim)" }}>
            {t("chat.reconnecting")}
          </div>
        )}
        {/* Retry banner */}
        {retryInfo && (
          <div className="chat-input-feedback chat-input-feedback-warning">
            <SvgFrame size={12} style={{ flexShrink: 0 }}>
              <path d="M3 12a9 9 0 1 0 9-9 9.75 9.75 0 0 0-6.74 2.74L3 8" />
              <path d="M3 3v5h5" />
            </SvgFrame>
             {t("chat.retrying", { attempt: retryInfo.attempt, max: retryInfo.maxAttempts })}{retryInfo.errorMessage && <span style={{ opacity: 0.7, marginLeft: 4 }}>— {retryInfo.errorMessage}</span>}
          </div>
        )}
        {compactResultText && (
          <div className="chat-input-feedback chat-input-feedback-success">
            <SvgFrame size={12} style={{ flexShrink: 0 }}>
              <polyline points="20 6 9 17 4 12" />
            </SvgFrame>
            {compactResultText}
          </div>
        )}
        {compactError && (
          <div role="alert" className="chat-input-feedback chat-input-feedback-error chat-input-feedback-detail" style={{ whiteSpace: "pre-wrap" }}>
            <Icon size={12} stroke="var(--danger)" style={{ flexShrink: 0, marginTop: 3 }}>
              <circle cx="12" cy="12" r="10" />
              <line x1="12" y1="8" x2="12" y2="12" />
              <line x1="12" y1="16" x2="12.01" y2="16" />
            </Icon>
            <span style={{ minWidth: 0, flex: 1 }}>{compactError}</span>
            {onDismissCompactError && (
              <button
                type="button"
                className="chat-input-feedback-close"
                onClick={onDismissCompactError}
                title={t("chat.dismissCompactError")}
                aria-label={t("chat.dismissCompactError")}
              >
                <svg width="10" height="10" viewBox="0 0 10 10" fill="none" stroke="currentColor" strokeWidth="1.3" strokeLinecap="square" aria-hidden="true">
                  <path d="M2.5 2.5l5 5M7.5 2.5l-5 5" />
                </svg>
              </button>
            )}
          </div>
        )}
        {sendHeld && isStreaming && (
          <div role="status" className="chat-input-feedback chat-input-feedback-warning">
            {t("chat.sendHeldWhileBusy")}
          </div>
        )}
        {(draftPersistenceFailed || draftPersistenceWarning) && (
          <div role="status" className="chat-input-feedback chat-input-feedback-warning chat-input-feedback-draft">
            {t("chat.draftPageOnly")}
          </div>
        )}
        {/* Main input */}
        <div ref={composerBoxRef} className={compact ? undefined : "chat-input-column"} style={{ position: "relative", minWidth: 0 }}>
          {!extensionUiOpen && slashUsage && !slashMenuOpen && (
            <div
              style={{
                position: "absolute",
                left: 0,
                bottom: "calc(100% + 6px)",
                zIndex: 119,
                height: 24,
                display: "inline-flex",
                alignItems: "center",
                gap: 6,
                padding: "0 8px",
                background: "var(--bg)",
                border: "1px solid var(--border-strong)",
                fontFamily: "var(--font-mono)",
                fontSize: 11,
                lineHeight: 1,
                color: "var(--text-dim)",
                pointerEvents: "none",
              }}
            >
              <span>Usage:</span>
              <span style={{ color: slashUsage.hasArgument ? "var(--text-dim)" : "var(--text)" }}>/{slashUsage.command}</span>
              <span>{slashUsage.signature}</span>
            </div>
          )}
          {showHistoryMenu && inputHistory.length > 0 && (
            <ComposerPopupShell menuRef={historyMenuRef} id={historyListboxId} historyTitle={t("chat.inputHistory")} maxHeight="44vh, 360px">
                {inputHistory.map((item, index) => {
                  const active = index === historyActiveIndex;
                  return (
                    <ComposerOption key={`${index}:${item}`} listboxId={historyListboxId} index={index} active={active}
                      itemRefs={historyItemRefs} select={setHistoryActiveIndex} accept={() => applyHistoryInput(item)} style={{ height: undefined, alignItems: "flex-start", padding: "7px 8px", lineHeight: 1.45, transition: undefined }}>
                      <span style={{ flexShrink: 0, fontVariantNumeric: "tabular-nums", fontSize: 11, color: "var(--text-dim)", paddingTop: 1 }}>
                        {index + 1}
                      </span>
                      <span style={{ minWidth: 0, display: "-webkit-box", WebkitBoxOrient: "vertical", WebkitLineClamp: 2, overflow: "hidden", overflowWrap: "anywhere" }}>
                        {item}
                      </span>
                    </ComposerOption>
                  );
                })}
            </ComposerPopupShell>
          )}
          {showSlashMenu && (
            <ComposerPopupShell menuRef={slashMenuRef} id={slashListboxId} maxHeight="72.8vh, 598px" padding={6} hint={t("chat.tabEnter")} title={argumentItems
              ? (slashItemCount === 1 ? t("chat.match") : t("chat.matches", { count: slashItemCount }))
              : slashCommandsLoading ? t("chat.loadingCommands") : t("chat.slashCommands", { label: slashCommandCountLabel })}>
                {!argumentItems && !slashCommandsLoading && slashItemCount === 0 ? (
                  <div style={{ padding: "4px 8px", fontSize: 12, color: "var(--text-dim)" }}>
                     {t("chat.noCommands")}
                  </div>
                ) : (
                  slashGroups.map((group) => (
                    <section key={group.source ?? "arguments"} style={{ marginBottom: group.source ? 8 : 0 }}>
                      {group.source && <div
                        style={{
                          position: "sticky",
                          top: -6,
                          zIndex: 1,
                          display: "flex",
                          alignItems: "center",
                          justifyContent: "space-between",
                          gap: 8,
                          padding: "4px 8px 3px",
                          background: "var(--bg)",
                          color: "var(--text-dim)",
                          fontSize: 10,
                          letterSpacing: "0.04em",
                          textTransform: "uppercase",
                        }}
                      >
                        <span>{t(SLASH_SOURCE_GROUP_LABEL_KEYS[group.source])}</span>
                        <span style={{ fontVariantNumeric: "tabular-nums" }}>{group.items.length}</span>
                      </div>}
                      <div style={{ display: "flex", flexDirection: "column", gap: 1 }}>
                        {group.items.map((item) => {
                          const { index } = item;
                          const command = "command" in item ? item.command : null;
                          const completion = "completion" in item ? item.completion : null;
                          const active = index === slashActiveIndex;
                          const dormant = command && isDormantSkillCommand(command, skillDormancy);
                          return (
                            <ComposerOption key={command ? `${command.source}:${command.name}` : index} listboxId={slashListboxId} index={index} active={active}
                              itemRefs={slashItemRefs} select={setSlashActiveIndex} accept={() => applySlashSuggestion(index)} style={{ minWidth: 0, gap: 12, color: dormant ? "var(--text-dim)" : "var(--text)", fontSize: undefined }}>
                              <span style={{
                                flexShrink: completion ? 1 : 0,
                                ...(completion && { overflow: "hidden", textOverflow: "ellipsis", lineHeight: 1.3 }),
                                fontSize: 12,
                                whiteSpace: "nowrap",
                                color: active ? "var(--text)" : (dormant ? "var(--text-dim)" : "var(--text)"),
                              }}>
                                {command ? renderSlashCommandName(command.name, slashQuery) : completion?.label}
                                {command?.source === "builtin" && BUILTIN_SIGNATURES[command.name] && (
                                  <span style={{ marginLeft: 6, color: "var(--text-dim)", fontSize: 11, fontWeight: 400 }}>
                                    {BUILTIN_SIGNATURES[command.name]}
                                  </span>
                                )}
                                {dormant && (
                                  <span style={{
                                    marginLeft: 6,
                                    padding: "0 4px",
                                    background: "var(--bg-well)",
                                    fontSize: 11,
                                    color: "var(--text-dim)",
                                    whiteSpace: "nowrap",
                                  }}>
                                    {t("chat.dormant")}
                                  </span>
                                )}
                              </span>
                              <span style={{
                                flex: "1 1 auto",
                                minWidth: 0,
                                overflow: "hidden",
                                textOverflow: "ellipsis",
                                whiteSpace: "nowrap",
                                color: "var(--text-dim)",
                                fontSize: 12,
                              }}>
                                {command ? getSlashDescription(command, t) : completion?.description}
                              </span>
                            </ComposerOption>
                          );
                        })}
                      </div>
                    </section>
                  ))
                )}
            </ComposerPopupShell>
          )}
          {showAtMenu && atQuery !== null && (() => {
            // Narrowed rows stand in while a listing loads; only a new directory, or nothing to narrow, waits.
            const indexLoading = atPathQuery !== null
              ? pathListing.loading && atMatches.length === 0
              : fileIndexLoading && (!fileIndex || fileIndex.cwd !== cwd);
            const matchCountLabel = atMatchCountCapped
              ? t("chat.manyMatches", { count: atMatchCount })
              : atMatchCount === 1 ? t("chat.match") : t("chat.matches", { count: atMatchCount });
            const highlightQuery = atPathQuery !== null ? splitAtPath(atPathQuery)?.namePrefix ?? null : atQuery.query;
            // With a truncated index, local results are provisional — the
            // debounced server search over the full listing replaces them.
            const truncatedHint = atPathQuery !== null ? "" : fileIndex?.serverHardTruncated
               ? t("chat.serverIndexTruncated")
               : fileIndex?.clientTruncated && !serverResultInUse
                 ? (atQuery.query ? t("chat.searchingAll") : t("chat.indexTruncated"))
                : "";
            return (
              <ComposerPopupShell menuRef={atMenuRef} id={fileListboxId} maxHeight="48vh, 400px" hint={t("chat.tabEnter")} title={indexLoading
                ? t("chat.loadingFiles") : t("chat.files", { label: matchCountLabel, hint: truncatedHint })}>
                  {!indexLoading && atMatches.length === 0 ? (
                    <div style={{ padding: "6px 8px", fontSize: 12, color: "var(--text-dim)" }}>
                       {needsServerSearch && !serverResultInUse ? t("chat.searching") : t("chat.noMatchingFiles")}
                    </div>
                  ) : (
                    atMatches.map((entry, index) => {
                      const active = index === atActiveIndex;
                      const name = entry.path.slice(lastPathSeparator(entry.path) + 1) || entry.path;
                      const dirPrefix = entry.path.slice(0, entry.path.length - name.length);
                      return (
                        <ComposerOption key={`${entry.isDir ? "d" : "f"}:${entry.path}`} listboxId={fileListboxId} index={index} active={active}
                          itemRefs={atItemRefs} select={setAtActiveIndex} accept={() => applyAtCompletion(entry)}>
                          <span style={{ flexShrink: 0, display: "inline-flex", alignItems: "center" }}>
                            {entry.isDir ? <FolderIcon size={13} /> : getFileIcon(name, 13)}
                          </span>
                          <span style={{ flexShrink: 0, color: "var(--text)", whiteSpace: "nowrap" }}>
                            {highlightText(name, highlightQuery)}
                            {entry.isDir && <span style={{ color: "var(--text-dim)" }}>/</span>}
                          </span>
                          {dirPrefix && (
                            <span style={{ minWidth: 0, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", color: "var(--text-dim)", fontSize: 11 }}>
                              {dirPrefix}
                            </span>
                          )}
                        </ComposerOption>
                      );
                    })
                  )}
              </ComposerPopupShell>
            );
          })()}
          <div
            className={`chat-input-composer${bashMode ? " is-bash-mode" : ""}${bashMode && bashExcluded ? " is-bash-excluded" : ""}`}
          >
          {queueCount > 0 && (
            <div className="chat-input-queue" role="status" aria-label={t("chat.queued", { count: queueCount })}>
              {queueCount > 1 && (
                <div className="chat-input-queue-row chat-input-queue-header">
                  <span className="chat-input-queue-count">queued · {queueCount}</span>
                  {recallQueueButton}
                </div>
              )}
              {queuedSteering.map((text, i) => (
                <QueuedMessageRow key={`steer-${i}`} kind="steer" text={text} action={queueCount === 1 ? recallQueueButton : undefined} />
              ))}
              {queuedFollowUp.map((text, i) => (
                <QueuedMessageRow key={`followup-${i}`} kind="follow-up" text={text} action={queueCount === 1 ? recallQueueButton : undefined} />
              ))}
            </div>
          )}
          {attachedSkills.length > 0 && (
            <div className="skill-chip-strip" role="list" aria-label={t("chat.skills")}>
              {attachedSkills.map((skillName) => (
                <span key={skillName} className="skill-chip" role="listitem">
                  <span className="skill-chip-label">/skill:{skillName}</span>
                  <button
                    type="button"
                    className="skill-chip-remove"
                    aria-label={`${t("i18n.remove")} /skill:${skillName}`}
                    title={`${t("i18n.remove")} /skill:${skillName}`}
                    onClick={() => setAttachedSkills((prev) => {
                      const next = prev.filter((item) => item !== skillName);
                      attachedSkillsRef.current = next;
                      return next;
                    })}
                  >
                    <svg width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="3" strokeLinecap="square" aria-hidden="true">
                      <path d="M18 6 6 18M6 6l12 12" />
                    </svg>
                  </button>
                </span>
              ))}
            </div>
          )}
          {quotes.length > 0 && (
            <div className="quote-card-strip">
              {quotes.map((quote, index) => (
                <QuoteCard
                  key={`${index}:${quote.source ?? ""}:${quote.text}`}
                  quote={quote}
                  onRemove={() => setQuotes((prev) => {
                    const next = prev.filter((item) => item !== quote);
                    quotesRef.current = next;
                    return next;
                  })}
                />
              ))}
            </div>
          )}
          {/* Image previews */}
          {(attachedImages.length > 0 || mentionedImages.length > 0) && (
            <ImageAttachmentStrip
              images={attachedImages.map((img) => ({ src: img.previewUrl }))}
              onMove={moveImage}
              onRemove={removeImage}
              leading={mentionedImages.map((path) => (
                <ImageMentionChip
                  key={path}
                  path={path}
                  cwd={cwd ?? undefined}
                  onRemove={() => setMentionedImages((prev) => prev.filter((item) => item !== path))}
                />
              ))}
            />
          )}
          {bashMode && (
            <div
              style={{
                display: "inline-flex",
                alignItems: "center",
                gap: 5,
                padding: "2px 6px",
                background: "var(--bg-selected)",
                color: bashExcluded ? "var(--text-muted)" : "var(--text)",
                fontSize: 11,
                flexShrink: 0,
                alignSelf: "flex-start",
                userSelect: "none",
              }}
            >
              <Icon size={12} style={{ display: "block" }}>
                <polyline points="4 17 10 11 4 5" />
                <line x1="12" y1="19" x2="20" y2="19" />
              </Icon>
              <span style={{ lineHeight: 1 }}>{t("chat.shell")} · {bashExcluded ? t("chat.outputLocal") : t("chat.outputModel")}</span>
            </div>
          )}
          <div className="chat-input-field-row">
          <textarea
            ref={textareaRef}
            className="chat-input-textarea"
            role="combobox"
            aria-autocomplete="list"
            aria-haspopup="listbox"
            aria-expanded={Boolean(activeListboxId)}
            aria-controls={activeListboxId}
            aria-activedescendant={activeOptionId}
            aria-label={compact ? t("chat.quoteQuestion") : t("chat.message")}
            disabled={disabled}
            placeholder={disabled ? t("agentSwitcher.status.queued")
              : compact ? t("chat.sideChatPlaceholder")
              : questionWaiting ? t("chat.answerFirst")
              : isCompacting ? t("chat.compactingQueueHint")
              // Enter steers while a run streams: the message joins the current turn.
              : isStreaming && onSteer ? t(isMobile ? "chat.composerHintRunningCompact" : "chat.composerHintRunning")
              : t(isMobile ? "chat.composerHintCompact" : "chat.composerHint")}
            value={value}
            onInput={() => { pendingPasteRef.current = null; }}
            onFocus={(e) => {
              setTextareaFocused(true);
              const el = e.currentTarget;
              setCursorPosition(el.selectionStart);
              setSelectionCollapsed(el.selectionStart === el.selectionEnd);
            }}
            onBlur={() => {
              setTextareaFocused(false);
              closeArgumentMenu();
            }}
            onChange={(e) => {
              argumentDismissedRef.current = false;
              closeArgumentMenu();
              syncFromTextarea(e.target);
              setSelectionCollapsed(e.target.selectionStart === e.target.selectionEnd);
              historyStashRef.current = null;
              setHistoryMenuOpen(false);
              setSendHeld(false);
              updateAtQuery(e.target.value, e.target.selectionStart);
            }}
            onSelect={(e) => {
              const el = e.currentTarget;
              setCursorPosition(el.selectionStart);
              setSelectionCollapsed(el.selectionStart === el.selectionEnd);
              updateAtQuery(el.value, el.selectionStart);
            }}
            onKeyDown={handleKeyDown}
            onCompositionStart={() => {
              isComposingRef.current = true;
              setComposing(true);
              closeArgumentMenu();
            }}
            onCompositionEnd={(e) => {
              isComposingRef.current = false;
              setComposing(false);
              lastCompositionEndAtRef.current = Date.now();
              const el = e.currentTarget;
              setCursorPosition(el.selectionStart);
              setSelectionCollapsed(el.selectionStart === el.selectionEnd);
              updateAtQuery(el.value, el.selectionStart);
            }}
            onPaste={handlePaste}
            rows={1}
            style={{
              flex: 1,
              minWidth: 0,
              width: "100%",
              background: "none",
              border: "none",
              outline: "none",
              resize: "none",
              color: "var(--text)",
              fontSize: "var(--chat-content-font-size, 14px)",
              lineHeight: 1.5,
              // Center a 21px line on the 24px action row.
              padding: compact ? 0 : "2px 0 1px",
              fontFamily: bashMode ? "var(--font-mono)" : "var(--font-chat)",
              minHeight: compact ? 42 : 24,
              maxHeight: COMPOSER_MAX_HEIGHT,
            }}
          />
          <div className={`chat-input-actions${queueStreamingActions ? " is-queueing" : ""}`}>{actionButtons}</div>
          </div>

          {!compact && (
            <div className="chat-input-dock">
              <div ref={imageMenuRef} className="chat-input-popover-anchor">
                <button
                  type="button"
                  className="composer-btn is-icon chat-input-attach"
                  disabled={disabled}
                  onClick={() => {
                    if (hasAttachMenu) {
                      setControlsMenuOpen(false);
                      setAttachView("root");
                      setImageMenuOpen((prev) => !prev);
                    } else {
                      fileInputRef.current?.click();
                    }
                  }}
                  title={onOpenImageGeneration ? `${t("chat.attachFiles")} / ${t("image.title")}` : t("chat.attachFiles")}
                  aria-label={onOpenImageGeneration ? `${t("chat.attachFiles")} / ${t("image.title")}` : t("chat.attachFiles")}
                  aria-expanded={hasAttachMenu ? imageMenuOpen : undefined}
                  aria-haspopup={hasAttachMenu ? "menu" : undefined}
                >
                  <Icon size={13}>
                    <path d="M12 5v14M5 12h14" />
                  </Icon>
                </button>
                {imageMenuOpen && hasAttachMenu && (() => {
                  const viewportWidth = typeof window !== "undefined" ? (window.visualViewport?.width ?? window.innerWidth) : 1200;
                  const viewportHeight = typeof window !== "undefined" ? (window.visualViewport?.height ?? window.innerHeight) : 800;
                  const snippetCount = snippetGroups.reduce((sum, group) => sum + group.notes.length, 0);
                  const attachFlyoutStyle = attachView === "root" && attachFlyout && snippetGroups.length > 0
                    ? computeFlyoutStyle({
                      panel: attachFlyout.panel,
                      row: attachFlyout.row,
                      viewportWidth,
                      viewportHeight,
                      estimatedWidth: 200,
                      estimatedHeight: Math.min(320, snippetCount * 26 + snippetGroups.length * 20 + 16),
                      minWidth: 160,
                      zIndex: 501,
                    })
                    : null;
                  return (
                    <>
                      <div
                        ref={attachMenuPanelRef}
                        role="menu"
                        className="chat-input-menu menu-surface"
                        style={{ left: 0, ...(attachView === "snippets" && attachDrillMinWidth ? { minWidth: attachDrillMinWidth } : undefined) }}
                        onKeyDown={closeMenuOnEscape}
                      >
                        {attachView === "snippets" ? (
                          <>
                            <button type="button" role="menuitem" className="chat-input-menu-back" onClick={() => setAttachView("root")}>
                              <ComposerMenuGlyph direction="back" />
                              <span>{t("notes.phrases")}</span>
                            </button>
                            <div role="separator" className="menu-surface-divider" />
                            {renderSnippetItems()}
                          </>
                        ) : (
                          <>
                            <button
                              type="button"
                              role="menuitem"
                              onPointerEnter={(event) => { if (isMousePointer(event)) closeAttachFlyout(); }}
                              onClick={() => { setImageMenuOpen(false); fileInputRef.current?.click(); }}
                            >{t("chat.attachFiles")}</button>
                            {onOpenImageGeneration && (
                              <button
                                type="button"
                                role="menuitem"
                                onPointerEnter={(event) => { if (isMousePointer(event)) closeAttachFlyout(); }}
                                onClick={() => { setImageMenuOpen(false); onOpenImageGeneration(attachedImagesRef.current.map(imageToDraftImage)); }}
                              >{t("image.title")}</button>
                            )}
                            {snippetGroups.length > 0 && (
                              <button
                                ref={attachSnippetsTriggerRef}
                                type="button"
                                role="menuitem"
                                {...attachSubmenu.triggerProps(attachFlyoutRef, () => {
                                  setAttachDrillMinWidth(rectOf(attachMenuPanelRef.current)?.width ?? null);
                                  setAttachView("snippets");
                                })}
                              >
                                <span>{t("notes.phrases")}</span>
                                {menuChevron}
                              </button>
                            )}
                          </>
                        )}
                      </div>
                      {attachFlyoutStyle && (
                        <div
                          ref={attachFlyoutRef}
                          role="menu"
                          aria-label={t("notes.phrases")}
                          className="menu-surface"
                          style={attachFlyoutStyle}
                          onPointerEnter={cancelAttachFlyoutClose}
                          onPointerLeave={(event) => { if (isMousePointer(event)) scheduleAttachFlyoutClose(); }}
                          onKeyDown={(event) => {
                            if (event.key === "ArrowLeft") {
                              event.preventDefault();
                              event.stopPropagation();
                              closeAttachFlyout();
                              attachSnippetsTriggerRef.current?.focus();
                              return;
                            }
                            closeMenuOnEscape(event);
                          }}
                        >
                          {renderSnippetItems()}
                        </div>
                      )}
                    </>
                  );
                })()}
              </div>
              {(modelOptions.length > 0 || model || modelError) && onModelChange && (
                <ModelSelector
                  options={modelOptions}
                  thinking={modelThinking}
                  providerNames={providerNames}
                  value={model}
                  onChange={onModelChange}
                  onReselect={onModelChange}
                  disabled={disabled}
                  busy={modelSwitching}
                  isAutoSelection={isAutoModelSelection}
                />
              )}
              <div className="chat-input-dock-spacer" />
              {renderContextUsageWidget()}
              {showSessionMenu && (
                <div ref={controlsMenuRef} className="chat-input-popover-anchor">
                  <button
                    type="button"
                    className={`composer-btn chat-input-controls${toolPresetOffDefault && onToolPresetChange ? " is-flagged" : " is-icon"}`}
                    aria-label={t("chat.moreControls")}
                    aria-haspopup="menu"
                    aria-expanded={controlsMenuOpen}
                    title={toolPresetOffDefault && onToolPresetChange ? `${t("chat.changeToolPreset")}: ${toolPresetLabel}` : t("chat.moreControls")}
                    onClick={() => {
                      setImageMenuOpen(false);
                      setControlsView("root");
                      setControlsMenuOpen((open) => !open);
                    }}
                  >
                    {/* ⋮, the sidebar's lightest mark for "more"; sliders read heavy. */}
                    <Icon size={13} strokeLinejoin={undefined}>
                      <rect x="11" y="4" width="2" height="2" /><rect x="11" y="11" width="2" height="2" /><rect x="11" y="18" width="2" height="2" />
                    </Icon>
                    {toolPresetOffDefault && onToolPresetChange && <span className="composer-tools-label">{rawToolPresetLabel}</span>}
                  </button>
                  {controlsMenuOpen && (() => {
                    const viewportWidth = typeof window !== "undefined" ? (window.visualViewport?.width ?? window.innerWidth) : 1200;
                    const viewportHeight = typeof window !== "undefined" ? (window.visualViewport?.height ?? window.innerHeight) : 800;
                    const controlsFlyoutStyle = controlsView === "root" && controlsFlyout && onToolPresetChange && !isStreaming
                      ? computeFlyoutStyle({
                        panel: controlsFlyout.panel,
                        row: controlsFlyout.row,
                        viewportWidth,
                        viewportHeight,
                        estimatedWidth: 160,
                        estimatedHeight: TOOL_PRESETS.length * 26 + 8,
                        minWidth: 150,
                        zIndex: 501,
                      })
                      : null;
                    return (
                      <>
                        <div
                          ref={controlsMenuPanelRef}
                          role="menu"
                          className="chat-input-menu menu-surface"
                          style={{ right: 0, minWidth: Math.max(180, controlsView !== "root" ? controlsDrillMinWidth ?? 0 : 0) }}
                          onKeyDown={closeMenuOnEscape}
                        >
                          {controlsView !== "root" ? (
                            <>
                              <button type="button" role="menuitem" className="chat-input-menu-back" onClick={() => setControlsView("root")}>
                                <ComposerMenuGlyph direction="back" />
                                <span>{t(controlsView === "tools" ? "chat.tools" : "chat.compact")}</span>
                              </button>
                              <div role="separator" className="menu-surface-divider" />
                              {controlsView === "tools" && renderToolPresetItems()}
                              {controlsView === "compact" && onCompact && (
                                // A second step so a stray click cannot rewrite the context.
                                <button
                                  type="button"
                                  role="menuitem"
                                  disabled={isStreaming}
                                  onClick={() => {
                                    setControlsMenuOpen(false);
                                    onCompact();
                                  }}
                                >
                                  <span>{t("chat.compactConfirm")}</span>
                                </button>
                              )}
                            </>
                          ) : (
                            <>
                              {onToolPresetChange && (
                                <button
                                  ref={controlsToolsTriggerRef}
                                  type="button"
                                  role="menuitem"
                                  {...controlsSubmenu.triggerProps(controlsFlyoutRef, () => {
                                    setControlsDrillMinWidth(rectOf(controlsMenuPanelRef.current)?.width ?? null);
                                    setControlsView("tools");
                                  }, isStreaming)}
                                >
                                  <span>{t("chat.tools")}</span>
                                  <span className="chat-input-menu-note">{toolPresetLabel}</span>
                                  {menuChevron}
                                </button>
                              )}
                              {onCompact && (isCompacting ? (
                                <button
                                  type="button"
                                  role="menuitem"
                                  onPointerEnter={(event) => { if (isMousePointer(event)) closeControlsFlyout(); }}
                                  onClick={() => {
                                    setControlsMenuOpen(false);
                                    onAbortCompaction?.();
                                  }}
                                >
                                  <span>{t("chat.stopCompaction")}</span>
                                </button>
                              ) : (
                                // Compact is a destructive confirm step: always click-to-drill, never hover-open.
                                <button
                                  type="button"
                                  role="menuitem"
                                  aria-haspopup="menu"
                                  disabled={isStreaming}
                                  onPointerEnter={(event) => { if (isMousePointer(event)) closeControlsFlyout(); }}
                                  onClick={() => {
                                    closeControlsFlyout();
                                    setControlsDrillMinWidth(rectOf(controlsMenuPanelRef.current)?.width ?? null);
                                    setControlsView("compact");
                                  }}
                                >
                                  <span>{t("chat.compact")}</span>
                                  {contextPercent !== null && <span className="chat-input-menu-note">{Math.round(contextPercent)}%</span>}
                                  {menuChevron}
                                </button>
                              ))}
                            </>
                          )}
                        </div>
                        {controlsFlyoutStyle && (
                          <div
                            ref={controlsFlyoutRef}
                            role="menu"
                            aria-label={t("chat.tools")}
                            className="menu-surface"
                            style={controlsFlyoutStyle}
                            onPointerEnter={cancelControlsFlyoutClose}
                            onPointerLeave={(event) => { if (isMousePointer(event)) scheduleControlsFlyoutClose(); }}
                            onKeyDown={(event) => {
                              if (event.key === "ArrowLeft") {
                                event.preventDefault();
                                event.stopPropagation();
                                closeControlsFlyout();
                                controlsToolsTriggerRef.current?.focus();
                                return;
                              }
                              closeMenuOnEscape(event);
                            }}
                          >
                            {renderToolPresetItems()}
                          </div>
                        )}
                      </>
                    );
                  })()}
                </div>
              )}
            </div>
          )}
          </div>
          {!compact && <ChatWidthResizeHandles containerRef={fieldsetRef} composerRef={composerBoxRef} />}
        </div>

      </div>
    </fieldset>
  );
}));
