"use client";

import { useEffect, useRef, useState, type KeyboardEvent, type ReactNode } from "react";
import { useI18n } from "@/hooks/useI18n";
import { formatCompactRelativeTime } from "@/lib/i18n/format";
import { isImeComposing } from "@/lib/ime";
import { getSessionDisplayTitle } from "@/lib/session-display-title";
import type { SessionStatus } from "@/lib/session-status";
import type { SessionInfo } from "@/lib/types";
import { ModalDialog } from "./ModalDialog";
import { SessionStatusDot } from "./SessionStateBadge";

import type { SessionSearchResponse } from "@/lib/session-search";
import { workspaceKeyOf } from "@/lib/workspace-key";
import { getFileName } from "@/lib/file-paths";

export interface RecentSession {
  session: SessionInfo;
  status: SessionStatus | null;
  /** Project name, shown before the time. */
  project: string;
}

/**
 * Cursor's search palette (docs/ui.md, Sidebar search): a field over recent sessions; typing
 * switches the list to full-text results. ↑/↓ walk the rows, Enter opens the focused one
 * (from the field, the first), Escape or a click outside closes.
 */
export function SessionSearchDialog({ recent, projectNames, archivedSessionIds, selectedSessionId, refreshKey, onSelectSession, onClose }: {
  recent: readonly RecentSession[];
  projectNames: ReadonlyMap<string, string>;
  archivedSessionIds: ReadonlySet<string>;
  selectedSessionId: string | null;
  refreshKey: number | null;
  onSelectSession: (session: SessionInfo, entryId?: string, blockIndex?: number) => void;
  onClose: () => void;
}) {
  const { t, locale } = useI18n();
  const [query, setQuery] = useState("");
  const inputRef = useRef<HTMLInputElement>(null);
  const bodyRef = useRef<HTMLDivElement>(null);

  const onKeyDown = (event: KeyboardEvent) => {
    // Candidate selection belongs to the input method: never move focus or open a row.
    if (isImeComposing(event)) return;
    const rows = [...(bodyRef.current?.querySelectorAll<HTMLButtonElement>("button") ?? [])];
    if (event.key === "Enter" && event.target === inputRef.current) {
      event.preventDefault();
      rows[0]?.click();
      return;
    }
    if ((event.key !== "ArrowDown" && event.key !== "ArrowUp") || !rows.length) return;
    event.preventDefault();
    const index = rows.indexOf(document.activeElement as HTMLButtonElement);
    if (event.key === "ArrowDown") (rows[index + 1] ?? rows[index] ?? rows[0]).focus();
    else if (index <= 0) inputRef.current?.focus();
    else rows[index - 1].focus();
  };

  return (
    <ModalDialog aria-label={t("sidebar.toggleSessionSearch")} className="session-search-backdrop" onClose={onClose} onKeyDown={onKeyDown}>
      <div className="session-search-dialog">
        <label className="session-search-input-row">
          <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="square" strokeLinejoin="miter" aria-hidden="true">
            <circle cx="11" cy="11" r="7" /><path d="m20 20-4-4" />
          </svg>
          <input
            ref={inputRef}
            type="text"
            autoFocus
            value={query}
            maxLength={200}
            aria-label={t("sidebar.searchSessions")}
            placeholder={t("sidebar.searchSessions")}
            onChange={(event) => setQuery(event.target.value)}
          />
        </label>
        <div ref={bodyRef} className="session-search-body">
          <SessionSearch query={query} refreshKey={refreshKey} projectNames={projectNames} archivedSessionIds={archivedSessionIds}
            selectedSessionId={selectedSessionId} onSelectSession={onSelectSession}>
            {recent.length > 0 && (
              <>
                <div className="session-search-caption">{t("sidebar.groupRecent")}</div>
                {recent.map(({ session, status, project }) => (
                  <button key={session.id} type="button" className="session-search-row"
                    aria-current={session.id === selectedSessionId ? "true" : undefined}
                    onClick={() => onSelectSession(session)}>
                    {status ? <SessionStatusDot status={status} /> : <span className="session-status-dot" data-status="idle" aria-hidden="true" />}
                    <span className="session-search-row-title">{getSessionDisplayTitle(session)}</span>
                    <span className="session-search-row-meta">{project}</span>
                    <span className="session-search-row-meta">{formatCompactRelativeTime(session.modified, locale)}</span>
                  </button>
                ))}
              </>
            )}
          </SessionSearch>
        </div>
      </div>
    </ModalDialog>
  );
}

function SessionSearch({ query, refreshKey, children, projectNames, archivedSessionIds, selectedSessionId, onSelectSession }: {
  query: string;
  refreshKey: number | null;
  children: ReactNode;
  projectNames: ReadonlyMap<string, string>;
  archivedSessionIds?: ReadonlySet<string>;
  selectedSessionId: string | null;
  onSelectSession: (session: SessionInfo, entryId?: string, blockIndex?: number) => void;
}) {
  const { t, locale } = useI18n();
  const [state, setState] = useState<{ query: string; response?: SessionSearchResponse; failed?: boolean }>({ query: "" });
  const search = query.trim();
  const response = state.query === search ? state.response : undefined;
  const failed = state.query === search && state.failed;

  useEffect(() => {
    if (!search) return;
    const controller = new AbortController();
    setState({ query: search });
    const timer = setTimeout(async () => {
      try {
        const res = await fetch(`/api/sessions/search?${new URLSearchParams({ q: search })}`, { signal: controller.signal });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const data = await res.json() as SessionSearchResponse;
        if (!controller.signal.aborted) setState({ query: search, response: data });
      } catch {
        if (!controller.signal.aborted) setState({ query: search, failed: true });
      }
    }, 300);
    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [search, refreshKey]);

  return !search ? children : (
    <div className="min-h-20" aria-busy={!response && !failed}>
      <div role="status" className="px-2.5 py-2 text-[11px] text-text-dim">
        {failed ? t("sidebar.sessionSearchFailed") : !response ? t("sidebar.sessionSearching")
          : response.results.length === 0 ? t(response.truncated ? "sidebar.sessionSearchEmptyPartial" : "sidebar.sessionSearchEmpty")
          : t("sidebar.sessionSearchCount", { count: response.results.length })}
      </div>
      {response?.truncated && response.results.length > 0 && (
        <div role="status" className="px-2.5 pb-2 text-[11px] text-text-dim">{t("sidebar.sessionSearchPartial")}</div>
      )}
      {response?.results.map(({ session, entryId, blockIndex, titleOnly, before, match, after }) => (
        <button
          key={session.id}
          type="button"
          onClick={() => onSelectSession(session, entryId, blockIndex)}
          aria-current={session.id === selectedSessionId ? "true" : undefined}
          className={`block w-full shrink-0 cursor-pointer px-2.5 py-2 text-left hover:bg-bg-hover active:bg-[var(--bg-selected)] focus-visible:bg-bg-hover focus-visible:-outline-offset-2 ${session.id === selectedSessionId ? "bg-[var(--bg-selected)]" : ""}`}
        >
          <span className="flex min-w-0 items-center gap-2">
            <span className="min-w-0 flex-1 truncate text-[13px] text-text">
              {titleOnly ? <>{before}<mark className="bg-transparent text-text underline">{match}</mark>{after}</> : getSessionDisplayTitle(session)}
            </span>
            {archivedSessionIds?.has(session.id) && <span className="shrink-0 text-[10px] text-text-dim">{t("sidebar.archived")}</span>}
          </span>
          <span className="mt-1 flex min-w-0 gap-2 text-[11px] text-text-dim">
            <span className="min-w-0 flex-1 truncate" title={session.cwd}>
              {projectNames.get(workspaceKeyOf(session)) ?? getFileName(session.projectRoot ?? session.cwd)}
              {session.cwd !== (session.projectRoot ?? session.cwd) && ` · ${session.cwd}`}
            </span>
            <span className="shrink-0">{formatCompactRelativeTime(session.modified, locale)}</span>
          </span>
          {!titleOnly && <span className="mt-1 block text-xs leading-relaxed wrap-anywhere text-text-muted">
            {before}<mark className="bg-transparent text-text">{match}</mark>{after}
          </span>}
        </button>
      ))}
    </div>
  );
}
