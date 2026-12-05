"use client";

import { requestJson } from "@/lib/fetch-json";
import { useCachedResource } from "@/hooks/useCachedResource";
import { useAsyncAction } from "@/hooks/useAsyncAction";
import { errorMessage } from "@/lib/errors";
import { useCallback, useEffect, useMemo, useState } from "react";
import { useI18n } from "@/hooks/useI18n";
import { settingsUrls } from "@/lib/settings-cache";
import type { SubagentProfilesResponse, SubagentSettingsResponse } from "@/lib/api-types";
import { compareSubagentProfiles, subagentProfileSources } from "@/lib/subagent-profile-precedence";
import type { SubagentProfile } from "@/lib/subagents";
import {
  SettingsMessage,
  ConfigButton,
  ConfigPanelShell,
  ConfigSwitch,
  CountedTitle,
  SettingsBackLink,
  SettingsGroup,
  SettingsLinkRow,
  SettingsLoading,
  SettingsRow,
} from "./SettingsUi";
import { SettingsScopeRow } from "./SettingsScope";
import { ReloadNotice } from "./ReloadNotice";
import { AgentsImportDialog } from "./AgentsImportDialog";
import { AgentDetail, AgentSaveFooter, profileTag, useAgentEditor } from "./AgentEditor";

const EMPTY_PROFILES: SubagentProfile[] = [];
const validSubagentSettings = (data: Partial<SubagentSettingsResponse>) => typeof data?.enabled === "boolean";

export function AgentsConfig({
  cwd,
  sessionId = null,
  onReloaded,
  onChanged,
}: {
  cwd: string;
  sessionId?: string | null;
  onReloaded?: () => void;
  /** Agent data or switches changed what the Project page shows. */
  onChanged?: () => void;
}) {
  const { t } = useI18n();
  const { data: profilesData, loading, error: profilesError, reload: reloadProfiles } = useCachedResource<Partial<SubagentProfilesResponse>>(settingsUrls.subagentProfiles(cwd));
  const profiles = profilesData?.profiles ?? EMPTY_PROFILES;
  const { data: settings, setData: setSettings, loading: settingsLoading, error: settingsError, setError: setSettingsError } = useCachedResource<Partial<SubagentSettingsResponse>>(
    settingsUrls.subagentSettings(cwd), { validate: validSubagentSettings },
  );
  const builtInEnabled = settings?.enabled ?? true;
  const project = settings?.project ?? null;
  const maxConcurrent = settings?.maxConcurrent ?? 10;
  const { busy, run } = useAsyncAction(setSettingsError);
  const settingsSaving = busy !== null;
  const [page, setPage] = useState<"list" | "detail">("list");
  const [reloadNeeded, setReloadNeeded] = useState(false);
  const [importOpen, setImportOpen] = useState(false);
  const fetchProfiles = useCallback(async () => (await reloadProfiles())?.profiles ?? [], [reloadProfiles]);

  const editor = useAgentEditor({
    cwd,
    profiles,
    refresh: fetchProfiles,
    onChanged: () => { setReloadNeeded(true); onChanged?.(); },
    onGone: () => setPage("list"),
  });
  const setEditorError = editor.setError;

  const rows = useMemo(() => [...new Set(profiles.map((profile) => profile.name.toLowerCase()))]
    .map((name) => {
      const sources = subagentProfileSources(profiles, name);
      const [top, below] = sources;
      const shownProfile = top.disableStub ? below ?? top : top;
      return { name, top, tag: profileTag(sources), label: shownProfile.displayName, description: shownProfile.description };
    })
    .sort(compareSubagentProfiles), [profiles]);

  useEffect(() => { setEditorError(profilesError); }, [profilesError, setEditorError]);

  const putSubagentSwitch = (change: { enabled: boolean } | { projectEnabled: boolean }) => run(true, async () => {
    const data = await requestJson<Partial<SubagentSettingsResponse>>("/api/subagents/settings", "PUT", { cwd, ...change }, validSubagentSettings);
    setSettings((current) => ({ ...current, enabled: data.enabled, project: data.project }));
    setReloadNeeded(true);
    onChanged?.();
  });

  const updateMaxConcurrent = async (value: number) => {
    setSettings((current) => ({ ...current, maxConcurrent: value }));
    setSettingsError(null);
    try {
      const data = await requestJson<Partial<SubagentSettingsResponse>>("/api/subagents/settings", "PUT", { maxConcurrent: value },
        data => typeof data?.maxConcurrent === "number");
      setSettings((current) => ({ ...current, maxConcurrent: data.maxConcurrent }));
    } catch (cause) {
      setSettingsError(errorMessage(cause));
    }
  };

  /** Sub-agents can run in this project at all: its own setting wins over the global default. */
  const activeHere = project?.enabled ?? builtInEnabled;

  return (
    <ConfigPanelShell title={t("common.agents")}>
      {reloadNeeded && <ReloadNotice sessionId={sessionId} onReloaded={onReloaded} onDone={() => setReloadNeeded(false)} />}
      <div className="settings-scroll">
        <div key={loading ? "loading" : page} className="settings-page">
          {page === "list" ? (
            <>
              <SettingsGroup>
                <SettingsScopeRow checked={builtInEnabled} disabled={settingsLoading} loading={settingsSaving} onChange={(enabled) => void putSubagentSwitch({ enabled })} />
                {project && (
                  <SettingsScopeRow
                    projectPath={project.root}
                    checked={project.enabled}
                    overridden={project.overridden}
                    disabled={settingsLoading}
                    loading={settingsSaving}
                    onChange={(projectEnabled) => void putSubagentSwitch({ projectEnabled })}
                    onReset={() => void putSubagentSwitch({ projectEnabled: builtInEnabled })}
                  />
                )}
                <SettingsRow label={t("agents.maxConcurrent")}>
                  <input
                    aria-label={t("agents.maxConcurrent")}
                    className="settings-inline-input agents-number-input"
                    type="number"
                    min={1}
                    max={32}
                    value={maxConcurrent}
                    disabled={settingsLoading || settingsSaving}
                    onChange={(event) => {
                      const value = Number(event.target.value);
                      setSettings((current) => ({ ...current, maxConcurrent: value }));
                    }}
                    onBlur={() => void updateMaxConcurrent(maxConcurrent)}
                  />
                </SettingsRow>
                {settingsError && <SettingsMessage>{settingsError}</SettingsMessage>}
              </SettingsGroup>

              <SettingsGroup
                title={<CountedTitle label={t("agents.profiles")} count={rows.length} />}
                action={(
                  <span className="settings-group-actions">
                    <ConfigButton size="small" onClick={() => setImportOpen(true)}>{t("agents.import")}</ConfigButton>
                    <ConfigButton size="small" onClick={() => { editor.beginCreate(); setPage("detail"); }}>{t("agents.new")}</ConfigButton>
                  </span>
                )}
              >
                {!activeHere && <p role="status" className="settings-row-message">{t("agents.inactiveNotice")}</p>}
                {editor.error && <SettingsMessage>{editor.error}</SettingsMessage>}
                {loading ? (
                  <SettingsLoading label={t("agents.loading")} />
                ) : rows.map(({ name, top, tag, label, description }) => (
                  <SettingsLinkRow
                    key={name}
                    label={<>{label}{tag && <span className="settings-row-tag">{tag === "modified" ? t("agents.tag.modified") : t("agents.tag.project")}</span>}</>}
                    description={description}
                    muted={!top.enabled || !activeHere}
                    title={top.filePath}
                    onOpen={() => { editor.open(name); setPage("detail"); }}
                  >
                    <ConfigSwitch
                      checked={top.enabled}
                      disabled={editor.toggling || Boolean(top.configurationError)}
                      label={top.enabled ? t("agents.disable") : t("agents.enable")}
                      onChange={(value) => void editor.setEnabled(top.name, value)}
                    />
                  </SettingsLinkRow>
                ))}
              </SettingsGroup>
            </>
          ) : (
            <>
              <SettingsBackLink label={t("common.agents")} onClick={() => { setPage("list"); setEditorError(null); }} />
              <AgentDetail editor={editor} />
            </>
          )}
        </div>
      </div>
      {page === "detail" && <AgentSaveFooter editor={editor} />}
      {importOpen && (
        <AgentsImportDialog
          cwd={cwd}
          onClose={() => setImportOpen(false)}
          onImported={() => { void fetchProfiles(); setReloadNeeded(true); onChanged?.(); }}
        />
      )}
    </ConfigPanelShell>
  );
}
