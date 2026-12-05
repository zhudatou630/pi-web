"use client";

import { createContext, useContext, useState, type ReactNode } from "react";
import { useI18n } from "@/hooks/useI18n";
import { requestOpenRoutine } from "@/lib/routine-events";
import type { CreatedRoutine } from "@/lib/turn-routines";

import { getFileName, getRelativeFilePath } from "@/lib/file-paths";
import type { WrittenFile } from "@/lib/turn-written-files";
import { getFileIcon } from "./FileIcons";

const CHIP_BACKGROUND = "color-mix(in srgb, var(--bg-subtle) 65%, var(--bg))";

/** One thing a turn produced (a written file, a created routine), as a small button under the answer. */
export function TurnArtifactChip({ icon, label, title, ariaLabel, onClick }: {
  icon?: ReactNode;
  label: ReactNode;
  title?: string;
  ariaLabel: string;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      title={title}
      aria-label={ariaLabel}
      onClick={onClick}
      style={{
        display: "inline-flex",
        alignItems: "center",
        gap: 5,
        maxWidth: "100%",
        minWidth: 0,
        padding: "2.5px 7px",
        minHeight: 22,
        fontSize: 11,
        fontFamily: "var(--font-ui)",
        lineHeight: 1.35,
        color: "var(--text-muted)",
        background: CHIP_BACKGROUND,
        border: "1px solid color-mix(in srgb, var(--border) 70%, transparent)",
        borderRadius: "var(--ui-radius-md)",
        cursor: "pointer",
        transition: "background var(--motion-fast), color var(--motion-fast)",
      }}
      onMouseEnter={(e) => {
        e.currentTarget.style.background = "var(--bg-hover)";
        e.currentTarget.style.color = "var(--text)";
      }}
      onMouseLeave={(e) => {
        e.currentTarget.style.background = CHIP_BACKGROUND;
        e.currentTarget.style.color = "var(--text-muted)";
      }}
    >
      {icon && <span style={{ display: "inline-flex", alignItems: "center", justifyContent: "center", flexShrink: 0 }}>{icon}</span>}
      <span style={{ minWidth: 0, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{label}</span>
    </button>
  );
}

/**
 * Routines this turn created or updated, like the written-file chips:
 * the result stays where the turn is, and one click opens it on the Routines page.
 */
export function TurnCreatedRoutines({ routines }: { routines: CreatedRoutine[] }) {
  const { t } = useI18n();
  if (routines.length === 0) return null;
  return (
    <div data-export-exclude aria-label={t("chat.turnRoutines")} style={{ display: "flex", flexWrap: "wrap", alignItems: "center", gap: 6, marginTop: 6 }}>
      {routines.map((routine) => (
        <TurnArtifactChip
          key={routine.id}
          icon={(
            <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
              <circle cx="12" cy="12" r="9" /><path d="M12 7v5l3 2" />
            </svg>
          )}
          label={routine.action === "updated" ? t("chat.routineUpdated", { name: routine.name }) : routine.name}
          title={t("chat.openRoutine", { name: routine.name })}
          ariaLabel={t("chat.openRoutine", { name: routine.name })}
          onClick={() => requestOpenRoutine(routine.id)}
        />
      ))}
    </div>
  );
}

/** Where clicks on a turn's file chips go. */
export const TurnFilesContext = createContext<{
  onOpenDiff?: (filePath: string) => void;
  /** Opens the panel's Changes view on "only this turn's files". */
  onReview?: () => void;
}>({});

/** More chips than this fold behind a "+N" chip. */
const VISIBLE_FILES = 8;

/**
 * The files a turn actually wrote, as chips under the answer (docs/ui.md, File panel): icon and
 * name, each opening its diff; the folder shows only where two names collide. The last turn also
 * gets a "Review" link to the Changes view. Entries come from the turn's successful
 * `write`/`edit` tool calls; the reply text is never scanned for paths.
 */
export function TurnWrittenFiles({ files, cwd, latest = false, onOpenFile }: {
  files: WrittenFile[];
  cwd?: string;
  /** The session's last turn: gets the Review link. */
  latest?: boolean;
  onOpenFile?: (filePath: string) => void;
}) {
  const { t } = useI18n();
  const { onOpenDiff, onReview } = useContext(TurnFilesContext);
  const [expanded, setExpanded] = useState(false);
  if (files.length === 0) return null;
  const open = onOpenDiff ?? onOpenFile;
  const names = files.map(({ filePath }) => getFileName(filePath));
  const shown = expanded || files.length <= VISIBLE_FILES ? files : files.slice(0, VISIBLE_FILES - 1);

  return (
    <div data-export-exclude className="turn-files" aria-label={t("chat.filesWritten")}>
      {shown.map(({ filePath }, index) => {
        const name = names[index];
        const relative = getRelativeFilePath(filePath, cwd);
        const slash = relative.lastIndexOf("/");
        const dir = names.indexOf(name) !== names.lastIndexOf(name) && slash > 0 ? relative.slice(0, slash) : "";
        return (
          <TurnArtifactChip
            key={filePath}
            icon={getFileIcon(name, 12)}
            label={dir ? <>{name} <span className="turn-files-dir">{dir}</span></> : name}
            title={filePath}
            ariaLabel={t("chat.openWrittenFile", { name: dir ? relative : name })}
            onClick={() => open?.(filePath)}
          />
        );
      })}
      {shown.length < files.length && (
        <TurnArtifactChip
          label={`+${files.length - shown.length}`}
          ariaLabel={t("chat.showMoreFiles", { count: files.length - shown.length })}
          onClick={() => setExpanded(true)}
        />
      )}
      {latest && onReview && (
        <button type="button" className="turn-files-review" title={t("chat.reviewChangesTitle")} onClick={onReview}>
          {t("chat.reviewChanges")}
          <svg width="10" height="10" viewBox="0 0 10 10" fill="none" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
            <polyline points="3.5 2 6.5 5 3.5 8" />
          </svg>
        </button>
      )}
    </div>
  );
}
