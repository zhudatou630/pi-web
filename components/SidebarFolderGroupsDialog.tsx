"use client";

import { useMemo, useState } from "react";
import { useI18n } from "@/hooks/useI18n";
import { getFileName, normalizeFilePathSlashes } from "@/lib/file-paths";
import { folderGroupDisplayLabels, type SidebarFolderGroup } from "@/lib/sidebar-folder-groups";
import { DirectoryPicker } from "./DirectoryPicker";
import { ModalDialog } from "./ModalDialog";
import { ConfigButton } from "./SettingsUi";

function formatGroupPath(root: string, homeDir?: string): string {
  if (!homeDir) return root;
  const trimmedHome = homeDir.replace(/[\\/]+$/, "");
  if (!trimmedHome) return root;
  const isWin = /^[a-zA-Z]:[\\/]/.test(trimmedHome) || trimmedHome.startsWith("\\\\");
  const normRoot = normalizeFilePathSlashes(root);
  const normHome = normalizeFilePathSlashes(trimmedHome);
  const cmpRoot = isWin ? normRoot.toLowerCase() : normRoot;
  const cmpHome = isWin ? normHome.toLowerCase() : normHome;
  if (cmpRoot === cmpHome) return "~";
  if (cmpRoot.startsWith(`${cmpHome}/`)) {
    return `~${normRoot.slice(normHome.length)}`;
  }
  return root;
}

function FolderRuleIcon() {
  return (
    <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" className="folder-group-row-icon">
      <path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2Z" />
    </svg>
  );
}

export function SidebarFolderGroupsDialog({ groups, homeDir, onClose, onChanged }: {
  groups: readonly SidebarFolderGroup[];
  homeDir?: string;
  onClose: () => void;
  onChanged: () => Promise<void>;
}) {
  const { t } = useI18n();
  const [picking, setPicking] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const labels = useMemo(() => folderGroupDisplayLabels(groups), [groups]);

  const save = async (root: string, grouped: boolean) => {
    setBusy(true);
    setError(null);
    try {
      const response = await fetch("/api/sessions", {
        method: "PATCH", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ folderGroupRoot: root, grouped }),
      });
      if (!response.ok) {
        setError(t(response.status === 400 ? "sidebar.folderGroupInvalid" : response.status === 409
          ? "sidebar.folderGroupsFull" : "sidebar.folderGroupSaveFailed"));
        return;
      }
      await onChanged();
      setPicking(false);
    } catch {
      setError(t("sidebar.folderGroupSaveFailed"));
    } finally {
      setBusy(false);
    }
  };

  if (picking) {
    return (
      <DirectoryPicker
        initialPath={homeDir || undefined}
        busy={busy}
        error={error}
        onSelect={(path) => void save(path, true)}
        onCancel={() => { setPicking(false); setError(null); }}
      />
    );
  }

  return (
    <ModalDialog
      className="models-dialog-backdrop"
      aria-labelledby="sidebar-folder-groups-title"
      focusFallback=".sidebar-filter > button"
      onClose={busy ? undefined : onClose}
    >
      <div className="models-dialog folder-groups-dialog">
        <div className="models-dialog-header">
          <strong id="sidebar-folder-groups-title">{t("sidebar.folderGroups")}</strong>
          <span>{t("sidebar.folderGroupsHelp")}</span>
        </div>
        <div className="folder-groups-body">
          {groups.length > 0 ? (
            <ul className="folder-groups-list">
              {groups.map(({ root, key }) => {
                const displayPath = formatGroupPath(root, homeDir);
                return (
                  <li key={key} className="folder-group-row">
                    <FolderRuleIcon />
                    <div className="folder-group-row-text" title={root}>
                      <span className="folder-group-row-name">{labels.get(key) ?? getFileName(root)}</span>
                      <span className="folder-group-row-path">{displayPath}</span>
                    </div>
                    <ConfigButton
                      variant="ghost"
                      size="small"
                      disabled={busy}
                      className="folder-group-row-remove"
                      aria-label={t("sidebar.removeFolderGroupLabel", { path: root })}
                      onClick={() => void save(root, false)}
                    >
                      {t("sidebar.removeFolderGroup")}
                    </ConfigButton>
                  </li>
                );
              })}
            </ul>
          ) : (
            <p className="folder-groups-empty">{t("sidebar.folderGroupsEmpty")}</p>
          )}
          {error && <p role="alert" className="folder-groups-error">{error}</p>}
        </div>
        <div className="models-dialog-footer folder-groups-footer">
          <ConfigButton variant="secondary" disabled={busy} onClick={onClose}>{t("i18n.close")}</ConfigButton>
          <ConfigButton variant="primary" autoFocus disabled={busy} onClick={() => { setError(null); setPicking(true); }}>
            {t("sidebar.addFolderGroup")}
          </ConfigButton>
        </div>
      </div>
    </ModalDialog>
  );
}
