import { useCallback, useSyncExternalStore } from "react";
import { normalizeFilePathSlashes } from "./file-paths";
import type { FileViewerDisplayMode } from "./file-viewer-state";

export interface FileDraft {
  text: string;
  original: string;
  base: string;
  returnMode: FileViewerDisplayMode;
  revision: number;
  conflict: boolean;
  saving: boolean;
  saveError: string | null;
}

const drafts = new Map<string, FileDraft>();
const listeners = new Set<() => void>();
let revision = 0;

function notify() {
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

export function isFileDraftDirty(draft: FileDraft | undefined): boolean {
  return !!draft && draft.text !== draft.original;
}

export function getFileDraft(filePath: string): FileDraft | undefined {
  return drafts.get(filePath);
}

export function startFileDraft(filePath: string, draft: Pick<FileDraft, "text" | "base" | "returnMode">): void {
  drafts.set(filePath, { ...draft, original: draft.text, revision: ++revision, conflict: false, saving: false, saveError: null });
  notify();
}

export function endFileDraft(filePath: string): void {
  if (drafts.delete(filePath)) notify();
}

// Keep the textarea uncontrolled and only publish when the dirty flag flips.
export function setFileDraftText(filePath: string, text: string): void {
  const draft = drafts.get(filePath);
  if (!draft || draft.text === text) return;
  const wasDirty = isFileDraftDirty(draft);
  draft.text = text;
  if (wasDirty !== isFileDraftDirty(draft)) {
    drafts.set(filePath, { ...draft });
    notify();
  }
}

export function findFileDraft(revision: number): { filePath: string; draft: FileDraft } | undefined {
  for (const [filePath, draft] of drafts) {
    if (draft.revision === revision) return { filePath, draft };
  }
}

export function fileDraftAfterSave(revision: number, text: string): { kind: "gone" } | { kind: "done" | "typed"; filePath: string } {
  const sent = findFileDraft(revision);
  if (!sent) return { kind: "gone" };
  return { kind: sent.draft.text === text ? "done" : "typed", filePath: sent.filePath };
}

// Save replies follow the revision, even if a rename moved it to another viewer.
function updateFileDraft(revision: number, update: Partial<FileDraft>): void {
  const current = findFileDraft(revision);
  if (!current) return;
  drafts.set(current.filePath, { ...current.draft, ...update });
  notify();
}

export function rebaseFileDraft(revision: number, original: string, base: string): void {
  updateFileDraft(revision, { original, base, conflict: false });
}

export function markFileDraftConflict(revision: number): void {
  updateFileDraft(revision, { conflict: true });
}

export function setFileDraftSaving(revision: number, saving: boolean, saveError: string | null = null): void {
  updateFileDraft(revision, { saving, saveError });
}

// Match fileTabChanges: exact entries and descendants, case-folded only on Windows paths.
function draftSuffix(filePath: string, source: string): string | undefined {
  const candidate = normalizeFilePathSlashes(filePath);
  const compare = /^[a-z]:\//i.test(source) || source.startsWith("//")
    ? (value: string) => value.toLowerCase() : (value: string) => value;
  const key = compare(source);
  const path = compare(candidate);
  if (path === key || path.startsWith(key + "/")) return candidate.slice(source.length);
}

export function moveFileDrafts(from: string, to: string): void {
  const source = normalizeFilePathSlashes(from);
  const destination = normalizeFilePathSlashes(to);
  let changed = false;
  for (const [filePath, draft] of [...drafts]) {
    const suffix = draftSuffix(filePath, source);
    if (suffix === undefined || destination + suffix === filePath) continue;
    drafts.delete(filePath);
    drafts.set(destination + suffix, draft);
    changed = true;
  }
  if (changed) notify();
}

export function dropFileDrafts(from: string): void {
  const source = normalizeFilePathSlashes(from);
  let changed = false;
  for (const filePath of drafts.keys()) {
    if (draftSuffix(filePath, source) !== undefined) changed = drafts.delete(filePath) || changed;
  }
  if (changed) notify();
}

export function useFileDraft(filePath: string): FileDraft | undefined {
  const read = useCallback(() => drafts.get(filePath), [filePath]);
  return useSyncExternalStore(subscribe, read, () => undefined);
}

if (typeof window !== "undefined") {
  window.addEventListener("beforeunload", (event) => {
    for (const draft of drafts.values()) {
      if (!isFileDraftDirty(draft)) continue;
      event.preventDefault();
      event.returnValue = "";
      return;
    }
  });
}
