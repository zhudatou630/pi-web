"use client";

import { useState } from "react";
import { useI18n } from "@/hooks/useI18n";
import type { SidebarFolderGroup } from "@/lib/sidebar-folder-groups";
import { DirectoryPicker } from "./DirectoryPicker";
import { ModalDialog } from "./ModalDialog";
import { ConfigButton } from "./SettingsUi";

export function SidebarFolderGroupsDialog({ groups, onClose, onChanged }: {
  groups: readonly SidebarFolderGroup[];
  onClose: () => void;
  onChanged: () => Promise<void>;
}) {
  const { t } = useI18n();
  const [picking, setPicking] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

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

  if (picking) return <DirectoryPicker busy={busy} error={error}
    onSelect={(path) => void save(path, true)} onCancel={() => { setPicking(false); setError(null); }} />;

  return (
    <ModalDialog className="models-dialog-backdrop" aria-labelledby="sidebar-folder-groups-title"
      focusFallback=".sidebar-filter > button" onClose={busy ? undefined : onClose}>
      <div className="models-dialog directory-picker-panel">
        <div className="models-dialog-header"><strong id="sidebar-folder-groups-title">{t("sidebar.folderGroups")}</strong></div>
        <div className="directory-picker-list sidebar-folder-group-settings">
          <p>{t("sidebar.folderGroupsHelp")}</p>
          {groups.length > 0 && <ul>
            {groups.map(({ root, key }) => <li key={key}>
              <span className="fade-clip" title={root}>{root}</span>
              <ConfigButton variant="ghost" size="small" disabled={busy}
                aria-label={t("sidebar.removeFolderGroupLabel", { path: root })}
                onClick={() => void save(root, false)}>{t("sidebar.removeFolderGroup")}</ConfigButton>
            </li>)}
          </ul>}
          {error && <p role="alert">{error}</p>}
        </div>
        <div className="models-dialog-footer directory-picker-footer">
          <ConfigButton variant="secondary" disabled={busy} onClick={onClose}>{t("i18n.close")}</ConfigButton>
          <ConfigButton variant="primary" disabled={busy} onClick={() => { setError(null); setPicking(true); }}>
            {t("sidebar.addFolderGroup")}
          </ConfigButton>
        </div>
      </div>
    </ModalDialog>
  );
}
