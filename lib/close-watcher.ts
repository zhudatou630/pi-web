type CloseWatcherHost = {
  CloseWatcher?: new () => { onclose: (() => void) | null; destroy: () => void };
};

/**
 * Android's system Back as a close request for a non-dialog overlay (the phone drawer, the
 * full-screen file panel), through Chromium's CloseWatcher, the mechanism <dialog> already gets
 * (docs/ui.md, Modal dialogs). It adds no history entries, so the URL (session, split) and
 * forward/back stay as they are; without CloseWatcher (Firefox) Back still navigates. Returns the
 * cleanup.
 */
export function watchCloseRequest(
  onClose: () => void,
  targetWindow: CloseWatcherHost = window as unknown as CloseWatcherHost,
): () => void {
  const Watcher = targetWindow.CloseWatcher;
  if (!Watcher) return () => {};
  const watcher = new Watcher();
  watcher.onclose = onClose;
  return () => watcher.destroy();
}
