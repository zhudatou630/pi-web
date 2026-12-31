"use client";

import { useAsyncAction } from "@/hooks/useAsyncAction";
import { requestJson } from "@/lib/fetch-json";
import { useCachedResource } from "@/hooks/useCachedResource";
import { useCallback, useMemo, useState } from "react";
import { useI18n } from "@/hooks/useI18n";
import { useConfirm } from "@/hooks/useConfirm";
import { settingsUrls } from "@/lib/settings-cache";
import type { ModelsData } from "@/lib/models-cache";
import { activeSubagentProfile, subagentProfileSources } from "@/lib/subagent-profile-precedence";
import { THINKING_LEVELS as THINKING_LEVEL_VALUES, THINKING_LEVEL_LABELS } from "@/lib/thinking-levels";
import type { SubagentProfile, SubagentScope, SubagentWritableScope } from "@/lib/subagents";
import type { McpSettingsResponse } from "@/lib/api-types";
import {
  shortenPath,
  SettingsMessage,
  ConfigButton,
  ConfigEmptyState,
  ConfigField,
  ConfigFooter,
  SaveButton,
  SettingsDetailPage,
  SettingsGroup,
  SettingsRow,
} from "./SettingsUi";
import { SettingsScopeRow } from "./SettingsScope";
import { ModelSelector } from "./ModelSelector";
import { Select } from "./Select";

const TOOL_OPTIONS = ["read", "bash", "edit", "write", "grep", "find", "ls", "codemode", "tool_search"];

export function agentToolOptions(draft: readonly string[], saved?: readonly string[]) {
  return draft.includes("powershell") || saved?.includes("powershell") ? [...TOOL_OPTIONS, "powershell"] : TOOL_OPTIONS;
}

const THINKING_OPTIONS = ["", ...THINKING_LEVEL_VALUES] as const;

export type EditableProfile = Omit<SubagentProfile, "scope" | "filePath">;
/**
 * view: read-only (an invalid file, or an inherited definition on the Project page); edit: the agent's configured definition,
 * where a built-in is saved as the user's global copy; create: a new global agent.
 */
type EditorMode = "view" | "edit" | "create";

/** What the user needs to know about where an agent comes from; storage layers stay hidden. */
type ProfileTag = "modified" | "project" | null;

export function profileTag(active: SubagentProfile | undefined, sources: readonly SubagentProfile[]): ProfileTag {
  if (!active) return null;
  if (active.scope === "project" || active.scope === "workspace") return "project";
  return active.scope === "global" && !active.disableStub && sources.at(-1)?.scope === "builtin" ? "modified" : null;
}

/**
 * The file the form edits. A project/workspace stub only hides the agent there, so the form (global
 * configuration) edits the definition below it. Built-ins and the global stubs that disable them
 * are edited as the user's global copy.
 */
function editOwner([top, below]: readonly SubagentProfile[]): SubagentProfile {
  return top.disableStub && top.scope !== "global" ? below ?? top : top;
}

function editTarget(top: SubagentProfile): SubagentWritableScope | null {
  if (top.configurationError) return null;
  if (top.scope === "builtin" || (top.scope === "global" && top.disableStub)) return "global";
  return isWritableScope(top.scope) && !top.disableStub ? top.scope : null;
}

/** Form fields that Save writes; `enabled` is switched immediately and never makes the form dirty. */
function formSnapshot(profile: EditableProfile): string {
  return JSON.stringify({ ...profile, enabled: undefined });
}

export const EMPTY_PROFILE: EditableProfile = {
  name: "custom-agent",
  displayName: "Custom agent",
  description: "",
  systemPrompt: "",
  tools: ["read", "bash", "edit", "write", "grep", "find", "ls"],
  loadSkills: false,
  loadExtensions: false,
  inheritContext: false,
  runInBackground: true,
  enabled: true,
};

function editableProfile(profile: SubagentProfile): EditableProfile {
  return {
    name: profile.name,
    displayName: profile.displayName,
    description: profile.description,
    systemPrompt: profile.systemPrompt,
    tools: [...profile.tools],
    loadSkills: profile.loadSkills,
    loadExtensions: profile.loadExtensions,
    ...(profile.mcpServers?.length ? { mcpServers: [...profile.mcpServers] } : {}),
    ...(profile.model ? { model: profile.model } : {}),
    ...(profile.thinking ? { thinking: profile.thinking } : {}),
    ...(profile.maxTurns ? { maxTurns: profile.maxTurns } : {}),
    inheritContext: profile.inheritContext,
    runInBackground: profile.runInBackground,
    enabled: profile.enabled,
  };
}

function duplicateProfileName(name: string, profiles: readonly SubagentProfile[]): string {
  const existing = new Set(profiles.map((profile) => profile.name.toLowerCase()));
  const base = `${name}-copy`;
  let candidate = base;
  let suffix = 2;
  while (existing.has(candidate.toLowerCase())) candidate = `${base}-${suffix++}`;
  return candidate;
}

function isWritableScope(scope: SubagentScope): scope is SubagentWritableScope {
  return scope !== "builtin";
}

function displayProfilePath(profile: SubagentProfile, cwd: string): string | null {
  if (!profile.filePath) return null;
  if ((profile.scope === "project" || profile.scope === "workspace") && profile.filePath.startsWith(cwd)) {
    const relative = profile.filePath.slice(cwd.length).replace(/^[/\\]/, "");
    return `./${relative}`;
  }
  return shortenPath(profile.filePath);
}

function Toggle({ checked, disabled, label, onChange }: { checked: boolean; disabled: boolean; label: string; onChange: (checked: boolean) => void }) {
  return (
    <label className="settings-checkbox">
      <input type="checkbox" checked={checked} disabled={disabled} onChange={(event) => onChange(event.target.checked)} />
      {label}
    </label>
  );
}

export interface AgentEditorOptions {
  cwd: string;
  profiles: readonly SubagentProfile[];
  projectResourcesLoaded: boolean;
  /** Refetch the profile list after a write. */
  refresh: () => Promise<SubagentProfile[]>;
  /** Something was written: the caller flags "reload to apply" and refreshes its sibling pages. */
  onChanged: () => void;
  /**
   * The page's scope. The Project page passes "project": it only writes project files, and an
   * inherited definition is read-only until "customize". The Agents page passes nothing and picks
   * the scope per save.
   */
  fixedScope?: "project";
  /** The agent is gone for good (deleted with nothing to fall back to). */
  onGone?: () => void;
}

/** Everything one agent's editor needs: which agent, the draft, and what Save/Delete/switch write. */
export function useAgentEditor({ cwd, profiles, projectResourcesLoaded, refresh, onChanged, fixedScope, onGone }: AgentEditorOptions) {
  const { t } = useI18n();
  const confirm = useConfirm();
  const [selectedName, setSelectedName] = useState<string | null>(null);
  const [draft, setDraft] = useState<EditableProfile>(EMPTY_PROFILE);
  const [formMode, setMode] = useState<EditorMode>("view");
  const [targetScope, setTargetScope] = useState<SubagentWritableScope>(fixedScope ?? "global");
  const mode = targetScope === "global" || projectResourcesLoaded ? formMode : "view";
  const [baseline, setBaseline] = useState("");
  const [savedOk, setSavedOk] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const { busy: savingKey, run: runSave } = useAsyncAction(setError);
  const { busy: togglingKey, run: runToggle } = useAsyncAction(setError);
  const saving = savingKey !== null;
  const toggling = togglingKey !== null;

  // Show the configured file even when only the global definition is loaded.
  const sources = useMemo(
    () => selectedName ? subagentProfileSources(profiles, selectedName) : [],
    [profiles, selectedName],
  );
  const configured = sources[0];
  const active = activeSubagentProfile(sources, projectResourcesLoaded);
  const inactive = configured !== active;
  const shadowed = sources.slice(1);
  const effectiveTag = inactive ? null : profileTag(active, sources);
  /** A disable stub has no definition of its own, so show the one it hides. */
  const shown = configured?.disableStub ? shadowed[0] ?? configured : configured;

  const show = useCallback((list: readonly SubagentProfile[], name: string | null) => {
    setSelectedName(name);
    setError(null);
    if (!name) return;
    const found = subagentProfileSources(list, name);
    const [top, below] = found;
    if (!top) return;
    const owner = editOwner(found);
    // Availability as it is here: customizing must not silently turn a hidden agent back on.
    const next = { ...editableProfile(top.disableStub ? below ?? top : top), enabled: fixedScope ? top.enabled : owner.enabled };
    setDraft(next);
    setBaseline(formSnapshot(next));
    const target = editTarget(owner);
    // Invalid files are shown read-only: saving would rewrite them from a lossy parse.
    setMode(target && (!fixedScope || target === fixedScope) ? "edit" : "view");
    if (fixedScope) setTargetScope(fixedScope);
    else if (target) setTargetScope(target);
  }, [fixedScope]);

  const open = (name: string) => show(profiles, name);

  const beginCreate = () => {
    let name = "custom-agent";
    let suffix = 2;
    const taken = new Set(profiles.map((profile) => profile.name.toLowerCase()));
    while (taken.has(name)) name = `custom-agent-${suffix++}`;
    setSelectedName(null);
    setDraft({ ...EMPTY_PROFILE, name, displayName: name });
    setMode("create");
    setTargetScope(fixedScope ?? "global");
    setError(null);
  };

  const beginDuplicate = () => {
    if (!shown) return;
    setSelectedName(null);
    setDraft({
      ...editableProfile(shown),
      name: duplicateProfileName(shown.name, profiles),
      displayName: t("agents.copyName", { name: shown.displayName }),
      enabled: true,
    });
    setMode("create");
    setTargetScope(fixedScope ?? "global");
    setError(null);
  };

  const afterChange = async (name?: string) => {
    const next = await refresh();
    if (name) show(next, name.toLowerCase());
    onChanged();
  };

  const writing = mode === "create";
  const editing = mode !== "view";
  const disabled = !editing || saving || toggling;
  /** The definition this form starts from belongs to global or the built-ins, not to this project. */
  const inherited = sources.length > 0 && editTarget(editOwner(sources)) === "global";
  // The Agents page can save an inherited definition as this project's own copy instead. Not while
  // this project has a stub: it must come off first, or the copy would silently replace it.
  const projectStubbed = Boolean(configured?.disableStub && configured.scope !== "global");
  const canDuplicate = !fixedScope || projectResourcesLoaded;
  const canPickScope = projectResourcesLoaded && !fixedScope && (writing || (mode === "edit" && inherited && !projectStubbed));
  const overriding = mode === "edit" && inherited && targetScope === "project";
  /** Save will write a new file (create, or a project copy of an inherited definition). */
  const pendingFile = writing || overriding;
  /** The Project page shows an inherited definition read-only until the user customizes it. */
  const canCustomize = projectResourcesLoaded && Boolean(fixedScope) && mode === "view" && inherited;
  const dirty = pendingFile || formSnapshot(draft) !== baseline;
  // Only a real file has a path worth showing; a built-in or a disable stub is just "the default".
  const displayedPath = pendingFile
    ? targetScope === "global"
      ? `~/.pi/agent/agents/${draft.name || "…"}.md`
      : `./.pi/agents/${draft.name || "…"}.md`
    : configured && !configured.disableStub
      ? displayProfilePath(configured, cwd)
      : null;
  const fullPath = pendingFile ? displayedPath : configured?.filePath ?? displayedPath;
  /** This project keeps its own copy of an agent that also exists globally (or as a built-in). */
  const followsOwnCopy = !writing && !inactive && configured?.scope === "project" && !configured.disableStub && shadowed.length > 0;
  const removable = !writing && !inactive && configured != null && isWritableScope(configured.scope) && !configured.disableStub
    && (!fixedScope || configured.scope === fixedScope);
  /** On the Project page the switch is availability here; with nothing of this project's own it cannot turn a globally-off agent on. */
  const enableBlocked = inactive || Boolean(fixedScope && (!projectResourcesLoaded || (active && !active.enabled && active.scope !== "project")));

  const update = <K extends keyof EditableProfile>(key: K, value: EditableProfile[K]) => {
    setDraft((current) => ({ ...current, [key]: value }));
  };

  const beginCustomize = () => {
    setMode("edit");
    setTargetScope("project");
  };

  const save = async () => {
    if (!editing) return;
    if (mode === "create" && profiles.some((profile) => profile.name.toLowerCase() === draft.name.trim().toLowerCase())) {
      setError(t("agents.nameExists", { name: draft.name.trim() }));
      return;
    }
    setSavedOk(false);
    await runSave(true, async () => {
      const response = await fetch("/api/subagents/profiles", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ cwd, scope: targetScope, profile: draft }),
      });
      const data = await response.json() as { profile?: SubagentProfile; error?: string };
      if (!response.ok || data.error || !data.profile) throw new Error(data.error ?? `HTTP ${response.status}`);
      await afterChange(data.profile.name);
      setSavedOk(true);
      setTimeout(() => setSavedOk(false), 2000);
    });
  };

  const remove = async () => {
    if (!configured || !shown || !isWritableScope(configured.scope)) return;
    const fallback = shadowed[0];
    const message = !fallback
      ? t("agents.deleteConfirm", { name: shown.displayName })
      : configured.scope !== "project" && fallback.scope === "builtin"
        ? t("agents.restoreDefaultConfirm", { name: shown.displayName })
        : t("agents.restoreGlobalConfirm", { name: shown.displayName });
    const confirmLabel = !fallback ? t("i18n.delete") : configured.scope !== "project" && fallback.scope === "builtin" ? t("agents.restoreDefault") : t("agents.restoreGlobal");
    if (!(await confirm(message, { danger: true, confirmLabel }))) return;
    await runSave(true, async () => {
      await requestJson("/api/subagents/profiles", "DELETE", { cwd, scope: configured.scope, name: configured.name });
      await afterChange(fallback ? configured.name : undefined);
      if (!fallback) onGone?.();
    });
  };

  /** The switch always means "can the model call this agent here"; the server picks which file to touch. */
  const setEnabled = (name: string, enabled: boolean) => runToggle(true, async () => {
    await requestJson("/api/subagents/profiles", "PATCH", fixedScope ? { cwd, name, projectEnabled: enabled } : { cwd, name, enabled });
    // Refresh the list but keep unsaved form edits.
    await refresh();
    if (name === selectedName) update("enabled", enabled);
    onChanged();
  });

  const toggleEnabled = async (enabled: boolean) => {
    if (pendingFile) {
      update("enabled", enabled);
      return;
    }
    if (configured) await setEnabled(configured.name, enabled);
  };

  return {
    cwd, fixedScope, mode, draft, targetScope, error, saving, savedOk, toggling,
    configured, active, inactive, shadowed, shown, effectiveTag,
    writing, editing, disabled, canPickScope, overriding, pendingFile, canCustomize, canDuplicate, dirty,
    displayedPath, fullPath, followsOwnCopy, removable, enableBlocked,
    setTargetScope, setError, update, open, show, beginCreate, beginDuplicate, beginCustomize,
    save, remove, setEnabled, toggleEnabled,
  };
}

export type AgentEditor = ReturnType<typeof useAgentEditor>;

/** Model choices, including the default model and thinking level used by Routines. */
export function useModelOptions(cwd: string) {
  const { data, loading, error } = useCachedResource<Partial<ModelsData>>(settingsUrls.chatModels(cwd));
  return { options: data?.modelList ?? [], loading, error: error ?? data?.modelError ?? null, data };
}

/** Server names for the MCP field: the parent's effective config here. */
function useMcpServerNames(cwd: string): string[] {
  const { data } = useCachedResource<McpSettingsResponse>(settingsUrls.mcp(cwd));
  return useMemo(() => data ? mcpNames(data) : [], [data]);
}

const mcpNames = (data: McpSettingsResponse) => [...new Set((data.servers ?? []).filter((server) => !server.overridden).map((server) => server.name))];

/** The Save button for the editor, shown while the form is editable. */
export function AgentSaveFooter({ editor }: { editor: AgentEditor }) {
  const { t } = useI18n();
  if (!editor.editing) return null;
  return (
    <ConfigFooter status={editor.error && <SettingsMessage inline>{editor.error}</SettingsMessage>}>
      <SaveButton onClick={() => void editor.save()} saving={editor.saving} savedOk={editor.savedOk}
        disabled={editor.toggling || !editor.dirty || !editor.draft.name.trim()} savingLabel={t("agents.saving")} saveLabel={t("agents.save")} />
    </ConfigFooter>
  );
}

/** One agent's detail page: header, switch, and the profile form. */
export function AgentDetail({ editor }: { editor: AgentEditor }) {
  const { t } = useI18n();
  const models = useModelOptions(editor.cwd);
  const mcpServerNames = useMcpServerNames(editor.cwd);
  const {
    draft, mode, configured, active, inactive, shadowed, shown, effectiveTag, writing, disabled, saving, toggling,
    canPickScope, overriding, pendingFile, displayedPath, fullPath, followsOwnCopy, removable, fixedScope, update,
  } = editor;
  const modelSelectorOptions = useMemo(() => models.options.map((model) => ({
    provider: model.provider,
    modelId: model.id,
    name: model.name,
    modelOrder: model.modelOrder,
  })), [models.options]);
  if (!configured && mode !== "create") return <ConfigEmptyState>{t("agents.empty")}</ConfigEmptyState>;

  const selectedModelAvailable = !draft.model || models.options.some((model) => `${model.provider}/${model.id}` === draft.model);
  const selectedModel = (() => {
    if (!draft.model) return null;
    const separator = draft.model.indexOf("/");
    return separator < 0
      ? { provider: "", modelId: draft.model }
      : { provider: draft.model.slice(0, separator), modelId: draft.model.slice(separator + 1) };
  })();
  const profileTitle = mode === "create" ? t("agents.new") : draft.displayName || draft.name;
  const definitionScope = configured?.disableStub ? shadowed[0]?.scope : configured?.scope;
  const projectDefinition = overriding || (writing ? editor.targetScope !== "global" : definitionScope === "project" || definitionScope === "workspace");
  const projectStubbed = !writing && configured?.disableStub && configured.scope !== "global";
  const projectScoped = Boolean(projectDefinition || fixedScope || projectStubbed);
  const restoresDefault = shadowed[0]?.scope === "builtin";
  const enabledChecked = pendingFile ? draft.enabled : Boolean(active?.enabled);
  const toolOptions = agentToolOptions(draft.tools, shown?.tools);
  const selectedServers = draft.mcpServers ?? [];
  const allServers = selectedServers.includes("*");
  // Names the file lists but the config no longer has stay visible, so saving never drops them silently.
  const serverOptions = [...new Set([...mcpServerNames, ...selectedServers.filter((name) => name !== "*")])];
  const setServers = (servers: string[]) => update("mcpServers", servers.length > 0 ? servers : undefined);

  return (
    <SettingsDetailPage
      title={profileTitle}
      meta={(
        <>
          {!writing && effectiveTag && (
            <span className={`config-scope-tag${effectiveTag === "project" ? " is-project" : ""}`}>
              {effectiveTag === "modified" ? t("agents.tag.modified") : t("agents.tag.project")}
            </span>
          )}
          {inactive && <span className="settings-row-status">{t("trust.resourcesNotLoaded")}</span>}
          {projectStubbed && !inactive && <span className="settings-row-status">{t("agents.stubNote")}</span>}
          {displayedPath && <span title={fullPath ?? undefined} className="config-detail-path">{displayedPath}</span>}
        </>
      )}
    >
      <SettingsGroup>
        <SettingsRow label={t(projectDefinition ? "agents.definition.project" : "agents.definition.global")}>
          {followsOwnCopy && (
            <ConfigButton variant="ghost" size="small" onClick={() => void editor.remove()} disabled={saving || toggling}>
              ↺ {t("agents.restoreGlobal")}
            </ConfigButton>
          )}
          {editor.canCustomize && (
            <ConfigButton size="small" onClick={editor.beginCustomize} disabled={saving || toggling}>
              {t("agents.customize")}
            </ConfigButton>
          )}
        </SettingsRow>
      </SettingsGroup>

      <SettingsGroup>
        <SettingsScopeRow
          projectPath={projectScoped ? editor.cwd : undefined}
          checked={enabledChecked}
          overridden={projectScoped ? Boolean(effectiveTag === "project") : undefined}
          onReset={!pendingFile && configured?.scope === "project" && shadowed.length > 0 ? () => void editor.remove() : undefined}
          disabled={saving || toggling || (!writing && Boolean(configured?.configurationError)) || (!pendingFile && editor.enableBlocked)}
          onChange={(value) => void editor.toggleEnabled(value)}
        />
      </SettingsGroup>

      <SettingsGroup title={t("agents.profile")}>
        <div className="settings-form">
          {canPickScope && (
            <ConfigField label={t("agents.saveLocation")}>
              <Select
                ariaLabel={t("agents.saveLocation")}
                value={editor.targetScope}
                disabled={disabled}
                onChange={(value) => editor.setTargetScope(value as SubagentWritableScope)}
                options={[
                  { value: "global", label: t("agents.saveLocation.global") },
                  { value: "project", label: writing ? t("agents.saveLocation.project") : t("agents.saveLocation.override") },
                ]}
              />
            </ConfigField>
          )}
          <div className="settings-form-pair">
            <ConfigField label={t("agents.name")}>
              {mode === "create" ? (
                <input aria-label={t("agents.name")} value={draft.name} disabled={disabled} onChange={(event) => update("name", event.target.value)} />
              ) : (
                <code className="settings-form-value">{draft.name}</code>
              )}
            </ConfigField>
            <ConfigField label={t("agents.displayName")}>
              <input aria-label={t("agents.displayName")} value={draft.displayName} disabled={disabled} onChange={(event) => update("displayName", event.target.value)} />
            </ConfigField>
          </div>
          <ConfigField label={t("agents.description")}>
            <input aria-label={t("agents.description")} value={draft.description} disabled={disabled} onChange={(event) => update("description", event.target.value)} />
          </ConfigField>
          <ConfigField label={t("agents.prompt")}>
            <textarea className="agents-system-prompt" aria-label={t("agents.prompt")} value={draft.systemPrompt} disabled={disabled} onChange={(event) => update("systemPrompt", event.target.value)} />
          </ConfigField>
        </div>
      </SettingsGroup>

      <SettingsGroup title={t("agents.capabilities")}>
        <div className="settings-form">
          <ConfigField label={t("agents.tools")}>
            <div className="settings-checkbox-grid">
              {toolOptions.map((tool) => (
                <Toggle key={tool} label={tool} disabled={disabled} checked={draft.tools.includes(tool)} onChange={(checked) => update("tools", checked ? [...draft.tools, tool] : draft.tools.filter((item) => item !== tool))} />
              ))}
            </div>
          </ConfigField>
          <ConfigField label={t("agents.resources")}>
            <div className="settings-checkbox-grid">
              <Toggle label={t("agents.loadSkills")} disabled={disabled} checked={draft.loadSkills} onChange={(checked) => update("loadSkills", checked)} />
              <Toggle label={t("agents.loadExtensions")} disabled={disabled} checked={draft.loadExtensions} onChange={(checked) => update("loadExtensions", checked)} />
            </div>
          </ConfigField>
          <ConfigField label={t("agents.mcpServers")}>
            <div className="settings-checkbox-grid">
              <Toggle label={t("agents.mcpAll")} disabled={disabled} checked={allServers} onChange={(checked) => setServers(checked ? ["*"] : [])} />
              {serverOptions.map((name) => (
                <Toggle key={name} label={name} disabled={disabled || allServers} checked={allServers || selectedServers.includes(name)} onChange={(checked) => setServers(checked ? [...selectedServers, name] : selectedServers.filter((item) => item !== name))} />
              ))}
            </div>
          </ConfigField>
        </div>
      </SettingsGroup>

      <SettingsGroup title={t("agents.runtime")}>
        <div className="settings-form">
          <div className="settings-form-triple">
            <ConfigField label={t("agents.model")}>
              <ModelSelector
                options={modelSelectorOptions}
                providerNames={models.data?.providerNames}
                value={selectedModel}
                onChange={(provider, modelId) => update("model", `${provider}/${modelId}`)}
                onClear={() => update("model", undefined)}
                emptyLabel={models.loading ? t("agents.modelsLoading") : t("agents.inherit")}
                selectedLabel={draft.model && !selectedModelAvailable ? t("agents.modelUnavailable", { model: draft.model }) : undefined}
                disabled={disabled || models.loading || (models.options.length === 0 && !draft.model)}
                ariaLabel={t("agents.model")}
                variant="field"
                placement="auto"
              />
              {models.error && <span className="settings-row-message is-error">{models.error}</span>}
            </ConfigField>
            <ConfigField label={t("agents.thinking")}>
              <Select
                ariaLabel={t("agents.thinking")}
                value={draft.thinking ?? ""}
                disabled={disabled}
                onChange={(value) => update("thinking", (value || undefined) as EditableProfile["thinking"])}
                options={THINKING_OPTIONS.map((value) => ({ value, label: value ? THINKING_LEVEL_LABELS[value] : t("agents.inherit") }))}
              />
            </ConfigField>
            <ConfigField label={t("agents.maxTurns")}>
              <input aria-label={t("agents.maxTurns")} type="number" min={1} value={draft.maxTurns ?? ""} disabled={disabled} onChange={(event) => update("maxTurns", event.target.value ? Number(event.target.value) : undefined)} />
            </ConfigField>
          </div>
          <div className="settings-checkbox-grid">
            <Toggle label={t("agents.inheritContext")} disabled={disabled} checked={draft.inheritContext} onChange={(checked) => update("inheritContext", checked)} />
            <Toggle label={t("agents.background")} disabled={disabled} checked={draft.runInBackground} onChange={(checked) => update("runInBackground", checked)} />
          </div>
        </div>
      </SettingsGroup>

      {shown && !writing && (
        <SettingsGroup>
          <SettingsRow label={t("agents.duplicate")}>
            <ConfigButton size="small" onClick={editor.beginDuplicate} disabled={!editor.canDuplicate || saving || toggling}>{t("agents.duplicate")}</ConfigButton>
          </SettingsRow>
          {removable && !followsOwnCopy && (
            <SettingsRow
              label={!shadowed[0] ? t("agents.deleteTitle") : restoresDefault ? t("agents.restoreDefault") : t("agents.restoreGlobal")}
            >
              <ConfigButton variant="danger" size="small" onClick={() => void editor.remove()} disabled={saving || toggling}>
                {!shadowed[0] ? t("agents.delete") : restoresDefault ? t("agents.restoreDefault") : t("agents.restoreGlobal")}
              </ConfigButton>
            </SettingsRow>
          )}
        </SettingsGroup>
      )}
    </SettingsDetailPage>
  );
}
