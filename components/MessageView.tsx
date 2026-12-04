"use client";

import type { MessageKey } from "@/lib/i18n/types";
import { memo, useState, useRef, useEffect, useLayoutEffect, useMemo, useId, type CSSProperties, type ReactNode } from "react";
import { parseStreamingJson } from "@earendil-works/pi-ai";
import SyntaxHighlighter from "react-syntax-highlighter/dist/esm/prism-light";
import vscDarkPlus from "react-syntax-highlighter/dist/esm/styles/prism/vsc-dark-plus";
import ReactMarkdown from "react-markdown";
import { lightCodeTheme } from "@/lib/code-theme";
import { MarkdownBody } from "./MarkdownBody";
import { ImageGallery } from "./ImageGallery";
import { ImageThumbs } from "./ImageThumbs";
import { mentionImageUrl } from "./GeneratedImageResult";
import { QuoteCard } from "./QuoteCard";
import { splitQuotedPrompt } from "@/lib/quoted-selection";
import { imageToolDisplayKind, splitImageMentions } from "@/lib/image-generation";
import { ThinkingIcon } from "./ThinkingIcon";
import { ToolIcon } from "./ToolIcon";
import { SubagentIcon } from "./SubagentIcon";
import { LivePulseBeacon } from "./LivePulseBeacon";
import { copyText } from "@/lib/clipboard";
import { useI18n } from "@/hooks/useI18n";
import { useIsMobile } from "@/hooks/useIsMobile";
import { usePrismLanguage, usePrismLanguages } from "@/hooks/usePrismLanguages";
import { useTheme } from "@/hooks/useTheme";
import { ExportImageIcon, useExportImage } from "./ExportImage";
import { formatDuration } from "@/lib/i18n/format";
import { toolClockMs, type ToolClock, type ToolClocks } from "@/lib/tool-clock";
import { parseCompactionSummary } from "@/lib/compaction-summary";
import { getToolPreview } from "@/lib/tool-preview";
import { readAgyTodoPlan, type AgyTodoPlan } from "@/lib/agy-todo";
import { stripAnsi } from "@/lib/ansi";
import { formatMessageCost, getAssistantErrorMessage, getThinkingPreview, thinkingDurationSeconds, isEmptyThinkingBlock, isAssistantAborted, isAssistantTruncated, isSubagentNotificationMessage, splitThinkingPieces } from "@/lib/message-display";
import { parseUnifiedPatch, unifiedDiffRows, type SplitDiffCell, type SplitDiffFile } from "@/lib/patch";
import { editPreview } from "@/lib/edit-preview";
import { parseApplyPatch } from "@/lib/apply-patch";
import { agyDelegationLabel, displayToolName, isApplyPatchToolName, isEditToolName, isWriteToolName, toolPresentation } from "@/lib/tool-names";
import { resolveLocalFilePath } from "@/lib/file-links";
import { encodeFilePathForApi, getFileDirectory, getFileName, getRelativeFilePath } from "@/lib/file-paths";
import { getFileLanguage, getImageMime } from "@/lib/file-types";
import { TOOL_RESULT_IMAGE_MIMES } from "@/lib/tool-result-images";
import { isThinkingExpandedByDefault, THINKING_EXPANDED_EVENT } from "@/lib/thinking-expansion-preference";
import { TurnWrittenFiles } from "./TurnWrittenFiles";
import { QuestionCard } from "./QuestionCard";
import { TurnCreatedRoutines } from "./TurnArtifacts";
import type { CreatedRoutine } from "@/lib/turn-routines";
import { requestOpenRoutine } from "@/lib/routine-events";
import { CACHE_WARM_MESSAGE_TYPE, type CacheWarmDetails } from "@/lib/cache-keepalive";
import { CacheKeepaliveIcon } from "./CacheKeepaliveIcon";
import { iconStroke } from "./iconStroke";
import type { WrittenFile } from "@/lib/turn-written-files";
import { parseSkillExpansion, skillExpansionToCommand } from "@/lib/slash-display";
import type { SubagentToolDetails } from "@/lib/subagent-extension";
import type {
  AgentMessage,
  UserMessage,
  AssistantMessage,
  CustomMessage,
  ToolResultMessage,
  BashExecutionMessage,
  AssistantContentBlock,
  TextContent,
  ImageContent,
  ToolCallContent,
  ThinkingContent,
  NestedToolCalls,
} from "@/lib/types";
import { CopyGlyph } from "./CopyGlyph";

const PLAN_STATUS_KEYS: Record<Exclude<AgyTodoPlan["steps"][number]["status"], "unknown">, MessageKey> = {
  completed: "chat.planStatus.completed",
  inProgress: "chat.planStatus.inProgress",
  pending: "chat.planStatus.pending",
};

const MAX_THINKING_CACHE_ENTRIES = 100;
const thinkingContentCache = new Map<string, Promise<string>>();

// Messages larger than this skip markdown rendering entirely. react-markdown +
// KaTeX + syntax highlighting on multi-hundred-KB payloads (e.g. pasted HAR or
// log dumps) freezes the browser main thread.
const MAX_MARKDOWN_CHARS = 100_000;

function formatMessageBytes(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)} MB`;
  if (n >= 1_000) return `${Math.round(n / 1_000)} KB`;
  return `${n} B`;
}

/**
 * MarkdownBody with an oversized-content guard: huge messages render as a
 * click-to-reveal plain-text <pre> instead of running the markdown pipeline.
 */
function SafeMarkdownBody({ children, className, ...props }: React.ComponentProps<typeof MarkdownBody>) {
  const { t } = useI18n();
  const [showRaw, setShowRaw] = useState(false);

  if (children.length <= MAX_MARKDOWN_CHARS) {
    return <MarkdownBody className={className} {...props}>{children}</MarkdownBody>;
  }
  if (!showRaw) {
    return (
      <button
        onClick={() => setShowRaw(true)}
        style={{
          display: "block",
          width: "100%",
          margin: "4px 0",
          padding: "7px 10px",
          border: "1px solid var(--border)",
          borderRadius: 6,
          background: "var(--bg-panel)",
          color: "var(--text-muted)",
          cursor: "pointer",
          fontSize: 12,
          textAlign: "left",
        }}
      >
        ⚠ {t("i18n.largeMessageReveal", { size: formatMessageBytes(children.length) })}
      </button>
    );
  }
  return (
    <div className={className} style={{ maxHeight: 420, overflow: "auto", fontSize: "calc(12px + var(--chat-font-size-offset, 0px))", lineHeight: 1.5 }}>
      <pre
        style={{
          margin: 0,
          padding: "8px 10px",
          whiteSpace: "pre-wrap",
          wordBreak: "break-word",
          fontFamily: "var(--font-mono)",
          color: "var(--text-muted)",
        }}
      >
        {children}
      </pre>
    </div>
  );
}

// Cap the user "sent" bubble's height so an abnormally long message does not
// push the conversation off screen; overflow scrolls inside the bubble.
// svh, not dvh: the fold point must not jump when the phone keyboard or URL bar moves.
const USER_BUBBLE_MAX_HEIGHT = "min(400px, 50svh)";

function loadThinkingContent(sessionId: string, entryId: string, blockIndex: number): Promise<string> {
  const key = `${sessionId}:${entryId}:${blockIndex}`;
  const cached = thinkingContentCache.get(key);
  if (cached) {
    thinkingContentCache.delete(key);
    thinkingContentCache.set(key, cached);
    return cached;
  }

  const request = fetch(
    `/api/sessions/${encodeURIComponent(sessionId)}/entries/${encodeURIComponent(entryId)}/thinking?blockIndex=${blockIndex}`,
  ).then(async (response) => {
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const data = await response.json() as { thinking?: unknown };
    if (typeof data.thinking !== "string") throw new Error("Invalid thinking response");
    return data.thinking;
  }).catch((error) => {
    thinkingContentCache.delete(key);
    throw error;
  });

  thinkingContentCache.set(key, request);
  if (thinkingContentCache.size > MAX_THINKING_CACHE_ENTRIES) {
    const oldestKey = thinkingContentCache.keys().next().value;
    if (oldestKey) thinkingContentCache.delete(oldestKey);
  }
  return request;
}

interface Props {
  message: AgentMessage;
  modelName?: string;
  isStreaming?: boolean;
  toolResults?: Map<string, ToolResultMessage>;
  cwd?: string;
  onOpenFile?: (filePath: string) => void;
  onOpenSession?: (sessionId: string) => void;
  entryId?: string;
  forkEntryId?: string;
  searchBlock?: AssistantContentBlock;
  /** Session search landed on this message (a routine run then shows its instructions). */
  searchTarget?: boolean;
  onFork?: (entryId: string, message: UserMessage) => void;
  forking?: boolean;
  prevAssistantEntryId?: string;
  onEditContent?: (message: UserMessage, targetId: string) => void;
  onCancelEdit?: () => void;
  isEditing?: boolean;
  isTurnEnd?: boolean;
  /** Open a `!` command's output on first render; only the newest one is, older ones start folded. */
  expandOutput?: boolean;
  sessionId?: string;
  /**
   * Files this turn wrote, derived by the caller from the whole turn's
   * successful write/edit tool calls. ChatWindow computes this because the
   * saved-message path splits tool calls into their own entries, leaving the
   * final answer text-only.
   */
  writtenFiles?: WrittenFile[];
  /** The message is in the session's last turn: its written files are "this turn" (with Review), and touch keeps its answer actions shown. */
  latestTurn?: boolean;
  /** Routines the turn created or updated, shown as chips like the written files. */
  createdRoutines?: CreatedRoutine[];
  questionAnswers?: ReadonlyMap<string, string | null>;
  activeQuestionId?: string | null;
  onAnswer?: (answer: string) => Promise<void>;
  /** User send to final answer; shown in the turn-end footer. */
  turnDurationSeconds?: number;
  /** Formatted "TTFT · TPS" for the reply group (lib/model-timing.ts). */
  turnTiming?: string;
  isProcess?: boolean;
  /** The turn ended because a steering message interrupted it; shows the footer without an answer. */
  steered?: boolean;
  /** Original assistant failed/aborted, even when partitioning moved its terminal notice. */
  toolsNotRun?: boolean;
  /** Per-call monotonic clocks, including ended calls waiting for batch results. */
  toolClocks?: ToolClocks;
  /** Set on the session's last message when its turn stopped unfinished; sent by the Continue action. */
  continuePrompt?: string;
  onContinue?: (prompt: string) => void;
  onCompact?: () => void;
  isCompacting?: boolean;
  compactError?: string | null;
}

export function getModelDisplayName(
  provider: string,
  responseModel: string,
  modelNames?: Record<string, string>,
): string {
  const normalizedProvider = provider.toLowerCase();
  const normalizedResponse = responseModel.toLowerCase();
  const configured = Object.entries(modelNames ?? {}).flatMap(([key, name]) => {
    const separator = key.indexOf(":");
    return separator > 0 && key.slice(0, separator).toLowerCase() === normalizedProvider
      ? [{ id: key.slice(separator + 1).toLowerCase(), name }]
      : [];
  });
  return configured.find((model) => model.id === normalizedResponse)?.name
    ?? configured.find((model) => normalizedResponse.endsWith(`/${model.id}`))?.name
    ?? Object.entries(modelNames ?? {}).find(([key]) => key.toLowerCase() === normalizedResponse)?.[1]
    // Unconfigured model: its bare id, without provider or a router's `vendor/` prefix.
    ?? responseModel.slice(responseModel.lastIndexOf("/") + 1);
}

function elapsedSeconds(start?: number, end?: number): number | undefined {
  if (typeof start !== "number" || typeof end !== "number") return undefined;
  const secs = Math.round((end - start) / 1000);
  return secs > 0 ? secs : undefined;
}

function formatTime(ts: number | undefined, locale: string): string | null {
  if (!ts) return null;
  const d = new Date(ts);
  const now = new Date();
  const isToday = d.getFullYear() === now.getFullYear() &&
    d.getMonth() === now.getMonth() &&
    d.getDate() === now.getDate();
  const time = d.toLocaleTimeString(locale, { hour: "2-digit", minute: "2-digit" });
  if (isToday) return time;
  const date = d.toLocaleDateString(locale, { month: "short", day: "numeric", year: d.getFullYear() !== now.getFullYear() ? "numeric" : undefined });
  return `${date} ${time}`;
}

export function replaceUserMessageText(message: UserMessage, text: string): UserMessage {
  if (typeof message.content === "string") return { ...message, content: text };

  const content: Array<TextContent | ImageContent> = [];
  let replaced = false;
  for (const block of message.content) {
    if (block.type !== "text") {
      content.push(block);
      continue;
    }
    if (!replaced) {
      content.push({ ...block, text });
      replaced = true;
    }
  }
  if (!replaced) content.unshift({ type: "text", text });
  return { ...message, content };
}

function haveSameRelevantToolEntries<T>(
  message: AgentMessage,
  previous: ReadonlyMap<string, T> | undefined,
  next: ReadonlyMap<string, T> | undefined,
): boolean {
  if (previous === next || message.role !== "assistant") return true;
  for (const block of (message as AssistantMessage).content ?? []) {
    if (block.type === "toolCall" && previous?.get(block.toolCallId) !== next?.get(block.toolCallId)) {
      return false;
    }
  }
  return true;
}

export { MessageNoticeContext } from "./ExportImage";

export const MessageView = memo(function MessageView({ message, modelName, isStreaming, toolResults, cwd, onOpenFile, onOpenSession, entryId, forkEntryId, searchBlock, searchTarget, onFork, forking, prevAssistantEntryId, onEditContent, onCancelEdit, isEditing, isTurnEnd, expandOutput, sessionId, writtenFiles, latestTurn, createdRoutines, questionAnswers, activeQuestionId, onAnswer, turnDurationSeconds, turnTiming, isProcess, steered, toolsNotRun, toolClocks, continuePrompt, onContinue, onCompact, isCompacting, compactError }: Props) {
  if (message.role === "user" && message.routineRun) {
    return <RoutineRunView message={message} routineRun={message.routineRun} searchTarget={searchTarget} cwd={cwd} onOpenFile={onOpenFile} />;
  }
  if (message.role === "user") {
    return <UserMessageView message={message as UserMessage} cwd={cwd} onOpenFile={onOpenFile} forkEntryId={entryId ?? forkEntryId} onFork={onFork} forking={forking} prevAssistantEntryId={prevAssistantEntryId} onEditContent={onEditContent} onCancelEdit={onCancelEdit} isEditing={isEditing} />;
  }
  if (message.role === "assistant") {
    return <AssistantMessageView message={message as AssistantMessage} modelName={modelName} isStreaming={isStreaming} toolResults={toolResults} cwd={cwd} onOpenFile={onOpenFile} onOpenSession={onOpenSession} isTurnEnd={isTurnEnd} sessionId={sessionId} entryId={entryId} searchBlock={searchBlock} writtenFiles={writtenFiles} latestTurn={latestTurn} createdRoutines={createdRoutines} questionAnswers={questionAnswers} activeQuestionId={activeQuestionId} onAnswer={onAnswer} turnDurationSeconds={turnDurationSeconds} turnTiming={turnTiming} isProcess={isProcess} steered={steered} toolsNotRun={toolsNotRun} toolClocks={toolClocks} continuePrompt={continuePrompt} onContinue={onContinue} onCompact={onCompact} isCompacting={isCompacting} compactError={compactError} />;
  }
  if (message.role === "toolResult") {
    // Rendered inline under its toolCall — skip standalone rendering if paired
    return null;
  }
  if (message.role === "custom") {
    const customMessage = message as CustomMessage;
    if (customMessage.customType === "compaction") {
      return <CompactionMessageView message={customMessage} />;
    }
    if (customMessage.customType === CACHE_WARM_MESSAGE_TYPE) {
      return <CacheWarmView message={customMessage} />;
    }
    if (isSubagentNotificationMessage(customMessage)) {
      return <SubagentNotificationView message={customMessage} cwd={cwd} onOpenFile={onOpenFile} />;
    }
    return <CustomMessageView message={customMessage} cwd={cwd} onOpenFile={onOpenFile} isProcess={isProcess} />;
  }
  if (message.role === "bashExecution") {
    return <BashExecutionView message={message as BashExecutionMessage} sessionId={sessionId} expanded={expandOutput} live={isStreaming} />;
  }
  return null;
}, (prev, next) => {
  return prev.message === next.message
    && prev.toolsNotRun === next.toolsNotRun
    && prev.isStreaming === next.isStreaming
    && haveSameRelevantToolEntries(prev.message, prev.toolResults, next.toolResults)
    && haveSameRelevantToolEntries(prev.message, prev.toolClocks, next.toolClocks)
    && prev.cwd === next.cwd
    && prev.onOpenFile === next.onOpenFile
    && prev.onOpenSession === next.onOpenSession
    && prev.entryId === next.entryId
    && prev.forkEntryId === next.forkEntryId
    && prev.searchBlock === next.searchBlock
    && prev.searchTarget === next.searchTarget
    && prev.onFork === next.onFork
    && prev.forking === next.forking
    && prev.prevAssistantEntryId === next.prevAssistantEntryId
    && prev.onEditContent === next.onEditContent
    && prev.onCancelEdit === next.onCancelEdit
    && prev.isEditing === next.isEditing
    && prev.isTurnEnd === next.isTurnEnd
    && prev.expandOutput === next.expandOutput
    && prev.modelName === next.modelName
    && prev.writtenFiles === next.writtenFiles
    && prev.latestTurn === next.latestTurn
    && prev.createdRoutines === next.createdRoutines
    && prev.activeQuestionId === next.activeQuestionId
    && prev.onAnswer === next.onAnswer
    && (prev.questionAnswers === next.questionAnswers || prev.message.role !== "assistant" || prev.message.content.every((block) => (
      block.type !== "toolCall" || block.toolName !== "ask_user"
      || prev.questionAnswers?.get(block.toolCallId) === next.questionAnswers?.get(block.toolCallId)
    )))
    && prev.turnDurationSeconds === next.turnDurationSeconds
    && prev.turnTiming === next.turnTiming
    && prev.sessionId === next.sessionId
    && prev.isProcess === next.isProcess
    && prev.steered === next.steered
    && prev.continuePrompt === next.continuePrompt
    && prev.onContinue === next.onContinue
    && prev.onCompact === next.onCompact
    && prev.isCompacting === next.isCompacting
    && prev.compactError === next.compactError;
});

function UserTextWithMentions({ text: fullText, cwd, onOpenFile }: { text: string; cwd?: string; onOpenFile?: (filePath: string) => void }) {
  const { quotes, message: text } = splitQuotedPrompt(fullText);
  if (quotes.length) {
    return (
      <>
        <div className="quote-card-strip" style={{ marginBottom: text.trim() ? 8 : 0 }}>
          {quotes.map((quote, index) => <QuoteCard key={index} quote={quote} />)}
        </div>
        {text.trim() ? <UserTextWithMentions text={text} cwd={cwd} onOpenFile={onOpenFile} /> : null}
      </>
    );
  }
  const parts = splitImageMentions(text);
  const mentions = parts.filter((part): part is { type: "mention"; path: string } => part.type === "mention");
  const rest = parts.filter((part) => part.type === "text").map((part) => part.value).join("").trim();
  if (!mentions.length) {
    return <SafeMarkdownBody className="markdown-user-message" cwd={cwd} onOpenFile={onOpenFile}>{text}</SafeMarkdownBody>;
  }
  return (
    <>
      <ImageThumbs
        images={mentions.map((part) => ({ src: mentionImageUrl(part.path, cwd) }))}
        style={{ marginBottom: rest ? 8 : 0 }}
      />
      {rest ? <SafeMarkdownBody className="markdown-user-message" cwd={cwd} onOpenFile={onOpenFile}>{rest}</SafeMarkdownBody> : null}
    </>
  );
}

// pi SDK appends model-facing image hints to the user text when an attachment is
// resized/converted (image-process.js / formatDimensionNote). Useful to the model,
// noise to the human — strip from display only; session data stays untouched.
const IMAGE_HINT_LINE =
  /^\[Image(?:: original \d+x\d+, displayed at \d+x\d+\. Multiply coordinates by \d+\.\d{2} to map to original image\.| converted from \S+ to \S+\.)\]$/;

function stripImageHints(text: string): string {
  const lines = text.replace(/\r\n?/g, "\n").split("\n");
  let end = lines.length;
  while (end > 0 && (lines[end - 1].trim() === "" || IMAGE_HINT_LINE.test(lines[end - 1].trim()))) end -= 1;
  return lines.slice(0, end).join("\n");
}

function UserMessageView({ message, cwd, onOpenFile, forkEntryId, onFork, forking, prevAssistantEntryId, onEditContent, onCancelEdit, isEditing }: {
  message: UserMessage;
  cwd?: string;
  onOpenFile?: (filePath: string) => void;
  forkEntryId?: string;
  onFork?: (forkEntryId: string, message: UserMessage) => void;
  forking?: boolean;
  prevAssistantEntryId?: string;
  onEditContent?: (message: UserMessage, targetId: string) => void;
  onCancelEdit?: () => void;
  isEditing?: boolean;
}) {
  const { t, locale } = useI18n();
  const [hovered, setHovered] = useState(false);
  const [copied, setCopied] = useState(false);
  const [expandedSkillIndex, setExpandedSkillIndex] = useState<number | null>(null);
  // Long bubbles fold instead of scrolling inside: a nested scroller traps touch scrolling.
  const [showAll, setShowAll] = useState(false);
  const [overflowing, setOverflowing] = useState(false);
  const clipRef = useRef<HTMLDivElement>(null);
  const bodyRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const clip = clipRef.current;
    const body = bodyRef.current;
    if (!clip || !body || showAll || typeof ResizeObserver === "undefined") return;
    const measure = () => setOverflowing(body.offsetHeight > clip.clientHeight + 1);
    const observer = new ResizeObserver(measure);
    observer.observe(clip);
    observer.observe(body);
    return () => observer.disconnect();
  }, [showAll]);

  const content = stripImageHints(
    typeof message.content === "string"
      ? message.content
      : message.content
          .filter((b): b is TextContent => b.type === "text")
          .map((b) => b.text)
          .join("\n"),
  );

  const imageBlocks: ImageContent[] =
    typeof message.content === "string"
      ? []
      : message.content.filter((b): b is ImageContent => b.type === "image");

  const skillExpansion = parseSkillExpansion(content);
  const commandText = skillExpansion ? skillExpansionToCommand(content) : null;
  const commandArgs = skillExpansion?.args ?? "";
  const commandArgsHasRichBlocks = Boolean(
    commandArgs && (
      commandArgs.startsWith("<quote")
      || splitImageMentions(commandArgs).some((part) => part.type === "mention")
    ),
  );
  const expandedSkill = skillExpansion && expandedSkillIndex !== null
    ? skillExpansion.skills[expandedSkillIndex] ?? null
    : null;

  const time = formatTime(message.timestamp, locale);
  const canFork = !!forkEntryId && !!onFork;
  const copyTarget = commandText ?? content;
  const editTarget = commandText ? replaceUserMessageText(message, commandText) : message;

  const imageBlocksNode = imageBlocks.length > 0 && (
    <ImageThumbs
      images={imageBlocks.map((img) => ({ src: imageSource(img) })).filter((img) => img.src)}
      style={{ marginBottom: content ? 8 : 0 }}
    />
  );
  const canEdit = !!prevAssistantEntryId && !!onEditContent;
  const canCancelEdit = !!isEditing && !!onCancelEdit;

  const copyContent = () => {
    copyText(copyTarget).then(() => {
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    }, () => {});
  };

  return (
    <div
      style={{ marginBottom: 10, display: "flex", flexDirection: "column", alignItems: "flex-end" }}
      onMouseEnter={() => setHovered(true)}
      onMouseLeave={() => setHovered(false)}
    >
      <div className="user-bubble-row">
        <div
          style={{
            flex: 1,
            minWidth: 0,
            background: "var(--user-bg)",
            // Borderless: the tint separates it; editing adds a state ring (transparent at rest, so no shift).
            border: `1px solid ${isEditing ? "var(--accent)" : "transparent"}`,
            borderRadius: 6,
            padding: "6px 11px",
            fontSize: "calc(14px + var(--chat-font-size-offset, 0px))",
            lineHeight: 1.58,
            color: "var(--text)",
            wordBreak: "break-word",
          }}
        >
          <div
            ref={clipRef}
            className="user-bubble-clip"
            data-clamped={overflowing && !showAll ? "true" : undefined}
            style={{ maxHeight: showAll ? undefined : USER_BUBBLE_MAX_HEIGHT }}
          >
          <div ref={bodyRef}>
          {skillExpansion ? (
            <div style={{ display: "flex", flexDirection: "column", gap: 6, minWidth: 0 }}>
              {imageBlocksNode}
              <div style={{ display: "flex", alignItems: "flex-start", gap: 8, flexWrap: "wrap" }}>
                {skillExpansion.skills.map((skill, index) => {
                  const isExpanded = expandedSkillIndex === index;
                  return (
                    <button
                      key={`${skill.name}-${index}`}
                      type="button"
                      onClick={() => setExpandedSkillIndex((prev) => (prev === index ? null : index))}
                      title={isExpanded ? t("i18n.collapse") : t("i18n.expand")}
                      aria-expanded={isExpanded}
                      style={{
                        display: "flex",
                        alignItems: "center",
                        gap: 6,
                        flexShrink: 0,
                        padding: 0,
                        background: "none",
                        border: "none",
                        cursor: "pointer",
                        color: "var(--accent)",
                        fontFamily: "var(--font-chat)",
                        fontSize: "calc(12px + var(--chat-font-size-offset, 0px))",
                        textAlign: "left",
                      }}
                    >
                      <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                        /skill:{skill.name}
                      </span>
                      <svg
                        width="12"
                        height="12"
                        viewBox="0 0 24 24"
                        fill="none"
                        stroke="currentColor"
                        strokeWidth="2.2"
                        strokeLinecap="round"
                        strokeLinejoin="round"
                        style={{ flexShrink: 0, opacity: 0.75, transform: isExpanded ? "rotate(180deg)" : "none", transition: "transform var(--motion-fast)" }}
                        aria-hidden="true"
                      >
                        <polyline points="6 9 12 15 18 9" />
                      </svg>
                    </button>
                  );
                })}
                {commandArgs && !commandArgsHasRichBlocks && (
                  <span style={{
                    color: "var(--text)",
                    fontFamily: "var(--font-chat)",
                    fontSize: "calc(14px + var(--chat-font-size-offset, 0px))",
                    lineHeight: 1.58,
                    whiteSpace: "pre-wrap",
                    wordBreak: "break-word",
                    flex: "1 0 auto",
                    width: "max-content",
                    maxWidth: "100%",
                  }}>
                    {commandArgs}
                  </span>
                )}
              </div>
              {commandArgsHasRichBlocks && (
                <UserTextWithMentions text={commandArgs} cwd={cwd} onOpenFile={onOpenFile} />
              )}
              {expandedSkill && (
                <MarkdownBody className="markdown-user-message" cwd={cwd} onOpenFile={onOpenFile}>{expandedSkill.body}</MarkdownBody>
              )}
            </div>
          ) : (
          <>
          {imageBlocksNode}
          {content && <UserTextWithMentions text={content} cwd={cwd} onOpenFile={onOpenFile} />}
          </>
          )}
          </div>
          </div>
          {overflowing && (
            <button
              type="button"
              className="user-bubble-toggle"
              aria-expanded={showAll}
              aria-label={showAll ? t("i18n.collapse") : t("i18n.expand")}
              title={showAll ? t("i18n.collapse") : t("i18n.expand")}
              onClick={() => setShowAll((prev) => !prev)}
            >
              <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                <polyline points="6 9 12 15 18 9" />
              </svg>
            </button>
          )}
        </div>

      </div>

      {/* Bottom row: timestamp, then the actions pinned to the right edge. */}
      <div style={{
        display: "flex", alignItems: "center", justifyContent: "flex-end",
        gap: 4, marginTop: 2,
      }}>
          {/* The answer footer already dates the turn; the send time is on-demand detail. */}
          {time && <span data-user-time style={{ fontSize: 11, lineHeight: 1.35, color: "var(--text-dim)", fontVariantNumeric: "tabular-nums", userSelect: "none", opacity: hovered ? 1 : 0, transition: "opacity var(--motion-fast)" }}>{time}</span>}
          <div
            className="message-action-group"
            style={{
              opacity: (hovered || forking || canCancelEdit) ? 1 : 0,
              pointerEvents: (hovered || forking || canCancelEdit) ? "auto" : "none",
            }}
          >
            <button
              type="button"
              className="message-action-button"
              data-copied={copied ? "true" : undefined}
              onClick={copyContent}
              title={copied ? t("i18n.copied") : t("i18n.copyMessage")}
              aria-label={copied ? t("i18n.copied") : t("i18n.copy")}
            >
              {copied ? (
                <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                  <polyline points="20 6 9 17 4 12" />
                </svg>
              ) : (
                <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                  <CopyGlyph />
                </svg>
              )}
            </button>
              {canEdit && !canCancelEdit && (
                <button
                  type="button"
                  className="message-action-button"
                  onClick={() => onEditContent!(editTarget, prevAssistantEntryId!)}
                  title={t("i18n.editFromHereTitle")}
                  aria-label={t("i18n.editFromHere")}
                >
                  <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                    <polyline points="15 10 20 15 15 20" />
                    <path d="M4 4v7a4 4 0 0 0 4 4h12" />
                  </svg>
                </button>
              )}
              {canCancelEdit && (
                <button
                  type="button"
                  className="message-action-button"
                  onClick={onCancelEdit}
                  title={t("i18n.cancel")}
                  aria-label={t("i18n.cancel")}
                >
                  <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" aria-hidden="true">
                    <path d="M6 6l12 12M18 6L6 18" />
                  </svg>
                </button>
              )}
              {canFork && (
                <button
                  type="button"
                  className="message-action-button"
                  onClick={() => { onFork!(forkEntryId!, editTarget); }}
                  disabled={forking}
                  title={forking ? t("i18n.creatingSession") : t("i18n.newSessionTitle")}
                  aria-label={forking ? t("i18n.creating") : t("i18n.newSession")}
                >
                  <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                    <line x1="6" y1="3" x2="6" y2="15" />
                    <circle cx="18" cy="6" r="3" />
                    <circle cx="6" cy="18" r="3" />
                    <path d="M18 9a9 9 0 0 1-9 9" />
                  </svg>
                </button>
              )}
          </div>
      </div>
    </div>
  );
}

/**
 * A routine run's prompt (docs/routines.md): a centered "routine · time" link to the routine, not a
 * user bubble; the chevron shows the instructions this run sent.
 */
function RoutineRunView({ message, routineRun, searchTarget, cwd, onOpenFile }: { message: UserMessage; routineRun: NonNullable<UserMessage["routineRun"]>; searchTarget?: boolean; cwd?: string; onOpenFile?: (filePath: string) => void }) {
  const { t, locale } = useI18n();
  const [expanded, setExpanded] = useState(Boolean(searchTarget));
  // A search match is in the instructions: show them.
  useEffect(() => { if (searchTarget) setExpanded(true); }, [searchTarget]);
  const name = routineRun.name ?? t("chat.routineRun");
  const time = formatTime(message.timestamp, locale);
  return (
    <TranscriptMarker
      data-routine-run=""
      icon={<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={iconStroke(12)} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="9" /><path d="M12 7v5l3 2" /></svg>}
      text={name}
      meta={time ?? undefined}
      title={t("chat.openRoutine", { name })}
      onClick={() => requestOpenRoutine(routineRun.routineId)}
      expanded={expanded}
      onToggle={() => setExpanded((value) => !value)}
      toggleLabel={expanded ? t("chat.routineRunHidePrompt") : t("chat.routineRunShowPrompt")}
    >
      <MarkdownBody className="markdown-compaction-message" cwd={cwd} onOpenFile={onOpenFile}>{getMessageText(message.content)}</MarkdownBody>
    </TranscriptMarker>
  );
}

/**
 * A transcript event that is not a turn (routine run, compaction, cache refreshes): one centered
 * dim line, icon + text, with an optional chevron that opens a panel below (docs/ui.md).
 */
function TranscriptMarker({ icon, text, meta, title, onClick, expanded = false, onToggle, toggleLabel, children, ...data }: {
  icon: ReactNode;
  text: string;
  /** Shown after " · " and never truncated; the text ellipsizes first. */
  meta?: string;
  title?: string;
  onClick?: () => void;
  expanded?: boolean;
  onToggle?: () => void;
  toggleLabel?: string;
  children?: ReactNode;
  [dataAttribute: `data-${string}`]: string;
}) {
  const label = <>{icon}<span className="chat-marker-text">{text}</span>{meta && <span className="chat-marker-meta">· {meta}</span>}</>;
  return (
    <div className="chat-marker" {...data}>
      <div className="chat-marker-line">
        {onClick
          ? <button type="button" onClick={onClick} title={title}>{label}</button>
          : <span title={title}>{label}</span>}
        {onToggle && (
          <button type="button" className="chat-marker-toggle" aria-expanded={expanded} onClick={onToggle} title={toggleLabel} aria-label={toggleLabel}>
            <svg width="10" height="10" viewBox="0 0 10 10" fill="none" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
              <polyline points="2 3.5 5 6.5 8 3.5" />
            </svg>
          </button>
        )}
      </div>
      {expanded && children && <div className="chat-marker-panel">{children}</div>}
    </div>
  );
}

/** Refreshes of the kept-alive prompt cache during one idle stretch (lib/cache-keepalive.ts). */
function CacheWarmView({ message }: { message: CustomMessage }) {
  const { t, locale } = useI18n();
  const details = message.details as CacheWarmDetails;
  const time = formatTime(message.timestamp, locale);
  const parts = [
    t("chat.cacheWarmCount", { count: details.count }),
    details.missed ? t("chat.cacheWarmMissed") : time,
    formatMessageCost(details.cost),
  ].filter((part): part is string => Boolean(part));
  return (
    <TranscriptMarker
      data-cache-warm=""
      icon={<CacheKeepaliveIcon />}
      text={parts[0]}
      meta={parts.slice(1).join(" · ")}
      title={t("chat.cacheWarmTitle")}
    />
  );
}

function AssistantMessageView({
  message,
  modelName,
  isStreaming,
  toolResults,
  cwd,
  onOpenFile,
  onOpenSession,
  isTurnEnd,
  sessionId,
  entryId,
  searchBlock,
  writtenFiles,
  latestTurn,
  createdRoutines,
  questionAnswers,
  activeQuestionId,
  onAnswer,
  turnDurationSeconds,
  turnTiming,
  isProcess,
  steered,
  toolsNotRun,
  toolClocks,
  continuePrompt,
  onContinue,
  onCompact,
  isCompacting,
  compactError,
}: {
  message: AssistantMessage;
  modelName?: string;
  isStreaming?: boolean;
  toolResults?: Map<string, ToolResultMessage>;
  cwd?: string;
  onOpenFile?: (filePath: string) => void;
  onOpenSession?: (sessionId: string) => void;
  isTurnEnd?: boolean;
  sessionId?: string;
  entryId?: string;
  searchBlock?: AssistantContentBlock;
  writtenFiles?: WrittenFile[];
  /** The message is in the session's last turn: its written files are "this turn" (with Review), and touch keeps its answer actions shown. */
  latestTurn?: boolean;
  createdRoutines?: CreatedRoutine[];
  questionAnswers?: ReadonlyMap<string, string | null>;
  activeQuestionId?: string | null;
  onAnswer?: (answer: string) => Promise<void>;
  turnDurationSeconds?: number;
  /** Formatted "TTFT · TPS" for the reply group (lib/model-timing.ts). */
  turnTiming?: string;
  isProcess?: boolean;
  steered?: boolean;
  toolsNotRun?: boolean;
  toolClocks?: ToolClocks;
  continuePrompt?: string;
  onContinue?: (prompt: string) => void;
  onCompact?: () => void;
  isCompacting?: boolean;
  compactError?: string | null;
}) {
  const { t, locale } = useI18n();
  const [copied, setCopied] = useState(false);
  const image = useExportImage();
  const rootRef = useRef<HTMLDivElement>(null);
  const blockItems = useMemo(() => (message.content ?? [])
    .map((block, originalIndex) => ({ block, originalIndex }))
    // No row for content-less thinking even while streaming: the settled message drops it
    // (encrypted reasoning), and a row that vanishes at message_end bounces the live tail.
    // The group header already says "Thinking…".
    .filter(({ block }) => !isEmptyThinkingBlock(block)), [message.content]);
  const blocks = useMemo(() => blockItems.map(({ block }) => block), [blockItems]);
  // Older history has only batch timestamps; prefer the SDK's per-tool execution time.
  const toolStartedAt = message.completedAt ?? message.timestamp;
  const toolCallDurations = useMemo<Map<string, number>>(() => {
    const map = new Map<string, number>();
    if (!toolResults) return map;
    for (const block of message.content) {
      if (block.type !== "toolCall") continue;
      const result = toolResults.get(block.toolCallId);
      const ms = result?.durationMs;
      const secs = typeof ms === "number" && Number.isFinite(ms) && ms >= 0
        ? Math.round(ms / 1000)
        : elapsedSeconds(toolStartedAt, result?.timestamp);
      if (secs !== undefined && secs > 0) map.set(block.toolCallId, secs);
    }
    return map;
  }, [message.content, toolResults, toolStartedAt]);
  const providerError = getAssistantErrorMessage(message, { isStreaming });
  const aborted = isAssistantAborted(message, { isStreaming });
  const truncated = isAssistantTruncated(message, { isStreaming });
  const unansweredTruncation = truncated && !hasAssistantAnswer(message);
  const hasTextContent = !isStreaming
    && (aborted || steered || isTurnEnd)
    && blocks.some((block) => block.type === "text" && stripAnsi(block.text).length > 0);
  const time = isTurnEnd && !isStreaming ? formatTime(message.timestamp, locale) : null;
  const modelLabel = isTurnEnd && !isStreaming ? (modelName || message.model || null) : null;
  const duration = isTurnEnd && !isStreaming && turnDurationSeconds ? formatDuration(turnDurationSeconds, t) : null;
  const timing = isTurnEnd && !isStreaming ? turnTiming ?? null : null;
  const showFooter = aborted || steered || (isTurnEnd && !isStreaming && Boolean(modelLabel || duration || time || hasTextContent));
  const copyContent = () => {
    const textContent = blocks
      .filter((block): block is TextContent => block.type === "text")
      .map((block) => stripAnsi(block.text))
      .join("\n");
    copyText(textContent).then(() => {
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    }, () => {});
  };


  // A truncated turn whose only block was empty thinking must still render, so its
  // notice is not silently swallowed by the empty-content guard.
  if (blocks.length === 0 && !isStreaming && !providerError && !truncated && !aborted && !steered) return null;

  return (
    <div
      ref={rootRef}
      data-message-role="assistant"
      data-entry-id={entryId}
      data-latest-turn={latestTurn ? "" : undefined}
      className={isTurnEnd ? "is-turn-end" : undefined}
    >
      <div className="assistant-blocks">
        {blockItems.map(({ block, originalIndex }, displayIndex) => {
          const thinking = block.type === "thinking" ? block as ThinkingContent : null;
          const thinkingStart = thinking ? thinking.startedAt ?? message.timestamp : undefined;
          const thinkingDuration = thinking ? thinkingDurationSeconds(thinking, message) : undefined;
          const isLiveThinking = Boolean(
            isStreaming
            && thinking
            && displayIndex === blockItems.length - 1
            && thinkingDuration === undefined
            && typeof thinkingStart === "number",
          );
          return (
            <BlockView
              key={originalIndex}
              block={block}
              searchTarget={block === searchBlock}
              toolResults={toolResults}
              toolsNotRun={toolsNotRun || message.stopReason === "aborted" || message.stopReason === "error"}
              questionAnswer={block.type === "toolCall" ? questionAnswers?.get(block.toolCallId) : undefined}
              questionActive={block.type === "toolCall" && block.toolCallId === activeQuestionId && !isStreaming}
              onAnswer={onAnswer}
              isStreaming={isStreaming}
              streamingDuration={thinkingDuration}
              startTime={thinkingStart}
              live={isLiveThinking}
              toolClock={block.type === "toolCall" ? toolClocks?.get(block.toolCallId) : undefined}
              toolCallDurations={toolCallDurations}
              cwd={cwd}
              onOpenFile={onOpenFile}
              onOpenSession={onOpenSession}
              sessionId={sessionId}
              entryId={entryId}
              blockIndex={originalIndex}
            />
          );
        })}
      </div>

      {providerError && (
        isProcess ? (
          <div style={{ marginTop: blocks.length > 0 ? 4 : 0 }}>
            <ProcessErrorCard error={providerError} />
          </div>
        ) : (
          <div
            role="alert"
            data-turn-error=""
            style={{
              marginTop: blocks.length > 0 ? 8 : 0,
              padding: "7px 10px",
              border: "1px solid color-mix(in srgb, var(--danger) 30%, transparent)",
              borderRadius: 6,
              background: "color-mix(in srgb, var(--danger) 7%, transparent)",
              color: "var(--danger)",
              fontSize: 12,
              lineHeight: 1.5,
              whiteSpace: "pre-wrap",
              overflowWrap: "anywhere",
            }}
          >
            Error: {providerError}
          </div>
        )
      )}

      {truncated && (
        <div
          role="status"
          style={{
            marginTop: blocks.length > 0 ? 8 : 0,
            padding: "7px 10px",
            border: "1px solid color-mix(in srgb, var(--warning) 35%, transparent)",
            borderRadius: 6,
            background: "color-mix(in srgb, var(--warning) 8%, transparent)",
            color: "var(--text-muted)",
            fontSize: 12,
            lineHeight: 1.5,
          }}
        >
          {t(unansweredTruncation ? "chat.truncatedWithoutAnswer" : "chat.truncatedByOutputLimit")}
          {unansweredTruncation && onCompact && (
            <button
              type="button"
              className="meta-link"
              onClick={onCompact}
              disabled={isCompacting}
              style={{ display: "block", marginTop: 8 }}
            >
              {t(isCompacting ? "chat.compacting" : "chat.compactContext")}
            </button>
          )}
          {unansweredTruncation && compactError && (
            <div role="alert" style={{ marginTop: 8, color: "var(--danger)", whiteSpace: "pre-wrap" }}>{compactError}</div>
          )}
        </div>
      )}

      {continuePrompt && onContinue && !unansweredTruncation && (providerError || truncated) && (
        <TurnContinueAction prompt={continuePrompt} onContinue={onContinue} />
      )}

      {writtenFiles && writtenFiles.length > 0 && (
        <TurnWrittenFiles files={writtenFiles} cwd={cwd} latest={latestTurn} onOpenFile={onOpenFile} />
      )}

      {createdRoutines && createdRoutines.length > 0 && <TurnCreatedRoutines routines={createdRoutines} />}

      {showFooter && (
        // Who answered, how long the turn took, when it ended; copy sits right after them.
        <div data-answer-footer style={{ display: "flex", alignItems: "center", gap: 10, minWidth: 0, marginTop: 2, color: "var(--text-dim)", fontSize: 11, lineHeight: 1.35, fontFamily: "var(--font-ui)", fontVariantNumeric: "tabular-nums" }}>
          {(aborted || steered) && <span data-answer-stopped>{t(aborted ? "chat.operationAborted" : "chat.steered")}</span>}
          {modelLabel && (
            <span data-answer-model style={{ fontVariantNumeric: "normal", minWidth: 0, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{modelLabel}</span>
          )}
          {duration && (
            <span data-answer-duration title={t("chat.turnDuration")} style={{ display: "inline-flex", alignItems: "center", gap: 4, flexShrink: 0, whiteSpace: "nowrap", userSelect: "none" }}>
              <svg className="meta-row-icon" width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={iconStroke(12)} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                <path d="M5 22h14M5 2h14" />
                <path d="M17 22v-4.17a2 2 0 0 0-.59-1.42L12 12l-4.41 4.41A2 2 0 0 0 7 17.83V22" />
                <path d="M7 2v4.17a2 2 0 0 0 .59 1.42L12 12l4.41-4.41A2 2 0 0 0 17 6.17V2" />
              </svg>
              {duration}
            </span>
          )}
          {timing && (
            <span data-answer-timing title={t("session.performance")} style={{ display: "inline-flex", alignItems: "center", gap: 4, flexShrink: 0, whiteSpace: "nowrap", userSelect: "none" }}>
              {/* Same raised Lucide gauge as the composer readout. */}
              <svg className="meta-row-icon" width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={iconStroke(12)} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                <path d="m12 12 4-4" />
                <path d="M3.34 17a10 10 0 1 1 17.32 0" />
              </svg>
              {/* Spelled out: a bare "6.7s" beside the turn duration reads as another span. */}
              TTFT {timing}
            </span>
          )}
          {time && (
            <span data-answer-time style={{ display: "inline-flex", alignItems: "center", gap: 4, flexShrink: 0, whiteSpace: "nowrap", userSelect: "none" }}>
              <svg className="meta-row-icon" width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={iconStroke(12)} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                <circle cx="12" cy="12" r="10" />
                <path d="M12 6v6l4 2" />
              </svg>
              {time}
            </span>
          )}
          {hasTextContent && (
              <button
                type="button"
                className="answer-copy-button message-action-button"
                style={{ marginLeft: -5 }}
                data-copied={copied ? "true" : undefined}
                onClick={copyContent}
                title={copied ? t("i18n.copied") : t("i18n.copyMessage")}
                aria-label={copied ? t("i18n.copied") : t("i18n.copy")}
              >
                {copied ? (
                  <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                    <polyline points="20 6 9 17 4 12" />
                  </svg>
                ) : (
                  <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                    <CopyGlyph />
                  </svg>
                )}
              </button>
          )}
          {hasTextContent && (
              <button
                type="button"
                className="answer-copy-button message-action-button"
                style={{ marginLeft: -10 }}
                data-copied={image.done ? "true" : undefined}
                disabled={image.busy}
                onClick={() => image.run(rootRef.current, `pi-answer-${entryId ?? message.timestamp}.png`)}
                title={image.title}
                aria-label={t("i18n.exportImage")}
              >
                <ExportImageIcon done={image.done} />
              </button>
          )}
        </div>
      )}

    </div>
  );
}

/** A quiet follow-up under the notice that ended the turn, styled like the answer's meta row. */
function TurnContinueAction({ prompt, onContinue }: { prompt: string; onContinue: (prompt: string) => void }) {
  const { t } = useI18n();
  const ref = useRef<HTMLButtonElement>(null);
  // Appears when the run settles; inside the capped process list it may land below the fold.
  useEffect(() => {
    const button = ref.current;
    const box = button?.closest<HTMLElement>(".process-details-list");
    if (!button || !box) return;
    const overflow = button.getBoundingClientRect().bottom - box.getBoundingClientRect().bottom;
    if (overflow > 0) box.scrollTop += overflow + 4;
  }, []);
  return (
    <button
      ref={ref}
      type="button"
      className="turn-continue"
      title={t("chat.continueTurnTitle", { prompt })}
      onClick={() => onContinue(prompt)}
    >
      <span className="step-icon">
        <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={iconStroke(12)} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <polyline points="15 10 20 15 15 20" />
          <path d="M4 4v7a4 4 0 0 0 4 4h12" />
        </svg>
      </span>
      {t("chat.continueTurn")}
    </button>
  );
}

function ProcessErrorCard({ error }: { error: string }) {
  const { t } = useI18n();
  const [expanded, setExpanded] = useState(false);
  const detailId = useId();
  const preview = useMemo(() => {
    const clean = error.replace(/^(Error:\s*)+/i, "").trim();
    return clean.split("\n")[0] || clean;
  }, [error]);

  return (
    <div data-step-card="" className="is-error" data-turn-error="">
      <div className="step-head">
        <button
          type="button"
          aria-expanded={expanded}
          data-step-trigger=""
          aria-controls={detailId}
          title={expanded ? t("chat.collapseProcess") : t("chat.expandProcess")}
          onClick={() => setExpanded((v) => !v)}
        >
          <div className="step-icon">
            <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="var(--danger)" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
              <circle cx="12" cy="12" r="10" />
              <line x1="12" y1="8" x2="12" y2="12" />
              <line x1="12" y1="16" x2="12.01" y2="16" />
            </svg>
          </div>
          <span className="step-label">{t("chat.modelError")}</span>
          <span className="step-preview">{preview}</span>
          <svg data-step-chevron="" width="10" height="10" viewBox="0 0 10 10" fill="none" stroke="var(--text-dim)" strokeWidth="1.3" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
            <polyline points="2 3.5 5 6.5 8 3.5" />
          </svg>
        </button>
      </div>
      {expanded && (
        <div
          id={detailId}
          className="step-body"
          style={{
            padding: "8px 10px",
            lineHeight: 1.55,
            color: "var(--danger)",
            whiteSpace: "pre-wrap",
            overflowWrap: "anywhere",
          }}
        >
          Error: {error}
        </div>
      )}
    </div>
  );
}

/** The one time slot on a step card: frozen duration when done, ticking while live, start time on hover. */
function StepDuration({ seconds, startTime, live, clock }: { seconds?: number; startTime?: number; live?: boolean; clock?: ToolClock }) {
  const { t, locale } = useI18n();
  const monotonic = clock !== undefined;
  const ticking = clock ? "startedAt" in clock : live;
  const [now, setNow] = useState(() => monotonic ? performance.now() : Date.now());
  useEffect(() => {
    if (!ticking) return;
    const id = setInterval(() => setNow(monotonic ? performance.now() : Date.now()), 500);
    return () => clearInterval(id);
  }, [monotonic, ticking]);
  // Intl formatting is costly and this renders on every streaming chunk; the title
  // only changes with the start time or locale.
  const title = useMemo(() => startTime !== undefined
    ? t("chat.stepStartedAt", { time: new Date(startTime).toLocaleTimeString(locale, { hour: "2-digit", minute: "2-digit", second: "2-digit" }) })
    : undefined, [locale, startTime, t]);
  const value = clock ? Math.round(toolClockMs(clock, now) / 1000)
    : live && startTime !== undefined ? Math.max(0, Math.round((now - startTime) / 1000)) : seconds;
  if (value === undefined) return null;
  return (
    <span title={title} style={{ fontSize: 11, color: "var(--text-dim)", flexShrink: 0, fontVariantNumeric: "tabular-nums", lineHeight: 1.35 }}>
      {formatDuration(value, t)}
    </span>
  );
}

function BlockView({ block, searchTarget, toolResults, toolsNotRun, questionAnswer, questionActive, onAnswer, isStreaming, streamingDuration, startTime, live, toolClock, toolCallDurations, cwd, onOpenFile, onOpenSession, sessionId, entryId, blockIndex }: { block: AssistantContentBlock; searchTarget?: boolean; toolResults?: Map<string, ToolResultMessage>; toolsNotRun?: boolean; questionAnswer?: string | null; questionActive?: boolean; onAnswer?: (answer: string) => Promise<void>; isStreaming?: boolean; streamingDuration?: number; startTime?: number; live?: boolean; toolClock?: ToolClock; toolCallDurations?: Map<string, number>; cwd?: string; onOpenFile?: (filePath: string) => void; onOpenSession?: (sessionId: string) => void; sessionId?: string; entryId?: string; blockIndex: number }) {
  if (block.type === "text") {
    const text = (block as TextContent).text;
    if (!text?.trim()) return null;
    return <div data-message-text data-search-target={searchTarget || undefined}><TextBlock block={block as TextContent} isStreaming={isStreaming} cwd={cwd} onOpenFile={onOpenFile} /></div>;
  }
  if (block.type === "image") {
    const src = imageSource(block as ImageContent);
    if (!src) return null;
    return (
      <div data-search-target={searchTarget || undefined} style={{ margin: "8px 0" }}>
        <ImageGallery images={[{ src }]} />
      </div>
    );
  }
  if (block.type === "thinking") {
    return <ThinkingBlock block={block as ThinkingContent} duration={streamingDuration} startTime={startTime} live={live} sessionId={sessionId} entryId={entryId} blockIndex={blockIndex} />;
  }
  if (block.type === "toolCall") {
    const tc = block as ToolCallContent;
    const result = toolResults?.get(tc.toolCallId);
    if (tc.toolName === "ask_user" && !result?.isError) {
      return <QuestionCard key={tc.toolCallId} block={tc} result={result} answer={questionAnswer} active={questionActive} onAnswer={onAnswer} />;
    }
    const duration = toolCallDurations?.get(tc.toolCallId);
    return <ToolCallBlock block={tc} result={result} notRun={toolsNotRun} duration={duration} clock={toolClock} cwd={cwd} sessionId={sessionId} onOpenFile={onOpenFile} onOpenSession={onOpenSession} />;
  }
  return null;
}

function TextBlock({ block, isStreaming, cwd, onOpenFile }: { block: TextContent; isStreaming?: boolean; cwd?: string; onOpenFile?: (filePath: string) => void }) {
  return <SafeMarkdownBody className="markdown-assistant-message" isStreaming={isStreaming} cwd={cwd} onOpenFile={onOpenFile}>{stripAnsi(block.text)}</SafeMarkdownBody>;
}

// Separate layout boxes let streaming update only the last piece. Inline boxes keep
// selection / copy exact, including at hard cuts that did not contain a newline.
function ThinkingText({ text }: { text: string }) {
  const pieces = useMemo(() => splitThinkingPieces(stripAnsi(text)), [text]);
  // Do not memoize pieces: old slice props would pin entire previous streaming strings.
  return pieces.map((piece, index) => (
    <span key={index} style={{ display: "inline-block", width: "100%", verticalAlign: "top" }}>{piece}</span>
  ));
}

// Memoized: once a reply moves on to its answer, a finished thinking block keeps
// the same block object and primitive props, so streaming chunks skip it (it
// re-rendered and re-parsed its preview on every chunk before).
export const ThinkingBlock = memo(function ThinkingBlock({ block, duration, startTime, live, sessionId, entryId, blockIndex }: {
  block: ThinkingContent;
  duration?: number;
  startTime?: number;
  live?: boolean;
  sessionId?: string;
  entryId?: string;
  blockIndex: number;
}) {
  const { t } = useI18n();
  const [expanded, setExpanded] = useState(isThinkingExpandedByDefault);
  const [content, setContent] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const receivedThinking = useRef<string | null>(null);
  const [loadedSource, setLoadedSource] = useState({ sessionId, entryId, blockIndex });
  if (loadedSource.sessionId !== sessionId || loadedSource.entryId !== entryId || loadedSource.blockIndex !== blockIndex) {
    const isPersisting = loadedSource.sessionId === sessionId && loadedSource.blockIndex === blockIndex
      && loadedSource.entryId === undefined && entryId !== undefined;
    setLoadedSource({ sessionId, entryId, blockIndex });
    // An inherited key acquiring its first id is still the same message, not a new entry.
    if (!isPersisting) {
      receivedThinking.current = null;
      setContent(null);
      setLoading(false);
      setError(null);
    }
  }
  if (!block.deferred) receivedThinking.current = block.thinking;
  const tRef = useRef(t);
  tRef.current = t;
  const preview = getThinkingPreview(block.thinking);

  // Keep already-mounted blocks in sync when the preference changes.
  useEffect(() => {
    const onChange = () => setExpanded(isThinkingExpandedByDefault());
    window.addEventListener(THINKING_EXPANDED_EVENT, onChange);
    return () => window.removeEventListener(THINKING_EXPANDED_EVENT, onChange);
  }, []);

  // Load deferred history content whenever the block is expanded.
  // loadThinkingContent() memoizes in-flight promises and drops failed ones
  // from its cache, so re-running this effect is cheap and a failed load can
  // be retried by collapsing and expanding the block again.
  useEffect(() => {
    if (!expanded || !block.deferred || content !== null || receivedThinking.current !== null) return;
    if (!sessionId || !entryId) {
      setError(tRef.current("i18n.thinkingUnavailable"));
      return;
    }
    let cancelled = false;
    setLoading(true);
    setError(null);
    loadThinkingContent(sessionId, entryId, block.sourceIndex ?? blockIndex)
      .then((value) => {
        if (!cancelled) {
          setContent(value);
          setLoading(false);
        }
      })
      .catch((err) => {
        if (!cancelled) {
          setError(err instanceof Error ? err.message : String(err));
          setLoading(false);
        }
      });
    return () => {
      cancelled = true;
    };
  }, [expanded, block.deferred, block.sourceIndex, content, sessionId, entryId, blockIndex]);

  return (
    <div data-step-card="">
      <div className="step-head">
        <button
          type="button"
          aria-expanded={expanded}
          data-step-trigger=""
          aria-label={`${t("i18n.thinking")}${preview ? `: ${preview}` : ""}`}
          title={t("i18n.thinking")}
          onClick={() => setExpanded((v) => !v)}
        >
          <div className="step-icon">
            <ThinkingIcon size={12} />
          </div>
          <span className="step-label">{t("i18n.thinking")}</span>
          {!expanded && (
            <span className="step-preview" style={{ color: "var(--text-dim)" }}>
              {preview ? <ReactMarkdown allowedElements={[]} unwrapDisallowed skipHtml>{preview}</ReactMarkdown> : "..."}
            </span>
          )}
          {expanded && <div style={{ flex: 1 }} />}
          <StepDuration seconds={duration} startTime={startTime} live={live} />
          <svg
            data-step-chevron=""
            width="10"
            height="10"
            viewBox="0 0 10 10"
            fill="none"
            stroke="var(--text-dim)"
            strokeWidth="1.3"
            strokeLinecap="round"
            strokeLinejoin="round"
            aria-hidden="true"
          >
            <polyline points="2 3.5 5 6.5 8 3.5" />
          </svg>
        </button>
      </div>
      {expanded && (
        <div
          className="step-body"
          style={{
            padding: "8px 10px",
            lineHeight: 1.55,
            color: error ? "var(--danger)" : "var(--text-muted)",
            whiteSpace: "pre-wrap",
            overflowWrap: "anywhere",
          }}
        >
           {loading ? t("i18n.loadingThinking") : error ?? <ThinkingText text={(block.deferred ? content ?? receivedThinking.current : block.thinking) ?? ""} />}
        </div>
      )}
      {expanded && <StepCollapseRail onCollapse={() => setExpanded(false)} />}
    </div>
  );
});

/**
 * The left gutter of an open step: click anywhere along it to fold the step without
 * scrolling back to its header. Focus and view then return to the header row.
 */
function StepCollapseRail({ onCollapse }: { onCollapse: () => void }) {
  const { t } = useI18n();
  return (
    <button
      type="button"
      className="step-collapse-rail"
      title={t("chat.collapseStep")}
      aria-label={t("chat.collapseStep")}
      onClick={(event) => {
        const trigger = event.currentTarget.closest("[data-step-card]")?.querySelector<HTMLElement>("[data-step-trigger]");
        onCollapse();
        requestAnimationFrame(() => {
          trigger?.focus({ preventScroll: true });
          trigger?.scrollIntoView({ block: "nearest" });
        });
      }}
    />
  );
}

function isSubagentToolDetails(value: unknown): value is SubagentToolDetails {
  if (!value || typeof value !== "object") return false;
  const details = value as Partial<SubagentToolDetails>;
  return details.kind === "pi-web-subagent" && typeof details.sessionId === "string";
}

export const ToolCallBlock = memo(function ToolCallBlock({ block, result, notRun, duration, startTime, live, clock, cwd, sessionId, onOpenFile, onOpenSession, defaultExpanded = false, label, labelTitle, headerExtra, footer }: { block: ToolCallContent; result?: ToolResultMessage; notRun?: boolean; duration?: number; startTime?: number; live?: boolean; clock?: ToolClock; cwd?: string; sessionId?: string; onOpenFile?: (filePath: string) => void; onOpenSession?: (sessionId: string) => void; defaultExpanded?: boolean; label?: ReactNode; labelTitle?: string; headerExtra?: ReactNode; footer?: ReactNode }) {
  const { t } = useI18n();
  const [expanded, setExpanded] = useState(defaultExpanded);
  const [commandCopied, setCommandCopied] = useState(false);
  const [failedPreviewSrc, setFailedPreviewSrc] = useState<string | null>(null);
  const writtenText = expanded ? getWrittenFileText(block) : null;
  const inputStr = expanded ? (writtenText ?? getToolCallInputText(block)) : "";
  const fieldInput = useMemo(() => expanded
    ? block.rawInput === undefined ? block.input : parseStreamingJson<unknown>(block.rawInput)
    : undefined, [expanded, block.rawInput, block.input]);
  const isStreamingInput = block.rawInput !== undefined;
  // The full command, not the clipped header preview; copyable while the row stays folded.
  const commandText = !isStreamingInput && typeof block.input?.command === "string" && block.input.command.trim() ? block.input.command : undefined;
  const copyCommand = () => {
    if (!commandText) return;
    copyText(commandText).then(() => {
      setCommandCopied(true);
      setTimeout(() => setCommandCopied(false), 1500);
    }, () => {});
  };
  // A command-only input is already the header preview; the expanded body shows it as typed, not as JSON.
  const shellCommand = isStreamingInput ? undefined : getShellCommand(block);
  // A codemode script is shown as written, not as an escaped JSON string.
  const codemodeCode = !isStreamingInput && block.toolName === "codemode" && typeof block.input?.code === "string" ? block.input.code : undefined;
  const isEditTool = isEditToolName(block.toolName);
  const resultDiff = result && !result.isError ? getResultDiff(result) : null;
  const pendingInput = expanded && isEditTool && !isStreamingInput && !result && !notRun ? block.input : null;
  const pendingDiff = useMemo(() => editPreview(pendingInput), [pendingInput]);
  // Completed edits (e.g. agy multi-edit without an ACP diff block) fall back to the recorded edit hunks.
  const completedEditInput = expanded && isEditTool && !isStreamingInput && result && !result.isError && !resultDiff ? block.input : null;
  const completedFallbackDiff = useMemo(() => editPreview(completedEditInput), [completedEditInput]);
  // Codex-style patch tools carry the whole edit in a `patch` argument instead of
  // a `file_path`, so they render through the same split diff as `edit`.
  const isApplyPatchTool = isApplyPatchToolName(block.toolName);
  // A patch tool's `patch` argument is only parsed once the input is complete, so
  // while it streams the raw JSON wrapper would be the only thing to show. Read the
  // partial text back out of the streamed buffer instead.
  const applyPatchText = expanded && isApplyPatchTool
    ? (typeof block.input?.patch === "string"
        ? block.input.patch
        : extractStreamedPatchArgument(block.rawInput))
    : undefined;
  const imageKind = imageToolDisplayKind(block.toolName, block.input, result?.details);
  const presentation = toolPresentation(block.toolName, block.input);
  const delegationLabel = agyDelegationLabel(block.toolName, block.input?.title, result, t);
  const delegatedModel = delegationLabel && typeof block.input?.model === "string" && block.input.model.trim()
    ? block.input.model.trim()
    : undefined;
  const task = delegationLabel && typeof block.input?.task === "string" ? block.input.task : undefined;
  const toolLabel = label ?? delegationLabel ?? (imageKind === "edit" ? t("image.edit") : imageKind === "generate" ? t("image.generate") : presentation.label);

  // Result display
  const resultText = expanded && result
    ? result.content.filter((b): b is { type: "text"; text: string } => b.type === "text").map((b) => b.text).join("\n")
    : null;
  // A generated image has its own result card; its preview in content is for the model.
  const unsupportedBy = presentation.as === "read" && isRecord(result?.details) ? result.details.imageUnsupportedByModel : undefined;
  const embeddedImages = imageKind ? [] : getMessageImages(result?.content ?? []);
  const resultIsEmpty = resultText === null ? false : (resultText.trim() === "(no output)" || resultText.trim() === "");
  const isError = result?.isError ?? false;
  const subagent = isSubagentToolDetails(result?.details) ? result.details : null;
  const plan = notRun && !result ? undefined : readAgyTodoPlan(block, result);
  const preview = plan
    ? { text: t("chat.planProgress", { completed: plan.completed, total: plan.steps.length }) }
    : getToolPreview(block, cwd);
  const previewPath = preview.path;
  const opensFile = presentation.as.toLowerCase() === "read"
    || isEditTool
    || isWriteToolName(block.toolName)
    || (block.toolName === "agy_tool" && block.input?.kind === "move");
  const openablePath = previewPath && opensFile && !isError ? resolveLocalFilePath(previewPath, cwd) : null;
  // Bridge read calls (e.g. agy_read) carry no base64 image in toolResult: preview bitmap files by path
  // through /api/files without touching model context; hide cleanly if the file has since been removed.
  // shortcut: skip UNC paths (//server/share) since encodeFilePathForApi strips leading empty segments;
  // enable once /api/files supports round-tripping UNC paths.
  const canPreviewReadPath = Boolean(openablePath && !openablePath.startsWith("//") && !openablePath.startsWith("\\\\"));
  const readPreviewMime = presentation.as === "read" && result && !isError && embeddedImages.length === 0 && canPreviewReadPath && openablePath
    ? getImageMime(openablePath)
    : null;
  const readPreviewUrl = readPreviewMime && TOOL_RESULT_IMAGE_MIMES.has(readPreviewMime) && openablePath
    ? `/api/files/${encodeFilePathForApi(openablePath)}?type=read${sessionId ? `&sessionId=${encodeURIComponent(sessionId)}` : ""}`
    : null;
  const usesPathPreview = Boolean(readPreviewUrl && readPreviewUrl !== failedPreviewSrc);
  const resultImages: ImageContent[] = usesPathPreview && readPreviewUrl && readPreviewMime
    ? [{ type: "image", source: { type: "url", media_type: readPreviewMime, url: readPreviewUrl } }]
    : embeddedImages;
  // Strip mirror-only rendering metadata (`title`, `kind`) from expanded agy_tool arguments.
  const visibleFieldInput = useMemo(() => {
    if (task) {
      return delegatedModel
        ? { [t("i18n.model")]: delegatedModel, [t("subagent.delegatedTask")]: task }
        : { [t("subagent.delegatedTask")]: task };
    }
    if (block.toolName === "agy_tool" && isRecord(fieldInput)) {
      const entries = Object.entries(fieldInput).filter(([key]) => key !== "title" && key !== "kind");
      return entries.length > 0 ? Object.fromEntries(entries) : null;
    }
    return fieldInput;
  }, [block.toolName, delegatedModel, fieldInput, task, t]);

  return (
    <div data-step-card="" className={isError ? "is-error" : undefined}>
      {/* ── Tool call header ── */}
      <div className="step-head">
        <button
          type="button"
          aria-expanded={expanded}
          data-step-trigger=""
          onClick={() => setExpanded((v) => !v)}
        >
          <div className="step-icon" style={isError ? { color: "var(--danger)" } : undefined}>
            <ToolIcon toolName={subagent || delegationLabel ? "Agent" : presentation.as} isError={isError} size={12} />
          </div>
          <span className="step-label" title={labelTitle ?? (presentation.label === block.toolName ? undefined : block.toolName)}>
            {plan && label == null ? t("chat.plan") : toolLabel}
          </span>
          {presentation.source && presentation.source !== "agy" && <span className="step-tag">{presentation.source}</span>}
          {delegatedModel && <span className="step-tag">{delegatedModel}</span>}
          {isStreamingInput ? (
            <span className="step-preview">{t("chat.generatingToolInput")}</span>
          ) : previewPath && preview.text ? (
            <ToolPathPreview path={previewPath} cwd={cwd} />
          ) : (
            <span className="step-preview">{task?.slice(0, 120) ?? preview.text}</span>
          )}
          {headerExtra}
        </button>
        {commandText && (
          <button
            type="button"
            data-step-action=""
            data-copied={commandCopied ? "true" : undefined}
            onClick={copyCommand}
            title={commandCopied ? t("i18n.copied") : t("chat.copyCommand")}
            aria-label={commandCopied ? t("i18n.copied") : t("chat.copyCommand")}
            style={{ width: 30, display: "grid", placeItems: "center", border: "none", background: "none", cursor: "pointer", flexShrink: 0 }}
          >
            <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={iconStroke(12)} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
              {commandCopied ? <polyline points="20 6 9 17 4 12" /> : <CopyGlyph />}
            </svg>
          </button>
        )}
        {openablePath && onOpenFile && (
          <button
            type="button"
            data-step-action=""
            onClick={() => onOpenFile(openablePath)}
            title={openablePath}
            aria-label={t("chat.openWrittenFile", { name: getFileName(openablePath) })}
            style={{ width: 30, display: "grid", placeItems: "center", border: "none", background: "none", cursor: "pointer", flexShrink: 0 }}
          >
            <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M15 3h6v6" /><path d="M10 14 21 3" /><path d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6" /></svg>
          </button>
        )}
        {subagent && onOpenSession && (
          <button
            type="button"
            data-step-action=""
            onClick={() => onOpenSession(subagent.sessionId)}
            title={t("subagent.open")}
            aria-label={t("subagent.open")}
            style={{ width: 30, display: "grid", placeItems: "center", border: "none", background: "none", cursor: "pointer", flexShrink: 0 }}
          >
            <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M15 3h6v6" /><path d="M10 14 21 3" /><path d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6" /></svg>
          </button>
        )}
        {/* After the actions so every row's duration lines up at the right edge; the trigger stays the focusable control. */}
        <div className="step-tail" aria-hidden="true" onClick={() => setExpanded((v) => !v)}>
          <StepDuration key={clock && "startedAt" in clock ? clock.startedAt : "settled"} seconds={duration} startTime={startTime} live={live} clock={clock} />
          <svg data-step-chevron="" width="10" height="10" viewBox="0 0 10 10" fill="none" stroke="var(--text-dim)" strokeWidth="1.3" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
            <polyline points="2 3.5 5 6.5 8 3.5" />
          </svg>
        </div>
      </div>

      {/* ── Expanded: input args ── */}
      {expanded && plan && <div className="step-body"><AgyTodoChecklist plan={plan} /></div>}
      {expanded && !plan && (isStreamingInput || !isEditTool || (!result && !notRun && !pendingDiff)) && !isApplyPatchTool && (
        writtenText === null && shellCommand === undefined && codemodeCode === undefined
          ? visibleFieldInput !== null && <ToolArguments input={visibleFieldInput} fallback={inputStr} />
          : <pre
          className="step-body"
          style={{
            marginBlock: 0,
            padding: shellCommand === undefined ? "8px 10px" : "6px 10px 0",
            color: shellCommand === undefined && codemodeCode === undefined ? "var(--text-muted)" : "var(--text)",
            fontSize: "calc(12px + var(--chat-font-size-offset, 0px))",
            lineHeight: 1.5,
            overflow: "auto",
            whiteSpace: "pre-wrap",
            overflowWrap: "anywhere",
          }}
        >
          {codemodeCode ?? (shellCommand === undefined ? inputStr : (<><span style={{ color: "var(--text-dim)", userSelect: "none" }}>$ </span>{shellCommand}</>))}
        </pre>
      )}

      {pendingDiff && <PairedDiffResult diff={{ files: pendingDiff }} fallbackPath={previewPath} />}
      {/* ── Paired result — only shown when expanded ── */}
      {expanded && isApplyPatchTool && applyPatchText !== undefined && (
        <div className="step-body">
          <ApplyPatchView patch={applyPatchText} />
        </div>
      )}
      {expanded && isApplyPatchTool && applyPatchText === undefined && (
        <pre
          className="step-body"
          style={{
            marginBlock: 0,
            padding: "8px 10px",
            color: "var(--text-muted)",
            fontSize: "calc(12px + var(--chat-font-size-offset, 0px))",
            lineHeight: 1.5,
            overflow: "auto",
            whiteSpace: "pre-wrap",
            overflowWrap: "anywhere",
          }}
        >
          {t("chat.generatingToolInput")}
        </pre>
      )}
      {expanded && result?.nestedCalls && result.nestedCalls.calls.length > 0 && (
        <NestedCallList nested={result.nestedCalls} cwd={cwd} />
      )}
      {expanded && result && !plan && !(isApplyPatchTool && applyPatchText !== undefined) && (
        resultDiff ? (
          <PairedDiffResult
            diff={resultDiff}
            fallbackPath={previewPath}
          />
        ) : completedFallbackDiff ? (
          <>
            <PairedDiffResult
              diff={{ files: completedFallbackDiff }}
              fallbackPath={previewPath}
            />
            {(!resultIsEmpty || resultImages.length > 0) && (
              <PairedResult
                text={resultText ?? ""}
                images={resultImages}
                isEmpty={resultIsEmpty}
                isError={isError}
                onImageError={usesPathPreview ? setFailedPreviewSrc : undefined}
              />
            )}
          </>
        ) : (
          <PairedResult
            text={resultText ?? ""}
            images={resultImages}
            isEmpty={resultIsEmpty}
            isError={isError}
            onImageError={usesPathPreview ? setFailedPreviewSrc : undefined}
          />
        )
      )}

      {/* ── Tool-result images stay visible while the card is collapsed ──
          They are the point of the call (reading a screenshot, a generated
          image), and hiding them behind the toggle meant reopening every card. */}
      {!expanded && resultImages.length > 0 && (
        <div className="step-body" style={{ padding: "6px 10px 8px" }}>
          <div style={{ display: "flex", flexWrap: "wrap", gap: 8 }}>
            <ToolResultImages images={resultImages} thumbnails onImageError={usesPathPreview ? setFailedPreviewSrc : undefined} />
          </div>
        </div>
      )}
      {typeof unsupportedBy === "string" && unsupportedBy && (
        <div className="step-body" style={{ padding: "4px 10px", color: "var(--warning)" }}>
          {t("chat.readImagePlaceholder", { model: unsupportedBy })}
        </div>
      )}
      {expanded && footer}
      {expanded && <StepCollapseRail onCollapse={() => setExpanded(false)} />}
    </div>
  );
});

/** A plan as compact step rows: a mark for each known status, one line per item. */
export function AgyTodoChecklist({ plan }: { plan: AgyTodoPlan }) {
  const { t } = useI18n();
  if (!plan.steps.length) return <div className="agy-plan-empty">{t("chat.planEmpty")}</div>;
  return (
    <ul className="agy-plan" aria-label={t("chat.plan")}>
      {plan.steps.map((step, index) => {
        const isCurrent = step === plan.current && step.status !== "completed";
        const mark = step.status === "unknown" ? null
          : step.status === "completed" ? <polyline points="2 5.2 4.2 7.4 8 3" />
          : <><circle cx="5" cy="5" r="3.5" />{(isCurrent || step.status === "inProgress") && <circle cx="5" cy="5" r="1.2" fill="currentColor" stroke="none" />}</>;
        return (
          <li key={index} title={step.content} aria-current={isCurrent ? "step" : undefined}>
            <span role={mark ? "img" : undefined} aria-label={step.status !== "unknown" ? t(PLAN_STATUS_KEYS[step.status]) : undefined}>
              {mark && <svg width="10" height="10" viewBox="0 0 10 10" fill="none" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">{mark}</svg>}
            </span>
            <span>{step.content}</span>
          </li>
        );
      })}
    </ul>
  );
}

function ToolArguments({ input, fallback }: { input: unknown; fallback: string }) {
  const fields = input && typeof input === "object" && !Array.isArray(input) ? Object.entries(input) : [];
  const flat = fields.length > 0 && fields.every(([, value]) => value === null || typeof value !== "object");
  const style = { marginBlock: 0, fontSize: "calc(12px + var(--chat-font-size-offset, 0px))", lineHeight: 1.5 };
  if (!flat) return <pre className="step-body" style={{ ...style, padding: "8px 10px", color: "var(--text-muted)", overflow: "auto", whiteSpace: "pre-wrap", overflowWrap: "anywhere" }}>{fallback}</pre>;
  // Keys share the values' mono face: Sarasa UI's Latin (Inter) sits visibly larger than Sarasa Term's (Iosevka) at the same px.
  return (
    <dl className="step-body" data-tool-fields="" style={{ ...style, fontFamily: "var(--font-mono)", display: "grid", gridTemplateColumns: "max-content minmax(0, 1fr)", gap: "4px 12px", padding: "8px 10px" }}>
      {fields.map(([key, value]) => (
        <div key={key} style={{ display: "contents" }}>
          <dt style={{ color: "var(--text-dim)", maxWidth: 120, overflowWrap: "anywhere" }}>{key}</dt>
          <dd style={{ margin: 0, color: "var(--text-muted)", whiteSpace: "pre-wrap", overflowWrap: "anywhere", maxHeight: 260, overflow: "auto" }}>{String(value)}</dd>
        </div>
      ))}
    </dl>
  );
}

/** The tools a codemode script called, in order, as one-line rows like the step list. */
function NestedCallList({ nested, cwd }: { nested: NestedToolCalls; cwd?: string }) {
  const { t } = useI18n();
  return (
    <div
      data-nested-calls=""
      className="step-body"
      style={{
        padding: "6px 10px",
        fontSize: 11,
        lineHeight: 1.35,
        color: "var(--text-muted)",
      }}
    >
      <div style={{ color: "var(--text-dim)", marginBottom: 4 }}>
        {t(nested.complete ? "chat.nestedCalls" : "chat.nestedCallsPartial", { count: nested.calls.length })}
      </div>
      {nested.calls.map((call) => {
        const failed = call.status === "error";
        const preview = call.arguments ? getToolPreview({ type: "toolCall", toolCallId: call.id, toolName: call.name, input: call.arguments }, cwd) : { text: "" };
        return (
          <div key={call.id} title={call.error} style={{ display: "flex", alignItems: "center", gap: 6, minHeight: 20, minWidth: 0, color: failed ? "var(--danger)" : undefined }}>
            {failed && <ToolIcon toolName={call.name} isError size={12} />}
            <span style={{ color: failed ? "var(--danger)" : "var(--text-dim)", flexShrink: 0 }}>{displayToolName(call.name)}</span>
            {preview.path ? <ToolPathPreview path={preview.path} cwd={cwd} /> : (
              <span style={{ flex: 1, minWidth: 0, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                {failed && call.error ? call.error : preview.text}
              </span>
            )}
            {call.status === "unfinished" && <span style={{ color: "var(--text-dim)", flexShrink: 0 }}>{t("chat.nestedCallUnfinished")}</span>}
            {call.durationMs !== undefined && call.durationMs >= 1000 && <StepDuration seconds={Math.round(call.durationMs / 1000)} />}
          </div>
        );
      })}
    </div>
  );
}

/** The image grid used both inside an expanded result and on a collapsed card. */
/**
 * Pull the `patch` string back out of a partially streamed tool-input buffer.
 *
 * `rawInput` is the JSON argument text as it arrives, so an in-progress patch reads
 * like `{"patch":"*** Begin Patch\n*** Update File: a.ts\n@@\n-old\n+new`. Extracting
 * the value lets a streaming apply_patch render as a diff instead of the JSON
 * wrapper. Returns undefined until enough has arrived to be worth showing.
 */
export function extractStreamedPatchArgument(rawInput: string | undefined): string | undefined {
  if (!rawInput) return undefined;
  const match = /"patch"\s*:\s*"((?:[^"\\]|\\.)*)"/.exec(rawInput);
  if (!match) return undefined;
  // The closing quote only means the value is complete when it is not escaped last.
  const body = match[1];
  if (body.endsWith("\\") && !body.endsWith("\\\\")) return undefined;
  try {
    return JSON.parse(`"${body}"`) as string;
  } catch {
    // A partial escape sequence at the tail; retry without it next render.
    return undefined;
  }
}

function ToolResultImages({ images, thumbnails = false, onImageError }: { images: ImageContent[]; thumbnails?: boolean; onImageError?: (src: string) => void }) {
  const items = images.map((image) => ({ src: imageSource(image) })).filter((image) => image.src);
  return <ImageGallery images={items} variant={thumbnails ? "thumb" : "figure"} onImageError={onImageError} />;
}

type ResultDiff = ({ text: string; files?: never } | { files: SplitDiffFile[]; text?: never }) & { hideLineNumbers?: boolean };

const DIFF_SPLIT_MIN_WIDTH = 720;
const CHAT_DIFF_HIGHLIGHT_MAX_LINES = 1_000;
const CHAT_DIFF_HIGHLIGHT_MAX_BYTES = 128 * 1024;
const useIsomorphicLayoutEffect = typeof window !== "undefined" ? useLayoutEffect : useEffect;

const CHAT_DIFF_LINE_NUMBER_STYLE: CSSProperties = {
  boxSizing: "border-box",
  width: 40,
  minWidth: 40,
  paddingInline: 6,
  textAlign: "right",
  color: "var(--text-dim)",
  // Same surface as the code (no tinted strip or rule), matching FileViewer's modern diff gutter.
  background: "var(--bg)",
  fontFamily: "var(--font-mono)",
  fontSize: "calc(11px + var(--chat-font-size-offset, 0px))",
  fontStyle: "normal",
  fontVariantNumeric: "tabular-nums",
  // Match the code line box despite the smaller metadata font (including zoom).
  lineHeight: "calc((12px + var(--chat-font-size-offset, 0px)) * 1.55)",
  userSelect: "none",
  flexShrink: 0,
  verticalAlign: "top",
};

// shortcut: per-line tokens lose multiline comment/template state; matches FileViewer's DiffLineCode.
const ChatDiffLineCode = memo(function ChatDiffLineCode({ text, language, isDark }: {
  text: string; language: string; isDark: boolean;
}) {
  return (
    <SyntaxHighlighter
      language={language}
      style={isDark ? vscDarkPlus : lightCodeTheme}
      PreTag="span"
      CodeTag="span"
      wrapLongLines
      customStyle={{
        margin: 0, padding: 0, border: 0, backgroundColor: "transparent",
        display: "inline", overflow: "visible", fontFamily: "inherit",
        fontSize: "inherit", lineHeight: "inherit", whiteSpace: "inherit", overflowWrap: "inherit",
      }}
      codeTagProps={{ style: { fontFamily: "inherit", fontSize: "inherit", lineHeight: "inherit" } }}
    >
      {text || "\u00a0"}
    </SyntaxHighlighter>
  );
});

function diffFileLanguage(file: SplitDiffFile, fallbackPath?: string): string {
  const path = (file.newPath && file.newPath !== "/dev/null" ? file.newPath : undefined)
    ?? (file.oldPath && file.oldPath !== "/dev/null" ? file.oldPath : undefined)
    ?? fallbackPath;
  return path ? getFileLanguage(path) : "text";
}

function PairedDiffResult({ diff, fallbackPath }: {
  diff: ResultDiff;
  fallbackPath?: string;
}) {
  return (
    <div className="step-body">
      {diff.files
        ? <SplitDiffFiles files={diff.files} hideLineNumbers={diff.hideLineNumbers} fallbackPath={fallbackPath} />
        : <SplitPatchView text={diff.text} hideLineNumbers={diff.hideLineNumbers} fallbackPath={fallbackPath} />}
    </div>
  );
}

function SplitPatchView({ text, hideLineNumbers, fallbackPath }: { text: string; hideLineNumbers?: boolean; fallbackPath?: string }) {
  const files = useMemo(() => parseUnifiedPatch(text), [text]);
  if (!files) return <PatchTextView text={text} fallbackPath={fallbackPath} />;
  return <SplitDiffFiles files={files} hideLineNumbers={hideLineNumbers} fallbackPath={fallbackPath} />;
}

/**
 * Codex-style `apply_patch` input is a V4A document with no line numbers, so it
 * is parsed into the shared model and rendered by the same view as `edit`.
 */
function ApplyPatchView({ patch }: { patch: string }) {
  const files = useMemo(() => parseApplyPatch(patch)?.map((file) => ({
    // Each side names a file that actually exists in that state: an add has no
    // before, a delete has no after, and a move renames the same content.
    oldPath: file.operation === "add" ? undefined : file.path,
    newPath: file.operation === "delete" ? undefined : (file.moveTo ?? file.path),
    rows: file.rows,
  })), [patch]);
  if (!files) return <PatchTextView text={patch} />;
  return <SplitDiffFiles files={files} />;
}

function useDiffPage(content: unknown, total: number) {
  const { t } = useI18n();
  const [page, setPage] = useState({ content, limit: 400 });
  if (page.content !== content) setPage({ content, limit: 400 });
  const shown = total > 800 ? Math.min(page.content === content ? page.limit : 400, total) : total;
  const setLimit = (limit: number) => setPage({ content, limit });
  const controls = shown < total && (
    <div style={{ fontFamily: "var(--font-ui)", padding: "4px 8px" }}>
      <span>{t("diff.linesShown", { shown, total })}</span>{" "}
      <button type="button" className="file-viewer-mode-button" onClick={() => setLimit(shown + 400)}>{t("diff.showMore")}</button>
      <button type="button" className="file-viewer-mode-button" onClick={() => setLimit(total)}>{t("diff.showAll")}</button>
    </div>
  );
  return { shown, controls };
}

export function SplitDiffFiles({ files, hideLineNumbers, fallbackPath, defaultSplit = true }: { files: SplitDiffFile[]; hideLineNumbers?: boolean; fallbackPath?: string; defaultSplit?: boolean }) {
  const { t } = useI18n();
  const { isDark } = useTheme();
  const mobile = useIsMobile();
  const rootRef = useRef<HTMLDivElement>(null);
  const [wide, setWide] = useState(defaultSplit);
  // Match FileViewer's container-width split threshold (720 px): a desktop chat column
  // beside the file panel is narrower than 720 px and reads much better unified.
  useIsomorphicLayoutEffect(() => {
    const box = rootRef.current;
    if (!box) return;
    const update = () => {
      if (box.offsetWidth > 0) setWide(box.offsetWidth >= DIFF_SPLIT_MIN_WIDTH);
    };
    update();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(update);
    observer.observe(box);
    return () => observer.disconnect();
  }, []);
  const split = !mobile && wide;
  const dualLineNumbers = !split;
  const showFileHeaders = files.length > 1;
  const fileLanguages = useMemo(
    () => files.map((file) => diffFileLanguage(file, fallbackPath)),
    [files, fallbackPath],
  );
  const canHighlight = useMemo(() => {
    if (!fileLanguages.some((language) => language !== "text")) return false;
    let lines = 0;
    let bytes = 0;
    const encoder = new TextEncoder();
    for (const file of files) {
      for (const row of file.rows) {
        if (row.type !== "line") continue;
        const cells = row.left.type === "context" ? [row.right] : [row.left, row.right];
        for (const cell of cells) {
          if (cell.type === "empty") continue;
          lines += 1;
          if (lines > CHAT_DIFF_HIGHLIGHT_MAX_LINES) return false;
          bytes += encoder.encode(cell.text).byteLength;
          if (bytes > CHAT_DIFF_HIGHLIGHT_MAX_BYTES) return false;
        }
      }
    }
    return true;
  }, [files, fileLanguages]);
  const prismReady = usePrismLanguages(fileLanguages, canHighlight);
  const layouts = useMemo(() => files.map((file) => (split ? file.rows : unifiedDiffRows(file.rows))
    .filter((row) => row.type !== "hunk" || row.skippedLines !== undefined || row.noteSide !== undefined)), [files, split]);
  const total = layouts.reduce((n, rows) => n + rows.length, 0);
  const { shown, controls } = useDiffPage(files, total);
  const visibleFiles = [];
  let remaining = shown;
  for (const [i, rows] of layouts.entries()) {
    if (shown < total && remaining === 0) break;
    const visible = remaining < rows.length ? rows.slice(0, remaining) : rows;
    visibleFiles.push({ file: files[i], language: fileLanguages[i], rows: visible });
    remaining -= visible.length;
  }

  return (
    <div ref={rootRef} style={{ maxHeight: 560, overflowY: "auto", overflowX: "hidden", background: "var(--bg)" }}>
      {visibleFiles.map(({ file, language, rows }, fileIndex) => {
        const highlight = canHighlight && prismReady && language !== "text";
        const showLineNumbers = !hideLineNumbers && file.rows.some((row) =>
          row.type === "line" && (row.left.lineNo !== null || row.right.lineNo !== null),
        );
        return (
        <div
          key={fileIndex}
          style={{
            minWidth: 0,
            borderTop: fileIndex === 0 ? "none" : "1px solid var(--border)",
            fontFamily: "var(--font-mono)",
            fontSize: "calc(12px + var(--chat-font-size-offset, 0px))",
            lineHeight: 1.55,
          }}
        >
          {showFileHeaders && (
            <div
              style={{
                display: "grid",
                gridTemplateColumns: split ? "minmax(0, 1fr) minmax(0, 1fr)" : "minmax(0, 1fr)",
                fontFamily: "var(--font-ui)",
                position: "sticky",
                top: 0,
                zIndex: 1,
                background: "var(--bg-panel)",
                borderBottom: "1px solid var(--border)",
              }}
            >
               {!split ? <SplitDiffHeader title={(file.newPath !== "/dev/null" && file.newPath) || file.oldPath || t("i18n.after")} side="right" /> : <>
                 <SplitDiffHeader title={file.oldPath || t("i18n.before")} side="left" />
                 <SplitDiffHeader title={file.newPath || t("i18n.after")} side="right" />
               </>}
            </div>
          )}

          <div data-chat-diff-layout={split ? "split" : "unified"} style={{ display: "grid", gridTemplateColumns: split ? "minmax(0, 1fr) minmax(0, 1fr)" : "minmax(0, 1fr)" }}>
            {rows.map((row, rowIndex) => {
              if (row.type === "hunk") {
                if (row.noteSide) {
                  const noteStyle: CSSProperties = {
                    padding: "1px 10px",
                    fontSize: "calc(11px + var(--chat-font-size-offset, 0px))",
                    color: "var(--text-dim)",
                    background: "var(--bg)",
                  };
                  if (split && row.noteSide !== "both") {
                    const isOld = row.noteSide === "old";
                    return (
                      <div key={rowIndex} data-diff-note-side={row.noteSide} style={{ display: "contents" }}>
                        <div style={{ ...(isOld ? noteStyle : { background: "var(--bg-subtle)" }), borderRight: "1px solid var(--border)" }}>
                          {isOld ? row.text : "\u00a0"}
                        </div>
                        <div style={isOld ? { background: "var(--bg-subtle)" } : noteStyle}>
                          {isOld ? "\u00a0" : row.text}
                        </div>
                      </div>
                    );
                  }
                  return (
                    <div key={rowIndex} data-diff-note-side={row.noteSide} style={{ gridColumn: "1 / -1", ...noteStyle }}>
                      {row.text}
                    </div>
                  );
                }
                return row.skippedLines === undefined ? null : (
                  <div key={rowIndex} style={{ gridColumn: "1 / -1", padding: "2px 12px", fontFamily: "var(--font-ui)", fontSize: "calc(11px + var(--chat-font-size-offset, 0px))", color: "var(--text-dim)", background: "var(--bg-panel)", borderBlock: "1px solid var(--border)" }}>
                    ⋯ {row.skippedLines === null ? t("diff.unchangedUnknown") : t("diff.unchangedLines", { count: row.skippedLines })}
                  </div>
                );
              }
              if ("cell" in row) {
                return (
                  <SplitDiffCellView
                    key={rowIndex}
                    cell={row.cell}
                    side="right"
                    showLineNumbers={showLineNumbers}
                    dualLineNumbers={dualLineNumbers}
                    oldLineNo={row.oldLineNo}
                    newLineNo={row.newLineNo}
                    language={language}
                    highlight={highlight}
                    isDark={isDark}
                  />
                );
              }

              return (
                <div key={rowIndex} style={{ display: "contents" }}>
                  <SplitDiffCellView cell={row.left} side="left" showLineNumbers={showLineNumbers} language={language} highlight={highlight} isDark={isDark} />
                  <SplitDiffCellView cell={row.right} side="right" showLineNumbers={showLineNumbers} language={language} highlight={highlight} isDark={isDark} />
                </div>
              );
            })}
          </div>
        </div>
        );
      })}
      {controls}
    </div>
  );
}

function SplitDiffHeader({ title, side }: { title: string; side: "left" | "right" }) {
  return (
    <div
      title={title}
      style={{
        padding: "5px 10px",
        color: "var(--text-dim)",
        borderRight: side === "left" ? "1px solid var(--border)" : "none",
        overflow: "hidden",
        textOverflow: "ellipsis",
        whiteSpace: "nowrap",
      }}
    >
      {title}
    </div>
  );
}

function SplitDiffCellView({
  cell,
  side,
  showLineNumbers,
  dualLineNumbers,
  oldLineNo,
  newLineNo,
  language,
  highlight,
  isDark,
}: {
  cell: SplitDiffCell;
  side: "left" | "right";
  showLineNumbers: boolean;
  dualLineNumbers?: boolean;
  oldLineNo?: number | null;
  newLineNo?: number | null;
  language: string;
  highlight: boolean;
  isDark: boolean;
}) {
  const added = cell.type === "added";
  const removed = cell.type === "removed";
  const bg = added
    ? "color-mix(in srgb, var(--success) 12%, transparent)"
    : removed
    ? "color-mix(in srgb, var(--danger) 14%, transparent)"
    : cell.type === "empty"
    ? "var(--bg-subtle)"
    : "transparent";
  const marker = added ? "+" : removed ? "-" : " ";
  const markerColor = added ? "var(--success)" : removed ? "var(--danger)" : "var(--text-dim)";
  const accentBar = added || removed ? `inset 3px 0 0 ${markerColor}` : undefined;

  return (
    <div
      style={{
        display: "flex",
        minWidth: 0,
        background: bg,
        borderRight: side === "left" ? "1px solid var(--border)" : "none",
        ...(!showLineNumbers && accentBar ? { boxShadow: accentBar } : {}),
      }}
    >
      {showLineNumbers && (
        <span style={accentBar ? { ...CHAT_DIFF_LINE_NUMBER_STYLE, boxShadow: accentBar } : CHAT_DIFF_LINE_NUMBER_STYLE}>
          {dualLineNumbers ? (oldLineNo ?? "") : (cell.lineNo ?? "")}
        </span>
      )}
      {showLineNumbers && dualLineNumbers && (
        <span style={CHAT_DIFF_LINE_NUMBER_STYLE}>
          {newLineNo ?? ""}
        </span>
      )}
      <span
        style={{
          minWidth: 16,
          padding: "0 6px",
          color: markerColor,
          userSelect: "none",
          flexShrink: 0,
        }}
      >
        {marker}
      </span>
      <span
        style={{
          flex: 1,
          minWidth: 0,
          padding: "0 8px 0 0",
          color: cell.type === "empty" ? "var(--text-dim)" : "var(--text)",
          whiteSpace: "pre-wrap",
          overflowWrap: "anywhere",
        }}
      >
        {highlight && cell.type !== "empty"
          ? <ChatDiffLineCode text={cell.text} language={language} isDark={isDark} />
          : (cell.text || "\u00a0")}
      </span>
    </div>
  );
}

function PatchTextView({ text, fallbackPath }: { text: string; fallbackPath?: string }) {
  const { isDark } = useTheme();
  const lines = useMemo(() => text.split(/\r?\n/), [text]);
  const language = fallbackPath ? getFileLanguage(fallbackPath) : "text";
  const canHighlight = useMemo(() => (
    language !== "text"
    && lines.length <= CHAT_DIFF_HIGHLIGHT_MAX_LINES
    && text.length <= CHAT_DIFF_HIGHLIGHT_MAX_BYTES
    && new TextEncoder().encode(text).byteLength <= CHAT_DIFF_HIGHLIGHT_MAX_BYTES
  ), [language, lines.length, text]);
  const prismReady = usePrismLanguage(language, canHighlight);
  const highlight = canHighlight && prismReady;
  const { shown, controls } = useDiffPage(text, lines.length);

  return (
    <div style={{ maxHeight: 520, overflowY: "auto", overflowX: "hidden", background: "var(--bg)", fontFamily: "var(--font-mono)", fontSize: "calc(12px + var(--chat-font-size-offset, 0px))", lineHeight: 1.55, minWidth: 0 }}>
      {lines.slice(0, shown).map((line, i) => {
        const kind =
          line.startsWith("@@") ? "hunk" :
          line.startsWith("+") && !line.startsWith("+++") ? "added" :
          line.startsWith("-") && !line.startsWith("---") ? "removed" :
          "context";
        const bg =
          kind === "added" ? "color-mix(in srgb, var(--success) 12%, transparent)" :
          kind === "removed" ? "color-mix(in srgb, var(--danger) 14%, transparent)" :
          kind === "hunk" ? "var(--bg-panel)" :
          "transparent";
        const accentColor =
          kind === "added" ? "var(--success)" :
          kind === "removed" ? "var(--danger)" :
          kind === "hunk" ? "var(--accent)" :
          undefined;
        const color = kind === "hunk" ? "var(--accent)" : "var(--text)";

        return (
          <div
            key={i}
            style={{
              display: "flex",
              background: bg,
              ...(kind === "hunk" ? { borderBlock: "1px solid var(--border)" } : {}),
            }}
          >
            <span
              style={accentColor
                ? { ...CHAT_DIFF_LINE_NUMBER_STYLE, boxShadow: `inset 3px 0 0 ${accentColor}` }
                : CHAT_DIFF_LINE_NUMBER_STYLE}
            >
              {i + 1}
            </span>
            {kind === "added" || kind === "removed" ? (
              <>
                <span style={{ minWidth: 16, padding: "0 6px", color: accentColor, userSelect: "none", flexShrink: 0 }}>
                  {line[0]}
                </span>
                <span style={{ flex: 1, minWidth: 0, padding: "0 8px 0 0", whiteSpace: "pre-wrap", overflowWrap: "anywhere", color }}>
                  {highlight
                    ? <ChatDiffLineCode text={line.slice(1)} language={language} isDark={isDark} />
                    : (line.slice(1) || "\u00a0")}
                </span>
              </>
            ) : (
              <span style={{ flex: 1, minWidth: 0, padding: "0 8px", whiteSpace: "pre-wrap", overflowWrap: "anywhere", color }}>
                {highlight && kind === "context"
                  ? <ChatDiffLineCode text={line} language={language} isDark={isDark} />
                  : (line || "\u00a0")}
              </span>
            )}
          </div>
        );
      })}
      {controls}
    </div>
  );
}

function getResultDiff(result: ToolResultMessage): ResultDiff | null {
  const details = (result as ToolResultMessage & { details?: unknown }).details;
  if (!isRecord(details)) return null;

  const hideLineNumbers = isRecord(details.agy) && details.agy.lineNumbersUnknown === true;
  const patch = typeof details.patch === "string" ? details.patch : null;
  const diff = typeof details.diff === "string" ? details.diff : null;
  const text = patch || diff;
  return text ? { text, ...(hideLineNumbers && { hideLineNumbers: true }) } : null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** █ paints as rainbow stripes under LCD AA; fill the cell instead. */
export function renderFullBlocks(text: string) {
  if (!text.includes("█")) return text;
  const parts: ReactNode[] = [];
  let last = 0;
  let key = 0;
  for (const match of text.matchAll(/█+/g)) {
    const index = match.index ?? 0;
    if (index > last) parts.push(text.slice(last, index));
    parts.push(
      <span key={key++} style={{ backgroundColor: "currentColor" }}>
        <span style={{ color: "transparent" }}>{match[0]}</span>
      </span>,
    );
    last = index + match[0].length;
  }
  if (last < text.length) parts.push(text.slice(last));
  return parts;
}

function PairedResult({ text, images, isEmpty, isError, onImageError }: {
  text: string;
  images: ImageContent[];
  isEmpty: boolean;
  isError: boolean;
  onImageError?: (src: string) => void;
}) {
  const { t } = useI18n();
  const showText = !isEmpty || images.length === 0;
  return (
    <div className="step-body">
      {images.length > 0 && (
        <div style={{ display: "flex", gap: 8, flexWrap: "wrap", padding: "10px", background: "var(--bg)" }}>
          <ToolResultImages images={images} onImageError={onImageError} />
        </div>
      )}
      {showText && (
        <pre
          style={{
            margin: 0,
            padding: "8px 10px",
            color: isError ? "var(--danger)" : (isEmpty ? "var(--text-dim)" : "var(--text-muted)"),
            fontSize: "calc(12px + var(--chat-font-size-offset, 0px))",
            lineHeight: 1.5,
            overflow: "auto",
            maxHeight: 400,
            background: "var(--bg)",
            whiteSpace: "pre-wrap",
            overflowWrap: "anywhere",
          }}
        >
          {isEmpty ? t("i18n.noOutput") : renderFullBlocks(text)}
        </pre>
      )}
    </div>
  );
}

/** A compaction is a turn boundary, shown as one step row; the summary opens below it. */
function CompactionMessageView({ message }: { message: CustomMessage }) {
  const { t, locale } = useI18n();
  // Collapsed by default, as in pi's TUI: a summary can run to pages.
  const [expanded, setExpanded] = useState(false);
  const summary = getMessageText(message.content);
  const parsedSummary = useMemo(() => parseCompactionSummary(summary), [summary]);
  const time = formatTime(message.timestamp, locale);
  const tokensBefore = (message.details as { tokensBefore?: unknown } | undefined)?.tokensBefore;
  const tokens = typeof tokensBefore === "number" && Number.isFinite(tokensBefore)
    ? t("i18n.compactedFromTokens", { tokens: new Intl.NumberFormat(locale, { notation: "compact", maximumFractionDigits: 1 }).format(tokensBefore) })
    : "";

  const toggle = () => setExpanded((value) => !value);

  return (
    <TranscriptMarker
      data-compaction=""
      icon={<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={iconStroke(12)} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="m7 20 5-4 5 4" /><path d="m7 4 5 4 5-4" /></svg>}
      text={t("i18n.conversationCompacted")}
      meta={[tokens, time].filter(Boolean).join(" · ")}
      onClick={toggle}
      expanded={expanded}
      onToggle={toggle}
      toggleLabel={t(expanded ? "chat.markerHide" : "chat.markerShow")}
    >
      {parsedSummary.body ? (
        <MarkdownBody className="markdown-compaction-message">{parsedSummary.body}</MarkdownBody>
      ) : (
        <span style={{ color: "var(--text-dim)", fontSize: 12 }}>{t("i18n.noSummary")}</span>
      )}
      <CompactionFileMetadata readFiles={parsedSummary.readFiles} modifiedFiles={parsedSummary.modifiedFiles} />
    </TranscriptMarker>
  );
}

function CompactionFileMetadata({ readFiles, modifiedFiles }: { readFiles: string[]; modifiedFiles: string[] }) {
  const { t } = useI18n();
  const total = readFiles.length + modifiedFiles.length;
  if (total === 0) return null;

  const parts = [];
  if (readFiles.length > 0) parts.push(`${readFiles.length} read`);
  if (modifiedFiles.length > 0) parts.push(`${modifiedFiles.length} modified`);

  return (
    <details className="compaction-file-details">
       <summary>{t("i18n.fileContext", { details: parts.join(", ") })}</summary>
       {modifiedFiles.length > 0 && <CompactionFileList title={t("i18n.modifiedFiles")} files={modifiedFiles} />}
       {readFiles.length > 0 && <CompactionFileList title={t("i18n.readFiles")} files={readFiles} />}
    </details>
  );
}

function CompactionFileList({ title, files }: { title: string; files: string[] }) {
  return (
    <div className="compaction-file-section">
      <div className="compaction-file-title">{title}</div>
      <ul className="compaction-file-list">
        {files.map((file) => (
          <li key={file}>{file}</li>
        ))}
      </ul>
    </div>
  );
}

function SubagentNotificationView({ message, cwd, onOpenFile }: {
  message: CustomMessage;
  cwd?: string;
  onOpenFile?: (filePath: string) => void;
}) {
  const { t } = useI18n();
  const [expanded, setExpanded] = useState(false);
  const sessionIds = (message.details as { sessionIds?: string[] } | undefined)?.sessionIds ?? [];
  const count = sessionIds.length || 1;
  const label = count === 1
    ? t("subagent.notificationSingle")
    : t("subagent.notificationMany", { count });
  const text = getMessageText(message.content);

  return (
    <div data-step-card="" className="is-plain">
      <button
        type="button"
        aria-expanded={expanded}
        data-step-trigger=""
        title={label}
        onClick={() => setExpanded((value) => !value)}
      >
        <span className="step-icon">
          <SubagentIcon size={12} />
        </span>
        <span className="step-preview" style={{ color: "var(--text-muted)" }}>{label}</span>
        <svg data-step-chevron="" width="10" height="10" viewBox="0 0 10 10" fill="none" stroke="var(--text-dim)" strokeWidth="1.3" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <polyline points="2 3.5 5 6.5 8 3.5" />
        </svg>
      </button>
      {expanded && text && (
        <div className="step-body" style={{ padding: "7px 10px 8px 28px", color: "var(--text-muted)", lineHeight: 1.48 }}>
          <SafeMarkdownBody className="markdown-subagent-notification" cwd={cwd} onOpenFile={onOpenFile}>{text}</SafeMarkdownBody>
        </div>
      )}
    </div>
  );
}

/**
 * An extension's displayed message, as a step row: its type and a one-line preview,
 * the content (and raw details on request) opening below. Inside a turn's steps it
 * sits among them; on its own it takes the flat step look.
 */
function CustomMessageView({ message, cwd, onOpenFile, isProcess }: { message: CustomMessage; cwd?: string; onOpenFile?: (filePath: string) => void; isProcess?: boolean }) {
  const { t } = useI18n();
  const [expanded, setExpanded] = useState(false);
  const [detailsExpanded, setDetailsExpanded] = useState(false);
  const [copied, setCopied] = useState(false);
  const text = getMessageText(message.content);
  const images = getMessageImages(message.content);
  const hasDetails = message.details !== undefined;
  const detailsText = hasDetails ? safeJson(message.details) : "";
  const title = formatCustomType(message.customType);
  const copyValue = text || detailsText;
  const thumbs = images.map((img) => ({ src: imageSource(img) })).filter((img) => img.src);

  const copyContent = () => {
    copyText(copyValue).then(() => {
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    }, () => {});
  };

  const card = (
    <div data-step-card="">
      <div className="step-head">
        <button
          type="button"
          data-step-trigger=""
          aria-expanded={expanded}
          onClick={() => setExpanded((value) => !value)}
        >
          <span className="step-icon">
            <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={iconStroke(12)} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
              <path d="M15.39 4.39a1 1 0 0 0 1.68-.474 2.5 2.5 0 1 1 3.014 3.015 1 1 0 0 0-.474 1.68l1.683 1.682a2.414 2.414 0 0 1 0 3.414L19.61 15.39a1 1 0 0 1-1.68-.474 2.5 2.5 0 1 0-3.014 3.015 1 1 0 0 1 .474 1.68l-1.683 1.682a2.414 2.414 0 0 1-3.414 0L8.61 19.61a1 1 0 0 0-1.68.474 2.5 2.5 0 1 1-3.014-3.015 1 1 0 0 0 .474-1.68l-1.683-1.682a2.414 2.414 0 0 1 0-3.414L4.39 8.61a1 1 0 0 1 1.68.474 2.5 2.5 0 1 0 3.014-3.015 1 1 0 0 1-.474-1.68l1.683-1.682a2.414 2.414 0 0 1 3.414 0z" />
            </svg>
          </span>
          <span className="step-label">{title}</span>
          <span className="step-preview">{expanded || !text ? "" : previewText(text)}</span>
          <svg data-step-chevron="" width="10" height="10" viewBox="0 0 10 10" fill="none" stroke="var(--text-dim)" strokeWidth="1.3" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
            <polyline points="2 3.5 5 6.5 8 3.5" />
          </svg>
        </button>
        {copyValue && (
          <button
            type="button"
            data-step-action=""
            data-copied={copied ? "true" : undefined}
            onClick={copyContent}
            title={copied ? t("i18n.copied") : t("i18n.copyMessage")}
            aria-label={copied ? t("i18n.copied") : t("i18n.copyMessage")}
            style={{ width: 30, display: "grid", placeItems: "center", border: "none", background: "none", cursor: "pointer", flexShrink: 0 }}
          >
            <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={iconStroke(12)} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
              {copied ? <polyline points="20 6 9 17 4 12" /> : <CopyGlyph />}
            </svg>
          </button>
        )}
      </div>
      {expanded && (
        <div className="step-body" style={{ padding: "6px 10px 8px" }}>
          <ImageThumbs images={thumbs} style={{ marginBottom: text ? 8 : 0 }} />
          {text
            ? <MarkdownBody className="markdown-custom-message" cwd={cwd} onOpenFile={onOpenFile}>{text}</MarkdownBody>
            : thumbs.length === 0 && <span style={{ color: "var(--text-dim)", fontSize: 12 }}>{t("i18n.noMessage")}</span>}
          {hasDetails && (
            <button
              type="button"
              className="meta-link"
              aria-expanded={detailsExpanded}
              style={{ display: "block", marginTop: 6, fontSize: 11, lineHeight: 1.35 }}
              onClick={() => setDetailsExpanded((value) => !value)}
            >
              {detailsExpanded ? t("i18n.hideDetails") : t("i18n.showDetails")}
            </button>
          )}
          {hasDetails && detailsExpanded && (
            <pre
              style={{
                margin: "6px 0 0",
                color: "var(--text-muted)",
                fontSize: "calc(12px + var(--chat-font-size-offset, 0px))",
                lineHeight: 1.5,
                whiteSpace: "pre-wrap",
                wordBreak: "break-word",
                maxHeight: 360,
                overflow: "auto",
              }}
            >
              {detailsText}
            </pre>
          )}
        </div>
      )}
      {expanded && <StepCollapseRail onCollapse={() => setExpanded(false)} />}
      {/* Images stay visible while folded, as on tool rows (#826). */}
      {!expanded && thumbs.length > 0 && (
        <div className="step-body" style={{ padding: "6px 10px 8px" }}>
          <ImageThumbs images={thumbs} />
        </div>
      )}
    </div>
  );

  return isProcess ? card : <div className="step-flat" style={{ margin: "4px 0 8px" }}>{card}</div>;
}

function getMessageText(content: CustomMessage["content"] | UserMessage["content"]): string {
  if (typeof content === "string") return content;
  return content
    .filter((b): b is TextContent => b.type === "text")
    .map((b) => b.text)
    .join("\n");
}

function getMessageImages(content: CustomMessage["content"] | UserMessage["content"]): ImageContent[] {
  if (typeof content === "string") return [];
  return content.filter((b): b is ImageContent => b.type === "image");
}

function imageSource(img: ImageContent): string {
  const flat = img as unknown as { data?: string; mimeType?: string };
  if (img.source) {
    return img.source.type === "base64"
      ? `data:${img.source.media_type};base64,${img.source.data}`
      : img.source.url ?? "";
  }
  return flat.data ? `data:${flat.mimeType};base64,${flat.data}` : "";
}

function safeJson(value: unknown): string {
  try {
    return JSON.stringify(value, null, 2);
  } catch {
    return String(value);
  }
}

/** Thinking alone is not an answer; partial text, images and tool calls are. */
export function hasAssistantAnswer(message: AssistantMessage): boolean {
  return (message.content ?? []).some((block) => block.type === "text"
    ? block.text.trim().length > 0
    : block.type === "image" || block.type === "toolCall");
}

const WRITE_VIEW_KEYS = new Set(["path", "file_path", "content"]);

// Rich or still-streaming inputs keep JSON so no argument disappears.
export function getWrittenFileText(block: ToolCallContent): string | null {
  if (block.rawInput !== undefined || !isWriteToolName(block.toolName)) return null;
  const { content } = block.input ?? {};
  if (typeof content !== "string" || content === "") return null;
  return Object.keys(block.input).every((key) => WRITE_VIEW_KEYS.has(key)) ? content : null;
}

export function getToolCallInputText(block: ToolCallContent): string {
  return block.rawInput ?? JSON.stringify(block.input, null, 2);
}

/** The command of a call whose only argument is `command`; anything richer (timeout, cwd) keeps the JSON view. */
export function getShellCommand(block: ToolCallContent): string | undefined {
  const keys = Object.keys(block.input ?? {});
  return keys.length === 1 && keys[0] === "command" && typeof block.input.command === "string" ? block.input.command : undefined;
}

function formatCustomType(type: string): string {
  return type || "extension";
}

function previewText(text: string): string {
  const normalized = text.replace(/\s+/g, " ").trim();
  return normalized.length > 140 ? `${normalized.slice(0, 140)}...` : normalized;
}


/** A path argument: cwd-relative, directory clipped from the left so the file name stays visible. */
function ToolPathPreview({ path, cwd }: { path: string; cwd?: string }) {
  const display = getRelativeFilePath(path, cwd);
  const dir = getFileDirectory(display);
  return (
    <span title={path} style={{ display: "flex", flex: 1, minWidth: 0, fontSize: 11, lineHeight: 1.35, whiteSpace: "nowrap" }}>
      {dir && (
        <span style={{ minWidth: 0, overflow: "hidden", textOverflow: "ellipsis", direction: "rtl", color: "var(--text-dim)" }}>
          <bdi>{dir.endsWith("/") ? dir : `${dir}/`}</bdi>
        </span>
      )}
      <span style={{ flexShrink: 0, maxWidth: "100%", overflow: "hidden", textOverflow: "ellipsis", color: "var(--text-muted)" }}>{getFileName(display)}</span>
    </span>
  );
}

function BashExecutionView({ message, sessionId, expanded, live = false }: { message: BashExecutionMessage; sessionId?: string; expanded?: boolean; live?: boolean }) {
  const { t } = useI18n();
  const [fullOutput, setFullOutput] = useState<string | null>(null);
  const [loadingFull, setLoadingFull] = useState(false);
  const [fullError, setFullError] = useState<"chat.bashFullTooLarge" | "chat.bashFullUnavailable" | null>(null);

  const isPending = live;
  const failed = !message.cancelled && message.exitCode !== undefined && message.exitCode !== 0;
  const fullOutputUrl = sessionId && message.fullOutputPath
    ? `/api/agent/${encodeURIComponent(sessionId)}/bash-output?path=${encodeURIComponent(message.fullOutputPath)}`
    : null;
  const showFullButton = message.truncated && fullOutputUrl && fullOutput === null;
  const displayOutput = live ? message.output.replace(/\n+$/, "").split("\n").slice(-20).join("\n") : fullOutput ?? message.output;

  async function loadFullOutput() {
    if (!fullOutputUrl) return;
    setLoadingFull(true);
    setFullError(null);
    try {
      const res = await fetch(fullOutputUrl);
      const d = await res.json().catch(() => null) as { success?: boolean; data?: { output?: string } } | null;
      if (res.ok && d?.success && typeof d.data?.output === "string") {
        setFullOutput(d.data.output);
      } else {
        setFullError(res.status === 413 ? "chat.bashFullTooLarge" : "chat.bashFullUnavailable");
      }
    } catch {
      setFullError("chat.bashFullUnavailable");
    } finally {
      setLoadingFull(false);
    }
  }

  // Reuse ToolCallBlock so a user-run command reads like an agent step: a flat row that
  // is already open, since the output is why the user typed it.
  const block: ToolCallContent = {
    type: "toolCall",
    toolCallId: `bash-${message.timestamp ?? ""}`,
    toolName: "bash",
    input: { command: message.command },
  };
  const result: ToolResultMessage | undefined = isPending && !displayOutput
    ? undefined
    : {
        role: "toolResult",
        toolCallId: block.toolCallId,
        toolName: block.toolName,
        content: displayOutput ? [{ type: "text", text: displayOutput }] : [],
        isError: failed,
        timestamp: message.timestamp,
      };
  const headerExtra = (
    <>
      {isPending && <LivePulseBeacon size={12} />}
      {failed && <BashTag danger>{t("chat.bashExitCode", { code: message.exitCode ?? "" })}</BashTag>}
      {message.cancelled && <BashTag>{t("chat.bashCancelled")}</BashTag>}
    </>
  );
  const footer = message.truncated ? (
    <div style={{ display: "flex", flexWrap: "wrap", alignItems: "center", gap: 6, padding: "0 10px 6px 20px", background: "var(--bg)", color: "var(--text-dim)", fontSize: 11, lineHeight: 1.35 }}>
      <span role="status">{!message.fullOutputPath && message.fullOutputError
        ? t("chat.bashFullNotSaved", { reason: message.fullOutputError })
        : t(fullError ?? (fullOutput !== null ? "chat.bashFullShown" : "chat.bashTruncated"))}</span>
      {showFullButton && (
        <>
          <span aria-hidden="true">·</span>
          <button type="button" className="meta-link" onClick={loadFullOutput} disabled={loadingFull}>
            {loadingFull ? t("chat.bashLoading") : t("chat.bashViewFull")}
          </button>
        </>
      )}
      {fullOutputUrl && <a className="meta-link" href={`${fullOutputUrl}&download=1`}>{t("chat.bashDownloadFull")}</a>}
    </div>
  ) : undefined;

  return (
    <div className="step-flat" style={{ margin: "4px 0 8px" }}>
      <ToolCallBlock block={block} result={result} startTime={message.timestamp} live={isPending} defaultExpanded={expanded} label={<BashTag>{message.excludeFromContext ? t("chat.local") : t("chat.shell")}</BashTag>} labelTitle={message.excludeFromContext ? t("chat.outputLocal") : t("chat.outputModel")} headerExtra={headerExtra} footer={footer} />
    </div>
  );
}

function BashTag({ children, danger }: { children: ReactNode; danger?: boolean }) {
  const color = danger ? "var(--danger)" : "var(--text-dim)";
  return (
    <span style={{ flexShrink: 0, padding: "0 5px", borderRadius: "var(--ui-radius-sm)", fontSize: 10, lineHeight: "16px", color, background: `color-mix(in srgb, ${color} 12%, transparent)` }}>
      {children}
    </span>
  );
}
