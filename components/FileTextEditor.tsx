"use client";

import { useEffect, useId, useMemo, useRef, type KeyboardEvent } from "react";
import { setFileDraftText, type FileDraft } from "@/lib/file-drafts";
import { detectIndentUnit, indentEdit, prepareTextareaEdit, type TextareaEdit } from "@/lib/text-editor";

interface Props {
  filePath: string;
  draft: FileDraft;
  label: string;
  keyboardHint: string;
  wrapLines: boolean;
  /** Focus the textarea once mounted: true when the user just chose Edit. */
  focusOnMount: boolean;
  onSave: () => void;
}

/**
 * Puts one replacement in through the browser's editing command, so the
 * textarea's own undo takes it back, and falls back to `setRangeText` where
 * the command is refused.
 */
function applyTextareaEdit(textarea: HTMLTextAreaElement, filePath: string, edit: TextareaEdit): void {
  const replacement = prepareTextareaEdit(textarea.value, edit);
  if (!replacement) return;
  const { start, end, text, html } = replacement;
  const direction = textarea.selectionDirection;
  textarea.setSelectionRange(start, end);
  let inserted = false;
  try {
    inserted = text === ""
      ? document.execCommand("delete")
      : (html !== null && document.execCommand("insertHTML", false, html))
        || document.execCommand("insertText", false, text);
  } catch { /* use the fallback below */ }
  if (!inserted) {
    textarea.setRangeText(text, start, end, "end");
  }
  setFileDraftText(filePath, textarea.value);
  textarea.setSelectionRange(edit.selectionStart, edit.selectionEnd, direction);
}

/**
 * The file viewer's editor (ADR 0009): a plain textarea over the draft. It is
 * uncontrolled, so typing re-renders nothing; the draft's `revision` keys it
 * when the draft is replaced. Tab indents by the file's own unit until Esc
 * lets go of it, so keyboard users can still move on.
 */
export function FileTextEditor({ filePath, draft, label, keyboardHint, wrapLines, focusOnMount, onSave }: Props) {
  const hintId = useId();
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const tabReleasedRef = useRef(false);
  const indentUnit = useMemo(() => detectIndentUnit(draft.original), [draft.original]);

  useEffect(() => {
    if (!focusOnMount) return;
    const textarea = textareaRef.current;
    if (!textarea || textarea.closest("[inert]")) return;
    textarea.focus({ preventScroll: true });
    textarea.setSelectionRange(0, 0);
  }, [draft.revision, focusOnMount]);

  const handleKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.nativeEvent.isComposing) return;
    const textarea = event.currentTarget;
    if ((event.metaKey || event.ctrlKey) && !event.altKey && !event.shiftKey && event.key.toLowerCase() === "s") {
      event.preventDefault();
      event.stopPropagation();
      onSave();
      return;
    }
    if (event.key === "Escape") {
      // Never discards the draft; inside a textarea it never stops the agent either.
      event.stopPropagation();
      tabReleasedRef.current = true;
      event.preventDefault();
      return;
    }
    if (event.key !== "Tab" || event.metaKey || event.ctrlKey || event.altKey || tabReleasedRef.current) return;
    event.preventDefault();
    const edit = indentEdit(textarea.value, textarea.selectionStart, textarea.selectionEnd, indentUnit, event.shiftKey);
    if (edit) applyTextareaEdit(textarea, filePath, edit);
  };

  return (
    <>
      <span id={hintId} hidden>{keyboardHint}</span>
      <textarea
        key={draft.revision}
        ref={textareaRef}
        className="file-text-editor"
        aria-label={label}
        aria-describedby={hintId}
        title={keyboardHint}
        defaultValue={draft.text}
        wrap={wrapLines ? "soft" : "off"}
        spellCheck={false}
        autoCapitalize="off"
        autoCorrect="off"
        autoComplete="off"
        onFocus={() => { tabReleasedRef.current = false; }}
        onInput={(event) => setFileDraftText(filePath, event.currentTarget.value)}
        onKeyDown={handleKeyDown}
      />
    </>
  );
}
