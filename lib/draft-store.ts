import { getBrowserStorage } from "./browser-storage";
import { MAX_ATTACHED_IMAGES } from "./image-attachments";
import { joinQuotedDraft, splitQuotedPrompt } from "./quoted-selection";
import { joinSkillDraft, skillExpansionToCommand, splitSkillPrefix } from "./slash-display";

export interface ChatDraftImage {
  data: string;
  mimeType: string;
}

export interface ChatDraft {
  value: string;
  images: ChatDraftImage[];
}

const drafts = new Map<string, ChatDraft>();
const imageWrites = new Map<string, { images: ChatDraftImage[]; ok: boolean }>();
const editTargets = new Map<string, string>();
const issuedCommands = new Map<string, { key: string; text: string }>();
const STORAGE_PREFIX = "pi-chat-draft:";

function storageKey(key: string): string {
  return `${STORAGE_PREFIX}${encodeURIComponent(key)}`;
}

function readStoredDraft(key: string): ChatDraft | null {
  try {
    const storage = getBrowserStorage("sessionStorage");
    const name = storageKey(key);
    const raw = storage?.getItem(name);
    if (!raw) return null;
    const draft = JSON.parse(raw) as ChatDraft;
    const split = !Object.hasOwn(draft, "images");
    if (split) draft.images = JSON.parse(storage?.getItem(`${name}:images`) ?? "[]");
    if (typeof draft.value !== "string" || !Array.isArray(draft.images)) return null;
    if (!draft.images.every((image) => typeof image?.data === "string" && typeof image?.mimeType === "string")) return null;
    if (split) imageWrites.set(key, { images: draft.images, ok: true });
    return draft;
  } catch {
    return null;
  }
}

function cloneDraft(draft: ChatDraft): ChatDraft {
  return {
    value: draft.value,
    images: draft.images.map((image) => ({ ...image })),
  };
}

function isEmptyDraft(draft: ChatDraft): boolean {
  return !draft.value && draft.images.length === 0;
}

export function getDraft(key: string): ChatDraft | null {
  const draft = drafts.get(key) ?? readStoredDraft(key);
  if (draft && !drafts.has(key)) drafts.set(key, draft);
  return draft ? cloneDraft(draft) : null;
}

export function setDraft(key: string, draft: ChatDraft): boolean {
  if (isEmptyDraft(draft)) {
    clearDraft(key);
    return true;
  }
  const stored = cloneDraft(draft);
  drafts.set(key, stored);
  if (editTargets.has(key) || issuedCommands.get(key)?.text === stored.value.trim()) {
    removeStoredDraft(key);
    return true;
  }
  const storage = getBrowserStorage("sessionStorage");
  if (!storage) return false;
  const previous = imageWrites.get(key);
  let name: string;
  try {
    name = storageKey(key);
    storage.setItem(name, JSON.stringify({ value: stored.value }));
  } catch {
    removeStoredDraft(key);
    if (previous && !previous.ok) imageWrites.set(key, previous);
    return false;
  }
  const images = stored.images;
  if (previous && previous.images.length === images.length && images.every((img, i) =>
    img.data === previous.images[i].data && img.mimeType === previous.images[i].mimeType
  )) return previous.ok;

  let ok = true;
  try {
    if (images.length) storage.setItem(`${name}:images`, JSON.stringify(images));
    else storage.removeItem(`${name}:images`);
  } catch {
    storage.removeItem(`${name}:images`);
    ok = false;
  }
  imageWrites.set(key, { images, ok });
  return ok;
}

function removeStoredDraft(key: string): void {
  imageWrites.delete(key);
  try {
    const name = storageKey(key);
    const storage = getBrowserStorage("sessionStorage");
    storage?.removeItem(name);
    storage?.removeItem(`${name}:images`);
  } catch {
    // Browser storage is optional.
  }
}

export function clearDraft(key: string): void {
  drafts.delete(key);
  removeStoredDraft(key);
}

export function getDraftEditTarget(key: string): string | undefined {
  return editTargets.get(key);
}

/** A draft only this page holds: its write failed, or it edits a sent message (kept out of storage). */
export function hasUnstoredDraft(): boolean {
  const storage = getBrowserStorage("sessionStorage");
  return [...drafts.keys()].some((key) => !storage?.getItem(storageKey(key)) || imageWrites.get(key)?.ok === false);
}

export function setDraftEditTarget(key: string, entryId: string | null): void {
  if (entryId) {
    getDraft(key);
    editTargets.set(key, entryId);
    removeStoredDraft(key);
  } else if (editTargets.delete(key)) {
    const draft = drafts.get(key);
    if (draft) setDraft(key, draft);
  }
}

export function holdIssuedCommand(key: string, text: string): () => void {
  const draft = getDraft(key);
  const command = { key, text };
  issuedCommands.set(key, command);
  if (draft?.value.trim() === text) removeStoredDraft(key);
  return () => {
    if (issuedCommands.get(command.key) !== command) return;
    issuedCommands.delete(command.key);
    const current = drafts.get(command.key);
    if (current?.value.trim() === text) setDraft(command.key, current);
  };
}

export function discardSessionDraft(key: string): void {
  clearDraft(key);
  editTargets.delete(key);
  issuedCommands.delete(key);
}

export function clearAllDrafts(): void {
  drafts.clear();
  imageWrites.clear();
  editTargets.clear();
  issuedCommands.clear();
  try {
    const storage = getBrowserStorage("sessionStorage");
    if (!storage) return;
    for (let i = storage.length - 1; i >= 0; i--) {
      const key = storage.key(i);
      if (key?.startsWith(STORAGE_PREFIX)) storage.removeItem(key);
    }
  } catch {
    // Browser storage is optional.
  }
}

function splitDraftParts(text: string, allowBareFinal: boolean) {
  const { skills, rest } = splitSkillPrefix(text, { allowBareFinal });
  const { quotes, message } = splitQuotedPrompt(rest);
  return { skills, quotes, message };
}

export function mergeRestoredSubmissionText(submitted: string, current: string): string {
  if (!submitted.trim()) return current;
  // Normalize bare `/skill:a` submissions and keep skill + quote prefixes leading so they parse back into chips/cards.
  const a = splitDraftParts(submitted, true);
  if (!current.trim()) {
    return a.skills.length || a.quotes.length
      ? joinSkillDraft(a.skills, joinQuotedDraft(a.quotes, a.message))
      : submitted;
  }
  const b = splitDraftParts(current, false);
  const skills = [...a.skills];
  for (const name of b.skills) {
    if (!skills.includes(name)) skills.push(name);
  }
  const text = !a.message.trim() ? b.message : !b.message.trim() ? a.message : `${a.message}\n\n${b.message}`;
  return joinSkillDraft(skills, joinQuotedDraft([...a.quotes, ...b.quotes], text));
}

/**
 * Normalize and merge recalled queue prompts in order, converting any SDK-expanded
 * `<skill>` envelopes back to leading `/skill:` prefixes before combining them
 * with quotes and other recalled items.
 */
export function mergeRecalledPromptTexts(texts: readonly string[]): string {
  let merged = "";
  for (const raw of texts) {
    if (!raw) continue;
    const normalized = skillExpansionToCommand(raw) ?? raw;
    const draftForm = mergeRestoredSubmissionText(normalized, "");
    merged = merged ? mergeRestoredSubmissionText(merged, draftForm) : draftForm;
  }
  return merged;
}

export function exceedsAttachedImageSendLimit(count: number): boolean {
  return count > MAX_ATTACHED_IMAGES;
}

function toDraftImage(image: ChatDraftImage): ChatDraftImage {
  return { data: image.data, mimeType: image.mimeType };
}

export function mergeRestoredSubmissionDraft(
  submittedText: string,
  submittedImages: ChatDraftImage[] | undefined,
  currentText: string,
  currentImages: ChatDraftImage[],
): ChatDraft {
  return {
    value: mergeRestoredSubmissionText(submittedText, currentText),
    images: [...(submittedImages ?? []), ...currentImages].map(toDraftImage),
  };
}

export function restoreDraftSubmission(
  key: string,
  text: string,
  images?: ChatDraftImage[],
): ChatDraft {
  const current = getDraft(key) ?? { value: "", images: [] };
  const restored = mergeRestoredSubmissionDraft(
    text,
    images,
    current.value,
    current.images,
  );
  setDraft(key, restored);
  return restored;
}

export function rekeyDraft(
  previousKey: string,
  nextKey: string,
  currentDraft?: ChatDraft,
): ChatDraft | null {
  if (previousKey === nextKey) return currentDraft ? cloneDraft(currentDraft) : getDraft(nextKey);

  const storedPrevious = getDraft(previousKey);
  const previous = currentDraft && !isEmptyDraft(currentDraft)
    ? cloneDraft(currentDraft)
    : (storedPrevious ?? (currentDraft ? cloneDraft(currentDraft) : null));
  const next = getDraft(nextKey);
  clearDraft(previousKey);
  const command = issuedCommands.get(previousKey);
  if (command) {
    issuedCommands.delete(previousKey);
    command.key = nextKey;
    issuedCommands.set(nextKey, command);
  }
  if (!previous) return next;

  const merged = next
    ? mergeRestoredSubmissionDraft(next.value, next.images, previous.value, previous.images)
    : previous;
  setDraft(nextKey, merged);
  return cloneDraft(merged);
}
