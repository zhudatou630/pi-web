import type { AppUpdateResponse } from "@/lib/api-types";
import { hasNoteDraft } from "@/hooks/useNotes";
import { hasUnstoredDraft } from "@/lib/draft-store";
import { isModalDialogOpen } from "./ModalDialog";

const pause = () => new Promise((resolve) => setTimeout(resolve, 2000));

/** The version the server runs; null while it restarts, installs an update or does not answer. */
export async function fetchRunningVersion(): Promise<string | null> {
  try {
    const response = await fetch("/api/app-update?status=1", { cache: "no-store", signal: AbortSignal.timeout(10_000) });
    if (!response.ok) return null;
    const { updating, currentVersion } = await response.json() as AppUpdateResponse;
    return updating ? null : currentVersion;
  } catch {
    return null;
  }
}

/** Edits only this page holds: a Settings form, a draft or note not stored, or whatever asks before a page unload. */
function hasUnsavedEdits(): boolean {
  return isModalDialogOpen() || hasUnstoredDraft() || hasNoteDraft()
    || !window.dispatchEvent(new Event("beforeunload", { cancelable: true }));
}

/**
 * Loads a lazy part of the page. An update deletes the chunks of the build an open page came from, so
 * once the server runs another version the page reloads, as soon as nothing is unsaved. The reloaded
 * page runs the server's version, so a chunk it misses too fails instead of reloading again. Until the
 * server answers it keeps trying: React caches a rejected import, which would take the page down.
 */
export async function loadPagePart<T>(load: () => Promise<T>): Promise<T> {
  const pageVersion = process.env.NEXT_PUBLIC_APP_VERSION;
  for (let running: string | null = null; !running || running === pageVersion;) {
    try {
      return await load();
    } catch (error) {
      if (!(error instanceof Error) || error.name !== "ChunkLoadError" || running) throw error;
    }
    running = await fetchRunningVersion();
    if (!running) await pause();
  }
  while (hasUnsavedEdits()) await pause();
  window.location.reload();
  return new Promise<never>(() => {});
}
